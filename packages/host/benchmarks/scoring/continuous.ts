import type {
  CaseSubScores,
  UxBenchmarkDimension,
} from '../../src/kernel/engine/eval-harness.js';

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

function round2(v: number): number {
  return Number(v.toFixed(2));
}

function piecewiseLinear(
  x: number,
  points: ReadonlyArray<readonly [number, number]>,
): number {
  if (points.length === 0) return 0;
  if (x <= points[0]![0]) return points[0]![1];
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1]!;
    const [x1, y1] = points[i]!;
    if (x <= x1) {
      if (x1 === x0) return y1;
      const t = (x - x0) / (x1 - x0);
      return y0 + (y1 - y0) * t;
    }
  }
  return points[points.length - 1]![1];
}

/**
 * Production-calibrated KV cache continuity curve:
 * 0.995 -> 96, 0.95 -> 88, 0.85 -> 73, 0.70 -> 54, 0.50 -> 32.
 */
const CACHE_HIT_CURVE: ReadonlyArray<readonly [number, number]> = [
  [0.0, 0],
  [0.5, 32],
  [0.7, 54],
  [0.85, 73],
  [0.95, 88],
  [0.995, 96],
  [1.0, 98],
];

/**
 * Production-calibrated system prompt size curve:
 * Ultra-lean (<=10KB) ~93-97, current RokBot (~21KB) ~77, pre-#521 (~34KB) ~58.
 */
const SYSTEM_PROMPT_CHARS_CURVE: ReadonlyArray<readonly [number, number]> = [
  [0, 98],
  [4_000, 97],
  [10_000, 93],
  [18_000, 82],
  [22_000, 77],
  [34_000, 58],
  [60_000, 32],
  [100_000, 15],
];

/**
 * Production-calibrated tool schema byte weight curve (standard tool turns):
 * Ultra-lean (<=12KB) ~92-97, current RokBot (~27KB) ~76, pre-#521 (~35KB) ~64.
 */
const TOOLS_BYTES_STANDARD_CURVE: ReadonlyArray<readonly [number, number]> = [
  [0, 98],
  [6_000, 96],
  [12_000, 92],
  [27_000, 76],
  [35_000, 64],
  [55_000, 48],
  [95_000, 24],
];

/**
 * Stricter tool schema curve for lightweight/casual turns where exposing heavy schemas wastes TTFT.
 */
const TOOLS_BYTES_LIGHTWEIGHT_CURVE: ReadonlyArray<readonly [number, number]> = [
  [0, 98],
  [4_000, 96],
  [10_000, 90],
  [20_000, 74],
  [35_000, 52],
  [60_000, 28],
  [90_000, 15],
];

const SILENT_GAP_LONG_TURN_CURVE: ReadonlyArray<readonly [number, number]> = [
  [0, 94],
  [300, 91],
  [600, 86],
  [1200, 72],
  [2500, 44],
  [5000, 18],
  [10_000, 5],
];

export const DIMENSION_SUBSCORE_WEIGHTS: Readonly<
  Record<
    UxBenchmarkDimension,
    Readonly<{
      correctness: number;
      latency: number;
      cache: number;
      efficiency: number;
      hygiene: number;
    }>
  >
> = {
  task_completion: {
    correctness: 0.35,
    efficiency: 0.25,
    latency: 0.16,
    cache: 0.14,
    hygiene: 0.1,
  },
  responsiveness: {
    correctness: 0.24,
    latency: 0.36,
    efficiency: 0.22,
    cache: 0.1,
    hygiene: 0.08,
  },
  cache_efficiency: {
    correctness: 0.22,
    cache: 0.38,
    efficiency: 0.25,
    latency: 0.1,
    hygiene: 0.05,
  },
  product_polish: {
    correctness: 0.3,
    hygiene: 0.24,
    latency: 0.2,
    efficiency: 0.18,
    cache: 0.08,
  },
  reliability: {
    correctness: 0.38,
    hygiene: 0.18,
    efficiency: 0.18,
    latency: 0.14,
    cache: 0.12,
  },
};

/**
 * Smooth piecewise 0..100 TTFT latency curve calibrated to break 95-100 clustering.
 * Defaults: idealMs=45, acceptableMs=220, poorMs=1200:
 *   <=15ms -> 98, idealMs -> 90, acceptableMs -> 72, poorMs -> 35, >=2*poorMs -> 5.
 */
export function scoreLatencyCurve(
  ms: number | null,
  opts?: { idealMs?: number; acceptableMs?: number; poorMs?: number },
): number {
  if (ms === null || Number.isNaN(ms)) return 60;
  if (!Number.isFinite(ms)) return ms < 0 ? 98 : 5;
  if (ms <= 0) return 98;

  const idealMs = Math.max(10, opts?.idealMs ?? 45);
  const fastMs = Math.max(5, Math.round(idealMs / 3));
  const acceptableMs = Math.max(
    idealMs + 20,
    opts?.acceptableMs ?? Math.max(220, idealMs * 4),
  );
  const poorMs = Math.max(
    acceptableMs + 100,
    opts?.poorMs ?? Math.max(1200, acceptableMs * 4),
  );
  const floorMs = poorMs * 2;

  const raw = piecewiseLinear(ms, [
    [fastMs, 98],
    [idealMs, 90],
    [acceptableMs, 72],
    [poorMs, 35],
    [floorMs, 5],
  ]);
  return round2(clamp(raw, 0, 100));
}

/**
 * Smooth piecewise 0..100 curve measuring pure RokBot Host processing overhead
 * (`observedTtftMs - injectedMockDelayMs`).
 * Defaults: idealMs=25, acceptableMs=120, poorMs=450:
 *   <=15ms -> 98, 25ms -> 93, 60ms -> 84, 120ms -> 72, 250ms -> 52, 450ms -> 32, >=900ms -> 5.
 */
export function scoreHostOverheadCurve(
  hostOverheadMs: number | null,
  opts?: { idealMs?: number; acceptableMs?: number; poorMs?: number },
): number {
  if (hostOverheadMs === null || Number.isNaN(hostOverheadMs)) return 60;
  if (!Number.isFinite(hostOverheadMs)) return hostOverheadMs < 0 ? 98 : 5;
  if (hostOverheadMs <= 0) return 98;

  const idealMs = Math.max(8, opts?.idealMs ?? 25);
  const fastMs = Math.max(5, Math.round(idealMs * 0.6));
  const acceptableMs = Math.max(
    idealMs + 20,
    opts?.acceptableMs ?? Math.max(120, idealMs * 4),
  );
  const poorMs = Math.max(
    acceptableMs + 80,
    opts?.poorMs ?? Math.max(450, acceptableMs * 3.75),
  );
  const midLowMs = idealMs + (acceptableMs - idealMs) * (35 / 95);
  const midHighMs = acceptableMs + (poorMs - acceptableMs) * (130 / 330);
  const floorMs = poorMs * 2;

  const raw = piecewiseLinear(hostOverheadMs, [
    [fastMs, 98],
    [idealMs, 93],
    [midLowMs, 84],
    [acceptableMs, 72],
    [midHighMs, 52],
    [poorMs, 32],
    [floorMs, 5],
  ]);
  return round2(clamp(raw, 0, 100));
}

/**
 * Smooth step efficiency curve calibrated for non-saturated scoring:
 * - exact optimal -> 93 (100 reserved only when optimal === 1 AND opts.fastSingleStep === true)
 * - fewer than optimal (e.g. skipped verification or 0) -> 88
 * - each extra step decays noticeably toward 32 at maxBudgetSteps and down to 0 beyond.
 */
export function scoreStepEfficiency(
  actualSteps: number,
  optimalSteps: number,
  maxBudgetSteps: number,
  opts?: { fastSingleStep?: boolean },
): number {
  const actual = Number.isFinite(actualSteps) ? Math.max(0, actualSteps) : 0;
  const optimal = Number.isFinite(optimalSteps) ? Math.max(1, optimalSteps) : 1;

  if (actual > 0 && Math.abs(actual - optimal) < 1e-6) {
    return optimal === 1 && opts?.fastSingleStep === true ? 100 : 93;
  }
  if (actual <= optimal) {
    return 88;
  }

  const maxBudget = Number.isFinite(maxBudgetSteps)
    ? Math.max(optimal + 1, maxBudgetSteps)
    : optimal + 4;
  const overBudgetSpan = Math.max(2, maxBudget - optimal);

  if (actual <= maxBudget) {
    const t = (actual - optimal) / (maxBudget - optimal);
    return round2(clamp(93 - t * 61, 0, 100));
  }

  const beyond = actual - maxBudget;
  const score = 32 * (1 - beyond / overBudgetSpan);
  return round2(clamp(score, 0, 100));
}

/**
 * Production-calibrated wire overhead curve discriminating system prompt bloat,
 * tool schema byte weight, canonical tool ordering, and casual-turn tool sprawl.
 * Calibration targets:
 *   - ultra-lean (<10KB sys + <12KB tools): 92-97
 *   - current RokBot baseline (~21KB sys + ~26KB tools / ~51 tools): 72-78 (standard)
 *   - pre-#521 baseline (~34KB sys + ~34KB tools / ~56 tools): 56-64 (standard)
 */
export function scoreWireOverhead(opts: {
  systemPromptChars: number;
  toolsBytes: number;
  toolsCount: number;
  toolsCanonicalSorted?: boolean;
  isLightweightTurn?: boolean;
}): number {
  const sysChars = Number.isFinite(opts.systemPromptChars)
    ? Math.max(0, opts.systemPromptChars)
    : 0;
  const toolsBytes = Number.isFinite(opts.toolsBytes)
    ? Math.max(0, opts.toolsBytes)
    : 0;
  const toolsCount = Number.isFinite(opts.toolsCount)
    ? Math.max(0, opts.toolsCount)
    : 0;

  const promptScore = piecewiseLinear(sysChars, SYSTEM_PROMPT_CHARS_CURVE);
  const toolCurve = opts.isLightweightTurn
    ? TOOLS_BYTES_LIGHTWEIGHT_CURVE
    : TOOLS_BYTES_STANDARD_CURVE;
  const toolScore = piecewiseLinear(toolsBytes, toolCurve);

  let score = 0.45 * promptScore + 0.55 * toolScore;

  if (opts.isLightweightTurn && toolsCount > 25) {
    score -= Math.min(22, (toolsCount - 25) * 0.65);
  } else if (!opts.isLightweightTurn && toolsCount > 45) {
    score -= Math.min(10, (toolsCount - 45) * 0.25);
  }

  if (opts.toolsCanonicalSorted === false) {
    score -= 15;
  }

  return round2(clamp(score, 0, 100));
}

/**
 * Production-calibrated KV cache continuity score (or null when no follow-up or fork occurred).
 * Anchors: 0.995->96, 0.95->88, 0.85->73, 0.70->54, 0.50->32.
 * Deducts 28 per system/tool break, 15 per history mutation, and 32 when forkExpected && !forkWireMatched.
 */
export function scoreCacheContinuity(opts: {
  totalCalls: number;
  followUpCalls: number;
  warmAppendCalls: number;
  avgCacheHitRate: number | null;
  systemBreaks: number;
  toolBreaks: number;
  historyMutations: number;
  forkExpected?: boolean;
  forkWireMatched?: boolean;
  forkSharedPrefixRatio?: number | null;
}): number | null {
  const followUpCalls = Number.isFinite(opts.followUpCalls)
    ? Math.max(0, opts.followUpCalls)
    : 0;

  if (followUpCalls === 0 && !opts.forkExpected) {
    return null;
  }

  let baseScore: number;
  if (typeof opts.avgCacheHitRate === 'number' && Number.isFinite(opts.avgCacheHitRate)) {
    baseScore = piecewiseLinear(clamp(opts.avgCacheHitRate, 0, 1), CACHE_HIT_CURVE);
  } else if (followUpCalls > 0) {
    const warmRatio = clamp(Math.max(0, opts.warmAppendCalls) / followUpCalls, 0, 1);
    baseScore = piecewiseLinear(warmRatio, CACHE_HIT_CURVE);
  } else {
    baseScore = opts.forkWireMatched ? 88 : 72;
  }

  if (opts.forkExpected) {
    if (!opts.forkWireMatched) {
      baseScore -= 32;
    } else if (
      typeof opts.forkSharedPrefixRatio === 'number' &&
      Number.isFinite(opts.forkSharedPrefixRatio)
    ) {
      const forkScore = piecewiseLinear(
        clamp(opts.forkSharedPrefixRatio, 0, 1),
        CACHE_HIT_CURVE,
      );
      baseScore = followUpCalls > 0 ? 0.65 * baseScore + 0.35 * forkScore : forkScore;
    }
  }

  const sysBreaks = Number.isFinite(opts.systemBreaks) ? Math.max(0, opts.systemBreaks) : 0;
  const toolBreaks = Number.isFinite(opts.toolBreaks) ? Math.max(0, opts.toolBreaks) : 0;
  const historyMut = Number.isFinite(opts.historyMutations)
    ? Math.max(0, opts.historyMutations)
    : 0;

  const finalScore = baseScore - sysBreaks * 28 - toolBreaks * 28 - historyMut * 15;
  return round2(clamp(finalScore, 0, 100));
}

/**
 * Anti-anxiety streaming smoothness score based on longest silent gap during a turn.
 * Fast turns (<= 400ms) score 88..96; longer turns penalize silent gaps > 600ms
 * (1200ms -> ~72, 2500ms -> ~44) with a +6 bonus (capped at 98) for live progress updates.
 */
export function scoreSilentGapAntiAnxiety(
  maxSilentGapMs: number,
  hadLiveProgress: boolean,
  turnLatencyMs: number,
): number {
  const gap = Number.isFinite(maxSilentGapMs) ? Math.max(0, maxSilentGapMs) : 0;
  const latency = Number.isFinite(turnLatencyMs) ? Math.max(0, turnLatencyMs) : 0;

  if (latency <= 400) {
    const fastScore = piecewiseLinear(Math.min(gap, 400), [
      [0, 96],
      [100, 94],
      [400, 88],
    ]);
    return round2(clamp(fastScore, 88, 96));
  }

  let score = piecewiseLinear(gap, SILENT_GAP_LONG_TURN_CURVE);
  if (hadLiveProgress) {
    score = Math.min(98, score + 6);
  }
  return round2(clamp(score, 0, 100));
}

/**
 * Production-calibrated 5-axis case score blender.
 * - Accepts optional `hostOverhead` (0..100 from `scoreHostOverheadCurve`) and folds it into `latency`.
 * - Combines dimension-weighted mean with operational smoothness and bottleneck pull,
 *   then applies smooth headroom de-compression (`gamma = 1.55`) so realistic baselines
 *   land in ~78-86, elite hits ~89-94, and 95+ is genuinely rare.
 * - Deducts `p0Count * 35` and `p1Count * 10`, clamped to [0, 100] rounded to 2 decimals.
 */
export function blendContinuousCaseScore(parts: {
  correctness: number;
  latency: number | null;
  cache: number | null;
  efficiency: number;
  hygiene: number;
  dimension: UxBenchmarkDimension;
  hostOverhead?: number | null;
  p0Count?: number;
  p1Count?: number;
}): { score: number; subScores: CaseSubScores } {
  let effectiveLatency: number | null = null;
  if (parts.latency !== null) {
    const rawLatency = clamp(parts.latency, 0, 100);
    effectiveLatency =
      typeof parts.hostOverhead === 'number' && Number.isFinite(parts.hostOverhead)
        ? 0.55 * rawLatency + 0.45 * clamp(parts.hostOverhead, 0, 100)
        : rawLatency;
  }

  const subScores: CaseSubScores = {
    correctness: round2(clamp(parts.correctness, 0, 100)),
    latency: effectiveLatency === null ? null : round2(clamp(effectiveLatency, 0, 100)),
    cache: parts.cache === null ? null : round2(clamp(parts.cache, 0, 100)),
    efficiency: round2(clamp(parts.efficiency, 0, 100)),
    hygiene: round2(clamp(parts.hygiene, 0, 100)),
  };

  const w =
    DIMENSION_SUBSCORE_WEIGHTS[parts.dimension] ?? DIMENSION_SUBSCORE_WEIGHTS.task_completion;
  const includeLatency = subScores.latency !== null;
  const includeCache = subScores.cache !== null;
  const totalWeight =
    w.correctness +
    (includeLatency ? w.latency : 0) +
    (includeCache ? w.cache : 0) +
    w.efficiency +
    w.hygiene;

  const weighted =
    totalWeight > 0
      ? (w.correctness * subScores.correctness +
          (includeLatency ? w.latency * subScores.latency! : 0) +
          (includeCache ? w.cache * subScores.cache! : 0) +
          w.efficiency * subScores.efficiency +
          w.hygiene * subScores.hygiene) /
        totalWeight
      : 0;

  const opsAxes: number[] = [];
  if (includeLatency) opsAxes.push(subScores.latency!);
  opsAxes.push(subScores.efficiency);
  if (includeCache) opsAxes.push(subScores.cache!);
  const opsMean = opsAxes.reduce((s, v) => s + v, 0) / opsAxes.length;
  const minAll = Math.min(subScores.correctness, subScores.hygiene, ...opsAxes);

  const rawCombined = clamp(0.7 * weighted + 0.18 * opsMean + 0.12 * minAll, 0, 100);
  const calibrated = 100 * Math.pow(rawCombined / 100, 1.55);

  const p0 = Number.isFinite(parts.p0Count) ? Math.max(0, parts.p0Count ?? 0) : 0;
  const p1 = Number.isFinite(parts.p1Count) ? Math.max(0, parts.p1Count ?? 0) : 0;

  const score = round2(clamp(calibrated - p0 * 35 - p1 * 10, 0, 100));
  return { score, subScores };
}
