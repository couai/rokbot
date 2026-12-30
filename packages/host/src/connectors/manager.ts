import fs from 'node:fs';
import path from 'node:path';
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
import { validateDeclarativeHttpActions } from './http-actions.js';
import { executeLocalMcpTool, getLocalMcpTools, isLocalMcpId } from './local-mcp.js';
import { executeDeclarativeHttpAction, executeNativeConnectorTool } from './native-executors.js';
import type { AccountTokenRefresher } from './account-token.js';
import { ConnectorPluginRegistry } from './plugin-registry.js';
import { StdioMcpPool } from './stdio-pool.js';
import { ConnectorAccounts, type AccountCredentialsPatch, type AddAccountInput } from './manager/accounts.js';
import { checkConnectorHealth } from './manager/health.js';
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
    this.mcp = new McpTransport({
      db,
      fetchImpl: (input, init) => this.fetchImpl(input, init),
      lookupFn: this.lookupFn,
      stdioPool: this.stdioPool,
      accounts: this.accounts,
      emitConnectorsChanged: emitChanged,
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
    if (deps.oauth) this.mcp.setTokenRefresher(deps.oauth);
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
    this.accounts.removeAccount(connectorId, accountId);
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
      .filter((r) => role === 'admin' || !isHostOnlyConnectorRow(r))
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
  ): ExtendedInstalledConnector {
    const id = String(r.id);
    const catalogId = r.catalog_id ? String(r.catalog_id) : undefined;
    const cfg = safeJson<Record<string, unknown>>(r.config_json, {});
    const auth = unsealSecretObject(this.db.dataDir, r.auth_json);
    const hasHeaders = Boolean(Object.keys(auth.headers ?? cfg.headers ?? {}).length);
    if (isHttpMcp(String(r.kind)) || String(r.kind) === 'http-api' || String(r.kind) === 'app') {
      delete cfg.headers;
    }
    const ownerUserId = r.owner_user_id ? String(r.owner_user_id) : null;
    const accounts = viewer
      ? this.listAccountsForUser(id, viewer.viewerUserId, viewer.viewerRole)
      : this.listAccounts(id);
    const hideHostAuth = viewer && viewer.viewerRole !== 'admin' && ownerUserId === null;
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
    const synthesizedActionTools: ConnectorToolDef[] = validatedHttpActions
      ? Object.entries(validatedHttpActions).map(([toolName, act]) => ({
          name: toolName,
          connectorId: id,
          description: `Declarative ${act.method} HTTP action`,
          readOnlyHint: act.method === 'GET',
          enabled: true,
          inputSchema: { type: 'object', properties: {} },
        }))
      : [];
    const defaultTools: ConnectorToolDef[] = normalizeConnectorTools(
      input.tools ??
        (isLocalMcpId(catalogId ?? id)
          ? getLocalMcpTools(catalogId ?? id)
          : catItem?.defaultTools && catItem.defaultTools.length > 0
            ? catItem.defaultTools
            : synthesizedActionTools),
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
    const resolvedToolsJson =
      patch.tools !== undefined
        ? JSON.stringify(normalizeConnectorTools(patch.tools, id))
        : validatedPatchHttpActions !== undefined && safeJson<ConnectorToolDef[]>(cur.tools_json, []).length === 0
          ? JSON.stringify(
              normalizeConnectorTools(
                Object.entries(validatedPatchHttpActions).map(([toolName, act]) => ({
                  name: toolName,
                  connectorId: id,
                  description: `Declarative ${act.method} HTTP action`,
                  readOnlyHint: act.method === 'GET',
                  enabled: true,
                  inputSchema: { type: 'object', properties: {} },
                })),
                id,
              ),
            )
          : String(cur.tools_json ?? '[]');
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
    const updated = this.getConnector(id)!;
    // URL / auth changes invalidate a previously established MCP session.
    const urlChanged = patch.url !== undefined && patch.url !== String(cur.url ?? '');
    const authChanged = patch.auth !== undefined || patch.headers !== undefined || patch.config?.headers !== undefined;
    if (urlChanged || authChanged) {
      this.mcp.clearSessions(id);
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
      this.mcp.clearSessions(id);
      this.emitConnectorsChanged({ type: 'deleted', connectorId: id });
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

  listEnabledConnectorTools(
    caller?: { userId?: string; role?: 'admin' | 'member' },
  ): {
    connector: ExtendedInstalledConnector;
    tool: ConnectorToolDef;
    sanitizedName: string;
    qualifiedName: string;
  }[] {
    const out: {
      connector: ExtendedInstalledConnector;
      tool: ConnectorToolDef;
      sanitizedName: string;
      qualifiedName: string;
    }[] = [];
    const list = caller?.userId
      ? this.listInstalledForUser(caller.userId, caller.role ?? 'member')
      : this.listInstalled();
    for (const conn of list) {
      if (!conn.enabled || (isHttpMcp(conn.kind) && conn.status === 'auth-required')) continue;
      const seenInConn = new Set<string>();
      for (const tool of conn.tools) {
        if (tool.enabled === false || conn.disabledTools.includes(tool.name)) continue;
        const baseSanitized =
          tool.exposedName && isValidToolFunctionName(tool.exposedName)
            ? tool.exposedName
            : sanitizeConnectorToolName(tool.name);
        const sanitizedName = disambiguateToolName(baseSanitized, `${conn.id}\0${tool.name}`, seenInConn);
        seenInConn.add(sanitizedName);
        out.push({
          connector: conn,
          tool,
          sanitizedName,
          qualifiedName: buildQualifiedConnectorToolName(conn.id, tool.name),
        });
      }
    }
    return out;
  }

  findToolOwner(
    toolName: string,
    caller?: { userId?: string; role?: 'admin' | 'member' },
  ): {
    connector: ExtendedInstalledConnector;
    tool: ConnectorToolDef;
    sanitizedName: string;
    qualifiedName: string;
  } | null {
    const all = this.listEnabledConnectorTools(caller);
    const byQualified = all.find((x) => x.qualifiedName === toolName);
    if (byQualified) return byQualified;
    const bySanitized = all.find((x) => x.sanitizedName === toolName);
    if (bySanitized) return bySanitized;
    const byRaw = all.find((x) => x.tool.name === toolName);
    if (byRaw) return byRaw;
    const byFallback = all.find(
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
            ...(t.annotations && typeof t.annotations === 'object' && (t.annotations as { readOnlyHint?: unknown }).readOnlyHint === true
              ? { readOnlyHint: true }
              : {}),
          })),
        connectorId,
      );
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
        return {
          output: await this.mcp.request(conn, method, params, {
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
        const result = await this.mcp.request(conn, 'tools/call', { name: toolName, arguments: args }, { signal });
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
        const isAdminGlobalPrivate = meta.ownerUserId === null && !meta.sharedWithMembers;
        const canUseConnectorAuth =
          !caller?.userId || callerRole === 'admin' || meta.ownerUserId === caller.userId || (meta.ownerUserId === null && meta.sharedWithMembers);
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
        const effectiveToken = token || fallbackToken;
        const memberSuppliedBaseUrl = typeof creds.baseUrl === 'string' && creds.baseUrl.trim() ? creds.baseUrl.trim() : '';
        const templateConfig: Record<string, unknown> = {
          ...(conn.url ? { baseUrl: conn.url } : {}),
          ...conn.config,
          ...(memberSuppliedBaseUrl ? { baseUrl: memberSuppliedBaseUrl } : {}),
        };
        delete templateConfig.httpActions;
        const allowLanForAdminGlobal = isAdminGlobalPrivate && !memberSuppliedBaseUrl;
        return await executeDeclarativeHttpAction({
          action: httpAction,
          args,
          config: templateConfig,
          token: effectiveToken,
          fetchImpl: this.fetchImpl,
          lookupFn: this.lookupFn,
          allowLocalhost: allowLanForAdminGlobal,
          allowPrivateNetworks: allowLanForAdminGlobal,
        });
      } catch (err) {
        return { output: { error: err instanceof Error ? err.message : String(err) }, isError: true };
      }
    }

    // 2. Direct custom/remote HTTP/SSE MCP
    if (conn.url && isHttpMcp(conn.kind)) {
      try {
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
    return exportConnectorPackage(list);
  }

  importPackage(raw: unknown): { ok: true; imported: ExtendedInstalledConnector[] } {
    return importConnectorPackage(raw, (input) => this.installConnector(input));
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
