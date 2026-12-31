import type { EffortLevel, ModelProfile, ModelProvider, OAuthAccountSummary } from '@rokbot/protocol';
import { uuid } from '../../util/ids.js';
import {
  extractChatGptAccountIdFromToken,
  extractChatGptPlanFromToken,
  formatPlanTypeLabel,
  inferModelContextWindow,
} from '../model-catalog.js';
import { decodeJwtExpiryMs } from '../providers/cursor-adapter.js';
import { defaultAutoCompactionThreshold } from '../compaction.js';
import { resolveModelCapabilities, summaryThresholdFor } from '../providers/model-policy.js';
import type { OAuthSessionContext } from './session-context.js';
import { decodeJwtLabel, encryptBlobJson, exchangeCopilotRuntimeToken } from './tokens.js';
import { normalizeApiFormat, validateOAuthUrl } from './validation.js';

function slugify(s: string): string {
  const out = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return out || 'model';
}

function makeUniqueProfileId(prefix: string, model: string, existing: Set<string>): string {
  const base = `prof-${slugify(prefix)}-${slugify(model)}`.slice(0, 64);
  if (!existing.has(base)) {
    existing.add(base);
    return base;
  }
  let idx = 2;
  while (existing.has(`${base}-${idx}`)) idx += 1;
  const candidate = `${base}-${idx}`;
  existing.add(candidate);
  return candidate;
}

export async function finalizeAccountFromTokenPayload(
  session: OAuthSessionContext,
  sessionRow: Record<string, unknown>,
  tokJson: Record<string, unknown>,
  opts: { accountLabel?: string; models?: string[] } = {},
): Promise<{ providerId: string; account: OAuthAccountSummary; profilesCreated: ModelProfile[] }> {
  const { db } = session;
  const sessionId = String(sessionRow.session_id);
  const oauthProviderId = String(sessionRow.oauth_provider_id);
  const tpl = session.getTemplate(oauthProviderId);
  const providerId = String(sessionRow.provider_id || `prov-oauth-${oauthProviderId}`);
  const providerName = String(sessionRow.provider_name || tpl.displayName);
  const apiFormat = normalizeApiFormat(sessionRow.api_format);
  const baseUrl = String(sessionRow.base_url);
  const authMode = String(sessionRow.flow_type) === 'device' ? 'device' : 'pkce';
  const clientId = sessionRow.client_id ? String(sessionRow.client_id) : null;
  const clientSecretEnc = sessionRow.client_secret_enc ? String(sessionRow.client_secret_enc) : null;
  const tokenUrl = String(sessionRow.token_url);
  const exchangeUrl = sessionRow.exchange_url ? String(sessionRow.exchange_url) : null;
  const scopes = (() => {
    try {
      return JSON.parse(String(sessionRow.scopes_json ?? '[]')) as string[];
    } catch {
      return [];
    }
  })();

  const accessToken = String(tokJson.access_token ?? '').trim();
  const refreshToken = typeof tokJson.refresh_token === 'string' && tokJson.refresh_token.trim()
    ? tokJson.refresh_token.trim()
    : null;

  let expiresAtMs: number | null =
    typeof tokJson.expires_in === 'number' && Number.isFinite(tokJson.expires_in)
      ? Date.now() + tokJson.expires_in * 1000
      : decodeJwtExpiryMs(accessToken);

  let exchangeTokenEnc: string | null = null;
  let effectiveBaseUrl = baseUrl;
  if (oauthProviderId === 'github-copilot' && exchangeUrl) {
    const exchanged = await exchangeCopilotRuntimeToken(session.fetchImpl, exchangeUrl, accessToken);
    exchangeTokenEnc = encryptBlobJson(db.dataDir, exchanged.token);
    expiresAtMs = exchanged.expiresAtMs;
    if (exchanged.apiBaseUrl) {
      effectiveBaseUrl = exchanged.apiBaseUrl;
    }
  }
  if (oauthProviderId === 'qwen-portal' && typeof tokJson.resource_url === 'string' && tokJson.resource_url.trim()) {
    const rawRes = tokJson.resource_url.trim();
    const withScheme = /^https?:\/\//i.test(rawRes) ? rawRes : `https://${rawRes}`;
    try {
      const u = new URL(withScheme);
      const normalizedPath = u.pathname && u.pathname !== '/' ? u.pathname : '/v1';
      u.pathname = normalizedPath;
      effectiveBaseUrl = validateOAuthUrl(u.toString(), 'resourceUrl');
    } catch {
      // keep configured defaultBaseUrl
    }
  }

  const accountObj =
    tokJson.account && typeof tokJson.account === 'object'
      ? (tokJson.account as Record<string, unknown>)
      : null;
  const accountLabel =
    opts.accountLabel?.trim() ||
    (typeof tokJson.email === 'string' && tokJson.email.trim()) ||
    (typeof tokJson.account_email === 'string' && tokJson.account_email.trim()) ||
    (accountObj && typeof accountObj.email_address === 'string' && accountObj.email_address.trim()) ||
    (typeof tokJson.id_token === 'string' ? decodeJwtLabel(tokJson.id_token) : null) ||
    decodeJwtLabel(accessToken) ||
    `${tpl.displayName} Account`;

  const idToken = typeof tokJson.id_token === 'string' ? tokJson.id_token : null;
  const chatgptAccountId =
    extractChatGptAccountIdFromToken(accessToken) ||
    extractChatGptAccountIdFromToken(idToken) ||
    (typeof tokJson.account_id === 'string' && tokJson.account_id.trim() ? tokJson.account_id.trim() : null);
  const planType =
    extractChatGptPlanFromToken(accessToken) ||
    extractChatGptPlanFromToken(idToken) ||
    (typeof tokJson.plan_type === 'string' ? formatPlanTypeLabel(tokJson.plan_type) : null);

  // Re-auth of same provider + label updates existing row in-place; different label pools as sibling account
  const existingSameLabel = db.db
    .prepare('SELECT id FROM model_oauth_accounts WHERE provider_id = ? AND LOWER(account_label) = LOWER(?) LIMIT 1')
    .get(providerId, accountLabel) as { id: string } | undefined;
  const accountId = existingSameLabel ? existingSameLabel.id : `moauth_${uuid().slice(0, 16)}`;
  const now = Date.now();
  const accessTokenEnc = encryptBlobJson(db.dataDir, accessToken);
  const refreshTokenEnc = refreshToken ? encryptBlobJson(db.dataDir, refreshToken) : null;

  const autoCreateProfiles = Number(sessionRow.auto_create_profiles ?? 1) !== 0;
  const requestedModels =
    Array.isArray(opts.models) && opts.models.length > 0
      ? opts.models.map((m) => m.trim()).filter(Boolean)
      : [...tpl.suggestedModels];

  const tx = db.db.transaction(() => {
    // Mark siblings inactive so the newly connected account becomes active
    db.db
      .prepare('UPDATE model_oauth_accounts SET is_active = 0 WHERE provider_id = ? AND id != ?')
      .run(providerId, accountId);

    if (existingSameLabel) {
      db.db
        .prepare(
          `UPDATE model_oauth_accounts
           SET oauth_provider_id = ?, account_label = ?, auth_mode = ?, client_id = ?,
               client_secret_enc = COALESCE(?, client_secret_enc), token_url = ?, scopes_json = ?,
               access_token_enc = ?, refresh_token_enc = COALESCE(?, refresh_token_enc),
               exchange_token_enc = COALESCE(?, exchange_token_enc), expires_at_ms = ?,
               plan_type = COALESCE(?, plan_type), chatgpt_account_id = COALESCE(?, chatgpt_account_id),
               is_active = 1, status = 'connected', last_error = NULL, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          oauthProviderId,
          accountLabel,
          authMode,
          clientId,
          clientSecretEnc,
          tokenUrl,
          JSON.stringify(scopes),
          accessTokenEnc,
          refreshTokenEnc,
          exchangeTokenEnc,
          expiresAtMs,
          planType,
          chatgptAccountId,
          now,
          accountId,
        );
    } else {
      db.db
        .prepare(
          `INSERT INTO model_oauth_accounts (
            id, provider_id, oauth_provider_id, account_label, auth_mode, client_id, client_secret_enc,
            token_url, scopes_json, access_token_enc, refresh_token_enc, exchange_token_enc,
            expires_at_ms, plan_type, chatgpt_account_id, is_active, policy_json, status, last_error,
            created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '{}', 'connected', NULL, ?, ?)`,
        )
        .run(
          accountId,
          providerId,
          oauthProviderId,
          accountLabel,
          authMode,
          clientId,
          clientSecretEnc,
          tokenUrl,
          JSON.stringify(scopes),
          accessTokenEnc,
          refreshTokenEnc,
          exchangeTokenEnc,
          expiresAtMs,
          planType,
          chatgptAccountId,
          now,
          now,
        );
    }

    const profilesCreated: ModelProfile[] = [];
    db.mutateModelConfig((cfg) => {
      const nextProvider: ModelProvider = {
        id: providerId,
        name: providerName,
        apiFormat,
        baseUrl: effectiveBaseUrl,
        authType: 'oauth',
        oauthProviderId,
        oauthAccountId: accountId,
        accountLabel,
        oauthStatus: 'connected',
        ...(planType ? { planType } : {}),
        ...(expiresAtMs !== null ? { oauthExpiresAtMs: expiresAtMs } : {}),
      };

      const existingIdx = cfg.providers.findIndex((p) => p.id === providerId);
      if (existingIdx >= 0) {
        cfg.providers[existingIdx] = { ...cfg.providers[existingIdx]!, ...nextProvider };
      } else {
        cfg.providers.push(nextProvider);
      }

      if (autoCreateProfiles && requestedModels.length > 0) {
        const existingProfileIds = new Set(cfg.profiles.map((p) => p.id));
        for (const modelName of requestedModels) {
          const exists = cfg.profiles.find((p) => p.providerId === providerId && p.model === modelName);
          if (!exists) {
            const id = makeUniqueProfileId(oauthProviderId, modelName, existingProfileIds);
            const inferredEfforts = resolveModelCapabilities(modelName).efforts;
            const ctx = inferModelContextWindow(modelName);
            const prof: ModelProfile = {
              id,
              name: `${providerName} · ${modelName}`,
              providerId,
              model: modelName,
              efforts: (inferredEfforts.length > 0
                ? ['default', ...inferredEfforts]
                : ['default', 'low', 'medium', 'high']) as EffortLevel[],
              contextWindowTokens: ctx,
              summaryThresholdTokens: Math.min(
                summaryThresholdFor(ctx, { apiFormat, model: modelName }) || defaultAutoCompactionThreshold(ctx),
                defaultAutoCompactionThreshold(ctx),
              ),
            };
            cfg.profiles.push(prof);
            profilesCreated.push(prof);
          }
        }
      }

      // Preserve existing defaultRoute unless none exists
      if (!cfg.defaultRoute && (profilesCreated.length > 0 || cfg.profiles.some((p) => p.providerId === providerId))) {
        const first = profilesCreated[0] ?? cfg.profiles.find((p) => p.providerId === providerId);
        if (first) {
          cfg.defaultRoute = {
            profileId: first.id,
            effort: 'default',
            fallbacks: [],
          };
        }
      }

      return { config: cfg };
    });

    db.db
      .prepare(
        `UPDATE model_oauth_sessions
         SET status = 'completed',
             account_id = ?,
             error = NULL,
             code_verifier = NULL,
             client_secret_enc = NULL,
             device_code = NULL,
             updated_at_ms = ?
         WHERE session_id = ?`,
      )
      .run(accountId, now, sessionId);

    return profilesCreated;
  });

  const profilesCreated = tx();
  const account = session.getAccountSummary(accountId)!;
  if (session.onAccountConnected) {
    try {
      await Promise.race([
        Promise.resolve(session.onAccountConnected({ accountId, providerId, oauthProviderId })),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 6_000);
          t.unref?.();
        }),
      ]);
    } catch {
      // non-fatal: model sync / quota fetch must never fail OAuth completion
    }
  }
  return { providerId, account, profilesCreated };
}
