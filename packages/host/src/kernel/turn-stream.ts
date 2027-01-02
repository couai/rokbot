import { hasVisibleText, isSilentSentinelText } from '../util/silent-reply.js';
import { SingleMessageLoopDetector, type TurnSteerController, type TurnSteerHandle } from './engine/index.js';
import { ThinkTagSplitter, type ThinkSplitEvent } from './providers/think-tag-filter.js';
import type { ChatMessage, ReasoningOrigin, StreamEvent, ThinkingBlock, ToolCall } from './providers/types.js';
import type { ResolvedCandidate } from './router.js';
import type { ToolResultPublisher } from './tool-results.js';
import { createReplyBuffer, type ReplyBufferDeps, type ReplyDraft, type ReplyOptions } from './turn-reply-buffer.js';
import type { StepCandidate } from './turn-step-request.js';
import type { StepTools } from './turn-step-tools.js';

interface StreamDeps extends ReplyBufferDeps {
  turnSteer: TurnSteerController;
  results: ToolResultPublisher;
}

const CONTINUATION_MIN_TAIL_OVERLAP = 12;
const CONTINUATION_MAX_TAIL_WINDOW = 160;
const CONTINUATION_MIN_PREFIX_RESTART = 24;

/**
 * Strip a restarted prefix or repeated tail overlap when a mid-stream retry resumes
 * right after an already-emitted `previousText`.
 */
export function stripContinuationOverlap(previousText: string, incoming: string): string {
  if (!previousText || !incoming) return incoming;
  if (
    previousText.length >= 4 &&
    (previousText.length < CONTINUATION_MIN_PREFIX_RESTART ||
      incoming.startsWith(previousText.slice(0, CONTINUATION_MIN_PREFIX_RESTART))) &&
    incoming.startsWith(previousText)
  ) {
    return incoming.slice(previousText.length);
  }
  const tail = previousText.slice(-CONTINUATION_MAX_TAIL_WINDOW);
  const maxOverlap = Math.min(tail.length, incoming.length);
  for (let len = maxOverlap; len >= CONTINUATION_MIN_TAIL_OVERLAP; len--) {
    if (tail.endsWith(incoming.slice(0, len))) {
      return incoming.slice(len);
    }
  }
  return incoming;
}

/**
 * Buffer only the opening of a resumed stream while it could still be a full restart
 * or tail overlap of `previousText`, then strip any overlap once and stream the rest.
 */
export function createContinuationOverlapFilter(
  previousText: string,
  onEmit: (delta: string) => void,
) {
  const tail = previousText.slice(-CONTINUATION_MAX_TAIL_WINDOW);
  let active = previousText.length > 0;
  let buf = '';

  const flush = () => {
    if (!active) return;
    active = false;
    const cleaned = stripContinuationOverlap(previousText, buf);
    buf = '';
    if (cleaned) onEmit(cleaned);
  };

  return {
    push(delta: string) {
      if (!active) {
        onEmit(delta);
        return;
      }
      buf += delta;
      const couldRestart =
        previousText.length >= 4 &&
        (buf.length <= previousText.length
          ? previousText.startsWith(buf)
          : buf.startsWith(previousText));
      const couldOverlapTail = buf.length <= tail.length && tail.includes(buf);
      if (
        (!couldRestart && !couldOverlapTail) ||
        buf.length >= Math.max(CONTINUATION_MAX_TAIL_WINDOW, previousText.length)
      ) {
        flush();
      }
    },
    flush,
    reset() {
      active = false;
      buf = '';
    },
  };
}

/** One provider sample. Reasoning is retained for replay and loop detection only. */
export function createStepStream(deps: StreamDeps, options: ReplyOptions & {
  stepSignal: AbortSignal;
  stepAbort: AbortController;
  stepTools: StepTools;
  steerHandle: TurnSteerHandle | null;
  pendingDraft?: ReplyDraft;
  dedupeContinuationPrefix?: string;
  onFirstSignal?: (kind: 'reasoning' | 'tool-progress', toolName?: string) => void;
}) {
  const { stepSignal, stepAbort, stepTools, steerHandle } = options;
  const convId = options.conversation.id;
  const textDetector = new SingleMessageLoopDetector({ channel: 'response' });
  const reasoningDetector = new SingleMessageLoopDetector({ channel: 'reasoning' });
  let splitter = new ThinkTagSplitter();
  const thinkingBlocks: ThinkingBlock[] = [];
  const toolCalls: ToolCall[] = [];
  let reasoning = '';
  let stopReason: string | undefined;
  let loopDetected = false;
  let visible = false;
  let firstSignalEmitted = false;
  let preempted = false;
  let sawSendToUserStart = false;
  let attemptFirstTokenMs: number | null = null;
  let visibleFirstTokenMs: number | null = null;
  let firstEventAtMs: number | null = null;
  let firstEventKind: string | null = null;
  let firstVisibleTextAtMs: number | null = null;
  let firstReasoningAtMs: number | null = null;
  let hasAttemptTokenReset = false;
  const rawReply = createReplyBuffer(deps, options, stepSignal, markVisible, options.pendingDraft);
  const reply = Object.defineProperties(
    { ...rawReply, noteToken },
    {
      firstTokenMs: {
        enumerable: true,
        get() {
          return hasAttemptTokenReset ? attemptFirstTokenMs : rawReply.firstTokenMs;
        },
      },
    },
  ) as typeof rawReply;

  function noteFirstEvent(kind: string) {
    if (firstEventAtMs === null) {
      firstEventAtMs = Date.now();
      firstEventKind = kind;
    }
  }

  function noteToken() {
    attemptFirstTokenMs ??= Date.now();
    rawReply.noteToken();
  }

  function markVisibleFirstToken() {
    visibleFirstTokenMs ??= Date.now();
  }

  function markFirstVisibleText() {
    firstVisibleTextAtMs ??= Date.now();
  }

  function emitFirstSignal(kind: 'reasoning' | 'tool-progress', toolName?: string) {
    if (firstSignalEmitted || visible || stepSignal.aborted || preempted) return;
    firstSignalEmitted = true;
    options.onFirstSignal?.(kind, toolName);
  }

  function markVisible() {
    attemptFirstTokenMs ??= Date.now();
    markVisibleFirstToken();
    if (hasVisibleText(reply.draft.text)) {
      markFirstVisibleText();
    }
    if (visible) return;
    visible = true;
    if (steerHandle) deps.turnSteer.setIdleSamplePreempter(convId, steerHandle, undefined);
  }
  if (steerHandle) {
    deps.turnSteer.setIdleSamplePreempter(convId, steerHandle, () => {
      if (visible || stepSignal.aborted) return false;
      preempted = true;
      stepAbort.abort(new DOMException('Steer preempted idle sample', 'AbortError'));
      return true;
    });
  }

  function abortLoop(channel: 'reasoning' | 'response') {
    loopDetected = true;
    stepAbort.abort(new DOMException(`Single-message ${channel} loop detected`, 'AbortError'));
  }

  function emitVisibleDelta(delta: string) {
    if (!delta) return;
    if (textDetector.push(delta)) {
      const { draft } = reply;
      if (!draft.text.length && delta.trim().length) {
        noteToken();
        markVisibleFirstToken();
        markFirstVisibleText();
        draft.timestampMs ??= Date.now();
        draft.text = delta.slice(0, 512);
      }
      abortLoop('response');
    } else {
      if (delta.trim().length > 0) {
        markFirstVisibleText();
      }
      reply.append(delta);
    }
  }

  let continuationFilter = createContinuationOverlapFilter(
    options.dedupeContinuationPrefix ?? '',
    emitVisibleDelta,
  );

  function acceptPart(part: ThinkSplitEvent) {
    const { draft } = reply;
    if (part.type === 'discard-prefix-as-reasoning') {
      // A closing tag can arrive after a prefilled thought was already streamed.
      emitFirstSignal('reasoning');
      reply.cancelTimer();
      continuationFilter.reset();
      if (draft.text.length) {
        reasoning += draft.text;
        if (reasoningDetector.push(draft.text)) abortLoop('reasoning');
      }
      reply.remove();
      if (!hasVisibleText(reply.draft.text)) {
        visibleFirstTokenMs = null;
        firstVisibleTextAtMs = null;
      }
    } else if (part.type === 'reasoning') {
      noteFirstEvent('reasoning');
      firstReasoningAtMs ??= Date.now();
      noteToken();
      emitFirstSignal('reasoning');
      if (reasoningDetector.push(part.delta)) return abortLoop('reasoning');
      reasoning += part.delta;
    } else {
      continuationFilter.push(part.delta);
    }
  }

  function acceptParts(parts: ThinkSplitEvent[]) {
    for (const part of parts) {
      acceptPart(part);
      if (loopDetected) break;
    }
  }

  function origin(candidate: StepCandidate): ReasoningOrigin | undefined {
    return candidate.provider
      ? { apiFormat: candidate.provider.apiFormat, providerId: candidate.providerId, model: candidate.model }
      : undefined;
  }

  function accept(event: Exclude<StreamEvent, { type: 'usage' }>, candidate: ResolvedCandidate) {
    switch (event.type) {
      case 'done':
        noteFirstEvent('done');
        acceptParts(splitter.finish());
        continuationFilter.flush();
        if (!loopDetected) stopReason = event.stopReason;
        if (
          toolCalls.length > 0 ||
          (hasVisibleText(reply.draft.text) &&
            !isSilentSentinelText(reply.draft.text, {
              afterSend: options.delivery.toolDeliveries > 0,
              silenceAllowed: options.isSilenceAllowedTurn,
            }))
        ) {
          markVisible();
        }
        break;
      case 'reasoning-signature':
        noteFirstEvent('reasoning');
        firstReasoningAtMs ??= Date.now();
        thinkingBlocks.push({
          thinking: event.thinking ?? reasoning,
          signature: event.signature,
          ...(event.redactedData ? { redactedData: event.redactedData } : {}),
          origin: event.origin ?? origin(candidate),
        });
        break;
      case 'discard-prefix-as-reasoning':
      case 'reasoning':
        acceptPart(event);
        break;
      case 'text':
        noteFirstEvent('text');
        acceptParts(splitter.push(event.delta));
        break;
      case 'tool-call':
        noteFirstEvent('tool-call');
        acceptParts(splitter.finish());
        continuationFilter.flush();
        if (loopDetected) break;
        markVisibleFirstToken();
        if (event.call.name === 'SendToUser') sawSendToUserStart = true;
        if (event.call.name !== 'SendToUser') emitFirstSignal('tool-progress', event.call.name);
        if (event.call.name !== 'SendToUser' && !sawSendToUserStart) reply.flushPreTool();
        reply.clearComposing();
        toolCalls.push(event.call);
        stepTools.prefetch(event.call);
        break;
    }
  }

  function clearSpeculativeTools() {
    stepTools.discardAll();
    toolCalls.length = 0;
    stopReason = undefined;
    sawSendToUserStart = false;
    visible = hasVisibleText(reply.draft.text);
    if (!visible) {
      visibleFirstTokenMs = null;
    }
    if (!visible && steerHandle) {
      deps.turnSteer.setIdleSamplePreempter(convId, steerHandle, () => {
        if (visible || stepSignal.aborted) return false;
        preempted = true;
        stepAbort.abort(new DOMException('Steer preempted idle sample', 'AbortError'));
        return true;
      });
    }
  }

  return {
    reply, toolCalls, accept,
    get reasoning() { return reasoning; },
    get stopReason() { return stopReason; },
    get loopDetected() { return loopDetected; },
    get preempted() { return preempted; },
    get visibleFirstTokenMs() { return visibleFirstTokenMs; },
    get firstEventAtMs() { return firstEventAtMs; },
    get firstEventKind() { return firstEventKind; },
    get firstVisibleTextAtMs() { return firstVisibleTextAtMs; },
    get firstReasoningAtMs() { return firstReasoningAtMs; },
    loopInfo: () => textDetector.check() ?? reasoningDetector.check(),
    finish() {
      if (loopDetected) return;
      stepSignal.throwIfAborted();
      acceptParts(splitter.finish());
      continuationFilter.flush();
    },
    onToolCallStart(name?: string) {
      if (loopDetected || stepSignal.aborted || preempted) return;
      if (name === 'SendToUser') sawSendToUserStart = true;
      acceptParts(splitter.finish());
      continuationFilter.flush();
      if (loopDetected || sawSendToUserStart) return;
      emitFirstSignal('tool-progress', name);
      reply.flushPreTool();
    },
    resetSpeculativeTools: clearSpeculativeTools,
    resetPreVisibleAttempt() {
      clearSpeculativeTools();
      reasoning = '';
      thinkingBlocks.length = 0;
      reasoningDetector.reset();
      textDetector.reset();
      splitter = new ThinkTagSplitter();
      continuationFilter = createContinuationOverlapFilter(
        options.dedupeContinuationPrefix ?? '',
        emitVisibleDelta,
      );
      firstSignalEmitted = false;
      if (!hasVisibleText(rawReply.draft.text)) {
        attemptFirstTokenMs = null;
        visibleFirstTokenMs = null;
        firstEventAtMs = null;
        firstEventKind = null;
        firstVisibleTextAtMs = null;
        firstReasoningAtMs = null;
        hasAttemptTokenReset = true;
      }
    },
    flushContinuationBuffer: () => continuationFilter.flush(),
    assistantMessage(candidate: StepCandidate): ChatMessage {
      const { text } = reply.draft;
      const reasoningOrigin = origin(candidate);
      return {
        role: 'assistant',
        content: text.trim().length > 0 ? text : '',
        toolCalls,
        ...(reasoning ? { reasoning } : {}),
        ...(reasoning && reasoningOrigin ? { reasoningOrigin } : {}),
        ...(thinkingBlocks.length > 0 ? { thinkingBlocks } : {}),
      };
    },
    dispose(interrupted: boolean) {
      reply.cancelTimer();
      if (loopDetected || stepSignal.aborted || preempted) stepTools.discardAll();
      if (steerHandle) deps.turnSteer.setIdleSamplePreempter(convId, steerHandle, undefined);
      if (interrupted && reply.draft.entryId && deps.results.hasActiveEntry(convId, reply.draft.entryId)) {
        reply.remove();
      }
    },
  };
}

export type StepStream = ReturnType<typeof createStepStream>;
