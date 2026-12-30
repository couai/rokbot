import { BackgroundJobReports } from './background-completion.js';
import { createStepBudgetWarningReminder, type TurnStateHandle } from './engine/index.js';
import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import type { ChatMessage, ToolCall } from './providers/types.js';
import type { HostDatabase } from '../storage/db.js';
import { stripInvisibleChars } from '../util/silent-reply.js';
import type { ToolExecutionResult } from './tools.js';
import type { TurnLifecycle } from './turn-lifecycle.js';
import type { TurnOptions } from './turn-options.js';

const ASSISTANT_OFFER_RE = /^(would you like me to|do you want me to|shall i|let me know if you|要不要我|需要我帮你|我可以帮你)/i;

export function isUserVoiceHabitCandidate(text: string): boolean {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length < 2 || t.length > 200) return false;
  if (ASSISTANT_OFFER_RE.test(t)) return false;
  return true;
}

const LONG_TASK_TOOL_NAMES = new Set([
  'box_exec',
  'await_shell',
  'box_gui_action',
  'box_screenshot',
  'box_browser_navigate',
  'box_browser_snapshot',
  'box_browser_act',
  'box_browser_eval',
  'WebSearch',
  'WebFetch',
  'GenerateImage',
  'GenerateVideo',
  'canvas_create',
  'canvas_update',
  'CreateAgent',
  'CreateGroupChat',
]);

const EXPLICIT_MESSAGE_DELIVERY_TOOLS = new Set([
  'SendToUser',
]);

const NON_SUBSTANTIVE_BOOKKEEPING_TOOLS = new Set([
  'SendToUser',
  'SendVoiceNote',
  'send_voice_note',
  'CallUser',
  'call_user',
  'EndVoiceCall',
  'end_voice_call',
  'ReactToMessage',
  'react_to_message',
  'add_reaction',
  'UpdateTrackedTasks',
  'CreateTrackedTasks',
  'ListTrackedTasks',
  'update_state',
  'TodoWrite',
  'todo_write',
  'SetStatus',
  'proactive_schedule_hint',
]);

const VOICE_ECHO_PREFIX_RE =
  /^\[(?:voice\s*note|voice\s*memo|voice|audio|语音|语音条|语音消息)\]\s*[:：]?\s*/i;

const ENGLISH_PROSODY_WORDS =
  'whisper|whispering|soft|softly|gentle|gently|happy|cheerful|excited|laugh|laughing|chuckle|chuckling|giggle|sigh|sighing|sad|angry|calm|serious|nervous|surprised|sarcastic|playful|tired|warm|warmly|pause|break|gasp|sob|yawn|hum|singing';

const VOICE_PROSODY_TAG_RE = new RegExp(
  `\\[[\\u4e00-\\u9fff]{1,8}\\]|\\[(?:${ENGLISH_PROSODY_WORDS})\\]|\\((?:${ENGLISH_PROSODY_WORDS})\\)`,
  'gi',
);

function normalizeDeliveredTextForDedupe(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function stripVoiceEchoWrapper(text: string): string {
  let out = normalizeDeliveredTextForDedupe(text);
  let prev = '';
  while (out && out !== prev) {
    prev = out;
    out = out.replace(VOICE_ECHO_PREFIX_RE, '').trim();
  }
  const quotePairs: ReadonlyArray<[string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ['\u201c', '\u201d'],
    ['\u300c', '\u300d'],
  ];
  for (const [open, close] of quotePairs) {
    if (out.length >= 2 && out.startsWith(open) && out.endsWith(close)) {
      out = out.slice(open.length, out.length - close.length).trim();
      break;
    }
  }
  return normalizeDeliveredTextForDedupe(out);
}

export function stripVoiceProsodyTagsForDedupe(text: string): string {
  return normalizeDeliveredTextForDedupe(text.replace(VOICE_PROSODY_TAG_RE, ' '));
}

export const HIDDEN_REPLY_DEDUPE_WINDOW_MS = 60_000;

/** Normalize a bot reply for short-window hidden-turn duplicate suppression. */
export function normalizeReplyTextForRecentDedupe(text: string): string {
  const stripped = stripVoiceProsodyTagsForDedupe(
    stripVoiceEchoWrapper(stripInvisibleChars(stripThinkTagBlocks(String(text ?? '')))),
  )
    .replace(/\.{2,}|…+/g, '…')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (!stripped) return '';
  const withoutTrailingPunct = stripped.replace(/[.。!！…~～\s]+$/, '').trim();
  return withoutTrailingPunct || stripped;
}

export function isDuplicateOfRecentBotReply(
  db: HostDatabase,
  agentId: string,
  text: string,
  minTimestampMs = 0,
  windowMs = HIDDEN_REPLY_DEDUPE_WINDOW_MS,
): boolean {
  const candidate = normalizeReplyTextForRecentDedupe(text);
  if (!candidate) return false;
  const sinceMs = Math.max(Date.now() - Math.max(1_000, windowMs), minTimestampMs);
  const recent = db.getRecentVisibleBotReplyTexts(agentId, sinceMs);
  return recent.some((entry) => normalizeReplyTextForRecentDedupe(entry.text) === candidate);
}

export function isLongTaskToolName(toolName: string): boolean {
  return (
    LONG_TASK_TOOL_NAMES.has(toolName) ||
    toolName.startsWith('computer_') ||
    toolName.startsWith('plg_cua_driver_') ||
    toolName.startsWith('cua_')
  );
}

export interface ToolReceipts {
  toolOutcomeOkById: ReadonlyMap<string, boolean>;
  toolOutcomeRawById: ReadonlyMap<string, Record<string, unknown>>;
}

/** Delivery evidence belongs to one speaker's turn, including retries and mid-turn steers. */
export class TurnDelivery {
  private readonly turnStartMs = Date.now();
  private lastVisibleAtMs = this.turnStartMs;
  private stepsSinceVisible = 0;
  private periodicProgressNudges = 0;
  private midTurnAckNudged = false;
  private stepBudgetWarningInjected = false;
  private readonly sentTexts: string[] = [];
  private readonly voiceTranscripts: string[] = [];
  private jobReports?: BackgroundJobReports;
  private endAfterBatch = false;
  toolDeliveries = 0;
  explicitDeliveries = 0;
  workAfterDelivery = false;
  visible = false;

  constructor(
    private readonly turns: TurnLifecycle,
    private readonly convId: string,
    private readonly isSilenceAllowedTurn: boolean,
    private readonly onJobReported?: (jobId: string) => void,
  ) {}

  get hasVoiceReply(): boolean { return this.voiceTranscripts.length > 0; }
  get shouldEndTurn(): boolean { return this.endAfterBatch && !this.workAfterDelivery; }

  resetJobReports(): void { this.jobReports = undefined; }
  reportDelivered(step: number): void { this.jobReports?.delivered(step); }

  recordVisibleReply(): void {
    this.visible = true;
    this.lastVisibleAtMs = Date.now();
    this.stepsSinceVisible = 0;
  }

  recordToolResult(tc: ToolCall, execRes: ToolExecutionResult): void {
    const outRec =
      execRes.output && typeof execRes.output === 'object' && !Array.isArray(execRes.output)
        ? (execRes.output as Record<string, unknown>)
        : undefined;
    const suppressedSendToUser = tc.name === 'SendToUser' && outRec?.suppressedSilent === true;
    const suppressedSendVoiceNote =
      (tc.name === 'SendVoiceNote' || tc.name === 'send_voice_note') && outRec?.suppressedSilent === true;
    if (
      !execRes.isError &&
      !suppressedSendToUser &&
      !suppressedSendVoiceNote &&
      (tc.name === 'SendToUser' ||
        tc.name === 'SendVoiceNote' ||
        tc.name === 'send_voice_note' ||
        tc.name === 'CallUser' ||
        tc.name === 'call_user' ||
        tc.name === 'EndVoiceCall' ||
        tc.name === 'end_voice_call' ||
        tc.name === 'GenerateImage' ||
        tc.name === 'GenerateVideo' ||
        tc.name === 'render_pdf' ||
        tc.name === 'render_card' ||
        tc.name === 'send_file' ||
        tc.name === 'box_send_file' ||
        tc.name === 'ReactToMessage' ||
        tc.name === 'react_to_message' ||
        tc.name === 'add_reaction' ||
        Boolean(execRes.renderedCard) ||
        Boolean(execRes.voiceAttachment) ||
        Boolean(execRes.imageAttachment) ||
        Boolean(execRes.videoAttachment))
    ) {
      this.toolDeliveries += 1;
      this.visible = true;
      if (tc.name !== 'ReactToMessage' && tc.name !== 'react_to_message' && tc.name !== 'add_reaction') {
        this.lastVisibleAtMs = Date.now();
        this.stepsSinceVisible = 0;
      }
    }
  }

  recordBatch(toolCalls: ToolCall[], { toolOutcomeOkById, toolOutcomeRawById }: ToolReceipts, step: number): void {
    // Track explicit message delivery vs. subsequent substantive tool work in deterministic toolCalls order.
    for (const tc of toolCalls) {
      const ok = toolOutcomeOkById.get(tc.id) === true;
      if (ok && tc.name === 'ReadBackgroundJob' && !this.isSilenceAllowedTurn) {
        this.jobReports ??= new BackgroundJobReports(this.turns, this.convId, this.onJobReported);
        this.jobReports.observeRead(toolOutcomeRawById.get(tc.id), step);
      }
      if (ok && (tc.name === 'SendVoiceNote' || tc.name === 'send_voice_note')) {
        const outRec = toolOutcomeRawById.get(tc.id);
        if (outRec?.suppressedSilent === true) {
          this.endAfterBatch = true;
        } else {
          const spoken = normalizeDeliveredTextForDedupe(String(tc.arguments.text ?? ''));
          if (spoken) this.voiceTranscripts.push(spoken);
        }
      }
      if (ok && EXPLICIT_MESSAGE_DELIVERY_TOOLS.has(tc.name)) {
        this.explicitDeliveries += 1;
        this.workAfterDelivery = false;
        if (tc.name === 'SendToUser') {
          const outRec = toolOutcomeRawById.get(tc.id);
          if (outRec?.suppressedSilent === true) {
            this.endAfterBatch = true;
          } else {
            const norm = normalizeDeliveredTextForDedupe(
              stripThinkTagBlocks(String(tc.arguments.content ?? tc.arguments.message ?? '')),
            );
            if (norm) {
              this.sentTexts.push(norm);
              this.jobReports?.delivered(step);
            }
            if (tc.arguments.end_turn === true) {
              this.endAfterBatch = true;
            }
          }
        }
      } else if (!NON_SUBSTANTIVE_BOOKKEEPING_TOOLS.has(tc.name)) {
        this.workAfterDelivery = true;
        this.endAfterBatch = false;
      }
    }
  }

  alreadyDelivered(textAccum: string): boolean {
    if (!this.sentTexts.length && !this.voiceTranscripts.length) return false;
    const norm = normalizeDeliveredTextForDedupe(textAccum);
    if (!norm) return false;
    if (this.sentTexts.some((s) => s === norm || s.includes(norm))) return true;
    if (!this.voiceTranscripts.length) return false;
    const unwrapped = stripVoiceEchoWrapper(norm);
    if (!unwrapped) return true;
    const stripped = stripVoiceProsodyTagsForDedupe(unwrapped);
    return this.voiceTranscripts.some((s) => {
      if (s === norm || s === unwrapped) return true;
      const sUnwrapped = stripVoiceEchoWrapper(s);
      if (sUnwrapped && sUnwrapped === unwrapped) return true;
      const sStripped = stripVoiceProsodyTagsForDedupe(sUnwrapped || s);
      return Boolean(stripped && sStripped && sStripped === stripped);
    });
  }

  remindProgress(
    toolCalls: ToolCall[], turnState: TurnStateHandle, turnOpts: TurnOptions | undefined,
    isDemoLlmMode: () => boolean, addReminder: (message: ChatMessage) => void,
    userPrompt = '',
  ): void {
    this.stepsSinceVisible += 1;

    // These optional nudges would explicitly contradict a constrained reply.
    // Approval, verification, recovery and step-budget notices still apply.
    const exactReply =
      /\b(?:(?:reply|answer|respond|return|output)\s+(?:with\s+|as\s+)?(?:only|exactly)|only\s+(?:reply|answer|respond|return|output)\s+(?:with|in|as|(?:(?:a|the)\s+)?(?:(?:valid|raw|pure|strict|single)\s+)*(?:json|csv|xml)\b)|(?:json|csv|xml)(?:\s+(?:object|array))?(?:,\s*|\s+)(?:only|and\s+nothing\s+else)|no progress updates)\b|\b(?:return|output|reply|answer|respond)\b[^\n.]{0,40}\b(?:json|csv|xml)(?:\s+(?:object|array))?(?:,\s*|\s+)(?:only|and\s+nothing\s+else)\b|仅(?:需)?(?:回复|输出|返回)|只(?:需)?(?:回复|输出|返回)|不要(?:汇报|播报)进度/i.test(
        userPrompt,
      );
    // Gentle mid-turn progress nudge for slow or long-running tool chains with nothing user-visible yet.
    if (
      !exactReply &&
      !this.midTurnAckNudged &&
      !this.visible &&
      !turnOpts?.isOnboarding &&
      !turnOpts?.hiddenPrompt &&
      turnOpts?.role !== 'automation' &&
      !isDemoLlmMode() &&
      (Date.now() - this.turnStartMs >= 6_000 ||
        turnState.stepIndex >= 1 ||
        // A fast foreground shell command has already completed. Keep the
        // user's question last unless time or another step warrants a nudge.
        toolCalls.some((tc) => tc.name !== 'box_exec' && isLongTaskToolName(tc.name)))
    ) {
      this.midTurnAckNudged = true;
      this.lastVisibleAtMs = Date.now();
      this.stepsSinceVisible = 0;
      addReminder({
        role: 'user',
        content:
          '<system_reminder>You started a longer task without any user-visible reply yet. If more steps remain, immediately write one crisp, natural kickoff sentence telling the user what you are doing right now while continuing; if you already have the answer, deliver it directly.</system_reminder>',
      });
    } else if (
      !exactReply &&
      this.visible &&
      !this.isSilenceAllowedTurn &&
      !turnOpts?.isOnboarding &&
      !turnOpts?.hiddenPrompt &&
      turnOpts?.role !== 'automation' &&
      !isDemoLlmMode() &&
      this.periodicProgressNudges < 4 &&
      (Date.now() - this.lastVisibleAtMs >= 60_000 || this.stepsSinceVisible >= 10)
    ) {
      this.periodicProgressNudges += 1;
      this.lastVisibleAtMs = Date.now();
      this.stepsSinceVisible = 0;
      addReminder({
        role: 'user',
        content:
          '<system_reminder>Periodic progress update: this task has been running for a while without a fresh update to the user. In your next response, include one crisp sentence summarizing what you completed and what you are doing next while continuing the work.</system_reminder>',
      });
    }

    const remainingSteps = turnState.maxSteps - turnState.stepIndex - 1;
    if (
      !this.stepBudgetWarningInjected &&
      turnState.maxSteps >= 6 &&
      !turnOpts?.isOnboarding &&
      remainingSteps > 0 &&
      remainingSteps <= 5
    ) {
      this.stepBudgetWarningInjected = true;
      addReminder({
        role: 'user',
        content: createStepBudgetWarningReminder(remainingSteps, turnState.maxSteps),
      });
    }
  }
}
