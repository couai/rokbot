import { createHash, randomBytes } from 'node:crypto';
import type { FetchLike } from '../kernel/providers/types.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, forbidden, notFound } from '../util/http.js';
import { newToken } from '../util/ids.js';
import {
  assertSafeEndpointUrlSync,
  assertSafeFetchAddresses,
  createPinnedFetch,
  readBoundedResponseText,
  type DnsLookupFn,
} from '../util/ssrf.js';
import { decryptVaultSecret, encryptVaultSecret, type EncryptedSecretBlob } from '../util/vault-crypto.js';
import type { ComposioGatewayManager } from './composio.js';
import { isHostOnlyConnectorMeta, type ConnectorsManager } from './manager.js';
import type { AccountTokenRefresher, AccountTokenRequest } from './account-token.js';

/**
 * Cleanroom OAuth 2.1 PKCE (`S256`) + MCP Discovery / DCR (RFC 9728 / RFC 8414 / RFC 7591)
 * + Saved Pre-registered OAuth Apps + Composio Connect Link State Manager.
 */

export type TokenEndpointAuthMethod = 'client_secret_post' | 'client_secret_basic' | 'none';

export interface PendingOAuthState {
  state: string;
  userId: string;
  connectorId: string;
  codeVerifier: string;
  codeChallenge: string;
  redirectUri: string;
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
  resource?: string;
  authProvider?: 'oauth' | 'mcp-oauth' | 'composio';
  mcpEndpointUrl?: string;
  toolkitSlug?: string;
  connectedAccountId?: string;
  label?: string;
  returnTo?: string;
  scopes: string[];
  createdAtMs: number;
  expiresAtMs: number;
}

export interface CompletedOAuthState {
  state: string;
  userId: string;
  connectorId: string;
  status: 'completed' | 'error';
  accountId?: string;
  error?: string;
  completedAtMs: number;
}

export interface StoredOAuthAppRecord {
  clientId: string;
  sealedClientSecret?: EncryptedSecretBlob;
  authorizeUrl?: string;
  tokenUrl?: string;
  scopes?: string[];
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
  updatedAtMs: number;
}

export interface ResolvedOAuthAppConfig {
  clientId: string;
  clientSecret?: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  scopes?: string[];
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
  source: 'db' | 'env';
}

export interface OAuthAppPublicMeta {
  configured: boolean;
  clientId?: string;
  hasClientSecret: boolean;
  authorizeUrl?: string;
  tokenUrl?: string;
  scopes?: string[];
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
  source: 'db' | 'env' | 'none';
}

interface StoredDcrClientRecord {
  clientId: string;
  sealedClientSecret?: EncryptedSecretBlob;
  tokenEndpointAuthMethod: TokenEndpointAuthMethod;
  registrationUrl: string;
  createdAtMs: number;
}

export interface McpOAuthDiscoveryResult {
  ok: boolean;
  authorizeUrl?: string;
  tokenUrl?: string;
  registrationUrl?: string;
  resource?: string;
  scopes?: string[];
  clientId?: string;
  clientSecret?: string;
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
  reason?: string;
}

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const COMPLETED_STATE_TTL_MS = 2 * 60 * 1000;
const MAX_PENDING_OAUTH_STATES = 500;
const MAX_COMPLETED_OAUTH_STATES = 500;
const OAUTH_DEFAULT_TIMEOUT_MS = 30_000;
const OAUTH_MAX_RESPONSE_BYTES = 512 * 1024;
const OAUTH_APPS_SCOPE = 'connector_oauth_apps';
const DCR_CLIENTS_SCOPE = 'connector_dcr_clients';
const MAX_DCR_CLIENT_ENTRIES = 128;

const BLOCKED_REDIRECT_SCHEMES = new Set([
  'javascript:',
  'data:',
  'file:',
  'vbscript:',
  'blob:',
  'about:',
  'ftp:',
]);

export function validateOAuthRedirectUri(raw: string): URL {
  if (typeof raw !== 'string') {
    throw badRequest('redirectUri: invalid URL');
  }
  if (/[\r\n\0]/.test(raw)) {
    throw badRequest('redirectUri: control characters are not allowed');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw badRequest('redirectUri: URL is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest('redirectUri: invalid URL');
  }
  const protocol = parsed.protocol.toLowerCase();
  if (BLOCKED_REDIRECT_SCHEMES.has(protocol)) {
    throw badRequest(`redirectUri: unsupported scheme "${protocol}"`);
  }
  if (protocol === 'http:' || protocol === 'https:') {
    if (!parsed.hostname) {
      throw badRequest('redirectUri: missing hostname');
    }
    return parsed;
  }
  // Allow valid app custom schemes (e.g. rokbot://oauth/callback) per RFC 3986
  if (!/^[a-z][a-z0-9+.-]*:$/.test(protocol) || (!parsed.host && !parsed.pathname)) {
    throw badRequest(`redirectUri: invalid scheme "${protocol}"`);
  }
  return parsed;
}

export function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

export function validateOAuthEndpointUrl(raw: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = assertSafeEndpointUrlSync(raw, false);
  } catch (err) {
    throw badRequest(`${label}: ${err instanceof Error ? err.message : 'invalid URL'}`);
  }
  if (parsed.username || parsed.password) {
    throw badRequest(`${label}: must not contain embedded credentials`);
  }
  if (parsed.protocol !== 'https:') {
    throw badRequest(`${label}: must use https`);
  }
  return parsed;
}

function envPrefixForConnector(connectorId: string): string {
  return `ROKBOT_OAUTH_${connectorId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

function parseTokenResponseText(text: string, contentType: string): Record<string, unknown> {
  const ct = contentType.toLowerCase();
  if (ct.includes('application/x-www-form-urlencoded') || (!text.trim().startsWith('{') && text.includes('='))) {
    const sp = new URLSearchParams(text);
    const out: Record<string, unknown> = {};
    for (const [k, v] of sp.entries()) {
      out[k] = k === 'expires_in' && /^\d+$/.test(v) ? Number(v) : v;
    }
    return out;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

function parseResourceMetadataHeader(wwwAuth: string | null): string | null {
  if (!wwwAuth) return null;
  const m = /resource_metadata\s*=\s*(?:"([^"]+)"|([^\s,;]+))/i.exec(wwwAuth);
  const url = (m?.[1] ?? m?.[2] ?? '').trim();
  return url || null;
}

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

export class OAuthPkceManager implements AccountTokenRefresher {
  private readonly states = new Map<string, PendingOAuthState>();
  private readonly completedStates = new Map<string, CompletedOAuthState>();
  private readonly inflightRefreshes = new Map<string, Promise<{ ok: true; expiresAtMs: number }>>();
  private readonly dcrLru = new Set<string>();
  private composio?: ComposioGatewayManager;

  constructor(
    private readonly db: HostDatabase,
    private readonly connectors: ConnectorsManager,
    private readonly fetchImpl: FetchLike = globalThis.fetch as FetchLike,
    private readonly lookupFn?: DnsLookupFn,
  ) {}

  private syncDcrLru(dcrMap: Record<string, StoredDcrClientRecord>): void {
    for (const k of this.dcrLru) {
      if (!Object.prototype.hasOwnProperty.call(dcrMap, k)) {
        this.dcrLru.delete(k);
      }
    }
    for (const k of Object.keys(dcrMap)) {
      if (!this.dcrLru.has(k)) {
        this.dcrLru.add(k);
      }
    }
  }

  private touchDcrLru(dcrMap: Record<string, StoredDcrClientRecord>, cacheKey: string): void {
    this.syncDcrLru(dcrMap);
    this.dcrLru.delete(cacheKey);
    this.dcrLru.add(cacheKey);
  }

  setComposioGateway(composio: ComposioGatewayManager): void {
    this.composio = composio;
  }

  /* ---------------------- Saved OAuth App Configs ---------------------- */

  getOAuthAppConfig(connectorId: string): ResolvedOAuthAppConfig | null {
    const map = this.db.getJsonScope<Record<string, StoredOAuthAppRecord>>(OAUTH_APPS_SCOPE, {});
    const stored = map[connectorId];
    if (stored && stored.clientId) {
      let clientSecret: string | undefined;
      if (stored.sealedClientSecret) {
        try {
          clientSecret = decryptVaultSecret(this.db.dataDir, stored.sealedClientSecret);
        } catch {
          clientSecret = undefined;
        }
      }
      return {
        clientId: stored.clientId,
        ...(clientSecret ? { clientSecret } : {}),
        ...(stored.authorizeUrl ? { authorizeUrl: stored.authorizeUrl } : {}),
        ...(stored.tokenUrl ? { tokenUrl: stored.tokenUrl } : {}),
        ...(stored.scopes ? { scopes: stored.scopes } : {}),
        ...(stored.tokenEndpointAuthMethod ? { tokenEndpointAuthMethod: stored.tokenEndpointAuthMethod } : {}),
        source: 'db',
      };
    }
    const prefix = envPrefixForConnector(connectorId);
    const envClientId = (process.env[`${prefix}_CLIENT_ID`] ?? '').trim();
    if (envClientId) {
      const envSecret = (process.env[`${prefix}_CLIENT_SECRET`] ?? '').trim();
      const envAuthUrl = (process.env[`${prefix}_AUTHORIZE_URL`] ?? '').trim();
      const envTokenUrl = (process.env[`${prefix}_TOKEN_URL`] ?? '').trim();
      const envScopes = (process.env[`${prefix}_SCOPES`] ?? '')
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      return {
        clientId: envClientId,
        ...(envSecret ? { clientSecret: envSecret } : {}),
        ...(envAuthUrl ? { authorizeUrl: envAuthUrl } : {}),
        ...(envTokenUrl ? { tokenUrl: envTokenUrl } : {}),
        ...(envScopes.length > 0 ? { scopes: envScopes } : {}),
        source: 'env',
      };
    }
    return null;
  }

  getOAuthAppPublicMeta(connectorId: string): OAuthAppPublicMeta {
    const resolved = this.getOAuthAppConfig(connectorId);
    if (!resolved) {
      return { configured: false, hasClientSecret: false, source: 'none' };
    }
    return {
      configured: true,
      clientId: resolved.clientId,
      hasClientSecret: Boolean(resolved.clientSecret),
      ...(resolved.authorizeUrl ? { authorizeUrl: resolved.authorizeUrl } : {}),
      ...(resolved.tokenUrl ? { tokenUrl: resolved.tokenUrl } : {}),
      ...(resolved.scopes ? { scopes: resolved.scopes } : {}),
      ...(resolved.tokenEndpointAuthMethod ? { tokenEndpointAuthMethod: resolved.tokenEndpointAuthMethod } : {}),
      source: resolved.source,
    };
  }

  saveOAuthAppConfig(
    connectorId: string,
    input: {
      clientId: string;
      clientSecret?: string | null;
      authorizeUrl?: string;
      tokenUrl?: string;
      scopes?: string[];
      tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
    },
  ): OAuthAppPublicMeta {
    const cleanClientId = input.clientId.trim();
    if (!cleanClientId) throw badRequest('clientId is required');
    const map = this.db.getJsonScope<Record<string, StoredOAuthAppRecord>>(OAUTH_APPS_SCOPE, {});
    const prev = map[connectorId];
    let authorizeUrl = input.authorizeUrl?.trim() || prev?.authorizeUrl;
    let tokenUrl = input.tokenUrl?.trim() || prev?.tokenUrl;
    if (authorizeUrl) validateOAuthEndpointUrl(authorizeUrl, 'authorizeUrl');
    if (tokenUrl) validateOAuthEndpointUrl(tokenUrl, 'tokenUrl');

    let sealedClientSecret = prev?.sealedClientSecret;
    if (input.clientSecret === null) {
      sealedClientSecret = undefined;
    } else if (typeof input.clientSecret === 'string' && input.clientSecret.trim()) {
      sealedClientSecret = encryptVaultSecret(this.db.dataDir, input.clientSecret.trim());
    }

    const next: StoredOAuthAppRecord = {
      clientId: cleanClientId,
      ...(sealedClientSecret ? { sealedClientSecret } : {}),
      ...(authorizeUrl ? { authorizeUrl } : {}),
      ...(tokenUrl ? { tokenUrl } : {}),
      ...(Array.isArray(input.scopes) ? { scopes: input.scopes.map((s) => s.trim()).filter(Boolean) } : prev?.scopes ? { scopes: prev.scopes } : {}),
      ...(input.tokenEndpointAuthMethod
        ? { tokenEndpointAuthMethod: input.tokenEndpointAuthMethod }
        : prev?.tokenEndpointAuthMethod
          ? { tokenEndpointAuthMethod: prev.tokenEndpointAuthMethod }
          : {}),
      updatedAtMs: Date.now(),
    };
    this.db.setJsonScope(OAUTH_APPS_SCOPE, { ...map, [connectorId]: next });
    return this.getOAuthAppPublicMeta(connectorId);
  }

  deleteOAuthAppConfig(connectorId: string): void {
    const map = this.db.getJsonScope<Record<string, StoredOAuthAppRecord>>(OAUTH_APPS_SCOPE, {});
    if (connectorId in map) {
      const next = { ...map };
      delete next[connectorId];
      this.db.setJsonScope(OAUTH_APPS_SCOPE, next);
    }
  }

  /* -------------- MCP OAuth 2.1 Discovery & DCR (RFC 9728/8414/7591) -------------- */

  private async resolveSafeFetch(rawUrl: string): Promise<{ url: URL; fetchFn: FetchLike }> {
    const { url, addresses } = await assertSafeFetchAddresses(rawUrl, false, this.lookupFn);
    if (url.username || url.password) {
      throw badRequest('OAuth endpoint URL must not contain embedded credentials');
    }
    if (url.protocol !== 'https:') {
      throw badRequest('OAuth endpoint URL must use https');
    }
    if (isCustomFetchImpl(this.fetchImpl)) {
      return { url, fetchFn: wrapNoRedirectFetch(this.fetchImpl) };
    }
    return { url, fetchFn: createPinnedFetch(addresses) as FetchLike };
  }

  private async safeFetchJson(rawUrl: string): Promise<{ ok: boolean; status: number; headers: Headers; json: Record<string, unknown> | null }> {
    const { url: safeUrl, fetchFn } = await this.resolveSafeFetch(rawUrl);
    const resp = await fetchFn(safeUrl.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(OAUTH_DEFAULT_TIMEOUT_MS),
    });
    let json: Record<string, unknown> | null = null;
    try {
      const { text } = await readBoundedResponseText(resp, OAUTH_MAX_RESPONSE_BYTES, {
        throwOnExceed: true,
        label: 'OAuth metadata response',
      });
      if (text.trim()) {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          json = parsed as Record<string, unknown>;
        }
      }
    } catch {
      json = null;
    }
    return { ok: resp.ok, status: resp.status, headers: resp.headers, json };
  }

  async discoverAndRegisterMcpOAuth(params: {
    connectorId: string;
    endpointUrl: string;
    redirectUri: string;
    clientName?: string;
  }): Promise<McpOAuthDiscoveryResult> {
    validateOAuthRedirectUri(params.redirectUri);
    let parsedEndpoint: URL;
    let probeFetchFn: FetchLike;
    try {
      ({ url: parsedEndpoint, fetchFn: probeFetchFn } = await this.resolveSafeFetch(params.endpointUrl));
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : 'Unsafe MCP endpoint URL' };
    }

    const origin = parsedEndpoint.origin;
    const pathPart = parsedEndpoint.pathname === '/' ? '' : parsedEndpoint.pathname.replace(/\/+$/, '');
    const candidateResourceMetaUrls: string[] = [];

    // 1. Probe MCP endpoint for WWW-Authenticate resource_metadata hint
    try {
      const probeResp = await probeFetchFn(parsedEndpoint.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'probe',
          method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'rokbot-host', version: '0.1.0' } },
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(OAUTH_DEFAULT_TIMEOUT_MS),
      });
      const hinted = parseResourceMetadataHeader(probeResp.headers.get('www-authenticate'));
      void probeResp.body?.cancel().catch(() => {});
      if (hinted) candidateResourceMetaUrls.push(hinted);
    } catch {
      // continue to well-known probes
    }

    if (pathPart) {
      candidateResourceMetaUrls.push(`${origin}/.well-known/oauth-protected-resource${pathPart}`);
    }
    candidateResourceMetaUrls.push(`${origin}/.well-known/oauth-protected-resource`);

    let resourceMeta: Record<string, unknown> | null = null;
    for (const metaUrl of candidateResourceMetaUrls) {
      try {
        const res = await this.safeFetchJson(metaUrl);
        if (res.ok && res.json) {
          resourceMeta = res.json;
          break;
        }
      } catch {
        // try next candidate
      }
    }

    const authServers = Array.isArray(resourceMeta?.authorization_servers)
      ? resourceMeta!.authorization_servers.map(String).filter(Boolean)
      : [];
    const resource =
      typeof resourceMeta?.resource === 'string' && resourceMeta.resource.trim()
        ? resourceMeta.resource.trim()
        : parsedEndpoint.toString();
    const resourceScopes = Array.isArray(resourceMeta?.scopes_supported)
      ? resourceMeta!.scopes_supported.map(String).filter(Boolean)
      : undefined;

    const asBase = (authServers[0] ?? origin).replace(/\/+$/, '');
    let asMeta: Record<string, unknown> | null = null;
    let asOrigin = asBase;
    try {
      const asUrl = new URL(asBase);
      asOrigin = asUrl.origin;
      const asPath = asUrl.pathname === '/' ? '' : asUrl.pathname.replace(/\/+$/, '');
      const candidates = [
        ...(asPath ? [`${asOrigin}/.well-known/oauth-authorization-server${asPath}`] : []),
        `${asOrigin}/.well-known/oauth-authorization-server`,
        ...(asPath ? [`${asOrigin}/.well-known/openid-configuration${asPath}`] : []),
        `${asOrigin}/.well-known/openid-configuration`,
      ];
      for (const cand of candidates) {
        try {
          const res = await this.safeFetchJson(cand);
          if (res.ok && res.json && typeof res.json.authorization_endpoint === 'string') {
            asMeta = res.json;
            break;
          }
        } catch {
          // try next
        }
      }
    } catch {
      return { ok: false, reason: `Invalid authorization server URL: ${asBase}` };
    }

    if (!asMeta) {
      return { ok: false, resource, scopes: resourceScopes, reason: 'Remote MCP server did not expose OAuth authorization server metadata' };
    }

    const authorizeUrl = String(asMeta.authorization_endpoint ?? '').trim();
    const tokenUrl = String(asMeta.token_endpoint ?? '').trim();
    const registrationUrl = typeof asMeta.registration_endpoint === 'string' ? asMeta.registration_endpoint.trim() : '';
    const scopes =
      resourceScopes ??
      (Array.isArray(asMeta.scopes_supported) ? asMeta.scopes_supported.map(String).filter(Boolean) : undefined);

    if (!authorizeUrl || !tokenUrl) {
      return { ok: false, authorizeUrl: authorizeUrl || undefined, tokenUrl: tokenUrl || undefined, resource, scopes, reason: 'Missing authorization_endpoint or token_endpoint in metadata' };
    }

    try {
      validateOAuthEndpointUrl(authorizeUrl, 'authorizeUrl');
      validateOAuthEndpointUrl(tokenUrl, 'tokenUrl');
      if (registrationUrl) {
        validateOAuthEndpointUrl(registrationUrl, 'registrationUrl');
      }
    } catch (err) {
      return { ok: false, resource, scopes, reason: err instanceof Error ? err.message : 'Unsafe discovered OAuth endpoint' };
    }

    const authMethods = Array.isArray(asMeta.token_endpoint_auth_methods_supported)
      ? asMeta.token_endpoint_auth_methods_supported.map((s) => String(s).toLowerCase())
      : [];
    const preferredMethod: TokenEndpointAuthMethod = authMethods.includes('none')
      ? 'none'
      : authMethods.includes('client_secret_basic')
        ? 'client_secret_basic'
        : 'client_secret_post';

    // Check cached DCR client registration
    const cacheKey = `${params.connectorId}::${params.redirectUri}`;
    const dcrMap = this.db.getJsonScope<Record<string, StoredDcrClientRecord>>(DCR_CLIENTS_SCOPE, {});
    const cachedDcr = dcrMap[cacheKey];
    if (cachedDcr && cachedDcr.clientId && cachedDcr.registrationUrl === registrationUrl) {
      this.touchDcrLru(dcrMap, cacheKey);
      let cachedSecret: string | undefined;
      if (cachedDcr.sealedClientSecret) {
        try {
          cachedSecret = decryptVaultSecret(this.db.dataDir, cachedDcr.sealedClientSecret);
        } catch {
          cachedSecret = undefined;
        }
      }
      return {
        ok: true,
        authorizeUrl,
        tokenUrl,
        registrationUrl,
        resource,
        scopes,
        clientId: cachedDcr.clientId,
        ...(cachedSecret ? { clientSecret: cachedSecret } : {}),
        tokenEndpointAuthMethod: cachedDcr.tokenEndpointAuthMethod,
      };
    }

    if (!registrationUrl) {
      return {
        ok: false,
        authorizeUrl,
        tokenUrl,
        resource,
        scopes,
        tokenEndpointAuthMethod: preferredMethod,
        reason: 'Server does not advertise Dynamic Client Registration (registration_endpoint). Please configure Client ID manually.',
      };
    }

    try {
      const { url: safeRegUrl, fetchFn: regFetchFn } = await this.resolveSafeFetch(registrationUrl);
      const regResp = await regFetchFn(safeRegUrl.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          client_name: params.clientName || 'RokBot',
          redirect_uris: [params.redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: preferredMethod,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(OAUTH_DEFAULT_TIMEOUT_MS),
      });
      const { text: regText } = await readBoundedResponseText(regResp, OAUTH_MAX_RESPONSE_BYTES, {
        throwOnExceed: true,
        label: 'OAuth DCR response',
      });
      if (!regResp.ok) {
        return {
          ok: false,
          authorizeUrl,
          tokenUrl,
          registrationUrl,
          resource,
          scopes,
          reason: `Dynamic Client Registration failed (${regResp.status}): ${regText.slice(0, 160)}`,
        };
      }
      const regJson = JSON.parse(regText) as Record<string, unknown>;
      const clientId = String(regJson.client_id ?? '').trim();
      const clientSecret = typeof regJson.client_secret === 'string' && regJson.client_secret.trim()
        ? regJson.client_secret.trim()
        : undefined;
      const actualMethodRaw = String(regJson.token_endpoint_auth_method ?? preferredMethod).toLowerCase();
      const tokenEndpointAuthMethod: TokenEndpointAuthMethod =
        actualMethodRaw === 'none'
          ? 'none'
          : actualMethodRaw === 'client_secret_basic'
            ? 'client_secret_basic'
            : clientSecret
              ? 'client_secret_post'
              : 'none';
      if (!clientId) {
        return {
          ok: false,
          authorizeUrl,
          tokenUrl,
          registrationUrl,
          resource,
          scopes,
          reason: 'DCR response did not include client_id',
        };
      }
      this.syncDcrLru(dcrMap);
      const orderedKeys: string[] = [];
      for (const k of this.dcrLru) {
        if (k !== cacheKey && Object.prototype.hasOwnProperty.call(dcrMap, k)) {
          orderedKeys.push(k);
        }
      }
      const excess = orderedKeys.length >= MAX_DCR_CLIENT_ENTRIES
        ? orderedKeys.length - MAX_DCR_CLIENT_ENTRIES + 1
        : 0;
      const keptKeys = excess > 0 ? orderedKeys.slice(excess) : orderedKeys;
      const nextDcrMap: Record<string, StoredDcrClientRecord> = {};
      for (const k of keptKeys) {
        nextDcrMap[k] = dcrMap[k]!;
      }
      nextDcrMap[cacheKey] = {
        clientId,
        ...(clientSecret ? { sealedClientSecret: encryptVaultSecret(this.db.dataDir, clientSecret) } : {}),
        tokenEndpointAuthMethod,
        registrationUrl,
        createdAtMs: Date.now(),
      };
      this.dcrLru.clear();
      for (const k of Object.keys(nextDcrMap)) {
        this.dcrLru.add(k);
      }
      this.db.setJsonScope(DCR_CLIENTS_SCOPE, nextDcrMap);
      return {
        ok: true,
        authorizeUrl,
        tokenUrl,
        registrationUrl,
        resource,
        scopes,
        clientId,
        ...(clientSecret ? { clientSecret } : {}),
        tokenEndpointAuthMethod,
      };
    } catch (err) {
      return {
        ok: false,
        authorizeUrl,
        tokenUrl,
        registrationUrl,
        resource,
        scopes,
        reason: err instanceof Error ? err.message : 'DCR registration error',
      };
    }
  }

  /* ---------------------- PKCE & Composio State Flows ---------------------- */

  startAuthorization(params: {
    userId: string;
    connectorId: string;
    authorizeUrl: string;
    tokenUrl?: string;
    clientId: string;
    clientSecret?: string;
    tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
    resource?: string;
    extraAuthParams?: Record<string, string>;
    authProvider?: 'oauth' | 'mcp-oauth';
    mcpEndpointUrl?: string;
    label?: string;
    returnTo?: string;
    redirectUri: string;
    scopes?: string[];
  }): { state: string; codeChallenge: string; codeChallengeMethod: 'S256'; authorizeUrl: string } {
    validateOAuthRedirectUri(params.redirectUri);
    const authUrl = validateOAuthEndpointUrl(params.authorizeUrl, 'authorizeUrl');
    if (params.tokenUrl) {
      validateOAuthEndpointUrl(params.tokenUrl, 'tokenUrl');
    }
    const { codeVerifier, codeChallenge } = generatePkcePair();
    const state = newToken();
    const now = Date.now();
    this.setPendingState({
      state,
      userId: params.userId,
      connectorId: params.connectorId,
      codeVerifier,
      codeChallenge,
      redirectUri: params.redirectUri,
      tokenUrl: params.tokenUrl,
      clientId: params.clientId,
      clientSecret: params.clientSecret,
      tokenEndpointAuthMethod: params.tokenEndpointAuthMethod,
      resource: params.resource,
      authProvider: params.authProvider ?? 'oauth',
      mcpEndpointUrl: params.mcpEndpointUrl,
      label: params.label,
      returnTo: params.returnTo,
      scopes: params.scopes ?? [],
      createdAtMs: now,
      expiresAtMs: now + OAUTH_STATE_TTL_MS,
    });

    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', params.clientId);
    authUrl.searchParams.set('redirect_uri', params.redirectUri);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    if (params.scopes && params.scopes.length > 0) {
      authUrl.searchParams.set('scope', params.scopes.join(' '));
    }
    if (params.resource) {
      authUrl.searchParams.set('resource', params.resource);
    }
    if (params.extraAuthParams) {
      for (const [k, v] of Object.entries(params.extraAuthParams)) {
        if (k && typeof v === 'string' && !authUrl.searchParams.has(k)) {
          authUrl.searchParams.set(k, v);
        }
      }
    }

    return {
      state,
      codeChallenge,
      codeChallengeMethod: 'S256',
      authorizeUrl: authUrl.toString(),
    };
  }

  registerPendingComposioState(params: {
    state?: string;
    userId: string;
    connectorId: string;
    toolkitSlug: string;
    connectedAccountId?: string;
    redirectUri: string;
    label?: string;
    returnTo?: string;
  }): { state: string } {
    validateOAuthRedirectUri(params.redirectUri);
    const state = params.state || newToken();
    const now = Date.now();
    this.setPendingState({
      state,
      userId: params.userId,
      connectorId: params.connectorId,
      codeVerifier: '',
      codeChallenge: '',
      redirectUri: params.redirectUri,
      authProvider: 'composio',
      toolkitSlug: params.toolkitSlug,
      connectedAccountId: params.connectedAccountId,
      label: params.label,
      returnTo: params.returnTo,
      scopes: [],
      createdAtMs: now,
      expiresAtMs: now + OAUTH_STATE_TTL_MS,
    });
    return { state };
  }

  getPendingStateMeta(state: string): { returnTo?: string; connectorId: string; authProvider?: string } | null {
    this.pruneExpired();
    const entry = this.states.get(state);
    if (!entry) return null;
    return { returnTo: entry.returnTo, connectorId: entry.connectorId, authProvider: entry.authProvider };
  }

  getStateStatus(state: string, userId: string): CompletedOAuthState | { state: string; userId: string; connectorId: string; status: 'pending' } | null {
    this.pruneExpired();
    const done = this.completedStates.get(state);
    if (done) {
      if (done.userId !== userId) return null;
      return done;
    }
    const pending = this.states.get(state);
    if (pending) {
      if (pending.userId !== userId) return null;
      return {
        state: pending.state,
        userId: pending.userId,
        connectorId: pending.connectorId,
        status: 'pending',
      };
    }
    return null;
  }

  recordFailedCallback(state: string, error: string): void {
    if (!state) return;
    const pending = this.states.get(state);
    if (pending) {
      this.states.delete(state);
      this.setCompletedState({
        state,
        userId: pending.userId,
        connectorId: pending.connectorId,
        status: 'error',
        error,
        completedAtMs: Date.now(),
      });
    }
  }

  async completeCallback(params: {
    state: string;
    code: string;
    label?: string;
    connectedAccountId?: string;
    expectedUserId?: string;
  }): Promise<{ ok: true; connectorId: string; accountId: string; returnTo?: string }> {
    this.pruneExpired();
    const entry = this.states.get(params.state);
    if (!entry || entry.expiresAtMs <= Date.now()) {
      this.states.delete(params.state);
      throw notFound('invalid or expired OAuth state');
    }
    if (params.expectedUserId !== undefined && entry.userId !== params.expectedUserId) {
      throw forbidden('OAuth state does not belong to current user');
    }
    this.states.delete(params.state);

    // Composio Connect Link completion
    if (entry.authProvider === 'composio') {
      const expectedExtId = entry.connectedAccountId?.trim() || '';
      const queryExtId = params.connectedAccountId?.trim() || '';
      if (!expectedExtId) {
        this.setCompletedState({
          state: params.state,
          userId: entry.userId,
          connectorId: entry.connectorId,
          status: 'error',
          error: 'Missing bound Composio connectedAccountId in OAuth state',
          completedAtMs: Date.now(),
        });
        throw badRequest('Composio connectedAccountId is missing from OAuth state');
      }
      if (queryExtId && queryExtId !== expectedExtId) {
        this.setCompletedState({
          state: params.state,
          userId: entry.userId,
          connectorId: entry.connectorId,
          status: 'error',
          error: 'Composio connectedAccountId mismatch',
          completedAtMs: Date.now(),
        });
        throw badRequest('Composio connectedAccountId mismatch');
      }
      const extId = expectedExtId;
      let email: string | undefined;
      if (!this.composio || !this.composio.isEnabled()) {
        this.setCompletedState({
          state: params.state,
          userId: entry.userId,
          connectorId: entry.connectorId,
          status: 'error',
          error: 'Composio gateway is not enabled',
          completedAtMs: Date.now(),
        });
        throw badRequest('Composio gateway is not enabled');
      }
      try {
        const acctInfo = await this.composio.getConnectedAccount(extId);
        const status = typeof acctInfo.status === 'string' ? acctInfo.status.trim().toUpperCase() : '';
        if (status !== 'ACTIVE') {
          throw new Error(`Composio connection status is ${status || 'UNKNOWN'} (expected ACTIVE)`);
        }
        const returnedUserIdRaw =
          acctInfo.user_id ?? acctInfo.userId ?? acctInfo.entity_id ?? acctInfo.entityId;
        const returnedUserId = typeof returnedUserIdRaw === 'string' ? returnedUserIdRaw.trim() : '';
        if (returnedUserId && returnedUserId !== entry.userId) {
          throw new Error('Composio connected account user mismatch');
        }
        const stateObj =
          acctInfo.state && typeof acctInfo.state === 'object' ? (acctInfo.state as Record<string, unknown>) : null;
        if (typeof stateObj?.email === 'string') email = stateObj.email;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.setCompletedState({
          state: params.state,
          userId: entry.userId,
          connectorId: entry.connectorId,
          status: 'error',
          error: msg,
          completedAtMs: Date.now(),
        });
        throw badRequest(msg);
      }

      const entryUser = this.db.getUserById(entry.userId);
      const account = this.connectors.addAccount(entry.connectorId, {
        label: params.label?.trim() || entry.label || `${entry.connectorId} (Composio)`,
        ...(email ? { email } : {}),
        authProvider: 'composio',
        externalAccountId: extId,
        setDefault: true,
        ownerUserId: entryUser?.role === 'admin' ? null : entry.userId,
        extraCredentials: {
          authProvider: 'composio',
          externalAccountId: extId,
          toolkitSlug: entry.toolkitSlug,
        },
      });

      if (this.composio && entry.toolkitSlug) {
        try {
          const tools = await this.composio.listToolkitTools(entry.toolkitSlug, 30);
          if (tools.length > 0) {
            this.connectors.updateConnector(entry.connectorId, { tools });
          }
        } catch {
          // Keep default catalog tools if live sync fails
        }
      }

      this.setCompletedState({
        state: params.state,
        userId: entry.userId,
        connectorId: entry.connectorId,
        status: 'completed',
        accountId: account.id,
        completedAtMs: Date.now(),
      });
      this.db.recordSecurityAudit({
        eventType: 'oauth_composio_completed',
        actorUserId: entry.userId,
        targetId: entry.connectorId,
        outcome: 'allowed',
        detail: { accountId: account.id, externalAccountId: extId },
      });
      return { ok: true, connectorId: entry.connectorId, accountId: account.id, returnTo: entry.returnTo };
    }

    if (!params.code.trim()) {
      this.setCompletedState({
        state: params.state,
        userId: entry.userId,
        connectorId: entry.connectorId,
        status: 'error',
        error: 'authorization code is required',
        completedAtMs: Date.now(),
      });
      throw badRequest('authorization code is required');
    }

    if (!entry.tokenUrl || !entry.clientId) {
      const msg = 'OAuth tokenUrl and clientId are required to complete authorization code exchange';
      this.setCompletedState({
        state: params.state,
        userId: entry.userId,
        connectorId: entry.connectorId,
        status: 'error',
        error: msg,
        completedAtMs: Date.now(),
      });
      throw badRequest(msg);
    }

    let safeTokenUrl: URL;
    let tokenFetchFn: FetchLike;
    try {
      ({ url: safeTokenUrl, fetchFn: tokenFetchFn } = await this.resolveSafeFetch(entry.tokenUrl));
    } catch (err) {
      const msg = `tokenUrl blocked: ${err instanceof Error ? err.message : 'unsafe URL'}`;
      this.setCompletedState({
        state: params.state,
        userId: entry.userId,
        connectorId: entry.connectorId,
        status: 'error',
        error: msg,
        completedAtMs: Date.now(),
      });
      throw badRequest(msg);
    }
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: entry.redirectUri,
      client_id: entry.clientId,
      code_verifier: entry.codeVerifier,
    });
    if (entry.resource) {
      form.set('resource', entry.resource);
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    };
    const authMethod: TokenEndpointAuthMethod =
      entry.tokenEndpointAuthMethod ?? (entry.clientSecret ? 'client_secret_post' : 'none');
    if (entry.clientSecret && authMethod === 'client_secret_basic') {
      const basic = Buffer.from(`${entry.clientId}:${entry.clientSecret}`, 'utf8').toString('base64');
      headers.Authorization = `Basic ${basic}`;
    } else if (entry.clientSecret && authMethod === 'client_secret_post') {
      form.set('client_secret', entry.clientSecret);
    }

    let resp: Response;
    let rawText: string;
    try {
      resp = await tokenFetchFn(safeTokenUrl.toString(), {
        method: 'POST',
        headers,
        body: form.toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(OAUTH_DEFAULT_TIMEOUT_MS),
      });
      ({ text: rawText } = await readBoundedResponseText(resp, OAUTH_MAX_RESPONSE_BYTES, {
        throwOnExceed: true,
        label: 'OAuth token response',
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setCompletedState({
        state: params.state,
        userId: entry.userId,
        connectorId: entry.connectorId,
        status: 'error',
        error: msg,
        completedAtMs: Date.now(),
      });
      throw err;
    }
    if (!resp.ok) {
      const msg = `OAuth token exchange failed (${resp.status}): ${rawText.slice(0, 200)}`;
      this.setCompletedState({
        state: params.state,
        userId: entry.userId,
        connectorId: entry.connectorId,
        status: 'error',
        error: msg,
        completedAtMs: Date.now(),
      });
      throw badRequest(msg);
    }
    let tokJson: Record<string, unknown>;
    try {
      tokJson = parseTokenResponseText(rawText, resp.headers.get('content-type') ?? '');
    } catch {
      const msg = 'OAuth token exchange returned invalid response';
      this.setCompletedState({
        state: params.state,
        userId: entry.userId,
        connectorId: entry.connectorId,
        status: 'error',
        error: msg,
        completedAtMs: Date.now(),
      });
      throw badRequest(msg);
    }
    if (!tokJson || typeof tokJson !== 'object' || Array.isArray(tokJson)) {
      const msg = 'OAuth token exchange returned invalid response';
      this.setCompletedState({
        state: params.state,
        userId: entry.userId,
        connectorId: entry.connectorId,
        status: 'error',
        error: msg,
        completedAtMs: Date.now(),
      });
      throw badRequest(msg);
    }
    if (tokJson.ok === false || (typeof tokJson.error === 'string' && tokJson.error.trim())) {
      const errCode = typeof tokJson.error === 'string' && tokJson.error.trim() ? tokJson.error.trim() : 'provider_error';
      const msg = `OAuth token exchange failed: ${errCode}`;
      this.setCompletedState({
        state: params.state,
        userId: entry.userId,
        connectorId: entry.connectorId,
        status: 'error',
        error: msg,
        completedAtMs: Date.now(),
      });
      throw badRequest(msg);
    }
    const accessTok = typeof tokJson.access_token === 'string' ? tokJson.access_token.trim() : '';
    if (!accessTok) {
      const msg = `OAuth token response missing access_token`;
      this.setCompletedState({
        state: params.state,
        userId: entry.userId,
        connectorId: entry.connectorId,
        status: 'error',
        error: msg,
        completedAtMs: Date.now(),
      });
      throw badRequest(msg);
    }
    const tokenPayload: Record<string, unknown> = {
      accessToken: accessTok,
      ...(typeof tokJson.refresh_token === 'string' ? { refreshToken: tokJson.refresh_token } : {}),
      tokenType: String(tokJson.token_type ?? 'Bearer'),
      expiresAtMs:
        typeof tokJson.expires_in === 'number' && Number.isFinite(tokJson.expires_in) && tokJson.expires_in > 0
          ? Date.now() + tokJson.expires_in * 1000
          : Date.now() + 3600_000,
      tokenUrl: entry.tokenUrl,
      clientId: entry.clientId,
      ...(entry.clientSecret ? { clientSecret: entry.clientSecret } : {}),
      tokenEndpointAuthMethod: authMethod,
      ...(entry.resource ? { resource: entry.resource } : {}),
      ...(entry.mcpEndpointUrl ? { mcpEndpointUrl: entry.mcpEndpointUrl } : {}),
    };

    const entryUser = this.db.getUserById(entry.userId);
    const account = this.connectors.addAccount(entry.connectorId, {
      label: params.label?.trim() || entry.label || 'OAuth 2.1 Account',
      accessToken: String(tokenPayload.accessToken ?? ''),
      refreshToken: typeof tokenPayload.refreshToken === 'string' ? tokenPayload.refreshToken : undefined,
      expiresAtMs: typeof tokenPayload.expiresAtMs === 'number' ? tokenPayload.expiresAtMs : Date.now() + 3600_000,
      scopes: entry.scopes,
      authProvider: entry.authProvider ?? 'oauth',
      setDefault: true,
      ownerUserId: entryUser?.role === 'admin' ? null : entry.userId,
      extraCredentials: {
        authProvider: entry.authProvider ?? 'oauth',
        tokenType: tokenPayload.tokenType ?? 'Bearer',
        ...(typeof tokenPayload.tokenUrl === 'string' ? { tokenUrl: tokenPayload.tokenUrl } : {}),
        ...(typeof tokenPayload.clientId === 'string' ? { clientId: tokenPayload.clientId } : {}),
        ...(typeof tokenPayload.clientSecret === 'string' ? { clientSecret: tokenPayload.clientSecret } : {}),
        ...(typeof tokenPayload.tokenEndpointAuthMethod === 'string'
          ? { tokenEndpointAuthMethod: tokenPayload.tokenEndpointAuthMethod }
          : {}),
        ...(typeof tokenPayload.resource === 'string' ? { resource: tokenPayload.resource } : {}),
        ...(typeof tokenPayload.mcpEndpointUrl === 'string' ? { mcpEndpointUrl: tokenPayload.mcpEndpointUrl } : {}),
      },
    });

    if (entry.authProvider === 'mcp-oauth') {
      await this.connectors
        .testConnector(entry.connectorId, {
          accountId: account.id,
          userId: entry.userId,
          role: entryUser?.role === 'admin' ? 'admin' : 'member',
        })
        .catch(() => {});
    }

    this.setCompletedState({
      state: params.state,
      userId: entry.userId,
      connectorId: entry.connectorId,
      status: 'completed',
      accountId: account.id,
      completedAtMs: Date.now(),
    });

    this.db.recordSecurityAudit({
      eventType: 'oauth_pkce_completed',
      actorUserId: entry.userId,
      targetId: entry.connectorId,
      outcome: 'allowed',
      detail: { accountId: account.id, authProvider: entry.authProvider ?? 'oauth' },
    });

    return { ok: true, connectorId: entry.connectorId, accountId: account.id, returnTo: entry.returnTo };
  }

  async ensureFreshAccountToken(params: AccountTokenRequest): Promise<void> {
    const row = this.db.db
      .prepare('SELECT expires_at_ms FROM connector_accounts WHERE id = ? AND connector_id = ?')
      .get(params.accountId, params.connectorId) as { expires_at_ms: number | null } | undefined;
    if (!row || row.expires_at_ms === null || row.expires_at_ms === undefined) return;
    const expiresAtMs = Number(row.expires_at_ms);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs - Date.now() > 60_000) return;
    const creds = this.connectors.getAccountCredentials(params.accountId);
    if (typeof creds.refreshToken !== 'string' || !creds.refreshToken) return;
    await this.refreshAccountToken(params);
  }

  async refreshAccountToken(params: AccountTokenRequest): Promise<{ ok: true; expiresAtMs: number }> {
    const connectorId = params.connectorId.trim();
    const accountId = params.accountId.trim();
    if (!connectorId || !accountId) {
      throw badRequest('connectorId and accountId are required');
    }

    const connMeta = this.connectors.getConnectorOwnershipMeta(connectorId);
    if (!connMeta.exists) {
      throw notFound(`connector not found: ${connectorId}`);
    }
    const acctOwner = this.connectors.getAccountOwnerUserId(connectorId, accountId);
    if (acctOwner === undefined) {
      throw notFound(`account not found: ${accountId}`);
    }

    const caller = params.userId ? this.db.getUserById(params.userId) : null;
    if (!caller) {
      throw forbidden('access denied to account');
    }
    const callerRole: 'admin' | 'member' = caller.role === 'admin' ? 'admin' : 'member';
    if (callerRole !== 'admin') {
      if (isHostOnlyConnectorMeta({ id: connectorId, catalogId: connMeta.catalogId, kind: connMeta.kind })) {
        throw forbidden('admin permission required for host-local connector');
      }
      if (connMeta.ownerUserId !== caller.id && !(connMeta.ownerUserId === null && connMeta.sharedWithMembers)) {
        throw forbidden('access denied to connector');
      }
      if (!acctOwner || acctOwner !== caller.id) {
        throw forbidden('access denied to account');
      }
    } else {
      if (connMeta.ownerUserId && connMeta.ownerUserId !== caller.id) {
        throw forbidden('access denied to connector');
      }
      if (acctOwner && acctOwner !== caller.id) {
        throw forbidden('cannot manage another user account');
      }
    }

    const existing = this.inflightRefreshes.get(accountId);
    if (existing) return existing;

    const promise = (async () => {
      const creds = this.connectors.getAccountCredentials(accountId);
      const refreshToken = typeof creds.refreshToken === 'string' ? creds.refreshToken : '';
      const tokenUrl = typeof creds.tokenUrl === 'string' ? creds.tokenUrl : '';
      const clientId = typeof creds.clientId === 'string' ? creds.clientId : '';
      const clientSecret = typeof creds.clientSecret === 'string' ? creds.clientSecret : '';
      const resource = typeof creds.resource === 'string' ? creds.resource : '';
      const authMethod = (
        typeof creds.tokenEndpointAuthMethod === 'string'
          ? creds.tokenEndpointAuthMethod
          : clientSecret
            ? 'client_secret_post'
            : 'none'
      ) as TokenEndpointAuthMethod;
      if (!refreshToken) {
        throw badRequest('account has no refreshToken');
      }
      const isDemoAccount =
        Boolean(creds.demo) ||
        creds.authProvider === 'demo' ||
        (typeof creds.accessToken === 'string' && creds.accessToken.startsWith('demo-oauth-'));
      if ((!tokenUrl || !clientId) && !isDemoAccount) {
        throw badRequest('OAuth tokenUrl and clientId are required to refresh account token');
      }

      let nextAccess = `oauth2-refreshed-${newToken().slice(0, 16)}`;
      let nextRefresh = refreshToken;
      let nextExp = Date.now() + 3600_000;

      if (tokenUrl && clientId) {
        let safeTokenUrl: URL;
        let tokenFetchFn: FetchLike;
        try {
          ({ url: safeTokenUrl, fetchFn: tokenFetchFn } = await this.resolveSafeFetch(tokenUrl));
        } catch (err) {
          throw badRequest(`tokenUrl blocked: ${err instanceof Error ? err.message : 'unsafe URL'}`);
        }
        const form = new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: clientId,
        });
        if (resource) form.set('resource', resource);
        const headers: Record<string, string> = {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        };
        if (clientSecret && authMethod === 'client_secret_basic') {
          headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64')}`;
        } else if (clientSecret && authMethod === 'client_secret_post') {
          form.set('client_secret', clientSecret);
        }
        const resp = await tokenFetchFn(safeTokenUrl.toString(), {
          method: 'POST',
          headers,
          body: form.toString(),
          redirect: 'error',
          signal: AbortSignal.timeout(OAUTH_DEFAULT_TIMEOUT_MS),
        });
        const { text: rawText } = await readBoundedResponseText(resp, OAUTH_MAX_RESPONSE_BYTES, {
          throwOnExceed: true,
          label: 'OAuth refresh response',
        });
        if (!resp.ok) {
          throw badRequest(`OAuth token refresh failed (${resp.status})`);
        }
        let json: Record<string, unknown>;
        try {
          json = parseTokenResponseText(rawText, resp.headers.get('content-type') ?? '');
        } catch {
          throw badRequest('OAuth token refresh returned invalid response');
        }
        if (json.ok === false || (typeof json.error === 'string' && json.error.trim())) {
          const errCode = typeof json.error === 'string' && json.error.trim() ? json.error.trim() : 'provider_error';
          throw badRequest(`OAuth token refresh failed: ${errCode}`);
        }
        const refreshedAccess = typeof json.access_token === 'string' ? json.access_token.trim() : '';
        if (!refreshedAccess) {
          throw badRequest('OAuth token refresh response missing access_token');
        }
        nextAccess = refreshedAccess;
        if (typeof json.refresh_token === 'string' && json.refresh_token.trim()) {
          nextRefresh = json.refresh_token.trim();
        }
        if (typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) && json.expires_in > 0) {
          nextExp = Date.now() + json.expires_in * 1000;
        }
      }

      this.connectors.updateAccountCredentials(connectorId, accountId, {
        accessToken: nextAccess,
        refreshToken: nextRefresh,
        expiresAtMs: nextExp,
        status: 'active',
        extraCredentials: { ...creds },
      });
      return { ok: true as const, expiresAtMs: nextExp };
    })();

    this.inflightRefreshes.set(accountId, promise);
    try {
      return await promise;
    } finally {
      this.inflightRefreshes.delete(accountId);
    }
  }

  private setPendingState(entry: PendingOAuthState): void {
    this.pruneExpired();
    if (this.states.has(entry.state)) {
      this.states.delete(entry.state);
    }
    while (this.states.size >= MAX_PENDING_OAUTH_STATES) {
      const oldestKey = this.states.keys().next().value;
      if (oldestKey === undefined) break;
      this.states.delete(oldestKey);
    }
    this.states.set(entry.state, entry);
  }

  private setCompletedState(entry: CompletedOAuthState): void {
    this.pruneExpired();
    if (this.completedStates.has(entry.state)) {
      this.completedStates.delete(entry.state);
    }
    while (this.completedStates.size >= MAX_COMPLETED_OAUTH_STATES) {
      const oldestKey = this.completedStates.keys().next().value;
      if (oldestKey === undefined) break;
      this.completedStates.delete(oldestKey);
    }
    this.completedStates.set(entry.state, entry);
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [k, v] of this.states) {
      if (v.expiresAtMs <= now) this.states.delete(k);
    }
    for (const [k, v] of this.completedStates) {
      if (v.completedAtMs + COMPLETED_STATE_TTL_MS <= now) this.completedStates.delete(k);
    }
  }
}
