/**
 * Dual-channel provider retry & backoff policy for transient 429 rate limits,
 * 502/503/504/529 overloads, and network disconnects.
 *
 * - `interactive`: fails over fast when fallback exists; caps single-model Retry-After at 3s.
 * - `background`: retries patiently for cron/heartbeat/subagent/goal loops honoring Retry-After up to 30s.
 *
 * Uses exponential backoff with equal jitter to prevent thundering herds.
 */

export type RetryBudgetMode = 'interactive' | 'background';

export const INTERACTIVE_MAX_RETRY_AFTER_MS = 3_000;
export const BACKGROUND_MAX_RETRY_AFTER_MS = 30_000;
export const DEFAULT_MAX_RETRY_AFTER_MS = BACKGROUND_MAX_RETRY_AFTER_MS;
export const DEFAULT_BASE_BACKOFF_MS = 500;
export const DEFAULT_MAX_BACKOFF_MS = 12_000;

const BACKGROUND_SCENARIOS = new Set([
  'cron',
  'heartbeat',
  'proactive',
  'background',
  'subagent',
  'goal',
]);

export function resolveRetryBudget(
  scenario?: string,
  explicit?: RetryBudgetMode,
): RetryBudgetMode {
  if (explicit === 'interactive' || explicit === 'background') return explicit;
  if (scenario && BACKGROUND_SCENARIOS.has(scenario.toLowerCase())) return 'background';
  return 'interactive';
}

export function resolveMaxRetryAfterMs(budget: RetryBudgetMode = 'background'): number {
  const raw = Number(process.env.ROKBOT_LLM_MAX_RETRY_AFTER_MS);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.max(500, Math.min(120_000, Math.floor(raw)));
  }
  return budget === 'interactive'
    ? INTERACTIVE_MAX_RETRY_AFTER_MS
    : BACKGROUND_MAX_RETRY_AFTER_MS;
}

export function resolveMaxTransientRetries(budget: RetryBudgetMode): number {
  return budget === 'interactive' ? 1 : 3;
}

export function isRetryableRateLimitOrOverload(params: {
  status: number | null;
  code?: string;
  retryable: boolean;
  isQuotaErr: boolean;
}): boolean {
  if (params.isQuotaErr) return false;
  if (!params.retryable) return false;
  const s = params.status;
  if (s === 429 || s === 502 || s === 503 || s === 504 || s === 529) return true;
  if (params.code === 'overloaded_error' || params.code === 'rate_limit_error') return true;
  return false;
}

export function computeRetryBackoffMs(params: {
  attempt: number;
  baseMs?: number;
  maxMs?: number;
  retryAfterMs?: number;
  maxRetryAfterMs?: number;
  budget?: RetryBudgetMode;
  randomFn?: () => number;
}): number {
  const maxRetryAfter = params.maxRetryAfterMs ?? resolveMaxRetryAfterMs(params.budget ?? 'background');
  if (
    params.retryAfterMs !== undefined &&
    Number.isFinite(params.retryAfterMs) &&
    params.retryAfterMs > 0
  ) {
    return Math.min(Math.round(params.retryAfterMs), maxRetryAfter);
  }
  const baseMs = Math.max(10, params.baseMs ?? DEFAULT_BASE_BACKOFF_MS);
  const maxMs = Math.max(baseMs, params.maxMs ?? DEFAULT_MAX_BACKOFF_MS);
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, params.attempt));
  const rand = params.randomFn ? params.randomFn() : Math.random();
  // Equal jitter: [exp/2, exp] avoids zero-delay tight loops while spreading retries.
  return Math.max(10, Math.round(exp * (0.5 + 0.5 * Math.max(0, Math.min(1, rand)))));
}
