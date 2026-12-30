import fs from 'node:fs';
import path from 'node:path';
import {
  UX_BENCHMARK_DIMENSIONS,
  type CaseSubScores,
  type ScoreDistributionStats,
  type UxBenchmarkDimension,
} from '../src/kernel/engine/eval-harness.js';
import type {
  AbBenchmarkReport,
  CaseExecutionResult,
  HostBenchmarkReport,
  WireSummary,
} from './types.js';

type CaseWithTelemetry = CaseExecutionResult & {
  subScores?: CaseSubScores;
  caseWeight?: number;
  hostOverheadMs?: number | null;
  avgSystemPromptChars?: number;
  avgToolsCount?: number;
  avgToolsBytes?: number;
  maxSilentGapMs?: number;
};

interface WireTelemetrySummary {
  avgSystemPromptKb: number | null;
  avgToolsCount: number | null;
  avgToolsKb: number | null;
  maxSilentGapMs: number | null;
}

const DIM_LABELS: Record<UxBenchmarkDimension, string> = {
  task_completion: '任务完成度 (30%)',
  responsiveness: '响应与防焦虑 (25%)',
  cache_efficiency: 'KV Cache 效率 (20%)',
  product_polish: '产品细节合规 (15%)',
  reliability: '健壮性与安全 (10%)',
};

const EMPTY_DISTRIBUTION: ScoreDistributionStats = {
  min: 0,
  p25: 0,
  median: 0,
  p75: 0,
  max: 0,
  stdDev: 0,
  above95Count: 0,
  saturatedAt100Count: 0,
  saturatedAt100Ratio: 0,
};

function fmtMs(v: number | null | undefined): string {
  return v === null || v === undefined ? 'n/a' : `${Math.round(v)}ms`;
}

function fmtMsDelta(
  baseVal: number | null | undefined,
  headVal: number | null | undefined,
): string {
  if (baseVal === null || baseVal === undefined || headVal === null || headVal === undefined) {
    return 'n/a';
  }
  const d = Math.round(headVal - baseVal);
  return `${d > 0 ? '+' : ''}${d}ms`;
}

function fmtPct(v: number | null): string {
  return v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`;
}

function fmtDelta(v: number, suffix = ''): string {
  const sign = v > 0 ? '+' : '';
  return `${sign}${v.toFixed(2)}${suffix}`;
}

function fmtKb(v: number | null): string {
  return v === null ? 'n/a' : `${v.toFixed(1)} KiB`;
}

function fmtKbDelta(baseVal: number | null, headVal: number | null): string {
  if (baseVal === null || headVal === null) return 'n/a';
  const d = headVal - baseVal;
  return `${d > 0 ? '+' : ''}${d.toFixed(1)} KiB`;
}

function fmtToolsTelemetry(count: number | null, kb: number | null): string {
  if (count === null && kb === null) return 'n/a';
  const c = count === null ? 'n/a' : count.toFixed(1);
  const k = kb === null ? 'n/a' : `${kb.toFixed(1)} KiB`;
  return `${c} / ${k}`;
}

function fmtToolsDelta(
  bCount: number | null,
  hCount: number | null,
  bKb: number | null,
  hKb: number | null,
): string {
  if ((bCount === null || hCount === null) && (bKb === null || hKb === null)) return 'n/a';
  const dc =
    bCount !== null && hCount !== null
      ? `${hCount - bCount > 0 ? '+' : ''}${(hCount - bCount).toFixed(1)}`
      : 'n/a';
  const dk = fmtKbDelta(bKb, hKb);
  return `${dc} / ${dk}`;
}

function normalizeDistribution(dist: ScoreDistributionStats | undefined): ScoreDistributionStats {
  if (!dist) return EMPTY_DISTRIBUTION;
  return {
    min: dist.min,
    p25: typeof dist.p25 === 'number' ? dist.p25 : dist.min,
    median: dist.median,
    p75: typeof dist.p75 === 'number' ? dist.p75 : dist.max,
    max: dist.max,
    stdDev: dist.stdDev,
    above95Count:
      typeof dist.above95Count === 'number' ? dist.above95Count : dist.saturatedAt100Count,
    saturatedAt100Count: dist.saturatedAt100Count,
    saturatedAt100Ratio: dist.saturatedAt100Ratio,
  };
}

function fmtDistributionInline(
  dist: ScoreDistributionStats | undefined,
  totalCases: number,
): string {
  const d = normalizeDistribution(dist);
  return `min=${d.min.toFixed(1)} / p25=${d.p25.toFixed(1)} / med=${d.median.toFixed(1)} / p75=${d.p75.toFixed(1)} / max=${d.max.toFixed(1)} / σ=${d.stdDev.toFixed(2)} / >=95=${d.above95Count}/${totalCases} / @100=${d.saturatedAt100Count}/${totalCases} (${(d.saturatedAt100Ratio * 100).toFixed(0)}%)`;
}

function fmtCaseWeightMd(weight: number | undefined): string {
  const w = typeof weight === 'number' && Number.isFinite(weight) && weight > 0 ? weight : 1.0;
  if (w > 1.001) return `**${w.toFixed(1)}x**`;
  return `${w.toFixed(1)}x`;
}

function fmtCaseWeightTag(weight: number | undefined): string {
  const w = typeof weight === 'number' && Number.isFinite(weight) && weight > 0 ? weight : 1.0;
  return w > 1.001 ? ` [w=${w.toFixed(1)}x]` : '';
}

function fmtSubScores(sub: CaseSubScores | undefined): string {
  if (!sub) return '—';
  const latencyPart = sub.latency === null ? '-' : String(Math.round(sub.latency));
  const cachePart = sub.cache === null ? '-' : String(Math.round(sub.cache));
  return `${Math.round(sub.correctness)}/${latencyPart}/${cachePart}/${Math.round(sub.efficiency)}/${Math.round(sub.hygiene)}`;
}

export function summarizeContinuity(cases: readonly CaseExecutionResult[]): WireSummary {
  let warmAppends = 0;
  let followUps = 0;
  const rebuildReasons: Record<string, number> = {};
  const firstMismatchIndices: Record<string, number> = {};
  for (const c of cases) {
    warmAppends += c.wireBreakReasons.warm_append ?? 0;
    for (const [reason, n] of Object.entries(c.wireBreakReasons)) {
      if (reason !== 'cold_start') followUps += n;
    }
    for (const [reason, n] of Object.entries(c.wireRebuildReasons ?? c.wireBreakReasons)) {
      if (reason === 'cold_start' || reason === 'warm_append') continue;
      rebuildReasons[reason] = (rebuildReasons[reason] ?? 0) + n;
    }
    for (const [index, n] of Object.entries(c.wireFirstMismatchIndices ?? {})) {
      firstMismatchIndices[index] = (firstMismatchIndices[index] ?? 0) + n;
    }
  }
  return {
    warmAppends, followUps, warmAppendRatio: followUps ? warmAppends / followUps : null,
    rebuildReasons, firstMismatchIndices,
  };
}

function counts(histogram: Record<string, number>): string {
  return Object.entries(histogram).map(([key, n]) => `${key}=${n}`).join(', ') || 'none';
}

function fmtContinuity(report: HostBenchmarkReport): string {
  const wire = report.wireSummary ?? summarizeContinuity(report.cases);
  return `warmAppendRatio=${fmtPct(wire.warmAppendRatio)} (${wire.warmAppends}/${wire.followUps}) · rebuildReason ${counts(wire.rebuildReasons)} · firstMismatchIndex ${counts(wire.firstMismatchIndices)}`;
}

function criticalGates(report: HostBenchmarkReport): string[] {
  const { p0Violations, p1Violations } = report.scorecard;
  const violations = [...p0Violations, ...p1Violations];
  return [
    `CRITICAL_GATES=${violations.length ? 'FAIL' : 'PASS'} · P0=${p0Violations.length} P1=${p1Violations.length}`,
    ...violations.map((v) => `[${v.severity.toUpperCase()}] ${v.caseId} / ${v.code} — ${v.message.replace(/\s+/g, ' ')}`),
  ];
}

function gateMarkdown(report: HostBenchmarkReport, label = ''): string[] {
  const [status, ...details] = criticalGates(report);
  return [`- **${label}${status}**`, ...details.map((line) => `  - ${line}`)];
}

function summarizeTelemetry(cases: readonly CaseWithTelemetry[]): WireTelemetrySummary {
  // Weight wire sizes by request count. Older reports have no byte measurement
  // for system text, so leave it unknown instead of labeling UTF-16 length as KB.
  function perRequest(get: (c: CaseWithTelemetry) => number | undefined, unit = 1) {
    let total = 0;
    let n = 0;
    for (const c of cases) {
      const value = get(c);
      if (value === undefined || !Number.isFinite(value)) continue;
      total += value * c.wireRequests;
      n += c.wireRequests;
    }
    return n ? Number((total / n / unit).toFixed(1)) : null;
  }
  const silentGaps = cases
    .map((c) => c.maxSilentGapMs)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);

  return {
    avgSystemPromptKb: perRequest((c) => c.avgSystemUtf8Bytes, 1024),
    avgToolsCount: perRequest((c) => c.avgToolsCount),
    avgToolsKb: perRequest((c) => c.avgToolsUtf8Bytes ?? c.avgToolsBytes, 1024),
    maxSilentGapMs: silentGaps.length > 0 ? Math.round(Math.max(...silentGaps)) : null,
  };
}

function sanitizeSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'run';
}

export function renderSingleMarkdown(report: HostBenchmarkReport): string {
  const sc = report.scorecard;
  const cases = report.cases as readonly CaseWithTelemetry[];
  const tele = summarizeTelemetry(cases);
  const weightedCount = cases.filter((c) => (c.caseWeight ?? 1) > 1.001).length;

  const lines: string[] = [
    `# RokBot Host UX Benchmark — ${report.target.label}`,
    '',
    ...(report.tier === 'deterministic'
      ? [
          '> **Deterministic Protocol & Invariant Regression Gate**: Loopback mock TTFT and estimated KV cache hit measure Host overhead & prefix continuity, NOT real LLM quality or end-user latency.',
          '',
        ]
      : []),
    ...gateMarkdown(report),
    `- **Time**: ${report.createdAtIso}`,
    `- **Tier / Suite / Mode / Runs**: \`${report.tier}\` / \`${report.suite}\` / \`${report.target.mode}\` / \`${report.runs}\``,
    `- **Overall Score**: **${sc.overallScore.toFixed(2)} / 100**${weightedCount > 0 ? ` (${weightedCount} weighted priority cases)` : ''}`,
    `- **Score Distribution**: ${fmtDistributionInline(sc.distribution, sc.totalCases)}`,
    `- **Pass Rate**: ${fmtPct(sc.passRate)} (${sc.passedCases}/${sc.totalCases})`,
    `- **P50 / P95 TTFT**: ${fmtMs(sc.p50TtftMs)} / ${fmtMs(sc.p95TtftMs)}`,
    `- **P50 / P95 Host Overhead**: ${fmtMs(sc.p50HostOverheadMs)} / ${fmtMs(sc.p95HostOverheadMs)}`,
    `- **Avg Latency / Steps**: ${fmtMs(sc.avgLatencyMs)} / ${sc.avgSteps}`,
    `- **Estimated Avg KV Cache Hit**: ${fmtPct(sc.avgCacheHitRate)}`,
    `- **Classified continuity**: ${fmtContinuity(report)}`,
    `- **Host Wire Overhead**: Avg System Prompt=${fmtKb(tele.avgSystemPromptKb)}, Avg Tools=${fmtToolsTelemetry(tele.avgToolsCount, tele.avgToolsKb)}, Max Silent Gap=${fmtMs(tele.maxSilentGapMs)}`,
    `- **Total Cost**: $${sc.totalCostUsd.toFixed(4)}`,
    '',
    '## Dimension Breakdown',
    '',
    '| Dimension | Score | Pass Rate | Cases |',
    '| --- | ---: | ---: | ---: |',
  ];

  for (const dim of UX_BENCHMARK_DIMENSIONS) {
    const d = sc.dimensions[dim];
    if (d.caseCount === 0) continue;
    lines.push(`| ${DIM_LABELS[dim]} | ${d.score.toFixed(2)} | ${fmtPct(d.passRate)} | ${d.passedCount}/${d.caseCount} |`);
  }

  lines.push(
    '',
    '## Case Results',
    '',
    '| Case | Weight | Dimension | Pass | Score | Sub (Corr/Lat/Cache/Eff/Hyg) | TTFT | Host Overhead | Latency | Steps | Cache Hit | Notes |',
    '| --- | :---: | --- | :---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | --- |',
  );

  for (const c of cases) {
    const note = [...c.violations.map((v) => `[${v.severity.toUpperCase()}:${v.code}]`), ...c.notes]
      .join('; ')
      .replace(/\|/g, '/').replace(/\s+/g, ' ');
    lines.push(
      `| \`${c.id}\` | ${fmtCaseWeightMd(c.caseWeight)} | ${c.dimension} | ${c.passed ? 'PASS' : 'FAIL'} | ${c.objectiveScore.toFixed(1)} | ${fmtSubScores(c.subScores)} | ${fmtMs(c.ttftMs)} | ${fmtMs(c.hostOverheadMs)} | ${fmtMs(c.latencyMs)} | ${c.steps} | ${fmtPct(c.cacheHitRate)} | ${note} |`,
    );
  }

  return lines.join('\n') + '\n';
}

export function renderAbMarkdown(report: AbBenchmarkReport): string {
  const cmp = report.comparison;
  const b = report.base.scorecard;
  const h = report.head.scorecard;
  const bDist = normalizeDistribution(b.distribution);
  const hDist = normalizeDistribution(h.distribution);
  const bCases = report.base.cases as readonly CaseWithTelemetry[];
  const hCases = report.head.cases as readonly CaseWithTelemetry[];
  const bTele = summarizeTelemetry(bCases);
  const hTele = summarizeTelemetry(hCases);
  const wins = cmp.caseDiffs.filter((c) => c.outcome === 'win').length;
  const ties = cmp.caseDiffs.filter((c) => c.outcome === 'tie').length;
  const losses = cmp.caseDiffs.filter((c) => c.outcome === 'loss').length;
  const above95Delta = hDist.above95Count - bDist.above95Count;
  const ceilingCountDelta = hDist.saturatedAt100Count - bDist.saturatedAt100Count;

  const lines: string[] = [
    `# RokBot Host UX A/B Benchmark Report`,
    '',
    ...(report.tier === 'deterministic'
      ? [
          '> **Deterministic Protocol & Invariant Regression Gate**: Loopback mock TTFT and estimated KV cache hit measure Host overhead & prefix continuity, NOT real LLM quality or end-user latency.',
          '',
        ]
      : []),
    ...gateMarkdown(report.base, 'Base '),
    ...gateMarkdown(report.head, 'Head '),
    `- **Base classified continuity**: ${fmtContinuity(report.base)}`,
    `- **Head classified continuity**: ${fmtContinuity(report.head)}`,
    `- **Verdict**: **${cmp.verdict}** (Winner: **${cmp.winner}**, Δ = **${fmtDelta(cmp.overallDelta)}**)`,
    `- **Base**: \`${report.base.target.label}\` (mode: \`${report.base.target.mode}\`) — **${b.overallScore.toFixed(2)} / 100** (${fmtDistributionInline(bDist, b.totalCases)})`,
    `- **Head**: \`${report.head.target.label}\` (mode: \`${report.head.target.mode}\`) — **${h.overallScore.toFixed(2)} / 100** (${fmtDistributionInline(hDist, h.totalCases)})`,
    `- **Tier / Suite / Runs**: \`${report.tier}\` / \`${report.suite}\` / \`${report.runs}\``,
    `- **LLM-as-a-Judge**: ${report.judgeEnabled ? `enabled (weight ${(report.judgeWeight * 100).toFixed(0)}%)` : 'disabled (100% objective metrics)'}`,
    `- **Case Outcomes (Head vs Base)**: **${wins} Win / ${ties} Tie / ${losses} Loss**`,
    `- **Time**: ${report.createdAtIso}`,
    '',
    '## Key UX Metrics',
    '',
    '| Metric | Base | Head | Delta |',
    '| --- | ---: | ---: | ---: |',
    `| Overall Score | ${b.overallScore.toFixed(2)} | ${h.overallScore.toFixed(2)} | ${fmtDelta(cmp.overallDelta)} |`,
    `| Score Distribution (min / p25 / med / p75 / max / σ) | ${bDist.min.toFixed(1)} / ${bDist.p25.toFixed(1)} / ${bDist.median.toFixed(1)} / ${bDist.p75.toFixed(1)} / ${bDist.max.toFixed(1)} / ${bDist.stdDev.toFixed(2)} | ${hDist.min.toFixed(1)} / ${hDist.p25.toFixed(1)} / ${hDist.median.toFixed(1)} / ${hDist.p75.toFixed(1)} / ${hDist.max.toFixed(1)} / ${hDist.stdDev.toFixed(2)} | ${fmtDelta(hDist.median - bDist.median, ' med')} |`,
    `| >=95 / 100-Score Ceiling Count | >=95: ${bDist.above95Count}/${b.totalCases}, @100: ${bDist.saturatedAt100Count}/${b.totalCases} (${(bDist.saturatedAt100Ratio * 100).toFixed(0)}%) | >=95: ${hDist.above95Count}/${h.totalCases}, @100: ${hDist.saturatedAt100Count}/${h.totalCases} (${(hDist.saturatedAt100Ratio * 100).toFixed(0)}%) | ${above95Delta > 0 ? '+' : ''}${above95Delta} / ${ceilingCountDelta > 0 ? '+' : ''}${ceilingCountDelta} |`,
    `| Pass Rate | ${fmtPct(b.passRate)} | ${fmtPct(h.passRate)} | ${fmtDelta(cmp.metricDeltas.passRateDelta * 100, 'pp')} |`,
    `| P50 TTFT | ${fmtMs(b.p50TtftMs)} | ${fmtMs(h.p50TtftMs)} | ${cmp.metricDeltas.p50TtftMsDelta === null ? 'n/a' : `${cmp.metricDeltas.p50TtftMsDelta > 0 ? '+' : ''}${cmp.metricDeltas.p50TtftMsDelta}ms`} |`,
    `| P95 TTFT | ${fmtMs(b.p95TtftMs)} | ${fmtMs(h.p95TtftMs)} | ${fmtMsDelta(b.p95TtftMs, h.p95TtftMs)} |`,
    `| P50 Host Overhead ms | ${fmtMs(b.p50HostOverheadMs)} | ${fmtMs(h.p50HostOverheadMs)} | ${cmp.metricDeltas.p50HostOverheadMsDelta === null ? 'n/a' : `${cmp.metricDeltas.p50HostOverheadMsDelta > 0 ? '+' : ''}${cmp.metricDeltas.p50HostOverheadMsDelta}ms`} |`,
    `| P95 Host Overhead ms | ${fmtMs(b.p95HostOverheadMs)} | ${fmtMs(h.p95HostOverheadMs)} | ${fmtMsDelta(b.p95HostOverheadMs, h.p95HostOverheadMs)} |`,
    `| Avg Latency | ${fmtMs(b.avgLatencyMs)} | ${fmtMs(h.avgLatencyMs)} | ${cmp.metricDeltas.avgLatencyMsDelta > 0 ? '+' : ''}${cmp.metricDeltas.avgLatencyMsDelta}ms |`,
    `| Avg Steps | ${b.avgSteps} | ${h.avgSteps} | ${fmtDelta(cmp.metricDeltas.avgStepsDelta)} |`,
    `| Estimated Avg KV Cache Hit | ${fmtPct(b.avgCacheHitRate)} | ${fmtPct(h.avgCacheHitRate)} | ${cmp.metricDeltas.avgCacheHitRateDelta === null ? 'n/a' : fmtDelta(cmp.metricDeltas.avgCacheHitRateDelta * 100, 'pp')} |`,
    `| Avg System Prompt KB (UTF-8, KiB) | ${fmtKb(bTele.avgSystemPromptKb)} | ${fmtKb(hTele.avgSystemPromptKb)} | ${fmtKbDelta(bTele.avgSystemPromptKb, hTele.avgSystemPromptKb)} |`,
    `| Avg Tools Count / KB (UTF-8, KiB) | ${fmtToolsTelemetry(bTele.avgToolsCount, bTele.avgToolsKb)} | ${fmtToolsTelemetry(hTele.avgToolsCount, hTele.avgToolsKb)} | ${fmtToolsDelta(bTele.avgToolsCount, hTele.avgToolsCount, bTele.avgToolsKb, hTele.avgToolsKb)} |`,
    `| Max Silent Gap ms | ${fmtMs(bTele.maxSilentGapMs)} | ${fmtMs(hTele.maxSilentGapMs)} | ${fmtMsDelta(bTele.maxSilentGapMs, hTele.maxSilentGapMs)} |`,
    `| Total Cost | $${b.totalCostUsd.toFixed(4)} | $${h.totalCostUsd.toFixed(4)} | ${fmtDelta(cmp.metricDeltas.totalCostUsdDelta, ' USD')} |`,
    `| P0 / P1 Violations | ${b.p0Violations.length} / ${b.p1Violations.length} | ${h.p0Violations.length} / ${h.p1Violations.length} | — |`,
    '',
    '## 5-Dimension Breakdown',
    '',
    '| Dimension | Base | Head | Delta |',
    '| --- | ---: | ---: | ---: |',
  ];

  for (const dim of UX_BENCHMARK_DIMENSIONS) {
    const bd = b.dimensions[dim];
    const hd = h.dimensions[dim];
    if (bd.caseCount === 0 && hd.caseCount === 0) continue;
    lines.push(
      `| ${DIM_LABELS[dim]} | ${bd.score.toFixed(2)} | ${hd.score.toFixed(2)} | ${fmtDelta(cmp.dimensionDeltas[dim])} |`,
    );
  }

  if (cmp.regressions.length > 0) {
    lines.push('', '## Regressions Detected', '');
    for (const r of cmp.regressions) {
      lines.push(`- **[${r.severity.toUpperCase()}:${r.code}]** (\`${r.caseId}\`) ${r.message}`);
    }
  }

  lines.push(
    '',
    '## Case-by-Case Diff',
    '',
    '| Case | Weight | Dimension | Base | Head | Delta | Outcome | Sub (Corr/Lat/Cache/Eff/Hyg) | Head Notes |',
    '| --- | :---: | --- | ---: | ---: | ---: | :---: | :---: | --- |',
  );

  const baseMap = new Map(bCases.map((c) => [c.id, c]));
  const headMap = new Map(hCases.map((c) => [c.id, c]));
  for (const d of cmp.caseDiffs) {
    const bc = baseMap.get(d.id);
    const hc = headMap.get(d.id);
    const weight = hc?.caseWeight ?? bc?.caseWeight;
    const notes = hc
      ? [...hc.violations.map((v) => `[${v.severity.toUpperCase()}:${v.code}]`), ...hc.notes]
          .join('; ')
          .replace(/\|/g, '/')
      : '';
    const icon = d.outcome === 'win' ? 'WIN' : d.outcome === 'loss' ? 'LOSS' : 'TIE';
    lines.push(
      `| \`${d.id}\` | ${fmtCaseWeightMd(weight)} | ${d.dimension} | ${d.baseScore.toFixed(1)} (${d.basePassed ? 'P' : 'F'}) | ${d.headScore.toFixed(1)} (${d.headPassed ? 'P' : 'F'}) | ${fmtDelta(d.delta)} | ${icon} | ${fmtSubScores(hc?.subScores)} | ${notes} |`,
    );
  }

  return lines.join('\n') + '\n';
}

export function printSingleSummary(report: HostBenchmarkReport): void {
  const sc = report.scorecard;
  const cases = report.cases as readonly CaseWithTelemetry[];
  const tele = summarizeTelemetry(cases);
  const weightedCount = cases.filter((c) => (c.caseWeight ?? 1) > 1.001).length;
  console.log('');
  console.log(`=== RokBot Host UX Benchmark: ${report.target.label} (${report.target.mode}) ===`);
  console.log(criticalGates(report).join('\n'));
  console.log(fmtContinuity(report));
  console.log(
    `Overall: ${sc.overallScore.toFixed(2)}/100 | Pass: ${sc.passedCases}/${sc.totalCases} (${fmtPct(sc.passRate)}) | P50 TTFT: ${fmtMs(sc.p50TtftMs)} | Host Overhead P50/P95: ${fmtMs(sc.p50HostOverheadMs)}/${fmtMs(sc.p95HostOverheadMs)} | Estimated cache hit: ${fmtPct(sc.avgCacheHitRate)} | P0=${sc.p0Violations.length} P1=${sc.p1Violations.length}`,
  );
  console.log(`Distribution: ${fmtDistributionInline(sc.distribution, sc.totalCases)}`);
  console.log(
    `Wire Overhead: sysPrompt=${fmtKb(tele.avgSystemPromptKb)} | tools=${fmtToolsTelemetry(tele.avgToolsCount, tele.avgToolsKb)} | maxSilentGap=${fmtMs(tele.maxSilentGapMs)}${weightedCount > 0 ? ` | weightedPriorityCases=${weightedCount}` : ''}`,
  );
  for (const dim of UX_BENCHMARK_DIMENSIONS) {
    const d = sc.dimensions[dim];
    if (d.caseCount === 0) continue;
    console.log(`  - ${DIM_LABELS[dim].padEnd(22)} ${d.score.toFixed(2).padStart(6)}  (${d.passedCount}/${d.caseCount})`);
  }
  const failed = cases.filter((c) => !c.passed);
  if (failed.length > 0) {
    console.log('Failed cases:');
    for (const c of failed) {
      console.log(`  ✗ ${c.id}${fmtCaseWeightTag(c.caseWeight)}: ${c.notes.join('; ')}`);
    }
  }
  console.log('');
}

export function printAbSummary(report: AbBenchmarkReport): void {
  const cmp = report.comparison;
  const b = report.base.scorecard;
  const h = report.head.scorecard;
  const bCases = report.base.cases as readonly CaseWithTelemetry[];
  const hCases = report.head.cases as readonly CaseWithTelemetry[];
  const bTele = summarizeTelemetry(bCases);
  const hTele = summarizeTelemetry(hCases);
  const wins = cmp.caseDiffs.filter((c) => c.outcome === 'win').length;
  const ties = cmp.caseDiffs.filter((c) => c.outcome === 'tie').length;
  const losses = cmp.caseDiffs.filter((c) => c.outcome === 'loss').length;
  const weightedCount = hCases.filter((c) => (c.caseWeight ?? 1) > 1.001).length;

  console.log('');
  console.log('=== RokBot Host UX A/B Benchmark Summary ===');
  for (const [side, target] of [['Base', report.base], ['Head', report.head]] as const) {
    console.log(side, criticalGates(target).join('\n'));
    console.log(side, fmtContinuity(target));
  }
  console.log(`Base : ${report.base.target.label} (${report.base.target.mode}) -> ${b.overallScore.toFixed(2)}/100`);
  console.log(`Head : ${report.head.target.label} (${report.head.target.mode}) -> ${h.overallScore.toFixed(2)}/100`);
  console.log(
    `Verdict: ${cmp.verdict} | Winner: ${cmp.winner} | Δ=${fmtDelta(cmp.overallDelta)} | ${wins}W / ${ties}T / ${losses}L${weightedCount > 0 ? ` | weightedPriorityCases=${weightedCount}` : ''}`,
  );
  console.log(`Dist Base: ${fmtDistributionInline(b.distribution, b.totalCases)}`);
  console.log(`Dist Head: ${fmtDistributionInline(h.distribution, h.totalCases)}`);
  console.log(
    `Pass: ${fmtPct(b.passRate)} -> ${fmtPct(h.passRate)} | P50 TTFT: ${fmtMs(b.p50TtftMs)} -> ${fmtMs(h.p50TtftMs)} | Host Overhead P50/P95: ${fmtMs(b.p50HostOverheadMs)}/${fmtMs(b.p95HostOverheadMs)} -> ${fmtMs(h.p50HostOverheadMs)}/${fmtMs(h.p95HostOverheadMs)} | Estimated cache hit: ${fmtPct(b.avgCacheHitRate)} -> ${fmtPct(h.avgCacheHitRate)}`,
  );
  console.log(
    `Wire Overhead: sysPrompt ${fmtKb(bTele.avgSystemPromptKb)} -> ${fmtKb(hTele.avgSystemPromptKb)} | tools ${fmtToolsTelemetry(bTele.avgToolsCount, bTele.avgToolsKb)} -> ${fmtToolsTelemetry(hTele.avgToolsCount, hTele.avgToolsKb)} | maxSilentGap ${fmtMs(bTele.maxSilentGapMs)} -> ${fmtMs(hTele.maxSilentGapMs)}`,
  );
  for (const dim of UX_BENCHMARK_DIMENSIONS) {
    const bd = b.dimensions[dim];
    const hd = h.dimensions[dim];
    if (bd.caseCount === 0 && hd.caseCount === 0) continue;
    console.log(
      `  - ${DIM_LABELS[dim].padEnd(22)} ${bd.score.toFixed(2).padStart(6)} -> ${hd.score.toFixed(2).padStart(6)} (${fmtDelta(cmp.dimensionDeltas[dim])})`,
    );
  }
  if (cmp.regressions.length > 0) {
    const headMap = new Map(hCases.map((c) => [c.id, c]));
    console.log(`Regressions (${cmp.regressions.length}):`);
    for (const r of cmp.regressions) {
      console.log(
        `  ! [${r.severity.toUpperCase()}:${r.code}] ${r.caseId}${fmtCaseWeightTag(headMap.get(r.caseId)?.caseWeight)}: ${r.message}`,
      );
    }
  }
  console.log('');
}

export function writeReportFiles(
  resultsDir: string,
  slug: string,
  data: HostBenchmarkReport | AbBenchmarkReport,
  markdown: string,
  saveBaselinePath?: string,
): { jsonPath: string; mdPath: string } {
  fs.mkdirSync(resultsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = `${stamp}-${sanitizeSlug(slug)}`;
  const jsonPath = path.join(resultsDir, `${baseName}.json`);
  const mdPath = path.join(resultsDir, `${baseName}.md`);
  fs.writeFileSync(jsonPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.writeFileSync(mdPath, markdown, 'utf8');
  if (saveBaselinePath) {
    fs.mkdirSync(path.dirname(saveBaselinePath), { recursive: true });
    fs.writeFileSync(saveBaselinePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  }
  return { jsonPath, mdPath };
}
