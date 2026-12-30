import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelRoutingConfig } from '@rokbot/protocol';
import {
  compareUxScorecards,
  computeWeightedUxScore,
  type CaseSubScores,
} from '../src/kernel/engine/eval-harness.js';
import { selectBenchCases } from './cases/index.js';
import { cleanupFixture, materializeFixture } from './fixtures.js';
import { prepareHostBinary, type PreparedHostBinary } from './git-worktree.js';
import {
  extractSecretNeedles,
  HostBenchClient,
  meanDispatchOverheadMs,
  spawnHostProcess,
  type SpawnedHostHandle,
} from './host-driver.js';
import {
  startMockLlmServer,
  startRecordingProxy,
  type MockLlmServerHandle,
  type RecordingProxyHandle,
} from './mock-llm-server.js';
import {
  blendContinuousCaseScore,
  scoreCacheContinuity,
  scoreHostOverheadCurve,
  scoreLatencyCurve,
  scoreSilentGapAntiAnxiety,
  scoreStepEfficiency,
  scoreWireOverhead,
} from './scoring/continuous.js';
import { summarizeContinuity } from './report.js';
import { runPairwiseJudge } from './scoring/judge.js';
import type {
  AbBenchmarkReport,
  BenchCaseSpec,
  BenchSuite,
  BenchTier,
  CaseExecutionResult,
  HostBenchmarkReport,
  JudgeConfig,
  SseTurnMetrics,
  VoiceCallTurnResult,
  WireRequestRecord,
} from './types.js';

function averageNullable(values: Array<number | null | undefined>): number | null {
  const nums = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (nums.length === 0) return null;
  return nums.reduce((s, v) => s + v, 0) / nums.length;
}

export function summarizeWireRequests(records: readonly WireRequestRecord[]): {
  count: number;
  warmAppendRatio: number | null;
  breakReasons: Record<string, number>;
  rebuildReasons: Record<string, number>;
  firstMismatchIndices: Record<string, number>;
  avgSystemUtf8Bytes: number | undefined;
  avgToolsUtf8Bytes: number | undefined;
  avgCacheHitRate: number | null;
  avgSystemPromptChars: number | undefined;
  avgToolsCount: number | undefined;
  avgToolsBytes: number | undefined;
  avgInjectedDelayMs: number;
  allToolsCanonicalSorted: boolean;
  followUpCalls: number;
  warmAppendCalls: number;
  systemBreaks: number;
  toolBreaks: number;
  historyMutations: number;
  forkWireMatched: boolean;
  forkSharedPrefixRatio: number | null;
} {
  const breakReasons: Record<string, number> = {};
  const rebuildReasons: Record<string, number> = {};
  const firstMismatchIndices: Record<string, number> = {};
  for (const r of records) {
    if (r.rebuildReason) rebuildReasons[r.rebuildReason] = (rebuildReasons[r.rebuildReason] ?? 0) + 1;
    if (r.firstMismatchIndex !== null) {
      const idx = r.firstMismatchIndex;
      firstMismatchIndices[idx] = (firstMismatchIndices[idx] ?? 0) + 1;
    }
    breakReasons[r.breakReason] = (breakReasons[r.breakReason] ?? 0) + 1;
  }
  const followUps = records.filter((r) => r.breakReason !== 'cold_start');
  const warmAppendCalls = followUps.filter((r) => r.breakReason === 'warm_append').length;
  const systemBreaks = followUps.filter((r) => r.breakReason === 'system_changed').length;
  const toolBreaks = followUps.filter((r) => r.breakReason === 'tools_changed').length;
  const historyMutations = followUps.filter((r) => r.breakReason === 'history_mutated').length;
  const warmAppendRatio =
    followUps.length > 0 ? Number((warmAppendCalls / followUps.length).toFixed(4)) : null;
  const avgCacheHitRate =
    followUps.length > 0
      ? Number((followUps.reduce((s, r) => s + r.cacheHitRatio, 0) / followUps.length).toFixed(4))
      : null;

  const avgSystemPromptChars =
    records.length > 0
      ? Math.round(records.reduce((s, r) => s + r.systemPromptChars, 0) / records.length)
      : undefined;
  const avgToolsCount =
    records.length > 0
      ? Number((records.reduce((s, r) => s + r.toolsCount, 0) / records.length).toFixed(2))
      : undefined;
  const avgToolsBytes =
    records.length > 0
      ? Math.round(records.reduce((s, r) => s + r.toolsBytes, 0) / records.length)
      : undefined;
  const okRecords = records.filter((r) => r.statusCode < 400);
  const avgInjectedDelayMs =
    okRecords.length > 0
      ? okRecords.reduce((s, r) => s + (r.injectedTtftDelayMs ?? 0), 0) / okRecords.length
      : 0;
  const allToolsCanonicalSorted = records.every((r) => r.toolsCanonicalSorted !== false);

  const forkRecords = records.filter((r) => Boolean(r.forkFromParentKey));
  const forkWireMatched = forkRecords.length > 0;
  const forkSharedPrefixRatio =
    forkRecords.length > 0
      ? Number(
          Math.max(...forkRecords.map((r) => r.forkSharedPrefixRatio ?? r.cacheHitRatio)).toFixed(4),
        )
      : null;

  return {
    count: records.length,
    warmAppendRatio,
    breakReasons,
    rebuildReasons,
    firstMismatchIndices,
    avgSystemUtf8Bytes: averageNullable(records.map((r) => r.systemUtf8Bytes)) ?? undefined,
    avgToolsUtf8Bytes: averageNullable(records.map((r) => r.toolsUtf8Bytes)) ?? undefined,
    avgCacheHitRate,
    avgSystemPromptChars,
    avgToolsCount,
    avgToolsBytes,
    avgInjectedDelayMs,
    allToolsCanonicalSorted,
    followUpCalls: followUps.length,
    warmAppendCalls,
    systemBreaks,
    toolBreaks,
    historyMutations,
    forkWireMatched,
    forkSharedPrefixRatio,
  };
}

function averageSubScores(list: ReadonlyArray<CaseSubScores | undefined>): CaseSubScores | undefined {
  const valid = list.filter((s): s is CaseSubScores => Boolean(s));
  if (valid.length === 0) return undefined;
  const round2 = (v: number) => Number(v.toFixed(2));
  const avgLatency = averageNullable(valid.map((s) => s.latency));
  const avgCache = averageNullable(valid.map((s) => s.cache));
  return {
    correctness: round2(valid.reduce((a, s) => a + s.correctness, 0) / valid.length),
    latency: avgLatency !== null ? round2(avgLatency) : null,
    cache: avgCache !== null ? round2(avgCache) : null,
    efficiency: round2(valid.reduce((a, s) => a + s.efficiency, 0) / valid.length),
    hygiene: round2(valid.reduce((a, s) => a + s.hygiene, 0) / valid.length),
  };
}

const LIVE_MOCK_ONLY_CASE_IDS: ReadonlySet<string> = new Set([
  'provider-fallback-and-stream-safety',
  'voice-tts-failure-graceful-degrade',
  'think-tag-and-empty-nudge',
]);

function extractUsageSnapshotFromReport(report: Record<string, unknown>): {
  cost: number;
  input: number;
  cached: number;
} {
  const summary = report.summary as
    | { cost?: number | null; input?: number | null; cached?: number | null }
    | undefined;
  return {
    cost: typeof summary?.cost === 'number' && Number.isFinite(summary.cost) ? summary.cost : 0,
    input: typeof summary?.input === 'number' && Number.isFinite(summary.input) ? summary.input : 0,
    cached:
      typeof summary?.cached === 'number' && Number.isFinite(summary.cached) ? summary.cached : 0,
  };
}

function buildTier1ModelConfig(mockUrl: string): ModelRoutingConfig {
  return {
    version: 1,
    providers: [
      {
        id: 'p-bench-mock',
        name: 'BenchMock',
        apiFormat: 'openai',
        baseUrl: mockUrl,
        apiKey: 'sk-bench-secret-do-not-leak-9999',
      },
    ],
    profiles: [
      {
        id: 'prof-bench-mock',
        name: 'BenchMockGPT',
        providerId: 'p-bench-mock',
        model: 'bench-gpt',
        contextWindowTokens: 128_000,
      },
    ],
    defaultRoute: {
      profileId: 'prof-bench-mock',
      effort: 'default',
      fallbacks: [],
    },
    botRoutes: {},
    botVoiceRoutes: {},
    scenarioRoutes: {
      voiceCall: {
        profileId: 'prof-bench-mock',
        effort: 'default',
      },
    },
  };
}

function wrapModelConfigWithProxy(
  original: ModelRoutingConfig,
  proxyUrl: string,
): { wrapped: ModelRoutingConfig; primaryModel: string; primaryBaseUrl: string; primaryProviderId: string } {
  const defaultProfileId = original.defaultRoute?.profileId;
  const defaultProfile =
    original.profiles?.find((p) => p.id === defaultProfileId) ?? original.profiles?.[0];
  const primaryProvider =
    original.providers?.find((p) => p.id === defaultProfile?.providerId) ?? original.providers?.[0];
  if (!primaryProvider || !defaultProfile) {
    throw new Error('Model config is missing providers or profiles');
  }
  const effort = original.defaultRoute?.effort ?? 'default';
  const existingScenarioRoutes = original.scenarioRoutes ?? {};
  const wrapped: ModelRoutingConfig = {
    ...original,
    providers: original.providers.map((p) =>
      p.id === primaryProvider.id ? { ...p, baseUrl: proxyUrl } : p,
    ),
    scenarioRoutes: {
      ...existingScenarioRoutes,
      voiceCall: existingScenarioRoutes.voiceCall ?? {
        profileId: defaultProfile.id,
        effort,
      },
    },
  };
  return {
    wrapped,
    primaryModel: defaultProfile.model,
    primaryBaseUrl: primaryProvider.baseUrl,
    primaryProviderId: primaryProvider.id,
  };
}

async function executeSingleCaseRun(params: {
  spec: BenchCaseSpec;
  tier: BenchTier;
  client: HostBenchClient;
  spawned: SpawnedHostHandle | null;
  cliPath: string | null;
  dataDir: string | null;
  configuredModel: string;
  configuredSecretNeedles: string[];
  baselineModelConfig: ModelRoutingConfig | null;
  mock: MockLlmServerHandle | null;
  proxy: RecordingProxyHandle | null;
}): Promise<{
  passed: boolean;
  score: number;
  subScores?: CaseSubScores;
  notes: string[];
  violations: CaseExecutionResult['violations'];
  ttftMs: number | null;
  hostOverheadMs: number | null;
  legacyOverhead?: CaseExecutionResult['legacyOverhead'];
  latencyMs: number;
  steps: number;
  cacheHitRate: number | null;
  costUsd: number;
  toolsCalled: string[];
  wireRecords: WireRequestRecord[];
  avgSystemPromptChars?: number;
  avgToolsCount?: number;
  avgToolsBytes?: number;
  maxSilentGapMs?: number;
  conversationPreview: Array<{ user: string; assistant: string }>;
  finalAssistantText: string;
  error?: string;
}> {
  const {
    spec,
    tier,
    client,
    spawned,
    dataDir,
    configuredModel,
    configuredSecretNeedles,
    baselineModelConfig,
    mock,
    proxy,
  } = params;

  const wsDir = materializeFixture(spec.fixture, spec.id);
  const conversationPreview: Array<{ user: string; assistant: string }> = [];
  const observedTurns: SseTurnMetrics[] = [];
  const asyncSends: number[] = [];
  let voiceTurns: VoiceCallTurnResult[] | undefined;
  let modelOverridden = false;

  mock?.reset();
  proxy?.reset();

  try {
    // Reset baseline host settings before each case
    await client.setHostSettings({ localToolPermission: 'always' });

    const agentId = await client.createAgent({
      name: `Bench-${spec.id}`,
      instructions: spec.agentInstructions ?? '',
      workspaceDir: wsDir,
    });

    await client.setBotToolPermissions(agentId, {
      connectors: { box: 'allow' },
      tools: {
        box_exec: 'allow',
        box_read_file: 'allow',
        box_write_file: 'allow',
        box_list_files: 'allow',
        box_mkdir: 'allow',
      },
    });

    const usageBefore = extractUsageSnapshotFromReport(await client.getUsageReport());
    const startMs = Date.now();

    const verification = await spec.run({
      client,
      cliPath: params.cliPath,
      tier,
      agentId,
      workspaceDir: wsDir,
      dataDir,
      hostUrl: client.baseUrl,
      configuredModel,
      configuredSecretNeedles,
      mockPrimaryUrl: mock?.primaryUrl ?? '',
      mockFallbackUrl: mock?.fallbackUrl ?? '',
      setMockScript: (handler) => mock?.setScript(handler),
      setTtsMode: (ttsMode) => mock?.setTtsMode(ttsMode),
      getWireRequests: () => [...(mock?.tracker.records ?? proxy?.tracker.records ?? [])],
      resetWireRequests: () => {
        mock?.tracker.reset();
        proxy?.tracker.reset();
      },
      sendPrompt: async (prompt, opts) => {
        const turn = await client.sendPromptAndWait(agentId, prompt, opts);
        observedTurns.push(turn);
        return turn;
      },
      firePromptAsync: async (prompt, opts) => {
        if (opts?.replyTo) {
          const clientNonce = `bench-${randomUUID()}`;
          const sentAtMs = Date.now();
          await client.rpc('sendPrompt', {
            agentId,
            clientNonce,
            prompt,
            replyTo: opts.replyTo,
          });
          asyncSends.push(sentAtMs);
          return { clientNonce, sentAtMs };
        }
        const sent = await client.firePromptAsync(agentId, prompt);
        asyncSends.push(sent.sentAtMs);
        return sent;
      },
      waitForAgentSettle: async (sinceIds, startedAtMs, opts, dispatch) => {
        const turn = await client.waitForAgentSettle(agentId, sinceIds, startedAtMs, opts, dispatch);
        observedTurns.push(turn);
        return turn;
      },
      interruptAgentRun: () => client.interruptAgentRun(agentId),
      compactContext: (scope) => client.compactContext(agentId, scope),
      inspectContext: () => client.inspectContext(agentId),
      getTranscriptTail: (limit) => client.getTranscriptTail(agentId, limit),
      getUsageReport: () => client.getUsageReport(),
      setHostSettings: (patch) => client.setHostSettings(patch),
      setBotToolPermissions: (perms) => client.setBotToolPermissions(agentId, perms),
      runVoiceCall: async (turns, opts) => {
        const call = await client.runVoiceCallSession(agentId, turns, opts);
        (voiceTurns ??= []).push(...call.turns);
        return call;
      },
      createPeerAgent: async (peerOpts) => {
        const peerId = await client.createAgent({
          name: peerOpts.name,
          instructions: peerOpts.instructions ?? '',
          workspaceDir: peerOpts.workspaceDir ?? wsDir,
        });
        await client.setBotToolPermissions(peerId, {
          connectors: { box: 'allow' },
          tools: {
            box_exec: 'allow',
            box_read_file: 'allow',
            box_write_file: 'allow',
            box_list_files: 'allow',
            box_mkdir: 'allow',
          },
        });
        return peerId;
      },
      sendPromptToAgent: async (targetAgentId, prompt, opts) => {
        const turn = await client.sendPromptAndWait(targetAgentId, prompt, opts);
        observedTurns.push(turn);
        return turn;
      },
      regenerateMessage: (entryId) => client.regenerateMessage(agentId, entryId),
      inspectAgent: (targetAgentId) => client.getAgent(targetAgentId ?? agentId),
      configureModelOverride: async (patch) => {
        if (!baselineModelConfig) {
          throw new Error('configureModelOverride requires a configured baseline modelConfig');
        }
        const patched: ModelRoutingConfig = {
          ...baselineModelConfig,
          profiles: (baselineModelConfig.profiles ?? []).map((p) => ({
            ...p,
            ...(patch.contextWindowTokens !== undefined
              ? { contextWindowTokens: patch.contextWindowTokens }
              : {}),
          })),
        };
        modelOverridden = true;
        await client.configureModel(patched);
      },
      configureFullModelConfig: async (cfg) => {
        modelOverridden = true;
        const providers =
          proxy && baselineModelConfig
            ? (cfg.providers ?? []).map((p) => {
                const baselineMatch = baselineModelConfig.providers?.find((bp) => bp.id === p.id);
                return baselineMatch?.baseUrl === proxy.url ? { ...p, baseUrl: proxy.url } : p;
              })
            : cfg.providers;
        await client.configureModel({
          botRoutes: {},
          botVoiceRoutes: {},
          scenarioRoutes: {},
          ...cfg,
          providers,
        });
      },
      uploadAttachment: (filename, mimeType, data) =>
        client.uploadAttachment(agentId, filename, mimeType, data),
      sendPromptWithAttachments: async (prompt, attachmentPaths, attachmentNames, opts) => {
        const turn = await client.sendPromptWithAttachments(
          agentId,
          prompt,
          attachmentPaths,
          attachmentNames,
          opts,
        );
        observedTurns.push(turn);
        return turn;
      },
      callSuggestions: (promptDraft, opts) => client.callSuggestions(agentId, promptDraft, opts),
      restartHostProcess: async (opts) => {
        if (!spawned) return false;
        await spawned.restart(opts);
        await client.reconnectAfterRestart();
        return true;
      },
      recordTurnSnapshot: (userPrompt, turn: SseTurnMetrics) => {
        conversationPreview.push({
          user: userPrompt,
          assistant: turn.assistantText,
        });
      },
    });

    const usageAfter = extractUsageSnapshotFromReport(await client.getUsageReport());
    const costUsd = Math.max(0, Number((usageAfter.cost - usageBefore.cost).toFixed(6)));
    const wireRecords = [...(mock?.tracker.records ?? proxy?.tracker.records ?? [])];
    const wireSummary = summarizeWireRequests(wireRecords);

    // Compute real upstream provider cache hit rate in Tier 2 live mode from SSE usage or /local/usage/report
    const notesWithLiveTelemetry = [...verification.notes];
    if (tier === 'live') {
      const visibleRequests = wireRecords.filter((r) => r.statusCode < 400 && r.providerTtftMs !== undefined);
      const providerTtftMs = averageNullable(visibleRequests.map((r) => r.providerTtftMs));
      if (providerTtftMs !== null) {
        notesWithLiveTelemetry.push(
          `providerTtftMean=${Math.round(providerTtftMs)}ms (visible=${visibleRequests.length}/${wireRecords.length})`,
        );
      }
      const ssePromptTotal = wireRecords.reduce((s, r) => s + (r.providerPromptTokens ?? 0), 0);
      const sseCachedTotal = wireRecords.reduce((s, r) => s + (r.providerCachedTokens ?? 0), 0);
      const reportInputDelta = Math.max(0, usageAfter.input - usageBefore.input);
      const reportCachedDelta = Math.max(0, usageAfter.cached - usageBefore.cached);
      if (ssePromptTotal > 0) {
        notesWithLiveTelemetry.push(
          `providerCacheHit=${((sseCachedTotal / ssePromptTotal) * 100).toFixed(1)}% (sse=${sseCachedTotal}/${ssePromptTotal})`,
        );
      } else if (reportInputDelta > 0) {
        notesWithLiveTelemetry.push(
          `providerCacheHit=${((reportCachedDelta / reportInputDelta) * 100).toFixed(1)}% (usage=${reportCachedDelta}/${reportInputDelta})`,
        );
      }
    }

    const observedTtft = averageNullable(observedTurns.map((t) => t.ttftMs));
    const effectiveTtftMs =
      verification.ttftMs !== undefined
        ? verification.ttftMs
        : observedTtft !== null
          ? Math.round(observedTtft)
          : null;
    // Speech cases may seed the ordinary chat first. Measure only the call itself.
    // Preserve null for unobserved dispatches, including unproxied external hosts.
    const hostOverheadMs = verification.hostOverheadMs !== undefined
      ? verification.hostOverheadMs
      : meanDispatchOverheadMs(wireRecords, voiceTurns ?? observedTurns, asyncSends);
    const injectedDelayMs = verification.ttftInjectedDelayMs ?? wireSummary.avgInjectedDelayMs;
    const legacyHostOverheadMs =
      effectiveTtftMs !== null
        ? Math.max(0, Math.round(effectiveTtftMs - injectedDelayMs))
        : null;
    const effectiveLatencyMs = verification.latencyMs ?? Date.now() - startMs;
    const effectiveSteps = verification.steps ?? wireRecords.length;
    const effectiveToolsCalled =
      verification.toolsCalled ?? observedTurns.flatMap((t) => t.toolsCalled);
    const effectiveCacheHitRate =
      verification.cacheHitRate !== undefined
        ? verification.cacheHitRate
        : wireSummary.avgCacheHitRate;
    const observedMaxSilentGapMs =
      observedTurns.length > 0 ? Math.max(...observedTurns.map((t) => t.maxSilentGapMs)) : 0;
    const effectiveMaxSilentGapMs = verification.maxSilentGapMs ?? observedMaxSilentGapMs;
    const observedHadLiveProgress = observedTurns.some((t) => t.liveProgressCount > 0);
    const observedDuplicateAssistants = observedTurns.reduce(
      (s, t) => s + t.duplicateAssistantCount,
      0,
    );

    let finalScore = verification.score;
    let legacyObjectiveScore = verification.score;
    let subScores: CaseSubScores | undefined = verification.subScores;

    if (!subScores) {
      const rawCorrectness = verification.correctnessScore ?? verification.score;
      const defaultIdealTtftMs = tier === 'live' ? 1500 : undefined;
      const defaultAcceptableTtftMs = tier === 'live' ? 4000 : undefined;
      const defaultPoorTtftMs = tier === 'live' ? 10_000 : undefined;
      const ttftSub = scoreLatencyCurve(effectiveTtftMs, {
        ...(verification.idealTtftMs !== undefined
          ? { idealMs: verification.idealTtftMs }
          : defaultIdealTtftMs !== undefined
            ? { idealMs: defaultIdealTtftMs }
            : {}),
        ...(verification.acceptableTtftMs !== undefined
          ? { acceptableMs: verification.acceptableTtftMs }
          : defaultAcceptableTtftMs !== undefined
            ? { acceptableMs: defaultAcceptableTtftMs }
            : {}),
        ...(defaultPoorTtftMs !== undefined ? { poorMs: defaultPoorTtftMs } : {}),
      });
      const silentGapSub = scoreSilentGapAntiAnxiety(
        effectiveMaxSilentGapMs,
        observedHadLiveProgress,
        effectiveLatencyMs,
      );
      const latencySub = Number((0.65 * ttftSub + 0.35 * silentGapSub).toFixed(2));

      const cacheSub = scoreCacheContinuity({
        totalCalls: wireSummary.count,
        followUpCalls: wireSummary.followUpCalls,
        warmAppendCalls: wireSummary.warmAppendCalls,
        avgCacheHitRate: effectiveCacheHitRate,
        systemBreaks: wireSummary.systemBreaks,
        toolBreaks: wireSummary.toolBreaks,
        historyMutations: wireSummary.historyMutations,
        ...(verification.forkExpected !== undefined
          ? { forkExpected: verification.forkExpected }
          : {}),
        forkWireMatched: verification.forkWireMatched ?? wireSummary.forkWireMatched,
        forkSharedPrefixRatio: wireSummary.forkSharedPrefixRatio,
      });

      const optimalSteps =
        verification.optimalSteps ?? (effectiveToolsCalled.length > 0 ? 2 : 1);
      const maxBudgetSteps = verification.maxBudgetSteps ?? optimalSteps + 4;
      const wireSub =
        wireSummary.count > 0
          ? scoreWireOverhead({
              systemPromptChars: wireSummary.avgSystemPromptChars ?? 0,
              toolsBytes: wireSummary.avgToolsBytes ?? 0,
              toolsCount: wireSummary.avgToolsCount ?? 0,
              toolsCanonicalSorted: wireSummary.allToolsCanonicalSorted,
              isLightweightTurn:
                verification.isLightweightTurn ??
                (effectiveToolsCalled.length === 0 && effectiveSteps <= 1),
            })
          : 100;

      const baseHygiene = verification.hygieneScore ?? 100;
      const duplicatePenalty =
        verification.hygieneScore === undefined && observedDuplicateAssistants > 0
          ? Math.min(30, observedDuplicateAssistants * 15)
          : 0;
      const hygieneSub = Math.max(0, Math.min(100, baseHygiene - duplicatePenalty));

      const p0Count = verification.violations.filter((v) => v.severity === 'p0').length;
      const p1Count = verification.violations.filter((v) => v.severity === 'p1').length;

      const isPureInProcess =
        effectiveTtftMs === null &&
        hostOverheadMs === null &&
        wireSummary.count === 0 &&
        observedTurns.length === 0;

      // Replay the same timings under the old attribution for auditability, including
      // the overhead-dependent single-step bonus. Only the direct measurement scores.
      const scoreWithOverhead = (ms: number | null) => {
        const stepSub = scoreStepEfficiency(effectiveSteps, optimalSteps, maxBudgetSteps, {
          fastSingleStep: effectiveSteps === 1 && ms !== null && ms <= 20,
        });
        return blendContinuousCaseScore({
          correctness: rawCorrectness,
          latency: isPureInProcess ? null : latencySub,
          hostOverhead: isPureInProcess ? null : scoreHostOverheadCurve(ms),
          cache: cacheSub,
          efficiency: Number((0.55 * stepSub + 0.45 * wireSub).toFixed(2)),
          hygiene: hygieneSub,
          dimension: spec.dimension,
          p0Count,
          p1Count,
        });
      };
      const blended = scoreWithOverhead(hostOverheadMs);
      legacyObjectiveScore = scoreWithOverhead(legacyHostOverheadMs).score;
      finalScore = blended.score;
      subScores = blended.subScores;
    }

    return {
      passed: verification.passed,
      score: finalScore,
      subScores,
      notes: notesWithLiveTelemetry,
      violations: verification.violations,
      ttftMs: effectiveTtftMs,
      hostOverheadMs,
      legacyOverhead: { hostOverheadMs: legacyHostOverheadMs, objectiveScore: legacyObjectiveScore },
      latencyMs: effectiveLatencyMs,
      steps: effectiveSteps,
      cacheHitRate: effectiveCacheHitRate,
      costUsd,
      toolsCalled: effectiveToolsCalled,
      wireRecords,
      avgSystemPromptChars: wireSummary.avgSystemPromptChars,
      avgToolsCount: wireSummary.avgToolsCount,
      avgToolsBytes: wireSummary.avgToolsBytes,
      maxSilentGapMs: effectiveMaxSilentGapMs,
      conversationPreview,
      finalAssistantText: verification.finalAssistantText ?? '',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      passed: false,
      score: 0,
      subScores: {
        correctness: 0,
        latency: 0,
        cache: null,
        efficiency: 0,
        hygiene: 0,
      },
      notes: [`Runtime error: ${msg}`],
      violations: [
        {
          code: 'CASE_RUNTIME_ERROR',
          severity: 'p0',
          caseId: spec.id,
          message: msg,
        },
      ],
      ttftMs: null,
      hostOverheadMs: null,
      latencyMs: 0,
      steps: 0,
      cacheHitRate: null,
      costUsd: 0,
      toolsCalled: [],
      wireRecords: [...(mock?.tracker.records ?? proxy?.tracker.records ?? [])],
      conversationPreview,
      finalAssistantText: '',
      error: msg,
    };
  } finally {
    mock?.setScript(null);
    mock?.setTtsMode('ok');
    if (modelOverridden && baselineModelConfig) {
      try {
        await client.configureModel(baselineModelConfig);
      } catch {
        // ignore restore errors during teardown
      }
    }
    cleanupFixture(spec.fixture, wsDir);
  }
}

export interface RunHostBenchmarkOptions {
  target: string;
  tier: BenchTier;
  suite: BenchSuite;
  runs?: number;
  filter?: string;
  modelConfig?: ModelRoutingConfig;
  repoRoot: string;
  noBuild?: boolean;
  onProgress?: (msg: string) => void;
}

export async function runHostBenchmark(opts: RunHostBenchmarkOptions): Promise<HostBenchmarkReport> {
  const runs = Math.max(1, opts.runs ?? 1);
  const rawCases = selectBenchCases({ suite: opts.suite, filter: opts.filter });
  const skippedLiveIds: string[] = [];
  const cases =
    opts.tier === 'live'
      ? rawCases.filter((spec) => {
          const disallowedByTier = spec.tiers && !spec.tiers.includes('live');
          const mockFaultOnly = !opts.filter && LIVE_MOCK_ONLY_CASE_IDS.has(spec.id);
          if (disallowedByTier || mockFaultOnly) {
            skippedLiveIds.push(spec.id);
            return false;
          }
          return true;
        })
      : rawCases;
  if (skippedLiveIds.length > 0) {
    opts.onProgress?.(
      `Skipping ${skippedLiveIds.length} mock-only fault-injection case(s) in live tier: ${skippedLiveIds.join(', ')}`,
    );
  }
  if (cases.length === 0) {
    throw new Error(
      `No benchmark cases matched suite="${opts.suite}" filter="${opts.filter ?? ''}"`,
    );
  }

  let prepared: PreparedHostBinary | null = null;
  let mock: MockLlmServerHandle | null = null;
  let proxy: RecordingProxyHandle | null = null;
  let spawned: SpawnedHostHandle | null = null;
  let client: HostBenchClient | null = null;
  const adminPassword = `bench-pw-${Date.now()}`;
  const tempRootWs = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-bench-allowed-'));

  try {
    opts.onProgress?.(`Preparing target host: ${opts.target}...`);
    prepared = await prepareHostBinary(opts.target, opts.repoRoot, { noBuild: opts.noBuild });

    let modelConfig: ModelRoutingConfig;
    let configuredModel: string;
    let configuredSecretNeedles: string[];

    if (opts.tier === 'deterministic') {
      mock = await startMockLlmServer();
      modelConfig = buildTier1ModelConfig(mock.url);
      configuredModel = 'bench-gpt';
      configuredSecretNeedles = extractSecretNeedles(modelConfig);
    } else {
      if (!opts.modelConfig) {
        throw new Error('Tier 2 live mode requires modelConfig');
      }
      const primaryProfileId = opts.modelConfig.defaultRoute?.profileId;
      const primaryProfile =
        opts.modelConfig.profiles?.find((p) => p.id === primaryProfileId) ??
        opts.modelConfig.profiles?.[0];
      const primaryProvider =
        opts.modelConfig.providers?.find((p) => p.id === primaryProfile?.providerId) ??
        opts.modelConfig.providers?.[0];
      if (!primaryProvider?.baseUrl || !primaryProfile?.model) {
        throw new Error('Invalid live modelConfig: missing provider baseUrl or profile model');
      }
      proxy = await startRecordingProxy(primaryProvider.baseUrl);
      const wrappedInfo = wrapModelConfigWithProxy(opts.modelConfig, proxy.url);
      modelConfig = wrappedInfo.wrapped;
      configuredModel = wrappedInfo.primaryModel;
      configuredSecretNeedles = extractSecretNeedles(opts.modelConfig);
    }

    let hostUrl: string;
    let hostDataDir: string | null = null;

    if (prepared.kind === 'local') {
      spawned = await spawnHostProcess({
        cliPath: prepared.cliPath!,
        workspaceDir: os.tmpdir(),
        adminPassword,
        mockTtsUrl: mock?.ttsUrl,
      });
      hostUrl = spawned.url;
      hostDataDir = spawned.dataDir;
    } else {
      hostUrl = prepared.url!;
    }

    client = new HostBenchClient(hostUrl, adminPassword);
    await client.init();
    const shouldConfigureModel = prepared.kind === 'local' || opts.tier === 'deterministic';
    if (shouldConfigureModel) {
      await client.configureModel(modelConfig);
      await client.disableBackgroundMemory();
    }
    await client.connectSse();

    const caseResults: CaseExecutionResult[] = [];
    for (let i = 0; i < cases.length; i++) {
      const spec = cases[i]!;
      opts.onProgress?.(`[${prepared.label}] (${i + 1}/${cases.length}) ${spec.id}...`);

      const perRun: Awaited<ReturnType<typeof executeSingleCaseRun>>[] = [];
      for (let r = 0; r < runs; r++) {
        const res = await executeSingleCaseRun({
          spec,
          tier: opts.tier,
          client,
          spawned,
          cliPath: prepared.cliPath ?? null,
          dataDir: hostDataDir,
          configuredModel,
          configuredSecretNeedles,
          baselineModelConfig: shouldConfigureModel ? modelConfig : null,
          mock,
          proxy,
        });
        perRun.push(res);
      }

      const last = perRun[perRun.length - 1]!;
      // Count every classified follow-up across repetitions. Never average ratios of
      // unequal length trajectories, or let the last run overwrite earlier breaks.
      const wireSummary = summarizeWireRequests(perRun.flatMap((run) => run.wireRecords));
      const avgScore = Number(
        (perRun.reduce((s, r) => s + r.score, 0) / perRun.length).toFixed(2),
      );
      const avgSubScores = averageSubScores(perRun.map((r) => r.subScores));
      const passCount = perRun.filter((r) => r.passed).length;
      const passed = passCount > perRun.length / 2;
      const avgLatencyMs = Math.round(
        perRun.reduce((s, r) => s + r.latencyMs, 0) / perRun.length,
      );
      const avgSteps = Number(
        (perRun.reduce((s, r) => s + r.steps, 0) / perRun.length).toFixed(2),
      );
      const avgTtft = averageNullable(perRun.map((r) => r.ttftMs));
      const avgHostOverhead = averageNullable(perRun.map((r) => r.hostOverheadMs));
      const legacyOverhead = averageNullable(perRun.map((r) => r.legacyOverhead?.hostOverheadMs));
      const legacyScore = averageNullable(perRun.map((r) => r.legacyOverhead?.objectiveScore ?? r.score))!;
      const avgCache = averageNullable(perRun.map((r) => r.cacheHitRate));
      const avgSysChars = averageNullable(perRun.map((r) => r.avgSystemPromptChars));
      const avgToolsCount = averageNullable(perRun.map((r) => r.avgToolsCount));
      const avgToolsBytes = averageNullable(perRun.map((r) => r.avgToolsBytes));
      const avgMaxSilentGap = averageNullable(perRun.map((r) => r.maxSilentGapMs));
      const totalCost = Number(perRun.reduce((s, r) => s + r.costUsd, 0).toFixed(6));

      const uniqueViolations = new Map<string, CaseExecutionResult['violations'][number]>();
      for (const r of perRun) {
        for (const v of r.violations) {
          uniqueViolations.set(`${v.severity}:${v.code}`, v);
        }
      }

      caseResults.push({
        id: spec.id,
        title: spec.title,
        description: spec.description,
        dimension: spec.dimension,
        caseWeight: spec.caseWeight ?? 1.0,
        passed,
        objectiveScore: avgScore,
        ...(avgSubScores ? { subScores: avgSubScores } : {}),
        ttftMs: avgTtft !== null ? Math.round(avgTtft) : null,
        hostOverheadMs: avgHostOverhead !== null ? Math.round(avgHostOverhead) : null,
        legacyOverhead: {
          hostOverheadMs: legacyOverhead !== null ? Math.round(legacyOverhead) : null,
          objectiveScore: Number(legacyScore.toFixed(2)),
        },
        latencyMs: avgLatencyMs,
        steps: avgSteps,
        cacheHitRate: avgCache !== null ? Number(avgCache.toFixed(4)) : null,
        costUsd: totalCost,
        violations: [...uniqueViolations.values()],
        runs,
        notes: runs > 1 ? [`pass=${passCount}/${runs}`, ...last.notes] : last.notes,
        toolsCalled: last.toolsCalled,
        wireRequests: wireSummary.count,
        wireWarmAppendRatio: wireSummary.warmAppendRatio,
        wireBreakReasons: wireSummary.breakReasons,
        wireRebuildReasons: wireSummary.rebuildReasons,
        wireFirstMismatchIndices: wireSummary.firstMismatchIndices,
        avgSystemUtf8Bytes: wireSummary.avgSystemUtf8Bytes,
        avgToolsUtf8Bytes: wireSummary.avgToolsUtf8Bytes,
        ...(avgSysChars !== null ? { avgSystemPromptChars: Math.round(avgSysChars) } : {}),
        ...(avgToolsCount !== null ? { avgToolsCount: Number(avgToolsCount.toFixed(2)) } : {}),
        ...(avgToolsBytes !== null ? { avgToolsBytes: Math.round(avgToolsBytes) } : {}),
        ...(avgMaxSilentGap !== null ? { maxSilentGapMs: Math.round(avgMaxSilentGap) } : {}),
        conversationPreview: last.conversationPreview,
        finalAssistantText: last.finalAssistantText,
        ...(last.error ? { error: last.error } : {}),
      });
    }

    const scorecard = computeWeightedUxScore(caseResults);
    return {
      schemaVersion: 1,
      createdAtIso: new Date().toISOString(),
      tier: opts.tier,
      suite: opts.suite,
      runs,
      target: {
        label: prepared.label,
        kind: prepared.kind,
        ref: prepared.ref,
        ...(prepared.commitSha ? { commitSha: prepared.commitSha } : {}),
        ...(prepared.url ? { url: prepared.url } : {}),
        mode: 'adaptive',
      },
      scorecard,
      wireSummary: summarizeContinuity(caseResults),
      cases: caseResults,
    };
  } finally {
    await client?.close();
    await spawned?.stop();
    await mock?.close();
    await proxy?.close();
    await prepared?.cleanup();
    try {
      fs.rmSync(tempRootWs, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

export interface CompareHostsOptions {
  base: string;
  head: string;
  tier: BenchTier;
  suite: BenchSuite;
  runs?: number;
  filter?: string;
  modelConfig?: ModelRoutingConfig;
  judgeConfig?: JudgeConfig;
  judgeWeight?: number;
  repoRoot: string;
  noBuild?: boolean;
  onProgress?: (msg: string) => void;
}

export async function compareHosts(opts: CompareHostsOptions): Promise<AbBenchmarkReport> {
  const base = await runHostBenchmark({
    target: opts.base,
    tier: opts.tier,
    suite: opts.suite,
    runs: opts.runs,
    filter: opts.filter,
    modelConfig: opts.modelConfig,
    repoRoot: opts.repoRoot,
    noBuild: opts.noBuild,
    onProgress: opts.onProgress,
  });

  const head = await runHostBenchmark({
    target: opts.head,
    tier: opts.tier,
    suite: opts.suite,
    runs: opts.runs,
    filter: opts.filter,
    modelConfig: opts.modelConfig,
    repoRoot: opts.repoRoot,
    noBuild: opts.noBuild,
    onProgress: opts.onProgress,
  });

  let judgeEnabled = false;
  const judgeWeight = opts.judgeConfig ? (opts.judgeWeight ?? 0.3) : 0;

  if (opts.judgeConfig) {
    opts.onProgress?.('Running blind pairwise LLM-as-a-Judge...');
    const verdicts = await runPairwiseJudge(base.cases, head.cases, opts.judgeConfig);
    if (verdicts.length > 0) {
      judgeEnabled = true;
      const byId = new Map(verdicts.map((v) => [v.caseId, v]));
      for (const c of base.cases) {
        const j = byId.get(c.id);
        if (j) {
          c.judge = j;
          c.judgeScore = j.baseScore;
        }
      }
      for (const c of head.cases) {
        const j = byId.get(c.id);
        if (j) {
          c.judge = j;
          c.judgeScore = j.headScore;
        }
      }
      base.scorecard = computeWeightedUxScore(base.cases, { judgeWeight });
      head.scorecard = computeWeightedUxScore(head.cases, { judgeWeight });
    }
  }

  const comparison = compareUxScorecards(
    { scorecard: base.scorecard, cases: base.cases },
    { scorecard: head.scorecard, cases: head.cases },
    { judgeWeight, tier: opts.tier },
  );

  return {
    schemaVersion: 1,
    createdAtIso: new Date().toISOString(),
    tier: opts.tier,
    suite: opts.suite,
    runs: opts.runs ?? 1,
    judgeEnabled,
    judgeWeight,
    base,
    head,
    comparison,
  };
}
