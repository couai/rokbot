import type { AnchoredCompactionSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import { hasVisibleText, isExplicitSilentReply, isSilentSentinelText } from '../util/silent-reply.js';
import { isSyntheticTimeAnchorMessage, type ChatHistory } from './chat-history.js';
import { isContextReminder } from './context-planner.js';
import { autoCompactionThreshold, compactMessagesInPlaceForOverflow } from './compaction.js';
import {
  createLoopReminderMessage, DEFERRED_TOOL_EMPTY_RESPONSE_NUDGE_PROMPT,
  detectPhantomDispatchText, EMPTY_RESPONSE_NUDGE_PROMPT, LENGTH_CONTINUATION_PROMPT,
  LENGTH_REASONING_TRUNCATION_PROMPT, promisesLaterReport, schedulesFutureWork,
  STREAM_INTERRUPTION_CONTINUATION_PROMPT, UNBACKED_PROMISE_NUDGE_PROMPT,
  type BackgroundJobManager, type SubagentRecord, type SummarizationOrchestrator,
  type TurnStateHandle, type TurnSteerController, type TurnSteerHandle, type TurnVerificationTracker,
} from './engine/index.js';
import { isInputTokenLimitError, ProviderError } from './providers/index.js';
import type { ChatMessage } from './providers/types.js';
import type { SummaryStreams } from './summary-streams.js';
import { loadModelVisibleActiveTranscript } from './transcript-filter.js';
import type { TurnDelivery } from './turn-delivery.js';
import type { TurnOptions } from './turn-options.js';
import type { ReplyDraft } from './turn-reply-buffer.js';
import type { StepCandidate } from './turn-step-request.js';
import type { StepStream } from './turn-stream.js';

const MAX_INLINE_COMPACTION_RETRIES = 2;

export interface TurnRetryDeps {
  db: HostDatabase;
  bus: EventBus;
  turnSteer: TurnSteerController;
  history: ChatHistory;
  summaries: SummaryStreams;
  summarizer: SummarizationOrchestrator;
  backgroundJobs: BackgroundJobManager;
  listSubagents: (id: string) => SubagentRecord[];
  isDemoLlmMode: () => boolean;
  invalidateSentPrefixState: (id: string, reason: 'overflow') => void;
  buildWarmCompactionPrefix?: ChatHistory['buildWarmCompactionPrefix'];
}

type Compacted = NonNullable<Awaited<ReturnType<typeof compactMessagesInPlaceForOverflow>>> & {
  previousBoundary: number;
  activeBeforeCmp: TolerantTranscriptEntry[];
};

/** A speaker's retry budgets span multiple provider samples. Only length and decode retries
 * carry per-step counters forward. The caller owns generation checks around async compaction. */
export function createTurnRetries(deps: TurnRetryDeps, params: {
  conversation: AgentRecord;
  speaker: AgentRecord;
  turnOpts?: TurnOptions;
  signal: AbortSignal;
  messages: ChatMessage[];
  turnToolNamesUsed: string[];
  addReminder: (message: ChatMessage) => void;
  steerHandle: TurnSteerHandle | null;
  turnState: TurnStateHandle;
  delivery: TurnDelivery;
  verificationTracker: TurnVerificationTracker;
  isHiddenTurn?: boolean;
  isSilenceAllowedTurn: boolean;
  isDuplicateHiddenReply?: (text: string) => boolean;
}) {
  const {
    conversation, speaker, turnOpts, signal, messages, turnToolNamesUsed, addReminder, steerHandle,
    turnState, delivery, verificationTracker, isHiddenTurn, isSilenceAllowedTurn,
    isDuplicateHiddenReply,
  } = params;
  const convId = conversation.id;
  const isPotentiallyExcludableAutomation =
    turnOpts?.role === 'automation' && Boolean(turnOpts?.hiddenPrompt) && !conversation.isGroup;
  let turnLocalCompacted = false;
  let hiddenTurn = Boolean(isHiddenTurn);
  let silenceAllowed = isSilenceAllowedTurn;
  let verificationReply: string | undefined;
  let pendingDraft: ReplyDraft | undefined;
  let unbackedPromiseNudged = false;
  let phantomDispatchRetries = 0;
  let inlineCompactionRetries = 0;
  let lastStopWasIntentionalSilence = false;
  let lastCompactionSnapshot: {
    previousBoundary: number;
    entries: TolerantTranscriptEntry[];
    priorAnchored?: AnchoredCompactionSummary;
  } | null = null;
  let skipPerStepCounterReset = false;
  let activeContinuationPair: [ChatMessage, ChatMessage] | null = null;

  function clearMidStreamContinuation() {
    if (!activeContinuationPair) return;
    const [assistantMsg, reminderMsg] = activeContinuationPair;
    activeContinuationPair = null;
    const idx = messages.indexOf(assistantMsg);
    if (idx >= 0 && messages[idx + 1] === reminderMsg) {
      messages.splice(idx, 2);
    }
  }

  function tryOverflow(err: unknown, message: string, candidate: StepCandidate) {
    // The step candidate already carries a threshold resolved with the global defaults (0 = disabled).
    if (autoCompactionThreshold(candidate) <= 0 || inlineCompactionRetries >= MAX_INLINE_COMPACTION_RETRIES ||
        !isInputTokenLimitError({
          status: err instanceof ProviderError ? err.status : null,
          code: err instanceof ProviderError ? err.code : undefined,
          message,
        })) return;
    inlineCompactionRetries++;
    // Reuse the retained transcript slice across repeated overflows in this turn so
    // prompts or attachments admitted during an earlier summary are never swept into
    // `compactedThroughSeq` when they were absent from `messages`.
    const skipSharedPersistence = conversation.isGroup || isPotentiallyExcludableAutomation;
    const previousCmp = !skipSharedPersistence && !lastCompactionSnapshot
      ? deps.db.getLatestActiveCompaction(convId)
      : null;
    const previousBoundary = lastCompactionSnapshot
      ? lastCompactionSnapshot.previousBoundary
      : (previousCmp?.compactedThroughSeq ?? previousCmp?.seq ?? 0);
    const activeBeforeCmp = lastCompactionSnapshot
      ? lastCompactionSnapshot.entries
      : !skipSharedPersistence
        ? loadModelVisibleActiveTranscript(deps.db, convId, previousBoundary, 500, {
            excludeTurnMarkers: true,
          })
        : [];
    const priorAnchored = lastCompactionSnapshot
      ? lastCompactionSnapshot.priorAnchored
      : previousCmp?.anchoredSummary;
    return compactMessagesInPlaceForOverflow({
      agentId: convId,
      messages,
      attempt: inlineCompactionRetries,
      summarizer: deps.summarizer,
      useLlm: !deps.isDemoLlmMode(),
      ...(previousCmp?.summary?.trim() ? { priorSummary: previousCmp.summary.trim() } : {}),
      ...(priorAnchored ? { priorAnchored } : {}),
      streamSummaryFn: (p) => deps.summaries.streamSummaryText({
        ...p, ...(conversation.isGroup ? { botId: speaker.id } : {}),
      }),
    }).then((compacted) => (compacted ? { ...compacted, previousBoundary, activeBeforeCmp } : null));
  }

  function applyCompaction(compacted: Compacted) {
    // The synthetic summary and Host nudges have no corresponding transcript rows.
    // One assistant message may cover a prose row plus multiple tool-call rows.
    const retainedCount = (compacted.retainedTail ?? []).reduce((count, m) => {
      if (m.role === 'user' && (m.turnContinuation || isSyntheticTimeAnchorMessage(m) || isContextReminder(m))) return count;
      if (m.role === 'assistant' && m.toolCalls?.length) {
        return count + m.toolCalls.length + (m.content.trim() ? 1 : 0);
      }
      return count + 1;
    }, 0);
    clearMidStreamContinuation();
    messages.splice(0, messages.length, ...compacted.messages);
    // A member's or hidden automation's in-flight context can contain private reminders,
    // hidden prompts, and tool results. Only normal interactive DM compaction may advance
    // the shared checkpoint or invalidate parent prefix state.
    if (conversation.isGroup) return;
    if (isPotentiallyExcludableAutomation) {
      turnLocalCompacted = true;
      return;
    }
    deps.invalidateSentPrefixState(convId, 'overflow');
    // Map the retained message count back onto the transcript snapshot captured
    // before asynchronous summarization began, so any prompt or attachment
    // admitted while summarizing stays after the checkpoint.
    const { previousBoundary, activeBeforeCmp } = compacted;
    const archiveEndIdx = Math.max(0, activeBeforeCmp.length - retainedCount);
    // A second overflow can re-summarize just the previous handoff. Omitting
    // its boundary would make the new checkpoint hide the entire retained batch.
    const compactedThroughSeq = activeBeforeCmp
      .slice(0, archiveEndIdx)
      .reduce((maxSeq, item) => (typeof item.seq === 'number' && item.seq > maxSeq ? item.seq : maxSeq), previousBoundary);
    lastCompactionSnapshot = {
      previousBoundary: compactedThroughSeq,
      entries: activeBeforeCmp.slice(archiveEndIdx),
      ...(compacted.anchoredSummary ? { priorAnchored: compacted.anchoredSummary } : {}),
    };
    const cmpEntry = deps.db.appendTranscriptEntry(convId, {
      kind: 'context-compaction',
      id: `cmp-${uuid().slice(0, 12)}`,
      summary: compacted.summary,
      ...(compacted.anchoredSummary ? { anchoredSummary: compacted.anchoredSummary } : {}),
      isSummary: true,
      ...(compacted.retainedTail ? { inlineSummary: true } : {}),
      compactedEntriesCount: compacted.compactedCount,
      compactedThroughSeq,
      forced: false,
      timestampMs: Date.now(),
    });
    deps.bus.publish(
      'transcript',
      { type: 'appended', agentId: convId, entry: cmpEntry },
      { ownerUserId: conversation.ownerUserId, agentId: convId },
    );
  }

  function canRetryMidStreamDisconnect(err: unknown, stream?: Pick<StepStream, 'reply' | 'toolCalls'>): boolean {
    if (signal.aborted) return false;
    if (stream && (hasVisibleText(stream.reply.draft.text) || stream.toolCalls.length > 0)) return false;
    return turnState.canRetryMidStreamDisconnect(err);
  }

  function prepareMidStreamRetry(stream: StepStream): void {
    stream.flushContinuationBuffer();
    turnState.recordMidStreamDisconnectRetry();
    skipPerStepCounterReset = true;
    clearMidStreamContinuation();
    if (hasVisibleText(stream.reply.draft.text)) {
      pendingDraft = stream.reply.draft;
      const assistantMsg: ChatMessage = { role: 'assistant', content: stream.reply.draft.text };
      messages.push(assistantMsg);
      addReminder({ role: 'user', content: STREAM_INTERRUPTION_CONTINUATION_PROMPT });
      const pushedReminder = messages[messages.length - 1]!;
      activeContinuationPair = [assistantMsg, pushedReminder];
    } else {
      if (stream.reply.draft.entryId) {
        stream.reply.remove();
      } else {
        stream.reply.draft.text = '';
      }
      pendingDraft = undefined;
    }
  }

  function finalizePartialDraftOnFailure(stream: StepStream): void {
    stream.flushContinuationBuffer();
    if (!stream.reply.draft.entryId) return;
    const raw = stream.reply.draft.text;
    const verificationEcho = verificationReply !== undefined && verificationReply === raw.trim();
    const postExplicitDeliveryWithoutNewWork =
      delivery.explicitDeliveries > 0 && !delivery.workAfterDelivery && stream.toolCalls.length === 0;
    const suppressPartial =
      verificationEcho ||
      postExplicitDeliveryWithoutNewWork ||
      delivery.alreadyDelivered(raw) ||
      (hiddenTurn && Boolean(isDuplicateHiddenReply?.(raw))) ||
      isSilentSentinelText(raw, { afterSend: delivery.toolDeliveries > 0, silenceAllowed });
    if (hasVisibleText(raw) && !suppressPartial) {
      // Keep already-generated partial text readable and ensure streaming=false is persisted.
      stream.reply.finalize();
    } else {
      stream.reply.remove();
    }
  }

  function retryDecodeOrThrow(err: unknown, message: string) {
    if (!signal.aborted && turnState.canRetryProviderDecode(err)) {
      turnState.recordProviderDecodeRetry();
      skipPerStepCounterReset = true;
      return;
    }
    if (!signal.aborted) turnState.recordAbandonedStep(message);
    throw err;
  }

  function settle(
    stream: StepStream,
    offeredToolNames: ReadonlySet<string>,
    opts?: { hasDeferredTools?: boolean; toolResults?: ReadonlyMap<string, Record<string, unknown>> },
  ): 'retry' | 'stop' | 'tools' {
    lastStopWasIntentionalSilence = false;
    const { reply, toolCalls, loopDetected: stepLoopDetected, stopReason: stepStopReason } = stream;
    const raw = reply.draft.text;
    const stepCallsNonSilentSendToUser = toolCalls.some((tc) => {
      if (tc.name !== 'SendToUser') return false;
      const body = String(tc.arguments?.content ?? tc.arguments?.message ?? '');
      return hasVisibleText(body) && !isSilentSentinelText(body, { silenceAllowed });
    });
    const postExplicitDeliveryWithoutNewWork =
      delivery.explicitDeliveries > 0 &&
      !delivery.workAfterDelivery &&
      toolCalls.length === 0;
    const alreadyDelivered = delivery.alreadyDelivered(raw);

    const willRetryLength =
      !stepLoopDetected &&
      toolCalls.length === 0 &&
      !signal.aborted &&
      !postExplicitDeliveryWithoutNewWork &&
      !(silenceAllowed && delivery.visible && !delivery.workAfterDelivery) &&
      turnState.canRetryLengthTruncation(stepStopReason, false);

    // Finalize open text entry (or hold truncated draft while retrying length continuation in the same turn)
    const verificationEcho = verificationReply !== undefined && verificationReply === raw.trim();
    if (!willRetryLength) verificationReply = undefined;
    const silentSentinelOpts = {
      afterSend: delivery.toolDeliveries > 0,
      silenceAllowed,
    };
    const duplicateHiddenReply =
      hiddenTurn &&
      hasVisibleText(raw) &&
      !stepCallsNonSilentSendToUser &&
      Boolean(isDuplicateHiddenReply?.(raw));
    const suppressTrailingText =
      verificationEcho ||
      !hasVisibleText(raw) ||
      stepCallsNonSilentSendToUser ||
      postExplicitDeliveryWithoutNewWork ||
      alreadyDelivered ||
      duplicateHiddenReply ||
      (Boolean(turnOpts?.isOnboarding) && delivery.toolDeliveries > 0) ||
      isSilentSentinelText(raw, silentSentinelOpts);
    const willPhantomRemove =
      !stepLoopDetected &&
      !signal.aborted &&
      toolCalls.length === 0 &&
      !willRetryLength &&
      !suppressTrailingText &&
      !isSilenceAllowedTurn &&
      !deps.isDemoLlmMode() &&
      hasVisibleText(raw) &&
      !deps.listSubagents(convId).some((s) => s.status === 'running') &&
      !deps.backgroundJobs.listJobs(convId).some((j) => j.status === 'running') &&
      ((phantomDispatchRetries === 0 &&
        turnToolNamesUsed.length === 0 &&
        delivery.explicitDeliveries === 0 &&
        detectPhantomDispatchText(raw)) ||
        (!unbackedPromiseNudged &&
          promisesLaterReport(raw) &&
          !schedulesFutureWork(turnToolNamesUsed)));
    if (willRetryLength) {
      if (!suppressTrailingText) pendingDraft = reply.draft;
      else if (reply.draft.entryId) reply.remove();
    } else if (suppressTrailingText) {
      reply.remove();
    } else if (!willPhantomRemove) {
      reply.finalize();
    }

    const { text: textAccum, entryId: textEntryId } = reply.draft;
    if (stepLoopDetected) {
      const info = stream.loopInfo();
      const decision = turnState.onMultiMessageLoopDetected();
      if (decision === 'nudge' && !signal.aborted && toolCalls.length === 0 && textAccum.trim().length === 0) {
        addReminder(
          createLoopReminderMessage({
            kind: info?.loopKind ?? 'single_message_multi_line',
            evidenceFingerprint: info?.evidenceFingerprint,
          }),
        );
        return 'retry';
      }
      return 'stop';
    }
    if (signal.aborted) return 'stop';
    if (toolCalls.length) return 'tools';
    if (willRetryLength) {
      if (hasVisibleText(textAccum)) {
        messages.push({ role: 'assistant', content: textAccum });
        addReminder({ role: 'user', content: LENGTH_CONTINUATION_PROMPT });
      } else {
        addReminder({ role: 'user', content: LENGTH_REASONING_TRUNCATION_PROMPT });
      }
      turnState.recordLengthContinuation();
      skipPerStepCounterReset = true;
      return 'retry';
    }
    const canRetryAfterEmpty =
      !delivery.visible ||
      (delivery.workAfterDelivery && !delivery.hasVoiceReply);
    const intentionalSilentReply =
      !turnOpts?.requireVisibleReply && isExplicitSilentReply(raw, silentSentinelOpts);
    if (
      !silenceAllowed &&
      !verificationEcho &&
      !intentionalSilentReply &&
      canRetryAfterEmpty &&
      !(delivery.explicitDeliveries > 0 && !delivery.workAfterDelivery) &&
      !(delivery.hasVoiceReply && !delivery.workAfterDelivery) &&
      turnState.canRetryEmptyResponse(textAccum, false, stepStopReason, signal.aborted)
    ) {
      addReminder({
        role: 'user',
        content: opts?.hasDeferredTools
          ? DEFERRED_TOOL_EMPTY_RESPONSE_NUDGE_PROMPT
          : EMPTY_RESPONSE_NUDGE_PROMPT,
      });
      turnState.recordEmptyResponseRetry();
      return 'retry';
    }
    // No Phantom Dispatch guardrail: never let the model promise deferred work when zero tools/workers were started.
    if (
      !silenceAllowed &&
      !deps.isDemoLlmMode() &&
      phantomDispatchRetries === 0 &&
      turnToolNamesUsed.length === 0 &&
      delivery.explicitDeliveries === 0 &&
      hasVisibleText(textAccum) &&
      detectPhantomDispatchText(textAccum) &&
      !deps.listSubagents(convId).some((s) => s.status === 'running') &&
      !deps.backgroundJobs.listJobs(convId).some((j) => j.status === 'running')
    ) {
      phantomDispatchRetries += 1;
      if (textEntryId) {
        reply.remove();
        delivery.visible = false;
      }
      addReminder({
        role: 'user',
        content: opts?.hasDeferredTools
          ? 'No work has started. Use the offered tools now or answer directly. Use `ToolSearch` only for a needed tool in the on-demand catalog.'
          : 'Reminder: No tool call or background worker has been started yet. Do NOT reply with a promise to check later — actually invoke the needed tool(s) right now (or answer directly if no tool is needed).',
      });
      return 'retry';
    }
    // Catch unbacked "I'll get back to you / 稍后告诉你" promises when no background work is running.
    if (
      !silenceAllowed &&
      !deps.isDemoLlmMode() &&
      !unbackedPromiseNudged &&
      hasVisibleText(textAccum) &&
      promisesLaterReport(textAccum) &&
      !schedulesFutureWork(turnToolNamesUsed) &&
      !deps.listSubagents(convId).some((s) => s.status === 'running') &&
      !deps.backgroundJobs.listJobs(convId).some((j) => j.status === 'running')
    ) {
      unbackedPromiseNudged = true;
      if (textEntryId) {
        reply.remove();
        delivery.visible = false;
      }
      messages.push({ role: 'assistant', content: textAccum });
      addReminder({
        role: 'user',
        content: UNBACKED_PROMISE_NUDGE_PROMPT,
      });
      return 'retry';
    }
    // Before exiting cleanly, gently nudge verification if code/config edits were not verified.
    if (!silenceAllowed) {
      const verifyNudge = verificationTracker.shouldNudgeVerification({
        offeredToolNames,
        remainingSteps: turnState.maxSteps - turnState.stepIndex - 1,
        isDemoLlmMode: deps.isDemoLlmMode(),
        skipForVoiceOrCompanion: deps.history.isCompanionOrConciseBot(speaker),
      });
      if (verifyNudge) {
        if (hasVisibleText(textAccum)) {
          verificationReply = textAccum.trim();
          messages.push({ role: 'assistant', content: textAccum });
        }
        addReminder({ role: 'user', content: verifyNudge });
        return 'retry';
      }
    }
    // If the user steered a follow-up message while this step was running, keep going in the same turn.
    if (steerHandle && deps.turnSteer.hasPending(convId)) {
      if (hasVisibleText(textAccum)) {
        messages.push({ role: 'assistant', content: textAccum });
      }
      return 'retry';
    }
    if (textEntryId && hasVisibleText(textAccum)) delivery.reportDelivered(turnState.stepIndex);
    lastStopWasIntentionalSilence = !turnOpts?.requireVisibleReply && intentionalSilentReply;
    return 'stop';
  }

  return {
    tryOverflow, applyCompaction, retryDecodeOrThrow, settle,
    canRetryMidStreamDisconnect, prepareMidStreamRetry, clearMidStreamContinuation, finalizePartialDraftOnFailure,
    beginStep() {
      if (!skipPerStepCounterReset) turnState.resetPerStepCounters();
      skipPerStepCounterReset = false;
      lastStopWasIntentionalSilence = false;
    },
    onSteer(isGroupTurn = false) {
      verificationReply = undefined;
      unbackedPromiseNudged = false;
      phantomDispatchRetries = 0;
      turnState.emptyResponseRetries = 0;
      turnState.loopNudgesInjected = 0;
      turnState.unofferedToolRetriesThisTurn = 0;
      hiddenTurn = false;
      silenceAllowed = isGroupTurn;
      lastStopWasIntentionalSilence = false;
      clearMidStreamContinuation();
      pendingDraft = undefined;
    },
    takeDraft() {
      const draft = pendingDraft;
      pendingDraft = undefined;
      return draft;
    },
    get verifyingReply() { return verificationReply !== undefined; },
    get turnLocalCompacted() { return turnLocalCompacted; },
    get stoppedByIntentionalSilence() { return lastStopWasIntentionalSilence; },
  };
}
