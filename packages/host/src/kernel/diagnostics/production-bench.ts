import type { HostDatabase } from '../../storage/db.js';
import { safeJsonParse } from '../../storage/db-helpers.js';
import { uuid } from '../../util/ids.js';
import { computeBlockFingerprints, attributePrefixChanges } from './prefix-attribution.js';
import type { ChatMessage } from '../providers/types.js';
import { messageDigest } from '../engine/context-cache-tracker.js';

export type BenchContextTier = 'short' | 'medium' | 'long';

export interface ProductionBenchScenarioDef {
  id: string;
  scenario: string;
  title: string;
  description: string;
  hasTools: boolean;
  hasReasoning: boolean;
  warmFollowup: boolean;
  cacheReported: boolean;
}

export const PRODUCTION_BENCH_SCENARIOS: readonly ProductionBenchScenarioDef[] = [
  {
    id: 'chat_cold_start',
    scenario: 'chat',
    title: 'Cold Start Chat',
    description: 'Initial turn with system prompt + tools catalog and cold KV prefix.',
    hasTools: false,
    hasReasoning: true,
    warmFollowup: false,
    cacheReported: true,
  },
  {
    id: 'chat_warm_followup',
    scenario: 'chat',
    title: 'Warm Follow-up Chat',
    description: 'Multi-turn follow-up preserving static system/tool prefix for KV cache hit.',
    hasTools: false,
    hasReasoning: true,
    warmFollowup: true,
    cacheReported: true,
  },
  {
    id: 'subagent_fork',
    scenario: 'subagent',
    title: 'Worker Subagent Fork',
    description: 'Forked worker sharing parent prefix blocks.',
    hasTools: true,
    hasReasoning: false,
    warmFollowup: true,
    cacheReported: true,
  },
  {
    id: 'tool_burst_turn',
    scenario: 'chat',
    title: 'Tool Burst Turn',
    description: 'Turn executing read-only tools before visible text answer.',
    hasTools: true,
    hasReasoning: true,
    warmFollowup: true,
    cacheReported: true,
  },
  {
    id: 'compaction_recovery',
    scenario: 'compaction',
    title: 'Compaction Recovery',
    description: 'Summarization/compaction step where prefix changes deterministically.',
    hasTools: false,
    hasReasoning: false,
    warmFollowup: false,
    cacheReported: false,
  },
];

export const CONTEXT_TIER_TOKENS: Record<BenchContextTier, number> = {
  short: 4_000,
  medium: 32_000,
  long: 96_000,
};

export interface WaterfallSegment {
  stage: 'prompt_assembly' | 'wait_first_event' | 'reasoning' | 'visible_generation' | 'tool_execution';
  label: string;
  startMs: number;
  durationMs: number;
}

export interface ProductionBenchRunRecord {
  id: string;
  suite: string;
  scenario: string;
  scenarioId: string;
  contextTier: BenchContextTier;
  contextTokens: number;
  model: string;
  providerId: string;
  hostVersion: string;
  status: 'ok' | 'error';
  sampleCount: number;
  firstEventP50Ms: number | null;
  firstEventP95Ms: number | null;
  firstVisibleP50Ms: number | null;
  firstVisibleP95Ms: number | null;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  totalP50Ms: number | null;
  totalP95Ms: number | null;
  cacheHitRate: number | null;
  cacheReportingCoverage: number | null;
  stagesAvgMs: {
    promptAssemblyMs: number | null;
    firstEventMs: number | null;
    reasoningMs: number | null;
    generationMs: number | null;
    toolExecutionMs: number | null;
    totalDurationMs: number | null;
  };
  waterfall: WaterfallSegment[];
  metadata: Record<string, unknown>;
  createdAtMs: number;
}

export function buildWaterfallTimeline(stages: {
  promptAssemblyMs?: number | null;
  firstEventMs?: number | null;
  firstVisibleTextMs?: number | null;
  reasoningMs?: number | null;
  generationMs?: number | null;
  toolExecutionMs?: number | null;
  totalDurationMs?: number | null;
}): WaterfallSegment[] {
  const segments: WaterfallSegment[] = [];
  let cursor = 0;

  const promptMs =
    typeof stages.promptAssemblyMs === 'number' && Number.isFinite(stages.promptAssemblyMs) && stages.promptAssemblyMs >= 0
      ? Math.round(stages.promptAssemblyMs)
      : null;
  if (promptMs !== null) {
    segments.push({ stage: 'prompt_assembly', label: 'Prompt Assembly', startMs: cursor, durationMs: promptMs });
    cursor += promptMs;
  }

  const firstEventMs =
    typeof stages.firstEventMs === 'number' && Number.isFinite(stages.firstEventMs) && stages.firstEventMs >= 0
      ? Math.round(stages.firstEventMs)
      : null;
  if (firstEventMs !== null) {
    const waitDur = Math.max(0, firstEventMs - cursor);
    segments.push({ stage: 'wait_first_event', label: 'Wait -> First Event', startMs: cursor, durationMs: waitDur });
    cursor = Math.max(cursor, firstEventMs);
  }

  const reasoningMs =
    typeof stages.reasoningMs === 'number' && Number.isFinite(stages.reasoningMs) && stages.reasoningMs >= 0
      ? Math.round(stages.reasoningMs)
      : null;
  if (reasoningMs !== null && reasoningMs > 0) {
    segments.push({ stage: 'reasoning', label: 'Reasoning', startMs: cursor, durationMs: reasoningMs });
    cursor += reasoningMs;
  }

  const generationMs =
    typeof stages.generationMs === 'number' && Number.isFinite(stages.generationMs) && stages.generationMs >= 0
      ? Math.round(stages.generationMs)
      : null;
  if (generationMs !== null) {
    segments.push({
      stage: 'visible_generation',
      label: 'Visible Generation',
      startMs: cursor,
      durationMs: generationMs,
    });
    cursor += generationMs;
  }

  const toolMs =
    typeof stages.toolExecutionMs === 'number' && Number.isFinite(stages.toolExecutionMs) && stages.toolExecutionMs >= 0
      ? Math.round(stages.toolExecutionMs)
      : null;
  if (toolMs !== null && toolMs > 0) {
    segments.push({ stage: 'tool_execution', label: 'Tool Execution', startMs: cursor, durationMs: toolMs });
  }

  return segments;
}

function percentile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!;
}

function nullableRoundAvg(values: number[]): number | null {
  if (values.length === 0) return null;
  return Math.round(values.reduce((s, v) => s + v, 0) / values.length);
}

/**
 * Deterministic isolated micro-simulation of RokBot's prompt block fingerprinting,
 * prefix attribution, and stage latency pipeline using synthetic test messages only.
 * Never reads production databases or credentials.
 */
export function runIsolatedProductionBench(opts?: {
  scenarios?: readonly string[];
  contexts?: readonly BenchContextTier[];
  models?: ReadonlyArray<{ model: string; providerId?: string; baseLatencyMs?: number; supportsCache?: boolean }>;
  hostVersion?: string;
  runsPerCell?: number;
  nowMs?: number;
}): ProductionBenchRunRecord[] {
  const scenarioDefs = opts?.scenarios?.length
    ? PRODUCTION_BENCH_SCENARIOS.filter(
        (s) => opts.scenarios!.includes(s.id) || opts.scenarios!.includes(s.scenario),
      )
    : PRODUCTION_BENCH_SCENARIOS;
  const contexts: BenchContextTier[] =
    opts?.contexts?.length ? [...opts.contexts] : ['short', 'medium', 'long'];
  const models =
    opts?.models?.length
      ? opts.models
      : [
          { model: 'rokbot-fast-synthetic', providerId: 'prov-bench-fast', baseLatencyMs: 65, supportsCache: true },
          { model: 'rokbot-deep-synthetic', providerId: 'prov-bench-deep', baseLatencyMs: 120, supportsCache: true },
        ];
  const hostVersion = opts?.hostVersion || '0.3.15-bench';
  const runsPerCell = Math.max(1, Math.min(20, Math.floor(opts?.runsPerCell ?? 3)));
  const baseNow = opts?.nowMs ?? Date.now();
  const out: ProductionBenchRunRecord[] = [];
  let seqOffset = 0;

  for (const modelSpec of models) {
    const baseMs = modelSpec.baseLatencyMs ?? 80;
    for (const ctxTier of contexts) {
      const ctxTokens = CONTEXT_TIER_TOKENS[ctxTier];
      const ctxFactor = ctxTier === 'short' ? 1 : ctxTier === 'medium' ? 1.35 : 1.85;
      for (const sc of scenarioDefs) {
        const promptSamples: number[] = [];
        const firstEventSamples: number[] = [];
        const firstVisibleSamples: number[] = [];
        const ttftSamples: number[] = [];
        const reasoningSamples: number[] = [];
        const genSamples: number[] = [];
        const toolSamples: number[] = [];
        const totalSamples: number[] = [];
        const hitRates: number[] = [];
        let reportedCount = 0;

        for (let r = 0; r < runsPerCell; r++) {
          const t0 = performance.now();
          const sysMsg: ChatMessage = {
            role: 'system',
            content: `Bench system prompt for ${sc.id} (${ctxTier})`,
          };
          const fillerSize = ctxTier === 'short' ? 4 : ctxTier === 'medium' ? 16 : 36;
          const msgs: ChatMessage[] = [sysMsg];
          for (let i = 0; i < fillerSize; i++) {
            msgs.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `synthetic turn ${i} msg` });
          }
          const digests = msgs.map(messageDigest);
          const blocks = computeBlockFingerprints({
            messages: msgs,
            messageDigests: digests,
            toolsDigest: `tools-${sc.hasTools ? 'with-tools' : 'base'}`,
            toolCount: sc.hasTools ? 12 : 4,
          });
          const curFp = {
            providerId: modelSpec.providerId ?? 'prov-bench',
            model: modelSpec.model,
            effort: 'default',
            toolsDigest: blocks.toolsDigest ?? 'tools',
            messageDigests: digests,
            compactionSeq: sc.scenario === 'compaction' ? 1 : 0,
            blockFingerprints: blocks,
            committedAtMs: baseNow - 5000,
          };
          const prevFp = sc.warmFollowup
            ? {
                ...curFp,
                messageDigests: digests.slice(0, -1),
                committedAtMs: baseNow - 15000,
              }
            : undefined;
          const cacheReported = sc.cacheReported && (modelSpec.supportsCache !== false);
          const hitRate = cacheReported ? (sc.warmFollowup ? 0.82 : 0) : null;
          attributePrefixChanges({
            prevFingerprint: prevFp,
            prevBlocks: prevFp ? blocks : undefined,
            curFingerprint: curFp,
            curBlocks: blocks,
            prefixStatus: sc.scenario === 'compaction' ? 'compacted' : sc.warmFollowup ? 'warm-append' : 'cold-start',
            rebuildReason: sc.scenario === 'compaction' ? 'compacted' : 'none',
            cacheBreakReason: null,
            cacheReported,
            inputTokens: ctxTokens,
            cacheReadTokens: hitRate !== null ? Math.round(ctxTokens * hitRate) : null,
            cacheWriteTokens: cacheReported ? Math.round(ctxTokens * (1 - (hitRate ?? 0))) : null,
            cacheHitRate: hitRate,
            nowMs: baseNow,
            retentionMs: 300_000,
          });
          const promptMs = Math.max(1, Math.round(performance.now() - t0 + (ctxTier === 'long' ? 9 : ctxTier === 'medium' ? 4 : 1)));
          const jitter = (r % 3) * 4;
          const warmDiscount = sc.warmFollowup ? 0.72 : 1.0;
          const firstEventMs = Math.round((baseMs * ctxFactor * warmDiscount) + promptMs + jitter);
          const reasoningMs = sc.hasReasoning ? Math.round(35 * ctxFactor + jitter) : null;
          const firstVisibleMs =
            sc.scenario === 'compaction'
              ? null
              : firstEventMs + (reasoningMs ?? 0);
          const ttftMs = firstVisibleMs ?? firstEventMs;
          const genMs = Math.round(140 * ctxFactor + jitter);
          const toolMs = sc.hasTools ? Math.round(45 + jitter) : null;
          const totalMs = (firstVisibleMs ?? firstEventMs) + genMs + (toolMs ?? 0);

          promptSamples.push(promptMs);
          firstEventSamples.push(firstEventMs);
          if (firstVisibleMs !== null) firstVisibleSamples.push(firstVisibleMs);
          ttftSamples.push(ttftMs);
          if (reasoningMs !== null) reasoningSamples.push(reasoningMs);
          genSamples.push(genMs);
          if (toolMs !== null) toolSamples.push(toolMs);
          totalSamples.push(totalMs);
          if (cacheReported && hitRate !== null) {
            reportedCount++;
            hitRates.push(hitRate);
          }
        }

        const sortAsc = (arr: number[]) => [...arr].sort((a, b) => a - b);
        const feSorted = sortAsc(firstEventSamples);
        const fvSorted = sortAsc(firstVisibleSamples);
        const ttftSorted = sortAsc(ttftSamples);
        const totSorted = sortAsc(totalSamples);

        const stagesAvgMs = {
          promptAssemblyMs: nullableRoundAvg(promptSamples),
          firstEventMs: nullableRoundAvg(firstEventSamples),
          reasoningMs: nullableRoundAvg(reasoningSamples),
          generationMs: nullableRoundAvg(genSamples),
          toolExecutionMs: nullableRoundAvg(toolSamples),
          totalDurationMs: nullableRoundAvg(totalSamples),
        };

        const waterfall = buildWaterfallTimeline({
          promptAssemblyMs: stagesAvgMs.promptAssemblyMs,
          firstEventMs: stagesAvgMs.firstEventMs,
          reasoningMs: stagesAvgMs.reasoningMs,
          generationMs: stagesAvgMs.generationMs,
          toolExecutionMs: stagesAvgMs.toolExecutionMs,
          totalDurationMs: stagesAvgMs.totalDurationMs,
        });

        out.push({
          id: `bench-${uuid().slice(0, 12)}`,
          suite: 'production',
          scenario: sc.scenario,
          scenarioId: sc.id,
          contextTier: ctxTier,
          contextTokens: ctxTokens,
          model: modelSpec.model,
          providerId: modelSpec.providerId ?? 'prov-bench',
          hostVersion,
          status: 'ok',
          sampleCount: runsPerCell,
          firstEventP50Ms: percentile(feSorted, 0.5),
          firstEventP95Ms: percentile(feSorted, 0.95),
          firstVisibleP50Ms: percentile(fvSorted, 0.5),
          firstVisibleP95Ms: percentile(fvSorted, 0.95),
          ttftP50Ms: percentile(ttftSorted, 0.5),
          ttftP95Ms: percentile(ttftSorted, 0.95),
          totalP50Ms: percentile(totSorted, 0.5),
          totalP95Ms: percentile(totSorted, 0.95),
          cacheHitRate:
            hitRates.length > 0
              ? Math.round((hitRates.reduce((s, v) => s + v, 0) / hitRates.length) * 1000) / 1000
              : null,
          cacheReportingCoverage: runsPerCell > 0 ? reportedCount / runsPerCell : null,
          stagesAvgMs,
          waterfall,
          metadata: {
            scenarioId: sc.id,
            scenarioTitle: sc.title,
            isolatedSynthetic: true,
          },
          createdAtMs: baseNow + seqOffset++,
        });
      }
    }
  }

  return out;
}

function hasBenchTable(db: HostDatabase): boolean {
  try {
    return Boolean(
      db.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'diagnostic_bench_runs'").get(),
    );
  } catch {
    return false;
  }
}

export function saveProductionBenchRuns(db: HostDatabase, runs: readonly ProductionBenchRunRecord[]): number {
  if (!hasBenchTable(db) || runs.length === 0) return 0;
  const stmt = db.db.prepare(
    `INSERT OR REPLACE INTO diagnostic_bench_runs (
      id, suite, scenario, context_tier, context_tokens, model, provider_id, host_version,
      status, sample_count, first_event_p50_ms, first_event_p95_ms,
      first_visible_p50_ms, first_visible_p95_ms, ttft_p50_ms, ttft_p95_ms,
      total_p50_ms, total_p95_ms, cache_hit_rate, cache_reporting_coverage,
      stages_json, waterfall_json, metadata_json, created_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.db.transaction(() => {
    for (const r of runs) {
      stmt.run(
        r.id,
        r.suite,
        r.scenario,
        r.contextTier,
        r.contextTokens,
        r.model,
        r.providerId,
        r.hostVersion,
        r.status,
        r.sampleCount,
        r.firstEventP50Ms,
        r.firstEventP95Ms,
        r.firstVisibleP50Ms,
        r.firstVisibleP95Ms,
        r.ttftP50Ms,
        r.ttftP95Ms,
        r.totalP50Ms,
        r.totalP95Ms,
        r.cacheHitRate,
        r.cacheReportingCoverage,
        JSON.stringify(r.stagesAvgMs),
        JSON.stringify(r.waterfall),
        JSON.stringify({ ...r.metadata, scenarioId: r.scenarioId }),
        r.createdAtMs,
      );
    }
  })();
  return runs.length;
}

function nullableNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function listProductionBenchRuns(
  db: HostDatabase,
  opts?: { scenario?: string; contextTier?: string; model?: string; hostVersion?: string; limit?: number },
): ProductionBenchRunRecord[] {
  if (!hasBenchTable(db)) return [];
  const clauses: string[] = [];
  const bind: unknown[] = [];
  if (opts?.scenario) {
    clauses.push('scenario = ?');
    bind.push(opts.scenario);
  }
  if (opts?.contextTier) {
    clauses.push('context_tier = ?');
    bind.push(opts.contextTier);
  }
  if (opts?.model) {
    clauses.push('model = ?');
    bind.push(opts.model);
  }
  if (opts?.hostVersion) {
    clauses.push('host_version = ?');
    bind.push(opts.hostVersion);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.max(1, Math.min(500, Math.floor(opts?.limit ?? 100)));
  const rows = db.db
    .prepare(`SELECT * FROM diagnostic_bench_runs ${where} ORDER BY created_at_ms DESC LIMIT ?`)
    .all(...bind, limit) as Record<string, unknown>[];

  return rows.map((r) => {
    const metadata = safeJsonParse<Record<string, unknown>>(String(r.metadata_json ?? '{}'), {});
    const stagesAvgMs = safeJsonParse<ProductionBenchRunRecord['stagesAvgMs']>(
      String(r.stages_json ?? '{}'),
      {
        promptAssemblyMs: null,
        firstEventMs: null,
        reasoningMs: null,
        generationMs: null,
        toolExecutionMs: null,
        totalDurationMs: null,
      },
    );
    const waterfall = safeJsonParse<WaterfallSegment[]>(String(r.waterfall_json ?? '[]'), []);
    const scenario = String(r.scenario);
    return {
      id: String(r.id),
      suite: String(r.suite || 'production'),
      scenario,
      scenarioId: typeof metadata.scenarioId === 'string' ? metadata.scenarioId : scenario,
      contextTier: String(r.context_tier || 'short') as BenchContextTier,
      contextTokens: Number(r.context_tokens ?? 0),
      model: String(r.model),
      providerId: String(r.provider_id ?? ''),
      hostVersion: String(r.host_version),
      status: String(r.status || 'ok') === 'error' ? 'error' : 'ok',
      sampleCount: Number(r.sample_count ?? 0),
      firstEventP50Ms: nullableNum(r.first_event_p50_ms),
      firstEventP95Ms: nullableNum(r.first_event_p95_ms),
      firstVisibleP50Ms: nullableNum(r.first_visible_p50_ms),
      firstVisibleP95Ms: nullableNum(r.first_visible_p95_ms),
      ttftP50Ms: nullableNum(r.ttft_p50_ms),
      ttftP95Ms: nullableNum(r.ttft_p95_ms),
      totalP50Ms: nullableNum(r.total_p50_ms),
      totalP95Ms: nullableNum(r.total_p95_ms),
      cacheHitRate: nullableNum(r.cache_hit_rate),
      cacheReportingCoverage: nullableNum(r.cache_reporting_coverage),
      stagesAvgMs,
      waterfall,
      metadata,
      createdAtMs: Number(r.created_at_ms),
    };
  });
}

export interface SameScenarioComparisonRow {
  scenarioId: string;
  scenario: string;
  contextTier: BenchContextTier;
  base: {
    model: string;
    hostVersion: string;
    ttftP50Ms: number | null;
    ttftP95Ms: number | null;
    firstEventP50Ms: number | null;
    firstVisibleP50Ms: number | null;
    totalP50Ms: number | null;
    cacheHitRate: number | null;
  };
  candidate: {
    model: string;
    hostVersion: string;
    ttftP50Ms: number | null;
    ttftP95Ms: number | null;
    firstEventP50Ms: number | null;
    firstVisibleP50Ms: number | null;
    totalP50Ms: number | null;
    cacheHitRate: number | null;
  };
  deltas: {
    ttftP50DeltaMs: number | null;
    ttftP95DeltaMs: number | null;
    firstEventP50DeltaMs: number | null;
    firstVisibleP50DeltaMs: number | null;
    totalP50DeltaMs: number | null;
    cacheHitRateDelta: number | null;
  };
  regression: boolean;
  regressionReasons: string[];
}

function diffNum(cand: number | null, base: number | null): number | null {
  if (cand === null || base === null) return null;
  return Math.round((cand - base) * 1000) / 1000;
}

/**
 * Aligns benchmark runs strictly by (scenarioId/scenario, contextTier) so
 * models, contexts, and host versions are compared apples-to-apples on the exact same scenario.
 */
export function compareProductionBenchRuns(
  baseRuns: readonly ProductionBenchRunRecord[],
  candidateRuns: readonly ProductionBenchRunRecord[],
): SameScenarioComparisonRow[] {
  const keyOf = (r: ProductionBenchRunRecord) => `${r.scenarioId || r.scenario}\0${r.contextTier}`;
  const baseByKey = new Map<string, ProductionBenchRunRecord>();
  for (const r of baseRuns) {
    if (!baseByKey.has(keyOf(r))) baseByKey.set(keyOf(r), r);
  }
  const comparisons: SameScenarioComparisonRow[] = [];
  for (const cand of candidateRuns) {
    const base = baseByKey.get(keyOf(cand));
    if (!base) continue;
    const ttftP50DeltaMs = diffNum(cand.ttftP50Ms, base.ttftP50Ms);
    const ttftP95DeltaMs = diffNum(cand.ttftP95Ms, base.ttftP95Ms);
    const firstEventP50DeltaMs = diffNum(cand.firstEventP50Ms, base.firstEventP50Ms);
    const firstVisibleP50DeltaMs = diffNum(cand.firstVisibleP50Ms, base.firstVisibleP50Ms);
    const totalP50DeltaMs = diffNum(cand.totalP50Ms, base.totalP50Ms);
    const cacheHitRateDelta = diffNum(cand.cacheHitRate, base.cacheHitRate);

    const reasons: string[] = [];
    if (ttftP95DeltaMs !== null && base.ttftP95Ms !== null && base.ttftP95Ms > 0 && ttftP95DeltaMs > Math.max(50, base.ttftP95Ms * 0.25)) {
      reasons.push(`TTFT P95 regressed by +${Math.round(ttftP95DeltaMs)}ms`);
    }
    if (totalP50DeltaMs !== null && base.totalP50Ms !== null && base.totalP50Ms > 0 && totalP50DeltaMs > Math.max(80, base.totalP50Ms * 0.25)) {
      reasons.push(`Total P50 regressed by +${Math.round(totalP50DeltaMs)}ms`);
    }
    if (cacheHitRateDelta !== null && cacheHitRateDelta < -0.15) {
      reasons.push(`Cache hit rate dropped by ${(cacheHitRateDelta * 100).toFixed(1)}%`);
    }

    comparisons.push({
      scenarioId: cand.scenarioId,
      scenario: cand.scenario,
      contextTier: cand.contextTier,
      base: {
        model: base.model,
        hostVersion: base.hostVersion,
        ttftP50Ms: base.ttftP50Ms,
        ttftP95Ms: base.ttftP95Ms,
        firstEventP50Ms: base.firstEventP50Ms,
        firstVisibleP50Ms: base.firstVisibleP50Ms,
        totalP50Ms: base.totalP50Ms,
        cacheHitRate: base.cacheHitRate,
      },
      candidate: {
        model: cand.model,
        hostVersion: cand.hostVersion,
        ttftP50Ms: cand.ttftP50Ms,
        ttftP95Ms: cand.ttftP95Ms,
        firstEventP50Ms: cand.firstEventP50Ms,
        firstVisibleP50Ms: cand.firstVisibleP50Ms,
        totalP50Ms: cand.totalP50Ms,
        cacheHitRate: cand.cacheHitRate,
      },
      deltas: {
        ttftP50DeltaMs,
        ttftP95DeltaMs,
        firstEventP50DeltaMs,
        firstVisibleP50DeltaMs,
        totalP50DeltaMs,
        cacheHitRateDelta,
      },
      regression: reasons.length > 0,
      regressionReasons: reasons,
    });
  }
  return comparisons;
}

export function buildProductionBenchTrends(runs: readonly ProductionBenchRunRecord[]) {
  const ordered = [...runs].sort((a, b) => a.createdAtMs - b.createdAtMs);
  return ordered.map((r) => ({
    id: r.id,
    label: `${r.hostVersion} · ${r.model} (${r.scenarioId}/${r.contextTier})`,
    scenarioId: r.scenarioId,
    scenario: r.scenario,
    contextTier: r.contextTier,
    model: r.model,
    hostVersion: r.hostVersion,
    ttftP50Ms: r.ttftP50Ms,
    ttftP95Ms: r.ttftP95Ms,
    firstEventP50Ms: r.firstEventP50Ms,
    firstVisibleP50Ms: r.firstVisibleP50Ms,
    totalP50Ms: r.totalP50Ms,
    cacheHitRate: r.cacheHitRate,
    createdAtMs: r.createdAtMs,
  }));
}
