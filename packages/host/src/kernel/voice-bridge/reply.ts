import { buildVoiceToolFallbackConfirmation } from '../voice-tools.js';
import type { VoiceTurnInput } from './request.js';

/** One turn's spoken text and tool outcomes, including any partial reply on cancellation. */
export class VoiceReply {
  textAccum = '';
  sawReasoning = false;
  dispatchedVoiceTask = false;
  voiceWorkerId: string | undefined;
  cancelledVoiceTask = false;
  steeredVoiceTask = false;
  endVoiceCallRequested = false;
  endVoiceCallReason: string | undefined;
  readonly executedToolNames: string[] = [];

  finish({ agentId, userText, onTextDelta, signal }: VoiceTurnInput) {
    const {
      textAccum, sawReasoning, dispatchedVoiceTask, voiceWorkerId, cancelledVoiceTask,
      steeredVoiceTask, endVoiceCallRequested, endVoiceCallReason, executedToolNames,
    } = this;
    const cleaned = textAccum.trim();
    if (!cleaned && executedToolNames.length > 0 && !signal?.aborted) {
      const confirmation = buildVoiceToolFallbackConfirmation(
        executedToolNames,
        userText,
        dispatchedVoiceTask,
        cancelledVoiceTask,
        steeredVoiceTask,
      );
      try {
        onTextDelta(confirmation);
      } catch {
        // ignore listener errors
      }
      return {
        text: confirmation,
        ok: true,
        ...(dispatchedVoiceTask ? { dispatchedVoiceTask, voiceWorkerId } : {}),
        ...(endVoiceCallRequested
          ? { endVoiceCall: true, ...(endVoiceCallReason ? { endVoiceCallReason } : {}) }
          : {}),
      };
    }
    if (!cleaned) {
      if (signal?.aborted) {
        return { text: '', ok: false, errorCode: 'aborted' };
      }
      const emptyErr = sawReasoning
        ? 'Voice model only produced internal reasoning without spoken text; lower reasoning effort or select a faster voice call model.'
        : 'Voice model returned an empty reply.';
      console.warn(`[rokbot-voice] streamVoiceTurn empty reply for agent ${agentId}: ${emptyErr}`);
      return { text: '', ok: false, errorCode: 'voice_empty_reply', error: emptyErr };
    }
    return {
      text: cleaned,
      ok: true,
      ...(dispatchedVoiceTask ? { dispatchedVoiceTask, voiceWorkerId } : {}),
      ...(endVoiceCallRequested
        ? { endVoiceCall: true, ...(endVoiceCallReason ? { endVoiceCallReason } : {}) }
        : {}),
    };
  }

  fail({ agentId, signal }: VoiceTurnInput, err: unknown) {
    if (signal?.aborted) {
      return { text: this.textAccum.trim(), ok: false, errorCode: 'aborted' };
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(`[rokbot-voice] streamVoiceTurn failed for agent ${agentId}:`, errMsg);
    return { text: '', ok: false, errorCode: 'voice_llm_failed', error: errMsg };
  }
}
