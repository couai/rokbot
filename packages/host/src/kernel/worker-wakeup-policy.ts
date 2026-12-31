import type { SendToUserReason, WorkerOutcomeReason } from '@rokbot/protocol';

export type { SendToUserReason, WorkerOutcomeReason };

export const WORKER_OUTCOME_REASONS = ['done', 'need_decision', 'failed'] as const satisfies readonly WorkerOutcomeReason[];
export const SEND_TO_USER_REASONS = ['done', 'need_decision', 'failed', 'progress'] as const satisfies readonly SendToUserReason[];

const SEND_TO_USER_REASON_SET: ReadonlySet<string> = new Set(SEND_TO_USER_REASONS);
const WORKER_STATUS_MARKER_RE = /<<STATUS:\s*(done|need_decision|failed)\s*>>/gi;

/** Heuristic safeguard for workers that request confirmation/approval without emitting need_decision. */
const NEED_DECISION_HEURISTIC_RE =
  /(?:需要(?:您|你)?(?:确认|决定|选择|批准|授权)|等待(?:您|你)?(?:确认|决定|批准)|请(?:您|你)?(?:确认|批准|决定|选择)|please\s+(?:confirm|approve|decide|choose)|awaiting\s+(?:your\s+)?(?:decision|confirmation|approval)|needs?\s+(?:your\s+)?(?:decision|confirmation|approval)|blocked\s+on\s+(?:user|your)\s+(?:decision|input|approval))/i;

const UNABLE_TO_CONTINUE_RE = /无法继续/;

/** Validate optional SendToUser.reason against the whitelist; invalid values are silently ignored. */
export function parseSendToUserReason(raw: unknown): SendToUserReason | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  return SEND_TO_USER_REASON_SET.has(normalized) ? (normalized as SendToUserReason) : undefined;
}

/** Extract the final `<<STATUS: ...>>` marker from worker text and return marker-free text. */
export function parseWorkerStatusMarker(text: string): {
  hint?: WorkerOutcomeReason;
  cleanedText: string;
} {
  const raw = String(text ?? '');
  let lastHint: WorkerOutcomeReason | undefined;
  WORKER_STATUS_MARKER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WORKER_STATUS_MARKER_RE.exec(raw)) !== null) {
    const val = match[1]?.toLowerCase();
    if (val === 'done' || val === 'need_decision' || val === 'failed') {
      lastHint = val;
    }
  }
  if (!lastHint) {
    return { cleanedText: raw };
  }
  const cleanedText = raw
    .replace(WORKER_STATUS_MARKER_RE, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { hint: lastHint, cleanedText };
}

export function hasNeedDecisionHeuristic(text: string): boolean {
  return NEED_DECISION_HEURISTIC_RE.test(String(text ?? ''));
}

/** Resolve unified worker outcome hint (`error` always -> `failed`; pending-decision phrasing upgrades `done` -> `need_decision`). */
export function resolveWorkerOutcomeStatusHint(params: {
  outcomeStatus: 'done' | 'error' | 'aborted';
  resultText: string;
  explicitHint?: WorkerOutcomeReason;
}): WorkerOutcomeReason | undefined {
  if (params.outcomeStatus === 'aborted') return undefined;
  if (params.outcomeStatus === 'error') return 'failed';
  const parsed = parseWorkerStatusMarker(params.resultText);
  const baseHint = params.explicitHint ?? parsed.hint;
  if (baseHint === 'failed') return 'failed';
  if (baseHint === 'need_decision') return 'need_decision';
  const textToScan = parsed.cleanedText || params.resultText;
  if (hasNeedDecisionHeuristic(textToScan)) {
    return 'need_decision';
  }
  if (baseHint !== 'done' && UNABLE_TO_CONTINUE_RE.test(textToScan)) {
    return 'need_decision';
  }
  return baseHint;
}

/**
 * Determine whether a settled background worker should wake the parent Bot.
 * Explicit `done` stays quiet (activity-inbox only) unless the user is waiting for the report.
 */
export function shouldWakeParentForWorker(params: {
  statusHint?: WorkerOutcomeReason;
  requireParentReport?: boolean;
  notifyOnComplete?: boolean;
  peerDelegation?: unknown;
}): boolean {
  if (params.peerDelegation) return true;
  if (params.requireParentReport || params.notifyOnComplete) return true;
  if (params.statusHint === 'done') return false;
  return true;
}

export interface WorkerWakeupDeferParams {
  items: ReadonlyArray<{ statusHint?: WorkerOutcomeReason }>;
  hasActiveTurn: boolean;
  lastUserMessageAtMs: number;
  nowMs: number;
  activeChatWindowMs: number;
  postReplyQuietMs?: number;
  lastIdleAtMs?: number;
  peerDelegation?: boolean;
}

/**
 * Resolve whether a parent wakeup should wait and why:
 * - `'active_turn'` when a turn is currently running
 * - `'quiet_window'` with remaining quiet duration when idle within `postReplyQuietMs`
 */
export function resolveWorkerWakeupDeferral(
  params: WorkerWakeupDeferParams,
): { reason: 'active_turn' } | { reason: 'quiet_window'; remainingMs: number } | null {
  if (params.peerDelegation) return null;
  if (params.items.some((item) => item.statusHint === 'failed')) return null;
  const userRecentlyActive =
    params.activeChatWindowMs > 0 &&
    params.lastUserMessageAtMs > 0 &&
    params.nowMs - params.lastUserMessageAtMs < params.activeChatWindowMs;
  if (!userRecentlyActive) return null;
  if (params.hasActiveTurn) return { reason: 'active_turn' };
  const quietMs = params.postReplyQuietMs ?? 0;
  if (quietMs > 0) {
    const referenceMs = Math.max(params.lastIdleAtMs ?? 0, params.lastUserMessageAtMs);
    const elapsed = params.nowMs - referenceMs;
    if (referenceMs > 0 && elapsed < quietMs) {
      return { reason: 'quiet_window', remainingMs: Math.max(1, quietMs - elapsed) };
    }
  }
  return null;
}

/**
 * Decide whether a parent wakeup should wait for conversation idle instead of interrupting active chat.
 * `failed` wakes always bypass deferral so errors surface promptly.
 */
export function shouldDeferWorkerWakeup(params: WorkerWakeupDeferParams): boolean {
  return resolveWorkerWakeupDeferral(params) !== null;
}
