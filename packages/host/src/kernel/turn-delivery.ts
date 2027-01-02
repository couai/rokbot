import type { SendToUserReason } from '@rokbot/protocol';
import { BackgroundJobReports } from './background-completion.js';
import { contextReminder, isContextReminder } from './context-planner.js';
import { createStepBudgetWarningReminder, type TurnStateHandle } from './engine/index.js';
import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import type { ChatMessage, ToolCall } from './providers/types.js';
import type { HostDatabase } from '../storage/db.js';
import { hasVisibleText, stripInvisibleChars } from '../util/silent-reply.js';
import type { ToolExecutionResult } from './tools.js';
import type { TurnLifecycle } from './turn-lifecycle.js';
import type { TurnOptions } from './turn-options.js';
import { parseSendToUserReason } from './worker-wakeup-policy.js';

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
  'message_agent',
  'Task',
  'spawn_subagent',
  'await_subagent',
  'message_subagent',
  'DispatchWorkerTask',
  'ReadBackgroundJob',
  'CheckWorkerStatus',
  'UpdateRoutine',
  'CreateRoutine',
  'doc_extract_text',
  'render_pdf',
  'TranscribeAudio',
]);

const EXPLICIT_MESSAGE_DELIVERY_TOOLS = new Set([
  'SendToUser',
]);

export const NON_SUBSTANTIVE_BOOKKEEPING_TOOLS = new Set([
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

const EXACT_CONSTRAINED_REPLY_RE =
  /\b(?:(?:reply|answer|respond|return|output)\s+(?:with\s+|as\s+)?(?:only|exactly)|only\s+(?:reply|answer|respond|return|output)\s+(?:with|in|as|(?:(?:a|the)\s+)?(?:(?:valid|raw|pure|strict|single)\s+)*(?:json|csv|xml)\b)|(?:json|csv|xml)(?:\s+(?:object|array))?(?:,\s*|\s+)(?:only|and\s+nothing\s+else)|no progress updates)\b|\b(?:return|output|reply|answer|respond)\b[^\n.]{0,40}\b(?:json|csv|xml)(?:\s+(?:object|array))?(?:,\s*|\s+)(?:only|and\s+nothing\s+else)\b|仅(?:需)?(?:回复|输出|返回)|只(?:需)?(?:回复|输出|返回)|不要(?:汇报|播报)进度/i;

const STEP_ZERO_KICKOFF_MARKER_EN = 'Interactive user turn (not a silent routine).';
const STEP_ZERO_KICKOFF_MARKER_ZH = '本轮是用户实时对话（非定时静默任务）。';

export function isExactConstrainedReplyPrompt(userPrompt: string): boolean {
  return EXACT_CONSTRAINED_REPLY_RE.test(userPrompt);
}

function messageTextOf(m: ChatMessage): string {
  return typeof m.content === 'string' ? m.content : '';
}

export type SilentToolContagionReason =
  | 'silent_streak'
  | 'routine_send_to_user'
  | 'long_context_silent_tail';

export function detectRecentSilentToolContagion(
  messages: readonly ChatMessage[],
  opts?: { estimatedTokens?: number | (() => number); reusablePrefixMessages?: readonly ChatMessage[] },
): { shouldReinforce: boolean; reason?: SilentToolContagionReason } {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'user' && !isContextReminder(m)) {
      const txt = messageTextOf(m);
      if (
        txt.startsWith('<system-reminder>\nThe following runtime context has been updated') ||
        txt.includes('Prior assistant turn below started at') ||
        txt.includes('Prior assistant message below was sent at')
      ) {
        continue;
      }
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx <= 0) return { shouldReinforce: false };

  const hasStepZeroMarker = (list: readonly ChatMessage[] | undefined): boolean => {
    if (!list || list.length === 0) return false;
    const start = Math.max(0, list.length - 6);
    for (let i = start; i < list.length; i++) {
      const txt = messageTextOf(list[i]!);
      if (txt.includes(STEP_ZERO_KICKOFF_MARKER_EN) || txt.includes(STEP_ZERO_KICKOFF_MARKER_ZH)) {
        return true;
      }
    }
    return false;
  };
  if (hasStepZeroMarker(messages) || hasStepZeroMarker(opts?.reusablePrefixMessages)) {
    return { shouldReinforce: false };
  }

  interface PriorTurnSummary {
    hadToolCalls: boolean;
    firstHadVisibleText: boolean;
    usedSendToUser: boolean;
    standaloneTurnAnchor: boolean;
    silentToolSteps: number;
  }
  const turns: PriorTurnSummary[] = [];
  let current: PriorTurnSummary | null = null;
  let pendingStandaloneTurnAnchor = false;
  const finalizeTurn = () => {
    if (current) {
      turns.push(current);
      current = null;
    }
  };

  for (let i = 0; i < lastUserIdx; i++) {
    const m = messages[i]!;
    if (m.role === 'system') continue;
    if (m.role === 'user') {
      const txt = messageTextOf(m);
      if (txt.includes('Prior assistant turn below started at')) {
        finalizeTurn();
        pendingStandaloneTurnAnchor = true;
      } else if (txt.includes('Prior assistant message below was sent at')) {
        finalizeTurn();
        pendingStandaloneTurnAnchor = false;
      } else if (!isContextReminder(m)) {
        finalizeTurn();
        pendingStandaloneTurnAnchor = false;
      }
      continue;
    }
    if (m.role === 'assistant') {
      const hasTools = Boolean(m.toolCalls && m.toolCalls.length > 0);
      if (!current) {
        const firstVisible = hasVisibleText(messageTextOf(m));
        current = {
          hadToolCalls: hasTools,
          firstHadVisibleText: firstVisible,
          usedSendToUser: Boolean(m.toolCalls?.some((tc) => tc.name === 'SendToUser')),
          standaloneTurnAnchor: pendingStandaloneTurnAnchor,
          silentToolSteps: hasTools && !firstVisible ? 1 : 0,
        };
        pendingStandaloneTurnAnchor = false;
      } else {
        if (hasTools) {
          current.hadToolCalls = true;
          if (!current.firstHadVisibleText && !hasVisibleText(messageTextOf(m))) {
            current.silentToolSteps += 1;
          }
        }
        if (m.toolCalls?.some((tc) => tc.name === 'SendToUser')) current.usedSendToUser = true;
      }
    }
  }
  finalizeTurn();

  const prevTurn = turns.at(-1);
  if (!prevTurn || !prevTurn.hadToolCalls || prevTurn.firstHadVisibleText) {
    return { shouldReinforce: false };
  }
  if (prevTurn.usedSendToUser || prevTurn.standaloneTurnAnchor) {
    return { shouldReinforce: true, reason: 'routine_send_to_user' };
  }
  const recentToolTurns = turns.filter((t) => t.hadToolCalls).slice(-3);
  const silentCount = recentToolTurns.filter((t) => !t.firstHadVisibleText).length;
  if (silentCount >= 2 || prevTurn.silentToolSteps >= 2) {
    return { shouldReinforce: true, reason: 'silent_streak' };
  }
  const rawTokens = opts?.estimatedTokens;
  const estimatedTokens = typeof rawTokens === 'function' ? rawTokens() : (rawTokens ?? 0);
  if (estimatedTokens >= 100_000) {
    return { shouldReinforce: true, reason: 'long_context_silent_tail' };
  }
  return { shouldReinforce: false };
}

export function buildStepZeroKickoffReinforcement(userPrompt: string): ChatMessage {
  const isZh = /[\u4e00-\u9fff]/.test(userPrompt);
  return contextReminder({
    role: 'user',
    content: isZh
      ? `<system_reminder>${STEP_ZERO_KICKOFF_MARKER_ZH}如需调用工具，请先在同一条消息正文里用一句简短自然的话告诉用户你在做什么，再发起工具调用；不要全程沉默直到最后才回复，也不要改用 SendToUser 替代正文回复。</system_reminder>`
      : `<system_reminder>${STEP_ZERO_KICKOFF_MARKER_EN} If you call any tool(s), write one short, natural sentence to the user in the SAME message before your first tool call — do not stay silent until the end or wait to call SendToUser.</system_reminder>`,
  });
}

export function isLongTaskToolName(toolName: string): boolean {
  return (
    LONG_TASK_TOOL_NAMES.has(toolName) ||
    toolName.startsWith('computer_') ||
    toolName.startsWith('plg_cua_driver_') ||
    toolName.startsWith('cua_') ||
    toolName.startsWith('plugin_')
  );
}

export interface ToolReceipts {
  toolOutcomeOkById: ReadonlyMap<string, boolean>;
  toolOutcomeRawById: ReadonlyMap<string, Record<string, unknown>>;
}

/** Delivery evidence belongs to one speaker's turn, including retries and mid-turn steers. */
export class TurnDelivery {
  private turnStartMs = Date.now();
  private lastVisibleAtMs = this.turnStartMs;
  private stepsSinceVisible = 0;
  private periodicProgressNudges = 0;
  private invisibleAckNudges = 0;
  private lastInvisibleNudgeAtMs = 0;
  private stepBudgetWarningInjected = false;
  private readonly sentTexts: string[] = [];
  private readonly voiceTranscripts: string[] = [];
  private jobReports?: BackgroundJobReports;
  private endAfterBatch = false;
  private onVisibleCb?: () => void;
  private sendReason?: SendToUserReason;
  private latestVisibleReplyText = '';
  private maxNonProgressReplyLength = 0;
  toolDeliveries = 0;
  explicitDeliveries = 0;
  workAfterDelivery = false;
  visible = false;
  streamingVisible = false;
  inFlightKickoffSent = false;

  constructor(
    private readonly turns: TurnLifecycle,
    private readonly convId: string,
    private readonly isSilenceAllowedTurn: boolean,
    private readonly onJobReported?: (jobId: string) => void,
  ) {}

  get startedAtMs(): number { return this.turnStartMs; }
  get hasVoiceReply(): boolean { return this.voiceTranscripts.length > 0; }
  get shouldEndTurn(): boolean { return this.endAfterBatch && !this.workAfterDelivery; }
  get hasAnyVisibleOrKickoff(): boolean { return this.visible || this.streamingVisible || this.inFlightKickoffSent; }
  get hasSubstantiveReply(): boolean { return this.visible || this.toolDeliveries > 0 || this.explicitDeliveries > 0; }
  /** True only when this turn emitted non-silent visible text or a visible tool delivery. */
  get hasVisibleReply(): boolean { return this.visible || this.toolDeliveries > 0; }
  get visibleReplyText(): string { return this.latestVisibleReplyText || this.sentTexts.at(-1) || ''; }
  get reportReason(): SendToUserReason | undefined { return this.sendReason; }
  hasSubstantiveNonProgressReply(minChars = 160): boolean {
    return this.hasVisibleReply && this.sendReason !== 'progress' && this.maxNonProgressReplyLength >= minChars;
  }

  setOnVisible(cb: () => void): void { this.onVisibleCb = cb; }
  resetJobReports(): void { this.jobReports = undefined; }
  reportDelivered(step: number): void { this.jobReports?.delivered(step); }

  onSteer(): void {
    this.jobReports = undefined;
    this.endAfterBatch = false;
    this.sendReason = undefined;
    this.toolDeliveries = 0;
    this.explicitDeliveries = 0;
    this.workAfterDelivery = false;
    this.visible = false;
    this.streamingVisible = false;
    this.inFlightKickoffSent = false;
    this.sentTexts.length = 0;
    this.voiceTranscripts.length = 0;
    this.latestVisibleReplyText = '';
    this.maxNonProgressReplyLength = 0;
    this.invisibleAckNudges = 0;
    this.lastInvisibleNudgeAtMs = 0;
    this.stepsSinceVisible = 0;
    this.turnStartMs = Date.now();
    this.lastVisibleAtMs = this.turnStartMs;
  }

  recordStreamingVisible(): void {
    this.streamingVisible = true;
    this.onVisibleCb?.();
  }

  clearStreamingVisible(): void {
    this.streamingVisible = false;
  }

  recordInFlightKickoff(): void {
    this.inFlightKickoffSent = true;
  }

  recordVisibleReply(text?: string): void {
    this.visible = true;
    if (typeof text === 'string' && text.trim()) {
      const trimmed = text.trim();
      this.latestVisibleReplyText = trimmed;
      this.maxNonProgressReplyLength = Math.max(this.maxNonProgressReplyLength, trimmed.length);
    }
    this.lastVisibleAtMs = Date.now();
    this.stepsSinceVisible = 0;
    this.onVisibleCb?.();
  }

  recordToolResult(tc: ToolCall, execRes: ToolExecutionResult): void {
    const outRec =
      execRes.output && typeof execRes.output === 'object' && !Array.isArray(execRes.output)
        ? (execRes.output as Record<string, unknown>)
        : undefined;
    const suppressedSendToUser = tc.name === 'SendToUser' && outRec?.suppressedSilent === true;
    const suppressedSendVoiceNote =
      (tc.name === 'SendVoiceNote' || tc.name === 'send_voice_note') && outRec?.suppressedSilent === true;
    const isReactionTool =
      tc.name === 'ReactToMessage' || tc.name === 'react_to_message' || tc.name === 'add_reaction';
    if (
      !isReactionTool &&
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
        Boolean(execRes.renderedCard) ||
        Boolean(execRes.voiceAttachment) ||
        Boolean(execRes.imageAttachment) ||
        Boolean(execRes.videoAttachment))
    ) {
      this.toolDeliveries += 1;
      this.visible = true;
      if (tc.name === 'SendToUser') {
        const body = stripThinkTagBlocks(String(tc.arguments.content ?? tc.arguments.message ?? '')).trim();
        const sendReason = parseSendToUserReason(outRec?.reason ?? tc.arguments.reason);
        if (body) {
          this.latestVisibleReplyText = body;
          if (sendReason !== 'progress') {
            this.maxNonProgressReplyLength = Math.max(this.maxNonProgressReplyLength, body.length);
          }
        }
      } else if (tc.name === 'send_file' || tc.name === 'box_send_file') {
        const caption = stripThinkTagBlocks(String(tc.arguments.caption ?? '')).trim();
        if (caption) {
          this.latestVisibleReplyText = caption;
          this.maxNonProgressReplyLength = Math.max(this.maxNonProgressReplyLength, caption.length);
        }
      }
      this.lastVisibleAtMs = Date.now();
      this.stepsSinceVisible = 0;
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
          this.workAfterDelivery = false;
          this.endAfterBatch = true;
        } else {
          const spoken = normalizeDeliveredTextForDedupe(String(tc.arguments.text ?? ''));
          if (spoken) this.voiceTranscripts.push(spoken);
        }
      }
      if (ok && (tc.name === 'send_file' || tc.name === 'box_send_file')) {
        const rawCaption = typeof tc.arguments?.caption === 'string' ? tc.arguments.caption : '';
        const normCaption = normalizeDeliveredTextForDedupe(stripThinkTagBlocks(rawCaption));
        if (normCaption) {
          this.sentTexts.push(normCaption);
        }
      }
      if (ok && EXPLICIT_MESSAGE_DELIVERY_TOOLS.has(tc.name)) {
        const outRec = tc.name === 'SendToUser' ? toolOutcomeRawById.get(tc.id) : undefined;
        if (tc.name === 'SendToUser' && outRec?.suppressedSilent === true) {
          if (outRec.endTurn === true) {
            this.explicitDeliveries += 1;
            this.workAfterDelivery = false;
            this.endAfterBatch = true;
          }
          continue;
        }
        this.explicitDeliveries += 1;
        this.workAfterDelivery = false;
        if (tc.name === 'SendToUser') {
          const norm = normalizeDeliveredTextForDedupe(
            stripThinkTagBlocks(String(tc.arguments.content ?? tc.arguments.message ?? '')),
          );
          if (norm) {
            this.sentTexts.push(norm);
            this.jobReports?.delivered(step);
          }
          const validatedReason = parseSendToUserReason(outRec?.reason ?? tc.arguments.reason);
          if (validatedReason) {
            this.sendReason = validatedReason;
          }
          if (tc.arguments.end_turn === true || tc.arguments.endTurn === true || outRec?.endTurn === true) {
            this.endAfterBatch = true;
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
    if (this.sentTexts.some((s) => s === norm || (norm.length >= 24 && s.includes(norm)))) return true;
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
    const exactReply = isExactConstrainedReplyPrompt(userPrompt);
    const isZh = /[\u4e00-\u9fff]/.test(userPrompt);
    const eligible =
      !exactReply &&
      !turnOpts?.isOnboarding &&
      !turnOpts?.hiddenPrompt &&
      turnOpts?.role !== 'automation' &&
      !isDemoLlmMode();
    const nowMs = Date.now();

    // Escalating mid-turn kickoff reminders while zero user-visible output has been delivered.
    if (eligible && !this.visible && this.invisibleAckNudges < 3) {
      const hasOnlyBoxExec = toolCalls.length > 0 && toolCalls.every((tc) => tc.name === 'box_exec');
      const elapsedTurnMs = nowMs - this.turnStartMs;
      const shouldNudge =
        this.invisibleAckNudges === 0
          ? this.inFlightKickoffSent
            ? turnState.stepIndex >= 2
            : elapsedTurnMs >= 3_000 ||
              (!hasOnlyBoxExec && toolCalls.length > 0 && elapsedTurnMs >= 1_500) ||
              turnState.stepIndex >= 1 ||
              // A fast foreground shell command has already completed. Keep the
              // user's question last unless time or another step warrants a nudge.
              toolCalls.some((tc) => tc.name !== 'box_exec' && isLongTaskToolName(tc.name))
          : this.invisibleAckNudges === 1
            ? this.stepsSinceVisible >= 2 || nowMs - this.lastInvisibleNudgeAtMs >= 5_000
            : this.stepsSinceVisible >= 3 || nowMs - this.lastInvisibleNudgeAtMs >= 10_000;
      if (shouldNudge) {
        const level = this.invisibleAckNudges;
        this.invisibleAckNudges += 1;
        this.lastInvisibleNudgeAtMs = nowMs;
        this.lastVisibleAtMs = nowMs;
        this.stepsSinceVisible = 0;
        const content =
          level === 0
            ? isZh
              ? '<system_reminder>你已开始执行工具，但用户还看不到任何回复。如果还要继续操作，请立刻在下一条消息正文里先写一句简短自然的话告诉用户你正在做什么；如果已有答案，直接回复。</system_reminder>'
              : '<system_reminder>You started a longer task without any user-visible reply yet. If more steps remain, immediately write one crisp, natural kickoff sentence telling the user what you are doing right now while continuing; if you already have the answer, deliver it directly.</system_reminder>'
            : level === 1
              ? isZh
                ? '<system_reminder>已连续多步静默执行，用户仍未收到任何可见消息。请在下一条消息正文（紧邻下次工具调用前）立即用一句话说明当前进展，切勿继续闷头静默执行。</system_reminder>'
                : '<system_reminder>Multiple steps have run with zero user-visible reply. Immediately include one concise progress sentence in your message text right before the next tool call — do not keep working silently.</system_reminder>'
              : isZh
                ? '<system_reminder>用户等待已久仍未看到任何回复！本步必须立刻先输出一句简短进展说明（说明已完成什么与正在做什么），再继续下一步操作或直接给出结论。</system_reminder>'
                : '<system_reminder>The user has been waiting with zero visible output. In this step you MUST emit one brief progress sentence explaining what is done and what you are doing next before calling another tool (or deliver the final answer directly).</system_reminder>';
        addReminder({ role: 'user', content });
      }
    } else if (
      eligible &&
      this.visible &&
      !this.isSilenceAllowedTurn &&
      this.periodicProgressNudges < 4 &&
      (nowMs - this.lastVisibleAtMs >= 45_000 || this.stepsSinceVisible >= 8)
    ) {
      this.periodicProgressNudges += 1;
      this.lastVisibleAtMs = nowMs;
      this.stepsSinceVisible = 0;
      addReminder({
        role: 'user',
        content: isZh
          ? '<system_reminder>定期进度同步：任务已持续运行一段时间，请在下次回复里附带一句简短说明，概括已完成的工作和下一步计划，同时继续推进。</system_reminder>'
          : '<system_reminder>Periodic progress update: this task has been running for a while without a fresh update to the user. In your next response, include one crisp sentence summarizing what you completed and what you are doing next while continuing the work.</system_reminder>',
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
