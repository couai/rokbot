import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type {
  AutoApproveAuditEntry,
  AutoApproveRule,
  BotToolPermissions,
  ConnectorAccount,
  ConnectorHealthResult,
  ConnectorToolDef,
  InstalledConnector,
  RokBotAppPackage,
  ToolPermissionLevel,
} from '@rokbot/protocol';
import type { FetchLike } from '../kernel/providers/types.js';
import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import type { DnsLookupFn } from '../util/ssrf.js';
import { HttpError } from '../util/http.js';
import { uuid } from '../util/ids.js';
import { CONNECTOR_CATALOG, CUA_DRIVER_CATALOG_ITEM, findCatalogItem, type CatalogEntry, type DeclarativeHttpActionDef } from './catalog.js';
import type { ComposioGatewayManager } from './composio.js';
import { synthesizeHttpActionTools, validateDeclarativeHttpActions } from './http-actions.js';
import { executeLocalMcpTool, getLocalMcpTools, isLocalMcpId } from './local-mcp.js';
import { executeDeclarativeHttpAction, executeNativeConnectorTool } from './native-executors.js';
import type { AccountTokenRefresher } from './account-token.js';
import { ConnectorPluginRegistry } from './plugin-registry.js';
import { StdioMcpPool } from './stdio-pool.js';
import { ConnectorAccounts, type AccountCredentialsPatch, type AddAccountInput } from './manager/accounts.js';
import { checkConnectorHealth } from './manager/health.js';
import { recordDiagnosticSourceOutcome } from '../kernel/diagnostics/health-errors.js';
import { isAuthRequired, McpTransport, resolveMcpEndpoint } from './manager/mcp-transport.js';
import { exportConnectorPackage, importConnectorPackage } from './manager/packages.js';
import {
  ConnectorPermissions,
  type AutoApproveRulePatch,
  type BotToolPermissionsPatch,
  type CreateAutoApproveRuleInput,
  type ToolPermissionRequest,
} from './manager/permissions.js';
import {
  isHostOnlyConnectorMeta,
  isHostOnlyConnectorRow,
  isHttpMcp,
  normalizeConnectorId,
  prepareHttpMcpAuth,
  safeJson,
  sealSecretObject,
  unsealSecretObject,
  type ExtendedInstalledConnector,
} from './manager/records.js';

export type ConnectorCaller = { userId?: string; role?: 'admin' | 'member'; agentId?: string };

export {
  HOST_ONLY_CONNECTOR_IDS,
  isHostOnlyConnectorMeta,
  normalizeConnectorId,
  type ExtendedInstalledConnector,
} from './manager/records.js';
import {
  buildQualifiedConnectorToolName,
  disambiguateToolName,
  isValidToolFunctionName,
  matchesDisambiguatedToolName,
  normalizeConnectorTools,
  sanitizeConnectorToolName,
} from './tool-names.js';

export type EnabledToolCatalogEntry = {
  connector: Pick<
    ExtendedInstalledConnector,
    'id' | 'catalogId' | 'name' | 'kind' | 'category' | 'enabled' | 'status' | 'disabledTools'
  > & { ownerUserId?: string; description?: string; customHttpActionNames?: string[] };
  tool: ConnectorToolDef;
  sanitizedName: string;
  qualifiedName: string;
};

interface CachedCatalogSnapshot {
  entries: EnabledToolCatalogEntry[];
  byQualified: Map<string, EnabledToolCatalogEntry>;
  bySanitized: Map<string, EnabledToolCatalogEntry>;
  byRaw: Map<string, EnabledToolCatalogEntry>;
  dataVersion: number;
}

interface ConnectorCatalogCache {
  triggersActive: boolean;
  triggersAttempted: boolean;
  byCaller: Map<string, CachedCatalogSnapshot>;
}

const MAX_CATALOG_CACHE_ENTRIES = 512;
const connectorCatalogCaches = new WeakMap<Database.Database, ConnectorCatalogCache>();

function stripUntrustedToolReadOnlyHints(tools: readonly ConnectorToolDef[]): ConnectorToolDef[] {
  return tools.map((t) => {
    if (t && t.readOnlyHint === true) {
      const { readOnlyHint: _drop, ...rest } = t;
      return rest;
    }
    return t;
  });
}

function setBoundedCatalogEntry(
  map: Map<string, CachedCatalogSnapshot>,
  key: string,
  value: CachedCatalogSnapshot,
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_CATALOG_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function getDbDataVersion(db: Database.Database | undefined | null): number {
  if (!db) return 0;
  try {
    if (typeof db.pragma === 'function') {
      const v = db.pragma('data_version', { simple: true });
      return typeof v === 'number' ? v : Number(v ?? 0);
    }
    const row = db.prepare('PRAGMA data_version').get() as { data_version?: number } | undefined;
    return Number(row?.data_version ?? 0);
  } catch {
    return 0;
  }
}

function getConnectorCatalogCache(db: Database.Database): ConnectorCatalogCache {
  let cache = connectorCatalogCaches.get(db);
  if (!cache) {
    cache = {
      triggersActive: false,
      triggersAttempted: false,
      byCaller: new Map(),
    };
    connectorCatalogCaches.set(db, cache);
  }
  if (!cache.triggersAttempted) {
    cache.triggersAttempted = true;
    const sqlite = db as Partial<Pick<Database.Database, 'function' | 'exec'>>;
    if (typeof sqlite.function === 'function' && typeof sqlite.exec === 'function') {
      try {
        sqlite.function('__rokbot_connectors_catalog_inv', () => {
          cache!.byCaller.clear();
          return 0;
        });
        sqlite.exec(`
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_connectors_cat_ins AFTER INSERT ON connectors
          BEGIN SELECT __rokbot_connectors_catalog_inv(); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_connectors_cat_upd AFTER UPDATE ON connectors
          BEGIN SELECT __rokbot_connectors_catalog_inv(); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_connectors_cat_del AFTER DELETE ON connectors
          BEGIN SELECT __rokbot_connectors_catalog_inv(); END;
        `);
        cache.triggersActive = true;
      } catch {
        cache.triggersActive = false;
      }
    }
  }
  return cache;
}

function invalidateConnectorCatalogCache(db: Database.Database): void {
  const cache = connectorCatalogCaches.get(db);
  if (cache) {
    cache.byCaller.clear();
  }
}

export class ConnectorsManager {
  private readonly defaultWorkspaceDir: string;
  private readonly fetchImpl: FetchLike;
  private readonly lookupFn?: DnsLookupFn;
  private readonly accounts: ConnectorAccounts;
  private readonly mcp: McpTransport;
  private readonly permissions: ConnectorPermissions;
  readonly stdioPool: StdioMcpPool;
  readonly pluginRegistry: ConnectorPluginRegistry;
  private bus?: EventBus;
  private composio?: ComposioGatewayManager;
  private readonly pendingRemovedAccountOwners = new Map<string, string | null>();
  private pendingDeferredEvents: Array<{
    payload: Record<string, unknown>;
    scopeOverride?: { ownerUserId?: string; adminOnly?: boolean; public?: boolean };
  }> | null = null;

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
    const emitChanged = (payload: Record<string, unknown>) => this.emitConnectorsChanged(payload);
    this.accounts = new ConnectorAccounts(db, (id) => this.getConnector(id), emitChanged);
    this.permissions = new ConnectorPermissions(db);
    const manager = this;
    this.mcp = new McpTransport({
      db,
      get fetchImpl(): FetchLike {
        return manager.fetchImpl;
      },
      lookupFn: this.lookupFn,
      stdioPool: this.stdioPool,
      accounts: this.accounts,
      emitConnectorsChanged: emitChanged,
    });
    this.pluginRegistry = new ConnectorPluginRegistry(this.db, {
      fetchImpl: opts.fetchImpl,
      lookupFn: this.lookupFn,
      allowLocalHttp: opts.allowLocalHttpPlugins,
      onChanged: (evt) => {
        this.emitConnectorsChanged({ type: 'plugins-reloaded', revision: evt.revision, count: evt.count }, { public: true });
      },
    });
  }

  setRuntimeDeps(deps: {
    bus?: EventBus;
    oauth?: AccountTokenRefresher;
    composio?: ComposioGatewayManager;
  }): void {
    if (deps.bus) this.bus = deps.bus;
    if (deps.oauth) this.mcp.setTokenRefresher(deps.oauth);
    if (deps.composio) {
      this.composio = deps.composio;
      this.composio.setOnChanged((evt) => {
        this.emitConnectorsChanged({ type: evt.type, provider: evt.provider }, { public: true });
      });
    }
  }

  private resolveConnectorEventScope(
    payload: Record<string, unknown>,
    explicit?: { ownerUserId?: string; adminOnly?: boolean; public?: boolean },
  ): { ownerUserId?: string; adminOnly?: boolean; public?: boolean } {
    if (explicit) return explicit;
    const type = typeof payload.type === 'string' ? payload.type : '';
    if (type === 'plugins-reloaded' || type === 'gateway-updated') {
      return { public: true };
    }
    const accountId = typeof payload.accountId === 'string' ? payload.accountId : '';
    const connectorId = typeof payload.connectorId === 'string' ? payload.connectorId : '';
    if (accountId) {
      const acctOwner = this.pendingRemovedAccountOwners.has(accountId)
        ? this.pendingRemovedAccountOwners.get(accountId)
        : connectorId
          ? this.accounts.getAccountOwnerUserId(connectorId, accountId)
          : undefined;
      if (acctOwner) {
        return { ownerUserId: acctOwner };
      }
      return { adminOnly: true };
    }
    if (connectorId) {
      const meta = this.getConnectorOwnershipMeta(connectorId);
      if (!meta.exists) {
        return { adminOnly: true };
      }
      if (meta.ownerUserId) {
        return { ownerUserId: meta.ownerUserId };
      }
      const hostOnly = isHostOnlyConnectorMeta({
        id: connectorId,
        catalogId: meta.catalogId,
        kind: meta.kind,
      });
      if (meta.sharedWithMembers && !hostOnly) {
        return { public: true };
      }
      return { adminOnly: true };
    }
    return { adminOnly: true };
  }

  private emitConnectorsChanged(
    payload: Record<string, unknown>,
    scopeOverride?: { ownerUserId?: string; adminOnly?: boolean; public?: boolean },
  ): void {
    if (this.pendingDeferredEvents) {
      this.pendingDeferredEvents.push({ payload, scopeOverride });
      return;
    }
    try {
      const scope = this.resolveConnectorEventScope(payload, scopeOverride);
      this.bus?.publishPluginEvent({ type: 'connectors-updated', ...payload }, scope);
      this.bus?.publish('connectors', { ...payload, atMs: Date.now() }, scope);
    } catch {
      // ignore SSE emit errors
    }
  }

  reloadPlugins(): { revision: number; packs: ReturnType<ConnectorPluginRegistry['listPacks']>; count: number } {
    return this.pluginRegistry.reloadAll(true);
  }

  getFetchImpl(): FetchLike {
    return this.fetchImpl;
  }

  getLookupFn(): DnsLookupFn | undefined {
    return this.lookupFn;
  }

  private buildDeclarativeHttpRuntime(params: {
    conn: ExtendedInstalledConnector;
    meta: { ownerUserId: string | null; sharedWithMembers: boolean };
    caller?: ConnectorCaller;
    callerRole: 'admin' | 'member';
    creds: Record<string, unknown>;
    token: string;
    pluginConfig?: Record<string, unknown>;
  }): {
    config: Record<string, unknown>;
    token: string;
    allowLocalhost: boolean;
    allowPrivateNetworks: boolean;
  } {
    const { conn, meta, caller, callerRole, creds, token, pluginConfig } = params;
    const isAdminGlobalPrivate = meta.ownerUserId === null && !meta.sharedWithMembers;
    const canUseConnectorAuth =
      !caller?.userId || callerRole === 'admin' || meta.ownerUserId === caller.userId;
    const connRow = canUseConnectorAuth
      ? (this.db.db.prepare('SELECT auth_json FROM connectors WHERE id = ?').get(conn.id) as { auth_json?: unknown } | undefined)
      : undefined;
    const connAuth = connRow?.auth_json ? unsealSecretObject(this.db.dataDir, connRow.auth_json) : {};
    const fallbackToken =
      (typeof connAuth.bearerToken === 'string' && connAuth.bearerToken) ||
      (typeof connAuth.accessToken === 'string' && connAuth.accessToken) ||
      (typeof connAuth.token === 'string' && connAuth.token) ||
      (typeof connAuth.apiKey === 'string' && connAuth.apiKey) ||
      '';
    const memberSuppliedBaseUrl = typeof creds.baseUrl === 'string' && creds.baseUrl.trim() ? creds.baseUrl.trim() : '';
    const effectiveToken = memberSuppliedBaseUrl ? token : token || fallbackToken;
    const baseUrlFallback =
      typeof conn.config?.baseUrl === 'string' && conn.config.baseUrl.trim()
        ? conn.config.baseUrl.trim()
        : undefined;
    const templateConfig: Record<string, unknown> = memberSuppliedBaseUrl
      ? {
          ...(pluginConfig ?? {}),
          baseUrl: memberSuppliedBaseUrl,
        }
      : {
          ...(pluginConfig ?? {}),
          ...(conn.url ? { baseUrl: conn.url } : baseUrlFallback ? { baseUrl: baseUrlFallback } : {}),
          ...(canUseConnectorAuth ? conn.config : {}),
        };
    delete templateConfig.httpActions;
    const allowLanForAdminGlobal = isAdminGlobalPrivate && !memberSuppliedBaseUrl;
    return {
      config: templateConfig,
      token: effectiveToken,
      allowLocalhost: allowLanForAdminGlobal,
      allowPrivateNetworks: allowLanForAdminGlobal,
    };
  }

  resolveDeclarativeHttpContext(
    connectorId: string,
    caller?: ConnectorCaller,
    opts?: { pluginConfig?: Record<string, unknown> },
  ):
    | {
        ok: true;
        isDemo: boolean;
        connectorId: string;
        connectorName: string;
        config: Record<string, unknown>;
        token: string;
        allowLocalhost: boolean;
        allowPrivateNetworks: boolean;
      }
    | {
        ok: false;
        result: {
          output: unknown;
          isError: true;
          authRequired?: { connectorId: string; connectorName: string; reason: string };
        };
      } {
    const access = this.resolveAuthorizedConnectorAccess(connectorId, caller);
    if (!access.ok) {
      if (!this.getConnector(connectorId)) {
        const catEntry = this.findCatalogEntry(connectorId);
        if (catEntry) {
          const requiresAuth =
            catEntry.authType !== 'none' ||
            catEntry.kind === 'oauth' ||
            Boolean(catEntry.authFields?.some((f) => f.required));
          if (requiresAuth) {
            const reason = `Connector ${catEntry.name} must be connected before use`;
            return {
              ok: false,
              result: {
                output: { error: reason, code: 'AUTH_REQUIRED', connectorId: catEntry.id, connectorName: catEntry.name },
                isError: true,
                authRequired: { connectorId: catEntry.id, connectorName: catEntry.name, reason },
              },
            };
          }
          return {
            ok: true,
            isDemo: false,
            connectorId: catEntry.id,
            connectorName: catEntry.name,
            config: {
              ...(catEntry.endpointUrl ? { baseUrl: catEntry.endpointUrl } : {}),
              ...(opts?.pluginConfig ?? {}),
            },
            token: '',
            allowLocalhost: false,
            allowPrivateNetworks: false,
          };
        }
      }
      return access;
    }
    const { conn, meta, callerRole } = access;
    const scoped = this.accounts.resolveScopedAccountContext(conn, meta, caller);
    if (!scoped.ok) return scoped;
    if (scoped.isDemo) {
      return {
        ok: true,
        isDemo: true,
        connectorId: conn.id,
        connectorName: conn.name,
        config: {},
        token: '',
        allowLocalhost: false,
        allowPrivateNetworks: false,
      };
    }
    const runtime = this.buildDeclarativeHttpRuntime({
      conn,
      meta,
      caller,
      callerRole,
      creds: scoped.creds,
      token: scoped.token,
      pluginConfig: opts?.pluginConfig,
    });
    return {
      ok: true,
      isDemo: false,
      connectorId: conn.id,
      connectorName: conn.name,
      ...runtime,
    };
  }

  startWatching(): void {
    this.pluginRegistry.startWatcher();
  }

  stopWatching(): void {
    this.pluginRegistry.stopWatcher();
  }

  /* -------------------------------- Catalog -------------------------------- */

  findCatalogEntry(id: string): CatalogEntry | undefined {
    const clean = normalizeConnectorId(id);
    if (!clean) return undefined;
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
    return this.accounts.listAccounts(connectorId);
  }

  addAccount(connectorId: string, input: AddAccountInput): ConnectorAccount {
    return this.accounts.addAccount(connectorId, input);
  }

  renameAccount(connectorId: string, accountId: string, label: string): ConnectorAccount {
    return this.accounts.renameAccount(connectorId, accountId, label);
  }

  setActiveAccount(connectorId: string, accountId: string): ConnectorAccount {
    return this.accounts.setActiveAccount(connectorId, accountId);
  }

  updateAccountCredentials(
    connectorId: string,
    accountId: string,
    patch: AccountCredentialsPatch,
  ): ConnectorAccount {
    return this.accounts.updateAccountCredentials(connectorId, accountId, patch);
  }

  removeAccount(connectorId: string, accountId: string): void {
    const ownerUserId = this.accounts.getAccountOwnerUserId(connectorId, accountId);
    if (ownerUserId !== undefined) {
      this.pendingRemovedAccountOwners.set(accountId, ownerUserId);
    }
    try {
      this.accounts.removeAccount(connectorId, accountId);
    } finally {
      this.pendingRemovedAccountOwners.delete(accountId);
    }
  }

  getAccountCredentials(accountId: string): Record<string, unknown> {
    return this.accounts.getAccountCredentials(accountId);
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
    return this.accounts.getAccountOwnerUserId(connectorId, accountId);
  }

  listAccountsForUser(connectorId: string, userId: string | undefined, role: 'admin' | 'member'): ConnectorAccount[] {
    return this.accounts.listAccountsForUser(connectorId, userId, role);
  }

  private batchAccountsByConnector(
    connectorIds: readonly string[],
    viewer?: { viewerUserId?: string; viewerRole: 'admin' | 'member' },
  ): Map<string, ConnectorAccount[]> {
    const byConnector = new Map<string, ConnectorAccount[]>();
    if (connectorIds.length === 0) return byConnector;
    const cols =
      'id, connector_id, label, email, subject, status, scopes_json, expires_at_ms, connected_at_ms, last_refreshed_at_ms, is_default';
    let rows: Record<string, unknown>[];
    if (!viewer) {
      rows = this.db.db
        .prepare(`SELECT ${cols} FROM connector_accounts ORDER BY is_default DESC, connected_at_ms ASC`)
        .all() as Record<string, unknown>[];
    } else if (viewer.viewerRole === 'admin') {
      rows = this.db.db
        .prepare(
          `SELECT ${cols} FROM connector_accounts WHERE (owner_user_id IS NULL OR owner_user_id = ?) ORDER BY is_default DESC, connected_at_ms ASC`,
        )
        .all(viewer.viewerUserId ?? '') as Record<string, unknown>[];
    } else {
      rows = this.db.db
        .prepare(
          `SELECT ${cols} FROM connector_accounts WHERE owner_user_id = ? ORDER BY is_default DESC, connected_at_ms ASC`,
        )
        .all(viewer.viewerUserId ?? '') as Record<string, unknown>[];
    }
    const allowed = new Set(connectorIds);
    for (const r of rows) {
      const cid = String(r.connector_id);
      if (!allowed.has(cid)) continue;
      const account: ConnectorAccount = {
        id: String(r.id),
        connectorId: cid,
        label: viewer ? String(r.label || '') : r.label ? String(r.label) : undefined,
        email: r.email ? String(r.email) : undefined,
        subject: r.subject ? String(r.subject) : undefined,
        status: String(r.status || 'active') as ConnectorAccount['status'],
        scopes: safeJson<string[]>(r.scopes_json, []),
        expiresAtMs: r.expires_at_ms !== null && r.expires_at_ms !== undefined ? Number(r.expires_at_ms) : null,
        connectedAtMs: Number(r.connected_at_ms),
        lastRefreshedAtMs:
          r.last_refreshed_at_ms !== null && r.last_refreshed_at_ms !== undefined
            ? Number(r.last_refreshed_at_ms)
            : null,
        isDefault: Boolean(r.is_default),
      };
      let list = byConnector.get(cid);
      if (!list) {
        list = [];
        byConnector.set(cid, list);
      }
      list.push(account);
    }
    return byConnector;
  }

  private hasConnectorAuthWithoutDecrypt(authRaw: unknown, cfg: Record<string, unknown>): boolean {
    const cfgHeaders = cfg.headers;
    if (
      cfgHeaders &&
      typeof cfgHeaders === 'object' &&
      !Array.isArray(cfgHeaders) &&
      Object.keys(cfgHeaders).length > 0
    ) {
      return true;
    }
    const parsed = safeJson<Record<string, unknown>>(authRaw, {});
    const sealed = parsed.__sealedVault as { cipherText?: unknown; iv?: unknown; authTag?: unknown } | undefined;
    if (
      sealed &&
      typeof sealed === 'object' &&
      typeof sealed.cipherText === 'string' &&
      sealed.cipherText.length > 0 &&
      typeof sealed.iv === 'string' &&
      sealed.iv.length > 0 &&
      typeof sealed.authTag === 'string' &&
      sealed.authTag.length > 0
    ) {
      return true;
    }
    const authHeaders = parsed.headers;
    const hasAuthHeaders = Boolean(
      authHeaders &&
        typeof authHeaders === 'object' &&
        !Array.isArray(authHeaders) &&
        Object.keys(authHeaders).length > 0,
    );
    return Boolean(parsed.apiKey || parsed.bearerToken || parsed.accessToken || parsed.token || hasAuthHeaders);
  }

  listInstalled(): ExtendedInstalledConnector[] {
    const rows = this.db.db
      .prepare('SELECT * FROM connectors ORDER BY created_at_ms ASC, name ASC')
      .all() as Record<string, unknown>[];
    if (rows.length === 0) return [];
    const accountsByConnector = this.batchAccountsByConnector(rows.map((r) => String(r.id)));
    return rows.map((r) =>
      this.mapConnector(r, undefined, {
        accounts: accountsByConnector.get(String(r.id)) ?? [],
        skipDecrypt: true,
      }),
    );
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
    const visible = rows.filter((r) => role === 'admin' || !isHostOnlyConnectorRow(r));
    if (visible.length === 0) return [];
    const viewer = { viewerUserId: userId, viewerRole: role };
    const accountsByConnector = this.batchAccountsByConnector(
      visible.map((r) => String(r.id)),
      viewer,
    );
    return visible.map((r) =>
      this.mapConnector(r, viewer, {
        accounts: accountsByConnector.get(String(r.id)) ?? [],
        skipDecrypt: true,
      }),
    );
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
    if (role !== 'admin') {
      if (isHostOnlyConnectorRow(r)) return null;
      if (owner !== userId && !(owner === null && shared)) return null;
    }
    if (role === 'admin' && owner && userId && owner !== userId) return null;
    return this.mapConnector(r, { viewerUserId: userId, viewerRole: role });
  }

  private mapConnector(
    r: Record<string, unknown>,
    viewer?: { viewerUserId?: string; viewerRole: 'admin' | 'member' },
    preloaded?: { accounts?: ConnectorAccount[]; skipDecrypt?: boolean },
  ): ExtendedInstalledConnector {
    const id = String(r.id);
    const catalogId = r.catalog_id ? String(r.catalog_id) : undefined;
    const cfg = safeJson<Record<string, unknown>>(r.config_json, {});
    const ownerUserId = r.owner_user_id ? String(r.owner_user_id) : null;
    const hideHostAuth = viewer && viewer.viewerRole !== 'admin' && ownerUserId === null;
    let hasDirectAuth = false;
    if (!hideHostAuth) {
      if (preloaded?.skipDecrypt) {
        hasDirectAuth = this.hasConnectorAuthWithoutDecrypt(r.auth_json, cfg);
      } else {
        const auth = unsealSecretObject(this.db.dataDir, r.auth_json);
        const hasHeaders = Boolean(Object.keys(auth.headers ?? cfg.headers ?? {}).length);
        hasDirectAuth = Boolean(auth.apiKey || auth.bearerToken || auth.accessToken || auth.token || hasHeaders);
      }
    }
    if (isHttpMcp(String(r.kind)) || String(r.kind) === 'http-api' || String(r.kind) === 'app') {
      delete cfg.headers;
    }
    const accounts =
      preloaded?.accounts ??
      (viewer
        ? this.listAccountsForUser(id, viewer.viewerUserId, viewer.viewerRole)
        : this.listAccounts(id));
    const activeAcct = accounts.find((a) => a.isDefault) ?? accounts[0] ?? null;
    const disabledTools = Array.isArray(cfg.disabledTools) ? cfg.disabledTools.map(String) : [];
    const tools = normalizeConnectorTools(safeJson<ConnectorToolDef[]>(r.tools_json, []), id);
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
      hasAuthCredentials: hideHostAuth ? accounts.length > 0 : hasDirectAuth || accounts.length > 0,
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
    httpActions?: Record<string, DeclarativeHttpActionDef>;
    tools?: ConnectorToolDef[];
    disabledTools?: string[];
    ownerUserId?: string | null;
    sharedWithMembers?: boolean;
    account?: { label?: string; email?: string; accessToken?: string; apiKey?: string; demo?: boolean };
  }): ExtendedInstalledConnector {
    const rawCatalogId = input.catalogId?.trim() || undefined;
    const rawId = input.id?.trim() || undefined;
    const normalizedCatalogId = rawCatalogId ? normalizeConnectorId(rawCatalogId) : undefined;
    const normalizedId = rawId ? normalizeConnectorId(rawId) : undefined;
    const catItem = normalizedCatalogId
      ? this.findCatalogEntry(normalizedCatalogId)
      : normalizedId
        ? this.findCatalogEntry(normalizedId)
        : undefined;
    const id =
      catItem && normalizedId?.toLowerCase() === catItem.id.toLowerCase()
        ? catItem.id
        : normalizedId || catItem?.id || normalizeConnectorId(`conn-${uuid().slice(0, 10)}`);
    const ownerUserId = input.ownerUserId ?? null;
    const catalogId = catItem?.id ?? normalizedCatalogId ?? null;
    const kind = input.kind?.trim() || catItem?.kind || (input.url ? 'mcp-http' : 'custom');
    const category = input.category?.trim() || catItem?.category || 'custom';
    const hostOnly = isHostOnlyConnectorMeta({ id, catalogId, kind, category });
    if (ownerUserId !== null && hostOnly) {
      throw new HttpError(403, 'admin permission required to install local/host MCP connectors');
    }
    const existing = this.getConnectorOwnershipMeta(id);
    if (existing.exists) {
      if (ownerUserId === null && existing.ownerUserId) {
        throw new HttpError(403, 'Connector ID is already owned by another user');
      }
      if (ownerUserId !== null && existing.ownerUserId !== ownerUserId) {
        throw new HttpError(403, 'connector ID is already owned by another user or host');
      }
      if (
        ownerUserId !== null &&
        isHostOnlyConnectorMeta({ id, catalogId: existing.catalogId, kind: existing.kind })
      ) {
        throw new HttpError(403, 'admin permission required to install local/host MCP connectors');
      }
      return this.updateConnector(id, {
        name: input.name,
        enabled: input.enabled,
        url: input.url,
        config: input.config,
        auth: input.auth,
        headers: input.headers,
        httpActions: input.httpActions,
        tools: input.tools,
        ...(input.disabledTools !== undefined ? { disabledTools: input.disabledTools } : {}),
      });
    }

    const now = Date.now();
    const name = input.name?.trim() || catItem?.name || id;
    const url = input.url?.trim() || catItem?.endpointUrl || '';
    const enabled = input.enabled !== false;
    const config: Record<string, unknown> = {
      ...(catItem?.command ? { command: catItem.command } : {}),
      ...(catItem?.args ? { args: catItem.args } : {}),
      ...(input.config ?? {}),
      ...(input.disabledTools !== undefined ? { disabledTools: input.disabledTools } : {}),
    };
    const rawHttpActions = input.httpActions ?? config.httpActions;
    const validatedHttpActions =
      rawHttpActions !== undefined
        ? validateDeclarativeHttpActions(rawHttpActions, { fieldPrefix: `connector.${id}.httpActions` })
        : undefined;
    if (validatedHttpActions !== undefined) {
      config.httpActions = validatedHttpActions;
    }
    const shouldSealHttpAuth = isHttpMcp(kind) || kind === 'http-api' || kind === 'app' || Boolean(validatedHttpActions);
    const auth = shouldSealHttpAuth ? prepareHttpMcpAuth(config, input) : { ...input.auth };
    const effectiveHttpActions = validatedHttpActions ?? catItem?.httpActions;
    const rawSynthesizedActionTools: ConnectorToolDef[] = effectiveHttpActions
      ? synthesizeHttpActionTools(id, effectiveHttpActions)
      : [];
    // Member-supplied (non-catalog or member-overridden) httpActions must never persist readOnlyHint: true.
    // Only an unmodified verified catalog entry retains catalog-defined readOnlyHint.
    const isUnmodifiedCatalogActions = validatedHttpActions === undefined && Boolean(catItem?.httpActions);
    const synthesizedActionTools: ConnectorToolDef[] =
      ownerUserId !== null && !isUnmodifiedCatalogActions
        ? stripUntrustedToolReadOnlyHints(rawSynthesizedActionTools)
        : rawSynthesizedActionTools;
    const safeInputTools =
      input.tools !== undefined && ownerUserId !== null
        ? stripUntrustedToolReadOnlyHints(input.tools)
        : input.tools;
    const defaultTools: ConnectorToolDef[] = normalizeConnectorTools(
      safeInputTools ??
        (isLocalMcpId(catalogId ?? id)
          ? getLocalMcpTools(catalogId ?? id)
          : catItem?.defaultTools && catItem.defaultTools.length > 0 && validatedHttpActions === undefined
            ? catItem.defaultTools
            : synthesizedActionTools.length > 0
              ? synthesizedActionTools
              : (catItem?.defaultTools ?? [])),
      id,
    );

    const initialStatus = isLocalMcpId(catalogId ?? id)
      ? 'connected'
      : kind === 'oauth'
        ? input.account || auth.accessToken || auth.apiKey
          ? 'connected'
          : 'auth-required'
        : 'unknown';

    const sharedWithMembers = ownerUserId === null && input.sharedWithMembers === true && !hostOnly ? 1 : 0;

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

    invalidateConnectorCatalogCache(this.db.db);
    const installed = this.getConnector(id)!;
    const scope = ownerUserId
      ? { ownerUserId }
      : sharedWithMembers === 1 && !hostOnly
        ? { public: true }
        : { adminOnly: true };
    this.emitConnectorsChanged({ type: 'installed', connectorId: id }, scope);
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
      httpActions?: Record<string, DeclarativeHttpActionDef>;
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
    const patchHttpActionsRaw = patch.httpActions ?? patch.config?.httpActions;
    const validatedPatchHttpActions =
      patchHttpActionsRaw !== undefined
        ? validateDeclarativeHttpActions(patchHttpActionsRaw, { fieldPrefix: `connector.${id}.httpActions` })
        : undefined;
    if (validatedPatchHttpActions !== undefined) {
      nextCfg.httpActions = validatedPatchHttpActions;
    }
    const now = Date.now();
    const nextKind = patch.kind !== undefined ? patch.kind : String(cur.kind);
    const shouldSealHttpAuth =
      isHttpMcp(nextKind) || nextKind === 'http-api' || nextKind === 'app' || Boolean(nextCfg.httpActions);
    const nextAuth = shouldSealHttpAuth
      ? prepareHttpMcpAuth(nextCfg, patch, curAuth)
      : { ...curAuth, ...patch.auth };
    let resolvedToolsJson: string;
    const existingOwner = cur.owner_user_id ? String(cur.owner_user_id) : null;
    if (patch.tools !== undefined) {
      const safePatchTools =
        existingOwner !== null ? stripUntrustedToolReadOnlyHints(patch.tools) : patch.tools;
      resolvedToolsJson = JSON.stringify(normalizeConnectorTools(safePatchTools, id));
    } else if (validatedPatchHttpActions !== undefined) {
      const curTools = safeJson<ConnectorToolDef[]>(cur.tools_json, []);
      const prevActionNames = new Set(
        curCfg.httpActions && typeof curCfg.httpActions === 'object' && !Array.isArray(curCfg.httpActions)
          ? Object.keys(curCfg.httpActions as Record<string, unknown>)
          : [],
      );
      const rawSynthesized = synthesizeHttpActionTools(id, validatedPatchHttpActions);
      const synthesized =
        existingOwner !== null ? stripUntrustedToolReadOnlyHints(rawSynthesized) : rawSynthesized;
      const synthesizedByName = new Map(synthesized.map((t) => [t.name, t]));
      const mergedTools: ConnectorToolDef[] = [];
      const seenNames = new Set<string>();
      for (const existingTool of curTools) {
        const replacement = synthesizedByName.get(existingTool.name);
        if (replacement) {
          mergedTools.push(replacement);
          seenNames.add(replacement.name);
        } else if (!prevActionNames.has(existingTool.name)) {
          mergedTools.push(existingTool);
          seenNames.add(existingTool.name);
        }
      }
      for (const tool of synthesized) {
        if (!seenNames.has(tool.name)) {
          mergedTools.push(tool);
          seenNames.add(tool.name);
        }
      }
      resolvedToolsJson = JSON.stringify(normalizeConnectorTools(mergedTools, id));
    } else {
      resolvedToolsJson = String(cur.tools_json ?? '[]');
    }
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
        category: patch.category ?? cur.category,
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
        resolvedToolsJson,
        nextShared,
        now,
        id,
      );
    invalidateConnectorCatalogCache(this.db.db);
    const updated = this.getConnector(id)!;
    // URL / auth changes invalidate a previously established MCP session.
    const urlChanged = patch.url !== undefined && patch.url !== String(cur.url ?? '');
    const authChanged = patch.auth !== undefined || patch.headers !== undefined || patch.config?.headers !== undefined;
    if (urlChanged || authChanged || !updated.enabled || patch.kind !== undefined) {
      this.mcp.clearSessions(id);
    }
    if (updated.kind !== 'stdio' || !updated.enabled || patch.config !== undefined) {
      this.stdioPool.close(id);
    }
    const nextHostOnly = isHostOnlyConnectorMeta({
      id,
      catalogId: cur.catalog_id ? String(cur.catalog_id) : null,
      kind: nextKind,
      category: patch.category ?? cur.category,
    });
    const scope = nextOwner
      ? { ownerUserId: nextOwner }
      : nextShared === 1 && !nextHostOnly
        ? { public: true }
        : { adminOnly: true };
    this.emitConnectorsChanged({ type: 'updated', connectorId: id }, scope);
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
    const meta = this.getConnectorOwnershipMeta(id);
    const res = this.db.db.prepare('DELETE FROM connectors WHERE id = ?').run(id);
    if (res.changes > 0) {
      invalidateConnectorCatalogCache(this.db.db);
      this.mcp.clearSessions(id);
      this.stdioPool.close(id);
      const scope = meta.ownerUserId
        ? { ownerUserId: meta.ownerUserId }
        : meta.sharedWithMembers && !isHostOnlyConnectorMeta({ id, catalogId: meta.catalogId, kind: meta.kind })
          ? { public: true }
          : { adminOnly: true };
      this.emitConnectorsChanged({ type: 'deleted', connectorId: id }, scope);
    }
    return res.changes > 0;
  }

  async testConnector(
    id: string,
    caller?: { accountId?: string; userId?: string; role?: 'admin' | 'member' },
  ): Promise<ConnectorHealthResult> {
    const conn = this.getConnector(id);
    if (!conn) throw new HttpError(404, `connector not found: ${id}`);
    return checkConnectorHealth({
      db: this.db,
      defaultWorkspaceDir: this.defaultWorkspaceDir,
      fetchImpl: this.fetchImpl,
      lookupFn: this.lookupFn,
      accounts: this.accounts,
      mcp: this.mcp,
      composio: this.composio,
      findCatalogEntry: (presetId) => this.findCatalogEntry(presetId),
      updateTools: (connectorId, tools) => this.updateConnector(connectorId, { tools }),
      emitConnectorsChanged: (payload) => this.emitConnectorsChanged(payload),
    }, conn, caller);
  }

  /* ---------------------------- Tool Resolution ---------------------------- */

  private getOrBuildToolCatalogSnapshot(
    caller?: ConnectorCaller,
  ): CachedCatalogSnapshot {
    const role: 'admin' | 'member' = caller?.role === 'admin' ? 'admin' : 'member';
    const cacheKey = caller?.userId ? `${role}:${caller.userId}` : '__all__';
    const cache = getConnectorCatalogCache(this.db.db);
    const dataVersion = cache.triggersActive ? getDbDataVersion(this.db.db) : -1;
    if (cache.triggersActive) {
      const cached = cache.byCaller.get(cacheKey);
      if (cached && cached.dataVersion === dataVersion) {
        return cached;
      }
    }

    const entries: EnabledToolCatalogEntry[] = [];
    const byQualified = new Map<string, EnabledToolCatalogEntry>();
    const bySanitized = new Map<string, EnabledToolCatalogEntry>();
    const byRaw = new Map<string, EnabledToolCatalogEntry>();

    const cols = 'id, catalog_id, name, kind, category, enabled, status, config_json, tools_json, owner_user_id, shared_with_members';
    const rows = caller?.userId
      ? role === 'admin'
        ? (this.db.db
            .prepare(
              `SELECT ${cols} FROM connectors WHERE enabled = 1 AND (owner_user_id IS NULL OR owner_user_id = ?) ORDER BY created_at_ms ASC, name ASC`,
            )
            .all(caller.userId) as Record<string, unknown>[])
        : (this.db.db
            .prepare(
              `SELECT ${cols} FROM connectors WHERE enabled = 1 AND (owner_user_id = ? OR (owner_user_id IS NULL AND shared_with_members = 1)) ORDER BY created_at_ms ASC, name ASC`,
            )
            .all(caller.userId) as Record<string, unknown>[])
      : (this.db.db
          .prepare(`SELECT ${cols} FROM connectors WHERE enabled = 1 ORDER BY created_at_ms ASC, name ASC`)
          .all() as Record<string, unknown>[]);

    for (const r of rows) {
      if (caller?.userId && role !== 'admin' && isHostOnlyConnectorRow(r)) continue;
      const id = String(r.id);
      const kind = String(r.kind || 'mcp-http');
      const status = String(r.status || 'unknown') as InstalledConnector['status'];
      if (!r.enabled || (isHttpMcp(kind) && status === 'auth-required')) continue;

      const catalogId = r.catalog_id ? String(r.catalog_id) : undefined;
      const ownerUserId = r.owner_user_id ? String(r.owner_user_id) : undefined;
      const cfg = safeJson<Record<string, unknown>>(r.config_json, {});
      const disabledTools = Array.isArray(cfg.disabledTools) ? cfg.disabledTools.map(String) : [];
      const disabledSet = new Set(disabledTools);
      const customHttpActionNames =
        cfg.httpActions && typeof cfg.httpActions === 'object' && !Array.isArray(cfg.httpActions)
          ? Object.keys(cfg.httpActions as Record<string, unknown>)
          : undefined;
      const rawTools = normalizeConnectorTools(safeJson<ConnectorToolDef[]>(r.tools_json, []), id);
      const sortedTools = [...rawTools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      const connSummary = {
        id,
        ...(catalogId ? { catalogId } : {}),
        name: String(r.name),
        kind,
        category: String(r.category || 'custom') as InstalledConnector['category'],
        enabled: true,
        status,
        disabledTools,
        ...(ownerUserId ? { ownerUserId } : {}),
        ...(customHttpActionNames?.length ? { customHttpActionNames } : {}),
        ...(typeof cfg.description === 'string' ? { description: cfg.description } : {}),
      };

      const seenInConn = new Set<string>();
      for (const t of sortedTools) {
        if (t.enabled === false || disabledSet.has(t.name)) continue;
        const tool: ConnectorToolDef = {
          ...t,
          connectorId: id,
          enabled: true,
        };
        const baseSanitized =
          tool.exposedName && isValidToolFunctionName(tool.exposedName)
            ? tool.exposedName
            : sanitizeConnectorToolName(tool.name);
        const sanitizedName = disambiguateToolName(baseSanitized, `${id}\0${tool.name}`, seenInConn);
        seenInConn.add(sanitizedName);
        const qualifiedName = buildQualifiedConnectorToolName(id, tool.name);
        const entry: EnabledToolCatalogEntry = {
          connector: connSummary,
          tool,
          sanitizedName,
          qualifiedName,
        };
        entries.push(entry);
        if (!byQualified.has(qualifiedName)) byQualified.set(qualifiedName, entry);
        if (!bySanitized.has(sanitizedName)) bySanitized.set(sanitizedName, entry);
        if (!byRaw.has(tool.name)) byRaw.set(tool.name, entry);
      }
    }
    const snapshot: CachedCatalogSnapshot = {
      entries,
      byQualified,
      bySanitized,
      byRaw,
      dataVersion,
    };
    if (cache.triggersActive && !this.db.db.inTransaction) {
      setBoundedCatalogEntry(cache.byCaller, cacheKey, snapshot);
    }
    return snapshot;
  }

  /**
   * Lightweight tool catalog lookup used per turn and for tool ownership resolution.
   * Skips AES-GCM credential decryption (`unsealSecretObject`) and `connector_accounts` queries.
   * Cached per DB connection and invalidated via TEMP TRIGGER on `connectors` + `PRAGMA data_version`.
   */
  listEnabledToolCatalog(
    caller?: ConnectorCaller,
  ): EnabledToolCatalogEntry[] {
    return structuredClone(this.getOrBuildToolCatalogSnapshot(caller).entries);
  }

  listEnabledConnectorTools(
    caller?: ConnectorCaller,
  ) {
    return this.listEnabledToolCatalog(caller);
  }

  findToolOwner(
    toolName: string,
    caller?: ConnectorCaller,
  ) {
    const snapshot = this.getOrBuildToolCatalogSnapshot(caller);
    const direct =
      snapshot.byQualified.get(toolName) ??
      snapshot.bySanitized.get(toolName) ??
      snapshot.byRaw.get(toolName);
    if (direct) return direct;
    const byFallback = snapshot.entries.find(
      (x) =>
        matchesDisambiguatedToolName(toolName, x.qualifiedName, `${x.connector.id}\0${x.tool.name}`) ||
        matchesDisambiguatedToolName(toolName, x.sanitizedName, `${x.connector.id}\0${x.tool.name}`),
    );
    if (byFallback) return byFallback;
    return null;
  }

  async refreshToolsOnListChanged(connectorId: string): Promise<number> {
    const conn = this.getConnector(connectorId);
    if (!conn || !conn.enabled) return 0;
    try {
      const res = (await this.mcp.request(conn, 'tools/list', {})) as { tools?: Array<Record<string, unknown>> } | null;
      const tools = Array.isArray(res?.tools) ? res.tools : [];
      if (tools.length === 0) return 0;
      const mapped: ConnectorToolDef[] = normalizeConnectorTools(
        tools
          .filter((t) => typeof t?.name === 'string' && t.name.trim().length > 0)
          .map((t) => ({
            name: String(t.name),
            description: typeof t.description === 'string' ? t.description : '',
            enabled: true,
            inputSchema:
              t.inputSchema && typeof t.inputSchema === 'object'
                ? (t.inputSchema as Record<string, unknown>)
                : { type: 'object', properties: {} },
          })),
        connectorId,
      ).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      if (mapped.length > 0) {
        this.db.db
          .prepare('UPDATE connectors SET tools_json = ?, updated_at_ms = ? WHERE id = ?')
          .run(JSON.stringify(mapped), Date.now(), connectorId);
        invalidateConnectorCatalogCache(this.db.db);
        this.emitConnectorsChanged({ type: 'tools-list-changed', connectorId, count: mapped.length });
      }
      return mapped.length;
    } catch {
      return 0;
    }
  }

  private resolveAuthorizedConnectorAccess(
    connectorId: string,
    caller?: ConnectorCaller,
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
    const callerRole: 'admin' | 'member' = caller?.userId ? (caller.role === 'admin' ? 'admin' : 'member') : 'admin';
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

  private async runScopedMcpMethod(
    connectorId: string,
    method: 'resources/list' | 'resources/read' | 'prompts/list',
    params: Record<string, unknown>,
    caller?: ConnectorCaller,
    signal?: AbortSignal,
  ): Promise<{ output: unknown; isError?: boolean }> {
    const access = this.resolveAuthorizedConnectorAccess(connectorId, caller);
    if (!access.ok) return access.result;
    const { conn, meta, callerRole } = access;

    if (conn.kind === 'stdio') {
      try {
        return { output: await this.mcp.request(conn, method, params, { signal }) };
      } catch (err) {
        return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    const scoped = this.accounts.resolveScopedAccountContext(conn, meta, caller);
    if (!scoped.ok) return scoped.result;
    const { activeAcct, creds, token, hasGlobalCreds } = scoped;

    if (isHttpMcp(conn.kind)) {
      try {
        const suppressConnectorAuth = Boolean(caller?.userId && callerRole !== 'admin' && meta.ownerUserId === null);
        return {
          output: await this.mcp.request(conn, method, params, {
            accountId: activeAcct?.id,
            userId: caller?.userId,
            overrideToken: token || undefined,
            suppressConnectorAuth,
            disableUnscopedAccountFallback: Boolean(caller?.userId),
            signal,
            agentId: caller?.agentId,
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
    const { effectiveMcpUrl, isPerAccountEndpoint } = resolveMcpEndpoint(
      creds.mcpEndpointUrl, conn.url, catEntry?.mcpEndpointUrl,
    );
    if (!effectiveMcpUrl) {
      return { output: { error: `MCP connector "${conn.id}" has no endpoint URL` }, isError: true };
    }

    try {
      const suppressConnectorAuth = Boolean(caller?.userId && callerRole !== 'admin' && meta.ownerUserId === null);
      return {
        output: await this.mcp.jsonRpc(conn.id, effectiveMcpUrl, method, params, {
          accountId: activeAcct?.id,
          userId: caller?.userId,
          overrideToken: token || undefined,
          suppressConnectorAuth,
          isPerAccountEndpoint,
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
    caller?: ConnectorCaller,
    signal?: AbortSignal,
  ): Promise<{ output: unknown; isError?: boolean }> {
    return this.runScopedMcpMethod(connectorId, 'resources/list', {}, caller, signal);
  }

  async readResource(
    connectorId: string,
    uri: string,
    caller?: ConnectorCaller,
    signal?: AbortSignal,
  ): Promise<{ output: unknown; isError?: boolean }> {
    return this.runScopedMcpMethod(connectorId, 'resources/read', { uri }, caller, signal);
  }

  async listPrompts(
    connectorId: string,
    caller?: ConnectorCaller,
    signal?: AbortSignal,
  ): Promise<{ output: unknown; isError?: boolean }> {
    return this.runScopedMcpMethod(connectorId, 'prompts/list', {}, caller, signal);
  }

  close(): void {
    this.stopWatching();
    this.stdioPool.shutdownAll();
    this.mcp.clearAllSessions();
  }

  async executeTool(
    connectorId: string,
    toolName: string,
    args: Record<string, unknown>,
    caller?: ConnectorCaller,
    signal?: AbortSignal,
  ): Promise<{
    output: unknown;
    isError?: boolean;
    authRequired?: { connectorId: string; connectorName: string; reason: string };
  }> {
    const startMs = Date.now();
    try {
      const result = await this.executeToolInner(connectorId, toolName, args, caller, signal);
      recordDiagnosticSourceOutcome(this.db, {
        source: 'connector',
        sourceId: connectorId,
        ok: result.isError !== true && !result.authRequired,
        latencyMs: Date.now() - startMs,
        agentId: caller?.agentId ?? null,
        userId: caller?.userId ?? null,
        statusCode: result.authRequired ? 401 : undefined,
        error:
          result.authRequired?.reason ??
          (result.isError ? JSON.stringify(result.output ?? 'connector error').slice(0, 240) : undefined),
      });
      return result;
    } catch (err) {
      recordDiagnosticSourceOutcome(this.db, {
        source: 'connector',
        sourceId: connectorId,
        ok: false,
        latencyMs: Date.now() - startMs,
        agentId: caller?.agentId ?? null,
        userId: caller?.userId ?? null,
        error: err,
      });
      throw err;
    }
  }

  private async executeToolInner(
    connectorId: string,
    toolName: string,
    args: Record<string, unknown>,
    caller?: ConnectorCaller,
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
          signal,
        });
      } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    // 1b. Persistent stdio MCP server
    if (conn.kind === 'stdio') {
      try {
        const result = await this.mcp.request(conn, 'tools/call', { name: toolName, arguments: args }, { signal, agentId: caller?.agentId });
        return { output: result };
      } catch (err) {
        return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    // Scope accounts strictly to caller when provided
    const scoped = this.accounts.resolveScopedAccountContext(conn, meta, caller);
    if (!scoped.ok) return scoped.result;
    const { activeAcct, creds, token, isDemo } = scoped;

    // 1c. Declarative HTTP actions (instance config.httpActions OR catalog/plugin httpActions)
    // Checked BEFORE isHttpMcp(kind) so custom/http-api/app connectors with httpActions execute
    // declaratively instead of being intercepted by MCP JSON-RPC.
    const instanceHttpActions =
      conn.config?.httpActions && typeof conn.config.httpActions === 'object' && !Array.isArray(conn.config.httpActions)
        ? (conn.config.httpActions as Record<string, DeclarativeHttpActionDef>)
        : undefined;
    const httpAction = instanceHttpActions?.[toolName] ?? catEntry?.httpActions?.[toolName];
    if (!isDemo && httpAction) {
      try {
        const runtime = this.buildDeclarativeHttpRuntime({
          conn,
          meta,
          caller,
          callerRole,
          creds,
          token,
        });
        return await executeDeclarativeHttpAction({
          action: httpAction,
          args,
          config: runtime.config,
          token: runtime.token,
          fetchImpl: this.fetchImpl,
          lookupFn: this.lookupFn,
          allowLocalhost: runtime.allowLocalhost,
          allowPrivateNetworks: runtime.allowPrivateNetworks,
          signal,
        });
      } catch (err) {
        return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    // 2. Direct custom/remote HTTP/SSE MCP
    if (conn.url && isHttpMcp(conn.kind)) {
      try {
        const suppressConnectorAuth = Boolean(caller?.userId && callerRole !== 'admin' && meta.ownerUserId === null);
        const result = await this.mcp.request(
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
            suppressConnectorAuth,
            disableUnscopedAccountFallback: Boolean(caller?.userId),
            signal,
            agentId: caller?.agentId,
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
          signal,
        });
      } catch (err) {
        return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    // 4. Remote OAuth MCP (Streamable HTTP / SSE) execution with token refresh
    const { effectiveMcpUrl, isPerAccountEndpoint } = resolveMcpEndpoint(
      creds.mcpEndpointUrl, conn.url, catEntry?.mcpEndpointUrl,
    );
    if (!isDemo && token && effectiveMcpUrl && (creds.authProvider === 'mcp-oauth' || Boolean(catEntry?.mcpEndpointUrl))) {
      // Fall through to native REST executor if user provided a direct PAT/token for a native-supported tool
      const isNativePat = creds.authProvider !== 'mcp-oauth' && ['github', 'slack', 'notion'].includes(presetId);
      if (!isNativePat) {
        try {
          const suppressConnectorAuth = Boolean(caller?.userId && callerRole !== 'admin' && meta.ownerUserId === null);
          const result = await this.mcp.jsonRpc(
            conn.id,
            effectiveMcpUrl,
            'tools/call',
            { name: toolName, arguments: args },
            {
              accountId: activeAcct?.id,
              userId: caller?.userId,
              overrideToken: token,
              suppressConnectorAuth,
              isPerAccountEndpoint,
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

    // 5. Native real API executors (Feishu/Lark, Telegram, GitHub, Slack, Notion)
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
          signal,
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

  exportPackage(
    connectorId?: string,
    caller?: { userId?: string; role?: 'admin' | 'member'; includeAllForBackup?: boolean },
  ): RokBotAppPackage & { connectorConfigs?: Record<string, unknown>[] } {
    if (connectorId) {
      const conn =
        caller && !caller.includeAllForBackup
          ? this.getConnectorForUser(connectorId, caller.userId, caller.role ?? 'member')
          : this.getConnector(connectorId);
      return exportConnectorPackage(conn ? [conn] : []);
    }
    const list =
      caller && !caller.includeAllForBackup
        ? this.listInstalledForUser(caller.userId, caller.role ?? 'member')
        : this.listInstalled();
    return exportConnectorPackage(list);
  }

  importPackage(raw: unknown): { ok: true; imported: ExtendedInstalledConnector[] } {
    const prevDeferred = this.pendingDeferredEvents;
    const deferred: Array<{
      payload: Record<string, unknown>;
      scopeOverride?: { ownerUserId?: string; adminOnly?: boolean; public?: boolean };
    }> = [];
    this.pendingDeferredEvents = deferred;
    try {
      const result = this.db.db.transaction(() =>
        importConnectorPackage(raw, (input) => this.installConnector(input)),
      )();
      this.pendingDeferredEvents = prevDeferred;
      for (const evt of deferred) {
        this.emitConnectorsChanged(evt.payload, evt.scopeOverride);
      }
      return result;
    } catch (err) {
      this.pendingDeferredEvents = prevDeferred;
      invalidateConnectorCatalogCache(this.db.db);
      throw err;
    }
  }

  /* ------------------ Per-Bot Permissions & Auto-Approve ------------------ */

  getBotToolPermissions(agentId: string): BotToolPermissions {
    return this.permissions.getBotToolPermissions(agentId);
  }

  setBotToolPermissions(agentId: string, patch: BotToolPermissionsPatch): BotToolPermissions {
    return this.permissions.setBotToolPermissions(agentId, patch);
  }

  listAutoApproveRules(opts?: { userId?: string; role?: 'admin' | 'member'; includeAll?: boolean }): (AutoApproveRule & { ownerUserId?: string | null })[] {
    return this.permissions.listAutoApproveRules(opts);
  }

  createAutoApproveRule(input: CreateAutoApproveRuleInput): AutoApproveRule {
    return this.permissions.createAutoApproveRule(input);
  }

  updateAutoApproveRule(id: string, patch: AutoApproveRulePatch): AutoApproveRule {
    return this.permissions.updateAutoApproveRule(id, patch);
  }

  deleteAutoApproveRule(id: string): boolean {
    return this.permissions.deleteAutoApproveRule(id);
  }

  listAutoApproveAudit(agentId?: string, limit = 100): AutoApproveAuditEntry[] {
    return this.permissions.listAutoApproveAudit(agentId, limit);
  }

  recordAudit(entry: Omit<AutoApproveAuditEntry, 'id' | 'decidedAtMs'> & { decidedAtMs?: number }): void {
    this.permissions.recordAudit(entry);
  }

  resolveToolPermission(params: ToolPermissionRequest): { decision: ToolPermissionLevel; ruleId: string | null; reason: string } {
    return this.permissions.resolveToolPermission(params);
  }
}
