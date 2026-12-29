/**
 * Trimmed port of `@anysphere/agent` `state.js`, `abstract-user-message-action-handler.js`,
 * and `grok-bot-harness/src/runner/turn-settle.ts` (from `7891cb0`) with `f998b54` deltas
 * (`isContinued`, `transientRetryKinds`).
 *
 * Centralizes per-turn step budgeting, length-truncation continuation (capped at 1 per step
 * so Claude models never see repeated partial assistant prefill), empty-response retries,
 * abandoned-step tracking, loop nudge escalation, and normalized turn settlement outcomes.
 */

export const DEFAULT_MAX_STEPS = 64;
export const MAX_CONFIGURABLE_STEPS = 500;
/**
 * One continuation per step: each truncated attempt remains in history, so a second retry
 * could end with a partial assistant reply that current Claude models reject as prefill.
 */
export const MAX_OUTPUT_TOKEN_RETRIES_PER_STEP = 1;
export const MAX_EMPTY_RESPONSE_RETRIES_PER_TURN = 2;
export const MAX_LOOP_NUDGES_PER_TURN = 2;
export const MAX_UNOFFERED_TOOL_RETRIES_PER_TURN = 2;
export const MAX_STEP_DECODE_RETRIES_PER_STEP = 1;
export const MAX_MID_STREAM_RETRIES_PER_STEP = 2;
export const MAX_MID_STREAM_RETRIES_PER_TURN = 4;

export class UnofferedToolCallsError extends Error {
  readonly toolNames: string[];
  readonly availableToolNames: string[];
  readonly limit: number;

  constructor(toolNames: string[], availableToolNames: string[], limit = MAX_UNOFFERED_TOOL_RETRIES_PER_TURN) {
    super(
      `Model called unoffered tool(s): ${toolNames.join(', ')} (exceeded ${limit} recovery attempts per turn)`,
    );
    this.name = 'UnofferedToolCallsError';
    this.toolNames = toolNames;
    this.availableToolNames = availableToolNames;
    this.limit = limit;
  }
}

export class StepRetriesExhaustedError extends Error {
  readonly reason: string;
  readonly isStepRetriesExhausted = true;

  constructor(reason: string, options?: ErrorOptions) {
    super('Failed to run step, exceeded max retries', options);
    this.name = 'StepRetriesExhaustedError';
    this.reason = reason;
  }
}

const TRANSIENT_PROVIDER_DECODE_RE =
  /\b(?:output[_ ]?decode|provider[_ ]?decode|failed to decode|decode error|decoder error|malformed (?:json|tool|function)|invalid (?:json|tool[_ ]?call|function[_ ]?call)|json[_ ]?parse|unexpected end of json|unterminated string|model produced invalid|invalid arguments json|tool call arguments|constrained decoding|sampling failed|corrupt(?:ed)? stream|truncated sse|invalid sse)\b/i;

const TRANSIENT_STREAM_DISCONNECT_RE =
  /(?:^Stream error:|^Network error:|Stream idle timeout|\b(?:terminated|ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|premature close|network socket disconnected)\b)/i;

const NON_RETRYABLE_STATUS_CODES = new Set([401, 403, 404, 413, 429]);

/**
 * Detect transient mid-stream network/socket interruptions (e.g. `Stream error: terminated (read ECONNRESET)`
 * or stream idle timeout) that are safe to resume/retry within the bounded per-step/turn budget.
 */
export function isTransientStreamDisconnectError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof Error && err.name === 'AbortError') return false;
  const rec = typeof err === 'object'
    ? (err as { status?: unknown; code?: unknown; retryable?: unknown; message?: unknown })
    : null;
  const status = typeof rec?.status === 'number' ? rec.status : null;
  const retryable = rec?.retryable === true;
  const code = typeof rec?.code === 'string' ? rec.code : '';
  const message = err instanceof Error ? err.message : String(rec?.message ?? err);

  if (code === 'quota_exhausted' || code === 'context_length_exceeded' || code === 'invalid_api_key') {
    return false;
  }
  if (status === 504 && retryable && /Stream idle timeout/i.test(message)) {
    return true;
  }
  if (status !== null) {
    if (NON_RETRYABLE_STATUS_CODES.has(status)) return false;
    return false;
  }
  return TRANSIENT_STREAM_DISCONNECT_RE.test(message) || TRANSIENT_STREAM_DISCONNECT_RE.test(code);
}

/**
 * Format raw internal errors (especially mid-stream network resets / timeouts) into clear
 * user-facing text while preserving unrelated domain/validation error messages.
 */
export function formatUserFacingTurnError(err: unknown, promptText = ''): string {
  const raw = (err instanceof Error ? err.message : String(err)).replace(/^Error:\s*/i, '').trim() || 'Request failed';
  const isZh = /[\u4e00-\u9fff]/.test(promptText);
  if (/Stream idle timeout/i.test(raw)) {
    return isZh
      ? '网络连接超时，已自动重试仍未恢复，请点击重试或发送「继续」。'
      : 'Stream idle timeout: connection timed out before completion. Please retry or send "Continue".';
  }
  if (isTransientStreamDisconnectError(err) || /^(?:Stream error|Network error):/i.test(raw)) {
    return isZh
      ? '网络连接中断，已自动重试仍未恢复，请点击重试或发送「继续」。'
      : 'Stream error: network connection reset before completion. Please retry or send "Continue".';
  }
  return raw;
}

/**
 * Detect transient provider output-decode / malformed-JSON stream failures that are safe
 * to retry once before any visible output or tool execution has occurred.
 */
export function isTransientProviderDecodeError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return false;
  }
  if (err instanceof SyntaxError) return true;
  const rec = typeof err === 'object' ? (err as { status?: unknown; code?: unknown; message?: unknown }) : null;
  const status = typeof rec?.status === 'number' ? rec.status : null;
  if (status !== null && NON_RETRYABLE_STATUS_CODES.has(status)) return false;
  const code = typeof rec?.code === 'string' ? rec.code : '';
  if (code === 'quota_exhausted' || code === 'context_length_exceeded' || code === 'invalid_api_key') {
    return false;
  }
  const message = err instanceof Error ? err.message : String(rec?.message ?? err);
  if (/\b(?:quota|rate.?limit|unauthorized|forbidden|api.?key|context.?length|token.?limit)\b/i.test(message)) {
    return false;
  }
  return TRANSIENT_PROVIDER_DECODE_RE.test(message) || TRANSIENT_PROVIDER_DECODE_RE.test(code);
}

/**
 * Build a `<system_reminder>` guiding the model back to offered tools after it hallucinated
 * one or more tool names that were not provided in the current step's tool list.
 */
export function createUnofferedToolCallsReminder(
  unofferedNames: string[],
  offeredNames: string[],
): { role: 'user'; content: string } {
  const uniqueUnoffered = [...new Set(unofferedNames.filter(Boolean))];
  const uniqueOffered = [...new Set(offeredNames.filter(Boolean))];
  const offeredPreview =
    uniqueOffered.length > 0
      ? uniqueOffered.slice(0, 60).join(', ') + (uniqueOffered.length > 60 ? `, ... (${uniqueOffered.length} total)` : '')
      : '(none)';
  return {
    role: 'user',
    content:
      `<system_reminder>You called tool(s) that were not offered in this turn: ${uniqueUnoffered.join(', ')}. ` +
      `Only call tools from the available list: ${offeredPreview}. ` +
      `Please continue using only available tools or answer the user directly.</system_reminder>`,
  };
}

export const LENGTH_CONTINUATION_PROMPT =
  '<system_reminder>Your response was cut off because it exceeded the output token limit. ' +
  'Please break your work into smaller pieces. Continue from where you left off.</system_reminder>';

export const LENGTH_REASONING_TRUNCATION_PROMPT =
  '<system_reminder>Your previous step hit the output token limit during internal reasoning before producing any user-visible reply. ' +
  'Do NOT continue mid-thought and do NOT output internal thinking or fragments. ' +
  'Immediately deliver a concise, direct final answer to the user.</system_reminder>';

export const STREAM_INTERRUPTION_CONTINUATION_PROMPT =
  '<system_reminder>Your previous response was interrupted mid-stream by a temporary network disconnect right after the partial assistant message above. ' +
  'Continue seamlessly from the exact point where it stopped. Do NOT repeat any text already written and do NOT restart from the beginning.</system_reminder>';

export const EMPTY_RESPONSE_NUDGE_PROMPT =
  '<system_reminder>Please continue. Respond to the user or make tool calls.</system_reminder>';

export const DEFERRED_TOOL_EMPTY_RESPONSE_NUDGE_PROMPT =
  '<system_reminder>No reply or tool call arrived. Reply directly or use the offered tools. ' +
  'Use `ToolSearch` only for a needed tool in the on-demand catalog.</system_reminder>';

/**
 * Dual-brain frontdesk empty-response recovery prompt. Strict gateways that silently strip
 * unoffered tool_calls return an empty body; explicitly restate the frontdesk tool boundary
 * and route terminal/file/desktop/browser/system tasks through DispatchWorkerTask.
 */
export function createFrontdeskEmptyResponseNudgePrompt(offeredToolNames: readonly string[]): string {
  const unique = [...new Set(offeredToolNames.filter((n) => typeof n === 'string' && n.trim()))].sort();
  const preview =
    unique.length > 0
      ? unique.slice(0, 40).join(', ') + (unique.length > 40 ? `, ... (${unique.length} total)` : '')
      : '(none)';
  return (
    '<system_reminder>Your previous step produced no visible reply and no valid tool call ' +
    '(you may have tried a tool that is not offered in dual-brain frontdesk mode and got filtered by the gateway). ' +
    `Only call tools from the currently available list: ${preview}. ` +
    'For terminal, shell, file/code, desktop, browser, or system investigation tasks, in the SAME reply write one brief natural first-person opening sentence ' +
    'and call `DispatchWorkerTask` with `background: true`. ' +
    'If no tool is needed, reply directly to the user with a concise answer.</system_reminder>'
  );
}

export function createStepBudgetWarningReminder(remainingSteps: number, maxSteps: number): string {
  const remaining = Math.max(1, Math.floor(remainingSteps));
  return (
    `<system_reminder>Step budget warning: only ${remaining} tool step(s) remain in this turn (limit ${maxSteps}). ` +
    'Start converging now, avoid starting new long-running work, and be ready to report clear progress and results to the user.</system_reminder>'
  );
}

export function createMaxStepsWrapUpPrompt(maxSteps: number): string {
  return (
    `<system_reminder>You have reached the maximum tool-step limit for this turn (${maxSteps} steps). ` +
    'No further tool calls are available in this turn. Based on the information already gathered, immediately write a clear, concise wrap-up for the user: ' +
    'summarize progress so far, confirmed results, any remaining work or blockers, and concrete next steps. ' +
    'Do not claim work was completed unless it was verified.</system_reminder>'
  );
}

export function createMaxStepsFallbackNotice(maxSteps: number): string {
  return (
    `I reached the maximum number of tool steps for this turn (${maxSteps}) before I could finish the wrap-up summary. ` +
    'The requested task is not fully finished yet. Please reply to continue and I will pick up from where I left off.'
  );
}

export function createSubagentMaxStepsFallbackText(maxSteps: number): string {
  return (
    `Subagent stopped after reaching the maximum step limit (${maxSteps} steps) before it could produce a final summary. ` +
    'The task may be incomplete; review the partial progress or re-run with a narrower scope.'
  );
}

export function resolveMaxSteps(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ROKBOT_MAX_STEPS;
  if (!raw) return DEFAULT_MAX_STEPS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_MAX_STEPS;
  return Math.min(MAX_CONFIGURABLE_STEPS, parsed);
}

export type TurnSettleStatus =
  | 'completed'
  | 'paused'
  | 'interrupted'
  | 'loop_stopped'
  | 'max_steps'
  | 'error';

export interface TurnSettleOutcome {
  status: TurnSettleStatus;
  stepsExecuted: number;
  isContinued: boolean;
  loopDetected: boolean;
  abandonedSteps: number;
  transientRetryKinds: string[];
}

export class TurnStateHandle {
  stepIndex = 0;
  readonly maxSteps: number;
  outputTokenRetriesThisStep = 0;
  providerDecodeRetriesThisStep = 0;
  midStreamRetriesThisStep = 0;
  midStreamRetriesThisTurn = 0;
  emptyResponseRetries = 0;
  unofferedToolRetriesThisTurn = 0;
  loopNudgesInjected = 0;
  abandonedSteps = 0;
  isContinued = false;
  loopDetected = false;
  hadToolWork = false;
  readonly transientRetryKinds: string[] = [];

  constructor(opts: { maxSteps?: number } = {}) {
    const requested = opts.maxSteps ?? DEFAULT_MAX_STEPS;
    this.maxSteps = Math.max(1, Math.min(MAX_CONFIGURABLE_STEPS, requested));
  }

  canRetryLengthTruncation(stopReason: string | undefined, hasToolCalls: boolean): boolean {
    if (hasToolCalls) return false;
    if (stopReason !== 'length') return false;
    return this.outputTokenRetriesThisStep < MAX_OUTPUT_TOKEN_RETRIES_PER_STEP;
  }

  recordLengthContinuation(): void {
    this.outputTokenRetriesThisStep += 1;
    this.isContinued = true;
    this.transientRetryKinds.push('output_tokens_limit');
  }

  canRetryEmptyResponse(
    text: string,
    hasToolCalls: boolean,
    stopReason: string | undefined,
    aborted: boolean,
  ): boolean {
    if (aborted || hasToolCalls) return false;
    if (stopReason === 'error' || stopReason === 'cancelled') return false;
    if (text.trim().length > 0) return false;
    return this.emptyResponseRetries < MAX_EMPTY_RESPONSE_RETRIES_PER_TURN;
  }

  recordEmptyResponseRetry(): void {
    this.emptyResponseRetries += 1;
    this.transientRetryKinds.push('empty_response');
  }

  canRetryProviderDecode(err: unknown): boolean {
    if (this.providerDecodeRetriesThisStep >= MAX_STEP_DECODE_RETRIES_PER_STEP) return false;
    return isTransientProviderDecodeError(err);
  }

  recordProviderDecodeRetry(): void {
    this.providerDecodeRetriesThisStep += 1;
    this.transientRetryKinds.push('provider_decode');
  }

  canRetryMidStreamDisconnect(err: unknown): boolean {
    if (this.midStreamRetriesThisStep >= MAX_MID_STREAM_RETRIES_PER_STEP) return false;
    if (this.midStreamRetriesThisTurn >= MAX_MID_STREAM_RETRIES_PER_TURN) return false;
    return isTransientStreamDisconnectError(err);
  }

  recordMidStreamDisconnectRetry(): void {
    this.midStreamRetriesThisStep += 1;
    this.midStreamRetriesThisTurn += 1;
    this.isContinued = true;
    this.transientRetryKinds.push('mid_stream_disconnect');
  }

  canRetryUnofferedTools(): boolean {
    return this.unofferedToolRetriesThisTurn < MAX_UNOFFERED_TOOL_RETRIES_PER_TURN;
  }

  recordUnofferedToolRetry(): void {
    this.unofferedToolRetriesThisTurn += 1;
    this.transientRetryKinds.push('unoffered_tool_calls');
  }

  recordAbandonedStep(reason: string): void {
    this.abandonedSteps += 1;
    this.transientRetryKinds.push(`abandoned:${reason}`);
  }

  onMultiMessageLoopDetected(): 'nudge' | 'stop' {
    this.loopDetected = true;
    if (this.loopNudgesInjected < MAX_LOOP_NUDGES_PER_TURN) {
      this.loopNudgesInjected += 1;
      return 'nudge';
    }
    return 'stop';
  }

  resetPerStepCounters(): void {
    this.outputTokenRetriesThisStep = 0;
    this.providerDecodeRetriesThisStep = 0;
    this.midStreamRetriesThisStep = 0;
  }

  settle(status: TurnSettleStatus): TurnSettleOutcome {
    return {
      status,
      stepsExecuted: this.stepIndex,
      isContinued: this.isContinued,
      loopDetected: this.loopDetected,
      abandonedSteps: this.abandonedSteps,
      transientRetryKinds: [...this.transientRetryKinds],
    };
  }
}
