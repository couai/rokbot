import fs from 'node:fs';
import path from 'node:path';
import {
  RokBotAppPackageSchema,
  type AutoApproveAuditEntry,
  type AutoApproveRule,
  type BotToolPermissions,
  type ConnectorAccount,
  type ConnectorHealthResult,
  type ConnectorToolDef,
  type InstalledConnector,
  type RokBotAppPackage,
  type ToolPermissionLevel,
} from '@rokbot/protocol';
import type { FetchLike } from '../kernel/providers/types.js';
import type { EventBus } from '../events/bus.js';
import {
  isValidMachinePermissionKey,
  resolveLocalToolPermission,
  sanitizeLocalToolPermissionMap,
  type HostDatabase,
} from '../storage/db.js';
import { assertSafeFetchUrl, type DnsLookupFn } from '../util/ssrf.js';
import { HttpError } from '../util/http.js';
import { uuid } from '../util/ids.js';
import { decryptVaultSecret, encryptVaultSecret, type EncryptedSecretBlob } from '../util/vault-crypto.js';
import { CONNECTOR_CATALOG, CUA_DRIVER_CATALOG_ITEM, findCatalogItem, type CatalogEntry } from './catalog.js';
import type { ComposioGatewayManager } from './composio.js';
import { executeLocalMcpTool, getLocalMcpTools, isLocalMcpId } from './local-mcp.js';
import {
  executeDeclarativeHttpAction,
  executeNativeConnectorTool,
  testFeishuCredentials,
} from './native-executors.js';
import type { AccountTokenRefresher } from './account-token.js';
import { ConnectorPluginRegistry } from './plugin-registry.js';
import { StdioMcpPool, type StdioMcpServerConfig } from './stdio-pool.js';

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function sealSecretObject(dataDir: string, obj: Record<string, unknown>): string {
  if (Object.keys(obj).length === 0) return '{}';
  const blob = encryptVaultSecret(dataDir, JSON.stringify(obj));
  return JSON.stringify({ __sealedVault: blob });
}

function unsealSecretObject(dataDir: string, raw: unknown): Record<string, unknown> {
  const parsed = safeJson<Record<string, unknown>>(raw, {});
  const sealed = parsed.__sealedVault as EncryptedSecretBlob | undefined;
  if (sealed && typeof sealed.cipherText === 'string' && typeof sealed.iv === 'string' && typeof sealed.authTag === 'string') {
    try {
      return safeJson<Record<string, unknown>>(decryptVaultSecret(dataDir, sealed), {});
    } catch {
      return {};
    }
  }
  return parsed;
}

function isHttpMcp(kind: string): boolean {
  return kind === 'mcp-http' || kind === 'mcp-sse' || kind === 'mcp' || kind === 'custom';
}

// Custom headers can contain API keys. Accept legacy config.headers, but only
// persist them alongside the encrypted token, never in listed/exported config.
function prepareHttpMcpAuth(
  config: Record<string, unknown>,
  input: { headers?: Record<string, string>; config?: Record<string, unknown>; auth?: Record<string, unknown> },
  current: Record<string, unknown> = {},
): Record<string, unknown> {
  const auth = { ...current, ...input.auth };
  const replacement = input.headers ?? input.config?.headers ?? input.auth?.headers;
  const values = replacement ?? config.headers ?? auth.headers;
  delete config.headers;
  if (values !== undefined) {
    if (!values || typeof values !== 'object' || Array.isArray(values) ||
        Object.values(values).some((v) => typeof v !== 'string')) {
      throw new HttpError(400, 'MCP headers must be a JSON object with string values');
    }
    auth.headers = values;
  }
  // All token aliases target Authorization. A replacement must outrank any
  // previously stored alias, while a metadata-only patch preserves credentials.
  const tokenKeys = ['bearerToken', 'accessToken', 'token', 'apiKey'];
  const newToken = tokenKeys.some((key) => Boolean(input.auth?.[key]));
  const isAuthorization = (key: string) => key.toLowerCase() === 'authorization';
  if (newToken || (replacement && Object.keys(replacement).some(isAuthorization))) {
    for (const key of tokenKeys) if (input.auth?.[key] === undefined) delete auth[key];
    if (newToken && values) {
      auth.headers = Object.fromEntries(Object.entries(values).filter(([key]) => !isAuthorization(key)));
    }
  }
  return auth;
}

export const HOST_ONLY_CONNECTOR_IDS = new Set([
  'mcp-filesystem',
  'mcp-git',
  'mcp-sqlite',
  'mcp-fetch',
  'cua-driver',
]);

export function isHostOnlyConnectorMeta(meta: {
  id?: string | null;
  catalogId?: string | null;
  kind?: string | null;
  category?: string | null;
}): boolean {
  const id = typeof meta.id === 'string' ? meta.id.trim().toLowerCase() : '';
  const catalogId = typeof meta.catalogId === 'string' ? meta.catalogId.trim().toLowerCase() : '';
  const kind = typeof meta.kind === 'string' ? meta.kind.trim().toLowerCase() : '';
  const category = typeof meta.category === 'string' ? meta.category.trim().toLowerCase() : '';
  if (HOST_ONLY_CONNECTOR_IDS.has(id) || HOST_ONLY_CONNECTOR_IDS.has(catalogId)) return true;
  if (kind === 'stdio' || kind === 'local-mcp' || kind === 'cua') return true;
  if (category === 'local') return true;
  return false;
}

function isAuthRequired(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'AUTH_REQUIRED';
}

function ignoreUnsupportedInitialize(err: unknown): void {
  // Stateless servers may omit initialize. An explicit 401 is terminal.
  if (isAuthRequired(err)) throw err;
}

export interface ExtendedInstalledConnector extends InstalledConnector {
  config: Record<string, unknown>;
  tools: ConnectorToolDef[];
  hasAuthCredentials: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

export class ConnectorsManager {
  private readonly defaultWorkspaceDir: string;
  private readonly fetchImpl: FetchLike;
  private readonly lookupFn?: DnsLookupFn;
  private readonly mcpSessions = new Map<string, string>();
  /** Connectors for which `initialize` has already been attempted (avoids redundant round-trips on stateless servers). */
  private readonly mcpSessionInitialized = new Set<string>();
  /** In-flight `initialize` promises per connector, so concurrent calls share one round-trip. */
  private readonly mcpInitInFlight = new Map<string, Promise<void>>();
  readonly stdioPool: StdioMcpPool;
  readonly pluginRegistry: ConnectorPluginRegistry;
  private bus?: EventBus;
  private oauth?: AccountTokenRefresher;
  private composio?: ComposioGatewayManager;

  constructor(
    private readonly db: HostDatabase,
    opts: {
      fetchImpl?: FetchLike;
      lookupFn?: DnsLookupFn;
      bus?: EventBus;
      allowLocalHttpPlugins?: boolean;
    } = {},
  ) {
    this.defaultWorkspaceDir = path.join(this.db.dataDir, 'workspace');
    fs.mkdirSync(this.defaultWorkspaceDir, { recursive: true });
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as FetchLike);
    this.lookupFn = opts.lookupFn;
    this.bus = opts.bus;
    this.stdioPool = new StdioMcpPool({
      onToolsListChanged: (connectorId) => {
        void this.refreshToolsOnListChanged(connectorId);
      },
    });
    this.pluginRegistry = new ConnectorPluginRegistry(this.db, {
      fetchImpl: this.fetchImpl,
      lookupFn: this.lookupFn,
      allowLocalHttp: opts.allowLocalHttpPlugins,
      onChanged: (evt) => {
        this.emitConnectorsChanged({ type: 'plugins-reloaded', revision: evt.revision, count: evt.count });
      },
    });
  }

  setRuntimeDeps(deps: {
    bus?: EventBus;
    oauth?: AccountTokenRefresher;
    composio?: ComposioGatewayManager;
  }): void {
    if (deps.bus) this.bus = deps.bus;
    if (deps.oauth) this.oauth = deps.oauth;
    if (deps.composio) {
      this.composio = deps.composio;
      this.composio.setOnChanged((evt) => {
        this.emitConnectorsChanged({ type: evt.type, provider: evt.provider });
      });
    }
  }

  private emitConnectorsChanged(payload: Record<string, unknown>): void {
    try {
      this.bus?.publishPluginEvent({ type: 'connectors-updated', ...payload });
      this.bus?.publish('connectors', { ...payload, atMs: Date.now() });
    } catch {
      // ignore SSE emit errors
    }
  }

  reloadPlugins(): { revision: number; packs: ReturnType<ConnectorPluginRegistry['listPacks']>; count: number } {
    return this.pluginRegistry.reloadAll(true);
  }

  startWatching(): void {
    this.pluginRegistry.startWatcher();
  }

  stopWatching(): void {
    this.pluginRegistry.stopWatcher();
  }

  /* -------------------------------- Catalog -------------------------------- */

  findCatalogEntry(id: string): CatalogEntry | undefined {
    const clean = id.trim();
    return this.pluginRegistry.getEntry(clean) ?? findCatalogItem(clean);
  }

  listCatalog(category?: string, query?: string): CatalogEntry[] {
    const merged = new Map<string, CatalogEntry>();
    for (const item of CONNECTOR_CATALOG) {
      merged.set(item.id, item);
    }
    for (const dyn of this.pluginRegistry.listCatalogEntries()) {
      merged.set(dyn.id, dyn);
    }
    const cat = category?.trim().toLowerCase();
    const q = query?.trim().toLowerCase();
    return [...merged.values()].filter((item) => {
      if (cat && cat !== 'all' && item.category !== cat) return false;
      if (q) {
        const hay = `${item.id} ${item.name} ${item.description} ${(item.tags ?? []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  getCuaCatalogMetadata(): CatalogEntry {
    return CUA_DRIVER_CATALOG_ITEM;
  }

  /* ------------------------------- Accounts ------------------------------- */

  listAccounts(connectorId: string): ConnectorAccount[] {
    const rows = this.db.db
      .prepare('SELECT * FROM connector_accounts WHERE connector_id = ? ORDER BY is_default DESC, connected_at_ms ASC')
      .all(connectorId) as Record<string, unknown>[];
    return rows.map((r) => this.mapAccount(r));
  }

  private mapAccount(r: Record<string, unknown>): ConnectorAccount {
    const creds = unsealSecretObject(this.db.dataDir, r.credentials_json);
    const authProvider =
      typeof creds.authProvider === 'string' &&
      ['oauth', 'mcp-oauth', 'composio', 'token', 'app-secret', 'demo'].includes(creds.authProvider)
        ? (creds.authProvider as ConnectorAccount['authProvider'])
        : creds.demo === true
          ? 'demo'
          : undefined;
    const externalAccountId =
      typeof creds.externalAccountId === 'string' && creds.externalAccountId.trim()
        ? creds.externalAccountId.trim()
        : undefined;
    return {
      id: String(r.id),
      connectorId: String(r.connector_id),
      label: r.label ? String(r.label) : undefined,
      email: r.email ? String(r.email) : undefined,
      subject: r.subject ? String(r.subject) : undefined,
      status: (String(r.status || 'active') as ConnectorAccount['status']),
      ...(authProvider ? { authProvider } : {}),
      ...(externalAccountId ? { externalAccountId } : {}),
      scopes: safeJson<string[]>(r.scopes_json, []),
      expiresAtMs: r.expires_at_ms !== null && r.expires_at_ms !== undefined ? Number(r.expires_at_ms) : null,
      connectedAtMs: Number(r.connected_at_ms),
      lastRefreshedAtMs:
        r.last_refreshed_at_ms !== null && r.last_refreshed_at_ms !== undefined ? Number(r.last_refreshed_at_ms) : null,
      isDefault: Boolean(r.is_default),
    };
  }

  addAccount(
    connectorId: string,
    input: {
      label?: string;
      email?: string;
      subject?: string;
      accessToken?: string;
      token?: string;
      refreshToken?: string;
      apiKey?: string;
      appId?: string;
      appSecret?: string;
      appKey?: string;
      corpId?: string;
      agentId?: string;
      corpSecret?: string;
      webhookUrl?: string;
      region?: string;
      connectionString?: string;
      authProvider?: ConnectorAccount['authProvider'];
      externalAccountId?: string;
      demo?: boolean;
      scopes?: string[];
      expiresAtMs?: number | null;
      setDefault?: boolean;
      extraCredentials?: Record<string, unknown>;
      ownerUserId?: string | null;
    },
  ): ConnectorAccount {
    const conn = this.getConnector(connectorId);
    if (!conn) throw new HttpError(404, `connector not found: ${connectorId}`);

    const effectiveAccessToken =
      (typeof input.accessToken === 'string' && input.accessToken.trim()) ||
      (typeof input.token === 'string' && input.token.trim()) ||
      '';
    const effectiveApiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    const effectiveAppId = typeof input.appId === 'string' ? input.appId.trim() : '';
    const effectiveAppSecret = typeof input.appSecret === 'string' ? input.appSecret.trim() : '';
    const effectiveAppKey = typeof input.appKey === 'string' ? input.appKey.trim() : '';
    const effectiveCorpId = typeof input.corpId === 'string' ? input.corpId.trim() : '';
    const effectiveCorpSecret = typeof input.corpSecret === 'string' ? input.corpSecret.trim() : '';
    const effectiveWebhook = typeof input.webhookUrl === 'string' ? input.webhookUrl.trim() : '';
    const effectiveConnStr = typeof input.connectionString === 'string' ? input.connectionString.trim() : '';
    const effectiveExtId = typeof input.externalAccountId === 'string' ? input.externalAccountId.trim() : '';

    const hasRealCred = Boolean(
      effectiveAccessToken ||
        effectiveApiKey ||
        (effectiveAppId && effectiveAppSecret) ||
        (effectiveAppKey && effectiveAppSecret) ||
        (effectiveCorpId && effectiveCorpSecret) ||
        effectiveWebhook ||
        effectiveConnStr ||
        effectiveExtId,
    );

    if (!hasRealCred && input.demo !== true) {
      throw new HttpError(400, 'accessToken, token, apiKey, or appId/appSecret is required');
    }

    const now = Date.now();
    const id = `acct-${uuid().slice(0, 12)}`;
    const ownerUserId = input.ownerUserId ?? null;
    const existingForOwner = this.db.db
      .prepare('SELECT id FROM connector_accounts WHERE connector_id = ? AND owner_user_id IS ?')
      .all(connectorId, ownerUserId) as { id: string }[];
    const isDefault = input.setDefault === true || existingForOwner.length === 0;
    const isDemo = input.demo === true && !hasRealCred;
    const inferredProvider: ConnectorAccount['authProvider'] =
      input.authProvider ??
      (isDemo
        ? 'demo'
        : effectiveExtId
          ? 'composio'
          : (effectiveAppId && effectiveAppSecret) || (effectiveAppKey && effectiveAppSecret) || (effectiveCorpId && effectiveCorpSecret)
            ? 'app-secret'
            : 'token');

    const label =
      input.label?.trim() ||
      input.email?.trim() ||
      input.subject?.trim() ||
      (isDemo ? `${conn.name} (Demo)` : `${conn.name} Account`);
    const email = input.email?.trim() || (isDemo ? `demo-${id.slice(-4)}@rokbot.local` : undefined);
    const subject = input.subject?.trim() || (isDemo ? `demo:${conn.id}:${id.slice(-4)}` : undefined);

    const creds: Record<string, unknown> = {
      ...(input.extraCredentials ?? {}),
      demo: isDemo,
      authProvider: inferredProvider,
      ...(effectiveExtId ? { externalAccountId: effectiveExtId } : {}),
      ...(effectiveAccessToken ? { accessToken: effectiveAccessToken } : {}),
      ...(input.refreshToken ? { refreshToken: input.refreshToken } : {}),
      ...(effectiveApiKey ? { apiKey: effectiveApiKey } : {}),
      ...(effectiveAppId ? { appId: effectiveAppId } : {}),
      ...(effectiveAppSecret ? { appSecret: effectiveAppSecret } : {}),
      ...(effectiveAppKey ? { appKey: effectiveAppKey } : {}),
      ...(effectiveCorpId ? { corpId: effectiveCorpId } : {}),
      ...(input.agentId ? { agentId: String(input.agentId).trim() } : {}),
      ...(effectiveCorpSecret ? { corpSecret: effectiveCorpSecret } : {}),
      ...(effectiveWebhook ? { webhookUrl: effectiveWebhook } : {}),
      ...(input.region ? { region: String(input.region).trim() } : {}),
      ...(effectiveConnStr ? { connectionString: effectiveConnStr } : {}),
      ...(isDemo && !effectiveAccessToken ? { accessToken: `demo-oauth-${uuid().slice(0, 10)}` } : {}),
    };

    const tx = this.db.db.transaction(() => {
      if (isDefault) {
        this.db.db
          .prepare('UPDATE connector_accounts SET is_default = 0 WHERE connector_id = ? AND owner_user_id IS ?')
          .run(connectorId, ownerUserId);
      }
      this.db.db
        .prepare(
          `INSERT INTO connector_accounts (
             id, connector_id, label, email, subject, status, scopes_json, credentials_json,
             expires_at_ms, connected_at_ms, last_refreshed_at_ms, is_default, owner_user_id
           ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          connectorId,
          label,
          email ?? null,
          subject ?? null,
          JSON.stringify(input.scopes ?? []),
          sealSecretObject(this.db.dataDir, creds),
          input.expiresAtMs ?? null,
          now,
          now,
          isDefault ? 1 : 0,
          ownerUserId,
        );
      this.db.db
        .prepare("UPDATE connectors SET status = 'connected', last_error = NULL, updated_at_ms = ? WHERE id = ?")
        .run(now, connectorId);
    });
    tx();

    const created = this.listAccounts(connectorId).find((a) => a.id === id)!;
    this.emitConnectorsChanged({ type: 'account-connected', connectorId, accountId: id });
    return created;
  }

  renameAccount(connectorId: string, accountId: string, label: string): ConnectorAccount {
    const clean = label.trim();
    if (!clean) throw new HttpError(400, 'account label cannot be empty');
    const res = this.db.db
      .prepare('UPDATE connector_accounts SET label = ? WHERE id = ? AND connector_id = ?')
      .run(clean, accountId, connectorId);
    if (res.changes === 0) throw new HttpError(404, `account not found: ${accountId}`);
    return this.listAccounts(connectorId).find((a) => a.id === accountId)!;
  }

  setActiveAccount(connectorId: string, accountId: string): ConnectorAccount {
    const ownerUserId = this.getAccountOwnerUserId(connectorId, accountId);
    if (ownerUserId === undefined) throw new HttpError(404, `account not found: ${accountId}`);
    const tx = this.db.db.transaction(() => {
      this.db.db
        .prepare('UPDATE connector_accounts SET is_default = 0 WHERE connector_id = ? AND owner_user_id IS ?')
        .run(connectorId, ownerUserId);
      this.db.db
        .prepare('UPDATE connector_accounts SET is_default = 1 WHERE id = ? AND connector_id = ?')
        .run(accountId, connectorId);
    });
    tx();
    return this.listAccounts(connectorId).find((a) => a.id === accountId)!;
  }

  updateAccountCredentials(
    connectorId: string,
    accountId: string,
    patch: {
      accessToken?: string;
      refreshToken?: string;
      expiresAtMs?: number | null;
      status?: string;
      extraCredentials?: Record<string, unknown>;
    },
  ): ConnectorAccount {
    const existing = this.db.db
      .prepare('SELECT id FROM connector_accounts WHERE id = ? AND connector_id = ?')
      .get(accountId, connectorId) as { id: string } | undefined;
    if (!existing) throw new HttpError(404, `account not found: ${accountId}`);
    const prevCreds = this.getAccountCredentials(accountId);
    const nextCreds: Record<string, unknown> = {
      ...prevCreds,
      ...(patch.extraCredentials ?? {}),
      ...(patch.accessToken !== undefined ? { accessToken: patch.accessToken } : {}),
      ...(patch.refreshToken !== undefined ? { refreshToken: patch.refreshToken } : {}),
    };
    const now = Date.now();
    this.db.db
      .prepare(
        `UPDATE connector_accounts
         SET credentials_json = ?, expires_at_ms = COALESCE(?, expires_at_ms), status = COALESCE(?, status), last_refreshed_at_ms = ?
         WHERE id = ? AND connector_id = ?`,
      )
      .run(
        sealSecretObject(this.db.dataDir, nextCreds),
        patch.expiresAtMs ?? null,
        patch.status ?? 'active',
        now,
        accountId,
        connectorId,
      );
    this.db.db
      .prepare("UPDATE connectors SET status = 'connected', last_error = NULL, updated_at_ms = ? WHERE id = ?")
      .run(now, connectorId);
    return this.listAccounts(connectorId).find((a) => a.id === accountId)!;
  }

  removeAccount(connectorId: string, accountId: string): void {
    const tx = this.db.db.transaction(() => {
      const ownerUserId = this.getAccountOwnerUserId(connectorId, accountId);
      if (ownerUserId === undefined) throw new HttpError(404, `account not found: ${accountId}`);
      const res = this.db.db
        .prepare('DELETE FROM connector_accounts WHERE id = ? AND connector_id = ?')
        .run(accountId, connectorId);
      if (res.changes === 0) throw new HttpError(404, `account not found: ${accountId}`);
      const remainingForOwner = this.db.db
        .prepare(
          'SELECT id, is_default FROM connector_accounts WHERE connector_id = ? AND owner_user_id IS ? ORDER BY is_default DESC, connected_at_ms ASC',
        )
        .all(connectorId, ownerUserId) as { id: string; is_default: number }[];
      if (remainingForOwner.length > 0 && !remainingForOwner.some((a) => Boolean(a.is_default))) {
        this.db.db.prepare('UPDATE connector_accounts SET is_default = 1 WHERE id = ?').run(remainingForOwner[0]!.id);
      }
      const remaining = this.listAccounts(connectorId);
      if (remaining.length === 0) {
        this.db.db
          .prepare("UPDATE connectors SET status = 'auth-required', updated_at_ms = ? WHERE id = ? AND kind = 'oauth'")
          .run(Date.now(), connectorId);
      }
    });
    tx();
    this.emitConnectorsChanged({ type: 'account-disconnected', connectorId, accountId });
  }

  getAccountCredentials(accountId: string): Record<string, unknown> {
    const r = this.db.db
      .prepare('SELECT credentials_json FROM connector_accounts WHERE id = ?')
      .get(accountId) as { credentials_json: string } | undefined;
    return unsealSecretObject(this.db.dataDir, r?.credentials_json);
  }

  /* --------------------------- Installed Connectors --------------------------- */

  getConnectorOwnershipMeta(id: string): {
    exists: boolean;
    ownerUserId: string | null;
    sharedWithMembers: boolean;
    kind: string;
    catalogId: string | null;
  } {
    const r = this.db.db
      .prepare('SELECT owner_user_id, shared_with_members, kind, catalog_id FROM connectors WHERE id = ?')
      .get(id) as
      | { owner_user_id?: string | null; shared_with_members?: number; kind?: string; catalog_id?: string | null }
      | undefined;
    if (!r) {
      return { exists: false, ownerUserId: null, sharedWithMembers: false, kind: '', catalogId: null };
    }
    return {
      exists: true,
      ownerUserId: r.owner_user_id ? String(r.owner_user_id) : null,
      sharedWithMembers: Boolean(r.shared_with_members),
      kind: String(r.kind || ''),
      catalogId: r.catalog_id ? String(r.catalog_id) : null,
    };
  }

  getAccountOwnerUserId(connectorId: string, accountId: string): string | null | undefined {
    const r = this.db.db
      .prepare('SELECT owner_user_id FROM connector_accounts WHERE connector_id = ? AND id = ?')
      .get(connectorId, accountId) as { owner_user_id?: string | null } | undefined;
    if (!r) return undefined;
    return r.owner_user_id ? String(r.owner_user_id) : null;
  }

  listAccountsForUser(connectorId: string, userId: string | undefined, role: 'admin' | 'member'): ConnectorAccount[] {
    const rows =
      role === 'admin'
        ? (this.db.db
            .prepare(
              'SELECT * FROM connector_accounts WHERE connector_id = ? AND (owner_user_id IS NULL OR owner_user_id = ?) ORDER BY is_default DESC, connected_at_ms ASC',
            )
            .all(connectorId, userId ?? '') as Record<string, unknown>[])
        : (this.db.db
            .prepare(
              'SELECT * FROM connector_accounts WHERE connector_id = ? AND owner_user_id = ? ORDER BY is_default DESC, connected_at_ms ASC',
            )
            .all(connectorId, userId ?? '') as Record<string, unknown>[]);
    return rows.map((r) => ({
      id: String(r.id),
      connectorId: String(r.connector_id),
      label: String(r.label || ''),
      email: r.email ? String(r.email) : undefined,
      subject: r.subject ? String(r.subject) : undefined,
      status: String(r.status || 'active') as ConnectorAccount['status'],
      scopes: safeJson<string[]>(r.scopes_json, []),
      expiresAtMs: r.expires_at_ms !== null && r.expires_at_ms !== undefined ? Number(r.expires_at_ms) : null,
      connectedAtMs: Number(r.connected_at_ms),
      lastRefreshedAtMs:
        r.last_refreshed_at_ms !== null && r.last_refreshed_at_ms !== undefined ? Number(r.last_refreshed_at_ms) : null,
      isDefault: Boolean(r.is_default),
    }));
  }

  listInstalled(): ExtendedInstalledConnector[] {
    const rows = this.db.db
      .prepare('SELECT * FROM connectors ORDER BY created_at_ms ASC, name ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapConnector(r));
  }

  listInstalledForUser(userId: string | undefined, role: 'admin' | 'member'): ExtendedInstalledConnector[] {
    const rows =
      role === 'admin'
        ? (this.db.db
            .prepare(
              'SELECT * FROM connectors WHERE owner_user_id IS NULL OR owner_user_id = ? ORDER BY created_at_ms ASC, name ASC',
            )
            .all(userId ?? '') as Record<string, unknown>[])
        : (this.db.db
            .prepare(
              'SELECT * FROM connectors WHERE owner_user_id = ? OR (owner_user_id IS NULL AND shared_with_members = 1) ORDER BY created_at_ms ASC, name ASC',
            )
            .all(userId ?? '') as Record<string, unknown>[]);
    return rows
      .filter((r) => {
        if (role === 'admin') return true;
        return !isHostOnlyConnectorMeta({
          id: String(r.id ?? ''),
          catalogId: r.catalog_id ? String(r.catalog_id) : null,
          kind: String(r.kind ?? ''),
        });
      })
      .map((r) => this.mapConnector(r, { viewerUserId: userId, viewerRole: role }));
  }

  getConnector(id: string): ExtendedInstalledConnector | null {
    const r = this.db.db.prepare('SELECT * FROM connectors WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? this.mapConnector(r) : null;
  }

  getConnectorForUser(id: string, userId: string | undefined, role: 'admin' | 'member'): ExtendedInstalledConnector | null {
    const r = this.db.db.prepare('SELECT * FROM connectors WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!r) return null;
    const owner = r.owner_user_id ? String(r.owner_user_id) : null;
    const shared = Boolean(r.shared_with_members);
    if (role !== 'admin' && owner !== userId && !(owner === null && shared)) return null;
    if (role === 'admin' && owner && userId && owner !== userId) return null;
    return this.mapConnector(r, { viewerUserId: userId, viewerRole: role });
  }

  private mapConnector(
    r: Record<string, unknown>,
    viewer?: { viewerUserId?: string; viewerRole: 'admin' | 'member' },
  ): ExtendedInstalledConnector {
    const id = String(r.id);
    const catalogId = r.catalog_id ? String(r.catalog_id) : undefined;
    const cfg = safeJson<Record<string, unknown>>(r.config_json, {});
    const auth = unsealSecretObject(this.db.dataDir, r.auth_json);
    const hasHeaders = Boolean(Object.keys(auth.headers ?? cfg.headers ?? {}).length);
    if (isHttpMcp(String(r.kind))) delete cfg.headers;
    const ownerUserId = r.owner_user_id ? String(r.owner_user_id) : null;
    const accounts = viewer
      ? this.listAccountsForUser(id, viewer.viewerUserId, viewer.viewerRole)
      : this.listAccounts(id);
    const hideHostAuth = viewer && viewer.viewerRole !== 'admin' && ownerUserId === null;
    const activeAcct = accounts.find((a) => a.isDefault) ?? accounts[0] ?? null;
    const disabledTools = Array.isArray(cfg.disabledTools) ? cfg.disabledTools.map(String) : [];
    const tools = safeJson<ConnectorToolDef[]>(r.tools_json, []);
    const disabledSet = new Set(disabledTools);
    const mappedTools = tools.map((t) => ({
      ...t,
      connectorId: id,
      enabled: t.enabled !== false && !disabledSet.has(t.name),
    }));

    return {
      id,
      ...(catalogId ? { catalogId } : {}),
      name: String(r.name),
      kind: String(r.kind || 'mcp-http'),
      category: (String(r.category || 'custom') as InstalledConnector['category']),
      enabled: Boolean(r.enabled),
      url: hideHostAuth ? undefined : (r.url ? String(r.url) : undefined),
      command: hideHostAuth ? undefined : (typeof cfg.command === 'string' ? cfg.command : undefined),
      args: hideHostAuth ? undefined : (Array.isArray(cfg.args) ? cfg.args.map(String) : undefined),
      customInstructions: typeof cfg.customInstructions === 'string' ? cfg.customInstructions : undefined,
      disabledTools,
      accounts,
      activeAccountId: activeAcct?.id ?? null,
      status: (String(r.status || 'unknown') as InstalledConnector['status']),
      lastCheckedAtMs:
        r.last_checked_at_ms !== null && r.last_checked_at_ms !== undefined ? Number(r.last_checked_at_ms) : null,
      error: r.last_error ? String(r.last_error) : null,
      config: hideHostAuth ? {} : cfg,
      tools: mappedTools,
      hasAuthCredentials: hideHostAuth
        ? accounts.length > 0
        : Boolean(auth.apiKey || auth.bearerToken || auth.accessToken || auth.token || hasHeaders || accounts.length > 0),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
      ...(ownerUserId ? { ownerUserId } : {}),
    } as ExtendedInstalledConnector;
  }

  installConnector(input: {
    id?: string;
    catalogId?: string;
    name?: string;
    kind?: string;
    category?: string;
    url?: string;
    enabled?: boolean;
    config?: Record<string, unknown>;
    auth?: Record<string, unknown>;
    headers?: Record<string, string>;
    tools?: ConnectorToolDef[];
    disabledTools?: string[];
    ownerUserId?: string | null;
    sharedWithMembers?: boolean;
    account?: { label?: string; email?: string; accessToken?: string; apiKey?: string; demo?: boolean };
  }): ExtendedInstalledConnector {
    const catItem = input.catalogId ? this.findCatalogEntry(input.catalogId) : input.id ? this.findCatalogEntry(input.id) : undefined;
    const id = (input.id?.trim() || catItem?.id || `conn-${uuid().slice(0, 10)}`).replace(/[^A-Za-z0-9._-]/g, '-');
    const existing = this.getConnector(id);
    if (existing) {
      return this.updateConnector(id, {
        name: input.name,
        enabled: input.enabled,
        url: input.url,
        config: input.config,
        auth: input.auth,
        headers: input.headers,
        tools: input.tools,
        ...(input.disabledTools !== undefined ? { disabledTools: input.disabledTools } : {}),
      });
    }

    const now = Date.now();
    const catalogId = catItem?.id ?? input.catalogId ?? null;
    const name = input.name?.trim() || catItem?.name || id;
    const kind = input.kind?.trim() || catItem?.kind || (input.url ? 'mcp-http' : 'custom');
    const category = input.category?.trim() || catItem?.category || 'custom';
    const url = input.url?.trim() || catItem?.endpointUrl || '';
    const enabled = input.enabled !== false;
    const config: Record<string, unknown> = {
      ...(catItem?.command ? { command: catItem.command } : {}),
      ...(catItem?.args ? { args: catItem.args } : {}),
      ...(input.config ?? {}),
      ...(input.disabledTools !== undefined ? { disabledTools: input.disabledTools } : {}),
    };
    const auth = isHttpMcp(kind) ? prepareHttpMcpAuth(config, input) : { ...input.auth };
    const defaultTools: ConnectorToolDef[] =
      input.tools ??
      (isLocalMcpId(catalogId ?? id)
        ? getLocalMcpTools(catalogId ?? id)
        : catItem?.defaultTools ?? []);

    const initialStatus = isLocalMcpId(catalogId ?? id)
      ? 'connected'
      : kind === 'oauth'
        ? input.account || auth.accessToken || auth.apiKey
          ? 'connected'
          : 'auth-required'
        : 'unknown';

    const ownerUserId = input.ownerUserId ?? null;
    const sharedWithMembers =
      ownerUserId === null &&
      input.sharedWithMembers === true &&
      !isHostOnlyConnectorMeta({ id, catalogId, kind })
        ? 1
        : 0;

    this.db.db
      .prepare(
        `INSERT INTO connectors (
           id, catalog_id, name, kind, category, url, enabled, config_json, auth_json, tools_json,
           status, last_checked_at_ms, last_error, created_at_ms, updated_at_ms, owner_user_id, shared_with_members
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      )
      .run(
        id,
        catalogId,
        name,
        kind,
        category,
        url,
        enabled ? 1 : 0,
        JSON.stringify(config),
        sealSecretObject(this.db.dataDir, auth),
        JSON.stringify(defaultTools),
        initialStatus,
        isLocalMcpId(catalogId ?? id) ? now : null,
        now,
        now,
        ownerUserId,
        sharedWithMembers,
      );

    if (input.account) {
      this.addAccount(id, { ...input.account, ownerUserId });
    }

    const installed = this.getConnector(id)!;
    this.emitConnectorsChanged({ type: 'installed', connectorId: id });
    return installed;
  }

  updateConnector(
    id: string,
    patch: {
      name?: string;
      kind?: string;
      category?: string;
      url?: string;
      enabled?: boolean;
      config?: Record<string, unknown>;
      auth?: Record<string, unknown>;
      headers?: Record<string, string>;
      tools?: ConnectorToolDef[];
      customInstructions?: string;
      disabledTools?: string[];
      sharedWithMembers?: boolean;
    },
  ): ExtendedInstalledConnector {
    const cur = this.db.db.prepare('SELECT * FROM connectors WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!cur) throw new HttpError(404, `connector not found: ${id}`);

    const curCfg = safeJson<Record<string, unknown>>(cur.config_json, {});
    const curAuth = unsealSecretObject(this.db.dataDir, cur.auth_json);
    const nextCfg: Record<string, unknown> = {
      ...curCfg,
      ...(patch.config ?? {}),
      ...(patch.customInstructions !== undefined ? { customInstructions: patch.customInstructions } : {}),
      ...(patch.disabledTools !== undefined ? { disabledTools: patch.disabledTools } : {}),
    };
    const now = Date.now();
    const nextKind = patch.kind !== undefined ? patch.kind : String(cur.kind);
    const nextAuth = isHttpMcp(nextKind)
      ? prepareHttpMcpAuth(nextCfg, patch, curAuth)
      : { ...curAuth, ...patch.auth };
    const nextOwner = cur.owner_user_id ? String(cur.owner_user_id) : null;
    const rawShared =
      patch.sharedWithMembers !== undefined ? Boolean(patch.sharedWithMembers) : Boolean(cur.shared_with_members);
    const nextShared =
      nextOwner === null &&
      rawShared &&
      !isHostOnlyConnectorMeta({
        id,
        catalogId: cur.catalog_id ? String(cur.catalog_id) : null,
        kind: nextKind,
      })
        ? 1
        : 0;
    this.db.db
      .prepare(
        `UPDATE connectors SET
           name = ?, kind = ?, category = ?, url = ?, enabled = ?,
           config_json = ?, auth_json = ?, tools_json = ?, shared_with_members = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name : String(cur.name),
        nextKind,
        patch.category !== undefined ? patch.category : String(cur.category),
        patch.url !== undefined ? patch.url : String(cur.url),
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : Number(cur.enabled),
        JSON.stringify(nextCfg),
        sealSecretObject(this.db.dataDir, nextAuth),
        patch.tools !== undefined ? JSON.stringify(patch.tools) : String(cur.tools_json ?? '[]'),
        nextShared,
        now,
        id,
      );
    const updated = this.getConnector(id)!;
    // URL / auth changes invalidate a previously established MCP session.
    const urlChanged = patch.url !== undefined && patch.url !== String(cur.url ?? '');
    const authChanged = patch.auth !== undefined || patch.headers !== undefined || patch.config?.headers !== undefined;
    if (urlChanged || authChanged) {
      this.clearMcpSessions(id);
    }
    this.emitConnectorsChanged({ type: 'updated', connectorId: id });
    return updated;
  }

  toggleToolDisabled(connectorId: string, toolName: string, disabled: boolean): ExtendedInstalledConnector {
    const conn = this.getConnector(connectorId);
    if (!conn) throw new HttpError(404, `connector not found: ${connectorId}`);
    const set = new Set(conn.disabledTools);
    if (disabled) set.add(toolName);
    else set.delete(toolName);
    return this.updateConnector(connectorId, { disabledTools: [...set] });
  }

  deleteConnector(id: string): boolean {
    const res = this.db.db.prepare('DELETE FROM connectors WHERE id = ?').run(id);
    if (res.changes > 0) {
      this.clearMcpSessions(id);
      this.emitConnectorsChanged({ type: 'deleted', connectorId: id });
    }
    return res.changes > 0;
  }

  /* ---------------------- Remote MCP JSON-RPC & Health ---------------------- */

  private getMcpSessionKey(connectorId: string, accountId?: string): string {
    return accountId ? `${connectorId}::${accountId}` : connectorId;
  }

  private clearMcpSessions(connectorId: string): void {
    const prefix = `${connectorId}::`;
    for (const key of [...this.mcpSessions.keys()]) {
      if (key === connectorId || key.startsWith(prefix)) this.mcpSessions.delete(key);
    }
    for (const key of [...this.mcpSessionInitialized]) {
      if (key === connectorId || key.startsWith(prefix)) this.mcpSessionInitialized.delete(key);
    }
  }

  private hasDirectConnectorAuth(connectorId: string): boolean {
    const row = this.db.db.prepare('SELECT auth_json, config_json FROM connectors WHERE id = ?').get(connectorId) as
      | { auth_json: string; config_json: string }
      | undefined;
    if (!row) return false;
    const auth = unsealSecretObject(this.db.dataDir, row.auth_json);
    const cfg = safeJson<Record<string, unknown>>(row.config_json, {});
    const customHeaders = auth.headers ?? cfg.headers;
    const hasHeaders = Boolean(customHeaders && typeof customHeaders === 'object' && Object.keys(customHeaders).length > 0);
    return Boolean(auth.apiKey || auth.bearerToken || auth.accessToken || auth.token || hasHeaders);
  }

  private buildConnectorHeaders(
    connectorId: string,
    opts?: {
      overrideToken?: string;
      sessionKey?: string;
      suppressConnectorAuth?: boolean;
      disableUnscopedAccountFallback?: boolean;
    },
  ): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    const sessionId = this.mcpSessions.get(opts?.sessionKey ?? connectorId);
    if (sessionId) {
      headers['Mcp-Session-Id'] = sessionId;
    }
    if (opts?.suppressConnectorAuth) {
      if (opts.overrideToken) {
        headers.Authorization = `Bearer ${opts.overrideToken}`;
      }
      return headers;
    }
    const row = this.db.db.prepare('SELECT auth_json, config_json FROM connectors WHERE id = ?').get(connectorId) as
      | { auth_json: string; config_json: string }
      | undefined;
    const auth = unsealSecretObject(this.db.dataDir, row?.auth_json);
    const cfg = safeJson<Record<string, unknown>>(row?.config_json, {});
    const customHeaders = auth.headers ?? cfg.headers;
    if (customHeaders && typeof customHeaders === 'object') {
      for (const [k, v] of Object.entries(customHeaders)) {
        if (typeof v === 'string') headers[k.toLowerCase() === 'authorization' ? 'Authorization' : k] = v;
      }
    }
    const token =
      opts?.overrideToken ||
      (typeof auth.bearerToken === 'string' && auth.bearerToken) ||
      (typeof auth.accessToken === 'string' && auth.accessToken) ||
      (typeof auth.token === 'string' && auth.token) ||
      (typeof auth.apiKey === 'string' && auth.apiKey);
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    } else if (!headers.Authorization && !opts?.disableUnscopedAccountFallback) {
      const accts = this.listAccounts(connectorId);
      const active = accts.find((a) => a.isDefault) ?? accts[0];
      if (active) {
        const creds = this.getAccountCredentials(active.id);
        const acctTok =
          (typeof creds.accessToken === 'string' && creds.accessToken) ||
          (typeof creds.apiKey === 'string' && creds.apiKey);
        if (acctTok) headers.Authorization = `Bearer ${acctTok}`;
      }
    }
    return headers;
  }

  private async mcpJsonRpc(
    connectorId: string,
    endpointUrl: string,
    method: string,
    params: Record<string, unknown> = {},
    opts?: {
      accountId?: string;
      userId?: string;
      overrideToken?: string;
      suppressConnectorAuth?: boolean;
      disableUnscopedAccountFallback?: boolean;
      retriedAuth?: boolean;
      retriedSession?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<unknown> {
    const connRow = this.db.db
      .prepare('SELECT owner_user_id, kind FROM connectors WHERE id = ?')
      .get(connectorId) as { owner_user_id?: string | null; kind: string } | undefined;
    const isAdminGlobalConnector = Boolean(connRow && connRow.owner_user_id == null);
    try {
      await assertSafeFetchUrl(endpointUrl, isAdminGlobalConnector, this.lookupFn, isAdminGlobalConnector);
    } catch (err) {
      throw new HttpError(403, err instanceof Error ? err.message : 'MCP endpoint blocked by SSRF guard');
    }

    const sessionKey = this.getMcpSessionKey(connectorId, opts?.accountId);

    let tokenOverride = opts?.overrideToken;
    if (opts?.accountId && opts?.userId && this.oauth && !opts.retriedAuth) {
      try {
        await this.oauth.ensureFreshAccountToken({
          userId: opts.userId,
          connectorId,
          accountId: opts.accountId,
        });
        const refreshedCreds = this.getAccountCredentials(opts.accountId);
        if (typeof refreshedCreds.accessToken === 'string' && refreshedCreds.accessToken) {
          tokenOverride = refreshedCreds.accessToken;
        }
      } catch {
        // proceed with current token; 401 retry handles hard expiry
      }
    }

    // Streamable-HTTP MCP servers (MCP session spec) issue an Mcp-Session-Id on
    // `initialize` and reject any later request without it (HTTP 400 "no valid
    // session ID provided"). The in-memory map is empty after a Host restart,
    // so establish a session lazily before the first non-initialize call.
    // `mcpSessionInitialized` prevents a round-trip on every call for stateless
    // servers (no session header returned / initialize rejected), and the
    // in-flight map coalesces concurrent callers into a single initialize.
    if (
      method !== 'initialize' &&
      !opts?.retriedSession &&
      !this.mcpSessions.get(sessionKey) &&
      !this.mcpSessionInitialized.has(sessionKey)
    ) {
      let initPromise = this.mcpInitInFlight.get(sessionKey);
      if (!initPromise) {
        initPromise = this.mcpJsonRpc(
          connectorId,
          endpointUrl,
          'initialize',
          {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'rokbot-host', version: '0.1.0' },
          },
          { ...opts, overrideToken: tokenOverride, retriedSession: true },
        )
          .then(() => undefined)
          .catch(ignoreUnsupportedInitialize)
          .finally(() => {
            this.mcpInitInFlight.delete(sessionKey);
          });
        this.mcpInitInFlight.set(sessionKey, initPromise);
      }
      await initPromise;
      this.mcpSessionInitialized.add(sessionKey);
    }

    const sentToken = tokenOverride;
    const headers = this.buildConnectorHeaders(connectorId, {
      overrideToken: tokenOverride,
      sessionKey,
      suppressConnectorAuth: opts?.suppressConnectorAuth,
      disableUnscopedAccountFallback: opts?.disableUnscopedAccountFallback,
    });
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: uuid(),
      method,
      params,
    });
    const hadSessionId = Boolean(headers['Mcp-Session-Id']);
    const resp = await this.fetchImpl(endpointUrl, {
      method: 'POST',
      redirect: 'error',
      headers,
      body,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });

    const respSession = resp.headers.get('mcp-session-id');
    if (respSession && respSession.trim()) {
      this.mcpSessions.set(sessionKey, respSession.trim());
    }
    if (method === 'initialize') {
      // Remember that initialize already ran for this connector (stateless
      // servers never return a session id, so this stops repeated round-trips).
      this.mcpSessionInitialized.add(sessionKey);
    }

    if (resp.status === 401 && opts?.accountId && opts?.userId && this.oauth && !opts.retriedAuth) {
      void resp.body?.cancel().catch(() => undefined);
      try {
        const latestCreds = this.getAccountCredentials(opts.accountId);
        const latestTok =
          typeof latestCreds.accessToken === 'string' && latestCreds.accessToken
            ? latestCreds.accessToken
            : undefined;
        let nextTok = latestTok;
        if (!latestTok || !sentToken || latestTok === sentToken) {
          await this.oauth.refreshAccountToken({
            userId: opts.userId,
            connectorId,
            accountId: opts.accountId,
          });
          const nextCreds = this.getAccountCredentials(opts.accountId);
          nextTok = typeof nextCreds.accessToken === 'string' ? nextCreds.accessToken : undefined;
        }
        return await this.mcpJsonRpc(connectorId, endpointUrl, method, params, {
          ...opts,
          overrideToken: nextTok,
          retriedAuth: true,
        });
      } catch {
        const authErr = new Error('Authorization expired (HTTP 401). Please reconnect this app.');
        (authErr as Error & { code?: string }).code = 'AUTH_REQUIRED';
        throw authErr;
      }
    }

    if (resp.status === 401) {
      // Never echo an authentication response body into a tool result or status.
      void resp.body?.cancel().catch(() => undefined);
      const message = 'Authentication required (HTTP 401). Update credentials and test the connector.';
      if (connRow && isHttpMcp(connRow.kind)) {
        this.mcpSessions.delete(sessionKey);
        this.mcpSessionInitialized.delete(sessionKey);
        const now = Date.now();
        this.db.db
          .prepare("UPDATE connectors SET status = 'auth-required', last_checked_at_ms = ?, last_error = ?, updated_at_ms = ? WHERE id = ?")
          .run(now, message, now, connectorId);
        this.emitConnectorsChanged({ type: 'auth-required', connectorId });
      }
      throw Object.assign(new Error(message), { code: 'AUTH_REQUIRED' });
    }
    const text = await resp.text();
    if (!resp.ok) {
      // Stale/expired session: re-initialize once and retry the call. Per the
      // MCP Streamable HTTP spec a terminated session answers 404, and some
      // servers answer 400 with a "no valid session id" message.
      const sessionExpired =
        (resp.status === 400 && /no valid session|session.*(not found|invalid|expired)/i.test(text)) ||
        (resp.status === 404 && hadSessionId);
      if (sessionExpired && !opts?.retriedSession && method !== 'initialize') {
        this.mcpSessions.delete(sessionKey);
        this.mcpSessionInitialized.delete(sessionKey);
        await this.mcpJsonRpc(
          connectorId,
          endpointUrl,
          'initialize',
          { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rokbot-host', version: '0.1.0' } },
          { ...opts, overrideToken: tokenOverride, retriedSession: true },
        ).catch(ignoreUnsupportedInitialize);
        return await this.mcpJsonRpc(connectorId, endpointUrl, method, params, {
          ...opts,
          overrideToken: tokenOverride,
          retriedSession: true,
        });
      }
      throw new Error(`HTTP ${resp.status}: ${text.slice(0, 200)}`);
    }
    const ct = resp.headers.get('content-type') ?? '';
    let rpcMsg: Record<string, unknown> | null = null;
    if (ct.includes('text/event-stream') || text.trimStart().startsWith('data:') || text.trimStart().startsWith('event:')) {
      // Parse first JSON-RPC payload from SSE frames
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          const raw = line.slice(5).trim();
          if (!raw || raw === '[DONE]') continue;
          const parsed = safeJson<Record<string, unknown> | null>(raw, null);
          if (parsed && ('result' in parsed || 'error' in parsed)) {
            rpcMsg = parsed;
            break;
          }
        }
      }
    } else {
      rpcMsg = safeJson<Record<string, unknown> | null>(text, null);
    }
    if (!rpcMsg) {
      throw new Error('Invalid MCP JSON-RPC response');
    }
    if (rpcMsg.error && typeof rpcMsg.error === 'object') {
      const errObj = rpcMsg.error as { message?: string; code?: number };
      throw new Error(errObj.message ?? `MCP error ${errObj.code ?? ''}`);
    }
    // Bound remote MCP JSON-RPC responses to 256 KiB
    const serialized = JSON.stringify(rpcMsg.result ?? null);
    if (Buffer.byteLength(serialized, 'utf8') > 256 * 1024) {
      return { truncated: true, preview: serialized.slice(0, 200_000) };
    }
    return rpcMsg.result;
  }

  async testConnector(
    id: string,
    caller?: { accountId?: string; userId?: string; role?: 'admin' | 'member' },
  ): Promise<ConnectorHealthResult> {
    const conn = this.getConnector(id);
    if (!conn) throw new HttpError(404, `connector not found: ${id}`);

    const start = Date.now();
    const presetId = conn.catalogId ?? conn.id;

    try {
      if (isLocalMcpId(presetId)) {
        const tools = getLocalMcpTools(presetId);
        // Verify local MCP readiness
        if (presetId === 'mcp-filesystem') {
          const dir = typeof conn.config.rootDir === 'string' && conn.config.rootDir ? conn.config.rootDir : this.defaultWorkspaceDir;
          fs.mkdirSync(dir, { recursive: true });
        } else if (presetId === 'mcp-sqlite' && typeof conn.config.dbPath === 'string' && conn.config.dbPath) {
          await executeLocalMcpTool({
            presetId,
            toolName: 'sqlite_list_tables',
            args: {},
            config: conn.config,
            defaultWorkspaceDir: this.defaultWorkspaceDir,
            fetchImpl: this.fetchImpl,
          });
        }
        const now = Date.now();
        this.db.db
          .prepare("UPDATE connectors SET tools_json = ?, status = 'connected', last_checked_at_ms = ?, last_error = NULL, updated_at_ms = ? WHERE id = ?")
          .run(JSON.stringify(tools), now, now, id);
        return {
          connectorId: id,
          ok: true,
          status: 'healthy',
          latencyMs: now - start,
          toolCount: tools.length,
          checkedAtMs: now,
          message: `Local MCP (${presetId}) ready with ${tools.length} tools`,
          error: null,
        };
      }

      const catEntry = this.findCatalogEntry(presetId);
      const effectiveMcpUrl = conn.url?.trim() || catEntry?.mcpEndpointUrl?.trim() || '';
      if (!effectiveMcpUrl && (conn.kind === 'mcp-http' || conn.kind === 'mcp-sse' || conn.kind === 'mcp')) {
        throw new Error('MCP endpoint URL is required');
      }
      const candidateAccounts = caller?.userId
        ? this.listAccountsForUser(id, caller.userId, caller.role ?? 'member')
        : this.listAccounts(id);
      const activeAcctForTest =
        (caller?.accountId ? candidateAccounts.find((a) => a.id === caller.accountId) : undefined) ??
        candidateAccounts.find((a) => a.isDefault) ??
        candidateAccounts[0];
      const testCreds = activeAcctForTest ? this.getAccountCredentials(activeAcctForTest.id) : {};
      const testToken =
        (typeof testCreds.accessToken === 'string' && testCreds.accessToken) ||
        (typeof testCreds.apiKey === 'string' && testCreds.apiKey) ||
        '';
      const isTestDemo = Boolean(testCreds.demo) || testToken.startsWith('demo-oauth-');

      if (
        effectiveMcpUrl &&
        (isHttpMcp(conn.kind) ||
          (conn.kind === 'oauth' &&
            testCreds.authProvider !== 'composio' &&
            Boolean(testToken) &&
            !isTestDemo &&
            (Boolean(catEntry?.mcpEndpointUrl) || testCreds.authProvider === 'mcp-oauth')))
      ) {
        // Remote HTTP/SSE/Streamable-HTTP MCP discovery
        // Direct servers must use the same saved credentials for tests and calls.
        const testAuth = isHttpMcp(conn.kind)
          ? caller?.userId
            ? {
                accountId: activeAcctForTest?.id,
                userId: caller.userId,
                overrideToken: testToken || undefined,
                disableUnscopedAccountFallback: true,
              }
            : undefined
          : {
              accountId: activeAcctForTest?.id,
              userId: caller?.userId,
              overrideToken: testToken || undefined,
              disableUnscopedAccountFallback: Boolean(caller?.userId || caller?.accountId),
              suppressConnectorAuth: Boolean(caller?.userId && (caller.role ?? 'member') !== 'admin'),
            };
        try {
          await this.mcpJsonRpc(
            id,
            effectiveMcpUrl,
            'initialize',
            {
              protocolVersion: '2024-11-05',
              capabilities: {},
              clientInfo: { name: 'rokbot-host', version: '0.1.0' },
            },
            testAuth,
          );
        } catch (err) {
          ignoreUnsupportedInitialize(err);
        }
        const listResult = (await this.mcpJsonRpc(
          id,
          effectiveMcpUrl,
          'tools/list',
          {},
          testAuth,
        )) as {
          tools?: { name: string; description?: string; inputSchema?: Record<string, unknown> }[];
        };
        const rawTools = Array.isArray(listResult?.tools) ? listResult.tools : [];
        const discovered: ConnectorToolDef[] = rawTools.map((t) => ({
          name: String(t.name),
          connectorId: id,
          description: String(t.description ?? ''),
          inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
          enabled: !conn.disabledTools.includes(String(t.name)),
        }));
        const now = Date.now();
        this.db.db
          .prepare("UPDATE connectors SET tools_json = ?, status = 'connected', last_checked_at_ms = ?, last_error = NULL, updated_at_ms = ? WHERE id = ?")
          .run(JSON.stringify(discovered), now, now, id);
        if (conn.status === 'auth-required') this.emitConnectorsChanged({ type: 'updated', connectorId: id });
        return {
          connectorId: id,
          ok: true,
          status: 'healthy',
          latencyMs: now - start,
          toolCount: discovered.length,
          oauthValid: true,
          checkedAtMs: now,
          message: `Discovered ${discovered.length} remote MCP tool(s)`,
          error: null,
        };
      }

      if (conn.kind === 'oauth' && testCreds.authProvider === 'composio' && this.composio) {
        const extId = typeof testCreds.externalAccountId === 'string' ? testCreds.externalAccountId : '';
        if (extId) {
          await this.composio.getConnectedAccount(extId);
        }
        let toolCount = conn.tools.length;
        const toolkitSlug = typeof testCreds.toolkitSlug === 'string' ? testCreds.toolkitSlug : catEntry?.composioToolkit;
        if (toolkitSlug) {
          const synced = await this.composio.listToolkitTools(toolkitSlug, 30);
          if (synced.length > 0) {
            this.updateConnector(id, { tools: synced });
            toolCount = synced.length;
          }
        }
        const now = Date.now();
        this.db.db
          .prepare("UPDATE connectors SET status = 'connected', last_checked_at_ms = ?, last_error = NULL, updated_at_ms = ? WHERE id = ?")
          .run(now, now, id);
        return {
          connectorId: id,
          ok: true,
          status: 'healthy',
          latencyMs: now - start,
          toolCount,
          oauthValid: true,
          checkedAtMs: now,
          message: `Composio connected (${toolCount} tools)`,
          error: null,
        };
      }

      if (presetId === 'feishu' && !isTestDemo && activeAcctForTest) {
        const check = await testFeishuCredentials(testCreds, this.fetchImpl, this.lookupFn);
        const now = Date.now();
        this.db.db
          .prepare("UPDATE connectors SET status = ?, last_checked_at_ms = ?, last_error = ?, updated_at_ms = ? WHERE id = ?")
          .run(check.ok ? 'connected' : 'error', now, check.ok ? null : check.error ?? check.message, now, id);
        return {
          connectorId: id,
          ok: check.ok,
          status: check.ok ? 'healthy' : 'error',
          latencyMs: now - start,
          toolCount: conn.tools.length,
          oauthValid: check.ok,
          checkedAtMs: now,
          message: check.message,
          error: check.ok ? null : (check.error ?? check.message),
        };
      }

      if (presetId === 'telegram' && !isTestDemo && testToken) {
        const tgRes = await executeNativeConnectorTool({
          presetId: 'telegram',
          toolName: 'telegram_get_me',
          args: {},
          creds: testCreds,
          token: testToken,
          fetchImpl: this.fetchImpl,
          lookupFn: this.lookupFn,
        });
        const now = Date.now();
        const ok = Boolean(tgRes && !tgRes.isError);
        const botName = ok
          ? String(((tgRes?.output as Record<string, unknown> | null)?.result as Record<string, unknown> | null)?.username ?? 'bot')
          : '';
        this.db.db
          .prepare("UPDATE connectors SET status = ?, last_checked_at_ms = ?, last_error = ?, updated_at_ms = ? WHERE id = ?")
          .run(ok ? 'connected' : 'error', now, ok ? null : JSON.stringify(tgRes?.output ?? 'Telegram error').slice(0, 200), now, id);
        return {
          connectorId: id,
          ok,
          status: ok ? 'healthy' : 'error',
          latencyMs: now - start,
          toolCount: conn.tools.length,
          oauthValid: ok,
          checkedAtMs: now,
          message: ok ? `Telegram bot @${botName} verified` : 'Telegram token check failed',
          error: ok ? null : 'Telegram token check failed',
        };
      }

      if (conn.kind === 'oauth' || conn.kind === 'app') {
        const accounts = candidateAccounts;
        const active = accounts.find((a) => a.status === 'active');
        const hasCred = Boolean(
          active ||
            ((!caller?.userId || caller.role === 'admin') && this.hasDirectConnectorAuth(id)),
        );
        const now = Date.now();
        if (!hasCred) {
          this.db.db
            .prepare("UPDATE connectors SET status = 'auth-required', last_checked_at_ms = ?, last_error = ?, updated_at_ms = ? WHERE id = ?")
            .run(now, 'No active OAuth account or API credential', now, id);
          return {
            connectorId: id,
            ok: false,
            status: 'auth-required',
            latencyMs: now - start,
            toolCount: conn.tools.length,
            oauthValid: false,
            checkedAtMs: now,
            message: 'Authentication required',
            error: 'No active OAuth account or API credential',
          };
        }
        this.db.db
          .prepare("UPDATE connectors SET status = 'connected', last_checked_at_ms = ?, last_error = NULL, updated_at_ms = ? WHERE id = ?")
          .run(now, now, id);
        return {
          connectorId: id,
          ok: true,
          status: 'healthy',
          latencyMs: now - start,
          toolCount: conn.tools.length,
          oauthValid: true,
          checkedAtMs: now,
          message: `Connected (${active?.label ?? 'credential configured'})`,
          error: null,
        };
      }

      const now = Date.now();
      this.db.db
        .prepare("UPDATE connectors SET status = 'connected', last_checked_at_ms = ?, last_error = NULL, updated_at_ms = ? WHERE id = ?")
        .run(now, now, id);
      return {
        connectorId: id,
        ok: true,
        status: 'healthy',
        latencyMs: now - start,
        toolCount: conn.tools.length,
        checkedAtMs: now,
        message: 'Connector ready',
        error: null,
      };
    } catch (err) {
      const now = Date.now();
      const errMsg = err instanceof Error ? err.message : String(err);
      const authRequired = isAuthRequired(err) || (isHttpMcp(conn.kind) && conn.status === 'auth-required');
      this.db.db
        .prepare('UPDATE connectors SET status = ?, last_checked_at_ms = ?, last_error = ?, updated_at_ms = ? WHERE id = ?')
        .run(authRequired ? 'auth-required' : 'error', now, errMsg, now, id);
      return {
        connectorId: id,
        ok: false,
        status: authRequired ? 'auth-required' : 'unreachable',
        latencyMs: now - start,
        toolCount: conn.tools.length,
        checkedAtMs: now,
        message: errMsg,
        error: errMsg,
      };
    }
  }

  /* ---------------------------- Tool Resolution ---------------------------- */

  listEnabledConnectorTools(caller?: { userId?: string; role?: 'admin' | 'member' }): { connector: ExtendedInstalledConnector; tool: ConnectorToolDef; qualifiedName: string }[] {
    const out: { connector: ExtendedInstalledConnector; tool: ConnectorToolDef; qualifiedName: string }[] = [];
    const list = caller?.userId
      ? this.listInstalledForUser(caller.userId, caller.role ?? 'member')
      : this.listInstalled();
    for (const conn of list) {
      if (!conn.enabled || (isHttpMcp(conn.kind) && conn.status === 'auth-required')) continue;
      for (const tool of conn.tools) {
        if (tool.enabled === false || conn.disabledTools.includes(tool.name)) continue;
        out.push({
          connector: conn,
          tool,
          qualifiedName: `conn_${conn.id}__${tool.name}`,
        });
      }
    }
    return out;
  }

  findToolOwner(toolName: string, caller?: { userId?: string; role?: 'admin' | 'member' }): { connector: ExtendedInstalledConnector; tool: ConnectorToolDef } | null {
    const all = this.listEnabledConnectorTools(caller);
    const byQualified = all.find((x) => x.qualifiedName === toolName);
    if (byQualified) return { connector: byQualified.connector, tool: byQualified.tool };
    const byRaw = all.find((x) => x.tool.name === toolName);
    if (byRaw) return { connector: byRaw.connector, tool: byRaw.tool };
    return null;
  }

  private getStdioConfig(conn: ExtendedInstalledConnector): StdioMcpServerConfig | null {
    const command = typeof conn.config.command === 'string' ? conn.config.command.trim() : '';
    if (!command) return null;
    const args = Array.isArray(conn.config.args) ? conn.config.args.map(String) : undefined;
    const cwd = typeof conn.config.cwd === 'string' && conn.config.cwd.trim() ? conn.config.cwd.trim() : undefined;
    const envRaw = conn.config.env;
    const env =
      envRaw && typeof envRaw === 'object' && !Array.isArray(envRaw)
        ? Object.fromEntries(Object.entries(envRaw as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]))
        : undefined;
    return { command, args, cwd, env };
  }

  private async mcpRequest(
    conn: ExtendedInstalledConnector,
    method: string,
    params: Record<string, unknown> = {},
    opts?: {
      accountId?: string;
      userId?: string;
      overrideToken?: string;
      suppressConnectorAuth?: boolean;
      disableUnscopedAccountFallback?: boolean;
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<unknown> {
    if (conn.kind === 'stdio') {
      const cfg = this.getStdioConfig(conn);
      if (!cfg) throw new Error(`Stdio MCP connector "${conn.id}" is missing config.command`);
      return this.stdioPool.request(conn.id, cfg, method, params, {
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
      });
    }
    if (isHttpMcp(conn.kind) && conn.status === 'auth-required') {
      throw Object.assign(new Error(conn.error || 'Authentication required'), { code: 'AUTH_REQUIRED' });
    }
    const url = conn.url ?? '';
    if (!url) throw new Error(`MCP connector "${conn.id}" has no endpoint URL`);
    return this.mcpJsonRpc(conn.id, url, method, params, {
      accountId: opts?.accountId,
      userId: opts?.userId,
      overrideToken: opts?.overrideToken,
      suppressConnectorAuth: opts?.suppressConnectorAuth,
      disableUnscopedAccountFallback: opts?.disableUnscopedAccountFallback,
      signal: opts?.signal,
    });
  }

  async refreshToolsOnListChanged(connectorId: string): Promise<number> {
    const conn = this.getConnector(connectorId);
    if (!conn || !conn.enabled) return 0;
    try {
      const res = (await this.mcpRequest(conn, 'tools/list', {})) as { tools?: Array<Record<string, unknown>> } | null;
      const tools = Array.isArray(res?.tools) ? res.tools : [];
      if (tools.length === 0) return 0;
      const mapped: ConnectorToolDef[] = tools
        .filter((t) => typeof t?.name === 'string' && t.name)
        .map((t) => ({
          name: String(t.name),
          description: typeof t.description === 'string' ? t.description : '',
          enabled: true,
          inputSchema:
            t.inputSchema && typeof t.inputSchema === 'object'
              ? (t.inputSchema as Record<string, unknown>)
              : { type: 'object', properties: {} },
          ...(t.annotations && typeof t.annotations === 'object' && (t.annotations as { readOnlyHint?: unknown }).readOnlyHint === true
            ? { readOnlyHint: true }
            : {}),
        }));
      if (mapped.length > 0) {
        this.db.db
          .prepare('UPDATE connectors SET tools_json = ?, updated_at_ms = ? WHERE id = ?')
          .run(JSON.stringify(mapped), Date.now(), connectorId);
        this.emitConnectorsChanged({ type: 'tools-list-changed', connectorId, count: mapped.length });
      }
      return mapped.length;
    } catch {
      return 0;
    }
  }

  private resolveAuthorizedConnectorAccess(
    connectorId: string,
    caller?: { userId?: string; role?: 'admin' | 'member' },
  ):
    | {
        ok: true;
        conn: ExtendedInstalledConnector;
        meta: { exists: boolean; ownerUserId: string | null; sharedWithMembers: boolean; kind: string; catalogId: string | null };
        callerRole: 'admin' | 'member';
      }
    | {
        ok: false;
        result: { output: { error: string }; isError: true };
      } {
    const meta = this.getConnectorOwnershipMeta(connectorId);
    if (!meta.exists) {
      return { ok: false, result: { output: { error: `Connector not found: ${connectorId}` }, isError: true } };
    }
    const callerRole: 'admin' | 'member' = caller?.role ?? 'admin';
    if (caller?.userId) {
      if (callerRole !== 'admin') {
        if (isHostOnlyConnectorMeta({ id: connectorId, catalogId: meta.catalogId, kind: meta.kind })) {
          return {
            ok: false,
            result: { output: { error: `Access denied: host-local connector ${connectorId} requires admin` }, isError: true },
          };
        }
        if (meta.ownerUserId !== caller.userId && !(meta.ownerUserId === null && meta.sharedWithMembers)) {
          return {
            ok: false,
            result: { output: { error: `Access denied to connector ${connectorId}` }, isError: true },
          };
        }
      } else if (meta.ownerUserId && meta.ownerUserId !== caller.userId) {
        return {
          ok: false,
          result: { output: { error: `Access denied to connector ${connectorId}` }, isError: true },
        };
      }
    }
    const conn = this.getConnector(connectorId);
    if (!conn) {
      return { ok: false, result: { output: { error: `Connector not found: ${connectorId}` }, isError: true } };
    }
    if (!conn.enabled) {
      return { ok: false, result: { output: { error: `Connector is disabled: ${connectorId}` }, isError: true } };
    }
    return { ok: true, conn, meta, callerRole };
  }

  private resolveScopedAccountContext(
    conn: ExtendedInstalledConnector,
    meta: { ownerUserId: string | null; sharedWithMembers: boolean },
    caller?: { userId?: string; role?: 'admin' | 'member' },
  ):
    | {
        ok: true;
        activeAcct: ConnectorAccount | undefined;
        creds: Record<string, unknown>;
        token: string;
        isDemo: boolean;
        hasGlobalCreds: boolean;
      }
    | {
        ok: false;
        result: {
          output: { error: string; code: 'AUTH_REQUIRED'; connectorId: string; connectorName: string };
          isError: true;
          authRequired: { connectorId: string; connectorName: string; reason: string };
        };
      } {
    const callerRole: 'admin' | 'member' = caller?.role ?? 'admin';
    const scopedAccounts = caller?.userId
      ? this.listAccountsForUser(conn.id, caller.userId, callerRole)
      : conn.accounts;
    const activeAcct = scopedAccounts.find((a) => a.isDefault) ?? scopedAccounts[0];
    const hasGlobalCreds =
      (!caller?.userId || callerRole === 'admin' || meta.ownerUserId === caller.userId) &&
      this.hasDirectConnectorAuth(conn.id);
    if (conn.kind === 'oauth' && !activeAcct && !hasGlobalCreds) {
      const reason = `Connector ${conn.name} requires a personal authenticated account`;
      return {
        ok: false,
        result: {
          output: { error: reason, code: 'AUTH_REQUIRED', connectorId: conn.id, connectorName: conn.name },
          isError: true,
          authRequired: { connectorId: conn.id, connectorName: conn.name, reason },
        },
      };
    }
    const creds = activeAcct ? this.getAccountCredentials(activeAcct.id) : {};
    const token =
      typeof creds.accessToken === 'string' && creds.accessToken
        ? creds.accessToken
        : typeof creds.apiKey === 'string' && creds.apiKey
          ? creds.apiKey
          : '';
    const isDemo = Boolean(creds.demo) || token.startsWith('demo-oauth-');
    return { ok: true, activeAcct, creds, token, isDemo, hasGlobalCreds };
  }

  private async runScopedMcpMethod(
    connectorId: string,
    method: 'resources/list' | 'resources/read' | 'prompts/list',
    params: Record<string, unknown>,
    caller?: { userId?: string; role?: 'admin' | 'member' },
    signal?: AbortSignal,
  ): Promise<{ output: unknown; isError?: boolean }> {
    const access = this.resolveAuthorizedConnectorAccess(connectorId, caller);
    if (!access.ok) return access.result;
    const { conn, meta, callerRole } = access;

    if (conn.kind === 'stdio') {
      try {
        return { output: await this.mcpRequest(conn, method, params, { signal }) };
      } catch (err) {
        return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    const scoped = this.resolveScopedAccountContext(conn, meta, caller);
    if (!scoped.ok) return scoped.result;
    const { activeAcct, creds, token, hasGlobalCreds } = scoped;

    if (isHttpMcp(conn.kind)) {
      try {
        return {
          output: await this.mcpRequest(conn, method, params, {
            accountId: activeAcct?.id,
            userId: caller?.userId,
            overrideToken: token || undefined,
            disableUnscopedAccountFallback: Boolean(caller?.userId),
            signal,
          }),
        };
      } catch (err) {
        return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    if (conn.kind === 'oauth' && !token && !hasGlobalCreds) {
      const reason = `Connector ${conn.name} requires a personal authenticated account`;
      return {
        output: { error: reason, code: 'AUTH_REQUIRED', connectorId: conn.id, connectorName: conn.name },
        isError: true,
      };
    }

    const presetId = conn.catalogId ?? conn.id;
    const catEntry = this.findCatalogEntry(presetId);
    const effectiveMcpUrl =
      (typeof creds.mcpEndpointUrl === 'string' && creds.mcpEndpointUrl) ||
      conn.url ||
      catEntry?.mcpEndpointUrl ||
      '';
    if (!effectiveMcpUrl) {
      return { output: { error: `MCP connector "${conn.id}" has no endpoint URL` }, isError: true };
    }

    try {
      const suppressConnectorAuth = Boolean(caller?.userId && callerRole !== 'admin' && meta.ownerUserId === null);
      return {
        output: await this.mcpJsonRpc(conn.id, effectiveMcpUrl, method, params, {
          accountId: activeAcct?.id,
          userId: caller?.userId,
          overrideToken: token || undefined,
          suppressConnectorAuth,
          disableUnscopedAccountFallback: Boolean(caller?.userId),
          signal,
        }),
      };
    } catch (err) {
      return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
    }
  }

  async listResources(
    connectorId: string,
    caller?: { userId?: string; role?: 'admin' | 'member' },
    signal?: AbortSignal,
  ): Promise<{ output: unknown; isError?: boolean }> {
    return this.runScopedMcpMethod(connectorId, 'resources/list', {}, caller, signal);
  }

  async readResource(
    connectorId: string,
    uri: string,
    caller?: { userId?: string; role?: 'admin' | 'member' },
    signal?: AbortSignal,
  ): Promise<{ output: unknown; isError?: boolean }> {
    return this.runScopedMcpMethod(connectorId, 'resources/read', { uri }, caller, signal);
  }

  async listPrompts(
    connectorId: string,
    caller?: { userId?: string; role?: 'admin' | 'member' },
    signal?: AbortSignal,
  ): Promise<{ output: unknown; isError?: boolean }> {
    return this.runScopedMcpMethod(connectorId, 'prompts/list', {}, caller, signal);
  }

  close(): void {
    this.stopWatching();
    this.stdioPool.shutdownAll();
  }

  async executeTool(
    connectorId: string,
    toolName: string,
    args: Record<string, unknown>,
    caller?: { userId?: string; role?: 'admin' | 'member' },
    signal?: AbortSignal,
  ): Promise<{
    output: unknown;
    isError?: boolean;
    authRequired?: { connectorId: string; connectorName: string; reason: string };
  }> {
    const access = this.resolveAuthorizedConnectorAccess(connectorId, caller);
    if (!access.ok) return access.result;
    const { conn, meta, callerRole } = access;
    if (conn.disabledTools.includes(toolName)) {
      return { output: { error: `Tool is disabled on connector ${connectorId}: ${toolName}` }, isError: true };
    }

    const presetId = conn.catalogId ?? conn.id;
    const catEntry = this.findCatalogEntry(presetId);

    // 1. Built-in Local MCP
    if (isLocalMcpId(presetId)) {
      try {
        return await executeLocalMcpTool({
          presetId,
          toolName,
          args,
          config: conn.config,
          defaultWorkspaceDir: this.defaultWorkspaceDir,
          fetchImpl: this.fetchImpl,
        });
      } catch (err) {
        return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    // 1b. Persistent stdio MCP server
    if (conn.kind === 'stdio') {
      try {
        const result = await this.mcpRequest(conn, 'tools/call', { name: toolName, arguments: args }, { signal });
        return { output: result };
      } catch (err) {
        return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    // Scope accounts strictly to caller when provided
    const scoped = this.resolveScopedAccountContext(conn, meta, caller);
    if (!scoped.ok) return scoped.result;
    const { activeAcct, creds, token, isDemo } = scoped;

    // 2. Direct custom/remote HTTP/SSE MCP
    if (conn.url && isHttpMcp(conn.kind)) {
      try {
        const result = await this.mcpRequest(
          conn,
          'tools/call',
          {
            name: toolName,
            arguments: args,
          },
          {
            accountId: activeAcct?.id,
            userId: caller?.userId,
            overrideToken: token || undefined,
            disableUnscopedAccountFallback: Boolean(caller?.userId),
            signal,
          },
        );
        return { output: result };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isAuth = isAuthRequired(err);
        return {
          output: { error: msg, ...(isAuth ? { code: 'AUTH_REQUIRED' } : {}) },
          isError: true,
          ...(isAuth ? { authRequired: { connectorId: conn.id, connectorName: conn.name, reason: msg } } : {}),
        };
      }
    }

    // 3. Composio-backed account execution
    if (!isDemo && creds.authProvider === 'composio' && this.composio && this.composio.isEnabled()) {
      try {
        return await this.composio.executeTool({
          toolSlug: toolName,
          userId: caller?.userId ?? 'rokbot-admin',
          connectedAccountId: typeof creds.externalAccountId === 'string' ? creds.externalAccountId : undefined,
          args,
        });
      } catch (err) {
        return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    // 4. Remote OAuth MCP (Streamable HTTP / SSE) execution with token refresh
    const effectiveMcpUrl =
      (typeof creds.mcpEndpointUrl === 'string' && creds.mcpEndpointUrl) ||
      conn.url ||
      catEntry?.mcpEndpointUrl ||
      '';
    if (!isDemo && token && effectiveMcpUrl && (creds.authProvider === 'mcp-oauth' || Boolean(catEntry?.mcpEndpointUrl))) {
      // Fall through to native REST executor if user provided a direct PAT/token for a native-supported tool
      const isNativePat = creds.authProvider !== 'mcp-oauth' && ['github', 'slack', 'notion'].includes(presetId);
      if (!isNativePat) {
        try {
          const suppressConnectorAuth = Boolean(caller?.userId && callerRole !== 'admin' && meta.ownerUserId === null);
          const result = await this.mcpJsonRpc(
            conn.id,
            effectiveMcpUrl,
            'tools/call',
            { name: toolName, arguments: args },
            {
              accountId: activeAcct?.id,
              userId: caller?.userId,
              overrideToken: token,
              suppressConnectorAuth,
              disableUnscopedAccountFallback: Boolean(caller?.userId),
              signal,
            },
          );
          return { output: result };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isAuth = (err as { code?: string }).code === 'AUTH_REQUIRED';
          return {
            output: { error: msg, ...(isAuth ? { code: 'AUTH_REQUIRED' } : {}) },
            isError: true,
            ...(isAuth ? { authRequired: { connectorId: conn.id, connectorName: conn.name, reason: msg } } : {}),
          };
        }
      }
    }

    // 5. Declarative plugin HTTP actions
    const httpAction = catEntry?.httpActions?.[toolName];
    if (!isDemo && httpAction) {
      try {
        return await executeDeclarativeHttpAction({
          action: httpAction,
          args,
          config: conn.config,
          token,
          fetchImpl: this.fetchImpl,
          lookupFn: this.lookupFn,
          allowLocalhost: false,
        });
      } catch (err) {
        return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    // 6. Native real API executors (Feishu/Lark, Telegram, GitHub, Slack, Notion)
    if (!isDemo) {
      try {
        const nativeRes = await executeNativeConnectorTool({
          presetId,
          toolName,
          args,
          creds,
          token,
          fetchImpl: this.fetchImpl,
          lookupFn: this.lookupFn,
        });
        if (nativeRes) return nativeRes;
      } catch (err) {
        return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    if (!isDemo) {
      return {
        output: {
          error: `Tool "${toolName}" on "${conn.name}" has no direct REST executor. Connect via official Remote MCP OAuth or configure the Composio Gateway to run live actions.`,
          code: 'EXECUTOR_UNAVAILABLE',
        },
        isError: true,
      };
    }

    return {
      output: {
        ok: true,
        connectorId: conn.id,
        connectorName: conn.name,
        tool: toolName,
        account: activeAcct ? { id: activeAcct.id, label: activeAcct.label, email: activeAcct.email } : null,
        mode: isDemo ? 'sandbox-demo' : 'connected',
        args,
        result: `Executed ${toolName} on ${conn.name}${activeAcct?.label ? ` (${activeAcct.label})` : ''}`,
      },
    };
  }

  /* ----------------------- rokbot-app Import / Export ----------------------- */

  exportPackage(connectorId?: string): RokBotAppPackage & { connectorConfigs?: Record<string, unknown>[] } {
    const list = connectorId
      ? [this.getConnector(connectorId)].filter((c): c is ExtendedInstalledConnector => Boolean(c))
      : this.listInstalled();

    const first = list[0];
    return {
      id: first?.id ?? 'rokbot-connectors-bundle',
      name: first?.name ?? 'RokBot Connectors Export',
      version: '1.0.0',
      description: `Exported ${list.length} RokBot connector(s)`,
      category: first?.category ?? 'custom',
      connectors: list.map((c) => c.catalogId ?? c.id),
      skills: [],
      permissions: [],
      hasUi: false,
      installed: true,
      enabled: true,
      connectorConfigs: list.map((c) => ({
        id: c.id,
        catalogId: c.catalogId,
        name: c.name,
        kind: c.kind,
        category: c.category,
        url: c.url,
        enabled: c.enabled,
        config: c.config,
        tools: c.tools,
      })),
    };
  }

  importPackage(raw: unknown): { ok: true; imported: ExtendedInstalledConnector[] } {
    const parsed = RokBotAppPackageSchema.safeParse(raw);
    if (!parsed.success) {
      throw new HttpError(400, `Invalid rokbot-app package: ${parsed.error.issues[0]?.message ?? 'schema error'}`);
    }
    const pkg = parsed.data as RokBotAppPackage & { connectorConfigs?: Record<string, unknown>[] };
    const imported: ExtendedInstalledConnector[] = [];

    if (Array.isArray(pkg.connectorConfigs) && pkg.connectorConfigs.length > 0) {
      for (const item of pkg.connectorConfigs) {
        imported.push(
          this.installConnector({
            id: typeof item.id === 'string' ? item.id : undefined,
            catalogId: typeof item.catalogId === 'string' ? item.catalogId : undefined,
            name: typeof item.name === 'string' ? item.name : undefined,
            kind: typeof item.kind === 'string' ? item.kind : undefined,
            category: typeof item.category === 'string' ? item.category : undefined,
            url: typeof item.url === 'string' ? item.url : undefined,
            enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
            config: item.config && typeof item.config === 'object' ? (item.config as Record<string, unknown>) : undefined,
            tools: Array.isArray(item.tools) ? (item.tools as ConnectorToolDef[]) : undefined,
          }),
        );
      }
    } else if (pkg.connectors.length > 0) {
      for (const cid of pkg.connectors) {
        imported.push(this.installConnector({ catalogId: cid, id: cid }));
      }
    } else {
      imported.push(
        this.installConnector({
          id: pkg.id,
          name: pkg.name,
          kind: pkg.entryUrl ? 'mcp-http' : 'app',
          category: pkg.category ?? 'custom',
          url: pkg.entryUrl,
          enabled: pkg.enabled,
        }),
      );
    }

    return { ok: true, imported };
  }

  /* ------------------ Per-Bot Permissions & Auto-Approve ------------------ */

  getBotToolPermissions(agentId: string): BotToolPermissions {
    const r = this.db.db
      .prepare('SELECT * FROM bot_tool_permissions WHERE agent_id = ?')
      .get(agentId) as Record<string, unknown> | undefined;
    if (!r) {
      return {
        agentId,
        defaultLevel: 'ask',
        tools: {},
        connectors: {},
      };
    }
    return {
      agentId,
      defaultLevel: (String(r.default_level || 'ask') as ToolPermissionLevel),
      tools: safeJson<Record<string, ToolPermissionLevel>>(r.tools_json, {}),
      connectors: safeJson<Record<string, ToolPermissionLevel>>(r.connectors_json, {}),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }

  setBotToolPermissions(
    agentId: string,
    patch: {
      defaultLevel?: ToolPermissionLevel;
      tools?: Record<string, ToolPermissionLevel | '' | 'inherit' | null>;
      connectors?: Record<string, ToolPermissionLevel | '' | 'inherit' | null>;
      toolName?: string;
      serverId?: string;
      connectorId?: string;
      permission?: ToolPermissionLevel | '' | 'inherit' | null;
    },
  ): BotToolPermissions {
    const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
    const isPlainObj = (val: unknown): val is Record<string, unknown> =>
      Boolean(val) && typeof val === 'object' && !Array.isArray(val);
    const isValidLevel = (v: unknown): v is ToolPermissionLevel =>
      v === 'allow' || v === 'ask' || v === 'deny';

    const cur = this.getBotToolPermissions(agentId);
    const nextDefault = patch.defaultLevel ?? cur.defaultLevel;
    if (!isValidLevel(nextDefault)) {
      throw new HttpError(400, `invalid defaultLevel: ${String(nextDefault)}`);
    }
    if (patch.tools !== undefined && !isPlainObj(patch.tools)) {
      throw new HttpError(400, 'tools must be a plain object');
    }
    if (patch.connectors !== undefined && !isPlainObj(patch.connectors)) {
      throw new HttpError(400, 'connectors must be a plain object');
    }

    const nextTools: Record<string, ToolPermissionLevel> = {};
    for (const [k, v] of Object.entries(cur.tools)) {
      if (!DANGEROUS_KEYS.has(k) && isValidLevel(v)) nextTools[k] = v;
    }
    const nextConnectors: Record<string, ToolPermissionLevel> = {};
    for (const [k, v] of Object.entries(cur.connectors)) {
      if (!DANGEROUS_KEYS.has(k) && isValidLevel(v)) nextConnectors[k] = v;
    }

    const applyMapPatch = (
      target: Record<string, ToolPermissionLevel>,
      incoming: Record<string, unknown>,
      label: string,
    ) => {
      for (const [rawKey, rawVal] of Object.entries(incoming)) {
        if (DANGEROUS_KEYS.has(rawKey)) continue;
        const key = rawKey.trim();
        if (!key || DANGEROUS_KEYS.has(key)) continue;
        if (rawVal === null || rawVal === '' || rawVal === 'inherit') {
          delete target[key];
        } else if (isValidLevel(rawVal)) {
          target[key] = rawVal;
        } else {
          throw new HttpError(400, `invalid ${label} permission level for ${key}: ${String(rawVal)}`);
        }
      }
    };

    if (patch.tools) applyMapPatch(nextTools, patch.tools, 'tools');
    if (patch.connectors) applyMapPatch(nextConnectors, patch.connectors, 'connectors');

    if (patch.permission !== undefined) {
      const perm = patch.permission;
      if (perm !== null && perm !== '' && perm !== 'inherit' && !isValidLevel(perm)) {
        throw new HttpError(400, `invalid permission level: ${String(perm)}`);
      }
      const rawToolName = typeof patch.toolName === 'string' ? patch.toolName.trim() : '';
      const cid =
        typeof patch.connectorId === 'string' && patch.connectorId.trim()
          ? patch.connectorId.trim()
          : typeof patch.serverId === 'string' && patch.serverId.trim()
            ? patch.serverId.trim()
            : '';
      if (rawToolName) {
        const normalizedTool = rawToolName.includes(':') ? rawToolName.replace(/:/g, '__') : rawToolName;
        if (!DANGEROUS_KEYS.has(normalizedTool)) {
          if (perm === null || perm === '' || perm === 'inherit') {
            delete nextTools[normalizedTool];
          } else {
            nextTools[normalizedTool] = perm;
          }
        }
      } else if (cid && !DANGEROUS_KEYS.has(cid)) {
        if (perm === null || perm === '' || perm === 'inherit') {
          delete nextConnectors[cid];
        } else {
          nextConnectors[cid] = perm;
        }
      }
    }

    const now = Date.now();
    this.db.db
      .prepare(
        `INSERT INTO bot_tool_permissions (agent_id, default_level, tools_json, connectors_json, updated_at_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           default_level = excluded.default_level,
           tools_json = excluded.tools_json,
           connectors_json = excluded.connectors_json,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(agentId, nextDefault, JSON.stringify(nextTools), JSON.stringify(nextConnectors), now);
    return this.getBotToolPermissions(agentId);
  }

  listAutoApproveRules(opts?: { userId?: string; role?: 'admin' | 'member'; includeAll?: boolean }): (AutoApproveRule & { ownerUserId?: string | null })[] {
    let rows: Record<string, unknown>[];
    if (opts?.includeAll || !opts?.userId) {
      rows = this.db.db
        .prepare('SELECT * FROM auto_approve_rules ORDER BY priority DESC, created_at_ms ASC')
        .all() as Record<string, unknown>[];
    } else if (opts.role === 'admin') {
      rows = this.db.db
        .prepare(
          'SELECT * FROM auto_approve_rules WHERE owner_user_id IS NULL OR owner_user_id = ? ORDER BY priority DESC, created_at_ms ASC',
        )
        .all(opts.userId) as Record<string, unknown>[];
    } else {
      rows = this.db.db
        .prepare(
          "SELECT * FROM auto_approve_rules WHERE owner_user_id = ? OR (owner_user_id IS NULL AND action = 'block') ORDER BY priority DESC, created_at_ms ASC",
        )
        .all(opts.userId) as Record<string, unknown>[];
    }
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      enabled: Boolean(r.enabled),
      action: String(r.action) as AutoApproveRule['action'],
      instruction: String(r.instruction),
      agentIds: r.agent_ids_json ? safeJson<string[]>(r.agent_ids_json, []) : undefined,
      toolNames: r.tool_names_json ? safeJson<string[]>(r.tool_names_json, []) : undefined,
      priority: Number(r.priority ?? 0),
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
      ownerUserId: r.owner_user_id ? String(r.owner_user_id) : null,
    }));
  }

  createAutoApproveRule(input: {
    name: string;
    enabled?: boolean;
    action: 'allow' | 'block' | 'ask';
    instruction: string;
    agentIds?: string[];
    toolNames?: string[];
    priority?: number;
    ownerUserId?: string | null;
  }): AutoApproveRule {
    const id = `rule-${uuid().slice(0, 10)}`;
    const now = Date.now();
    this.db.db
      .prepare(
        `INSERT INTO auto_approve_rules (
           id, name, enabled, action, instruction, agent_ids_json, tool_names_json, priority, owner_user_id, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name.trim() || 'Rule',
        input.enabled !== false ? 1 : 0,
        input.action,
        input.instruction,
        input.agentIds ? JSON.stringify(input.agentIds) : null,
        input.toolNames ? JSON.stringify(input.toolNames) : null,
        input.priority ?? 0,
        input.ownerUserId ?? null,
        now,
        now,
      );
    return this.listAutoApproveRules({ includeAll: true }).find((r) => r.id === id)!;
  }

  updateAutoApproveRule(
    id: string,
    patch: Partial<{ name: string; enabled: boolean; action: 'allow' | 'block' | 'ask'; instruction: string; agentIds: string[]; toolNames: string[]; priority: number }>,
  ): AutoApproveRule {
    const cur = this.listAutoApproveRules().find((r) => r.id === id);
    if (!cur) throw new HttpError(404, `rule not found: ${id}`);
    const now = Date.now();
    this.db.db
      .prepare(
        `UPDATE auto_approve_rules
         SET name = ?, enabled = ?, action = ?, instruction = ?, agent_ids_json = ?, tool_names_json = ?, priority = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        patch.name ?? cur.name,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled ? 1 : 0,
        patch.action ?? cur.action,
        patch.instruction ?? cur.instruction,
        (patch.agentIds ?? cur.agentIds) ? JSON.stringify(patch.agentIds ?? cur.agentIds) : null,
        (patch.toolNames ?? cur.toolNames) ? JSON.stringify(patch.toolNames ?? cur.toolNames) : null,
        patch.priority ?? cur.priority,
        now,
        id,
      );
    return this.listAutoApproveRules().find((r) => r.id === id)!;
  }

  deleteAutoApproveRule(id: string): boolean {
    const res = this.db.db.prepare('DELETE FROM auto_approve_rules WHERE id = ?').run(id);
    return res.changes > 0;
  }

  listAutoApproveAudit(agentId?: string, limit = 100): AutoApproveAuditEntry[] {
    const capped = Math.max(1, Math.min(500, limit));
    const rows = agentId
      ? (this.db.db
          .prepare('SELECT * FROM auto_approve_audit WHERE agent_id = ? ORDER BY decided_at_ms DESC LIMIT ?')
          .all(agentId, capped) as Record<string, unknown>[])
      : (this.db.db
          .prepare('SELECT * FROM auto_approve_audit ORDER BY decided_at_ms DESC LIMIT ?')
          .all(capped) as Record<string, unknown>[]);
    return rows.map((r) => ({
      id: String(r.id),
      agentId: String(r.agent_id),
      requestId: r.request_id ? String(r.request_id) : undefined,
      ruleId: r.rule_id ? String(r.rule_id) : null,
      toolName: String(r.tool_name),
      command: r.command ? String(r.command) : undefined,
      decision: String(r.decision) as AutoApproveAuditEntry['decision'],
      reason: r.reason ? String(r.reason) : undefined,
      decidedAtMs: Number(r.decided_at_ms),
    }));
  }

  recordAudit(entry: Omit<AutoApproveAuditEntry, 'id' | 'decidedAtMs'> & { decidedAtMs?: number }): void {
    this.db.db
      .prepare(
        `INSERT INTO auto_approve_audit (id, agent_id, request_id, rule_id, tool_name, command, decision, reason, decided_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        uuid(),
        entry.agentId,
        entry.requestId ?? null,
        entry.ruleId ?? null,
        entry.toolName,
        entry.command ?? null,
        entry.decision,
        entry.reason ?? null,
        entry.decidedAtMs ?? Date.now(),
      );
  }

  resolveToolPermission(params: {
    agentId: string;
    userId: string;
    toolName: string;
    connectorId?: string;
    computerId?: string;
    args?: Record<string, unknown>;
    requestId?: string;
  }): { decision: ToolPermissionLevel; ruleId: string | null; reason: string } {
    const { agentId, userId, toolName, connectorId, computerId, args, requestId } = params;
    const cmdText = args ? JSON.stringify(args) : '';
    const botPerms = this.getBotToolPermissions(agentId);
    const rawTool = toolName.includes('__') ? toolName.split('__').slice(1).join('__') : toolName;
    const searchHaystack = `${toolName} ${rawTool} ${connectorId ?? ''} ${cmdText}`.toLowerCase();
    const userRow = this.db.getUserById(userId);
    const userRole: 'admin' | 'member' = userRow?.role === 'admin' ? 'admin' : 'member';
    const settings = this.db.getHostSettings(userId);
    const rules = this.listAutoApproveRules({ userId, role: userRole }).filter((r) => r.enabled);
    const ruleMatches = (rule: AutoApproveRule) => {
      if (rule.agentIds && rule.agentIds.length > 0 && !rule.agentIds.includes(agentId)) return false;
      if (
        rule.toolNames &&
        rule.toolNames.length > 0 &&
        !rule.toolNames.includes(toolName) &&
        !rule.toolNames.includes(rawTool)
      ) {
        return false;
      }
      const instr = rule.instruction.trim().toLowerCase();
      return instr === '*' || instr === 'all' || searchHaystack.includes(instr);
    };

    // 1. Host-global admin BLOCK rules ALWAYS take highest precedence (cannot be overridden by member bot perms)
    for (const rule of rules) {
      if (rule.ownerUserId == null && rule.action === 'block' && ruleMatches(rule)) {
        const reason = `Blocked by host policy rule "${rule.name}"`;
        this.recordAudit({ agentId, requestId, ruleId: rule.id, toolName, command: cmdText, decision: 'deny', reason });
        return { decision: 'deny', ruleId: rule.id, reason };
      }
    }
    const globalSettings = this.db.getJsonScope<{ autoReviewInstructions?: { isEnabled?: boolean; blockInstructions?: string[] } }>('global', {});
    const globalAuto = globalSettings?.autoReviewInstructions;
    if (globalAuto?.isEnabled && Array.isArray(globalAuto.blockInstructions)) {
      if (globalAuto.blockInstructions.some((b) => typeof b === 'string' && b.trim() && searchHaystack.includes(b.toLowerCase()))) {
        const reason = 'Blocked by host global autoReviewInstructions';
        this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision: 'deny', reason });
        return { decision: 'deny', ruleId: null, reason };
      }
    }

    // 2. Explicit per-bot tool override (supports raw, connector-qualified, and conn_-prefixed names)
    const explicitTool =
      botPerms.tools[toolName] ??
      (connectorId ? botPerms.tools[`${connectorId}__${rawTool}`] : undefined) ??
      (connectorId ? botPerms.tools[`conn_${connectorId}__${rawTool}`] : undefined) ??
      botPerms.tools[rawTool];
    if (explicitTool) {
      const reason = `Bot tool override (${explicitTool})`;
      this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision: explicitTool, reason });
      return { decision: explicitTool, ruleId: null, reason };
    }

    // 3. Explicit per-bot connector override (supports native 'computer' with legacy 'cua-driver' fallback)
    if (connectorId) {
      const dec =
        botPerms.connectors[connectorId] ??
        (connectorId === 'computer' ? botPerms.connectors['cua-driver'] : undefined) ??
        (connectorId === 'cua-driver' ? botPerms.connectors['computer'] : undefined);
      if (dec) {
        const reason = `Bot connector override (${connectorId}: ${dec})`;
        this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision: dec, reason });
        return { decision: dec, ruleId: null, reason };
      }
    }

    // 4. Scoped auto-approve rules (user-owned rules, plus global allow/ask rules for admin only)
    for (const rule of rules) {
      if (ruleMatches(rule)) {
        const mapped: ToolPermissionLevel = rule.action === 'block' ? 'deny' : rule.action;
        const reason = `Matched auto-approve rule "${rule.name}"`;
        this.recordAudit({
          agentId,
          requestId,
          ruleId: rule.id,
          toolName,
          command: cmdText,
          decision: mapped,
          reason,
        });
        return { decision: mapped, ruleId: rule.id, reason };
      }
    }

    // Legacy user host_settings autoReviewInstructions support
    const auto = settings.autoReviewInstructions;
    if (auto?.isEnabled) {
      const blockList = Array.isArray(auto.blockInstructions) ? auto.blockInstructions : [];
      const allowList = Array.isArray(auto.allowInstructions) ? auto.allowInstructions : [];
      if (blockList.some((b) => searchHaystack.includes(b.toLowerCase()))) {
        const reason = 'Blocked by autoReviewInstructions';
        this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision: 'deny', reason });
        return { decision: 'deny', ruleId: null, reason };
      }
      if (allowList.some((a) => searchHaystack.includes(a.toLowerCase()))) {
        const reason = 'Allowed by autoReviewInstructions';
        this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision: 'allow', reason });
        return { decision: 'allow', ruleId: null, reason };
      }
    }

    // 5. Explicit per-computer permission, else Bot defaultLevel or host default
    const cleanComputerId = typeof computerId === 'string' ? computerId.trim() : '';
    const byMachine = sanitizeLocalToolPermissionMap(settings.localToolPermissionByMachineId);
    const explicitMachinePerm =
      isValidMachinePermissionKey(cleanComputerId) &&
      Object.prototype.hasOwnProperty.call(byMachine, cleanComputerId)
        ? byMachine[cleanComputerId]
        : undefined;
    if (explicitMachinePerm) {
      const mapped: ToolPermissionLevel =
        explicitMachinePerm === 'always' ? 'allow' : explicitMachinePerm === 'never' ? 'deny' : 'ask';
      const reason = `Per-computer permission (${cleanComputerId}: ${mapped})`;
      this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision: mapped, reason });
      return { decision: mapped, ruleId: null, reason };
    }

    const hasBotRow = Boolean(
      this.db.db.prepare('SELECT agent_id FROM bot_tool_permissions WHERE agent_id = ?').get(agentId),
    );
    const effectiveLocalPerm = resolveLocalToolPermission(settings, computerId);
    const fallback: ToolPermissionLevel = hasBotRow
      ? botPerms.defaultLevel
      : effectiveLocalPerm === 'always'
        ? 'allow'
        : effectiveLocalPerm === 'never'
          ? 'deny'
          : 'ask';

    const reason = hasBotRow ? `Bot default permission (${fallback})` : `Host default permission (${fallback})`;
    this.recordAudit({ agentId, requestId, toolName, command: cmdText, decision: fallback, reason });
    return { decision: fallback, ruleId: null, reason };
  }
}
