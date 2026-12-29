import type { EventBus } from '../events/bus.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { uuid } from '../util/ids.js';
import { hasVisibleText, isExplicitSilentReply, isSilentSentinelText } from '../util/silent-reply.js';
import type { ChatHistory } from './chat-history.js';
import { autoCompactionThreshold, compactMessagesInPlaceForOverflow } from './compaction.js';
import {
  createFrontdeskEmptyResponseNudgePrompt, createLoopReminderMessage, createUnbackedPromiseNudgePrompt,
  DEFERRED_TOOL_EMPTY_RESPONSE_NUDGE_PROMPT,
  detectPhantomDispatchText, EMPTY_RESPONSE_NUDGE_PROMPT, LENGTH_CONTINUATION_PROMPT,
  LENGTH_REASONING_TRUNCATION_PROMPT, promisesLaterReport, schedulesFutureWork,
  type BackgroundJobManager, type SubagentRecord, type SummarizationOrchestrator,
  type TurnStateHandle, type TurnSteerController, type TurnSteerHandle, type TurnVerificationTracker,
} from './engine/index.js';
import { isInputTokenLimitError, ProviderError } from './providers/index.js';
import type { ChatMessage } from './providers/types.js';
import type { SummaryStreams } from './summary-streams.js';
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
  invalidateSentPrefixState: (id: string) => void;
}

type Compacted = NonNullable<Awaited<ReturnType<typeof compactMessagesInPlaceForOverflow>>>;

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
  isSilenceAllowedTurn: boolean;
  dualBrainEnabled: boolean;
}) {
  const {
    conversation, speaker, turnOpts, signal, messages, turnToolNamesUsed, addReminder, steerHandle,
    turnState, delivery, verificationTracker, isSilenceAllowedTurn, dualBrainEnabled,
  } = params;
  const convId = conversation.id;
  let verificationReply: string | undefined;
  let pendingDraft: ReplyDraft | undefined;
  let unbackedPromiseNudged = false;
  let phantomDispatchRetries = 0;
  let inlineCompactionRetries = 0;
  let skipPerStepCounterReset = false;

  function tryOverflow(err: unknown, message: string, candidate: StepCandidate) {
    if (autoCompactionThreshold(candidate) <= 0 || inlineCompactionRetries >= MAX_INLINE_COMPACTION_RETRIES ||
        !isInputTokenLimitError({
          status: err instanceof ProviderError ? err.status : null,
          code: err instanceof ProviderError ? err.code : undefined,
          message,
        })) return;
    inlineCompactionRetries++;
    return compactMessagesInPlaceForOverflow({
      agentId: convId,
      messages,
      attempt: inlineCompactionRetries,
      summarizer: deps.summarizer,
      useLlm: !deps.isDemoLlmMode(),
      streamSummaryFn: (p) => deps.summaries.streamSummaryText(p),
    });
  }

  function applyCompaction(compacted: Compacted) {
    const retainedCount = Math.max(0, compacted.messages.filter((m) => m.role !== 'system').length - 1);
    messages.splice(0, messages.length, ...compacted.messages);
    deps.invalidateSentPrefixState(convId);
    // Map the retained message count back onto transcript entries, counting from where
    // the in-flight history itself started (the previous compaction's boundary, as in
    // buildChatHistory). Archived entries are not flagged `branched`, so counting from
    // the beginning would push the new boundary past turns that are still retained.
    const previousCmp = deps.db.getLatestActiveCompaction(convId);
    const activeBeforeCmp = deps.db.getActiveTranscriptAfterSeq(
      convId,
      previousCmp ? (previousCmp.compactedThroughSeq ?? previousCmp.seq) : 0,
      500,
    );
    const archiveEndIdx = Math.max(0, activeBeforeCmp.length - retainedCount);
    const compactedThroughSeq = activeBeforeCmp
      .slice(0, archiveEndIdx)
      .reduce((maxSeq, item) => (typeof item.seq === 'number' && item.seq > maxSeq ? item.seq : maxSeq), 0);
    const cmpEntry = deps.db.appendTranscriptEntry(convId, {
      kind: 'context-compaction',
      id: `cmp-${uuid().slice(0, 12)}`,
      summary: compacted.summary,
      isSummary: true,
      compactedEntriesCount: compacted.compactedCount,
      ...(compactedThroughSeq > 0 ? { compactedThroughSeq } : {}),
      forced: false,
      timestampMs: Date.now(),
    });
    deps.bus.publish(
      'transcript',
      { type: 'appended', agentId: convId, entry: cmpEntry },
      { ownerUserId: conversation.ownerUserId, agentId: convId },
    );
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
    opts?: { hasDeferredTools?: boolean },
  ): 'retry' | 'stop' | 'tools' {
    const { reply, toolCalls, loopDetected: stepLoopDetected, stopReason: stepStopReason } = stream;
    const raw = reply.draft.text;
    const stepCallsSendToUser = toolCalls.some((tc) => tc.name === 'SendToUser');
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
      !(isSilenceAllowedTurn && delivery.visible && !delivery.workAfterDelivery) &&
      turnState.canRetryLengthTruncation(stepStopReason, false);

    // Finalize open text entry (or hold truncated draft while retrying length continuation in the same turn)
    const verificationEcho = verificationReply !== undefined && verificationReply === raw.trim();
    if (!willRetryLength) verificationReply = undefined;
    const silentSentinelOpts = {
      afterSend: delivery.toolDeliveries > 0,
      silenceAllowed: isSilenceAllowedTurn,
    };
    const suppressTrailingText =
      verificationEcho ||
      !hasVisibleText(raw) ||
      stepCallsSendToUser ||
      postExplicitDeliveryWithoutNewWork ||
      alreadyDelivered ||
      (Boolean(turnOpts?.isOnboarding) && delivery.toolDeliveries > 0) ||
      isSilentSentinelText(raw, silentSentinelOpts);
    if (willRetryLength) {
      if (!suppressTrailingText) pendingDraft = reply.draft;
      else if (reply.draft.entryId) reply.remove();
    } else if (suppressTrailingText) {
      reply.remove();
    } else {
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
    const intentionalSilentReply = isExplicitSilentReply(raw, silentSentinelOpts);
    if (
      !isSilenceAllowedTurn &&
      !verificationEcho &&
      !intentionalSilentReply &&
      canRetryAfterEmpty &&
      !(delivery.explicitDeliveries > 0 && !delivery.workAfterDelivery) &&
      !(delivery.hasVoiceReply && !delivery.workAfterDelivery) &&
      turnState.canRetryEmptyResponse(textAccum, false, stepStopReason, signal.aborted)
    ) {
      addReminder({
        role: 'user',
        content: dualBrainEnabled
          ? createFrontdeskEmptyResponseNudgePrompt([...offeredToolNames])
          : opts?.hasDeferredTools
            ? DEFERRED_TOOL_EMPTY_RESPONSE_NUDGE_PROMPT
            : EMPTY_RESPONSE_NUDGE_PROMPT,
      });
      turnState.recordEmptyResponseRetry();
      return 'retry';
    }
    // No Phantom Dispatch guardrail: never let the model promise deferred work when zero tools/workers were started.
    if (
      !isSilenceAllowedTurn &&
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
          ? 'Reminder: No tool call or background worker has been started yet (if you tried to call an on-demand/deferred tool without loading it first, the gateway stripped it). Load any needed deferred tool via `ToolSearch` first, then invoke the needed tool(s) right now — do NOT reply with a promise to check.'
          : 'Reminder: No tool call or background worker has been started yet. Do NOT reply with a promise to check later — actually invoke the needed tool(s) right now (or answer directly if no tool is needed).',
      });
      return 'retry';
    }
    // Catch unbacked "I'll get back to you / 稍后告诉你" promises when no background work is running.
    if (
      !isSilenceAllowedTurn &&
      !deps.isDemoLlmMode() &&
      !unbackedPromiseNudged &&
      hasVisibleText(textAccum) &&
      promisesLaterReport(textAccum) &&
      !schedulesFutureWork(turnToolNamesUsed) &&
      !deps.listSubagents(convId).some((s) => s.status === 'running') &&
      !deps.backgroundJobs.listJobs(convId).some((j) => j.status === 'running')
    ) {
      unbackedPromiseNudged = true;
      messages.push({ role: 'assistant', content: textAccum });
      addReminder({
        role: 'user',
        content: createUnbackedPromiseNudgePrompt({
          dualBrainFrontdesk: dualBrainEnabled,
          offeredToolNames: [...offeredToolNames],
        }),
      });
      return 'retry';
    }
    // Before exiting cleanly, gently nudge verification if code/config edits were not verified.
    if (!isSilenceAllowedTurn) {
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
    return 'stop';
  }

  return {
    tryOverflow, applyCompaction, retryDecodeOrThrow, settle,
    beginStep() {
      if (!skipPerStepCounterReset) turnState.resetPerStepCounters();
      skipPerStepCounterReset = false;
    },
    onSteer() {
      verificationReply = undefined;
      unbackedPromiseNudged = false;
    },
    takeDraft() {
      const draft = pendingDraft;
      pendingDraft = undefined;
      return draft;
    },
    get verifyingReply() { return verificationReply !== undefined; },
  };
}
