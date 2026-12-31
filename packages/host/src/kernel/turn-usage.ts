import type { ScenarioKey } from '@rokbot/protocol';
import type { HostDatabase } from '../storage/db.js';
import { autoCompactionThreshold } from './compaction.js';
import {
  classifyPrefixCacheStatus, type ContextObservations, type PrefixBreakReason, type RequestFingerprint,
} from './context-observations.js';
import type { ContextPlan, SentPrefixState } from './context-planner.js';
import {
  messageDigest, type ContextCacheTracker, type ModelObservationRecorder, type SpanCollector,
} from './engine/index.js';
import { computeUsageCostUsd } from './model-pricing.js';
import { sortToolsDeterministically } from './providers/canonical-json.js';
import type { ChatMessage, ToolSpec, Usage } from './providers/types.js';
import type { ModelRouter, ResolvedCandidate } from './router.js';
import type { StepCandidate } from './turn-step-request.js';
import type { StepStream } from './turn-stream.js';

const ESTIMATED_IMAGE_TOKENS = 1000;

export interface StepUsageDeps {
  db: HostDatabase;
  router: ModelRouter;
  tracer: SpanCollector;
  modelObserver: ModelObservationRecorder;
  lastObservedContext: ContextObservations['lastObservedContext'];
  lastRequestFingerprints: ReadonlyMap<string, RequestFingerprint>;
  contextCacheTracker: ContextCacheTracker;
  setSentPrefixState: (key: string, state: SentPrefixState) => void;
  setLastRequestFingerprint: (key: string, fingerprint: RequestFingerprint) => void;
}

export function addUsage(agg: Usage, usage: Usage) {
  agg.input += usage.input;
  agg.output += usage.output;
  agg.cacheRead = (agg.cacheRead ?? 0) + (usage.cacheRead ?? 0);
  agg.cacheWrite = (agg.cacheWrite ?? 0) + (usage.cacheWrite ?? 0);
  agg.reasoning = (agg.reasoning ?? 0) + (usage.reasoning ?? 0);
  if (typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd >= 0) {
    agg.costUsd = (agg.costUsd ?? 0) + usage.costUsd;
  }
}

/** Usage can arrive before a stream fails. Only a live, completed sample commits its prefix. */
export function createStepUsage(deps: StepUsageDeps, params: {
  convId: string;
  userId: string;
  requestId: string;
  botId: string;
  stepIndex: number;
  stepStartMs: number;
  stepScenario?: ScenarioKey;
  stepEffortOverride?: string;
  stepCompactionSeq: number;
  offeredTools: ToolSpec[];
  prefixCacheKey: string;
  ephemeralTailHash?: string;
  skipPrefixCommit?: boolean;
  plan: ContextPlan;
  agg: Usage;
}) {
  const {
    convId, userId, requestId, botId, stepIndex, stepStartMs, stepScenario,
    stepEffortOverride, stepCompactionSeq, offeredTools, prefixCacheKey, ephemeralTailHash, plan, agg,
  } = params;
  const toolsDigest = messageDigest(sortToolsDeterministically(offeredTools, 'session'));
  // A fallback can select a different image budget. Hash the final snapshot
  // lazily, once for both usage telemetry and the provider cache tracker.
  let digested: { messages: ChatMessage[]; digests: string[] } | undefined;
  function requestFingerprint(candidate: StepCandidate): RequestFingerprint {
    if (digested?.messages !== plan.messages) {
      digested = { messages: plan.messages, digests: plan.messages.map(messageDigest) };
    }
    return {
      providerId: candidate.providerId,
      model: candidate.model,
      effort: stepEffortOverride ?? candidate.effort,
      toolsDigest,
      messageDigests: digested.digests,
      compactionSeq: stepCompactionSeq,
    };
  }

  let stepCacheReadTokens: number | undefined;
  let sawUsage = false;

  function persist(candidate: StepCandidate, usage: Usage, stepFirstTokenMs: number | null) {
    const providerCostUsd =
      typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd) && usage.costUsd >= 0
        ? usage.costUsd
        : null;
    const stepCostUsd =
      providerCostUsd ??
      computeUsageCostUsd(
        {
          inputTokens: usage.input,
          outputTokens: usage.output,
          cachedTokens: usage.cacheRead,
          cacheWriteTokens: usage.cacheWrite,
        },
        deps.router.getPricingForModel(candidate.model, {
          providerId: candidate.providerId,
          profileId: candidate.profileId,
        }),
      );
    deps.db.recordUsage({
      userId,
      agentId: convId,
      providerId: candidate.providerId,
      profileId: candidate.profileId,
      model: candidate.model,
      input: usage.input,
      output: usage.output,
      ...(sawUsage ? { cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, reasoning: usage.reasoning } : {}),
      latencyMs: Math.max(1, Date.now() - stepStartMs),
      ttftMs: stepFirstTokenMs !== null ? Math.max(0, stepFirstTokenMs - stepStartMs) : undefined,
      generationMs: stepFirstTokenMs !== null ? Math.max(1, Date.now() - stepFirstTokenMs) : undefined,
      ...(stepCostUsd !== null ? { costUsd: stepCostUsd } : {}),
    });
  }

  function record(candidate: ResolvedCandidate, usage: Usage, stepFirstTokenMs: number | null) {
    sawUsage = true;
    stepCacheReadTokens = usage.cacheRead;
    addUsage(agg, usage);
    const hitRatio =
      usage.input > 0 ? (usage.cacheRead ?? 0) / usage.input : 1;
    const envelopeStatus = classifyPrefixCacheStatus(
      deps.lastRequestFingerprints.get(prefixCacheKey), requestFingerprint(candidate),
    );
    const expectedCacheStatus = plan.rebuildReason === 'compacted' ? 'compacted'
      : envelopeStatus === 'warm-append' && plan.rebuildReason !== 'none' ? 'history-rewritten'
      : envelopeStatus;
    const cacheBreakReason: PrefixBreakReason =
      expectedCacheStatus !== 'warm-append'
        ? expectedCacheStatus
        : usage.input >= 4_096 && hitRatio < 0.5
          ? 'provider-evicted-or-cold'
          : null;
    if (cacheBreakReason === 'provider-evicted-or-cold') {
      console.warn(
        `[rokbot-cache] unexpected miss agent=${convId} model=${candidate.model} in=${usage.input} cacheRead=${usage.cacheRead ?? 0} ratio=${(hitRatio * 100).toFixed(1)}%`,
      );
    }
    deps.lastObservedContext.set(convId, {
      inputTokens: usage.input,
      cacheReadTokens: usage.cacheRead ?? 0,
      cacheWriteTokens: usage.cacheWrite ?? 0,
      outputTokens: usage.output,
      contextWindowTokens: candidate.contextWindowTokens,
      summaryThresholdTokens: autoCompactionThreshold(candidate, deps.router.getCompactionDefaults?.()),
      model: candidate.model,
      providerId: candidate.providerId,
      providerName: candidate.providerConfig?.name ?? candidate.providerId,
      apiFormat: candidate.providerConfig?.apiFormat ?? candidate.provider?.apiFormat ?? 'unknown',
      observedAtMs: Date.now(),
      inFlight: true,
      cacheStatus: expectedCacheStatus,
      rebuildReason: plan.rebuildReason,
      cacheBreakReason,
    });
    persist(candidate, usage, stepFirstTokenMs);
  }

  function commit(candidate: StepCandidate, stream: StepStream): SentPrefixState {
    const sentState = {
      ...plan.nextSentState,
      tools: offeredTools,
      model: candidate.model,
      providerId: candidate.providerId,
    };
    const sentFingerprint = requestFingerprint(candidate);
    const cut = ephemeralTailHash ? sentState.sourceHashes.lastIndexOf(ephemeralTailHash) : -1;
    if (params.skipPrefixCommit) {
      // Turn-local overflow compaction rewrote messages for this hidden automation turn;
      // do not overwrite the shared parent sentPrefixState or lastRequestFingerprint.
    } else if (cut >= 1) {
      deps.setSentPrefixState(prefixCacheKey, {
        ...sentState,
        messages: sentState.messages.slice(0, cut),
        sourceHashes: sentState.sourceHashes.slice(0, cut),
      });
      deps.setLastRequestFingerprint(prefixCacheKey, {
        ...sentFingerprint,
        messageDigests: sentFingerprint.messageDigests.slice(0, cut),
      });
    } else {
      deps.setSentPrefixState(prefixCacheKey, sentState);
      deps.setLastRequestFingerprint(prefixCacheKey, sentFingerprint);
    }
    deps.contextCacheTracker.record(
      { scope: `${candidate.providerId}\n${candidate.model}`, prefixDigests: sentFingerprint.messageDigests },
      stepCacheReadTokens,
    );

    const textAccum = stream.reply.draft.text;
    const { reasoning: reasoningAccum, toolCalls } = stream;
    if (!sawUsage && (textAccum.length > 0 || reasoningAccum.length > 0 || toolCalls.length > 0)) {
      const estInput = Math.max(
        16,
        Math.ceil(
          plan.messages.reduce((s, m) => {
            const imgTokens = m.role === 'user' && m.images ? m.images.length * ESTIMATED_IMAGE_TOKENS : 0;
            return s + m.content.length / 4 + imgTokens;
          }, 0),
        ),
      );
      const estOutput = Math.max(8, Math.ceil((textAccum.length + reasoningAccum.length) / 4));
      agg.input += estInput;
      agg.output += estOutput;
      persist(candidate, { input: estInput, output: estOutput }, stream.reply.firstTokenMs);
    }
    return sentState;
  }

  const span = deps.tracer.startSpan('llm.step', { agentId: convId, botId, scenario: stepScenario, stepIndex });
  const startedMs = Date.now();
  function finish(candidate: StepCandidate, stream: StepStream, error?: string) {
    const { model, providerId } = candidate;
    if (error !== undefined) deps.tracer.endSpan(span, 'error', { error });
    else deps.tracer.endSpan(span, 'ok', { model, providerId, toolCalls: stream.toolCalls.length });
    if (!deps.modelObserver.isEnabled()) return;
    deps.modelObserver.record({
      agentId: convId, requestId, providerId, model, scenario: stepScenario,
      request: { messages: plan.messages, tools: offeredTools.map((t) => t.name) },
      ...(error !== undefined ? { error } : {
        response: {
          textLength: stream.reply.draft.text.length,
          toolCalls: stream.toolCalls.map((t) => t.name),
          stopReason: stream.stopReason,
        },
      }),
      durationMs: Math.max(1, Date.now() - startedMs),
    });
  }

  return {
    record, commit, finish,
    preempt: () => deps.tracer.endSpan(span, 'ok', { preemptedForSteer: true }),
  };
}
