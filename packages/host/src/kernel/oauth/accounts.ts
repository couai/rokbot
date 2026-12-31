import type { EffortLevel, ModelProvider, OAuthAccountSummary } from '@rokbot/protocol';
import type { HostDatabase } from '../../storage/db.js';
import { badRequest, notFound } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import { extractChatGptAccountIdFromToken, extractChatGptPlanFromToken, inferModelContextWindow } from '../model-catalog.js';
import { defaultAutoCompactionThreshold } from '../compaction.js';
import { resolveModelCapabilities, summaryThresholdFor } from '../providers/model-policy.js';
import type { OAuthProviderTemplate } from './catalog.js';
import { decodeJwtLabel, decryptBlobJson, encryptBlobJson } from './tokens.js';
import { sanitizeOAuthErrorMessage } from './validation.js';

export class OAuthAccounts {
  constructor(
    private readonly db: HostDatabase,
    private readonly getTemplate: (providerId: string) => OAuthProviderTemplate,
  ) {}

  listAccounts(): OAuthAccountSummary[] {
    const rows = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts ORDER BY created_at_ms DESC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapAccountSummary(r));
  }

  getAccountSummary(accountId: string): OAuthAccountSummary | null {
    const row = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as Record<string, unknown> | undefined;
    return row ? this.mapAccountSummary(row) : null;
  }

  hasConnectedAccount(accountId: string): boolean {
    if (!accountId) return false;
    const row = this.db.db
      .prepare('SELECT status FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as { status: string } | undefined;
    return Boolean(row && (row.status === 'connected' || row.status === 'expiring'));
  }

  getRawGitHubTokenForAccount(accountId: string): string | null {
    const row = this.db.db
      .prepare('SELECT access_token_enc FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as { access_token_enc?: string } | undefined;
    if (!row?.access_token_enc) return null;
    return decryptBlobJson(this.db.dataDir, row.access_token_enc);
  }

  activateAccount(accountId: string): OAuthAccountSummary {
    const row = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as Record<string, unknown> | undefined;
    if (!row) throw notFound(`OAuth account not found: ${accountId}`);
    const providerId = String(row.provider_id);
    const now = Date.now();
    const tx = this.db.db.transaction(() => {
      this.db.db
        .prepare('UPDATE model_oauth_accounts SET is_active = 0 WHERE provider_id = ?')
        .run(providerId);
      this.db.db
        .prepare('UPDATE model_oauth_accounts SET is_active = 1, updated_at_ms = ? WHERE id = ?')
        .run(now, accountId);

      const summary = this.mapAccountSummary({ ...row, is_active: 1, updated_at_ms: now });
      this.db.mutateModelConfig((cfg) => {
        for (const p of cfg.providers) {
          if (p.id === providerId) {
            p.oauthAccountId = accountId;
            p.accountLabel = summary.accountLabel;
            if (summary.planType) p.planType = summary.planType;
            p.oauthStatus = summary.status === 'connected' || summary.status === 'expiring' ? 'connected' : summary.status;
            if (summary.expiresAtMs !== null && summary.expiresAtMs !== undefined) {
              p.oauthExpiresAtMs = summary.expiresAtMs;
            }
          }
        }
        return { config: cfg };
      });
      return summary;
    });
    return tx();
  }

  updateAccountPolicy(accountId: string, policyPatch: Record<string, unknown>): OAuthAccountSummary {
    const row = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as Record<string, unknown> | undefined;
    if (!row) throw notFound(`OAuth account not found: ${accountId}`);
    let curPolicy: Record<string, unknown> = {};
    try {
      curPolicy = JSON.parse(String(row.policy_json ?? '{}')) as Record<string, unknown>;
    } catch {
      curPolicy = {};
    }
    const merged: Record<string, unknown> = { ...curPolicy };
    for (const [k, v] of Object.entries(policyPatch)) {
      if (typeof v === 'boolean' || typeof v === 'string' || typeof v === 'number' || v === null) {
        merged[k] = v;
      }
    }
    const now = Date.now();
    this.db.db
      .prepare('UPDATE model_oauth_accounts SET policy_json = ?, updated_at_ms = ? WHERE id = ?')
      .run(JSON.stringify(merged), now, accountId);
    const updated = this.getAccountSummary(accountId);
    if (!updated) throw notFound(`OAuth account not found: ${accountId}`);
    return updated;
  }

  exportAccountPayload(accountId: string): Record<string, unknown> {
    const row = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as Record<string, unknown> | undefined;
    if (!row) throw notFound(`OAuth account not found: ${accountId}`);
    const accessToken = decryptBlobJson(this.db.dataDir, row.access_token_enc as string | null);
    const refreshToken = decryptBlobJson(this.db.dataDir, row.refresh_token_enc as string | null);
    let scopes: string[] = [];
    let policy: Record<string, unknown> = {};
    try {
      scopes = JSON.parse(String(row.scopes_json ?? '[]')) as string[];
    } catch {
      scopes = [];
    }
    try {
      policy = JSON.parse(String(row.policy_json ?? '{}')) as Record<string, unknown>;
    } catch {
      policy = {};
    }
    return {
      format: 'rokbot-oauth-account-v1',
      exportedAt: new Date().toISOString(),
      oauthProviderId: String(row.oauth_provider_id),
      providerId: String(row.provider_id),
      accountLabel: String(row.account_label),
      planType: typeof row.plan_type === 'string' ? row.plan_type : null,
      chatgptAccountId: typeof row.chatgpt_account_id === 'string' ? row.chatgpt_account_id : null,
      authMode: String(row.auth_mode ?? 'pkce'),
      clientId: row.client_id ? String(row.client_id) : null,
      tokenUrl: String(row.token_url),
      scopes,
      accessToken,
      refreshToken,
      expiresAtMs: row.expires_at_ms !== null && row.expires_at_ms !== undefined ? Number(row.expires_at_ms) : null,
      policy,
    };
  }

  importAccountPayload(
    payload: Record<string, unknown>,
    _adminUserId: string,
  ): { account: OAuthAccountSummary; providerId: string } {
    // Support both rokbot-oauth-account-v1 and Codex CLI auth.json format
    const tokensObj =
      payload.tokens && typeof payload.tokens === 'object' && !Array.isArray(payload.tokens)
        ? (payload.tokens as Record<string, unknown>)
        : null;

    let oauthProviderId = typeof payload.oauthProviderId === 'string' ? payload.oauthProviderId.trim() : '';
    let accessToken = '';
    let refreshToken: string | null = null;
    let idToken: string | null = null;
    let accountLabel = typeof payload.accountLabel === 'string' ? payload.accountLabel.trim() : '';
    let chatgptAccountId =
      typeof payload.chatgptAccountId === 'string' && payload.chatgptAccountId.trim()
        ? payload.chatgptAccountId.trim()
        : null;
    let planType = typeof payload.planType === 'string' && payload.planType.trim() ? payload.planType.trim() : null;
    let expiresAtMs: number | null =
      typeof payload.expiresAtMs === 'number' && Number.isFinite(payload.expiresAtMs) ? payload.expiresAtMs : null;

    if (tokensObj && typeof tokensObj.access_token === 'string') {
      oauthProviderId = oauthProviderId || 'openai-codex';
      accessToken = tokensObj.access_token.trim();
      refreshToken = typeof tokensObj.refresh_token === 'string' && tokensObj.refresh_token.trim()
        ? tokensObj.refresh_token.trim()
        : null;
      idToken = typeof tokensObj.id_token === 'string' ? tokensObj.id_token.trim() : null;
      if (typeof tokensObj.account_id === 'string' && tokensObj.account_id.trim()) {
        chatgptAccountId = tokensObj.account_id.trim();
      }
    } else {
      accessToken =
        (typeof payload.accessToken === 'string' && payload.accessToken.trim()) ||
        (typeof payload.access_token === 'string' && payload.access_token.trim()) ||
        '';
      refreshToken =
        (typeof payload.refreshToken === 'string' && payload.refreshToken.trim()) ||
        (typeof payload.refresh_token === 'string' && payload.refresh_token.trim()) ||
        null;
      idToken = typeof payload.id_token === 'string' ? payload.id_token.trim() : null;
    }

    if (!oauthProviderId) oauthProviderId = 'openai-codex';
    if (!accessToken) throw badRequest('Imported account JSON is missing accessToken');

    const tpl = this.getTemplate(oauthProviderId);
    const providerId =
      typeof payload.providerId === 'string' && payload.providerId.trim()
        ? payload.providerId.trim()
        : `prov-oauth-${oauthProviderId}`;
    const providerName = tpl.displayName;
    if (!chatgptAccountId) {
      chatgptAccountId =
        extractChatGptAccountIdFromToken(accessToken) || extractChatGptAccountIdFromToken(idToken);
    }
    if (!planType) {
      planType = extractChatGptPlanFromToken(accessToken) || extractChatGptPlanFromToken(idToken);
    }
    if (!accountLabel) {
      accountLabel =
        (idToken ? decodeJwtLabel(idToken) : null) ||
        decodeJwtLabel(accessToken) ||
        `${tpl.displayName} Imported`;
    }

    const scopes = Array.isArray(payload.scopes)
      ? payload.scopes.map(String)
      : [...tpl.defaultScopes];
    const policy =
      payload.policy && typeof payload.policy === 'object' && !Array.isArray(payload.policy)
        ? (payload.policy as Record<string, unknown>)
        : {};
    const tokenUrl =
      typeof payload.tokenUrl === 'string' && payload.tokenUrl.trim() ? payload.tokenUrl.trim() : tpl.tokenUrl;
    const clientId =
      typeof payload.clientId === 'string' && payload.clientId.trim()
        ? payload.clientId.trim()
        : tpl.defaultClientId ?? null;
    const authMode = payload.authMode === 'device' || payload.authMode === 'token' ? payload.authMode : 'pkce';

    const existingSame = this.db.db
      .prepare('SELECT id FROM model_oauth_accounts WHERE provider_id = ? AND LOWER(account_label) = LOWER(?) LIMIT 1')
      .get(providerId, accountLabel) as { id: string } | undefined;
    const accountId = existingSame ? existingSame.id : `moauth_${uuid().slice(0, 16)}`;
    const now = Date.now();
    const accessTokenEnc = encryptBlobJson(this.db.dataDir, accessToken);
    const refreshTokenEnc = refreshToken ? encryptBlobJson(this.db.dataDir, refreshToken) : null;

    const tx = this.db.db.transaction(() => {
      this.db.db
        .prepare('UPDATE model_oauth_accounts SET is_active = 0 WHERE provider_id = ? AND id != ?')
        .run(providerId, accountId);
      if (existingSame) {
        this.db.db
          .prepare(
            `UPDATE model_oauth_accounts
             SET oauth_provider_id = ?, account_label = ?, auth_mode = ?, client_id = ?,
                 token_url = ?, scopes_json = ?, access_token_enc = ?,
                 refresh_token_enc = COALESCE(?, refresh_token_enc), expires_at_ms = ?,
                 plan_type = COALESCE(?, plan_type), chatgpt_account_id = COALESCE(?, chatgpt_account_id),
                 policy_json = ?, is_active = 1, status = 'connected', last_error = NULL, updated_at_ms = ?
             WHERE id = ?`,
          )
          .run(
            oauthProviderId,
            accountLabel,
            authMode,
            clientId,
            tokenUrl,
            JSON.stringify(scopes),
            accessTokenEnc,
            refreshTokenEnc,
            expiresAtMs,
            planType,
            chatgptAccountId,
            JSON.stringify(policy),
            now,
            accountId,
          );
      } else {
        this.db.db
          .prepare(
            `INSERT INTO model_oauth_accounts (
              id, provider_id, oauth_provider_id, account_label, auth_mode, client_id, client_secret_enc,
              token_url, scopes_json, access_token_enc, refresh_token_enc, exchange_token_enc,
              expires_at_ms, plan_type, chatgpt_account_id, is_active, policy_json, status, last_error,
              created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, 1, ?, 'connected', NULL, ?, ?)`,
          )
          .run(
            accountId,
            providerId,
            oauthProviderId,
            accountLabel,
            authMode,
            clientId,
            tokenUrl,
            JSON.stringify(scopes),
            accessTokenEnc,
            refreshTokenEnc,
            expiresAtMs,
            planType,
            chatgptAccountId,
            JSON.stringify(policy),
            now,
            now,
          );
      }

      this.db.mutateModelConfig((cfg) => {
        const nextProvider: ModelProvider = {
          id: providerId,
          name: providerName,
          apiFormat: tpl.apiFormat,
          baseUrl: tpl.defaultBaseUrl ?? 'https://api.openai.com/v1',
          authType: 'oauth',
          oauthProviderId,
          oauthAccountId: accountId,
          accountLabel,
          oauthStatus: 'connected',
          ...(planType ? { planType } : {}),
          ...(expiresAtMs !== null ? { oauthExpiresAtMs: expiresAtMs } : {}),
        };
        const idx = cfg.providers.findIndex((p) => p.id === providerId);
        if (idx >= 0) {
          cfg.providers[idx] = { ...cfg.providers[idx]!, ...nextProvider };
        } else {
          cfg.providers.push(nextProvider);
        }
        return { config: cfg };
      });
    });
    tx();
    const account = this.getAccountSummary(accountId)!;
    return { account, providerId };
  }

  upsertExternalPluginAccount(input: {
    oauthProviderId: string;
    providerDisplayName: string;
    providerBaseUrl: string;
    apiFormat: 'openai' | 'openai-responses' | 'anthropic';
    accessToken: string;
    refreshToken?: string;
    expiresAtMs?: number;
    accountEmail?: string;
    planType?: string;
    defaultModels?: string[];
  }): { account: OAuthAccountSummary; providerId: string } {
    const oauthProviderId = input.oauthProviderId.trim();
    if (!oauthProviderId) throw badRequest('oauthProviderId is required');
    const accessToken = input.accessToken.trim() || 'magpie-plugin-session';
    const safeSlug = oauthProviderId
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48) || 'plugin';
    const providerId = `prov-${safeSlug}`;
    const accountLabel = (input.accountEmail || '').trim() || `${input.providerDisplayName} Account`;
    const planType = (input.planType || '').trim() || null;
    const expiresAtMs =
      typeof input.expiresAtMs === 'number' && Number.isFinite(input.expiresAtMs) && input.expiresAtMs > 0
        ? input.expiresAtMs
        : null;
    const refreshToken = input.refreshToken && input.refreshToken.trim() ? input.refreshToken.trim() : null;
    const baseUrl = input.providerBaseUrl.trim() || 'https://magpie-plugin.local/v1';

    const existingSame = this.db.db
      .prepare('SELECT id FROM model_oauth_accounts WHERE provider_id = ? AND LOWER(account_label) = LOWER(?) LIMIT 1')
      .get(providerId, accountLabel) as { id: string } | undefined;
    const accountId = existingSame ? existingSame.id : `moauth_${uuid().slice(0, 16)}`;
    const now = Date.now();
    const accessTokenEnc = encryptBlobJson(this.db.dataDir, accessToken);
    const refreshTokenEnc = refreshToken ? encryptBlobJson(this.db.dataDir, refreshToken) : null;

    const tx = this.db.db.transaction(() => {
      this.db.db
        .prepare('UPDATE model_oauth_accounts SET is_active = 0 WHERE provider_id = ? AND id != ?')
        .run(providerId, accountId);

      if (existingSame) {
        this.db.db
          .prepare(
            `UPDATE model_oauth_accounts
             SET oauth_provider_id = ?, account_label = ?, auth_mode = 'token', client_id = NULL,
                 token_url = ?, scopes_json = '[]', access_token_enc = ?,
                 refresh_token_enc = COALESCE(?, refresh_token_enc), expires_at_ms = ?,
                 plan_type = COALESCE(?, plan_type),
                 is_active = 1, status = 'connected', last_error = NULL, updated_at_ms = ?
             WHERE id = ?`,
          )
          .run(
            oauthProviderId,
            accountLabel,
            baseUrl,
            accessTokenEnc,
            refreshTokenEnc,
            expiresAtMs,
            planType,
            now,
            accountId,
          );
      } else {
        this.db.db
          .prepare(
            `INSERT INTO model_oauth_accounts (
              id, provider_id, oauth_provider_id, account_label, auth_mode, client_id, client_secret_enc,
              token_url, scopes_json, access_token_enc, refresh_token_enc, exchange_token_enc,
              expires_at_ms, plan_type, chatgpt_account_id, is_active, policy_json, status, last_error,
              created_at_ms, updated_at_ms
            ) VALUES (?, ?, ?, ?, 'token', NULL, NULL, ?, '[]', ?, ?, NULL, ?, ?, NULL, 1, '{}', 'connected', NULL, ?, ?)`,
          )
          .run(
            accountId,
            providerId,
            oauthProviderId,
            accountLabel,
            baseUrl,
            accessTokenEnc,
            refreshTokenEnc,
            expiresAtMs,
            planType,
            now,
            now,
          );
      }

      this.db.mutateModelConfig((cfg) => {
        const nextProvider: ModelProvider = {
          id: providerId,
          name: input.providerDisplayName,
          apiFormat: input.apiFormat,
          baseUrl,
          authType: 'oauth',
          oauthProviderId,
          oauthAccountId: accountId,
          accountLabel,
          oauthStatus: 'connected',
          ...(planType ? { planType } : {}),
          ...(expiresAtMs !== null ? { oauthExpiresAtMs: expiresAtMs } : {}),
        };
        const idx = cfg.providers.findIndex((p) => p.id === providerId);
        if (idx >= 0) {
          cfg.providers[idx] = { ...cfg.providers[idx]!, ...nextProvider };
        } else {
          cfg.providers.push(nextProvider);
        }

        // Seed default models only if provider has no profiles yet
        const hasProfiles = cfg.profiles.some((p) => p.providerId === providerId);
        if (!hasProfiles && Array.isArray(input.defaultModels) && input.defaultModels.length > 0) {
          const usedIds = new Set(cfg.profiles.map((p) => p.id));
          for (const modelId of input.defaultModels.slice(0, 6)) {
            const trimmed = modelId.trim();
            if (!trimmed) continue;
            const mSlug = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 28) || 'model';
            let candId = `prof-${safeSlug.slice(0, 12)}-${mSlug}`;
            let n = 2;
            while (usedIds.has(candId)) {
              candId = `prof-${safeSlug.slice(0, 12)}-${mSlug}-${n++}`;
            }
            usedIds.add(candId);
            const inferredEfforts = resolveModelCapabilities(trimmed).efforts;
            const ctx = inferModelContextWindow(trimmed);
            cfg.profiles.push({
              id: candId,
              name: `${input.providerDisplayName} · ${trimmed}`,
              providerId,
              model: trimmed,
              efforts: (inferredEfforts.length > 0
                ? ['default', ...inferredEfforts]
                : ['default', 'low', 'medium', 'high']) as EffortLevel[],
              contextWindowTokens: ctx,
              summaryThresholdTokens: Math.min(
                summaryThresholdFor(ctx, { apiFormat: input.apiFormat, model: trimmed }) || defaultAutoCompactionThreshold(ctx),
                defaultAutoCompactionThreshold(ctx),
              ),
            });
          }
        }
        return { config: cfg };
      });
    });
    tx();

    const account = this.getAccountSummary(accountId)!;
    return { account, providerId };
  }

  deleteAccount(accountId: string, removeProvider = false): { ok: true; id: string } {
    const existing = this.db.db
      .prepare('SELECT id, provider_id FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as { id: string; provider_id: string } | undefined;
    if (!existing) {
      throw notFound(`OAuth account not found: ${accountId}`);
    }

    const tx = this.db.db.transaction(() => {
      this.db.db.prepare('DELETE FROM model_oauth_accounts WHERE id = ?').run(accountId);
      const sibling = this.db.db
        .prepare(
          'SELECT * FROM model_oauth_accounts WHERE provider_id = ? ORDER BY is_active DESC, updated_at_ms DESC LIMIT 1',
        )
        .get(existing.provider_id) as Record<string, unknown> | undefined;

      if (sibling) {
        const sibId = String(sibling.id);
        this.db.db.prepare('UPDATE model_oauth_accounts SET is_active = 1 WHERE id = ?').run(sibId);
        const sibSummary = this.mapAccountSummary({ ...sibling, is_active: 1 });
        this.db.mutateModelConfig((cfg) => {
          for (const p of cfg.providers) {
            if (p.id === existing.provider_id) {
              p.oauthAccountId = sibId;
              p.accountLabel = sibSummary.accountLabel;
              if (sibSummary.planType) p.planType = sibSummary.planType;
              p.oauthStatus =
                sibSummary.status === 'connected' || sibSummary.status === 'expiring'
                  ? 'connected'
                  : sibSummary.status;
              if (sibSummary.expiresAtMs !== null && sibSummary.expiresAtMs !== undefined) {
                p.oauthExpiresAtMs = sibSummary.expiresAtMs;
              }
            }
          }
          return { config: cfg };
        });
        return;
      }

      this.db.mutateModelConfig((cfg) => {
        if (removeProvider) {
          const remainingProviders = cfg.providers.filter((p) => p.oauthAccountId !== accountId);
          if (remainingProviders.length > 0) {
            const removedIds = new Set(
              cfg.providers.filter((p) => p.oauthAccountId === accountId).map((p) => p.id),
            );
            const remainingProfiles = cfg.profiles.filter((pr) => !removedIds.has(pr.providerId));
            if (remainingProfiles.length > 0) {
              cfg.providers = remainingProviders;
              cfg.profiles = remainingProfiles;
              const validProfileIds = new Set(remainingProfiles.map((p) => p.id));
              if (cfg.defaultRoute && !validProfileIds.has(cfg.defaultRoute.profileId)) {
                cfg.defaultRoute = {
                  profileId: remainingProfiles[0]!.id,
                  effort: 'default',
                  fallbacks: [],
                };
              }
              return { config: cfg };
            }
          }
        }
        for (const p of cfg.providers) {
          if (p.oauthAccountId === accountId) {
            p.oauthStatus = 'expired';
          }
        }
        return { config: cfg };
      });
    });
    tx();
    return { ok: true, id: accountId };
  }

  syncMissingAccountsInModelConfig(): void {
    const existingRows = this.db.db
      .prepare('SELECT id, status FROM model_oauth_accounts')
      .all() as Array<{ id: string; status: string }>;
    const statusById = new Map(existingRows.map((r) => [r.id, r.status]));

    this.db.mutateModelConfig((cfg) => {
      for (const p of cfg.providers) {
        if (p.authType === 'oauth') {
          const acctStatus = p.oauthAccountId ? statusById.get(p.oauthAccountId) : undefined;
          if (!acctStatus) {
            p.oauthStatus = 'expired';
          } else if (acctStatus === 'connected' || acctStatus === 'expired' || acctStatus === 'error') {
            p.oauthStatus = acctStatus;
          }
        }
      }
      return { config: cfg };
    });
  }

  private mapAccountSummary(r: Record<string, unknown>): OAuthAccountSummary {
    const scopes = (() => {
      try {
        return JSON.parse(String(r.scopes_json ?? '[]')) as string[];
      } catch {
        return [];
      }
    })();
    const expiresAtMs =
      r.expires_at_ms !== null && r.expires_at_ms !== undefined ? Number(r.expires_at_ms) : null;
    const rawStatus = String(r.status ?? 'connected');
    let status: OAuthAccountSummary['status'] =
      rawStatus === 'expiring' || rawStatus === 'expired' || rawStatus === 'error'
        ? rawStatus
        : 'connected';
    if ((status === 'connected' || status === 'expiring') && expiresAtMs !== null && expiresAtMs <= Date.now()) {
      status = 'expired';
    }
    const rawMode = String(r.auth_mode ?? 'pkce');
    const authMode: OAuthAccountSummary['authMode'] =
      rawMode === 'device' || rawMode === 'token' ? rawMode : 'pkce';

    const policy = (() => {
      try {
        const p = JSON.parse(String(r.policy_json ?? '{}')) as unknown;
        return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
      } catch {
        return {};
      }
    })();

    return {
      id: String(r.id),
      providerId: String(r.provider_id),
      oauthProviderId: String(r.oauth_provider_id),
      accountLabel: String(r.account_label),
      authMode,
      clientId: r.client_id ? String(r.client_id) : null,
      scopes,
      status,
      expiresAtMs,
      lastError: r.last_error ? sanitizeOAuthErrorMessage(String(r.last_error)) : null,
      planType: typeof r.plan_type === 'string' && r.plan_type ? r.plan_type : null,
      isActive: Number(r.is_active ?? 1) !== 0,
      chatgptAccountId:
        typeof r.chatgpt_account_id === 'string' && r.chatgpt_account_id ? r.chatgpt_account_id : null,
      policy,
      createdAtMs: Number(r.created_at_ms),
      updatedAtMs: Number(r.updated_at_ms),
    };
  }
}
