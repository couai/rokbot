/**
 * Magpie-style OAuth quota fetcher, pace calculator, and time-series history store.
 *
 * Endpoints modeled after yetone/magpie:
 * - ChatGPT (openai-codex): GET https://chatgpt.com/backend-api/wham/usage
 * - Anthropic Claude (anthropic-claude): GET https://api.anthropic.com/api/oauth/usage
 * - GitHub Copilot (github-copilot): GET https://api.github.com/copilot_internal/user
 */

import type { OAuthQuotaCard, OAuthQuotaHistoryPoint, OAuthQuotaWindow } from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import {
  buildCodexOAuthHeaders,
  extractChatGptAccountIdFromToken,
  formatPlanTypeLabel,
} from './model-catalog.js';
import type { MagpiePluginHost } from './magpie-plugin-host.js';
import { sanitizeOAuthErrorMessage, type ModelOAuthManager } from './oauth-providers.js';
import { fetchCursorUsage } from './providers/cursor-adapter.js';
import type { FetchLike } from './providers/types.js';

const QUOTA_CACHE_TTL_MS = 60_000;
const QUOTA_HISTORY_MIN_GAP_MS = 60_000;
const QUOTA_HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const QUOTA_FETCH_TIMEOUT_MS = 8_000;

export type QuotaHistoryRange = 'cycle' | '7d' | '30d';

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  'openai-codex': 'ChatGPT',
  'anthropic-claude': 'Claude',
  'google-gemini': 'Gemini',
  'github-copilot': 'GitHub Copilot',
  cursor: 'Cursor',
  'qwen-portal': 'Qwen',
  'custom-oauth': 'Custom OAuth',
};

function clampPercent(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(100, Math.round(val * 10) / 10));
}

function windowLabelZh(spanSec: number | null | undefined, name: string): string {
  if (spanSec && spanSec > 0) {
    if (spanSec % (24 * 3600) === 0) {
      return `${spanSec / (24 * 3600)} 天`;
    }
    if (spanSec % 3600 === 0) {
      return `${spanSec / 3600} 小时`;
    }
  }
  const low = name.toLowerCase();
  if (low.includes('7 day')) return name.replace(/7 days/i, '7 天');
  if (low.includes('5 hour')) return name.replace(/5 hours/i, '5 小时');
  if (low.includes('premium')) return '高级请求';
  if (low.includes('chat')) return '对话';
  if (low.includes('weekly')) return '本周额度';
  if (low.includes('monthly')) return '本月额度';
  if (low.includes('included')) return '套餐额度';
  if (low.includes('cursor model')) return 'Cursor 模型';
  if (low.includes('other model')) return '第三方模型';
  if (low.includes('on-demand')) return '按量计费';
  if (low.includes('free usage')) return '赠送额度';
  return name;
}

function durationWindowName(spanSec: number): string {
  if (spanSec > 0 && spanSec % (24 * 3600) === 0) {
    return `${spanSec / (24 * 3600)} days`;
  }
  if (spanSec > 0 && spanSec % 3600 === 0) {
    return `${spanSec / 3600} hours`;
  }
  return 'Allowance';
}

function computeWindowPace(
  w: {
    name: string;
    labelZh?: string;
    usedPercent: number;
    resetsAtMs?: number | null;
    startsAtMs?: number | null;
    spanSec?: number | null;
    unlimited?: boolean;
    display?: string;
  },
  nowMs: number,
  historyCount: number,
): OAuthQuotaWindow {
  const usedPercent = clampPercent(w.usedPercent);
  const remainingPercent = clampPercent(100 - usedPercent);
  if (w.unlimited) {
    return {
      name: w.name,
      labelZh: w.labelZh ?? windowLabelZh(w.spanSec, w.name),
      usedPercent: 0,
      remainingPercent: 100,
      resetsAtMs: w.resetsAtMs ?? null,
      startsAtMs: w.startsAtMs ?? null,
      spanSec: w.spanSec ?? null,
      paceDelta: null,
      elapsedPercent: null,
      forecast: 'on_track',
      unlimited: true,
      ...(w.display ? { display: w.display } : {}),
    };
  }

  let startsAtMs = w.startsAtMs ?? null;
  const resetsAtMs = w.resetsAtMs ?? null;
  const spanSec = w.spanSec ?? null;
  if (startsAtMs === null && resetsAtMs !== null && spanSec && spanSec > 0) {
    startsAtMs = resetsAtMs - spanSec * 1000;
  }

  let elapsedPercent: number | null = null;
  let paceDelta: number | null = null;
  let forecast: OAuthQuotaWindow['forecast'] = 'insufficient';

  if (startsAtMs !== null && resetsAtMs !== null && resetsAtMs > startsAtMs) {
    const rawElapsed = ((nowMs - startsAtMs) / (resetsAtMs - startsAtMs)) * 100;
    elapsedPercent = clampPercent(rawElapsed);
    paceDelta = Math.round(usedPercent - elapsedPercent);
    if (historyCount < 2 && elapsedPercent < 2) {
      forecast = 'insufficient';
    } else if (usedPercent >= 100) {
      forecast = 'will_exhaust';
    } else if (paceDelta <= 0) {
      forecast = 'on_track';
    } else {
      forecast = 'will_exhaust';
    }
  }

  return {
    name: w.name,
    labelZh: w.labelZh ?? windowLabelZh(spanSec, w.name),
    usedPercent,
    remainingPercent,
    resetsAtMs,
    startsAtMs,
    spanSec,
    paceDelta,
    elapsedPercent,
    forecast,
    ...(w.display ? { display: w.display } : {}),
  };
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function formatCreditsLabel(balance: number | null, unlimited: boolean): string | null {
  if (unlimited) return '无限积分';
  if (balance === null || !Number.isFinite(balance) || balance <= 0) return null;
  const rounded = Math.round(balance * 100) / 100;
  return `${rounded.toLocaleString('en-US')} credits`;
}

function copilotPlanLabel(plan?: string | null, sku?: string | null): string | null {
  if (sku === 'free_educational_quota') return 'Education';
  if (sku === 'free_limited_copilot') return 'Free';
  const low = (plan ?? '').trim().toLowerCase();
  const map: Record<string, string> = {
    individual: 'Pro',
    individual_pro: 'Pro',
    pro: 'Pro',
    pro_plus: 'Pro+',
    business: 'Business',
    enterprise: 'Enterprise',
    max: 'Max',
    free: 'Free',
  };
  if (map[low]) return map[low]!;
  return formatPlanTypeLabel(plan);
}

function pickPrimaryWindow(windows: OAuthQuotaWindow[]): OAuthQuotaWindow | null {
  if (windows.length === 0) return null;
  const finite = windows.filter((w) => !w.unlimited);
  if (finite.length === 0) return windows[0]!;
  const sorted = [...finite].sort((a, b) => (b.spanSec ?? 0) - (a.spanSec ?? 0));
  return sorted[0]!;
}

export class OAuthQuotaService {
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly db: HostDatabase,
    private readonly oauthManager: ModelOAuthManager,
    fetchImpl?: FetchLike,
    private readonly magpiePlugins?: MagpiePluginHost,
  ) {
    this.fetchImpl = fetchImpl ?? (globalThis.fetch as FetchLike);
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), QUOTA_FETCH_TIMEOUT_MS);
    timer.unref?.();
    try {
      return await this.fetchImpl(url, { ...init, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private recordSnapshot(
    accountId: string,
    windowName: string,
    usedPercent: number,
    resetsAtMs: number | null,
    spanSec: number | null,
    nowMs: number,
  ): void {
    const last = this.db.db
      .prepare(
        `SELECT used_percent, recorded_at_ms FROM model_oauth_quota_history
         WHERE account_id = ? AND window_name = ?
         ORDER BY recorded_at_ms DESC LIMIT 1`,
      )
      .get(accountId, windowName) as { used_percent: number; recorded_at_ms: number } | undefined;

    const shouldInsert =
      !last ||
      nowMs - Number(last.recorded_at_ms) >= QUOTA_HISTORY_MIN_GAP_MS ||
      Math.abs(usedPercent - Number(last.used_percent)) >= 0.5;

    if (shouldInsert) {
      this.db.db
        .prepare(
          `INSERT INTO model_oauth_quota_history
           (id, account_id, window_name, used_percent, resets_at_ms, span_sec, recorded_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          `qhist_${uuid().slice(0, 16)}`,
          accountId,
          windowName,
          clampPercent(usedPercent),
          resetsAtMs,
          spanSec,
          nowMs,
        );
    }

    // Prune snapshots older than 30 days
    this.db.db
      .prepare('DELETE FROM model_oauth_quota_history WHERE recorded_at_ms < ?')
      .run(nowMs - QUOTA_HISTORY_RETENTION_MS);
  }

  private loadHistory(
    accountId: string,
    window: OAuthQuotaWindow | null,
    range: QuotaHistoryRange = 'cycle',
    nowMs = Date.now(),
  ): OAuthQuotaHistoryPoint[] {
    if (!window) return [];
    let sinceMs = 0;
    if (range === 'cycle' && window.startsAtMs) {
      sinceMs = window.startsAtMs;
    } else if (range === '7d') {
      sinceMs = nowMs - 7 * 24 * 3600 * 1000;
    } else if (range === '30d') {
      sinceMs = nowMs - 30 * 24 * 3600 * 1000;
    } else if (window.spanSec && window.spanSec > 0) {
      sinceMs = nowMs - window.spanSec * 1000;
    } else {
      sinceMs = nowMs - 7 * 24 * 3600 * 1000;
    }

    const rows = this.db.db
      .prepare(
        `SELECT used_percent, recorded_at_ms FROM model_oauth_quota_history
         WHERE account_id = ? AND window_name = ? AND recorded_at_ms >= ?
         ORDER BY recorded_at_ms ASC LIMIT 360`,
      )
      .all(accountId, window.name, sinceMs) as Array<{ used_percent: number; recorded_at_ms: number }>;

    const points: OAuthQuotaHistoryPoint[] = rows.map((r) => {
      const used = clampPercent(Number(r.used_percent));
      return {
        atMs: Number(r.recorded_at_ms),
        usedPercent: used,
        remainingPercent: clampPercent(100 - used),
      };
    });

    return points;
  }

  private mapCachedOrBaseCard(
    row: Record<string, unknown>,
    range: QuotaHistoryRange,
    overrideError?: string | null,
  ): OAuthQuotaCard {
    const nowMs = Date.now();
    const accountId = String(row.id);
    const providerId = String(row.provider_id);
    const oauthProviderId = String(row.oauth_provider_id);
    const policy = safeParseJson<Record<string, unknown>>(row.policy_json, {});
    const cached = safeParseJson<OAuthQuotaCard | null>(row.last_quota_json, null);
    const rawStatus = String(row.status ?? 'connected');
    const expiresAtMs =
      row.expires_at_ms !== null && row.expires_at_ms !== undefined ? Number(row.expires_at_ms) : null;
    let status: OAuthQuotaCard['status'] =
      rawStatus === 'expiring' || rawStatus === 'expired' || rawStatus === 'error'
        ? rawStatus
        : 'connected';
    if ((status === 'connected' || status === 'expiring') && expiresAtMs !== null && expiresAtMs <= nowMs) {
      status = 'expired';
    }

    const providerName = PROVIDER_DISPLAY_NAMES[oauthProviderId] ?? oauthProviderId;
    const isActive = Number(row.is_active ?? 1) !== 0;

    if (cached && Array.isArray(cached.windows)) {
      const primary = pickPrimaryWindow(cached.windows);
      const history = this.loadHistory(accountId, primary, range, nowMs);
      const windows = cached.windows.map((w) => computeWindowPace(w, nowMs, history.length));
      return {
        ...cached,
        accountId,
        providerId,
        oauthProviderId,
        providerName: cached.providerName || providerName,
        accountLabel: String(row.account_label ?? cached.accountLabel ?? ''),
        planType: formatPlanTypeLabel((typeof row.plan_type === 'string' && row.plan_type) || cached.planType || null),
        status,
        isActive,
        windows,
        history,
        policy,
        error: overrideError !== undefined ? overrideError : (cached.error ?? null),
      };
    }

    return {
      accountId,
      providerId,
      oauthProviderId,
      providerName,
      accountLabel: String(row.account_label ?? ''),
      planType: formatPlanTypeLabel(typeof row.plan_type === 'string' ? row.plan_type : null),
      status,
      isActive,
      creditsBalance: null,
      creditsUnlimited: false,
      creditsLabel: null,
      windows: [],
      history: [],
      policy,
      fetchedAtMs: Number(row.last_quota_at_ms ?? row.updated_at_ms ?? nowMs),
      error: overrideError ?? null,
    };
  }

  private persistQuotaResult(
    accountId: string,
    providerId: string,
    card: OAuthQuotaCard,
    planType: string | null,
    nowMs: number,
  ): void {
    const primary = pickPrimaryWindow(card.windows);
    for (const w of card.windows) {
      if (!w.unlimited) {
        this.recordSnapshot(accountId, w.name, w.usedPercent, w.resetsAtMs ?? null, w.spanSec ?? null, nowMs);
      }
    }
    const storedCard: OAuthQuotaCard = {
      ...card,
      history: this.loadHistory(accountId, primary, 'cycle', nowMs),
      fetchedAtMs: nowMs,
    };

    this.db.db
      .prepare(
        `UPDATE model_oauth_accounts
         SET last_quota_json = ?, last_quota_at_ms = ?, plan_type = COALESCE(?, plan_type), updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(JSON.stringify(storedCard), nowMs, planType, nowMs, accountId);

    if (planType) {
      this.db.mutateModelConfig((cfg) => {
        for (const p of cfg.providers) {
          if (p.id === providerId && p.oauthAccountId === accountId) {
            p.planType = planType;
          }
        }
        return { config: cfg };
      });
    }
  }

  async fetchAndRecordQuota(
    accountId: string,
    opts: { force?: boolean; range?: QuotaHistoryRange } = {},
  ): Promise<OAuthQuotaCard> {
    const range = opts.range ?? 'cycle';
    const row = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts WHERE id = ?')
      .get(accountId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error(`OAuth account not found: ${accountId}`);
    }

    const nowMs = Date.now();
    const lastAt = Number(row.last_quota_at_ms ?? 0);
    if (!opts.force && row.last_quota_json && lastAt > 0 && nowMs - lastAt < QUOTA_CACHE_TTL_MS) {
      return this.mapCachedOrBaseCard(row, range);
    }

    const oauthProviderId = String(row.oauth_provider_id);
    const providerId = String(row.provider_id);
    const accountLabel = String(row.account_label ?? '');
    const isMagpieProvider = oauthProviderId.startsWith('magpie:');
    const providerName = isMagpieProvider
      ? this.magpiePlugins?.getProviderDisplayName(oauthProviderId.slice('magpie:'.length)) ??
        oauthProviderId.slice('magpie:'.length)
      : PROVIDER_DISPLAY_NAMES[oauthProviderId] ?? oauthProviderId;
    const isActive = Number(row.is_active ?? 1) !== 0;
    const policy = safeParseJson<Record<string, unknown>>(row.policy_json, {});

    if (
      !['openai-codex', 'anthropic-claude', 'github-copilot', 'cursor'].includes(oauthProviderId) &&
      !(isMagpieProvider && this.magpiePlugins)
    ) {
      const card = this.mapCachedOrBaseCard(row, range, null);
      this.db.db
        .prepare('UPDATE model_oauth_accounts SET last_quota_at_ms = ? WHERE id = ?')
        .run(nowMs, accountId);
      return { ...card, fetchedAtMs: nowMs };
    }

    try {
      let planType: string | null = typeof row.plan_type === 'string' ? row.plan_type : null;
      let creditsBalance: number | null = null;
      let creditsUnlimited = false;
      let rawWindows: Array<{
        name: string;
        labelZh?: string;
        usedPercent: number;
        resetsAtMs?: number | null;
        startsAtMs?: number | null;
        spanSec?: number | null;
        unlimited?: boolean;
        display?: string;
      }> = [];

      if (oauthProviderId === 'openai-codex') {
        const meta = await this.oauthManager.resolveAccessTokenWithMeta(accountId);
        const acctId = meta.chatgptAccountId || extractChatGptAccountIdFromToken(meta.token);
        const resp = await this.fetchWithTimeout('https://chatgpt.com/backend-api/wham/usage', {
          method: 'GET',
          headers: buildCodexOAuthHeaders(meta.token, acctId),
        });
        if (!resp.ok) {
          throw new Error(`ChatGPT usage HTTP ${resp.status}`);
        }
        const data = (await resp.json()) as {
          plan_type?: string;
          credits?: { has_credits?: boolean; unlimited?: boolean; balance?: string | number };
          rate_limit?: {
            primary_window?: { used_percent?: number; limit_window_seconds?: number; reset_at?: number; reset_after_seconds?: number };
            secondary_window?: { used_percent?: number; limit_window_seconds?: number; reset_at?: number; reset_after_seconds?: number };
          };
        };
        if (typeof data.plan_type === 'string' && data.plan_type.trim()) {
          planType = formatPlanTypeLabel(data.plan_type);
        }
        if (data.credits) {
          creditsUnlimited = Boolean(data.credits.unlimited);
          if (data.credits.has_credits && !creditsUnlimited && data.credits.balance !== undefined) {
            const parsedBal = Number(String(data.credits.balance).trim());
            if (Number.isFinite(parsedBal)) creditsBalance = parsedBal;
          }
        }
        const addCodexWin = (
          w?: { used_percent?: number; limit_window_seconds?: number; reset_at?: number; reset_after_seconds?: number } | null,
        ) => {
          if (!w || typeof w.used_percent !== 'number') return;
          const spanSec = typeof w.limit_window_seconds === 'number' && w.limit_window_seconds > 0 ? w.limit_window_seconds : null;
          const resetsAtMs =
            typeof w.reset_at === 'number' && w.reset_at > 0
              ? w.reset_at * 1000
              : typeof w.reset_after_seconds === 'number' && w.reset_after_seconds > 0
                ? nowMs + w.reset_after_seconds * 1000
                : null;
          const name = spanSec ? durationWindowName(spanSec) : 'Allowance';
          rawWindows.push({
            name,
            labelZh: windowLabelZh(spanSec, name),
            usedPercent: w.used_percent,
            resetsAtMs,
            spanSec,
          });
        };
        addCodexWin(data.rate_limit?.primary_window);
        addCodexWin(data.rate_limit?.secondary_window);
      } else if (oauthProviderId === 'anthropic-claude') {
        const meta = await this.oauthManager.resolveAccessTokenWithMeta(accountId);
        const resp = await this.fetchWithTimeout('https://api.anthropic.com/api/oauth/usage', {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${meta.token}`,
            'anthropic-beta': 'oauth-2025-04-20',
            Accept: 'application/json',
          },
        });
        if (!resp.ok) {
          throw new Error(`Claude usage HTTP ${resp.status}`);
        }
        const data = (await resp.json()) as Record<
          string,
          { utilization?: number; resets_at?: string | null } | null | undefined
        >;
        const specs: Array<{ key: string; name: string; labelZh: string; spanSec: number }> = [
          { key: 'five_hour', name: '5 hours', labelZh: '5 小时', spanSec: 5 * 3600 },
          { key: 'seven_day', name: '7 days', labelZh: '7 天', spanSec: 7 * 24 * 3600 },
          { key: 'seven_day_opus', name: '7 days · Opus', labelZh: '7 天 · Opus', spanSec: 7 * 24 * 3600 },
          { key: 'seven_day_sonnet', name: '7 days · Sonnet', labelZh: '7 天 · Sonnet', spanSec: 7 * 24 * 3600 },
        ];
        for (const spec of specs) {
          const entry = data[spec.key];
          if (!entry || typeof entry.utilization !== 'number') continue;
          const resetsAtMs =
            typeof entry.resets_at === 'string' && entry.resets_at.trim()
              ? Date.parse(entry.resets_at)
              : null;
          rawWindows.push({
            name: spec.name,
            labelZh: spec.labelZh,
            usedPercent: entry.utilization,
            resetsAtMs: resetsAtMs && Number.isFinite(resetsAtMs) ? resetsAtMs : null,
            spanSec: spec.spanSec,
          });
        }
      } else if (oauthProviderId === 'github-copilot') {
        const ghToken = this.oauthManager.getRawGitHubTokenForAccount(accountId);
        if (!ghToken) throw new Error('Missing GitHub token for Copilot quota');
        const resp = await this.fetchWithTimeout('https://api.github.com/copilot_internal/user', {
          method: 'GET',
          headers: {
            Authorization: `token ${ghToken}`,
            Accept: 'application/json',
            'Editor-Version': 'vscode/1.99.3',
            'Editor-Plugin-Version': 'copilot-chat/0.26.7',
            'User-Agent': 'GitHubCopilotChat/0.26.7',
          },
        });
        if (!resp.ok) {
          throw new Error(`Copilot usage HTTP ${resp.status}`);
        }
        const data = (await resp.json()) as {
          copilot_plan?: string;
          access_type_sku?: string;
          quota_reset_date_utc?: string;
          quota_snapshots?: Record<
            string,
            {
              unlimited?: boolean;
              entitlement?: number | string;
              quota_remaining?: number | string;
              percent_remaining?: number;
              quota_reset_at?: number | string;
            }
          >;
        };
        planType = copilotPlanLabel(data.copilot_plan, data.access_type_sku) ?? planType;
        const resetUtcMs =
          typeof data.quota_reset_date_utc === 'string' && data.quota_reset_date_utc.trim()
            ? Date.parse(data.quota_reset_date_utc)
            : null;
        const snaps = data.quota_snapshots ?? {};
        for (const [key, label] of [
          ['premium_interactions', 'Premium Requests'],
          ['chat', 'Chat'],
        ] as const) {
          const s = snaps[key];
          if (!s) continue;
          if (s.unlimited) {
            rawWindows.push({
              name: label,
              labelZh: key === 'premium_interactions' ? '高级请求' : '对话',
              usedPercent: 0,
              unlimited: true,
              display: 'Unlimited',
            });
            continue;
          }
          const pctRem = typeof s.percent_remaining === 'number' ? s.percent_remaining : null;
          const ent = Number(s.entitlement);
          const rem = Number(s.quota_remaining);
          const usedPct =
            pctRem !== null
              ? 100 - pctRem
              : Number.isFinite(ent) && ent > 0 && Number.isFinite(rem)
                ? ((ent - rem) / ent) * 100
                : 0;
          const snapResetMs =
            s.quota_reset_at !== undefined && Number.isFinite(Number(s.quota_reset_at))
              ? Number(s.quota_reset_at) * 1000
              : resetUtcMs && Number.isFinite(resetUtcMs)
                ? resetUtcMs
                : null;
          rawWindows.push({
            name: label,
            labelZh: key === 'premium_interactions' ? '高级请求' : '对话',
            usedPercent: usedPct,
            resetsAtMs: snapResetMs,
            spanSec: 30 * 24 * 3600,
            ...(Number.isFinite(ent) && ent > 0 && Number.isFinite(rem)
              ? { display: `${Math.max(0, Math.round(ent - rem))} / ${Math.round(ent)}` }
              : {}),
          });
        }
      } else if (oauthProviderId === 'cursor') {
        const meta = await this.oauthManager.resolveAccessTokenWithMeta(accountId);
        const { config } = this.db.getModelConfigRow();
        const modelIds = config.profiles
          .filter((p) => p.providerId === providerId)
          .map((p) => p.model);
        const cursorUsage = await fetchCursorUsage(
          meta.token,
          modelIds,
          this.fetchImpl !== globalThis.fetch ? this.fetchImpl : undefined,
        );
        if (cursorUsage.planType) planType = cursorUsage.planType;
        if (cursorUsage.windows.length > 0) {
          rawWindows.push(...cursorUsage.windows);
        }
        if (cursorUsage.error && cursorUsage.windows.length === 0) {
          throw new Error(cursorUsage.error);
        }
      } else if (isMagpieProvider && this.magpiePlugins) {
        const mpId = oauthProviderId.slice('magpie:'.length);
        const mpUsage = await this.magpiePlugins.fetchUsage(mpId, accountId);
        if (mpUsage.planType) planType = mpUsage.planType;
        if (typeof mpUsage.creditsBalance === 'number') creditsBalance = mpUsage.creditsBalance;
        if (mpUsage.windows.length > 0) {
          rawWindows.push(...mpUsage.windows);
        }
        if (mpUsage.error && mpUsage.windows.length === 0) {
          throw new Error(mpUsage.error);
        }
      }

      const prelimWindows = rawWindows.map((w) => computeWindowPace(w, nowMs, 0));
      const primary = pickPrimaryWindow(prelimWindows);
      if (primary && !primary.unlimited) {
        this.recordSnapshot(
          accountId,
          primary.name,
          primary.usedPercent,
          primary.resetsAtMs ?? null,
          primary.spanSec ?? null,
          nowMs,
        );
      }
      const history = this.loadHistory(accountId, primary, range, nowMs);
      const finalWindows = rawWindows.map((w) => computeWindowPace(w, nowMs, history.length));

      const card: OAuthQuotaCard = {
        accountId,
        providerId,
        oauthProviderId,
        providerName,
        accountLabel,
        planType,
        status: 'connected',
        isActive,
        creditsBalance,
        creditsUnlimited,
        creditsLabel: formatCreditsLabel(creditsBalance, creditsUnlimited),
        windows: finalWindows,
        history,
        policy,
        fetchedAtMs: nowMs,
        error: null,
      };

      this.persistQuotaResult(accountId, providerId, card, planType, nowMs);
      return {
        ...card,
        history: this.loadHistory(accountId, pickPrimaryWindow(finalWindows), range, nowMs),
      };
    } catch (err) {
      const safeErr = sanitizeOAuthErrorMessage(err);
      return this.mapCachedOrBaseCard(row, range, safeErr);
    }
  }

  async listAllQuotaCards(
    opts: { refresh?: boolean; range?: QuotaHistoryRange } = {},
  ): Promise<OAuthQuotaCard[]> {
    const range = opts.range ?? 'cycle';
    const rows = this.db.db
      .prepare('SELECT * FROM model_oauth_accounts ORDER BY provider_id ASC, is_active DESC, created_at_ms ASC')
      .all() as Array<Record<string, unknown>>;

    if (rows.length === 0) return [];
    if (!opts.refresh) {
      return rows.map((row) => this.mapCachedOrBaseCard(row, range));
    }

    // Refresh with bounded concurrency 4
    const results: OAuthQuotaCard[] = new Array(rows.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(4, rows.length) }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= rows.length) break;
        const row = rows[idx]!;
        results[idx] = await this.fetchAndRecordQuota(String(row.id), { force: true, range });
      }
    });
    await Promise.all(workers);
    return results;
  }
}
