import type { ConnectorAccount } from '@rokbot/protocol';
import type { HostDatabase } from '../../storage/db.js';
import { badRequest, forbidden, HttpError } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import { safeJson, sealSecretObject, unsealSecretObject, type ExtendedInstalledConnector } from './records.js';

export type AddAccountInput = {
  label?: string;
  email?: string;
  subject?: string;
  accessToken?: string;
  token?: string;
  refreshToken?: string;
  apiKey?: string;
  baseUrl?: string;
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
};

export type AccountCredentialsPatch = {
  accessToken?: string;
  refreshToken?: string;
  expiresAtMs?: number | null;
  status?: string;
  extraCredentials?: Record<string, unknown>;
};

const HTTP_ACCOUNT_STRING_FIELDS = [
  'label', 'email', 'subject', 'accessToken', 'token', 'refreshToken', 'apiKey', 'baseUrl',
  'appId', 'appSecret', 'appKey', 'corpId', 'agentId', 'corpSecret', 'webhookUrl', 'region', 'connectionString',
] as const;
const MANAGED_CREDENTIAL_KEYS = new Set([
  'mcpendpointurl', 'tokenurl', 'clientid', 'clientsecret', 'tokenendpointauthmethod',
  'resource', 'authprovider', 'externalaccountid', 'toolkitslug', 'demo',
]);
const MEMBER_AUTH_PROVIDERS = new Set(['token', 'app-secret', 'demo']);
const ADMIN_AUTH_PROVIDERS = new Set([...MEMBER_AUTH_PROVIDERS, 'oauth', 'mcp-oauth', 'composio']);

function extractAccountCredentials(input: AddAccountInput) {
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

  return {
    effectiveAccessToken,
    effectiveApiKey,
    effectiveAppId,
    effectiveAppSecret,
    effectiveAppKey,
    effectiveCorpId,
    effectiveCorpSecret,
    effectiveWebhook,
    effectiveConnStr,
    effectiveExtId,
    hasRealCred,
  };
}

export function assertValidAddAccountCredentials(input: AddAccountInput): void {
  if (!extractAccountCredentials(input).hasRealCred && input.demo !== true) {
    throw new HttpError(400, 'accessToken, token, apiKey, or appId/appSecret is required');
  }
}

/** Only trusted OAuth flows can supply managed credentials on behalf of a member. */
export function buildSanitizedAddAccountInput(
  body: Record<string, unknown>,
  role: 'admin' | 'member',
  userId: string | undefined,
): AddAccountInput {
  if (role !== 'admin' && !userId) throw forbidden('authentication required');
  const input: AddAccountInput = { ownerUserId: role === 'admin' ? null : userId };
  if (body.extraCredentials != null) {
    if (typeof body.extraCredentials !== 'object' || Array.isArray(body.extraCredentials)) {
      throw badRequest('extraCredentials must be a plain object');
    }
    const keys = Object.keys(body.extraCredentials);
    if (keys.some((key) => MANAGED_CREDENTIAL_KEYS.has(key.trim().toLowerCase()))) {
      throw role === 'admin'
        ? badRequest('extraCredentials cannot override managed OAuth/MCP fields')
        : forbidden('extraCredentials contains restricted fields');
    }
    if (keys.length > 0) {
      if (role !== 'admin') throw forbidden('extraCredentials is not allowed on direct account creation');
      input.extraCredentials = { ...body.extraCredentials };
    }
  }
  if (role !== 'admin' && body.externalAccountId !== undefined) {
    throw forbidden('cannot set externalAccountId directly; use the OAuth/Composio connect flow');
  }
  if (typeof body.externalAccountId === 'string' && body.externalAccountId.trim()) {
    input.externalAccountId = body.externalAccountId.trim();
  }
  const provider = typeof body.authProvider === 'string' ? body.authProvider.trim() : '';
  if (provider) {
    const allowed = role === 'admin' ? ADMIN_AUTH_PROVIDERS : MEMBER_AUTH_PROVIDERS;
    if (!allowed.has(provider)) {
      throw forbidden('cannot set managed authProvider directly; use the OAuth/Composio connect flow');
    }
    input.authProvider = provider as AddAccountInput['authProvider'];
  }
  for (const key of HTTP_ACCOUNT_STRING_FIELDS) {
    if (typeof body[key] === 'string') {
      if (key === 'baseUrl') {
        const trimmedUrl = body[key].trim();
        if (trimmedUrl && !/^https?:\/\//i.test(trimmedUrl)) {
          throw badRequest('baseUrl must start with http:// or https://');
        }
        input.baseUrl = trimmedUrl;
      } else {
        input[key] = body[key];
      }
    }
  }
  if (typeof body.demo === 'boolean') input.demo = body.demo;
  if (typeof body.setDefault === 'boolean') input.setDefault = body.setDefault;
  if (Array.isArray(body.scopes)) input.scopes = body.scopes.filter((s): s is string => typeof s === 'string');
  if (body.expiresAtMs === null || (typeof body.expiresAtMs === 'number' && Number.isFinite(body.expiresAtMs))) {
    input.expiresAtMs = body.expiresAtMs;
  }
  return input;
}

/** Owns account persistence, per-owner defaults and credential selection. */
export class ConnectorAccounts {
  constructor(
    private readonly db: HostDatabase,
    private readonly getConnector: (id: string) => ExtendedInstalledConnector | null,
    private readonly emitConnectorsChanged: (payload: Record<string, unknown>) => void,
  ) {}

  listAccounts(connectorId: string): ConnectorAccount[] {
    const rows = this.db.db
      .prepare('SELECT * FROM connector_accounts WHERE connector_id = ? ORDER BY is_default DESC, connected_at_ms ASC')
      .all(connectorId) as Record<string, unknown>[];
    return rows.map((r) => this.mapAccount(r));
  }

  getAccountById(connectorId: string, accountId: string): ConnectorAccount | null {
    const row = this.db.db
      .prepare('SELECT * FROM connector_accounts WHERE id = ? AND connector_id = ?')
      .get(accountId, connectorId) as Record<string, unknown> | undefined;
    return row ? this.mapAccount(row) : null;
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

  addAccount(connectorId: string, input: AddAccountInput): ConnectorAccount {
    const conn = this.getConnector(connectorId);
    if (!conn) throw new HttpError(404, `connector not found: ${connectorId}`);

    const {
      effectiveAccessToken,
      effectiveApiKey,
      effectiveAppId,
      effectiveAppSecret,
      effectiveAppKey,
      effectiveCorpId,
      effectiveCorpSecret,
      effectiveWebhook,
      effectiveConnStr,
      effectiveExtId,
      hasRealCred,
    } = extractAccountCredentials(input);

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
      ...(input.baseUrl && String(input.baseUrl).trim() ? { baseUrl: String(input.baseUrl).trim() } : {}),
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

    const created = this.getAccountById(connectorId, id)!;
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
    return this.getAccountById(connectorId, accountId)!;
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
    return this.getAccountById(connectorId, accountId)!;
  }

  updateAccountCredentials(
    connectorId: string,
    accountId: string,
    patch: AccountCredentialsPatch,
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
    return this.getAccountById(connectorId, accountId)!;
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
      const remaining = this.db.db
        .prepare('SELECT 1 FROM connector_accounts WHERE connector_id = ? LIMIT 1')
        .get(connectorId);
      if (!remaining) {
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

  hasDirectConnectorAuth(connectorId: string): boolean {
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

  resolveScopedAccountContext(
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
    const callerRole: 'admin' | 'member' = caller?.userId ? (caller.role === 'admin' ? 'admin' : 'member') : 'admin';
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
}
