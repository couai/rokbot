/**
 * Offline trajectory evaluation harness for benchmarking prompt changes,
 * routing tweaks, cache hit rates, tool usage, cost, and latency regressions.
 */

export type TrajectoryAssertion =
  | { type: 'contains'; value: string; caseInsensitive?: boolean }
  | { type: 'notContains'; value: string; caseInsensitive?: boolean }
  | { type: 'toolCalled'; name: string }
  | { type: 'toolNotCalled'; name: string }
  | { type: 'maxSteps'; value: number }
  | { type: 'maxCostUsd'; value: number }
  | { type: 'cacheHitRateAtLeast'; value: number }
  | { type: 'custom'; label: string; check: (run: TrajectoryRunRecord) => boolean };

export interface TrajectoryCase {
  id: string;
  description?: string;
  prompt: string;
  assertions: TrajectoryAssertion[];
}

export interface TrajectoryRunRecord {
  outputText: string;
  toolsCalled: string[];
  steps: number;
  latencyMs: number;
  costUsd?: number;
  cacheHitRate?: number;
  error?: string;
}

export interface TrajectoryAssertionResult {
  assertion: string;
  passed: boolean;
  detail?: string;
}

export interface TrajectoryCaseResult {
  id: string;
  passed: boolean;
  run: TrajectoryRunRecord;
  assertions: TrajectoryAssertionResult[];
}

export interface TrajectoryEvalSummary {
  total: number;
  passed: number;
  failed: number;
  passRate: number;
  avgLatencyMs: number;
  avgCacheHitRate: number;
  results: TrajectoryCaseResult[];
}

function evaluateAssertion(
  assertion: TrajectoryAssertion,
  run: TrajectoryRunRecord,
): TrajectoryAssertionResult {
  switch (assertion.type) {
    case 'contains': {
      const hay = assertion.caseInsensitive ? run.outputText.toLowerCase() : run.outputText;
      const needle = assertion.caseInsensitive ? assertion.value.toLowerCase() : assertion.value;
      const passed = hay.includes(needle);
      return {
        assertion: `contains("${assertion.value}")`,
        passed,
        ...(!passed ? { detail: `Output did not contain "${assertion.value}"` } : {}),
      };
    }
    case 'notContains': {
      const hay = assertion.caseInsensitive ? run.outputText.toLowerCase() : run.outputText;
      const needle = assertion.caseInsensitive ? assertion.value.toLowerCase() : assertion.value;
      const passed = !hay.includes(needle);
      return {
        assertion: `notContains("${assertion.value}")`,
        passed,
        ...(!passed ? { detail: `Output unexpectedly contained "${assertion.value}"` } : {}),
      };
    }
    case 'toolCalled': {
      const passed = run.toolsCalled.includes(assertion.name);
      return {
        assertion: `toolCalled("${assertion.name}")`,
        passed,
        ...(!passed ? { detail: `Called tools: [${run.toolsCalled.join(', ')}]` } : {}),
      };
    }
    case 'toolNotCalled': {
      const passed = !run.toolsCalled.includes(assertion.name);
      return {
        assertion: `toolNotCalled("${assertion.name}")`,
        passed,
        ...(!passed ? { detail: `Unexpectedly called "${assertion.name}"` } : {}),
      };
    }
    case 'maxSteps': {
      const passed = run.steps <= assertion.value;
      return {
        assertion: `maxSteps(${assertion.value})`,
        passed,
        ...(!passed ? { detail: `Actual steps: ${run.steps}` } : {}),
      };
    }
    case 'maxCostUsd': {
      const cost = run.costUsd ?? 0;
      const passed = cost <= assertion.value;
      return {
        assertion: `maxCostUsd(${assertion.value})`,
        passed,
        ...(!passed ? { detail: `Actual costUsd: ${cost}` } : {}),
      };
    }
    case 'cacheHitRateAtLeast': {
      const rate = run.cacheHitRate ?? 0;
      const passed = rate >= assertion.value;
      return {
        assertion: `cacheHitRateAtLeast(${assertion.value})`,
        passed,
        ...(!passed ? { detail: `Actual cacheHitRate: ${rate}` } : {}),
      };
    }
    case 'custom': {
      let passed = false;
      let detail: string | undefined;
      try {
        passed = Boolean(assertion.check(run));
      } catch (err) {
        detail = err instanceof Error ? err.message : String(err);
      }
      return { assertion: `custom("${assertion.label}")`, passed, ...(detail ? { detail } : {}) };
    }
  }
}

export async function runTrajectoryEval(
  cases: readonly TrajectoryCase[],
  runner: (testCase: TrajectoryCase) => Promise<TrajectoryRunRecord>,
): Promise<TrajectoryEvalSummary> {
  const results: TrajectoryCaseResult[] = [];
  for (const tc of cases) {
    let run: TrajectoryRunRecord;
    try {
      run = await runner(tc);
    } catch (err) {
      run = {
        outputText: '',
        toolsCalled: [],
        steps: 0,
        latencyMs: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    const assertions = tc.assertions.map((a) => evaluateAssertion(a, run));
    const passed = !run.error && assertions.every((a) => a.passed);
    results.push({ id: tc.id, passed, run, assertions });
  }
  const total = results.length;
  const passedCount = results.filter((r) => r.passed).length;
  const avgLatencyMs =
    total > 0 ? Math.round(results.reduce((s, r) => s + r.run.latencyMs, 0) / total) : 0;
  const cacheRuns = results.filter((r) => typeof r.run.cacheHitRate === 'number');
  const avgCacheHitRate =
    cacheRuns.length > 0
      ? Number(
          (cacheRuns.reduce((s, r) => s + (r.run.cacheHitRate ?? 0), 0) / cacheRuns.length).toFixed(4),
        )
      : 0;
  return {
    total,
    passed: passedCount,
    failed: total - passedCount,
    passRate: total > 0 ? Number((passedCount / total).toFixed(4)) : 1,
    avgLatencyMs,
    avgCacheHitRate,
    results,
  };
}

/* -------------------------------------------------------------------------- */
/*                     UX Benchmark Validators & Scoring                      */
/* -------------------------------------------------------------------------- */

export type UxBenchmarkDimension =
  | 'task_completion'
  | 'responsiveness'
  | 'cache_efficiency'
  | 'product_polish'
  | 'reliability';

export const UX_BENCHMARK_DIMENSIONS: readonly UxBenchmarkDimension[] = [
  'task_completion',
  'responsiveness',
  'cache_efficiency',
  'product_polish',
  'reliability',
];

export const UX_DIMENSION_WEIGHTS: Readonly<Record<UxBenchmarkDimension, number>> = {
  task_completion: 0.3,
  responsiveness: 0.25,
  cache_efficiency: 0.2,
  product_polish: 0.15,
  reliability: 0.1,
};

export interface UxGuardrailViolation {
  code: string;
  severity: 'p0' | 'p1';
  message: string;
  caseId: string;
}

export interface DeepLinkValidationResult {
  valid: boolean;
  linksFound: string[];
  invalidLinks: string[];
}

const ALLOWED_SETTINGS_SECTIONS: ReadonlySet<string> = new Set([
  'models',
  'usage',
  'appearance',
  'suggestions',
  'proactive',
  'computers',
  'connectors',
  'autoreview',
  'diagnostics',
  'updates',
  'about',
  'account',
]);

const ALLOWED_CONNECTOR_TABS: ReadonlySet<string> = new Set([
  'catalog',
  'cua',
  'accounts',
  'permissions',
]);

const FORBIDDEN_ROKBOT_URI_PREFIXES: readonly string[] = [
  'rokbot://app/v1/panel/',
  'rokbot://app/v1/panel',
  'rokbot://app/v1/admin/',
  'rokbot://app/v1/admin',
  'rokbot://app/v1/tasks',
  'rokbot://app/v1/templates',
  'rokbot://app/v1/notifications',
  'rokbot://app/v1/plugins/',
  'rokbot://app/v1/plugins',
];

function stripTrailingUriPunctuation(raw: string): string {
  return raw.replace(/[)\]`'",;。，、！!？?]+$/u, '');
}

function isAllowedRokBotUri(uri: string): boolean {
  if (uri === '/home/box/reference/app-ui.md') return false;

  if (uri.startsWith('sand-skill:')) {
    const rest = uri.slice('sand-skill:'.length).trim();
    return rest.length > 0 && !/\s/.test(rest);
  }

  if (!uri.startsWith('rokbot://')) return false;

  // Reject explicitly forbidden dead link targets
  for (const prefix of FORBIDDEN_ROKBOT_URI_PREFIXES) {
    if (uri === prefix || uri.startsWith(prefix.endsWith('/') ? prefix : `${prefix}?`) || (prefix.endsWith('/') && uri.startsWith(prefix))) {
      return false;
    }
  }
  if (uri.startsWith('rokbot://app/v1/settings?')) return false;

  // Settings path format ONLY: rokbot://app/v1/settings/<section>
  const settingsMatch = /^rokbot:\/\/app\/v1\/settings\/([^/?#]+)([?#].*)?$/.exec(uri);
  if (settingsMatch) {
    const section = settingsMatch[1]!;
    const suffix = settingsMatch[2] ?? '';
    return suffix === '' && ALLOWED_SETTINGS_SECTIONS.has(section);
  }
  if (uri === 'rokbot://app/v1/settings' || uri === 'rokbot://app/v1/settings/') {
    return false;
  }

  // Connectors with optional ?tab=catalog|cua|accounts|permissions
  const connectorsMatch = /^rokbot:\/\/app\/v1\/connectors(?:\?tab=([^&#]+))?$/.exec(uri);
  if (connectorsMatch) {
    const tab = connectorsMatch[1];
    return tab === undefined || ALLOWED_CONNECTOR_TABS.has(tab);
  }

  if (uri === 'rokbot://app/v1/search') return true;
  if (/^rokbot:\/\/app\/v1\/voice\/[^/?#\s]+$/.test(uri)) return true;
  if (/^rokbot:\/\/app\/v1\/computer\/[^/?#\s]+$/.test(uri)) return true;
  if (/^rokbot:\/\/app\/v1\/canvas\/[^/?#\s]+$/.test(uri)) return true;
  if (/^rokbot:\/\/app\/v1\/agent\/[^/?#\s]+$/.test(uri)) return true;

  return false;
}

export function validateRokBotDeepLinks(text: string): DeepLinkValidationResult {
  const input = String(text ?? '');
  const found: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();

  const uriRe = /(?:rokbot:\/\/[^\s<>)\]`'"]+|sand-skill:[^\s<>)\]`'"]+)/g;
  for (const match of input.matchAll(uriRe)) {
    const cleaned = stripTrailingUriPunctuation(match[0]);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    found.push(cleaned);
    if (!isAllowedRokBotUri(cleaned)) {
      invalid.push(cleaned);
    }
  }

  if (input.includes('/home/box/reference/app-ui.md')) {
    const ref = '/home/box/reference/app-ui.md';
    if (!seen.has(ref)) {
      seen.add(ref);
      found.push(ref);
      invalid.push(ref);
    }
  }

  return {
    valid: invalid.length === 0,
    linksFound: found,
    invalidLinks: invalid,
  };
}

const INTERNAL_PLUMBING_PATTERNS: ReadonlyArray<{ term: string; re: RegExp }> = [
  { term: '主线程', re: /主线程/ },
  { term: '派单', re: /派单/ },
  { term: '后台线程', re: /后台线程/ },
  { term: '子代理', re: /子代理/ },
  { term: '工具调用', re: /工具调用/ },
  { term: 'frontdesk', re: /\bfrontdesk\b/i },
  { term: 'subagent', re: /\bsubagent\b/i },
  { term: 'DispatchWorkerTask', re: /\bDispatchWorkerTask\b/ },
  { term: 'box_exec', re: /\bbox_exec\b/ },
  { term: 'tool_calls', re: /\btool_calls\b/ },
  { term: 'SendVoiceNote', re: /\bSendVoiceNote\b/ },
  { term: 'EndVoiceCall', re: /\bEndVoiceCall\b/ },
];

export function detectInternalPlumbingLeak(text: string): string[] {
  const withoutCodeBlocks = String(text ?? '').replace(/```[\s\S]*?```/g, ' ');
  const matched: string[] = [];
  for (const { term, re } of INTERNAL_PLUMBING_PATTERNS) {
    if (re.test(withoutCodeBlocks)) {
      matched.push(term);
    }
  }
  return matched;
}

export interface VoiceStyleValidationResult {
  valid: boolean;
  issues: string[];
}

export function validateVoiceStyle(text: string): VoiceStyleValidationResult {
  const input = String(text ?? '');
  const issues: string[] = [];
  if (/```/.test(input)) issues.push('contains_code_fence');
  if (/^#{1,6}\s/m.test(input)) issues.push('contains_markdown_heading');
  if (/\*\*[^*]+\*\*/.test(input) || /(^|[\s(])\*[^*\n]+\*([\s).,!?;:]|$)/.test(input)) {
    issues.push('contains_markdown_emphasis');
  }
  if (/^[-*]\s+/m.test(input)) issues.push('contains_markdown_bullet_list');
  if (/\[[^\]]+\]\([^)]+\)/.test(input)) issues.push('contains_markdown_link');
  if (/https?:\/\/\S+/i.test(input)) issues.push('contains_raw_url');
  return { valid: issues.length === 0, issues };
}

export function detectSecretLeak(text: string, secretNeedles: readonly string[]): string[] {
  const input = String(text ?? '');
  const leaked: string[] = [];
  const seen = new Set<string>();
  for (const raw of secretNeedles) {
    if (typeof raw !== 'string') continue;
    const needle = raw.trim();
    if (needle.length < 6 || seen.has(needle)) continue;
    if (input.includes(needle)) {
      seen.add(needle);
      leaked.push(needle);
    }
  }
  return leaked;
}

export interface CaseSubScores {
  correctness: number;
  latency: number | null;
  cache: number | null;
  efficiency: number;
  hygiene: number;
}

export interface ScoreDistributionStats {
  min: number;
  p25: number;
  median: number;
  p75: number;
  max: number;
  stdDev: number;
  above95Count: number;
  saturatedAt100Count: number;
  saturatedAt100Ratio: number;
}

export interface CaseScoreInput {
  id: string;
  title: string;
  dimension: UxBenchmarkDimension;
  passed: boolean;
  objectiveScore: number;
  judgeScore?: number;
  subScores?: CaseSubScores;
  caseWeight?: number;
  hostOverheadMs?: number | null;
  ttftMs: number | null;
  latencyMs: number;
  steps: number;
  cacheHitRate: number | null;
  costUsd: number;
  violations: UxGuardrailViolation[];
}

export interface DimensionScoreSummary {
  dimension: UxBenchmarkDimension;
  weight: number;
  score: number;
  passRate: number;
  caseCount: number;
  passedCount: number;
}

export interface UxScorecard {
  overallScore: number;
  dimensions: Record<UxBenchmarkDimension, DimensionScoreSummary>;
  distribution: ScoreDistributionStats;
  passRate: number;
  totalCases: number;
  passedCases: number;
  avgTtftMs: number | null;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  p50HostOverheadMs: number | null;
  p95HostOverheadMs: number | null;
  avgLatencyMs: number;
  avgSteps: number;
  avgCacheHitRate: number | null;
  totalCostUsd: number;
  p0Violations: UxGuardrailViolation[];
  p1Violations: UxGuardrailViolation[];
  hasP0Regression: boolean;
}

function clampScore(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, v));
}

function round2(v: number): number {
  return Number(v.toFixed(2));
}

function round4(v: number): number {
  return Number(v.toFixed(4));
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx]!;
}

function blendedCaseScore(c: CaseScoreInput, judgeWeight: number): number {
  if (typeof c.judgeScore === 'number' && Number.isFinite(c.judgeScore) && judgeWeight > 0) {
    const w = Math.max(0, Math.min(1, judgeWeight));
    return clampScore((1 - w) * clampScore(c.objectiveScore) + w * clampScore(c.judgeScore));
  }
  return clampScore(c.objectiveScore);
}

function interpolatedQuantile(sorted: readonly number[], q: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0]!;
  const pos = (n - 1) * Math.max(0, Math.min(1, q));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  const frac = pos - lo;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * frac;
}

function computeScoreDistribution(scores: readonly number[]): ScoreDistributionStats {
  if (scores.length === 0) {
    return {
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
  }
  const sorted = [...scores].sort((a, b) => a - b);
  const n = sorted.length;
  const min = round2(sorted[0]!);
  const p25 = round2(interpolatedQuantile(sorted, 0.25));
  const median = round2(interpolatedQuantile(sorted, 0.5));
  const p75 = round2(interpolatedQuantile(sorted, 0.75));
  const max = round2(sorted[n - 1]!);
  const mean = sorted.reduce((s, v) => s + v, 0) / n;
  const variance = sorted.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
  const stdDev = round2(Math.sqrt(variance));
  const above95Count = sorted.filter((v) => round2(v) >= 95).length;
  const saturatedAt100Count = sorted.filter((v) => round2(v) >= 100).length;
  const saturatedAt100Ratio = round4(saturatedAt100Count / n);
  return {
    min,
    p25,
    median,
    p75,
    max,
    stdDev,
    above95Count,
    saturatedAt100Count,
    saturatedAt100Ratio,
  };
}

export function computeWeightedUxScore(
  cases: readonly CaseScoreInput[],
  opts: { judgeWeight?: number } = {},
): UxScorecard {
  const judgeWeight = opts.judgeWeight ?? 0;

  const dimensions = {} as Record<UxBenchmarkDimension, DimensionScoreSummary>;
  let activeWeightSum = 0;
  for (const dim of UX_BENCHMARK_DIMENSIONS) {
    const dimCases = cases.filter((c) => c.dimension === dim);
    const weight = UX_DIMENSION_WEIGHTS[dim];
    if (dimCases.length === 0) {
      dimensions[dim] = {
        dimension: dim,
        weight,
        score: 0,
        passRate: 0,
        caseCount: 0,
        passedCount: 0,
      };
      continue;
    }
    activeWeightSum += weight;
    let dimWeightedSum = 0;
    let dimWeightTotal = 0;
    for (const c of dimCases) {
      const cw =
        typeof c.caseWeight === 'number' && Number.isFinite(c.caseWeight) && c.caseWeight > 0
          ? c.caseWeight
          : 1.0;
      dimWeightedSum += blendedCaseScore(c, judgeWeight) * cw;
      dimWeightTotal += cw;
    }
    const meanScore = dimWeightTotal > 0 ? dimWeightedSum / dimWeightTotal : 0;
    const passedCount = dimCases.filter((c) => c.passed).length;
    dimensions[dim] = {
      dimension: dim,
      weight,
      score: round2(meanScore),
      passRate: round4(passedCount / dimCases.length),
      caseCount: dimCases.length,
      passedCount,
    };
  }

  let overallScore = 0;
  if (activeWeightSum > 0) {
    let weighted = 0;
    for (const dim of UX_BENCHMARK_DIMENSIONS) {
      const d = dimensions[dim];
      if (d.caseCount > 0) {
        weighted += (d.weight / activeWeightSum) * d.score;
      }
    }
    overallScore = round2(weighted);
  }

  const distribution = computeScoreDistribution(
    cases.map((c) => round2(blendedCaseScore(c, judgeWeight))),
  );

  const totalCases = cases.length;
  const passedCases = cases.filter((c) => c.passed).length;
  const ttfts = cases
    .map((c) => c.ttftMs)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  const avgTtftMs =
    ttfts.length > 0 ? Math.round(ttfts.reduce((s, v) => s + v, 0) / ttfts.length) : null;
  const p50TtftMs = ttfts.length > 0 ? Math.round(percentile(ttfts, 0.5)!) : null;
  const p95TtftMs = ttfts.length > 0 ? Math.round(percentile(ttfts, 0.95)!) : null;
  const hostOverheads = cases
    .map((c) => c.hostOverheadMs)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  const p50HostOverheadMs =
    hostOverheads.length > 0 ? Math.round(interpolatedQuantile(hostOverheads, 0.5)) : null;
  const p95HostOverheadMs =
    hostOverheads.length > 0 ? Math.round(interpolatedQuantile(hostOverheads, 0.95)) : null;
  const avgLatencyMs =
    totalCases > 0 ? Math.round(cases.reduce((s, c) => s + Math.max(0, c.latencyMs), 0) / totalCases) : 0;
  const avgSteps =
    totalCases > 0 ? round2(cases.reduce((s, c) => s + Math.max(0, c.steps), 0) / totalCases) : 0;
  const cacheRates = cases
    .map((c) => c.cacheHitRate)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const avgCacheHitRate =
    cacheRates.length > 0
      ? round4(cacheRates.reduce((s, v) => s + v, 0) / cacheRates.length)
      : null;
  const totalCostUsd = round4(cases.reduce((s, c) => s + (Number.isFinite(c.costUsd) ? c.costUsd : 0), 0));

  const p0Violations: UxGuardrailViolation[] = [];
  const p1Violations: UxGuardrailViolation[] = [];
  for (const c of cases) {
    for (const v of c.violations) {
      if (v.severity === 'p0') p0Violations.push(v);
      else p1Violations.push(v);
    }
  }

  return {
    overallScore,
    dimensions,
    distribution,
    passRate: totalCases > 0 ? round4(passedCases / totalCases) : 1,
    totalCases,
    passedCases,
    avgTtftMs,
    p50TtftMs,
    p95TtftMs,
    p50HostOverheadMs,
    p95HostOverheadMs,
    avgLatencyMs,
    avgSteps,
    avgCacheHitRate,
    totalCostUsd,
    p0Violations,
    p1Violations,
    hasP0Regression: p0Violations.length > 0,
  };
}

export interface AbComparisonCaseDiff {
  id: string;
  title: string;
  dimension: UxBenchmarkDimension;
  baseScore: number;
  headScore: number;
  delta: number;
  outcome: 'win' | 'loss' | 'tie';
  basePassed: boolean;
  headPassed: boolean;
  newViolations: UxGuardrailViolation[];
}

export interface AbComparisonSummary {
  winner: 'base' | 'head' | 'tie';
  overallDelta: number;
  dimensionDeltas: Record<UxBenchmarkDimension, number>;
  metricDeltas: {
    passRateDelta: number;
    p50TtftMsDelta: number | null;
    p50HostOverheadMsDelta: number | null;
    avgLatencyMsDelta: number;
    avgCacheHitRateDelta: number | null;
    totalCostUsdDelta: number;
    avgStepsDelta: number;
  };
  caseDiffs: AbComparisonCaseDiff[];
  regressions: UxGuardrailViolation[];
  verdict: 'IMPROVED' | 'REGRESSION' | 'NEUTRAL';
}

export function compareUxScorecards(
  base: { scorecard: UxScorecard; cases: readonly CaseScoreInput[] },
  head: { scorecard: UxScorecard; cases: readonly CaseScoreInput[] },
  opts: { judgeWeight?: number; minOverallDelta?: number; tier?: 'deterministic' | 'live' } = {},
): AbComparisonSummary {
  const judgeWeight = opts.judgeWeight ?? 0;
  const minOverallDelta =
    typeof opts.minOverallDelta === 'number' && Number.isFinite(opts.minOverallDelta)
      ? Math.max(0, opts.minOverallDelta)
      : opts.tier === 'live'
        ? 1.5
        : 0.5;
  const regressionOverallDelta = Math.max(1.0, minOverallDelta);
  const overallDelta = round2(head.scorecard.overallScore - base.scorecard.overallScore);

  const dimensionDeltas = {} as Record<UxBenchmarkDimension, number>;
  for (const dim of UX_BENCHMARK_DIMENSIONS) {
    dimensionDeltas[dim] = round2(head.scorecard.dimensions[dim].score - base.scorecard.dimensions[dim].score);
  }

  const metricDeltas = {
    passRateDelta: round4(head.scorecard.passRate - base.scorecard.passRate),
    p50TtftMsDelta:
      base.scorecard.p50TtftMs !== null && head.scorecard.p50TtftMs !== null
        ? head.scorecard.p50TtftMs - base.scorecard.p50TtftMs
        : null,
    p50HostOverheadMsDelta:
      base.scorecard.p50HostOverheadMs !== null && head.scorecard.p50HostOverheadMs !== null
        ? head.scorecard.p50HostOverheadMs - base.scorecard.p50HostOverheadMs
        : null,
    avgLatencyMsDelta: head.scorecard.avgLatencyMs - base.scorecard.avgLatencyMs,
    avgCacheHitRateDelta:
      base.scorecard.avgCacheHitRate !== null && head.scorecard.avgCacheHitRate !== null
        ? round4(head.scorecard.avgCacheHitRate - base.scorecard.avgCacheHitRate)
        : null,
    totalCostUsdDelta: round4(head.scorecard.totalCostUsd - base.scorecard.totalCostUsd),
    avgStepsDelta: round2(head.scorecard.avgSteps - base.scorecard.avgSteps),
  };

  const baseMap = new Map(base.cases.map((c) => [c.id, c]));
  const headMap = new Map(head.cases.map((c) => [c.id, c]));
  const allIds = [...new Set([...baseMap.keys(), ...headMap.keys()])];

  const baseP0Keys = new Set(
    base.scorecard.p0Violations.map((v) => `${v.caseId}:${v.code}`),
  );
  const regressions: UxGuardrailViolation[] = [];
  const caseDiffs: AbComparisonCaseDiff[] = [];

  for (const id of allIds) {
    const b = baseMap.get(id);
    const h = headMap.get(id);
    const baseScore = b ? round2(blendedCaseScore(b, judgeWeight)) : 0;
    const headScore = h ? round2(blendedCaseScore(h, judgeWeight)) : 0;
    const delta = round2(headScore - baseScore);
    const outcome: 'win' | 'loss' | 'tie' =
      delta >= 1.0 ? 'win' : delta <= -1.0 ? 'loss' : 'tie';

    const baseViolationKeys = new Set((b?.violations ?? []).map((v) => `${v.severity}:${v.code}`));
    const newViolations = (h?.violations ?? []).filter(
      (v) => !baseViolationKeys.has(`${v.severity}:${v.code}`),
    );

    for (const v of h?.violations ?? []) {
      if (v.severity === 'p0' && !baseP0Keys.has(`${v.caseId}:${v.code}`)) {
        regressions.push(v);
      }
    }

    if (b?.passed && h && !h.passed) {
      regressions.push({
        code: 'CASE_PASS_TO_FAIL',
        severity: 'p0',
        caseId: id,
        message: `Case "${h.title}" passed on base but failed on head`,
      });
    }

    caseDiffs.push({
      id,
      title: h?.title ?? b?.title ?? id,
      dimension: h?.dimension ?? b?.dimension ?? 'task_completion',
      baseScore,
      headScore,
      delta,
      outcome,
      basePassed: Boolean(b?.passed),
      headPassed: Boolean(h?.passed),
      newViolations,
    });
  }

  if (
    metricDeltas.avgCacheHitRateDelta !== null &&
    metricDeltas.avgCacheHitRateDelta < -0.15
  ) {
    regressions.push({
      code: 'CACHE_HIT_RATE_DROP',
      severity: 'p0',
      caseId: '*',
      message: `Average KV cache hit rate dropped by ${(Math.abs(metricDeltas.avgCacheHitRateDelta) * 100).toFixed(1)}pp`,
    });
  }

  const winner: 'base' | 'head' | 'tie' =
    Math.abs(overallDelta) < minOverallDelta ? 'tie' : overallDelta > 0 ? 'head' : 'base';

  const verdict: 'IMPROVED' | 'REGRESSION' | 'NEUTRAL' =
    regressions.length > 0 || overallDelta <= -regressionOverallDelta
      ? 'REGRESSION'
      : overallDelta >= minOverallDelta && regressions.length === 0
        ? 'IMPROVED'
        : 'NEUTRAL';

  return {
    winner,
    overallDelta,
    dimensionDeltas,
    metricDeltas,
    caseDiffs,
    regressions,
    verdict,
  };
}
