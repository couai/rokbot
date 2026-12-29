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

/** One provider sample. Reasoning is retained for replay and loop detection only. */
export function createStepStream(deps: StreamDeps, options: ReplyOptions & {
  stepSignal: AbortSignal;
  stepAbort: AbortController;
  stepTools: StepTools;
  steerHandle: TurnSteerHandle | null;
  pendingDraft?: ReplyDraft;
}) {
  const { stepSignal, stepAbort, stepTools, steerHandle } = options;
  const convId = options.conversation.id;
  const textDetector = new SingleMessageLoopDetector({ channel: 'response' });
  const reasoningDetector = new SingleMessageLoopDetector({ channel: 'reasoning' });
  const splitter = new ThinkTagSplitter();
  const thinkingBlocks: ThinkingBlock[] = [];
  const toolCalls: ToolCall[] = [];
  let reasoning = '';
  let stopReason: string | undefined;
  let loopDetected = false;
  let visible = false;
  let preempted = false;
  const reply = createReplyBuffer(deps, options, stepSignal, markVisible, options.pendingDraft);

  function markVisible() {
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

  function acceptPart(part: ThinkSplitEvent) {
    const { draft } = reply;
    if (part.type === 'discard-prefix-as-reasoning') {
      // A closing tag can arrive after a prefilled thought was already streamed.
      reply.cancelTimer();
      if (draft.text.length) {
        reasoning += draft.text;
        if (reasoningDetector.push(draft.text)) abortLoop('reasoning');
      }
      reply.remove();
    } else if (part.type === 'reasoning') {
      reply.noteToken();
      if (reasoningDetector.push(part.delta)) return abortLoop('reasoning');
      reasoning += part.delta;
    } else if (textDetector.push(part.delta)) {
      if (!draft.text.length && part.delta.trim().length) {
        reply.noteToken();
        draft.timestampMs ??= Date.now();
        draft.text = part.delta.slice(0, 512);
      }
      abortLoop('response');
    } else {
      reply.append(part.delta);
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
        acceptParts(splitter.finish());
        if (!loopDetected) stopReason = event.stopReason;
        break;
      case 'reasoning-signature':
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
        acceptParts(splitter.push(event.delta));
        break;
      case 'tool-call':
        acceptParts(splitter.finish());
        if (loopDetected) break;
        markVisible();
        reply.clearComposing();
        toolCalls.push(event.call);
        stepTools.prefetch(event.call);
        break;
    }
  }

  return {
    reply, toolCalls, accept,
    get reasoning() { return reasoning; },
    get stopReason() { return stopReason; },
    get loopDetected() { return loopDetected; },
    get preempted() { return preempted; },
    loopInfo: () => textDetector.check() ?? reasoningDetector.check(),
    finish() {
      if (loopDetected) return;
      stepSignal.throwIfAborted();
      acceptParts(splitter.finish());
    },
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
