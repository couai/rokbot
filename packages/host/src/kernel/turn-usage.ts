import type { ScenarioKey } from '@rokbot/protocol';
import { HOST_VERSION } from '../util/host-version.js';
import type { HostDatabase } from '../storage/db.js';
import { autoCompactionThreshold } from './compaction.js';
import {
  classifyPrefixCacheStatus, type ContextObservations, type PrefixBreakReason, type RequestFingerprint,
} from './context-observations.js';
import type { ContextPlan, SentPrefixState } from './context-planner.js';
import {
  attributePrefixChanges,
  computeBlockFingerprints,
  type BlockFingerprints,
  type PrefixAttributionResult,
} from './diagnostics/prefix-attribution.js';
import { recordTurnDiagnostic, type TurnDiagnosticStatus } from './diagnostics/turn-telemetry.js';
import { classifyDiagnosticError, recordDiagnosticSourceOutcome } from './diagnostics/health-errors.js';
import {
  messageDigest, type ContextCacheTracker, type ModelObservationRecorder, type SpanCollector,
} from './engine/index.js';
import { computeUsageCostUsd } from './model-pricing.js';
import { resolvePromptCacheRetentionMs } from './prompt-retention.js';
import { sortToolsDeterministically } from './providers/canonical-json.js';
import type { ChatMessage, ToolSpec, Usage } from './providers/types.js';
import { getCandidateAdaptationDigest } from './router/stream.js';
import type { ModelRouter, ResolvedCandidate } from './router.js';
import type { StepCandidate } from './turn-step-request.js';
import type { StepStream } from './turn-stream.js';

const ESTIMATED_IMAGE_TOKENS = 1000;
const MAX_MODEL_CACHE_STATS = 256;

interface ModelCacheActivityStats {
  warmEligibleSteps: number;
  sawCacheActivity: boolean;
}

const modelCacheStatsByFingerprints = new WeakMap<
  ReadonlyMap<string, RequestFingerprint>,
  Map<string, ModelCacheActivityStats>
>();

function getModelCacheStats(
  fingerprints: ReadonlyMap<string, RequestFingerprint>,
  providerId: string,
  model: string,
): ModelCacheActivityStats {
  let byModel = modelCacheStatsByFingerprints.get(fingerprints);
  if (!byModel) {
    byModel = new Map();
    modelCacheStatsByFingerprints.set(fingerprints, byModel);
  }
  const key = `${providerId}\n${model}`;
  let entry = byModel.get(key);
  if (entry) {
    byModel.delete(key);
    byModel.set(key, entry);
    return entry;
  }
  entry = { warmEligibleSteps: 0, sawCacheActivity: false };
  if (byModel.size >= MAX_MODEL_CACHE_STATS) {
    const oldest = byModel.keys().next().value;
    if (oldest !== undefined) byModel.delete(oldest);
  }
  byModel.set(key, entry);
  return entry;
}

interface CachedToolsDigest {
  snapshot: ToolSpec[];
  digest: string;
}

const frozenToolTreeCache = new WeakMap<object, boolean>();
const offeredToolsDigestCache = new WeakMap<readonly ToolSpec[], CachedToolsDigest>();

function isToolTreeFrozen(value: unknown, seen = new Set<object>()): boolean {
  if (!value || typeof value !== 'object') return true;
  if (frozenToolTreeCache.get(value) === true) return true;
  if (seen.has(value)) return true;
  if (!Object.isFrozen(value)) return false;
  seen.add(value);
  for (const child of Object.values(value)) {
    if (!isToolTreeFrozen(child, seen)) return false;
  }
  seen.delete(value);
  frozenToolTreeCache.set(value, true);
  return true;
}

function resolveOfferedToolsDigest(offeredTools: readonly ToolSpec[]): string {
  const cached = offeredToolsDigestCache.get(offeredTools);
  if (
    cached &&
    cached.snapshot.length === offeredTools.length &&
    cached.snapshot.every((t, i) => t === offeredTools[i])
  ) {
    return cached.digest;
  }
  const digest = messageDigest(sortToolsDeterministically(offeredTools, 'session'));
  if (offeredTools.every((t) => isToolTreeFrozen(t))) {
    offeredToolsDigestCache.set(offeredTools, {
      snapshot: offeredTools.slice(),
      digest,
    });
  }
  return digest;
}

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
  hostVersion?: string;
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
  turnId?: string;
  requestId: string;
  botId: string;
  stepIndex: number;
  stepStartMs: number;
  promptAssemblyMs?: number | null;
  stepScenario?: ScenarioKey;
  stepEffortOverride?: string;
  stepCompactionSeq: number;
  offeredTools: ToolSpec[];
  baseToolCount?: number;
  prefixCacheKey: string;
  ephemeralTailHash?: string;
  skipPrefixCommit?: boolean;
  plan: ContextPlan;
  agg: Usage;
}) {
  const {
    convId, userId, turnId, requestId, botId, stepIndex, stepStartMs, promptAssemblyMs, stepScenario,
    stepEffortOverride, stepCompactionSeq, offeredTools, prefixCacheKey, ephemeralTailHash, plan, agg,
  } = params;
  // A fallback can select a different image budget. Hash the final snapshot
  // lazily, once for both usage telemetry and the provider cache tracker.
  let toolsDigest: string | undefined;
  let digested: { messages: ChatMessage[]; digests: string[] } | undefined;
  let cachedBlockFingerprints: BlockFingerprints | undefined;
  function requestFingerprint(candidate: StepCandidate): RequestFingerprint {
    toolsDigest ??= resolveOfferedToolsDigest(offeredTools);
    if (digested?.messages !== plan.messages) {
      digested = { messages: plan.messages, digests: plan.messages.map(messageDigest) };
      cachedBlockFingerprints = undefined;
    }
    const adaptationVersion = getCandidateAdaptationDigest(candidate);
    if (!cachedBlockFingerprints) {
      cachedBlockFingerprints = computeBlockFingerprints({
        messages: plan.messages,
        messageDigests: digested.digests,
        toolsDigest,
        toolCount: offeredTools.length,
      });
    }
    return {
      providerId: candidate.providerId,
      model: candidate.model,
      effort: stepEffortOverride ?? candidate.effort,
      ...(adaptationVersion ? { adaptationVersion } : {}),
      toolsDigest,
      messageDigests: digested.digests,
      compactionSeq: stepCompactionSeq,
      blockFingerprints: cachedBlockFingerprints,
    };
  }

  let stepCacheReadTokens: number | undefined;
  let stepCacheWriteTokens: number | undefined;
  let stepInputTokens: number | undefined;
  let stepOutputTokens: number | undefined;
  let stepReasoningTokens: number | undefined;
  let stepCacheReported: boolean | null = null;
  let stepCacheReadReported: boolean | null = null;
  let stepCacheWriteReported: boolean | null = null;
  let stepCacheHitRate: number | null = null;
  let stepFirstTokenObservedMs: number | null = null;
  let stepAttribution: PrefixAttributionResult | null = null;
  let stepPrefixStatus: string | null = null;
  let stepRetryCount = 0;
  let stepFailoverCount = 0;
  let diagnosticFinalized = false;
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
      scenario: stepScenario ?? 'chat',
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
    const cacheReadReported =
      typeof usage.cacheRead === 'number' && Number.isFinite(usage.cacheRead) && usage.cacheRead >= 0;
    const cacheWriteReported =
      typeof usage.cacheWrite === 'number' && Number.isFinite(usage.cacheWrite) && usage.cacheWrite >= 0;
    const validInputDenominator =
      typeof usage.input === 'number' && Number.isFinite(usage.input) && usage.input > 0;
    stepCacheReadTokens = cacheReadReported ? usage.cacheRead : undefined;
    stepCacheWriteTokens = cacheWriteReported ? usage.cacheWrite : undefined;
    stepInputTokens = usage.input;
    stepOutputTokens = usage.output;
    stepReasoningTokens = usage.reasoning;
    stepFirstTokenObservedMs = stepFirstTokenMs;
    stepCacheReadReported = cacheReadReported;
    stepCacheWriteReported = cacheWriteReported;
    stepCacheReported = cacheReadReported;
    addUsage(agg, usage);
    const prev = deps.lastRequestFingerprints.get(prefixCacheKey);
    const prevInputTokens = prev?.inputTokens;
    const hitRatio =
      cacheReadReported && prevInputTokens !== undefined && prevInputTokens > 0
        ? Math.min(1, Math.max(0, usage.cacheRead! / prevInputTokens))
        : cacheReadReported && validInputDenominator
          ? Math.min(1, Math.max(0, usage.cacheRead! / usage.input))
          : null;
    stepCacheHitRate =
      cacheReadReported && validInputDenominator
        ? Math.min(1, Math.max(0, usage.cacheRead! / usage.input))
        : null;
    const curFp = requestFingerprint(candidate);
    const envelopeStatus = classifyPrefixCacheStatus(prev, curFp);
    const expectedCacheStatus = plan.rebuildReason === 'compacted' ? 'compacted'
      : envelopeStatus === 'warm-append' && plan.rebuildReason !== 'none' ? 'history-rewritten'
      : envelopeStatus;
    stepPrefixStatus = expectedCacheStatus;
    const now = Date.now();
    const prevCacheActive = prev?.cacheActive ?? false;
    const apiFormat = candidate.providerConfig?.apiFormat ?? candidate.provider?.apiFormat ?? '';
    const retentionMs = resolvePromptCacheRetentionMs(apiFormat, candidate.model);
    const expiredByRetention =
      retentionMs > 0 &&
      prev?.committedAtMs !== undefined &&
      now - prev.committedAtMs > retentionMs;
    const tooSmallWithoutCache =
      (prevInputTokens !== undefined ? prevInputTokens < 4_096 : usage.input < 4_096) && !prevCacheActive;
    const isWarmEligible =
      expectedCacheStatus === 'warm-append' &&
      !tooSmallWithoutCache &&
      !expiredByRetention &&
      apiFormat !== 'demo';
    const modelCacheStats = getModelCacheStats(deps.lastRequestFingerprints, candidate.providerId, candidate.model);
    const stepCacheActive = (stepCacheReadTokens ?? 0) > 0 || (stepCacheWriteTokens ?? 0) > 0;
    if (stepCacheActive || prevCacheActive) {
      modelCacheStats.sawCacheActivity = true;
    }
    const priorWarmZeroCache =
      isWarmEligible && modelCacheStats.warmEligibleSteps > 0 && !modelCacheStats.sawCacheActivity;
    if (isWarmEligible) {
      modelCacheStats.warmEligibleSteps += 1;
    }
    const cacheBreakReason: PrefixBreakReason =
      expectedCacheStatus !== 'warm-append'
        ? expectedCacheStatus
        : cacheReadReported && isWarmEligible && !priorWarmZeroCache && hitRatio !== null && hitRatio < 0.5
          ? 'provider-evicted-or-cold'
          : null;
    stepAttribution = attributePrefixChanges({
      prevFingerprint: prev,
      prevBlocks: prev?.blockFingerprints,
      curFingerprint: curFp,
      curBlocks: curFp.blockFingerprints ?? computeBlockFingerprints({
        messages: plan.messages,
        messageDigests: curFp.messageDigests,
        toolsDigest: curFp.toolsDigest,
        toolCount: offeredTools.length,
      }),
      prefixStatus: expectedCacheStatus,
      rebuildReason: plan.rebuildReason,
      cacheBreakReason,
      cacheReported: cacheReadReported,
      cacheReadReported,
      cacheWriteReported,
      inputTokens: usage.input,
      cacheReadTokens: stepCacheReadTokens ?? null,
      cacheWriteTokens: stepCacheWriteTokens ?? null,
      cacheHitRate: stepCacheHitRate,
      nowMs: now,
      retentionMs,
    });
    if (cacheBreakReason === 'provider-evicted-or-cold' && hitRatio !== null) {
      console.warn(
        `[rokbot-cache] unexpected miss agent=${convId} model=${candidate.model} in=${usage.input} prevIn=${prevInputTokens ?? usage.input} cacheRead=${usage.cacheRead ?? 0} ratio=${(hitRatio * 100).toFixed(1)}%`,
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
      observedAtMs: now,
      inFlight: true,
      cacheStatus: expectedCacheStatus,
      rebuildReason: plan.rebuildReason,
      cacheBreakReason,
    });
    persist(candidate, usage, stepFirstTokenMs);
  }

  function commit(candidate: StepCandidate, stream: StepStream): SentPrefixState {
    const sentState: SentPrefixState = {
      ...plan.nextSentState,
      tools: offeredTools,
      ...(typeof params.baseToolCount === 'number' ? { baseToolCount: params.baseToolCount } : {}),
      model: candidate.model,
      providerId: candidate.providerId,
    };
    const sentFingerprint: RequestFingerprint = {
      ...requestFingerprint(candidate),
      committedAtMs: Date.now(),
      inputTokens: stepInputTokens ?? 0,
      cacheActive: (stepCacheReadTokens ?? 0) > 0 || (stepCacheWriteTokens ?? 0) > 0,
    };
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
      stepInputTokens,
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
      const firstVisibleMs =
        stream.visibleFirstTokenMs !== undefined ? stream.visibleFirstTokenMs : stream.reply.firstTokenMs;
      persist(candidate, { input: estInput, output: estOutput }, firstVisibleMs);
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

  function finalizeDiagnostic(opts: {
    status: TurnDiagnosticStatus;
    candidate: StepCandidate;
    stream: StepStream;
    toolExecutionMs?: number | null;
    errorCategory?: string | null;
    hostVersion?: string | null;
  }) {
    if (diagnosticFinalized) return;
    diagnosticFinalized = true;
    const now = Date.now();
    const { status, candidate, stream, toolExecutionMs, errorCategory, hostVersion } = opts;
    const curFp = requestFingerprint(candidate);
    const prev = deps.lastRequestFingerprints.get(prefixCacheKey);
    const attr =
      stepAttribution ??
      attributePrefixChanges({
        prevFingerprint: prev,
        prevBlocks: prev?.blockFingerprints,
        curFingerprint: curFp,
        curBlocks:
          curFp.blockFingerprints ??
          computeBlockFingerprints({
            messages: plan.messages,
            messageDigests: curFp.messageDigests,
            toolsDigest: curFp.toolsDigest,
            toolCount: offeredTools.length,
          }),
        prefixStatus: (stepPrefixStatus as ReturnType<typeof classifyPrefixCacheStatus>) ?? classifyPrefixCacheStatus(prev, curFp),
        rebuildReason: plan.rebuildReason,
        cacheBreakReason: null,
        cacheReported: stepCacheReadReported === true,
        cacheReadReported: stepCacheReadReported === true,
        cacheWriteReported: stepCacheWriteReported === true,
        inputTokens: stepInputTokens ?? null,
        cacheReadTokens: stepCacheReadReported === true ? (stepCacheReadTokens ?? null) : null,
        cacheWriteTokens: stepCacheWriteReported === true ? (stepCacheWriteTokens ?? null) : null,
        cacheHitRate: stepCacheHitRate,
        nowMs: now,
        retentionMs: resolvePromptCacheRetentionMs(
          candidate.providerConfig?.apiFormat ?? candidate.provider?.apiFormat ?? '',
          candidate.model,
        ),
      });

    const firstEventAt = stream.firstEventAtMs;
    const firstVisibleTextAt = stream.firstVisibleTextAtMs;
    const firstReasoningAt = stream.firstReasoningAtMs;
    const ttftAt = stepFirstTokenObservedMs ?? stream.visibleFirstTokenMs;
    const firstEventMs = firstEventAt !== null ? Math.max(0, firstEventAt - stepStartMs) : null;
    const firstVisibleTextMs =
      firstVisibleTextAt !== null ? Math.max(0, firstVisibleTextAt - stepStartMs) : null;
    const ttftMs = ttftAt !== null ? Math.max(0, ttftAt - stepStartMs) : null;
    const reasoningMs =
      firstReasoningAt !== null
        ? Math.max(0, (firstVisibleTextAt ?? now) - firstReasoningAt)
        : null;
    const generationMs =
      firstVisibleTextAt !== null ? Math.max(0, now - firstVisibleTextAt - Math.max(0, toolExecutionMs ?? 0)) : null;

    const classifiedErr =
      status === 'error' && errorCategory
        ? classifyDiagnosticError(errorCategory, { source: 'llm' })
        : null;
    if (classifiedErr) {
      recordDiagnosticSourceOutcome(deps.db, {
        source: 'llm',
        sourceId: candidate.providerId || candidate.model || 'llm',
        ok: false,
        latencyMs: Math.max(1, now - stepStartMs),
        agentId: convId,
        userId,
        scenario: stepScenario ?? 'chat',
        error: errorCategory,
        nowMs: now,
      });
    }

    recordTurnDiagnostic(deps.db, {
      turnId: turnId ?? requestId,
      requestId,
      agentId: convId,
      botId,
      userId,
      scenario: stepScenario ?? 'chat',
      stepIndex,
      providerId: candidate.providerId ?? null,
      profileId: candidate.profileId ?? null,
      model: candidate.model ?? null,
      apiFormat: candidate.providerConfig?.apiFormat ?? candidate.provider?.apiFormat ?? null,
      status,
      errorCategory: classifiedErr ? classifiedErr.layer : (errorCategory ?? null),
      promptAssemblyMs: promptAssemblyMs ?? null,
      firstEventMs,
      firstEventKind: stream.firstEventKind,
      firstVisibleTextMs,
      ttftMs,
      reasoningMs,
      generationMs,
      toolExecutionMs: toolExecutionMs ?? null,
      totalDurationMs: Math.max(1, now - stepStartMs),
      retryCount: stepRetryCount,
      failoverCount: stepFailoverCount,
      inputTokens: stepInputTokens ?? null,
      outputTokens: stepOutputTokens ?? null,
      reasoningTokens: stepReasoningTokens ?? null,
      cacheReadTokens: stepCacheReadReported === true ? (stepCacheReadTokens ?? null) : null,
      cacheWriteTokens: stepCacheWriteReported === true ? (stepCacheWriteTokens ?? null) : null,
      cacheReported: stepCacheReported,
      cacheReadReported: stepCacheReadReported,
      cacheWriteReported: stepCacheWriteReported,
      cacheHitRate: stepCacheHitRate,
      prefixStatus: attr.facts.prefixStatus,
      blockFingerprints: attr.fingerprints,
      changedBlocks: attr.changedBlocks,
      attributionFacts: attr.facts,
      attributionHypotheses: attr.hypotheses,
      hostVersion: hostVersion !== undefined ? hostVersion : (deps.hostVersion ?? HOST_VERSION),
      createdAtMs: now,
    });
  }

  return {
    record, commit, finish,
    noteRetry: () => { stepRetryCount += 1; },
    noteFailover: () => { stepFailoverCount += 1; },
    finalizeDiagnostic,
    preempt: () => deps.tracer.endSpan(span, 'ok', { preemptedForSteer: true }),
  };
}
