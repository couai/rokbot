import { randomUUID } from 'node:crypto';
import type { ModelProfile, OAuthAccountSummary } from '@rokbot/protocol';
import { generatePkcePair } from '../../connectors/oauth.js';
import { badRequest, conflict, notFound } from '../../util/http.js';
import { newToken, uuid } from '../../util/ids.js';
import { decodeJwtExpiryMs, exchangeCursorApiKey, fetchCursorAccountIdentity } from '../providers/cursor-adapter.js';
import { finalizeAccountFromTokenPayload } from './connect-account.js';
import type { OAuthLoopbackListeners } from './loopback.js';
import {
  SESSION_TTL_MS,
  type CompleteModelOAuthInput,
  type OAuthSessionContext,
  type StartModelOAuthInput,
} from './session-context.js';
import { decryptBlobJson, encryptBlobJson, parseTokenResponse } from './tokens.js';
import {
  isLoopbackHostname,
  isOAuthRedirectOrSsrfError,
  normalizeApiFormat,
  prepareOAuthOutboundFetch,
  validateOAuthRedirectUri,
  validateOAuthUrl,
} from './validation.js';

export class OAuthSessions {
  private readonly inflightDevicePolls = new Map<string, Promise<Record<string, unknown>>>();
  private readonly inflightCursorPolls = new Map<string, Promise<Record<string, unknown>>>();

  constructor(
    private readonly ctx: OAuthSessionContext,
    private readonly loopback: OAuthLoopbackListeners,
  ) {}

  isModelOAuthState(state: string): boolean {
    if (!state) return false;
    const { db } = this.ctx;
    const row = db.db
      .prepare('SELECT session_id FROM model_oauth_sessions WHERE state = ?')
      .get(state) as { session_id: string } | undefined;
    return Boolean(row);
  }

  async startSession(input: StartModelOAuthInput): Promise<Record<string, unknown>> {
    const { db } = this.ctx;
    this.pruneExpiredSessions();
    const tpl = this.ctx.getTemplate(input.oauthProviderId);

    const isCustom = tpl.oauthProviderId === 'custom-oauth';
    const flowType: 'pkce' | 'device' =
      isCustom
        ? input.flowType === 'device'
          ? 'device'
          : 'pkce'
        : tpl.flowType === 'device'
          ? 'device'
          : 'pkce';

    const apiFormat = input.apiFormat !== undefined ? normalizeApiFormat(input.apiFormat) : tpl.apiFormat;
    const rawBaseUrl = input.baseUrl?.trim() || tpl.defaultBaseUrl;
    if (!rawBaseUrl) {
      throw badRequest('baseUrl is required');
    }
    const baseUrl = validateOAuthUrl(rawBaseUrl, 'baseUrl');

    const rawAuthUrl = input.authUrl?.trim() || tpl.authUrl;
    const rawTokenUrl = input.tokenUrl?.trim() || tpl.tokenUrl;
    if (!rawAuthUrl) {
      throw badRequest('authUrl is required');
    }
    if (!rawTokenUrl) {
      throw badRequest('tokenUrl is required');
    }
    const authUrl = validateOAuthUrl(rawAuthUrl, 'authUrl');
    const tokenUrl = validateOAuthUrl(rawTokenUrl, 'tokenUrl');
    const exchangeUrl =
      input.exchangeUrl?.trim() || tpl.exchangeUrl
        ? validateOAuthUrl(input.exchangeUrl?.trim() || tpl.exchangeUrl!, 'exchangeUrl')
        : null;

    const envClientId =
      tpl.oauthProviderId === 'google-gemini'
        ? process.env.ROKBOT_GEMINI_OAUTH_CLIENT_ID?.trim() ||
          process.env.GEMINI_OAUTH_CLIENT_ID?.trim() ||
          process.env.GEMINI_CLI_OAUTH_CLIENT_ID?.trim() ||
          ''
        : '';
    const envClientSecret =
      tpl.oauthProviderId === 'google-gemini'
        ? process.env.ROKBOT_GEMINI_OAUTH_CLIENT_SECRET?.trim() ||
          process.env.GEMINI_OAUTH_CLIENT_SECRET?.trim() ||
          process.env.GEMINI_CLI_OAUTH_CLIENT_SECRET?.trim() ||
          ''
        : '';
    const clientId = input.clientId?.trim() || envClientId || tpl.defaultClientId || '';
    if (!clientId) {
      throw badRequest('clientId is required');
    }
    const clientSecret =
      input.clientSecret?.trim() ||
      (!input.clientId?.trim() ? envClientSecret || tpl.defaultClientSecret || '' : '');
    const clientSecretEnc = clientSecret ? encryptBlobJson(db.dataDir, clientSecret) : null;

    const scopes =
      Array.isArray(input.scopes) && input.scopes.length > 0
        ? input.scopes.map((s) => String(s).trim()).filter(Boolean)
        : [...tpl.defaultScopes];

    const providerId = input.providerId?.trim() || `prov-oauth-${tpl.oauthProviderId}`;
    const providerName = input.providerName?.trim() || tpl.displayName;
    const rawRedirectUri =
      input.redirectUri?.trim() ||
      tpl.defaultRedirectUri ||
      (input.origin ? `${input.origin.replace(/\/+$/, '')}/oauth/callback` : '');
    const redirectUri = flowType === 'device' ? rawRedirectUri : validateOAuthRedirectUri(rawRedirectUri);

    const sessionId = `moauth_sess_${uuid().slice(0, 16)}`;
    const state = newToken();
    const now = Date.now();
    const expiresAtMs = now + SESSION_TTL_MS;
    const autoCreateProfiles = input.autoCreateProfiles !== false ? 1 : 0;

    if (tpl.usesCursorPoll) {
      const { codeVerifier, codeChallenge } = generatePkcePair();
      const pollUuid = randomUUID();
      const auth = new URL(authUrl);
      auth.searchParams.set('challenge', codeChallenge);
      auth.searchParams.set('uuid', pollUuid);
      auth.searchParams.set('mode', 'login');
      auth.searchParams.set('redirectTarget', 'cli');

      db.db
        .prepare(
          `INSERT INTO model_oauth_sessions (
            session_id, state, admin_user_id, oauth_provider_id, flow_type, provider_id, provider_name,
            api_format, base_url, auth_url, token_url, exchange_url, client_id, client_secret_enc,
            scopes_json, redirect_uri, code_verifier, device_code, interval_sec, auto_create_profiles, status, created_at_ms, expires_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, 'pkce', ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, 2, ?, 'pending', ?, ?, ?)`,
        )
        .run(
          sessionId,
          state,
          input.adminUserId,
          tpl.oauthProviderId,
          providerId,
          providerName,
          apiFormat,
          baseUrl,
          authUrl,
          tokenUrl,
          clientId,
          JSON.stringify(scopes),
          'https://cursor.com/loginDeepControl',
          codeVerifier,
          pollUuid,
          autoCreateProfiles,
          now,
          expiresAtMs,
          now,
        );

      return {
        ok: true,
        sessionId,
        flow: 'cursor-poll',
        oauthProviderId: tpl.oauthProviderId,
        providerId,
        state,
        authorizeUrl: auth.toString(),
        supportsManualPaste: true,
        intervalSec: 2,
        expiresAtMs,
      };
    }

    if (flowType === 'pkce') {
      const { codeVerifier, codeChallenge } = generatePkcePair();
      const auth = new URL(authUrl);
      auth.searchParams.set('response_type', 'code');
      auth.searchParams.set('client_id', clientId);
      auth.searchParams.set('redirect_uri', redirectUri);
      auth.searchParams.set('state', state);
      auth.searchParams.set('code_challenge', codeChallenge);
      auth.searchParams.set('code_challenge_method', 'S256');
      if (scopes.length > 0) {
        auth.searchParams.set('scope', scopes.join(' '));
      }
      if (tpl.extraAuthParams) {
        for (const [k, v] of Object.entries(tpl.extraAuthParams)) {
          auth.searchParams.set(k, v);
        }
      }

      db.db
        .prepare(
          `INSERT INTO model_oauth_sessions (
            session_id, state, admin_user_id, oauth_provider_id, flow_type, provider_id, provider_name,
            api_format, base_url, auth_url, token_url, exchange_url, client_id, client_secret_enc,
            scopes_json, redirect_uri, code_verifier, auto_create_profiles, status, created_at_ms, expires_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, 'pkce', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .run(
          sessionId,
          state,
          input.adminUserId,
          tpl.oauthProviderId,
          providerId,
          providerName,
          apiFormat,
          baseUrl,
          authUrl,
          tokenUrl,
          exchangeUrl,
          clientId,
          clientSecretEnc,
          JSON.stringify(scopes),
          redirectUri,
          codeVerifier,
          autoCreateProfiles,
          now,
          expiresAtMs,
          now,
        );

      let loopbackListening = false;
      try {
        const parsedRedir = new URL(redirectUri);
        const port = parsedRedir.port ? Number(parsedRedir.port) : 0;
        if (
          parsedRedir.protocol === 'http:' &&
          isLoopbackHostname(parsedRedir.hostname) &&
          port > 0
        ) {
          loopbackListening = await this.loopback.ensure(port, parsedRedir.pathname || '/');
        }
      } catch {
        // ignore invalid loopback parse
      }

      return {
        ok: true,
        sessionId,
        flow: 'pkce',
        oauthProviderId: tpl.oauthProviderId,
        providerId,
        state,
        authorizeUrl: auth.toString(),
        redirectUri,
        loopbackListening,
        supportsManualPaste: true,
        expiresAtMs,
      };
    }

    // RFC 8628 Device Code Flow (with optional PKCE for Qwen Portal)
    const deviceParams = new URLSearchParams({ client_id: clientId });
    if (scopes.length > 0) {
      deviceParams.set('scope', scopes.join(' '));
    }
    let deviceCodeVerifier: string | null = null;
    if (tpl.usesPkceOnDeviceFlow) {
      const pkce = generatePkcePair();
      deviceCodeVerifier = pkce.codeVerifier;
      deviceParams.set('code_challenge', pkce.codeChallenge);
      deviceParams.set('code_challenge_method', 'S256');
    }
    const safeFetch = await prepareOAuthOutboundFetch(authUrl, this.ctx.fetchImpl);
    const resp = await safeFetch(authUrl, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: deviceParams.toString(),
    });
    if (!resp.ok) {
      const txt = await resp.text();
      throw badRequest(`OAuth device authorization start failed (${resp.status}): ${txt.slice(0, 200)}`);
    }
    const devJson = await parseTokenResponse(resp);
    const deviceCode = typeof devJson.device_code === 'string' ? devJson.device_code : '';
    const userCode = typeof devJson.user_code === 'string' ? devJson.user_code : '';
    const verificationUri =
      typeof devJson.verification_uri === 'string'
        ? devJson.verification_uri
        : typeof devJson.verification_url === 'string'
          ? devJson.verification_url
          : '';
    const verificationUriComplete =
      typeof devJson.verification_uri_complete === 'string' ? devJson.verification_uri_complete : undefined;
    const expiresInSec =
      typeof devJson.expires_in === 'number' && Number.isFinite(devJson.expires_in) ? devJson.expires_in : 900;
    const intervalSec =
      typeof devJson.interval === 'number' && Number.isFinite(devJson.interval) ? devJson.interval : 5;

    if (!deviceCode || !userCode || !verificationUri) {
      throw badRequest('OAuth device endpoint did not return device_code, user_code, and verification_uri');
    }

    const devExpiresAtMs = Math.min(expiresAtMs, now + expiresInSec * 1000);
    db.db
      .prepare(
        `INSERT INTO model_oauth_sessions (
          session_id, state, admin_user_id, oauth_provider_id, flow_type, provider_id, provider_name,
          api_format, base_url, auth_url, token_url, exchange_url, client_id, client_secret_enc,
          scopes_json, redirect_uri, code_verifier, device_code, user_code, verification_uri, verification_uri_complete,
          interval_sec, auto_create_profiles, status, created_at_ms, expires_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, 'device', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        sessionId,
        state,
        input.adminUserId,
        tpl.oauthProviderId,
        providerId,
        providerName,
        apiFormat,
        baseUrl,
        authUrl,
        tokenUrl,
        exchangeUrl,
        clientId,
        clientSecretEnc,
        JSON.stringify(scopes),
        redirectUri,
        deviceCodeVerifier,
        deviceCode,
        userCode,
        verificationUri,
        verificationUriComplete ?? null,
        intervalSec,
        autoCreateProfiles,
        now,
        devExpiresAtMs,
        now,
      );

    return {
      ok: true,
      sessionId,
      flow: 'device',
      oauthProviderId: tpl.oauthProviderId,
      providerId,
      userCode,
      verificationUri,
      ...(verificationUriComplete ? { verificationUriComplete } : {}),
      expiresInSec,
      intervalSec,
      expiresAtMs: devExpiresAtMs,
    };
  }

  async getSessionStatus(sessionId: string): Promise<Record<string, unknown>> {
    const { db } = this.ctx;
    const row = db.db
      .prepare('SELECT * FROM model_oauth_sessions WHERE session_id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) {
      throw notFound(`OAuth session not found: ${sessionId}`);
    }

    const status = String(row.status);
    const flow = String(row.flow_type);
    const now = Date.now();

    if (status === 'completed') {
      const account = row.account_id ? this.ctx.getAccountSummary(String(row.account_id)) : null;
      return {
        ok: true,
        sessionId,
        flow,
        status: 'completed',
        providerId: row.provider_id ? String(row.provider_id) : undefined,
        account,
      };
    }

    if (status === 'failed' || status === 'expired') {
      return {
        ok: true,
        sessionId,
        flow,
        status,
        error: row.error ? String(row.error) : undefined,
      };
    }

    if (status === 'exchanging') {
      return {
        ok: true,
        sessionId,
        flow,
        status: 'pending',
      };
    }

    if (Number(row.expires_at_ms) <= now) {
      db.db
        .prepare("UPDATE model_oauth_sessions SET status = 'expired', error = 'OAuth session expired', updated_at_ms = ? WHERE session_id = ?")
        .run(now, sessionId);
      return {
        ok: true,
        sessionId,
        flow,
        status: 'expired',
        error: 'OAuth session expired',
      };
    }

    if (String(row.oauth_provider_id) === 'cursor' && row.device_code) {
      return await this.pollCursorSessionOnce(row);
    }

    if (flow === 'device' && row.device_code) {
      const pollResult = await this.pollDeviceSessionOnce(row);
      return pollResult;
    }

    return {
      ok: true,
      sessionId,
      flow,
      status: 'pending',
      state: String(row.state),
      ...(row.user_code ? { userCode: String(row.user_code) } : {}),
      ...(row.verification_uri ? { verificationUri: String(row.verification_uri) } : {}),
      ...(row.verification_uri_complete ? { verificationUriComplete: String(row.verification_uri_complete) } : {}),
      ...(row.interval_sec ? { intervalSec: Number(row.interval_sec) } : {}),
    };
  }

  private async pollCursorSessionOnce(row: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = String(row.session_id);
    const existing = this.inflightCursorPolls.get(sessionId);
    if (existing) return existing;

    const p = this.runCursorPollOnce(sessionId).finally(() => {
      if (this.inflightCursorPolls.get(sessionId) === p) {
        this.inflightCursorPolls.delete(sessionId);
      }
    });
    this.inflightCursorPolls.set(sessionId, p);
    return p;
  }

  private async runCursorPollOnce(sessionId: string): Promise<Record<string, unknown>> {
    const { db } = this.ctx;
    const row = db.db
      .prepare('SELECT * FROM model_oauth_sessions WHERE session_id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) {
      throw notFound(`OAuth session not found: ${sessionId}`);
    }
    const curStatus = String(row.status);
    if (curStatus === 'completed') {
      return {
        ok: true,
        sessionId,
        flow: 'cursor-poll',
        status: 'completed',
        providerId: row.provider_id ? String(row.provider_id) : undefined,
        account: row.account_id ? this.ctx.getAccountSummary(String(row.account_id)) : null,
      };
    }
    if (curStatus === 'failed' || curStatus === 'expired') {
      return {
        ok: true,
        sessionId,
        flow: 'cursor-poll',
        status: curStatus,
        error: row.error ? String(row.error) : undefined,
      };
    }
    if (curStatus !== 'pending') {
      return { ok: true, sessionId, flow: 'cursor-poll', status: 'pending' };
    }

    const tokenUrl = String(row.token_url);
    const pollUuid = String(row.device_code ?? '');
    const codeVerifier = String(row.code_verifier ?? '');
    const pollUrl = `${tokenUrl}?uuid=${encodeURIComponent(pollUuid)}&verifier=${encodeURIComponent(codeVerifier)}`;
    const now = Date.now();

    const safeFetch = await prepareOAuthOutboundFetch(pollUrl, this.ctx.fetchImpl);
    let resp: Response;
    try {
      resp = await safeFetch(pollUrl, {
        method: 'GET',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (err) {
      if (isOAuthRedirectOrSsrfError(err)) throw err;
      return { ok: true, sessionId, flow: 'cursor-poll', status: 'pending', intervalSec: 2 };
    }

    if (resp.status === 404) {
      return { ok: true, sessionId, flow: 'cursor-poll', status: 'pending', intervalSec: 2 };
    }
    if (resp.status === 403) {
      const upd = db.db
        .prepare("UPDATE model_oauth_sessions SET status = 'failed', error = 'Cursor denied authorization (403)', updated_at_ms = ? WHERE session_id = ? AND status = 'pending'")
        .run(now, sessionId);
      if (upd.changes === 0) {
        return this.readNonPendingPollFallback(sessionId, 'cursor-poll', 'Cursor denied authorization (403)');
      }
      return { ok: true, sessionId, flow: 'cursor-poll', status: 'failed', error: 'Cursor denied authorization (403)' };
    }
    if (!resp.ok) {
      return { ok: true, sessionId, flow: 'cursor-poll', status: 'pending', intervalSec: 2 };
    }

    const tokJsonRaw = (await resp.json().catch(() => null)) as {
      accessToken?: unknown;
      refreshToken?: unknown;
    } | null;
    const accessToken = typeof tokJsonRaw?.accessToken === 'string' ? tokJsonRaw.accessToken.trim() : '';
    const refreshToken = typeof tokJsonRaw?.refreshToken === 'string' ? tokJsonRaw.refreshToken.trim() : '';
    if (!accessToken) {
      return { ok: true, sessionId, flow: 'cursor-poll', status: 'pending', intervalSec: 2 };
    }

    const claimed = this.claimPendingSession(sessionId, String(row.state));
    if (!claimed) {
      const latest = db.db
        .prepare('SELECT * FROM model_oauth_sessions WHERE session_id = ?')
        .get(sessionId) as Record<string, unknown> | undefined;
      if (latest && latest.status === 'completed') {
        return {
          ok: true,
          sessionId,
          flow: 'cursor-poll',
          status: 'completed',
          providerId: latest.provider_id ? String(latest.provider_id) : undefined,
          account: latest.account_id ? this.ctx.getAccountSummary(String(latest.account_id)) : null,
        };
      }
      throw conflict('OAuth session already consumed');
    }

    try {
      const identity = await fetchCursorAccountIdentity(accessToken, this.ctx.fetchImpl).catch(() => ({} as { email?: string; plan?: string }));
      const expiresAtMs = decodeJwtExpiryMs(accessToken);
      const completed = await finalizeAccountFromTokenPayload(
        this.ctx,
        row,
        {
          access_token: accessToken,
          ...(refreshToken ? { refresh_token: refreshToken } : {}),
          ...(expiresAtMs ? { expires_in: Math.max(60, Math.floor((expiresAtMs - Date.now()) / 1000)) } : {}),
          ...(identity.plan ? { plan_type: identity.plan } : {}),
        },
        { accountLabel: identity.email || undefined },
      );
      return {
        ok: true,
        sessionId,
        flow: 'cursor-poll',
        status: 'completed',
        newlyCompleted: true,
        ...completed,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      db.db
        .prepare(
          "UPDATE model_oauth_sessions SET status = 'failed', error = ?, code_verifier = NULL, client_secret_enc = NULL, device_code = NULL, updated_at_ms = ? WHERE session_id = ? AND status = 'exchanging'",
        )
        .run(msg.slice(0, 500), Date.now(), sessionId);
      return { ok: true, sessionId, flow: 'cursor-poll', status: 'failed', error: msg };
    }
  }

  private readNonPendingPollFallback(sessionId: string, flow: string, fallbackError: string): Record<string, unknown> {
    const latest = this.ctx.db.db
      .prepare('SELECT * FROM model_oauth_sessions WHERE session_id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
    if (latest && latest.status === 'completed') {
      return {
        ok: true,
        sessionId,
        flow,
        status: 'completed',
        providerId: latest.provider_id ? String(latest.provider_id) : undefined,
        account: latest.account_id ? this.ctx.getAccountSummary(String(latest.account_id)) : null,
      };
    }
    if (latest && latest.status === 'exchanging') {
      return { ok: true, sessionId, flow, status: 'pending' };
    }
    if (latest && (latest.status === 'failed' || latest.status === 'expired')) {
      return {
        ok: true,
        sessionId,
        flow,
        status: String(latest.status),
        error: latest.error ? String(latest.error) : fallbackError,
      };
    }
    return { ok: true, sessionId, flow, status: 'failed', error: fallbackError };
  }

  private async pollDeviceSessionOnce(row: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = String(row.session_id);
    const existing = this.inflightDevicePolls.get(sessionId);
    if (existing) return existing;

    const p = this.runDevicePollOnce(sessionId).finally(() => {
      if (this.inflightDevicePolls.get(sessionId) === p) {
        this.inflightDevicePolls.delete(sessionId);
      }
    });
    this.inflightDevicePolls.set(sessionId, p);
    return p;
  }

  private async runDevicePollOnce(sessionId: string): Promise<Record<string, unknown>> {
    const { db } = this.ctx;
    const row = db.db
      .prepare('SELECT * FROM model_oauth_sessions WHERE session_id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) {
      throw notFound(`OAuth session not found: ${sessionId}`);
    }
    const curStatus = String(row.status);
    if (curStatus === 'completed') {
      return {
        ok: true,
        sessionId,
        flow: 'device',
        status: 'completed',
        providerId: row.provider_id ? String(row.provider_id) : undefined,
        account: row.account_id ? this.ctx.getAccountSummary(String(row.account_id)) : null,
      };
    }
    if (curStatus === 'failed' || curStatus === 'expired') {
      return {
        ok: true,
        sessionId,
        flow: 'device',
        status: curStatus,
        error: row.error ? String(row.error) : undefined,
      };
    }
    if (curStatus !== 'pending') {
      return { ok: true, sessionId, flow: 'device', status: 'pending' };
    }
    if (Number(row.expires_at_ms) <= Date.now()) {
      db.db
        .prepare("UPDATE model_oauth_sessions SET status = 'expired', error = 'OAuth session expired', updated_at_ms = ? WHERE session_id = ? AND status = 'pending'")
        .run(Date.now(), sessionId);
      return { ok: true, sessionId, flow: 'device', status: 'expired', error: 'OAuth session expired' };
    }

    const tokenUrl = String(row.token_url);
    const clientId = String(row.client_id ?? '');
    const deviceCode = String(row.device_code ?? '');
    const form = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCode,
      client_id: clientId,
    });
    const clientSecret = decryptBlobJson(db.dataDir, row.client_secret_enc as string | null);
    if (clientSecret) {
      form.set('client_secret', clientSecret);
    }
    const codeVerifier = typeof row.code_verifier === 'string' ? row.code_verifier.trim() : '';
    if (codeVerifier) {
      form.set('code_verifier', codeVerifier);
    }

    const safeFetch = await prepareOAuthOutboundFetch(tokenUrl, this.ctx.fetchImpl);
    const resp = await safeFetch(tokenUrl, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    });
    const tokJson = await parseTokenResponse(resp);
    const now = Date.now();

    if (typeof tokJson.access_token === 'string' && tokJson.access_token.trim()) {
      // Atomically claim the pending session
      const claimed = this.claimPendingSession(sessionId, String(row.state));
      if (!claimed) {
        const latest = db.db
          .prepare('SELECT * FROM model_oauth_sessions WHERE session_id = ?')
          .get(sessionId) as Record<string, unknown> | undefined;
        if (latest && latest.status === 'completed') {
          return {
            ok: true,
            sessionId,
            flow: 'device',
            status: 'completed',
            providerId: latest.provider_id ? String(latest.provider_id) : undefined,
            account: latest.account_id ? this.ctx.getAccountSummary(String(latest.account_id)) : null,
          };
        }
        throw conflict('OAuth session already consumed');
      }
      try {
        const completed = await finalizeAccountFromTokenPayload(this.ctx, row, tokJson);
        return {
          ok: true,
          sessionId,
          flow: 'device',
          status: 'completed',
          newlyCompleted: true,
          ...completed,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        db.db
          .prepare(
            "UPDATE model_oauth_sessions SET status = 'failed', error = ?, code_verifier = NULL, client_secret_enc = NULL, device_code = NULL, updated_at_ms = ? WHERE session_id = ? AND status = 'exchanging'",
          )
          .run(msg.slice(0, 500), Date.now(), sessionId);
        return {
          ok: true,
          sessionId,
          flow: 'device',
          status: 'failed',
          error: msg,
        };
      }
    }

    const errCode = typeof tokJson.error === 'string' ? tokJson.error : '';
    if (errCode === 'authorization_pending' || errCode === 'slow_down') {
      const nextInterval =
        errCode === 'slow_down' ? Number(row.interval_sec ?? 5) + 5 : Number(row.interval_sec ?? 5);
      if (errCode === 'slow_down') {
        db.db
          .prepare("UPDATE model_oauth_sessions SET interval_sec = ?, updated_at_ms = ? WHERE session_id = ? AND status = 'pending'")
          .run(nextInterval, now, sessionId);
      }
      return {
        ok: true,
        sessionId,
        flow: 'device',
        status: 'pending',
        userCode: row.user_code ? String(row.user_code) : undefined,
        verificationUri: row.verification_uri ? String(row.verification_uri) : undefined,
        verificationUriComplete: row.verification_uri_complete ? String(row.verification_uri_complete) : undefined,
        intervalSec: nextInterval,
      };
    }

    if (errCode === 'expired_token') {
      const upd = db.db
        .prepare("UPDATE model_oauth_sessions SET status = 'expired', error = 'Device code expired', updated_at_ms = ? WHERE session_id = ? AND status = 'pending'")
        .run(now, sessionId);
      if (upd.changes === 0) {
        return this.readNonPendingPollFallback(sessionId, 'device', 'Device code expired');
      }
      return { ok: true, sessionId, flow: 'device', status: 'expired', error: 'Device code expired' };
    }

    const errDesc =
      typeof tokJson.error_description === 'string'
        ? tokJson.error_description
        : errCode || `HTTP ${resp.status}`;
    if (!resp.ok || errCode) {
      const upd = db.db
        .prepare("UPDATE model_oauth_sessions SET status = 'failed', error = ?, updated_at_ms = ? WHERE session_id = ? AND status = 'pending'")
        .run(errDesc, now, sessionId);
      if (upd.changes === 0) {
        return this.readNonPendingPollFallback(sessionId, 'device', errDesc);
      }
      return { ok: true, sessionId, flow: 'device', status: 'failed', error: errDesc };
    }

    return { ok: true, sessionId, flow: 'device', status: 'pending' };
  }

  private claimPendingSession(sessionId: string, state: string): boolean {
    const { db } = this.ctx;
    const tx = db.db.transaction(() => {
      const now = Date.now();
      const res = db.db
        .prepare(
          `UPDATE model_oauth_sessions
           SET status = 'exchanging', updated_at_ms = ?
           WHERE session_id = ? AND state = ? AND status = 'pending' AND expires_at_ms > ?`,
        )
        .run(now, sessionId, state, now);
      return res.changes === 1;
    });
    return tx();
  }

  async completeCallbackOrManual(input: CompleteModelOAuthInput): Promise<{
    ok: true;
    sessionId: string;
    status: 'completed';
    providerId: string;
    account: OAuthAccountSummary;
    profilesCreated: ModelProfile[];
    oauthProviderId: string;
  }> {
    const { db } = this.ctx;
    let code = typeof input.code === 'string' ? input.code.trim() : '';
    let state = typeof input.state === 'string' ? input.state.trim() : '';
    let callbackError = '';

    if (typeof input.callbackUrl === 'string' && input.callbackUrl.trim()) {
      let parsedCb: URL;
      try {
        parsedCb = new URL(input.callbackUrl.trim());
      } catch {
        // Support query-only strings like "?code=...&state=..."
        try {
          parsedCb = new URL(`http://localhost/oauth/callback${input.callbackUrl.trim().startsWith('?') ? '' : '?'}${input.callbackUrl.trim()}`);
        } catch {
          throw badRequest('invalid callbackUrl');
        }
      }
      const errParam = parsedCb.searchParams.get('error');
      const errDesc = parsedCb.searchParams.get('error_description');
      if (errParam) {
        callbackError = errDesc ? `${errParam}: ${errDesc}` : errParam;
      }
      if (!code) code = (parsedCb.searchParams.get('code') ?? '').trim();
      if (!state) state = (parsedCb.searchParams.get('state') ?? '').trim();
      if (!code && parsedCb.hash) {
        const hashParams = new URLSearchParams(parsedCb.hash.replace(/^#/, ''));
        if (!code) code = (hashParams.get('code') ?? '').trim();
        if (!state) state = (hashParams.get('state') ?? '').trim();
      }
    }

    // Anthropic `code#state` split parsing
    if (!input.token && code.includes('#')) {
      const hashIdx = code.indexOf('#');
      const rawCode = code.slice(0, hashIdx).trim();
      const codeState = code.slice(hashIdx + 1).trim();
      if (!codeState) {
        throw badRequest('OAuth state missing in code#state');
      }
      if (state && codeState !== state) {
        throw badRequest('OAuth state mismatch in code#state');
      }
      code = rawCode;
      if (!state) {
        state = codeState;
      }
    }

    let row: Record<string, unknown> | undefined;
    if (input.sessionId) {
      row = db.db
        .prepare('SELECT * FROM model_oauth_sessions WHERE session_id = ?')
        .get(input.sessionId) as Record<string, unknown> | undefined;
    } else if (state) {
      row = db.db
        .prepare('SELECT * FROM model_oauth_sessions WHERE state = ?')
        .get(state) as Record<string, unknown> | undefined;
    }

    if (!row) {
      throw notFound('invalid or expired OAuth session');
    }
    const sessionId = String(row.session_id);
    const expectedState = String(row.state);

    if (input.adminUserId && String(row.admin_user_id) !== input.adminUserId) {
      throw badRequest('OAuth session belongs to a different admin user');
    }
    if (state && state !== expectedState) {
      throw badRequest('OAuth state mismatch');
    }
    if (String(row.status) !== 'pending') {
      throw conflict('OAuth state has already been used or closed');
    }
    if (Number(row.expires_at_ms) <= Date.now()) {
      db.db
        .prepare("UPDATE model_oauth_sessions SET status = 'expired', error = 'OAuth session expired', updated_at_ms = ? WHERE session_id = ?")
        .run(Date.now(), sessionId);
      throw notFound('OAuth session expired');
    }

    if (callbackError) {
      db.db
        .prepare("UPDATE model_oauth_sessions SET status = 'failed', error = ?, updated_at_ms = ? WHERE session_id = ?")
        .run(callbackError, Date.now(), sessionId);
      throw badRequest(callbackError);
    }

    const directToken = typeof input.token === 'string' ? input.token.trim() : '';
    if (!directToken && !code) {
      throw badRequest('authorization code or token is required');
    }

    const claimed = this.claimPendingSession(sessionId, expectedState);
    if (!claimed) {
      throw conflict('OAuth state has already been consumed');
    }

    try {
      let tokJson: Record<string, unknown>;
      let cursorEmailOverride: string | undefined;
      if (String(row.oauth_provider_id) === 'cursor') {
        const rawSecret = directToken || code;
        let accessToken = rawSecret;
        let expiresAtMs: number | null = decodeJwtExpiryMs(rawSecret);
        if (rawSecret.startsWith('key_')) {
          const exchanged = await exchangeCursorApiKey(rawSecret, this.ctx.fetchImpl);
          accessToken = exchanged.accessToken;
          expiresAtMs = exchanged.expiresAtMs;
        }
        const identity = await fetchCursorAccountIdentity(accessToken, this.ctx.fetchImpl).catch(
          () => ({} as { email?: string; plan?: string }),
        );
        cursorEmailOverride = identity.email;
        tokJson = {
          access_token: accessToken,
          token_type: 'Bearer',
          ...(expiresAtMs ? { expires_in: Math.max(60, Math.floor((expiresAtMs - Date.now()) / 1000)) } : {}),
          ...(identity.plan ? { plan_type: identity.plan } : {}),
        };
      } else if (directToken) {
        tokJson = {
          access_token: directToken,
          token_type: 'Bearer',
        };
      } else {
        const tpl = this.ctx.getTemplate(String(row.oauth_provider_id));
        const tokenUrl = String(row.token_url);
        const clientId = String(row.client_id ?? '');
        const redirectUri = String(row.redirect_uri ?? '');
        const codeVerifier = String(row.code_verifier ?? '');
        const clientSecret = decryptBlobJson(db.dataDir, row.client_secret_enc as string | null);

        const safeFetch = await prepareOAuthOutboundFetch(tokenUrl, this.ctx.fetchImpl);
        let resp: Response;
        if (tpl.usesJsonTokenExchange) {
          const jsonBody: Record<string, unknown> = {
            grant_type: 'authorization_code',
            code,
            state: expectedState,
            client_id: clientId,
            redirect_uri: redirectUri,
            code_verifier: codeVerifier,
          };
          if (clientSecret) jsonBody.client_secret = clientSecret;
          resp = await safeFetch(tokenUrl, {
            method: 'POST',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              ...(tpl.oauthProviderId === 'anthropic-claude' ? { 'anthropic-beta': 'oauth-2025-04-20' } : {}),
            },
            body: JSON.stringify(jsonBody),
          });
        } else {
          const form = new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: redirectUri,
            client_id: clientId,
            code_verifier: codeVerifier,
          });
          if (clientSecret) form.set('client_secret', clientSecret);
          resp = await safeFetch(tokenUrl, {
            method: 'POST',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'application/json',
            },
            body: form.toString(),
          });
        }

        if (!resp.ok) {
          const errTxt = await resp.text();
          throw badRequest(`OAuth token exchange failed (${resp.status}): ${errTxt.slice(0, 240)}`);
        }
        tokJson = await parseTokenResponse(resp);
        if (!tokJson.access_token || typeof tokJson.access_token !== 'string') {
          const errMsg =
            typeof tokJson.error_description === 'string'
              ? tokJson.error_description
              : typeof tokJson.error === 'string'
                ? tokJson.error
                : 'missing access_token in OAuth response';
          throw badRequest(errMsg);
        }
      }

      const completed = await finalizeAccountFromTokenPayload(this.ctx, row, tokJson, {
        accountLabel: input.accountLabel || cursorEmailOverride,
        models: input.models,
      });
      return {
        ok: true,
        sessionId,
        status: 'completed',
        oauthProviderId: String(row.oauth_provider_id),
        ...completed,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      db.db
        .prepare(
          "UPDATE model_oauth_sessions SET status = 'failed', error = ?, code_verifier = NULL, client_secret_enc = NULL, device_code = NULL, updated_at_ms = ? WHERE session_id = ?",
        )
        .run(msg.slice(0, 500), Date.now(), sessionId);
      throw err;
    }
  }

  private pruneExpiredSessions(): void {
    const { db } = this.ctx;
    const now = Date.now();
    // Scrub any residual PKCE verifier / secret material from finished sessions
    db.db
      .prepare(
        "UPDATE model_oauth_sessions SET code_verifier = NULL, client_secret_enc = NULL, device_code = NULL WHERE status IN ('completed', 'failed', 'expired') AND (code_verifier IS NOT NULL OR client_secret_enc IS NOT NULL OR device_code IS NOT NULL)",
      )
      .run();
    db.db
      .prepare("DELETE FROM model_oauth_sessions WHERE expires_at_ms < ? AND status != 'completed'")
      .run(now - 60_000);
    db.db
      .prepare("DELETE FROM model_oauth_sessions WHERE status = 'completed' AND updated_at_ms < ?")
      .run(now - SESSION_TTL_MS);
  }
}
