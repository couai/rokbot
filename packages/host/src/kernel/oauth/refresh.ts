import type { ModelOAuthStatus } from '@rokbot/protocol';
import type { HostDatabase } from '../../storage/db.js';
import { fetchWithTransientRetry, isTransientNetworkError } from '../../util/fetch-retry.js';
import { badRequest, notFound } from '../../util/http.js';
import { decodeJwtExpiryMs, fetchCursorAccountIdentity } from '../providers/cursor-adapter.js';
import type { FetchLike } from '../providers/types.js';
import type { OAuthProviderTemplate } from './catalog.js';
import {
  decryptBlobJson,
  encryptBlobJson,
  exchangeCopilotRuntimeToken,
  OAuthTransientError,
  parseTokenResponse,
} from './tokens.js';
import { prepareOAuthOutboundFetch, sanitizeOAuthErrorMessage } from './validation.js';

const REFRESH_MARGIN_MS = 60 * 1000;

export class OAuthTokenRefresh {
  private readonly refreshLocks = new Map<string, Promise<string>>();

  constructor(
    private readonly db: HostDatabase,
    private readonly fetchImpl: FetchLike,
    private readonly getTemplate: (providerId: string) => OAuthProviderTemplate,
  ) {}

  async resolveAccessToken(accountId: string, opts: { forceRefresh?: boolean } = {}): Promise<string> {
    const row = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as Record<string, unknown> | undefined;
    if (!row) {
      throw notFound(`OAuth account not found: ${accountId}`);
    }

    const oauthProviderId = String(row.oauth_provider_id);
    const expiresAtMs = row.expires_at_ms !== null && row.expires_at_ms !== undefined ? Number(row.expires_at_ms) : null;
    const needsRefresh =
      opts.forceRefresh === true ||
      (expiresAtMs !== null && expiresAtMs - Date.now() < REFRESH_MARGIN_MS);

    if (!needsRefresh) {
      if (oauthProviderId === 'github-copilot' && row.exchange_token_enc) {
        const runtimeTok = decryptBlobJson(this.db.dataDir, String(row.exchange_token_enc));
        if (runtimeTok) return runtimeTok;
      }
      const accessTok = decryptBlobJson(this.db.dataDir, String(row.access_token_enc));
      if (accessTok) return accessTok;
    }

    // Serialize concurrent refreshes per oauthAccountId
    const inFlight = this.refreshLocks.get(accountId);
    if (inFlight) {
      return inFlight;
    }

    const refreshPromise = this.performRefresh(accountId, opts.forceRefresh === true).finally(() => {
      if (this.refreshLocks.get(accountId) === refreshPromise) {
        this.refreshLocks.delete(accountId);
      }
    });
    this.refreshLocks.set(accountId, refreshPromise);
    return refreshPromise;
  }

  private async performRefresh(accountId: string, forceRefresh: boolean): Promise<string> {
    const row = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as Record<string, unknown> | undefined;
    if (!row) {
      throw notFound(`OAuth account not found: ${accountId}`);
    }

    const oauthProviderId = String(row.oauth_provider_id);
    const tpl = this.getTemplate(oauthProviderId);
    const expiresAtMs = row.expires_at_ms !== null && row.expires_at_ms !== undefined ? Number(row.expires_at_ms) : null;

    if (!forceRefresh && expiresAtMs !== null && expiresAtMs - Date.now() >= REFRESH_MARGIN_MS) {
      if (oauthProviderId === 'github-copilot' && row.exchange_token_enc) {
        const ex = decryptBlobJson(this.db.dataDir, String(row.exchange_token_enc));
        if (ex) return ex;
      }
      const ac = decryptBlobJson(this.db.dataDir, String(row.access_token_enc));
      if (ac) return ac;
    }

    try {
      // Magpie / OpenCode plugins manage token renewal inside their own loader/client.auth.set hooks.
      if (oauthProviderId.startsWith('magpie:')) {
        const curToken = decryptBlobJson(this.db.dataDir, String(row.access_token_enc));
        if (!curToken) throw badRequest('Magpie plugin auth token is missing; please sign in again');
        return curToken;
      }

      // Cursor session JWTs cannot be silently refreshed; validate expiry and refresh identity/plan metadata.
      if (oauthProviderId === 'cursor') {
        const curToken = decryptBlobJson(this.db.dataDir, String(row.access_token_enc));
        if (!curToken) throw badRequest('Cursor 登录已过期，请点击 Cursor 重新授权');
        const jwtExp = decodeJwtExpiryMs(curToken) ?? expiresAtMs;
        if (jwtExp !== null && jwtExp <= Date.now()) {
          throw badRequest('Cursor 登录已过期，请点击 Cursor 重新授权');
        }
        const identity = await fetchCursorAccountIdentity(curToken, this.fetchImpl).catch(
          () => ({} as { email?: string; plan?: string }),
        );
        const now = Date.now();
        this.db.db
          .prepare(
            `UPDATE model_oauth_accounts
             SET plan_type = COALESCE(?, plan_type),
                 account_label = COALESCE(?, account_label),
                 expires_at_ms = COALESCE(?, expires_at_ms),
                 status = 'connected', last_error = NULL, updated_at_ms = ?
             WHERE id = ?`,
          )
          .run(identity.plan ?? null, identity.email ?? null, jwtExp ?? null, now, accountId);
        return curToken;
      }

      // Copilot runtime token exchange using long-lived GitHub OAuth token
      if (oauthProviderId === 'github-copilot' && tpl.exchangeUrl) {
        const githubToken = decryptBlobJson(this.db.dataDir, String(row.access_token_enc));
        if (!githubToken) throw badRequest('missing GitHub access token for Copilot account');
        const exchanged = await exchangeCopilotRuntimeToken(this.fetchImpl, tpl.exchangeUrl, githubToken);
        const now = Date.now();
        const exchangeEnc = encryptBlobJson(this.db.dataDir, exchanged.token);
        this.persistRefreshedTokens(accountId, {
          exchangeTokenEnc: exchangeEnc,
          expiresAtMs: exchanged.expiresAtMs,
          now,
        });
        return exchanged.token;
      }

      const refreshToken = decryptBlobJson(this.db.dataDir, row.refresh_token_enc as string | null);
      if (!refreshToken) {
        throw badRequest('OAuth account has no refresh_token');
      }

      const tokenUrl = String(row.token_url);
      const clientId = row.client_id ? String(row.client_id) : '';
      const clientSecret = decryptBlobJson(this.db.dataDir, row.client_secret_enc as string | null);

      const safeFetch = await prepareOAuthOutboundFetch(tokenUrl, this.fetchImpl);
      let resp: Response;
      if (tpl.usesJsonTokenExchange) {
        const jsonBody: Record<string, unknown> = {
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          ...(clientId ? { client_id: clientId } : {}),
          ...(clientSecret ? { client_secret: clientSecret } : {}),
        };
        resp = await fetchWithTransientRetry(
          safeFetch,
          tokenUrl,
          {
            method: 'POST',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              ...(oauthProviderId === 'anthropic-claude' ? { 'anthropic-beta': 'oauth-2025-04-20' } : {}),
            },
            body: JSON.stringify(jsonBody),
          },
          { delaysMs: [350, 1000], retryOn5xx: true },
        );
      } else {
        const form = new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        });
        if (clientId) form.set('client_id', clientId);
        if (clientSecret) form.set('client_secret', clientSecret);
        resp = await fetchWithTransientRetry(
          safeFetch,
          tokenUrl,
          {
            method: 'POST',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'application/json',
            },
            body: form.toString(),
          },
          { delaysMs: [350, 1000], retryOn5xx: true },
        );
      }

      if (!resp.ok) {
        const errTxt = await resp.text();
        if (resp.status >= 500 || resp.status === 429) {
          throw new OAuthTransientError(
            `OAuth token refresh temporary failure (${resp.status}): ${errTxt.slice(0, 200)}`,
            resp.status,
          );
        }
        throw badRequest(`OAuth token refresh failed (${resp.status}): ${errTxt.slice(0, 200)}`);
      }
      const tokJson = await parseTokenResponse(resp);
      const nextAccess = typeof tokJson.access_token === 'string' ? tokJson.access_token.trim() : '';
      if (!nextAccess) {
        throw badRequest('OAuth refresh response missing access_token');
      }
      const nextRefresh =
        typeof tokJson.refresh_token === 'string' && tokJson.refresh_token.trim()
          ? tokJson.refresh_token.trim()
          : refreshToken;
      const nextExpiresAtMs =
        typeof tokJson.expires_in === 'number' && Number.isFinite(tokJson.expires_in)
          ? Date.now() + tokJson.expires_in * 1000
          : expiresAtMs;

      const now = Date.now();
      this.persistRefreshedTokens(accountId, {
        accessTokenEnc: encryptBlobJson(this.db.dataDir, nextAccess),
        refreshTokenEnc: encryptBlobJson(this.db.dataDir, nextRefresh),
        expiresAtMs: nextExpiresAtMs,
        now,
      });
      return nextAccess;
    } catch (err) {
      const msg = sanitizeOAuthErrorMessage(err);
      const isTransient = err instanceof OAuthTransientError || isTransientNetworkError(err);
      if (isTransient) {
        throw err instanceof OAuthTransientError ? err : new OAuthTransientError(msg, null);
      }
      this.markAccountStatus(accountId, 'expired', msg);
      throw err;
    }
  }

  private persistRefreshedTokens(
    accountId: string,
    patch: {
      accessTokenEnc?: string;
      refreshTokenEnc?: string;
      exchangeTokenEnc?: string;
      expiresAtMs: number | null;
      now: number;
    },
  ): void {
    const tx = this.db.db.transaction(() => {
      const cur = this.db.db
        .prepare('SELECT * FROM model_oauth_accounts WHERE id = ?')
        .get(accountId) as Record<string, unknown> | undefined;
      if (!cur) return;

      this.db.db
        .prepare(
          `UPDATE model_oauth_accounts
           SET access_token_enc = ?, refresh_token_enc = ?, exchange_token_enc = ?,
               expires_at_ms = ?, status = 'connected', last_error = NULL, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          patch.accessTokenEnc ?? String(cur.access_token_enc),
          patch.refreshTokenEnc ?? (cur.refresh_token_enc ? String(cur.refresh_token_enc) : null),
          patch.exchangeTokenEnc ?? (cur.exchange_token_enc ? String(cur.exchange_token_enc) : null),
          patch.expiresAtMs,
          patch.now,
          accountId,
        );

      this.db.mutateModelConfig((cfg) => {
        let touched = false;
        for (const p of cfg.providers) {
          if (p.oauthAccountId === accountId) {
            p.oauthStatus = 'connected';
            if (patch.expiresAtMs !== null) {
              p.oauthExpiresAtMs = patch.expiresAtMs;
            }
            touched = true;
          }
        }
        return { config: cfg, ...(touched ? {} : {}) };
      });
    });
    tx();
  }

  private markAccountStatus(accountId: string, status: ModelOAuthStatus, lastError: string): void {
    const safeError = sanitizeOAuthErrorMessage(lastError).slice(0, 500);
    const tx = this.db.db.transaction(() => {
      const now = Date.now();
      this.db.db
        .prepare('UPDATE model_oauth_accounts SET status = ?, last_error = ?, updated_at_ms = ? WHERE id = ?')
        .run(status, safeError, now, accountId);

      this.db.mutateModelConfig((cfg) => {
        for (const p of cfg.providers) {
          if (p.oauthAccountId === accountId) {
            p.oauthStatus = status;
          }
        }
        return { config: cfg };
      });
    });
    tx();
  }
}
