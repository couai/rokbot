/**
 * "I'll get back to you" follow-through detector for local turns.
 * Ported and adapted from `host/runtime/follow-up-promise.mjs` for `@rokbot/host-native`'s
 * direct plain-text reply paradigm (no `SendToUser`-only hidden-text coupling).
 */

export const UNBACKED_PROMISE_NUDGE_PROMPT =
  '[Follow-up check] Your last message told the user you would report back later, but nothing is running that will wake you: ' +
  'no background subagent, background command, or scheduled routine is pending for this conversation, so no later turn will ' +
  'happen on its own and the user would wait forever. If you can finish the work now, do it and reply with the result. ' +
  'If you cannot, tell the user plainly what is and is not pending (or start the background task / routine now). ' +
  'If your last message already fully answered them and nothing is actually pending, reply concisely to clarify.';

export function createUnbackedPromiseNudgePrompt(opts?: {
  dualBrainFrontdesk?: boolean;
  offeredToolNames?: readonly string[];
}): string {
  if (opts?.dualBrainFrontdesk !== true) return UNBACKED_PROMISE_NUDGE_PROMPT;
  const unique = [...new Set((opts?.offeredToolNames ?? []).filter((n) => typeof n === 'string' && n.trim()))].sort();
  const preview =
    unique.length > 0
      ? unique.slice(0, 40).join(', ') + (unique.length > 40 ? `, ... (${unique.length} total)` : '')
      : '(none)';
  return (
    '<system_reminder>[Follow-up check] Your last message promised the user you would investigate or report back later, ' +
    'but no background task was started (and never call tools that are not in the current offered list). ' +
    `Only use offered tools: ${preview}. ` +
    'Immediately call `DispatchWorkerTask` with `background: true` in this reply to run the work, ' +
    'or answer directly with what you can already confirm.</system_reminder>'
  );
}

const EN_LATER =
  '(?:later|soon|shortly|momentarily|in a (?:moment|minute|sec(?:ond)?|bit|few (?:minutes|moments|seconds))|once|when|after|as soon as|the moment)';
const EN_FUTURE_I = "(?:i'?ll|i will|i'?m going to|i am going to|i shall|we'?ll|we will)";
const EN_REPORT =
  '(?:let you know|tell you|update you|ping you|notify you|message you|send (?:you|it|them|the (?:results?|answer|details|report))|share (?:it|them|the (?:results?|answer|details)))';

const EN_PATTERNS: readonly RegExp[] = [
  /\b(?:get|come) back to you\b/i,
  /\breport back\b/i,
  /\bcircle back\b/i,
  /\bfollow up with you\b/i,
  /\b(?:stand by|hang tight|give me a (?:moment|minute|sec(?:ond)?|bit))\b/i,
  new RegExp(`\\b${EN_FUTURE_I}\\b[^.!?\\n]{0,80}\\b${EN_REPORT}\\b[^.!?\\n]{0,60}\\b${EN_LATER}\\b`, 'i'),
  new RegExp(`\\b${EN_LATER}\\b[^.!?\\n]{0,60}\\b${EN_FUTURE_I}\\b[^.!?\\n]{0,40}\\b${EN_REPORT}\\b`, 'i'),
  /\blet me (?:check|look into|look|find out|dig into|verify|confirm)\b[^.!?\n]{0,40}[.!…]*\s*$/i,
];

const ZH_REPORT = '(?:告诉|通知|回复|告知|同步给?|发给|反馈给?|联系)(?:你|您)|汇报|回报|反馈结果';
const ZH_PATTERNS: readonly RegExp[] = [
  new RegExp(`(?:稍后|稍候|待会儿?|等会儿?|一会儿?|过会儿?|回头|随后|晚点|马上|很快)[^。！？\\n]{0,20}(?:${ZH_REPORT})`),
  new RegExp(`(?:完成|结束|做完|跑完|好了|搞定|出结果|有结果|有消息|有进展|弄好)(?:之后|以后|后|了|时)?[^。！？\\n]{0,20}(?:${ZH_REPORT})`),
  /请(?:稍等|稍候)|稍等(?:一下|片刻)?|等我(?:一下|查|看|确认)/,
  /我(?:先|去|这就)(?:查|看|确认|检查|核实)(?:一下|下)?[^。！？\n]{0,10}[。！…]*\s*$/,
];

/** True when a user-visible message promises a later report ("I'll get back to you", "稍后告诉你"). */
export function promisesLaterReport(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const value = text.trim();
  if (!value) return false;
  return EN_PATTERNS.some((re) => re.test(value)) || ZH_PATTERNS.some((re) => re.test(value));
}

const SCHEDULING_TOOL_RE = /routine|automation|schedul|remind|wakeup|wake_up|cron|timer/i;

/** True when one of this turn's tool calls schedules future work that will wake the bot. */
export function schedulesFutureWork(toolNames: readonly string[] | undefined): boolean {
  if (!Array.isArray(toolNames)) return false;
  return toolNames.some((name) => typeof name === 'string' && SCHEDULING_TOOL_RE.test(name));
}
