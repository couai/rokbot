import type { ScenarioKey, TolerantTranscriptEntry } from '@rokbot/protocol';
import { sleepAbortable } from '../util/fetch-retry.js';
import { uuid } from '../util/ids.js';
import { hasVisibleText } from '../util/silent-reply.js';
import { registerPendingDeferredToolCommit, type ChatHistory } from './chat-history.js';
import { autoCompactionThreshold, prepareAutoCompactionPlan } from './compaction.js';
import { cloneMessagePreservingMarkers, isContextReminder, turnReminder, type SentPrefixState } from './context-planner.js';
import {
  checkForAgentMessageLooping, createLoopReminderMessage, createMaxStepsFallbackNotice,
  decideSemanticLoopProgress, estimateChatMessagesSize,
  ExplorationBudgetTracker, isVerificationCommand,
  RepeatToolReminderTracker, resolveMaxSteps, summarizeTaskIntent, ToolTimeoutSuspension,
  TurnStateHandle, TurnVerificationTracker,
  type SummarizableEntry, type TurnSteerHandle,
} from './engine/index.js';
import type { ChatMessage, ToolCall, ToolSpec, Usage } from './providers/types.js';
import { canonicalJsonStringify } from './providers/canonical-json.js';
import type { TurnRouteSnapshot } from './router.js';
import type { TurnAttachments } from './turn-attachments.js';
import {
  buildStepZeroKickoffReinforcement, detectRecentSilentToolContagion,
  HIDDEN_REPLY_DEDUPE_WINDOW_MS, isDuplicateOfRecentBotReply, isExactConstrainedReplyPrompt,
  TurnDelivery,
} from './turn-delivery.js';
import type { TurnGeneration, TurnLifecycle } from './turn-lifecycle.js';
import { createInFlightKickoffGuard, resolveCatchUpReplyTarget } from './turn-kickoff.js';
import type { TurnOptions } from './turn-options.js';
import type { HiddenTurnOptions } from './turn-queue.js';
import { createTurnRetries, type TurnRetryDeps } from './turn-retry.js';
import { createStepRequestTurnCache, prepareStepRequest, type StepCandidate, type StepRequestDeps } from './turn-step-request.js';
import { createStepStream } from './turn-stream.js';
import {
  createTurnToolBatch, patchAgentActiveProgress, type TurnToolBatchDeps, type TurnToolResult,
} from './turn-tool-batch.js';
import { appendToolFeedback, recentToolSteps } from './turn-tool-feedback.js';
import type { ToolInteraction } from './turn-tool-pause.js';
import { addUsage, createStepUsage, type StepUsageDeps } from './turn-usage.js';
import { runMaxStepsWrapUp } from './turn-wrap-up.js';
import type { WorkerDelegation } from './worker-delegation.js';

const TOOL_SURFACE_MUTATING_TOOLS = new Set([
  'ToolSearch',
  'ManagePlan',
  'ManageGoal',
  'RunRalphLoop',
  'DispatchWorkerTask',
  'Task',
  'spawn_subagent',
  'CancelWorker',
  'stop_subagent',
  'StopBackgroundJob',
]);

const NO_HANDOFF_TOOL_NAMES = new Set([
  'DispatchWorkerTask',
  'CheckWorkerStatus',
  'MessageWorker',
  'CancelWorker',
  'Task',
  'spawn_subagent',
  'await_subagent',
  'steer_subagent',
  'stop_subagent',
  'list_subagents',
]);

const SEMANTIC_LOOP_FALLBACK_MIN_STEP = 12;
const SEMANTIC_LOOP_FALLBACK_INTERVAL = 4;

const SEMANTIC_LOOP_MUTATING_OR_DELIVERABLE_TOOLS = new Set([
  'box_write_file',
  'box_edit_file',
  'box_apply_patch',
  'box_apply_edits',
  'edit_files_batch',
  'box_mkdir',
  'SendToUser',
  'SendVoiceNote',
  'send_voice_note',
  'WriteNote',
  'GenerateImage',
  'GenerateVideo',
  'render_pdf',
  'render_card',
  'send_file',
  'box_send_file',
  'canvas_create',
  'canvas_update',
]);

export type SemanticLoopTriggerReason =
  | 'consecutive_errors'
  | 'repeated_signature'
  | 'identical_outputs'
  | 'repeated_search_pattern'
  | 'high_step_fallback';

function normalizeLoopPath(raw: string): string {
  let s = raw.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  if (s.startsWith('/workspace/')) s = s.slice('/workspace/'.length);
  if (s.startsWith('./')) s = s.slice(2);
  return s || '.';
}

function normalizeLoopArgValue(value: unknown, keyHint?: string): unknown {
  if (typeof value === 'string') {
    const collapsed = value.trim().replace(/\s+/g, ' ');
    if (keyHint === 'path' || keyHint === 'cwd') {
      return normalizeLoopPath(collapsed);
    }
    return collapsed;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeLoopArgValue(item, keyHint === 'paths' ? 'path' : undefined));
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(rec).sort()) {
      if (rec[k] !== undefined) {
        out[k] = normalizeLoopArgValue(rec[k], k);
      }
    }
    return out;
  }
  return value;
}

function extractLoopCallTargets(tc: ToolCall): string[] {
  const args = tc.arguments ?? {};
  const targets: string[] = [];
  if (typeof args.path === 'string' && args.path.trim()) {
    const norm = normalizeLoopPath(args.path);
    const offset = typeof args.offset === 'number' && Number.isFinite(args.offset) ? `@${args.offset}` : '';
    targets.push(`path:${norm}${offset}`);
  }
  if (Array.isArray(args.paths)) {
    for (const p of args.paths) {
      if (typeof p === 'string' && p.trim()) targets.push(`path:${normalizeLoopPath(p)}`);
    }
  }
  if (Array.isArray(args.edits)) {
    for (const e of args.edits) {
      if (e && typeof e === 'object' && typeof (e as { path?: unknown }).path === 'string') {
        const p = (e as { path: string }).path.trim();
        if (p) targets.push(`path:${normalizeLoopPath(p)}`);
      }
    }
  }
  if (typeof args.cwd === 'string' && args.cwd.trim()) {
    targets.push(`cwd:${normalizeLoopPath(args.cwd)}`);
  }
  if (typeof args.pattern === 'string' && args.pattern.trim()) {
    targets.push(`pattern:${args.pattern.trim().replace(/\s+/g, ' ')}`);
  }
  if (typeof args.query === 'string' && args.query.trim()) {
    targets.push(`query:${args.query.trim().replace(/\s+/g, ' ')}`);
  }
  if (typeof args.url === 'string' && args.url.trim()) {
    targets.push(`url:${args.url.trim()}`);
  }
  if (typeof args.command === 'string' && args.command.trim()) {
    targets.push(`cmd:${args.command.trim().replace(/\s+/g, ' ')}`);
  }
  return targets;
}

function isTurnLoopUserBoundary(m: ChatMessage): boolean {
  if (m.role !== 'user' || isContextReminder(m)) return false;
  if (typeof m.content === 'string') {
    const trimmed = m.content.trimStart();
    if (trimmed.startsWith('<system-reminder>') || trimmed.startsWith('<system_reminder>')) {
      return false;
    }
  }
  return true;
}

function normalizeErrorFingerprintText(raw: unknown): string {
  return String(raw ?? '')
    .slice(0, 800)
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/0x[0-9a-f]+|\b[0-9a-f]{8,}\b/g, '<hex>')
    .replace(/\btmp[-_.]?[a-z0-9]+\b/g, '<tmp>')
    .replace(/(?:[a-z]:\\|\/)[^\s:'",)}\]]+/g, '<path>')
    .replace(/:\d+(?::\d+)?/g, ':#')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

/**
 * Determine whether `decideSemanticLoopProgress` should be consulted after the current step.
 * Avoids blocking healthy forward-progressing turns on decision-model calls while catching
 * consecutive failures, repeated normalized signatures, identical outputs, stagnant search loops,
 * and high-step fallback budgets (`>= 12`).
 */
export function shouldRunSemanticLoopCheck(params: {
  messages: ChatMessage[];
  stepIndex: number;
}): { run: boolean; reason?: SemanticLoopTriggerReason } {
  const { messages, stepIndex } = params;
  if (recentToolSteps(messages).length < 3) {
    return { run: false };
  }

  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isTurnLoopUserBoundary(messages[i]!)) {
      lastUserIdx = i;
      break;
    }
  }

  interface ParsedToolStep {
    signatures: Array<{ sig: string; mutating: boolean }>;
    toolNames: string[];
    toolNamesKey: string;
    targets: string[];
    hasError: boolean;
    hasMutatingSuccess: boolean;
    errorFingerprint: string;
    resultFingerprint: string;
  }

  const steps: ParsedToolStep[] = [];
  for (let i = lastUserIdx + 1; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role !== 'assistant' || !msg.toolCalls || msg.toolCalls.length === 0) continue;

    const toolMsgs: Array<Extract<ChatMessage, { role: 'tool' }>> = [];
    while (i + 1 < messages.length && messages[i + 1]!.role === 'tool') {
      i += 1;
      toolMsgs.push(messages[i] as Extract<ChatMessage, { role: 'tool' }>);
    }

    const signatures: Array<{ sig: string; mutating: boolean }> = [];
    const nameSet = new Set<string>();
    const targetSet = new Set<string>();
    let hasMutatingSuccess = false;

    const errorByCallId = new Map<string, boolean>();
    for (const tm of toolMsgs) {
      if (tm.toolCallId) errorByCallId.set(tm.toolCallId, tm.isError === true);
    }
    const anyToolError = toolMsgs.some((tm) => tm.isError === true);

    for (const tc of msg.toolCalls) {
      const mutating = SEMANTIC_LOOP_MUTATING_OR_DELIVERABLE_TOOLS.has(tc.name);
      const normArgs = canonicalJsonStringify(normalizeLoopArgValue(tc.arguments ?? {}));
      signatures.push({ sig: `${tc.name}:${normArgs}`, mutating });
      nameSet.add(tc.name);
      for (const t of extractLoopCallTargets(tc)) {
        targetSet.add(t);
      }
      if (mutating) {
        const failed = tc.id ? errorByCallId.get(tc.id) === true : anyToolError;
        if (!failed) hasMutatingSuccess = true;
      } else if (tc.name === 'box_exec' || tc.name === 'await_shell') {
        const cmd = typeof tc.arguments?.command === 'string' ? tc.arguments.command : '';
        const failed = tc.id ? errorByCallId.get(tc.id) === true : anyToolError;
        if (!failed && cmd && isVerificationCommand(cmd)) {
          hasMutatingSuccess = true;
        }
      }
    }

    const toolNames = [...nameSet].sort();
    const errorFingerprint = [...new Set(
      toolMsgs
        .filter((tm) => tm.isError === true)
        .map((tm) => `${tm.name ?? ''}:${normalizeErrorFingerprintText(tm.content)}`),
    )]
      .sort()
      .join('\n')
      .trim();
    const resultFingerprint = toolMsgs
      .map((tm) => `${tm.name ?? ''}:${tm.isError === true ? 'err' : 'ok'}:${String(tm.content ?? '').slice(0, 400)}`)
      .join('\n')
      .trim();

    steps.push({
      signatures,
      toolNames,
      toolNamesKey: toolNames.join('|'),
      targets: [...targetSet],
      hasError: anyToolError,
      hasMutatingSuccess,
      errorFingerprint,
      resultFingerprint,
    });
  }

  let lastMutatingSuccessIdx = -1;
  for (let i = 0; i < steps.length; i++) {
    if (steps[i]!.hasMutatingSuccess) {
      lastMutatingSuccessIdx = i;
    }
  }

  if (
    steps.length >= 2 &&
    lastMutatingSuccessIdx < steps.length - 2 &&
    steps.at(-1)!.hasError &&
    steps.at(-2)!.hasError &&
    steps.at(-1)!.errorFingerprint.length > 0 &&
    steps.at(-1)!.errorFingerprint === steps.at(-2)!.errorFingerprint
  ) {
    return { run: true, reason: 'consecutive_errors' };
  }

  const recentWindow = steps.slice(-6);
  const seenNonMutatingSigs = new Set<string>();
  const seenMutatingSigs = new Set<string>();
  for (let i = 0; i < recentWindow.length; i++) {
    const s = recentWindow[i]!;
    if (s.hasMutatingSuccess) {
      seenNonMutatingSigs.clear();
    }
    if (i === recentWindow.length - 1) {
      for (const { sig } of s.signatures) {
        if (seenNonMutatingSigs.has(sig) || seenMutatingSigs.has(sig)) {
          return { run: true, reason: 'repeated_signature' };
        }
      }
    } else {
      for (const { sig, mutating } of s.signatures) {
        if (mutating) seenMutatingSigs.add(sig);
        else seenNonMutatingSigs.add(sig);
      }
    }
  }

  if (steps.length >= 2) {
    const prev = steps.at(-2)!;
    const curr = steps.at(-1)!;
    if (
      !curr.hasMutatingSuccess &&
      !prev.hasMutatingSuccess &&
      curr.resultFingerprint.length > 0 &&
      curr.resultFingerprint === prev.resultFingerprint
    ) {
      return { run: true, reason: 'identical_outputs' };
    }
  }

  if (steps.length >= 3) {
    const tail3 = steps.slice(-3);
    if (tail3.every((s) => !s.hasMutatingSuccess)) {
      const priorTargets = new Set<string>();
      for (let i = lastMutatingSuccessIdx + 1; i < steps.length - 1; i++) {
        for (const t of steps[i]!.targets) priorTargets.add(t);
      }
      const [s0, s1, s2] = [tail3[0]!, tail3[1]!, tail3[2]!];
      if (
        s2.toolNamesKey === s1.toolNamesKey &&
        s1.toolNames.some((n) => s0.toolNames.includes(n)) &&
        s2.targets.length > 0 &&
        s2.targets.every((t) => priorTargets.has(t))
      ) {
        return { run: true, reason: 'repeated_search_pattern' };
      }
    }
  }

  const lastStep = steps.at(-1);
  if (
    !lastStep?.hasMutatingSuccess &&
    stepIndex >= SEMANTIC_LOOP_FALLBACK_MIN_STEP &&
    stepIndex % SEMANTIC_LOOP_FALLBACK_INTERVAL === 0
  ) {
    return { run: true, reason: 'high_step_fallback' };
  }

  return { run: false };
}

function hasCleanToolResultBoundary(msgs: readonly ChatMessage[]): boolean {
  let idx = msgs.length - 1;
  while (idx >= 0) {
    const m = msgs[idx]!;
    if (m.role === 'user' && isContextReminder(m)) {
      idx -= 1;
      continue;
    }
    break;
  }
  if (idx < 0 || msgs[idx]!.role !== 'tool') return false;
  const answeredIds = new Set<string>();
  while (idx >= 0) {
    const m = msgs[idx]!;
    if (m.role !== 'tool') break;
    if (m.toolCallId) answeredIds.add(m.toolCallId);
    idx -= 1;
  }
  const asst = idx >= 0 ? msgs[idx] : undefined;
  if (!asst || asst.role !== 'assistant') return false;
  const tcs = asst.toolCalls;
  if (!Array.isArray(tcs) || tcs.length === 0) return false;
  return tcs.every((tc) => !tc.id || answeredIds.has(tc.id));
}

interface TurnStepsDeps extends TurnToolBatchDeps, StepRequestDeps, StepUsageDeps, TurnRetryDeps {
  turns: TurnLifecycle;
  isAgentAlive: (id: string) => boolean;
  isAgentGoneForeignKeyError: (err: unknown) => boolean;
  getSentPrefixState: (key: string) => SentPrefixState | null;
  buildWarmCompactionPrefix: ChatHistory['buildWarmCompactionPrefix'];
  buildVisionObservationMessage: TurnAttachments['buildVisionObservationMessage'];
  appendReplyToPrompt: (agentId: string, text: string, replyTo?: string) => string;
  executeTurn: (agentId: string, userId: string, prompt: string, regeneratedFromEntryId?: string,
    options?: TurnOptions) => Promise<void>;
  handOffMainTurnToBackground?: WorkerDelegation['handOffMainTurnToBackground'];
  requeueHiddenTurn?: (agentId: string, userId: string, prompt: string, opts: HiddenTurnOptions) => void;
  getLastUserTurnAtMs?: (agentId: string) => number;
  onBackgroundJobReported?: (agentId: string, jobId: string) => void;
}

interface TurnSteps extends ToolInteraction {
  turn: TurnGeneration;
  turnOpts?: TurnOptions;
  messages: ChatMessage[];
  scenario?: ScenarioKey;
  prefixCacheScenario?: ScenarioKey;
  shareParentPrefixForAutomation?: boolean;
  ephemeralTailHash?: string;
  routeSnapshot: TurnRouteSnapshot;
  lastUserPromptText: string;
  isHiddenTurn: boolean;
  isSilenceAllowedTurn: boolean;
}

/** Own the steering inbox through the final step, including any tool wait and max-step wrap-up.
 * Keep the awaits and generation fences together so a cancelled sample cannot commit a prefix. */
export async function runTurnSteps(deps: TurnStepsDeps, params: TurnSteps) {
  const {
    conversation, speaker, userId, requestId, isGroup, author, regeneratedFromEntryId, turn, turnOpts,
    messages, scenario, routeSnapshot, lastUserPromptText, isHiddenTurn, isSilenceAllowedTurn,
  } = params;
  const convId = conversation.id;
  const { signal } = turn;
  const agg: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  const delivery = new TurnDelivery(
    deps.turns,
    convId,
    isSilenceAllowedTurn,
    deps.onBackgroundJobReported ? (jobId) => deps.onBackgroundJobReported?.(convId, jobId) : undefined,
  );
  const lastUserTurnAtMs = deps.getLastUserTurnAtMs?.(convId) ?? 0;
  const dedupeHiddenReplies =
    Boolean(isHiddenTurn) &&
    !isGroup &&
    !turnOpts?.groupRelay &&
    !turnOpts?.groupSpeakerIds;
  const isDuplicateHiddenReply = dedupeHiddenReplies
    ? (text: string) => isDuplicateOfRecentBotReply(deps.db, convId, text, lastUserTurnAtMs)
    : undefined;
  const hasRecentVisibleReply = dedupeHiddenReplies
    ? () => {
        const sinceMs = Math.max(Date.now() - HIDDEN_REPLY_DEDUPE_WINDOW_MS, lastUserTurnAtMs);
        return deps.db.getRecentVisibleBotReplyTexts(convId, sinceMs).length > 0;
      }
    : undefined;
  const streamingRepliesEnabled = deps.db.getHostSettings(conversation.ownerUserId).streamingReplies === true;
  const turnState = new TurnStateHandle({ maxSteps: resolveMaxSteps() });
  const verificationTracker = new TurnVerificationTracker();
  const explorationTracker = new ExplorationBudgetTracker();
  const repeatTracker = new RepeatToolReminderTracker();
  const timeoutSuspension = new ToolTimeoutSuspension();
  const turnToolNamesUsed: string[] = [];
  const effectivePrefixScenario = 'prefixCacheScenario' in params ? params.prefixCacheScenario : scenario;
  const prefixCacheKey = `${convId}:${speaker.id}:${effectivePrefixScenario ?? 'chat'}`;
  let sentState: SentPrefixState | null = deps.getSentPrefixState(prefixCacheKey);
  const addReminder = (message: ChatMessage) => messages.push(turnReminder(message));
  let currentTargetUserEntryId = turnOpts?.targetUserEntryId;
  let currentTargetUserSeq = turnOpts?.targetUserSeq;
  const getDefaultReplyTo = (): string | undefined => {
    if (isGroup) return undefined;
    return resolveCatchUpReplyTarget(deps.db, convId, currentTargetUserEntryId, currentTargetUserSeq, {
      currentRequestId: requestId,
      originRequestIds: turnOpts?.originRequestIds,
      originSubagentIds: turnOpts?.originSubagentIds,
    });
  };

  function appendStopNotice(content: string) {
    const replyTo = getDefaultReplyTo();
    const entry = deps.db.appendTranscriptEntry(convId, {
      kind: 'send-message',
      id: `reply-${uuid().slice(0, 12)}`,
      streaming: false,
      requestId,
      ...(author ? { author } : {}),
      ...(replyTo ? { replyTo } : {}),
      message: { type: 'text', content },
      timestampMs: Date.now(),
    });
    deps.bus.publish(
      'transcript',
      { type: 'appended', agentId: convId, entry },
      { ownerUserId: conversation.ownerUserId, agentId: convId },
    );
    delivery.recordVisibleReply(content);
  }

  turn.assertLive();
  const turnTaskIntent = !isHiddenTurn ? summarizeTaskIntent(lastUserPromptText, 44) : '';
  let progressPrompt = lastUserPromptText;
  const steerHandle: TurnSteerHandle | null = !isGroup
    ? deps.turnSteer.registerTurn(convId, turnTaskIntent || undefined)
    : null;
  const sealSteering = (discard = false) => {
    if (!steerHandle) return;
    const leftover = deps.turnSteer.unregisterTurn(convId, steerHandle);
    if (!leftover.length || deps.pendingWorkLedger.shuttingDown || !deps.db.db.open) return;
    if (discard) {
      for (const s of leftover) if (s.pendingWorkKey) deps.pendingWorkLedger.endTurn(s.pendingWorkKey);
      return;
    }
    // The user entries already exist. Hand the batch to one successor without
    // admitting them again, injecting only messages absent from the transcript.
    const hidden = leftover
      .filter((s) => !s.entryId)
      .map((s) => deps.appendReplyToPrompt(convId, s.text, s.replyTo))
      .join('\n\n');
    const [pendingWorkKey, ...merged] = leftover.flatMap((s) => s.pendingWorkKey ? [s.pendingWorkKey] : []);
    for (const key of merged) deps.pendingWorkLedger.endTurn(key);
    let maxLeftoverSeq = 0;
    let maxLeftoverEntryId: string | undefined;
    for (const s of leftover) {
      if (!s.entryId) continue;
      const entrySeq = deps.db.getTranscriptEntry(convId, s.entryId)?.seq;
      if (typeof entrySeq === 'number' && entrySeq > maxLeftoverSeq) {
        maxLeftoverSeq = entrySeq;
        maxLeftoverEntryId = s.entryId;
      }
    }
    void deps.executeTurn(convId, userId, leftover.map((s) => s.text).join('\n\n'), undefined, {
      pendingWorkKey,
      priority: 'user',
      ...(maxLeftoverSeq > 0 ? { targetUserSeq: maxLeftoverSeq } : {}),
      ...(maxLeftoverEntryId ? { targetUserEntryId: maxLeftoverEntryId } : {}),
      hiddenPrompt: hidden || undefined,
    });
  };
  if (steerHandle) turn.setSteeringSeal(sealSteering);
  const isPotentiallyExcludableAutomation =
    turnOpts?.role === 'automation' && Boolean(turnOpts?.hiddenPrompt) && !isGroup;
  const stagedActivatedTools = isPotentiallyExcludableAutomation ? new Set<string>() : null;
  if (stagedActivatedTools && turnOpts?.turnOutcome) {
    const speakerId = speaker.id !== convId ? speaker.id : undefined;
    registerPendingDeferredToolCommit(turnOpts.turnOutcome, () => {
      if (stagedActivatedTools.size > 0) {
        deps.history.activateDeferredTools(convId, [...stagedActivatedTools], speakerId);
      }
    });
  }
  const retries = createTurnRetries(deps, {
    conversation, speaker, turnOpts, signal, messages, turnToolNamesUsed, addReminder, steerHandle,
    turnState, delivery, verificationTracker, isHiddenTurn: dedupeHiddenReplies, isSilenceAllowedTurn,
    isDuplicateHiddenReply,
  });
  if (
    !isHiddenTurn &&
    !turnOpts?.isOnboarding &&
    turnOpts?.role !== 'automation' &&
    !deps.isDemoLlmMode() &&
    !isExactConstrainedReplyPrompt(progressPrompt)
  ) {
    const contagion = detectRecentSilentToolContagion(messages, {
      estimatedTokens: () => sentState?.rebuiltTokens ?? estimateChatMessagesSize(messages).tokens,
      reusablePrefixMessages: sentState?.messages,
    });
    if (contagion.shouldReinforce) {
      const reinforcement = turnReminder(buildStepZeroKickoffReinforcement(progressPrompt));
      let insertIdx = messages.length - 1;
      while (insertIdx > 0 && messages[insertIdx - 1]?.role === 'user') {
        insertIdx -= 1;
      }
      if (insertIdx >= 0 && messages[insertIdx]?.role === 'user') {
        messages.splice(insertIdx, 0, reinforcement);
      } else {
        addReminder(reinforcement);
      }
    }
  }
  let loopBrokeEarly = false;
  let handedOffOrRequeued = false;
  let allToolsReadOnly = true;
  let lastStepExecutedToolCalls = false;
  let lastStepWasCuaVisual = false;
  let steeredByUser = false;
  let pendingSteerOnlyRetry = false;
  let completedToolSteps = 0;
  let lastOfferedTools: ToolSpec[] = [];
  let lastBaseToolCount: number | undefined;
  let lastCandidateForHandoff: StepCandidate | null = null;
  let lastSemanticCheckStep = -1;
  let bgSummaryAttemptedThisTurn = false;
  const stepRequestTurnCache = createStepRequestTurnCache();

  let currentStepSignal: AbortSignal | undefined;
  const kickoffGuard = createInFlightKickoffGuard(
    { db: deps.db, bus: deps.bus },
    {
      convId,
      ownerUserId: conversation.ownerUserId,
      requestId,
      author,
      delivery,
      isGroup,
      isHiddenTurn,
      turnOpts,
      signal,
      getStepSignal: () => currentStepSignal,
      isAgentAlive: () => deps.isAgentAlive(convId),
      isDemoLlmMode: () => deps.isDemoLlmMode(),
      getTargetUserPrompt: () => progressPrompt,
      getCatchUpReplyTo: getDefaultReplyTo,
    },
  );
  delivery.setOnVisible(() => kickoffGuard.cancel());

  const autoHandoffEnabled = process.env.ROKBOT_AUTO_BG_TURN_HANDOFF !== '0';
  const autoHandoffSteps = Math.max(1, Number(process.env.ROKBOT_AUTO_BG_TURN_STEPS ?? 8));
  const autoHandoffMinElapsedMs = Math.max(0, Number(process.env.ROKBOT_AUTO_BG_TURN_MIN_ELAPSED_MS ?? 30_000));
  const autoHandoffMaxElapsedMs = Math.max(0, Number(process.env.ROKBOT_AUTO_BG_TURN_MS ?? 60_000));

  const isPreemptableHiddenTurn = (): boolean =>
    Boolean(isHiddenTurn && !turnOpts?.requireVisibleReply && !isGroup && !turnOpts?.isOnboarding && turnOpts?.role !== 'automation');

  const isHandoffEligible = (justRanTools?: readonly ToolCall[]): boolean => {
    if (!autoHandoffEnabled || !deps.handOffMainTurnToBackground) return false;
    if (isGroup || turnOpts?.isOnboarding || turnOpts?.role === 'automation') return false;
    const yieldRequested = Boolean(steerHandle && deps.turnSteer.isYieldRequested(convId, steerHandle));
    if (isHiddenTurn && (!yieldRequested || Boolean(turnOpts?.requireVisibleReply))) return false;
    if (deps.isDemoLlmMode() || signal.aborted || delivery.shouldEndTurn) return false;
    if (completedToolSteps < 1 || lastOfferedTools.length === 0) return false;
    if (isExactConstrainedReplyPrompt(progressPrompt)) return false;
    const goal = deps.db.getAgentGoal(convId);
    if (goal && goal.mode === 'same_session' && goal.status === 'active') return false;
    if (turnState.maxSteps - turnState.stepIndex - 1 < 1) return false;
    if (justRanTools?.some((tc) => NO_HANDOFF_TOOL_NAMES.has(tc.name))) return false;
    return hasCleanToolResultBoundary(messages);
  };

  const tryHandOffToBackground = (): boolean => {
    if (!deps.handOffMainTurnToBackground) return false;
    const yieldRequested = Boolean(steerHandle && deps.turnSteer.isYieldRequested(convId, steerHandle));
    if (kickoffGuard.shouldEmitBeforeHandoff(yieldRequested)) {
      kickoffGuard.emitBeforeHandoff(progressPrompt);
    }
    const mainTurnDeliveredSubstantiveReply = delivery.hasSubstantiveNonProgressReply(160);
    const res = deps.handOffMainTurnToBackground({
      parentAgentId: speaker.id,
      conversationAgentId: convId,
      userId,
      prompt: turnTaskIntent || progressPrompt.slice(0, 300),
      requireParentReport:
        (!isHiddenTurn || Boolean(turnOpts?.requireVisibleReply)) && !mainTurnDeliveredSubstantiveReply,
      ...(currentTargetUserEntryId ? { targetUserEntryId: currentTargetUserEntryId } : {}),
      ...(currentTargetUserSeq ? { targetUserSeq: currentTargetUserSeq } : {}),
      originRequestIds: [...new Set([...(turnOpts?.originRequestIds ?? []), requestId])].slice(-16),
      ...(progressPrompt ? { targetUserPrompt: progressPrompt.slice(0, 400) } : {}),
      handoff: {
        messages: messages.map(cloneMessagePreservingMarkers),
        sentState,
        tools: lastOfferedTools,
        routeSnapshot,
        ...(lastCandidateForHandoff?.providerId ? { providerId: lastCandidateForHandoff.providerId } : {}),
        ...(lastCandidateForHandoff?.profileId ? { profileId: lastCandidateForHandoff.profileId } : {}),
        ...(lastCandidateForHandoff?.model ? { model: lastCandidateForHandoff.model } : {}),
        maxRemainingSteps: Math.max(1, turnState.maxSteps - turnState.stepIndex - 1),
      },
    });
    return res.ok;
  };

  if (steerHandle) {
    deps.turnSteer.setCanYieldHandoff(
      convId,
      steerHandle,
      () => isHandoffEligible() || (isPreemptableHiddenTurn() && !delivery.visible && completedToolSteps === 0),
    );
  }

  try {
    for (turnState.stepIndex = 0; turnState.stepIndex < turnState.maxSteps; turnState.stepIndex++) {
      lastStepExecutedToolCalls = false;
      if (signal.aborted) {
        loopBrokeEarly = true;
        break;
      }
      retries.beginStep();
      if (steerHandle) {
        deps.turnSteer.setStepIndex(convId, steerHandle, turnState.stepIndex + 1);
        if (deps.turnSteer.hasPending(convId)) {
          let steeredAny = false;
          while (true) {
            const steers = deps.turnSteer.pending(convId, steerHandle);
            if (steers.length === 0) break;
            for (const s of steers) {
              const steerPrompt = deps.appendReplyToPrompt(convId, s.text, s.replyTo);
              if (!deps.turnSteer.consume(convId, steerHandle, s)) continue;
              messages.push({ role: 'user', content: steerPrompt });
              progressPrompt = s.text;
              if (s.entryId) {
                currentTargetUserEntryId = s.entryId;
                const steeredSeq = deps.db.getTranscriptEntry(convId, s.entryId)?.seq;
                if (typeof steeredSeq === 'number' && steeredSeq > 0) {
                  currentTargetUserSeq = steeredSeq;
                }
                turn.recordSteeredEntryId(s.entryId);
                const tsEntry = deps.db.getTranscriptEntry(convId, `ts-${turn.id}`);
                if (tsEntry && tsEntry.kind === 'turn-started') {
                  deps.db.updateTranscriptEntry(
                    convId,
                    { ...tsEntry, steeredEntryIds: [...turn.steeredEntryIds] } as TolerantTranscriptEntry,
                    { skipSearchIndex: true, knownSeq: tsEntry.seq, knownTimestampMs: tsEntry.timestampMs },
                  );
                }
              }
              // The active turn now owns this input and its transcript context.
              if (s.pendingWorkKey) deps.pendingWorkLedger.endTurn(s.pendingWorkKey);
              steeredAny = true;
            }
          }
          const wasSteerOnlyWait = pendingSteerOnlyRetry || delivery.shouldEndTurn;
          pendingSteerOnlyRetry = false;
          if (steeredAny) {
            steeredByUser = true;
            delivery.onSteer();
            retries.onSteer(isGroup);
            explorationTracker.reset();
            repeatTracker.reset();
            lastSemanticCheckStep = -1;
          } else if (wasSteerOnlyWait) {
            loopBrokeEarly = true;
            break;
          }
        }
      }

      const stepStartMs = Date.now();
      const stepAbort = new AbortController();
      const promoteAbort = new AbortController();
      // Composition outlives model streaming and remains attached through every
      // prefetched read, tool, approval decision and result in this step.
      const stepSignal = AbortSignal.any([signal, stepAbort.signal]);
      currentStepSignal = stepSignal;
      turn.assertLive();
      let pivoted = false;
      if (steerHandle) deps.turnSteer.setStepPivot(convId, steerHandle, () => {
        pivoted = true;
        stepAbort.abort(new DOMException('User redirected this step', 'AbortError'));
      });

      const requestDeps = isGroup || stagedActivatedTools ? {
        ...deps,
        history: Object.assign(Object.create(deps.history), {
          getEffectiveActivatedTools: (id: string) => {
            const base = deps.history.getEffectiveActivatedTools(id, isGroup ? speaker.id : undefined);
            if (!stagedActivatedTools || stagedActivatedTools.size === 0) return base;
            const merged = new Set(base);
            for (const name of stagedActivatedTools) merged.add(name);
            return merged;
          },
        }) as typeof deps.history,
      } : deps;
      const request = prepareStepRequest(requestDeps, {
        ...params, sentState, lastStepWasCuaVisual, stepSignal, promoteSignal: promoteAbort.signal, dedupeHiddenReplies,
        defaultReplyTo: getDefaultReplyTo,
        ...(currentTargetUserEntryId ? { targetUserEntryId: currentTargetUserEntryId } : {}),
        turnCache: stepRequestTurnCache,
      });
      const { stepScenario, stepRouteSnapshot, stepEffortOverride, offeredTools, baseToolCount, offeredToolNames, hasDeferredTools, stepTools } = request;
      lastOfferedTools = offeredTools;
      lastBaseToolCount = baseToolCount;
      const plan = await request.plan.catch((error) => {
        // A pivot can arrive while an image is being compressed, before the
        // provider stream's error handler has been installed.
        if (pivoted && !signal.aborted) return null;
        throw error;
      });
      turn.assertLive();
      if (!plan || pivoted) {
        turnState.stepIndex--;
        continue;
      }
      const promptAssemblyMs = Math.max(0, Date.now() - stepStartMs);
      const pendingDraft = retries.takeDraft();
      let lastCandidateInfo = request.initialCandidate;
      let seenCandidateProfileId: string | null = null;
      const effectiveHiddenDedupe = steeredByUser ? false : dedupeHiddenReplies;
      const effectiveSilenceAllowed = steeredByUser ? isGroup : isSilenceAllowedTurn;
      const stream = createStepStream(deps, {
        ...params, stepSignal, stepAbort, stepTools, steerHandle, delivery, streamingRepliesEnabled,
        pendingDraft, dedupeContinuationPrefix: pendingDraft?.text,
        isOnboarding: turnOpts?.isOnboarding, isHiddenTurn: effectiveHiddenDedupe,
        isSilenceAllowedTurn: effectiveSilenceAllowed, verifyingReply: retries.verifyingReply,
        defaultReplyTo: getDefaultReplyTo,
        hasRecentVisibleReply: effectiveHiddenDedupe ? hasRecentVisibleReply : undefined,
        isDuplicateHiddenReply: effectiveHiddenDedupe ? isDuplicateHiddenReply : undefined,
        onFirstSignal: (!isHiddenTurn || steeredByUser) && !retries.verifyingReply
          ? (kind, toolName) => {
              deps.bus.publish(
                'transcript',
                {
                  type: 'appended',
                  agentId: convId,
                  entry: {
                    kind: 'tool-progress',
                    id: `prog-${requestId}-${turnState.stepIndex}`,
                    requestId,
                    phase: kind,
                    ...(toolName ? { toolName } : {}),
                    ephemeral: true,
                    streaming: true,
                    timestampMs: Date.now(),
                  },
                },
                { ownerUserId: conversation.ownerUserId, agentId: convId },
              );
            }
          : undefined,
      });
      const usage = createStepUsage(deps, {
        convId, userId, turnId: turn.id, requestId, botId: speaker.id, stepIndex: turnState.stepIndex, stepStartMs,
        promptAssemblyMs, stepScenario, stepEffortOverride, stepCompactionSeq: request.stepCompactionSeq,
        offeredTools, baseToolCount, prefixCacheKey, ephemeralTailHash: params.ephemeralTailHash,
        skipPrefixCommit: retries.turnLocalCompacted, plan, agg,
      });
      let retryProgressSnap: {
        retryTag: string;
        stepText: string;
      } | null = null;
      const clearRetryProgress = () => {
        if (!retryProgressSnap) return;
        const { retryTag, stepText } = retryProgressSnap;
        retryProgressSnap = null;
        patchAgentActiveProgress(deps, {
          agentId: convId,
          ownerUserId: conversation.ownerUserId,
          mutate: (_cur, curAp) => {
            const curRetryStep = curAp?.retryStep as
              | { retryTag?: unknown; detail?: unknown; activeRetries?: unknown }
              | undefined;
            const prevList = Array.isArray(curRetryStep?.activeRetries)
              ? (curRetryStep!.activeRetries as Array<{ retryTag?: unknown; detail?: unknown }>)
                  .filter(
                    (entry): entry is { retryTag: string; detail: string } =>
                      Boolean(entry && typeof entry.retryTag === 'string' && typeof entry.detail === 'string'),
                  )
              : typeof curRetryStep?.retryTag === 'string' && typeof curRetryStep?.detail === 'string'
                ? [{ retryTag: curRetryStep.retryTag, detail: curRetryStep.detail }]
                : [];
            if (!prevList.some((entry) => entry.retryTag === retryTag)) {
              return null;
            }
            const remaining = prevList.filter((entry) => entry.retryTag !== retryTag);
            const strippedAp: Record<string, unknown> = { ...(curAp ?? {}) };
            if (remaining.length > 0) {
              const nextActive = remaining[remaining.length - 1]!;
              strippedAp.retryStep = {
                retryTag: nextActive.retryTag,
                detail: nextActive.detail,
                activeRetries: remaining,
              };
              if (strippedAp.currentStep === stepText) strippedAp.currentStep = nextActive.detail;
              if (strippedAp.summary === stepText) strippedAp.summary = nextActive.detail;
            } else {
              delete strippedAp.retryStep;
              if (strippedAp.currentStep === stepText) delete strippedAp.currentStep;
              if (strippedAp.summary === stepText) delete strippedAp.summary;
              if (strippedAp.title === stepText) delete strippedAp.title;
            }
            return { activeProgress: strippedAp, recompute: true, publish: true };
          },
        });
      };
      try {
        for await (const { event, candidate } of deps.router.streamWithFallback(
          speaker.id,
          {
            messages: plan.messages,
            tools: offeredTools,
            toolOrder: 'session',
            baseToolCount,
            ...(stepEffortOverride ? { effort: stepEffortOverride } : {}),
            signal: stepSignal,
            retryBudget: isHiddenTurn ? 'background' : 'interactive',
            onToolCallStart: (name) => stream.onToolCallStart(name),
            onSpeculativeToolsReset: () => stream.resetPreVisibleAttempt(),
            onRetryDelay: ({ attempt, delayMs, status }) => {
              usage.noteRetry();
              if (isHiddenTurn) return;
              patchAgentActiveProgress(deps, {
                agentId: convId,
                ownerUserId: conversation.ownerUserId,
                requireRunning: true,
                mutate: (cur, existingAp) => {
                  const existingRetry = existingAp?.retryStep as
                    | { retryTag?: unknown; detail?: unknown; activeRetries?: unknown }
                    | undefined;
                  if (
                    existingAp?.kind === 'needs_you' ||
                    existingAp?.phase === 'blocked' ||
                    cur.awaitingUserResponse != null
                  ) {
                    return null;
                  }
                  const retryTag = `retry:${speaker.id}:${requestId}:${turnState.stepIndex}:${attempt}`;
                  const waitSec = Math.max(1, Math.ceil(delayMs / 1000));
                  const stepText = status === 429 || status === 503
                    ? `服务繁忙，${waitSec}s 后自动重试…`
                    : `连接波动，${waitSec}s 后自动重试…`;
                  const priorRetries = Array.isArray(existingRetry?.activeRetries)
                    ? (existingRetry!.activeRetries as Array<{ retryTag?: unknown; detail?: unknown }>)
                        .filter(
                          (entry): entry is { retryTag: string; detail: string } =>
                            Boolean(
                              entry &&
                                typeof entry.retryTag === 'string' &&
                                typeof entry.detail === 'string' &&
                                entry.retryTag !== retryTag,
                            ),
                        )
                    : typeof existingRetry?.retryTag === 'string' &&
                        typeof existingRetry?.detail === 'string' &&
                        existingRetry.retryTag !== retryTag
                      ? [{ retryTag: existingRetry.retryTag, detail: existingRetry.detail }]
                      : [];
                  const activeRetries = [...priorRetries, { retryTag, detail: stepText }];
                  retryProgressSnap = { retryTag, stepText };
                  const hasExistingTitle = typeof existingAp?.title === 'string' && existingAp.title.trim().length > 0;
                  const hasExistingSummary = typeof existingAp?.summary === 'string' && existingAp.summary.trim().length > 0;
                  const baseAp: Record<string, unknown> = { ...(existingAp ?? {}) };
                  // Only clear finished-tool liveStep on 1:1 turns when steerHook reports no active tool
                  if (!isGroup && !deps.db.getLiveStepForAgent?.(convId)) {
                    delete baseAp.liveStep;
                  }
                  return {
                    activeProgress: {
                      done: 0,
                      total: 0,
                      open: 0,
                      blocked: 0,
                      runningWorkers: 0,
                      ...baseAp,
                      phase: typeof existingAp?.phase === 'string' && existingAp.phase === 'blocked' ? 'blocked' : 'working',
                      kind:
                        typeof existingAp?.kind === 'string' && existingAp.kind !== 'idle' && existingAp.kind !== 'tasks'
                          ? existingAp.kind
                          : 'live_step',
                      title: hasExistingTitle ? existingAp!.title : (turnTaskIntent || stepText),
                      // Preserve active sibling tool's currentStep when a sibling liveStep already owns display
                      currentStep: baseAp.liveStep ? (typeof existingAp?.currentStep === 'string' && existingAp.currentStep ? existingAp.currentStep : stepText) : stepText,
                      summary: hasExistingSummary ? existingAp!.summary : (turnTaskIntent || stepText),
                      retryStep: {
                        retryTag,
                        detail: stepText,
                        activeRetries,
                      },
                    },
                    recompute: true,
                    publish: true,
                  };
                },
              });
            },
            onRetrySettled: clearRetryProgress,
            metadata: {
              agentId: convId,
              botId: speaker.id,
              botName: speaker.name,
              isGroup,
              ...(userId ? { tenantKey: userId } : {}),
            },
          },
          stepScenario,
          stepRouteSnapshot,
          plan.selectMessagesForProvider,
        )) {
          stepSignal.throwIfAborted();
          if (seenCandidateProfileId !== null && candidate.profileId !== seenCandidateProfileId) {
            usage.noteFailover();
          }
          seenCandidateProfileId = candidate.profileId;
          lastCandidateInfo = candidate;
          lastCandidateForHandoff = candidate;
          if (event.type === 'usage') usage.record(candidate, event.usage, stream.visibleFirstTokenMs);
          else stream.accept(event, candidate);
          if (stream.loopDetected) break;
        }
        stream.finish();
        usage.finish(lastCandidateInfo, stream);
      } catch (err) {
        stepTools.discardAll();
        if ((pivoted || stream.preempted) && !signal.aborted) {
          usage.preempt();
          usage.finalizeDiagnostic({
            status: 'preempted',
            candidate: lastCandidateInfo,
            stream,
            hostVersion: deps.hostVersion,
          });
          if (
            !pivoted &&
            stream.preempted &&
            steerHandle &&
            deps.turnSteer.isYieldRequested(convId, steerHandle)
          ) {
            currentStepSignal = undefined;
            if (isHandoffEligible() && tryHandOffToBackground()) {
              handedOffOrRequeued = true;
              loopBrokeEarly = true;
              break;
            }
            if (isPreemptableHiddenTurn() && !delivery.visible && completedToolSteps === 0 && deps.requeueHiddenTurn && turnOpts?.hiddenPrompt) {
              deps.requeueHiddenTurn(convId, userId, turnOpts.hiddenPrompt, {
                role: turnOpts.role,
                contextNotice: turnOpts.contextNotice,
                backgroundJobId: turnOpts.backgroundJobId,
                proactiveTurn: turnOpts.proactiveTurn,
                groupSpeakerIds: turnOpts.groupSpeakerIds,
                targetUserSeq: turnOpts.targetUserSeq,
                targetUserEntryId: turnOpts.targetUserEntryId,
                originRequestIds: turnOpts.originRequestIds,
                originSubagentIds: turnOpts.originSubagentIds,
                requireVisibleReply: turnOpts.requireVisibleReply,
              });
              handedOffOrRequeued = true;
              loopBrokeEarly = true;
              break;
            }
          }
          turnState.stepIndex--;
          continue;
        }
        const message = err instanceof Error ? err.message : String(err);
        usage.finish(lastCandidateInfo, stream, message);
        usage.finalizeDiagnostic({
          status: signal.aborted ? 'cancelled' : 'error',
          candidate: lastCandidateInfo,
          stream,
          errorCategory: message.slice(0, 64),
          hostVersion: deps.hostVersion,
        });
        // The loop detector aborts just this sample. Its nudge is handled after cleanup.
        // Note: router/stream.ts already retries pre-visible transient disconnects before throwing.
        if (!stream.loopDetected) {
          if (!signal.aborted && !pivoted) {
            retries.finalizePartialDraftOnFailure(stream);
            if (!stream.stopReason && !hasVisibleText(stream.reply.draft.text)) {
              stream.resetSpeculativeTools();
            }
          }
          if (signal.aborted || hasVisibleText(stream.reply.draft.text) || stream.toolCalls.length) {
            if (!signal.aborted) turnState.recordAbandonedStep(message);
            throw err;
          }
          const overflow = retries.tryOverflow(err, message, lastCandidateInfo);
          if (overflow) {
            const compacted = await overflow;
            turn.assertLive();
            if (pivoted) {
              turnState.stepIndex--;
              continue;
            }
            if (compacted) {
              sentState = null;
              retries.applyCompaction(compacted);
              stepRequestTurnCache.invalidateCompaction();
              bgSummaryAttemptedThisTurn = false;
              turnState.stepIndex--;
              continue;
            }
          }
          retries.retryDecodeOrThrow(err, message);
          turnState.stepIndex--;
          continue;
        }
      } finally {
        clearRetryProgress();
        stream.dispose(signal.aborted || pivoted);
      }

      turn.assertLive();
      if (pivoted || stream.preempted) {
        usage.finalizeDiagnostic({
          status: signal.aborted ? 'cancelled' : 'preempted',
          candidate: lastCandidateInfo,
          stream,
          hostVersion: deps.hostVersion,
        });
        if (
          !pivoted &&
          stream.preempted &&
          steerHandle &&
          deps.turnSteer.isYieldRequested(convId, steerHandle)
        ) {
          currentStepSignal = undefined;
          if (isHandoffEligible() && tryHandOffToBackground()) {
            handedOffOrRequeued = true;
            loopBrokeEarly = true;
            break;
          }
          if (isPreemptableHiddenTurn() && !delivery.visible && completedToolSteps === 0 && deps.requeueHiddenTurn && turnOpts?.hiddenPrompt) {
            deps.requeueHiddenTurn(convId, userId, turnOpts.hiddenPrompt, {
              role: turnOpts.role,
              contextNotice: turnOpts.contextNotice,
              backgroundJobId: turnOpts.backgroundJobId,
              proactiveTurn: turnOpts.proactiveTurn,
              groupSpeakerIds: turnOpts.groupSpeakerIds,
              targetUserSeq: turnOpts.targetUserSeq,
              targetUserEntryId: turnOpts.targetUserEntryId,
              originRequestIds: turnOpts.originRequestIds,
              originSubagentIds: turnOpts.originSubagentIds,
              requireVisibleReply: turnOpts.requireVisibleReply,
            });
            handedOffOrRequeued = true;
            loopBrokeEarly = true;
            break;
          }
        }
        turnState.stepIndex--;
        continue;
      }
      sentState = usage.commit(lastCandidateInfo, stream);
      const action = retries.settle(stream, offeredToolNames, { hasDeferredTools });
      if (action === 'retry') {
        usage.finalizeDiagnostic({
          status: signal.aborted ? 'cancelled' : 'ok',
          candidate: lastCandidateInfo,
          stream,
          toolExecutionMs: null,
          hostVersion: deps.hostVersion,
        });
        pendingSteerOnlyRetry = messages.at(-1)?.role === 'assistant';
        continue;
      }
      pendingSteerOnlyRetry = false;
      if (action === 'stop') {
        usage.finalizeDiagnostic({
          status: signal.aborted ? 'cancelled' : 'ok',
          candidate: lastCandidateInfo,
          stream,
          toolExecutionMs: null,
          hostVersion: deps.hostVersion,
        });
        const mustDeliverFallback =
          !signal.aborted &&
          !delivery.hasSubstantiveReply &&
          !turnOpts?.isOnboarding &&
          !isGroup &&
          (Boolean(turnOpts?.requireVisibleReply) ||
            (!isSilenceAllowedTurn &&
              !retries.stoppedByIntentionalSilence &&
              (stream.loopDetected || !hasVisibleText(stream.reply.draft.text)))) &&
          !retries.stoppedByDuplicateHiddenReply;
        if (mustDeliverFallback) {
          appendStopNotice(
            /[\u4e00-\u9fff]/.test(lastUserPromptText || progressPrompt)
              ? '我暂时没有生成有效回复，请再说一句或重试一下，我马上处理。'
              : 'I was unable to produce a complete response just now. Please reply or retry and I will pick this right up.',
          );
        }
        loopBrokeEarly = true;
        break;
      }

      const { toolCalls, reply } = stream;
      reply.clearComposing();
      turnState.hadToolWork = true;
      for (const tc of toolCalls) turnToolNamesUsed.push(tc.name);
      retries.clearMidStreamContinuation();
      messages.push(stream.assistantMessage(lastCandidateInfo));
      if (lastCandidateInfo?.providerId && lastCandidateInfo?.model) {
        stepTools.setActiveModel({
          providerId: lastCandidateInfo.providerId,
          model: lastCandidateInfo.model,
          ...(lastCandidateInfo.profileId ? { profileId: lastCandidateInfo.profileId } : {}),
        });
      }

      const batch = createTurnToolBatch(deps, {
        conversation, speaker, userId, requestId, isGroup, author, regeneratedFromEntryId,
        role: turnOpts?.role,
        automationRun: turnOpts?.automationRun,
        approvalExpiredFallback: turnOpts?.approvalExpiredFallback,
        turn, stepSignal, turnState, steerHandle, turnTaskIntent, pendingWorkKey: turnOpts?.pendingWorkKey,
        toolCallCount: turnToolNamesUsed.length, messages, toolCalls, stepTools, timeoutSuspension,
        delivery, verificationTracker,
        ...(stagedActivatedTools ? {
          onActivateDeferredTools: (names: string[]) => {
            for (const name of names) {
              if (typeof name === 'string' && name) stagedActivatedTools.add(name);
            }
            stepRequestTurnCache.invalidateTools();
          },
        } : {}),
      });
      for (const tc of toolCalls) {
        if (!deps.tools.isReadOnlyTool(speaker.id, tc.name, tc.arguments, { userId })) {
          allToolsReadOnly = false;
        }
      }
      let batchResult: TurnToolResult;
      const batchStartMs = Date.now();
      let toolExecutionMs: number | null = toolCalls.length > 0 ? 0 : null;
      let interjectPromoteTimer: ReturnType<typeof setTimeout> | undefined;
      if (steerHandle) {
        deps.turnSteer.setYieldNotifier(convId, steerHandle, () => {
          const interjectPromoteMs = Number(process.env.ROKBOT_AUTO_BG_PROMOTE_ON_INTERJECT_MS ?? 3_000);
          if (!Number.isFinite(interjectPromoteMs) || interjectPromoteMs < 0) return;
          if (promoteAbort.signal.aborted || interjectPromoteTimer) return;
          const delay = Math.max(0, interjectPromoteMs - (Date.now() - batchStartMs));
          if (delay === 0) {
            promoteAbort.abort();
          } else {
            interjectPromoteTimer = setTimeout(() => {
              interjectPromoteTimer = undefined;
              if (!promoteAbort.signal.aborted && !stepSignal.aborted) {
                promoteAbort.abort();
              }
            }, delay);
            interjectPromoteTimer.unref?.();
          }
        });
      }
      let batchStatus: 'ok' | 'error' | 'cancelled' | 'preempted' | null = null;
      let batchErrorMsg: string | null = null;
      try {
        if (toolCalls.length > 0) {
          kickoffGuard.armForToolBatch(toolCalls, turnState.stepIndex);
        }
        batchResult = await batch.run();
        if (toolCalls.length > 0) {
          toolExecutionMs = Math.max(0, Date.now() - batchStartMs);
        }
        batch.assertStepLive();
      } catch (err) {
        batchErrorMsg = err instanceof Error ? err.message : String(err);
        if (!stepSignal.aborted) {
          batchStatus = 'error';
          throw err;
        }
        batch.interrupt(pivoted);
        if (signal.aborted || !pivoted) {
          batchStatus = signal.aborted ? 'cancelled' : 'error';
          throw err;
        }
        batchStatus = 'preempted';
        continue;
      } finally {
        const finalToolExecMs =
          toolCalls.length > 0
            ? (toolExecutionMs && toolExecutionMs > 0 ? toolExecutionMs : Math.max(0, Date.now() - batchStartMs))
            : null;
        usage.finalizeDiagnostic({
          status: batchStatus ?? (signal.aborted ? 'cancelled' : 'ok'),
          candidate: lastCandidateInfo,
          stream,
          toolExecutionMs: finalToolExecMs,
          ...(batchErrorMsg ? { errorCategory: batchErrorMsg.slice(0, 64) } : {}),
          hostVersion: deps.hostVersion,
        });
        kickoffGuard.cancel();
        currentStepSignal = undefined;
        for (const tc of toolCalls) {
          if (TOOL_SURFACE_MUTATING_TOOLS.has(tc.name) && batch.toolOutcomeOkById.get(tc.id) === true) {
            stepRequestTurnCache.invalidateTools();
            break;
          }
        }
        if (interjectPromoteTimer) {
          clearTimeout(interjectPromoteTimer);
          interjectPromoteTimer = undefined;
        }
        if (steerHandle) deps.turnSteer.setYieldNotifier(convId, steerHandle, undefined);
        batch.dispose();
      }

      if (batchResult.paused) {
        batch.pause(batchResult);
        handedOffOrRequeued = true;
        loopBrokeEarly = true;
        break;
      }

      delivery.recordBatch(toolCalls, batch, turnState.stepIndex);

      if (!deps.isDemoLlmMode()) {
        explorationTracker.recordToolStep(toolCalls.map((tc) => tc.name));
        const convergenceReminder = explorationTracker.maybeGetConvergenceReminder();
        if (convergenceReminder) {
          addReminder({ role: 'user', content: convergenceReminder });
        }
      }

      if (
        delivery.shouldEndTurn &&
        !signal.aborted &&
        !(steerHandle && deps.turnSteer.hasPending(convId))
      ) {
        loopBrokeEarly = true;
        break;
      }

      const { cuaVisual, repeatHardBreak } = appendToolFeedback({
        batch, batchResult, toolCalls, offeredToolNames, turnState, repeatTracker, messages,
        sentMessages: plan.messages, addReminder,
        buildVisionObservationMessage: deps.buildVisionObservationMessage,
      });
      if (toolCalls.length > 0) {
        completedToolSteps += 1;
        if (steerHandle) deps.turnSteer.setHadToolWork(convId, steerHandle);
      }
      lastStepWasCuaVisual = cuaVisual;
      if (repeatHardBreak) {
        appendStopNotice(/[\u4e00-\u9fff]/.test(lastUserPromptText)
          ? `同一步尝试了 ${repeatHardBreak} 次都没有新进展，我已停止重试。`
          : `Stopped after ${repeatHardBreak} attempts at the same action without progress.`);
        loopBrokeEarly = true;
        break;
      }

      // Multi-message tool-call loop detection (with f998b54 noProgress semantics).
      const loopCheck = checkForAgentMessageLooping({
        currentMessages: messages,
        isToolCall: true,
        minRepetitions: 3,
        shouldOnlyCheckToolArgs: true,
      });
      let semanticLoopTriggered = false;
      if (!loopCheck.loopDetected && !deps.isDemoLlmMode()) {
        const semGate = shouldRunSemanticLoopCheck({ messages, stepIndex: turnState.stepIndex });
        const cooldownBlocked =
          lastSemanticCheckStep >= 0 &&
          turnState.stepIndex - lastSemanticCheckStep < 2 &&
          semGate.reason !== 'consecutive_errors' &&
          semGate.reason !== 'repeated_signature';
        if (semGate.run && !cooldownBlocked) {
          const loopGate = await deps.router.resolveDecisionProvider({ scenario: 'decisionGate' }).catch(() => null);
          if (loopGate && loopGate.provider.kind !== 'openai-moderation') {
            lastSemanticCheckStep = turnState.stepIndex;
            const recentSteps = recentToolSteps(messages);
            const sem = await decideSemanticLoopProgress(loopGate.provider, {
              recentSteps,
              signal: stepSignal,
              timeoutMs: semGate.reason === 'high_step_fallback' ? 800 : 1500,
            });
            deps.router.recordDecisionLog({
              agentId: convId,
              scenario: 'semanticLoop',
              providerId: loopGate.providerId,
              model: loopGate.model,
              ok: sem.decision !== null,
              label: sem.decision,
              ...(sem.latencyMs !== undefined ? { latencyMs: sem.latencyMs } : {}),
            });
            semanticLoopTriggered = sem.decision === 'STUCK_LOOP';
          }
        }
      }
      turn.assertLive();
      if (pivoted) continue;
      if (loopCheck.loopDetected || semanticLoopTriggered) {
        const action = turnState.onMultiMessageLoopDetected();
        if (action === 'nudge') {
          addReminder(
            createLoopReminderMessage({
              kind: loopCheck.loopDetected ? loopCheck.loopKind : 'multi_message',
              evidenceFingerprint: loopCheck.loopDetected ? loopCheck.evidenceFingerprint : undefined,
            }),
          );
        } else {
          appendStopNotice(/[\u4e00-\u9fff]/.test(lastUserPromptText)
            ? '刚才这步反复重试都没有新进展，我先停下来了。你可以告诉我换个方式处理，或者直接说接下来怎么做。'
            : 'Stopped repeating the same tool calls without making progress. Please let me know how you would like to proceed.');
          loopBrokeEarly = true;
          break;
        }
      }

      if (toolCalls.length > 0) {
        const yieldRequested = Boolean(steerHandle && deps.turnSteer.isYieldRequested(convId, steerHandle));
        const elapsedMs = Date.now() - delivery.startedAtMs;
        const heavyTrigger =
          !isHiddenTurn &&
          ((completedToolSteps >= autoHandoffSteps && elapsedMs >= autoHandoffMinElapsedMs) ||
            elapsedMs >= autoHandoffMaxElapsedMs);
        if (isHandoffEligible(toolCalls) && (yieldRequested || heavyTrigger)) {
          if (tryHandOffToBackground()) {
            handedOffOrRequeued = true;
            loopBrokeEarly = true;
            break;
          }
        }
      }

      delivery.remindProgress(toolCalls, turnState, turnOpts, () => deps.isDemoLlmMode(), addReminder, progressPrompt);

      // Best-effort speculative background summarization once context crosses 85% threshold.
      // The step candidate already carries a threshold resolved with the global defaults (0 = disabled).
      const thresholdTokens = autoCompactionThreshold(lastCandidateInfo);
      if (!deps.isDemoLlmMode() && thresholdTokens > 0) {
        if (plan.estimatedTokens >= Math.floor(thresholdTokens * 0.85)) {
          const skipBgSummary =
            bgSummaryAttemptedThisTurn ||
            Boolean(deps.summarizer.hasInFlightBackgroundSummarization?.(convId));
          if (!skipBgSummary) {
            const bgPlan = prepareAutoCompactionPlan(deps.db, convId, undefined, { preferTailFastPath: true });
            if (bgPlan.toArchive.length > 0) {
              const started = deps.summarizer.maybeStartBackgroundSummarization({
                agentId: convId,
                entries: bgPlan.toArchive as unknown as SummarizableEntry[],
                ...(bgPlan.priorSummary ? { priorSummary: bgPlan.priorSummary } : {}),
                ...(bgPlan.priorAnchored ? { priorAnchored: bgPlan.priorAnchored } : {}),
                estimatedTokens: plan.estimatedTokens,
                summaryThresholdTokens: thresholdTokens,
                warmPrefix: () => deps.buildWarmCompactionPrefix(convId),
                streamSummaryFn: (p) => deps.summaries.streamSummaryText({ ...p, ownerUserId: userId }),
              });
              if (
                started ||
                deps.summarizer.hasInFlightBackgroundSummarization?.(convId) ||
                deps.summarizer.hasCachedBackgroundSummary?.(convId)
              ) {
                bgSummaryAttemptedThisTurn = true;
              }
            }
          }
        }
      }
      lastStepExecutedToolCalls = toolCalls.length > 0;
    }

    const hitMaxSteps = !loopBrokeEarly && !signal.aborted && lastStepExecutedToolCalls;
    if (
      hitMaxSteps &&
      !turnOpts?.isOnboarding &&
      !signal.aborted &&
      !deps.pendingWorkLedger.shuttingDown &&
      deps.isAgentAlive(convId)
    ) {
      let wrapUpText = '';
      let wrapUpSuppressedSilent = false;
      try {
        const wrapUp = await runMaxStepsWrapUp(deps, {
          speaker, conversation, userId, requestId, messages, signal, streamingRepliesEnabled,
          scenario, routeSnapshot, author, regeneratedFromEntryId, maxSteps: turnState.maxSteps,
          defaultReplyTo: getDefaultReplyTo(),
          prefixCacheKey, localSentState: sentState, ephemeralTailHash: params.ephemeralTailHash,
          skipPrefixCommit: retries.turnLocalCompacted, preservedTools: lastOfferedTools,
          preservedBaseToolCount: lastBaseToolCount,
          isSilenceAllowedTurn, isHiddenTurn: dedupeHiddenReplies, isDuplicateHiddenReply,
        });
        addUsage(agg, wrapUp.usage);
        wrapUpText = wrapUp.text;
        wrapUpSuppressedSilent = wrapUp.suppressedSilent === true;
        if (wrapUpText && !wrapUpSuppressedSilent) {
          delivery.recordVisibleReply(wrapUpText);
        }
      } catch (wrapErr) {
        const aborted = wrapErr instanceof Error && wrapErr.name === 'AbortError';
        if (!aborted && !signal.aborted) {
          console.error(
            `[rokbot-host] max-steps wrap-up failed for ${convId}:`,
            wrapErr instanceof Error ? wrapErr.message : wrapErr,
          );
        }
      }
      if (!wrapUpText && !(isSilenceAllowedTurn && wrapUpSuppressedSilent) && !signal.aborted && deps.isAgentAlive(convId)) {
        try {
          appendStopNotice(createMaxStepsFallbackNotice(turnState.maxSteps));
        } catch (fallbackErr) {
          if (!deps.isAgentGoneForeignKeyError(fallbackErr) || deps.isAgentAlive(convId)) {
            console.error(
              `[rokbot-host] failed to append max-steps fallback notice for ${convId}:`,
              fallbackErr instanceof Error ? fallbackErr.message : fallbackErr,
            );
          }
        }
      }
    }
  } finally {
    kickoffGuard.dispose();
    const obs = deps.lastObservedContext.get(convId);
    if (obs && obs.inFlight) {
      deps.lastObservedContext.set(convId, { ...obs, inFlight: false });
    }
    if (deps.db.db.open && deps.isAgentAlive(convId)) {
      try {
        deps.db.recomputeActiveProgress(convId);
      } catch {
        // non-fatal during shutdown
      }
    }
    if (steerHandle) deps.turnSteer.setCanYieldHandoff(convId, steerHandle, undefined);
    sealSteering();
  }
  return {
    loopBrokeEarly,
    handedOffOrRequeued,
    sentState,
    agg,
    allToolsReadOnly,
    sendToUserReason: delivery.reportReason,
    hasVisibleReply: delivery.hasVisibleReply,
    visibleReplyText: delivery.visibleReplyText,
    steeredByUser,
  };
}
