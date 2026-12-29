import type { FetchLike } from '../../kernel/providers/types.js';
import type { HostDatabase } from '../../storage/db.js';
import { HttpError } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import { assertSafeFetchUrl, type DnsLookupFn } from '../../util/ssrf.js';
import type { AccountTokenRefresher } from '../account-token.js';
import type { StdioMcpPool, StdioMcpServerConfig } from '../stdio-pool.js';
import type { ConnectorAccounts } from './accounts.js';
import { isHttpMcp, safeJson, unsealSecretObject, type ExtendedInstalledConnector } from './records.js';

export function isAuthRequired(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'AUTH_REQUIRED';
}

export function ignoreUnsupportedInitialize(err: unknown): void {
  // Stateless servers may omit initialize. An explicit 401 is terminal.
  if (isAuthRequired(err)) throw err;
}

/** Keep the endpoint's origin with the URL so account overrides never inherit host network access. */
export function resolveMcpEndpoint(accountUrl: unknown, connectorUrl?: string | null, catalogUrl?: string | null) {
  const override = typeof accountUrl === 'string' ? accountUrl.trim() : '';
  return {
    effectiveMcpUrl: override || connectorUrl || catalogUrl || '',
    isPerAccountEndpoint: Boolean(override),
  };
}

interface McpTransportDeps {
  db: HostDatabase;
  fetchImpl: FetchLike;
  lookupFn?: DnsLookupFn;
  stdioPool: StdioMcpPool;
  accounts: Pick<ConnectorAccounts, 'listAccounts' | 'getAccountCredentials'>;
  emitConnectorsChanged: (payload: Record<string, unknown>) => void;
}

/** Session state belongs to one manager and is keyed by connector and account. */
export class McpTransport {
  private readonly mcpSessions = new Map<string, string>();
  /** Connectors for which `initialize` has already been attempted (avoids redundant round-trips on stateless servers). */
  private readonly mcpSessionInitialized = new Set<string>();
  /** In-flight `initialize` promises per connector, so concurrent calls share one round-trip. */
  private readonly mcpInitInFlight = new Map<string, Promise<void>>();
  private oauth?: AccountTokenRefresher;

  constructor(private readonly deps: McpTransportDeps) {}

  setTokenRefresher(oauth: AccountTokenRefresher): void {
    this.oauth = oauth;
  }

  private getMcpSessionKey(connectorId: string, accountId?: string): string {
    return accountId ? `${connectorId}::${accountId}` : connectorId;
  }

  clearSessions(connectorId: string): void {
    const prefix = `${connectorId}::`;
    for (const key of [...this.mcpSessions.keys()]) {
      if (key === connectorId || key.startsWith(prefix)) this.mcpSessions.delete(key);
    }
    for (const key of [...this.mcpSessionInitialized]) {
      if (key === connectorId || key.startsWith(prefix)) this.mcpSessionInitialized.delete(key);
    }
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
    const row = this.deps.db.db.prepare('SELECT auth_json, config_json FROM connectors WHERE id = ?').get(connectorId) as
      | { auth_json: string; config_json: string }
      | undefined;
    const auth = unsealSecretObject(this.deps.db.dataDir, row?.auth_json);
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
      const accts = this.deps.accounts.listAccounts(connectorId);
      const active = accts.find((a) => a.isDefault) ?? accts[0];
      if (active) {
        const creds = this.deps.accounts.getAccountCredentials(active.id);
        const acctTok =
          (typeof creds.accessToken === 'string' && creds.accessToken) ||
          (typeof creds.apiKey === 'string' && creds.apiKey);
        if (acctTok) headers.Authorization = `Bearer ${acctTok}`;
      }
    }
    return headers;
  }

  async jsonRpc(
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
      isPerAccountEndpoint?: boolean;
    },
  ): Promise<unknown> {
    const connRow = this.deps.db.db
      .prepare('SELECT owner_user_id, shared_with_members, kind FROM connectors WHERE id = ?')
      .get(connectorId) as { owner_user_id: string | null; shared_with_members: number; kind: string } | undefined;
    const allowPrivateAndLocal =
      connRow?.owner_user_id === null && !connRow.shared_with_members && !opts?.isPerAccountEndpoint;
    try {
      await assertSafeFetchUrl(endpointUrl, allowPrivateAndLocal, this.deps.lookupFn, allowPrivateAndLocal);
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
        const refreshedCreds = this.deps.accounts.getAccountCredentials(opts.accountId);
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
        initPromise = this.jsonRpc(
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
    const resp = await this.deps.fetchImpl(endpointUrl, {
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
        const latestCreds = this.deps.accounts.getAccountCredentials(opts.accountId);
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
          const nextCreds = this.deps.accounts.getAccountCredentials(opts.accountId);
          nextTok = typeof nextCreds.accessToken === 'string' ? nextCreds.accessToken : undefined;
        }
        return await this.jsonRpc(connectorId, endpointUrl, method, params, {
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
        this.deps.db.db
          .prepare("UPDATE connectors SET status = 'auth-required', last_checked_at_ms = ?, last_error = ?, updated_at_ms = ? WHERE id = ?")
          .run(now, message, now, connectorId);
        this.deps.emitConnectorsChanged({ type: 'auth-required', connectorId });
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
        await this.jsonRpc(
          connectorId,
          endpointUrl,
          'initialize',
          { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rokbot-host', version: '0.1.0' } },
          { ...opts, overrideToken: tokenOverride, retriedSession: true },
        ).catch(ignoreUnsupportedInitialize);
        return await this.jsonRpc(connectorId, endpointUrl, method, params, {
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

  async request(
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
      return this.deps.stdioPool.request(conn.id, cfg, method, params, {
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
      });
    }
    if (isHttpMcp(conn.kind) && conn.status === 'auth-required') {
      throw Object.assign(new Error(conn.error || 'Authentication required'), { code: 'AUTH_REQUIRED' });
    }
    const url = conn.url ?? '';
    if (!url) throw new Error(`MCP connector "${conn.id}" has no endpoint URL`);
    return this.jsonRpc(conn.id, url, method, params, {
      accountId: opts?.accountId,
      userId: opts?.userId,
      overrideToken: opts?.overrideToken,
      suppressConnectorAuth: opts?.suppressConnectorAuth,
      disableUnscopedAccountFallback: opts?.disableUnscopedAccountFallback,
      signal: opts?.signal,
    });
  }
}
