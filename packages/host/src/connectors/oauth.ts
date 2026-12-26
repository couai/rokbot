import { createHash, randomBytes } from 'node:crypto';
import type { FetchLike } from '../kernel/providers/types.js';
import type { HostDatabase } from '../storage/db.js';
import { badRequest, notFound } from '../util/http.js';
import { newToken } from '../util/ids.js';
import { assertSafeEndpointUrlSync, assertSafeFetchUrl, type DnsLookupFn } from '../util/ssrf.js';
import type { ConnectorsManager } from './manager.js';

/**
 * Cleanroom OAuth 2.1 PKCE (`S256`) Flow Manager for Connectors & MCP Apps.
 */

export interface PendingOAuthState {
  state: string;
  userId: string;
  connectorId: string;
  codeVerifier: string;
  codeChallenge: string;
  redirectUri: string;
  tokenUrl?: string;
  clientId?: string;
  scopes: string[];
  createdAtMs: number;
  expiresAtMs: number;
}

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

function validateOAuthEndpointUrl(raw: string, label: string): URL {
  try {
    return assertSafeEndpointUrlSync(raw, false);
  } catch (err) {
    throw badRequest(`${label}: ${err instanceof Error ? err.message : 'invalid URL'}`);
  }
}

export class OAuthPkceManager {
  private readonly states = new Map<string, PendingOAuthState>();

  constructor(
    private readonly db: HostDatabase,
    private readonly connectors: ConnectorsManager,
    private readonly fetchImpl: FetchLike = globalThis.fetch as FetchLike,
    private readonly lookupFn?: DnsLookupFn,
  ) {}

  startAuthorization(params: {
    userId: string;
    connectorId: string;
    authorizeUrl: string;
    tokenUrl?: string;
    clientId: string;
    redirectUri: string;
    scopes?: string[];
  }): { state: string; codeChallenge: string; codeChallengeMethod: 'S256'; authorizeUrl: string } {
    this.pruneExpired();
    const authUrl = validateOAuthEndpointUrl(params.authorizeUrl, 'authorizeUrl');
    if (params.tokenUrl) {
      validateOAuthEndpointUrl(params.tokenUrl, 'tokenUrl');
    }
    const { codeVerifier, codeChallenge } = generatePkcePair();
    const state = newToken();
    const now = Date.now();
    this.states.set(state, {
      state,
      userId: params.userId,
      connectorId: params.connectorId,
      codeVerifier,
      codeChallenge,
      redirectUri: params.redirectUri,
      tokenUrl: params.tokenUrl,
      clientId: params.clientId,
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

    return {
      state,
      codeChallenge,
      codeChallengeMethod: 'S256',
      authorizeUrl: authUrl.toString(),
    };
  }

  async completeCallback(params: {
    state: string;
    code: string;
    label?: string;
  }): Promise<{ ok: true; connectorId: string; accountId: string }> {
    this.pruneExpired();
    const entry = this.states.get(params.state);
    if (!entry || entry.expiresAtMs <= Date.now()) {
      this.states.delete(params.state);
      throw notFound('invalid or expired OAuth state');
    }
    this.states.delete(params.state);
    if (!params.code.trim()) {
      throw badRequest('authorization code is required');
    }

    let tokenPayload: Record<string, unknown> = {
      accessToken: `oauth2-pkce-${newToken().slice(0, 16)}`,
      refreshToken: `refresh-${newToken().slice(0, 16)}`,
      tokenType: 'Bearer',
      codeVerifierUsed: entry.codeVerifier,
      expiresAtMs: Date.now() + 3600_000,
    };

    if (entry.tokenUrl && entry.clientId) {
      try {
        await assertSafeFetchUrl(entry.tokenUrl, false, this.lookupFn);
      } catch (err) {
        throw badRequest(`tokenUrl blocked: ${err instanceof Error ? err.message : 'unsafe URL'}`);
      }
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code: params.code,
        redirect_uri: entry.redirectUri,
        client_id: entry.clientId,
        code_verifier: entry.codeVerifier,
      });
      const resp = await this.fetchImpl(entry.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form.toString(),
      });
      if (!resp.ok) {
        const errText = await resp.text();
        throw badRequest(`OAuth token exchange failed (${resp.status}): ${errText.slice(0, 200)}`);
      }
      const tokJson = (await resp.json()) as Record<string, unknown>;
      tokenPayload = {
        accessToken: String(tokJson.access_token ?? ''),
        ...(typeof tokJson.refresh_token === 'string' ? { refreshToken: tokJson.refresh_token } : {}),
        tokenType: String(tokJson.token_type ?? 'Bearer'),
        expiresAtMs:
          typeof tokJson.expires_in === 'number' ? Date.now() + tokJson.expires_in * 1000 : Date.now() + 3600_000,
        tokenUrl: entry.tokenUrl,
        clientId: entry.clientId,
      };
    }

    const entryUser = this.db.getUserById(entry.userId);
    const account = this.connectors.addAccount(entry.connectorId, {
      label: params.label?.trim() || 'OAuth 2.1 Account',
      accessToken: String(tokenPayload.accessToken ?? ''),
      refreshToken: typeof tokenPayload.refreshToken === 'string' ? tokenPayload.refreshToken : undefined,
      expiresAtMs: typeof tokenPayload.expiresAtMs === 'number' ? tokenPayload.expiresAtMs : Date.now() + 3600_000,
      scopes: entry.scopes,
      setDefault: true,
      ownerUserId: entryUser?.role === 'admin' ? null : entry.userId,
      extraCredentials: {
        tokenType: tokenPayload.tokenType ?? 'Bearer',
        ...(typeof tokenPayload.tokenUrl === 'string' ? { tokenUrl: tokenPayload.tokenUrl } : {}),
        ...(typeof tokenPayload.clientId === 'string' ? { clientId: tokenPayload.clientId } : {}),
      },
    });

    this.db.recordSecurityAudit({
      eventType: 'oauth_pkce_completed',
      actorUserId: entry.userId,
      targetId: entry.connectorId,
      outcome: 'allowed',
      detail: { accountId: account.id },
    });

    return { ok: true, connectorId: entry.connectorId, accountId: account.id };
  }

  async refreshAccountToken(params: {
    userId: string;
    connectorId: string;
    accountId: string;
  }): Promise<{ ok: true; expiresAtMs: number }> {
    const creds = this.connectors.getAccountCredentials(params.accountId);
    const refreshToken = typeof creds.refreshToken === 'string' ? creds.refreshToken : '';
    const tokenUrl = typeof creds.tokenUrl === 'string' ? creds.tokenUrl : '';
    const clientId = typeof creds.clientId === 'string' ? creds.clientId : '';
    if (!refreshToken) {
      throw badRequest('account has no refreshToken');
    }

    let nextAccess = `oauth2-refreshed-${newToken().slice(0, 16)}`;
    let nextRefresh = refreshToken;
    let nextExp = Date.now() + 3600_000;

    if (tokenUrl && clientId) {
      try {
        await assertSafeFetchUrl(tokenUrl, false, this.lookupFn);
      } catch (err) {
        throw badRequest(`tokenUrl blocked: ${err instanceof Error ? err.message : 'unsafe URL'}`);
      }
      const form = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
      });
      const resp = await this.fetchImpl(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form.toString(),
      });
      if (!resp.ok) {
        throw badRequest(`OAuth token refresh failed (${resp.status})`);
      }
      const json = (await resp.json()) as Record<string, unknown>;
      nextAccess = String(json.access_token ?? nextAccess);
      if (typeof json.refresh_token === 'string') nextRefresh = json.refresh_token;
      if (typeof json.expires_in === 'number') nextExp = Date.now() + json.expires_in * 1000;
    }

    this.connectors.updateAccountCredentials(params.connectorId, params.accountId, {
      accessToken: nextAccess,
      refreshToken: nextRefresh,
      expiresAtMs: nextExp,
      status: 'active',
      extraCredentials: { ...creds },
    });
    void params.userId;
    return { ok: true, expiresAtMs: nextExp };
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [k, v] of this.states) {
      if (v.expiresAtMs <= now) this.states.delete(k);
    }
  }
}
