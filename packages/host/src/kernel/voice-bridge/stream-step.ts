import type { HostDatabase } from '../../storage/db.js';
import { computeUsageCostUsd } from '../model-pricing.js';
import { ThinkTagSplitter } from '../providers/think-tag-filter.js';
import type { ToolCall, ToolSpec } from '../providers/types.js';
import type { ModelRouter } from '../router.js';
import { dedupeVoiceStepContinuation, isToolsRejected400Error } from '../voice-tools.js';
import type { PreparedVoiceTurn } from './request.js';

export async function streamVoiceStep(
  deps: { db: HostDatabase; router: ModelRouter },
  turn: PreparedVoiceTurn,
  stepTools: ToolSpec[],
  step: number,
  textAccum: string,
) {
  const { agentId, userId, signal, onTextDelta, live, agent, messages } = turn;
  const { voiceRouteInfo, voiceEffort } = turn.route;
  let sawReasoning = false;
  let stepText = '';
  let stepCalls: ToolCall[] = [];
  let retriedWithoutTools = false;
  let step1DedupePending = step === 1 && textAccum.trim().length > 0;
  let step1LeadBuf = '';
  const dedupeFlushLimit = Math.max(64, Math.min(200, textAccum.trim().length + 32));

  const flushStep1Dedupe = () => {
    if (!step1DedupePending) return;
    step1DedupePending = false;
    const deduped = dedupeVoiceStepContinuation(textAccum, step1LeadBuf);
    step1LeadBuf = '';
    if (deduped) {
      stepText += deduped;
      try {
        onTextDelta(deduped);
      } catch {
        // ignore delta listener errors
      }
    }
  };

  while (true) {
    const attemptStartMs = Date.now();
    let attemptFirstTokenMs: number | null = null;
    stepText = '';
    stepCalls = [];
    step1LeadBuf = '';
    step1DedupePending = step === 1 && textAccum.trim().length > 0;
    let emittedAnyOutputThisAttempt = false;
    const voiceThinkSplitter = new ThinkTagSplitter();
    const emitVoiceText = (delta: string) => {
      if (!delta) return;
      if (attemptFirstTokenMs === null) attemptFirstTokenMs = Date.now();
      emittedAnyOutputThisAttempt = true;
      if (step1DedupePending) {
        step1LeadBuf += delta;
        if (step1LeadBuf.length >= dedupeFlushLimit) {
          flushStep1Dedupe();
        }
        return;
      }
      stepText += delta;
      try {
        onTextDelta(delta);
      } catch {
        // ignore delta listener errors
      }
    };

    try {
      for await (const { event, candidate } of deps.router.streamWithFallback(
        agentId,
        {
          messages,
          tools: stepTools,
          effort: voiceEffort,
          signal,
          metadata: {
            agentId,
            botId: agent.id,
            botName: agent.name,
            voiceCall: true,
            voiceSidecar: true,
            responseId: live?.responseId,
            voiceRouteMode: voiceRouteInfo.mode,
          },
        },
        'voiceCall',
      )) {
        if (signal?.aborted) break;
        if (event.type === 'reasoning' || event.type === 'reasoning-signature') {
          if (event.type === 'reasoning' && attemptFirstTokenMs === null) attemptFirstTokenMs = Date.now();
          sawReasoning = true;
        } else if (event.type === 'discard-prefix-as-reasoning') {
          sawReasoning = true;
          stepText = '';
          step1LeadBuf = '';
          step1DedupePending = step === 1 && textAccum.trim().length > 0;
        } else if (event.type === 'text') {
          for (const part of voiceThinkSplitter.push(event.delta)) {
            if (part.type === 'reasoning') sawReasoning = true;
            else if (part.type === 'discard-prefix-as-reasoning') {
              sawReasoning = true;
              stepText = '';
              step1LeadBuf = '';
              step1DedupePending = step === 1 && textAccum.trim().length > 0;
            } else if (part.type === 'text') emitVoiceText(part.delta);
          }
        } else if (event.type === 'tool-call') {
          emittedAnyOutputThisAttempt = true;
          for (const part of voiceThinkSplitter.finish()) {
            if (part.type === 'reasoning') sawReasoning = true;
            else if (part.type === 'discard-prefix-as-reasoning') {
              sawReasoning = true;
              stepText = '';
              step1LeadBuf = '';
              step1DedupePending = step === 1 && textAccum.trim().length > 0;
            } else if (part.type === 'text') emitVoiceText(part.delta);
          }
          flushStep1Dedupe();
          stepCalls.push(event.call);
        } else if (event.type === 'usage') {
          const voiceCostUsd = computeUsageCostUsd(
            {
              inputTokens: event.usage.input,
              outputTokens: event.usage.output,
              cachedTokens: event.usage.cacheRead,
            },
            deps.router.getPricingForModel(candidate.model, {
              providerId: candidate.providerId,
              profileId: candidate.profileId,
            }),
          );
          deps.db.recordUsage({
            userId,
            agentId,
            providerId: candidate.providerId,
            profileId: candidate.profileId,
            model: candidate.model,
            kind: 'voice',
            input: event.usage.input,
            output: event.usage.output,
            cacheRead: event.usage.cacheRead,
            reasoning: event.usage.reasoning,
            latencyMs: Math.max(1, Date.now() - attemptStartMs),
            ttftMs: attemptFirstTokenMs !== null ? Math.max(0, attemptFirstTokenMs - attemptStartMs) : undefined,
            generationMs: attemptFirstTokenMs !== null ? Math.max(1, Date.now() - attemptFirstTokenMs) : undefined,
            ...(voiceCostUsd !== null ? { costUsd: voiceCostUsd } : {}),
          });
        }
      }
      if (!signal?.aborted) {
        for (const part of voiceThinkSplitter.finish()) {
          if (part.type === 'reasoning') sawReasoning = true;
          else if (part.type === 'discard-prefix-as-reasoning') {
            sawReasoning = true;
            stepText = '';
            step1LeadBuf = '';
            step1DedupePending = step === 1 && textAccum.trim().length > 0;
          } else if (part.type === 'text') emitVoiceText(part.delta);
        }
        flushStep1Dedupe();
      }
      break;
    } catch (attemptErr) {
      if (
        step === 0 &&
        !retriedWithoutTools &&
        !emittedAnyOutputThisAttempt &&
        stepTools.length > 0 &&
        !signal?.aborted &&
        isToolsRejected400Error(attemptErr)
      ) {
        retriedWithoutTools = true;
        console.warn(
          `[rokbot-voice] model rejected tools parameter for agent ${agentId}, retrying without tools:`,
          attemptErr instanceof Error ? attemptErr.message : attemptErr,
        );
        stepTools = [];
        continue;
      }
      throw attemptErr;
    }
  }
  return { stepText, stepCalls, stepTools, sawReasoning };
}
