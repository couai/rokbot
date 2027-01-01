import type { LookupAddress } from 'node:dns';
import { raceWithAbort } from '../../kernel/engine/tool-timeout-policy.js';
import type { FetchLike } from '../../kernel/providers/types.js';
import type { HostDatabase } from '../../storage/db.js';
import { HttpError } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import {
  assertSafeFetchAddresses,
  createPinnedFetch,
  readBoundedResponseText,
  type DnsLookupFn,
} from '../../util/ssrf.js';
import type { AccountTokenRefresher } from '../account-token.js';
import type { StdioMcpPool, StdioMcpServerConfig } from '../stdio-pool.js';
import type { ConnectorAccounts } from './accounts.js';
import { isHttpMcp, safeJson, unsealSecretObject, type ExtendedInstalledConnector } from './records.js';

const DEFAULT_MCP_HTTP_TIMEOUT_MS = 30_000;
const MAX_MCP_RESPONSE_BYTES = 1024 * 1024;
const MAX_LEGACY_SSE_BUFFER_BYTES = 1024 * 1024;
const NATIVE_FETCH = globalThis.fetch;

function isCustomFetchImpl(fetchImpl: FetchLike | undefined): boolean {
  return Boolean(
    fetchImpl &&
      fetchImpl !== (globalThis.fetch as unknown as FetchLike) &&
      fetchImpl !== (NATIVE_FETCH as unknown as FetchLike),
  );
}

function wrapNoRedirectFetch(fetchFn: FetchLike): FetchLike {
  return async (target, init = {}) => {
    let res: Response;
    try {
      res = await fetchFn(target, { ...init, redirect: 'error' });
    } catch (err) {
      const causeMsg =
        err && typeof err === 'object' && 'cause' in err && err.cause && typeof err.cause === 'object' && 'message' in err.cause
          ? String((err.cause as { message?: unknown }).message ?? '')
          : '';
      if (/unexpected redirect/i.test(causeMsg)) {
        throw Object.assign(new Error(causeMsg || 'unexpected redirect'), {
          cause: { message: causeMsg || 'unexpected redirect' },
        });
      }
      throw err;
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`unexpected redirect (HTTP ${res.status})`), {
        cause: { message: 'unexpected redirect' },
      });
    }
    return res;
  };
}

interface LegacySseSession {
  postUrl: string;
  postAddresses: LookupAddress[];
  controller: AbortController;
  cancelReader?: () => void;
  waiters: Map<string, { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }>;
  closed: boolean;
}

export function isAuthRequired(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'AUTH_REQUIRED';
}

function createAbortError(signal: AbortSignal | undefined, fallbackMessage: string): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && (reason.name === 'AbortError' || reason.name === 'TimeoutError')) {
    return reason;
  }
  const msg =
    reason instanceof Error
      ? reason.message || fallbackMessage
      : typeof reason === 'string' && reason.trim()
        ? reason
        : fallbackMessage;
  return Object.assign(new Error(msg), { name: 'AbortError' });
}

export function isUnsupportedInitializeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (isAuthRequired(err) || err instanceof HttpError) return false;
  const e = err as { name?: unknown; httpStatus?: unknown; rpcCode?: unknown; message?: unknown };
  if (e.name === 'AbortError' || e.name === 'TimeoutError') return false;
  if (typeof e.rpcCode === 'number' && e.rpcCode === -32601) return true;
  if (typeof e.httpStatus === 'number') {
    if (e.httpStatus === 405 || e.httpStatus === 501) return true;
    if (
      e.httpStatus >= 500 ||
      e.httpStatus === 401 ||
      e.httpStatus === 403 ||
      e.httpStatus === 408 ||
      e.httpStatus === 429
    ) {
      return false;
    }
  }
  const msg = typeof e.message === 'string' ? e.message : '';
  return /\bmethod not found\b|\bunknown method\b|\bunsupported(?: method)?\b|\bnot implemented\b|-32601/i.test(msg);
}

export function ignoreUnsupportedInitialize(err: unknown): void {
  // Stateless servers may omit initialize. Only ignore true protocol-level unsupported method responses;
  // auth, abort, timeout, 5xx, and transport/network failures must propagate without poisoning session state.
  if (!isUnsupportedInitializeError(err)) throw err;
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
  /** Legacy HTTP+SSE (2024-11-05) sessions keyed by `sessionKey`. */
  private readonly legacySseSessions = new Map<string, LegacySseSession>();
  /** Abort/cleanup handles for in-flight legacy SSE handshakes keyed by `sessionKey`. */
  private readonly legacySseHandshakes = new Map<string, Set<() => void>>();
  private oauth?: AccountTokenRefresher;

  constructor(private readonly deps: McpTransportDeps) {}

  setTokenRefresher(oauth: AccountTokenRefresher): void {
    this.oauth = oauth;
  }

  private getTransportFetch(addresses: LookupAddress[]): FetchLike {
    if (isCustomFetchImpl(this.deps.fetchImpl)) {
      return wrapNoRedirectFetch(this.deps.fetchImpl);
    }
    return createPinnedFetch(addresses) as FetchLike;
  }

  private getMcpSessionKey(connectorId: string, accountId?: string, agentId?: string): string {
    const base = accountId ? `${connectorId}::${accountId}` : connectorId;
    // A stateful MCP server keeps per-bot state; one session per bot keeps bots apart.
    return agentId ? `${base}::agent:${agentId}` : base;
  }

  private abortLegacySseHandshakes(sessionKey: string): void {
    const handles = this.legacySseHandshakes.get(sessionKey);
    if (!handles) return;
    this.legacySseHandshakes.delete(sessionKey);
    for (const abortFn of [...handles]) {
      try {
        abortFn();
      } catch {
        // ignore
      }
    }
  }

  private closeLegacySseSession(sessionKey: string, reason = 'MCP SSE session closed'): void {
    this.abortLegacySseHandshakes(sessionKey);
    const sess = this.legacySseSessions.get(sessionKey);
    if (!sess) return;
    this.legacySseSessions.delete(sessionKey);
    if (!sess.closed) {
      sess.closed = true;
      sess.controller.abort();
      try {
        sess.cancelReader?.();
      } catch {
        // ignore
      }
      const err = new Error(reason);
      for (const w of sess.waiters.values()) {
        w.reject(err);
      }
      sess.waiters.clear();
    }
  }

  clearSessions(connectorId: string): void {
    const prefix = `${connectorId}::`;
    for (const key of [...this.mcpSessions.keys()]) {
      if (key === connectorId || key.startsWith(prefix)) this.mcpSessions.delete(key);
    }
    for (const key of [...this.mcpSessionInitialized]) {
      if (key === connectorId || key.startsWith(prefix)) this.mcpSessionInitialized.delete(key);
    }
    for (const key of [...this.legacySseHandshakes.keys()]) {
      if (key === connectorId || key.startsWith(prefix)) this.abortLegacySseHandshakes(key);
    }
    for (const key of [...this.legacySseSessions.keys()]) {
      if (key === connectorId || key.startsWith(prefix)) this.closeLegacySseSession(key);
    }
  }

  clearAllSessions(): void {
    this.mcpSessions.clear();
    this.mcpSessionInitialized.clear();
    for (const key of [...this.legacySseHandshakes.keys()]) {
      this.abortLegacySseHandshakes(key);
    }
    for (const key of [...this.legacySseSessions.keys()]) {
      this.closeLegacySseSession(key);
    }
  }

  private buildConnectorHeaders(
    connectorId: string,
    opts?: {
      overrideToken?: string;
      sessionKey?: string;
      suppressConnectorAuth?: boolean;
      disableUnscopedAccountFallback?: boolean;
      agentId?: string;
    },
  ): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (opts?.agentId) {
      // Which bot is calling: lets an MCP server (or a gateway in front of it)
      // apply per-bot access rules, quotas and audit.
      headers['X-RokBot-Agent-Id'] = opts.agentId;
    }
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

  private async openLegacySseSession(
    connectorId: string,
    sseUrl: string,
    sessionKey: string,
    headers: Record<string, string>,
    allowPrivateAndLocal: boolean,
    signal: AbortSignal,
    sseAddresses: LookupAddress[],
  ): Promise<LegacySseSession> {
    this.closeLegacySseSession(sessionKey, 'MCP SSE session replaced');
    const sseHeaders: Record<string, string> = { ...headers, Accept: 'text/event-stream' };
    delete sseHeaders['Content-Type'];
    delete sseHeaders['content-type'];

    const controller = new AbortController();
    const onHandshakeAbort = () => controller.abort(signal.reason);
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      signal.addEventListener('abort', onHandshakeAbort, { once: true });
    }

    let abortedByClear = false;
    let cancelReaderFn: (() => void) | undefined;
    let rejectPendingEndpoint: ((err: Error) => void) | undefined;
    const handshakeAbortHandle = () => {
      if (abortedByClear) return;
      abortedByClear = true;
      const err = new Error('MCP SSE session closed during handshake');
      controller.abort(err);
      try {
        cancelReaderFn?.();
      } catch {
        // ignore
      }
      rejectPendingEndpoint?.(err);
    };
    let handshakeSet = this.legacySseHandshakes.get(sessionKey);
    if (!handshakeSet) {
      handshakeSet = new Set();
      this.legacySseHandshakes.set(sessionKey, handshakeSet);
    }
    handshakeSet.add(handshakeAbortHandle);

    try {
      let resp: Response;
      try {
        resp = await this.getTransportFetch(sseAddresses)(sseUrl, {
          method: 'GET',
          redirect: 'error',
          headers: sseHeaders,
          signal: controller.signal,
        });
      } catch (err) {
        controller.abort();
        throw err;
      }
      if (abortedByClear) {
        void resp.body?.cancel().catch(() => undefined);
        controller.abort();
        throw new Error('MCP SSE session closed during handshake');
      }
      if (resp.status === 401) {
        void resp.body?.cancel().catch(() => undefined);
        controller.abort();
        throw Object.assign(new Error('Authentication required (HTTP 401). Update credentials and test the connector.'), {
          code: 'AUTH_REQUIRED',
        });
      }
      if (!resp.ok || !resp.body) {
        void resp.body?.cancel().catch(() => undefined);
        controller.abort();
        throw Object.assign(new Error(`Legacy MCP SSE handshake failed (HTTP ${resp.status})`), {
          httpStatus: resp.status,
        });
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const waiters = new Map<string, { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }>();

      let resolveEndpoint!: (postUrl: string) => void;
      let rejectEndpoint!: (err: Error) => void;
      const endpointPromise = new Promise<string>((resolve, reject) => {
        resolveEndpoint = resolve;
        rejectEndpoint = reject;
      });
      let endpointResolved = false;

      const sess: LegacySseSession = {
        postUrl: '',
        postAddresses: [],
        controller,
        cancelReader: () => {
          void reader.cancel().catch(() => undefined);
        },
        waiters,
        closed: false,
      };
      cancelReaderFn = sess.cancelReader;
      rejectPendingEndpoint = (err: Error) => {
        sess.closed = true;
        if (!endpointResolved) {
          endpointResolved = true;
          rejectEndpoint(err);
        }
      };

      const dispatchFrame = async (rawFrame: string) => {
        let eventType = 'message';
        const dataLines: string[] = [];
        for (const line of rawFrame.split(/\r?\n/)) {
          if (!line || line.startsWith(':')) continue;
          if (line.startsWith('event:')) {
            eventType = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        const data = dataLines.join('\n').trim();
        if (!data) return;

        if (!endpointResolved && eventType === 'endpoint') {
          try {
            const resolved = new URL(data, sseUrl);
            if (resolved.origin !== new URL(sseUrl).origin) {
              throw new Error('Legacy MCP SSE endpoint changed origin');
            }
            const { url: safePostUrl, addresses: postAddresses } = await assertSafeFetchAddresses(
              resolved.toString(),
              allowPrivateAndLocal,
              this.deps.lookupFn,
              allowPrivateAndLocal,
            );
            if (abortedByClear || sess.closed) {
              throw new Error('MCP SSE session closed during handshake');
            }
            endpointResolved = true;
            sess.postUrl = safePostUrl.toString();
            sess.postAddresses = postAddresses;
            resolveEndpoint(sess.postUrl);
          } catch (err) {
            if (!endpointResolved) {
              endpointResolved = true;
              rejectEndpoint(err instanceof Error ? err : new Error(String(err)));
            }
          }
          return;
        }

        if (data === '[DONE]') return;
        const parsed = safeJson<Record<string, unknown> | null>(data, null);
        if (!parsed || parsed.id === undefined || parsed.id === null) return;
        const waiter = waiters.get(String(parsed.id));
        if (waiter) {
          waiters.delete(String(parsed.id));
          waiter.resolve(parsed);
        }
      };

      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            if (Buffer.byteLength(buffer, 'utf8') > MAX_LEGACY_SSE_BUFFER_BYTES) {
              throw new Error('Legacy MCP SSE stream buffer exceeded 1 MiB limit');
            }
            for (;;) {
              const sepMatch = /\r?\n\r?\n/.exec(buffer);
              if (!sepMatch || sepMatch.index === undefined) break;
              const frame = buffer.slice(0, sepMatch.index);
              buffer = buffer.slice(sepMatch.index + sepMatch[0].length);
              await dispatchFrame(frame);
            }
          }
          if (buffer.trim()) {
            await dispatchFrame(buffer);
          }
          if (!endpointResolved) {
            endpointResolved = true;
            rejectEndpoint(new Error('Legacy MCP SSE stream closed before sending endpoint event'));
          }
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          if (!endpointResolved) {
            endpointResolved = true;
            rejectEndpoint(error);
          }
        } finally {
          signal.removeEventListener('abort', onHandshakeAbort);
          reader.releaseLock();
          sess.closed = true;
          if (this.legacySseSessions.get(sessionKey) === sess) {
            this.legacySseSessions.delete(sessionKey);
          }
          const err = new Error('Legacy MCP SSE stream closed');
          for (const w of sess.waiters.values()) {
            w.reject(err);
          }
          sess.waiters.clear();
        }
      })();

      if (abortedByClear) {
        controller.abort();
        sess.cancelReader?.();
        throw new Error('MCP SSE session closed during handshake');
      }

      let postUrl: string;
      try {
        postUrl = await endpointPromise;
      } catch (err) {
        controller.abort();
        sess.cancelReader?.();
        throw err;
      }
      if (abortedByClear || sess.closed) {
        controller.abort();
        sess.cancelReader?.();
        throw new Error('MCP SSE session closed during handshake');
      }
      sess.postUrl = postUrl;
      this.legacySseSessions.set(sessionKey, sess);
      return sess;
    } finally {
      signal.removeEventListener('abort', onHandshakeAbort);
      const set = this.legacySseHandshakes.get(sessionKey);
      if (set) {
        set.delete(handshakeAbortHandle);
        if (set.size === 0) {
          this.legacySseHandshakes.delete(sessionKey);
        }
      }
    }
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
      timeoutMs?: number;
      isPerAccountEndpoint?: boolean;
      /** Calling bot (agent) id; enables per-bot MCP sessions and the identity header. */
      agentId?: string;
    },
  ): Promise<unknown> {
    if (opts?.signal?.aborted) {
      throw createAbortError(opts.signal, `MCP "${method}" aborted`);
    }
    const connRow = this.deps.db.db
      .prepare('SELECT owner_user_id, shared_with_members, kind FROM connectors WHERE id = ?')
      .get(connectorId) as { owner_user_id: string | null; shared_with_members: number; kind: string } | undefined;
    const allowPrivateAndLocal =
      connRow?.owner_user_id === null && !connRow.shared_with_members && !opts?.isPerAccountEndpoint;
    let endpointAddresses: LookupAddress[] = [];
    try {
      const checked = await assertSafeFetchAddresses(
        endpointUrl,
        allowPrivateAndLocal,
        this.deps.lookupFn,
        allowPrivateAndLocal,
      );
      endpointAddresses = checked.addresses;
    } catch (err) {
      throw new HttpError(403, err instanceof Error ? err.message : 'MCP endpoint blocked by SSRF guard');
    }

    const sessionKey = this.getMcpSessionKey(connectorId, opts?.accountId, opts?.agentId);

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
        const { signal: _callerSignal, ...initOpts } = opts ?? {};
        initPromise = this.jsonRpc(
          connectorId,
          endpointUrl,
          'initialize',
          {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'rokbot-host', version: '0.1.0' },
          },
          { ...initOpts, overrideToken: tokenOverride, retriedSession: true },
        )
          .then(() => {
            this.mcpSessionInitialized.add(sessionKey);
          })
          .catch((err) => {
            ignoreUnsupportedInitialize(err);
            this.mcpSessionInitialized.add(sessionKey);
          })
          .finally(() => {
            if (this.mcpInitInFlight.get(sessionKey) === initPromise) {
              this.mcpInitInFlight.delete(sessionKey);
            }
          });
        // Prevent unhandled rejection if every caller aborts before a failing initialize settles.
        initPromise.catch(() => undefined);
        this.mcpInitInFlight.set(sessionKey, initPromise);
      }
      try {
        await raceWithAbort(initPromise, opts?.signal, 'MCP initialize');
      } catch (err) {
        if (opts?.signal?.aborted) {
          throw createAbortError(opts.signal, 'MCP initialize aborted');
        }
        throw err;
      }
    }

    const sentToken = tokenOverride;
    const headers = this.buildConnectorHeaders(connectorId, {
      overrideToken: tokenOverride,
      sessionKey,
      suppressConnectorAuth: opts?.suppressConnectorAuth,
      disableUnscopedAccountFallback: opts?.disableUnscopedAccountFallback,
      agentId: opts?.agentId,
    });
    const rpcId = uuid();
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: rpcId,
      method,
      params,
    });
    const hadSessionId = Boolean(headers['Mcp-Session-Id']);
    const timeoutSignal = AbortSignal.timeout(opts?.timeoutMs ?? DEFAULT_MCP_HTTP_TIMEOUT_MS);
    const callSignal = opts?.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
    let legacySession = this.legacySseSessions.get(sessionKey);
    const usingLegacySession = Boolean(legacySession && !legacySession.closed && legacySession.postUrl);
    const targetUrl = usingLegacySession ? legacySession!.postUrl : endpointUrl;
    const targetAddresses = usingLegacySession ? legacySession!.postAddresses : endpointAddresses;

    let legacyWaiterPromise: Promise<Record<string, unknown>> | null = null;
    const registerLegacyWaiter = (sess: LegacySseSession): Promise<Record<string, unknown>> => {
      const p = new Promise<Record<string, unknown>>((resolve, reject) => {
        const onAbort = () => {
          sess.waiters.delete(rpcId);
          reject(callSignal.reason instanceof Error ? callSignal.reason : new Error('MCP SSE request aborted'));
        };
        if (callSignal.aborted) {
          onAbort();
          return;
        }
        callSignal.addEventListener('abort', onAbort, { once: true });
        sess.waiters.set(rpcId, {
          resolve: (m) => {
            callSignal.removeEventListener('abort', onAbort);
            resolve(m);
          },
          reject: (e) => {
            callSignal.removeEventListener('abort', onAbort);
            reject(e);
          },
        });
      });
      p.catch(() => undefined);
      return p;
    };

    if (legacySession && !legacySession.closed) {
      legacyWaiterPromise = registerLegacyWaiter(legacySession);
    }

    let resp: Response;
    try {
      resp = await this.getTransportFetch(targetAddresses)(targetUrl, {
        method: 'POST',
        redirect: 'error',
        headers,
        body,
        signal: callSignal,
      });
    } catch (err) {
      legacySession?.waiters.delete(rpcId);
      throw err;
    }

    if (resp.status === 405 && (!legacySession || legacySession.closed)) {
      legacySession?.waiters.delete(rpcId);
      legacyWaiterPromise = null;
      void resp.body?.cancel().catch(() => undefined);
      legacySession = await this.openLegacySseSession(
        connectorId,
        endpointUrl,
        sessionKey,
        headers,
        allowPrivateAndLocal,
        callSignal,
        endpointAddresses,
      );
      legacyWaiterPromise = registerLegacyWaiter(legacySession);
      try {
        resp = await this.getTransportFetch(legacySession.postAddresses)(legacySession.postUrl, {
          method: 'POST',
          redirect: 'error',
          headers,
          body,
          signal: callSignal,
        });
      } catch (err) {
        legacySession.waiters.delete(rpcId);
        throw err;
      }
    }

    const respSession = resp.headers.get('mcp-session-id');
    if (respSession && respSession.trim()) {
      this.mcpSessions.set(sessionKey, respSession.trim());
    }

    if (resp.status === 401 && opts?.accountId && opts?.userId && this.oauth && !opts.retriedAuth) {
      void resp.body?.cancel().catch(() => undefined);
      this.closeLegacySseSession(sessionKey);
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
      this.closeLegacySseSession(sessionKey);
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

    if (resp.status === 204) {
      legacySession?.waiters.delete(rpcId);
      void resp.body?.cancel().catch(() => undefined);
      if (method === 'initialize') this.mcpSessionInitialized.add(sessionKey);
      return undefined;
    }

    const { text } = await readBoundedResponseText(resp, MAX_MCP_RESPONSE_BYTES, {
      throwOnExceed: true,
      label: 'MCP response',
    });

    if (resp.status === 202 && !text.trim()) {
      if (legacyWaiterPromise) {
        const sseMsg = await legacyWaiterPromise;
        if (sseMsg.error && typeof sseMsg.error === 'object') {
          const errObj = sseMsg.error as { message?: string; code?: number };
          throw Object.assign(new Error(errObj.message ?? `MCP error ${errObj.code ?? ''}`), {
            ...(typeof errObj.code === 'number' ? { rpcCode: errObj.code } : {}),
          });
        }
        if (method === 'initialize') this.mcpSessionInitialized.add(sessionKey);
        const serializedSse = JSON.stringify(sseMsg.result ?? null);
        if (Buffer.byteLength(serializedSse, 'utf8') > 256 * 1024) {
          return { truncated: true, preview: serializedSse.slice(0, 200_000) };
        }
        return sseMsg.result;
      }
      if (method === 'initialize') this.mcpSessionInitialized.add(sessionKey);
      return undefined;
    }

    legacySession?.waiters.delete(rpcId);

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
        ).catch((err) => {
          ignoreUnsupportedInitialize(err);
          this.mcpSessionInitialized.add(sessionKey);
        });
        return await this.jsonRpc(connectorId, endpointUrl, method, params, {
          ...opts,
          overrideToken: tokenOverride,
          retriedSession: true,
        });
      }
      throw Object.assign(new Error(`HTTP ${resp.status}: ${text.slice(0, 200)}`), {
        httpStatus: resp.status,
      });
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
      throw Object.assign(new Error(errObj.message ?? `MCP error ${errObj.code ?? ''}`), {
        ...(typeof errObj.code === 'number' ? { rpcCode: errObj.code } : {}),
      });
    }
    if (method === 'initialize') {
      this.mcpSessionInitialized.add(sessionKey);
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
      agentId?: string;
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
      timeoutMs: opts?.timeoutMs,
      agentId: opts?.agentId,
    });
  }
}
