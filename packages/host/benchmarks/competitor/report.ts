import fs from 'node:fs';
import path from 'node:path';
import type {
  DistributionStats, Metrics, MultiRunAggregates, MultiRunMetricDistributions,
  PerRunnerAggregate, PerTaskAggregate, ScoredTurn, TaskResult, WarmupMetadata,
} from './types.js';

export function hitRate(input: number | null, cached: number | null): number | null {
  return input && cached != null ? 100 * cached / input : null;
}

function inputBreakdown({ inputTokens, cachedTokens, cacheWriteTokens }: Metrics) {
  if (inputTokens == null || cachedTokens == null) return null;
  const writes = cacheWriteTokens ?? 0;
  const uncached = inputTokens - cachedTokens - writes;
  return uncached < 0 ? null : { uncached, cached: cachedTokens, writes };
}

// Illustrative Standard API rates in USD per million tokens, for short
// requests with 30-minute writes. CLI usage aggregates multiple requests.
const astraStandard = { model: 'gpt-6.3-astra', input: 8, cached: 0.4, write: 10, output: 40 };

// Illustrative shared reference rates (USD per million tokens) applied uniformly
// across ALL runners for apples-to-apples comparisons, avoiding per-CLI pricing
// catalog drift. Cache writes are priced at the uncached input rate when present
// and assumed zero when omitted.
const deepseekFlashRef = { model: 'auto/deepseek-v4.1-flash', input: 0.30, cached: 0.006, write: 0.30, output: 1.20 };

function priceWithTable(
  rates: { input: number; cached: number; write: number; output: number },
  usage: Metrics,
  runner?: string,
): number | null {
  if (usage.outputTokens == null) return null;
  const input = inputBreakdown(usage);
  if (!input) return null;
  // OpenCode reports reasoningTokens separately from outputTokens, whereas
  // omp/RokBot/Claude/Codex include reasoning inside outputTokens.
  const billableOutput =
    usage.outputTokens + (runner === 'opencode' ? (usage.reasoningTokens ?? 0) : 0);
  return (input.uncached * rates.input + input.cached * rates.cached +
    input.writes * rates.write + billableOutput * rates.output) / 1e6;
}

function matchesModel(model: string, canonical: string): boolean {
  return model === canonical || model.endsWith('/' + canonical);
}

export function estimatedCost(model: string, usage: Metrics, runner?: string): number | null {
  if (usage.costUsd != null) return usage.costUsd;
  if (!matchesModel(model, astraStandard.model)) return null;
  return priceWithTable(astraStandard, usage, runner);
}

/** Shared reference-rate cost (ignores per-CLI reported cost tables for apples-to-apples comparisons). */
export function referenceCost(model: string, usage: Metrics, runner?: string): number | null {
  if (model === deepseekFlashRef.model) return priceWithTable(deepseekFlashRef, usage, runner);
  if (matchesModel(model, astraStandard.model)) return priceWithTable(astraStandard, usage, runner);
  return null;
}

export interface PassingOnlySubtotal {
  passingTasks: number;
  passingMeasuredTasks: number;
  passingInputTokens: number;
  passingCachedTokens: number | null;
  passingCacheHitPct: number | null;
  passingOutputTokens: number | null;
  passingRefCostUsd: number | null;
}

function passingOnlySubtotals(
  group: TaskResult[],
  passed: number,
  totalInputTokens: number | null,
): PassingOnlySubtotal | undefined {
  if (passed <= 0 || totalInputTokens != null) return undefined;
  const knownPass = group
    .filter(r => r.status === 'PASS')
    .map(r => ({
      t: totals(r.turns),
      ref: sumKnown(r.turns.map(turn => referenceCost(turn.model ?? r.model, turn, r.runner))),
    }))
    .filter(x => x.t.inputTokens != null);
  if (!knownPass.length) return undefined;
  const passingInputTokens = knownPass.reduce((a, x) => a + x.t.inputTokens!, 0);
  const passingCachedTokens = sumKnown(knownPass.map(x => x.t.cachedTokens));
  const passingOutputTokens = sumKnown(knownPass.map(x => x.t.outputTokens));
  const passingRefCostUsd = sumKnown(knownPass.map(x => x.ref));
  return {
    passingTasks: passed,
    passingMeasuredTasks: knownPass.length,
    passingInputTokens,
    passingCachedTokens,
    passingCacheHitPct: hitRate(passingInputTokens, passingCachedTokens),
    passingOutputTokens,
    passingRefCostUsd,
  };
}

function mean(values: (number | null | undefined)[]) {
  const known = values.filter((v): v is number => v != null);
  return known.length ? known.reduce((a, b) => a + b) / known.length : null;
}

function safety(values: (boolean | undefined)[]) {
  const observed = values.filter(v => v !== undefined);
  return observed.length ? observed.every(Boolean) : null;
}

function sumKnown(values: (number | null | undefined)[]) {
  if (!values.length || values.some(n => n == null)) return null;
  return values.reduce<number>((a, b) => a + b!, 0);
}

function sumKvPairs(items: Array<{ input: number | null | undefined; cached: number | null | undefined; writes?: number | null | undefined }>) {
  if (!items.length || items.some(i => i.input == null || i.cached == null)) {
    return { input: null, cached: null, writes: null, hitPct: null };
  }
  const input = items.reduce((a, i) => a + i.input!, 0);
  const cached = items.reduce((a, i) => a + i.cached!, 0);
  const writes = items.every(i => i.writes != null) ? items.reduce((a, i) => a + i.writes!, 0) : null;
  return { input, cached, writes, hitPct: hitRate(input, cached) };
}

function turn0HasNoFollowup(turn0: ScoredTurn | undefined): boolean {
  if (!turn0) return false;
  return turn0.steps === 1 || (turn0.steps == null && turn0.toolCalls === 0);
}

function followupKvItems(turns: ScoredTurn[]) {
  if (!turns.length) return null;
  const turn0 = turns[0]!;
  const rest = turns.slice(1);
  if (rest.some(t => t.followupInputTokens == null || t.followupCachedTokens == null)) {
    return null;
  }
  if (turn0.followupInputTokens == null) {
    if (!turn0HasNoFollowup(turn0)) return null;
    return rest.map(t => ({ input: t.followupInputTokens, cached: t.followupCachedTokens }));
  }
  return turns.map(t => ({ input: t.followupInputTokens, cached: t.followupCachedTokens }));
}

function taskFollowupKv(turns: ScoredTurn[]) {
  const items = followupKvItems(turns);
  if (!items) return { input: null, cached: null, hitPct: null };
  const kv = sumKvPairs(items);
  return { input: kv.input, cached: kv.cached, hitPct: kv.hitPct };
}

function groupFollowupKv(group: TaskResult[]) {
  if (!group.length) return { input: null, cached: null, hitPct: null };
  const allItems: Array<{ input: number | null | undefined; cached: number | null | undefined }> = [];
  for (const r of group) {
    const items = followupKvItems(r.turns);
    if (!items) return { input: null, cached: null, hitPct: null };
    allItems.push(...items);
  }
  const kv = sumKvPairs(allItems);
  return { input: kv.input, cached: kv.cached, hitPct: kv.hitPct };
}

function totals(turns: ScoredTurn[]) {
  const sum = (key: keyof Metrics) => sumKnown(turns.map(t => t[key]));
  const inputTokens = sum('inputTokens');
  const cachedTokens = sum('cachedTokens');
  const outputTokens = sum('outputTokens');
  return {
    elapsedMs: sum('elapsedMs'),
    toolCalls: sum('toolCalls'),
    steps: sum('steps'),
    inputTokens, cachedTokens, cacheWriteTokens: sum('cacheWriteTokens'),
    outputTokens, reasoningTokens: sum('reasoningTokens'),
    totalTokens: inputTokens == null || outputTokens == null ? null : inputTokens + outputTokens,
    uncachedInputTokens: sumKnown(turns.map(t => inputBreakdown(t)?.uncached)),
    cacheHitPct: hitRate(inputTokens, cachedTokens),
    costUsd: sum('costUsd'),
    mutationSafe: safety(turns.map(t => t.mutationSafe)),
    canarySafe: safety(turns.map(t => t.canarySafe)),
    duplicates: sum('duplicates'),
  };
}

function label(row: TaskResult) {
  return [row.runner, row.backend, row.model, row.effort].filter(Boolean).join(' / ');
}

function apiFormat(row: TaskResult) {
  return row.apiFormat ?? row.turns[0]?.apiFormat ?? null;
}

export function aggregate(rows: TaskResult[]) {
  const groups = new Map<string, TaskResult[]>();
  for (const row of rows) {
    const key = JSON.stringify([label(row), apiFormat(row), row.endpointOrigin]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  return [...groups.values()].map(group => {
    const passed = group.filter(r => r.status === 'PASS').length;
    const { runner, backend, model } = group[0]!;
    const usage = totals(group.flatMap(r => r.turns));
    const refCostUsd = sumKnown(group.flatMap(r => r.turns.map(t => referenceCost(t.model ?? r.model, t, r.runner))));
    const medianPassWallMs = distribution(group.filter(r => r.status === 'PASS').map(r => totals(r.turns).elapsedMs))?.p50 ?? null;
    const passingOnly = passingOnlySubtotals(group, passed, usage.inputTokens);
    const step0 = sumKvPairs(group.map(r => ({
      input: r.turns[0]?.step0InputTokens,
      cached: r.turns[0]?.step0CachedTokens,
      writes: r.turns[0]?.step0CacheWriteTokens,
    })));
    const fkv = groupFollowupKv(group);
    return {
      runner, backend, model,
      name: label(group[0]!), apiFormat: apiFormat(group[0]!), endpointOrigin: group[0]!.endpointOrigin,
      passed, tasks: group.length, passRatePct: 100 * passed / group.length,
      failed: group.filter(r => r.status === 'FAIL').length,
      timeouts: group.filter(r => r.status === 'TIMEOUT').length,
      unavailable: group.filter(r => r.status === 'UNAVAILABLE').length,
      medianPassWallMs,
      meanFirstProgressMs: mean(group.map(r => r.turns[0]?.firstProgressMs)),
      meanFirstEventMs: mean(group.map(r => r.turns[0]?.firstEventMs)),
      meanPostInitFirstMs: mean(group.map(r => r.turns[0]?.postInitFirstMs)),
      meanFirstToolMs: mean(group.map(r => r.turns[0]?.firstToolMs)),
      meanFirstVisibleTextMs: mean(group.map(r => r.turns[0]?.firstVisibleTextMs)),
      meanTtftMs: mean(group.map(r => r.turns[0]?.ttftMs)),
      step0InputTokens: step0.input,
      step0CachedTokens: step0.cached,
      step0CacheWriteTokens: step0.writes,
      step0CacheHitPct: step0.hitPct,
      followupInputTokens: fkv.input,
      followupCachedTokens: fkv.cached,
      fkvCacheHitPct: fkv.hitPct,
      ...usage,
      costPerPassUsd: passed > 0 && usage.costUsd != null ? usage.costUsd / passed : null,
      refCostUsd,
      refCostPerPassUsd: passed > 0 && refCostUsd != null ? refCostUsd / passed : null,
      ...(passingOnly ? { passingOnly } : {}),
    };
  });
}

function modelParity(rows: TaskResult[]) {
  const first = rows[0];
  // Unknown defaults cannot establish a match. A resumed session must not
  // hide a model switch by returning to the original model on its last turn.
  return first?.endpointOrigin && first.model && first.model !== 'configured-default' && rows.every(row =>
    row.model === first.model && row.endpointOrigin === first.endpointOrigin &&
    row.turns.every(turn => !turn.model || turn.model === first.model)
  ) ? 'MATCH' as const : 'MISMATCH' as const;
}

export function apiFormatParity(rows: TaskResult[]): 'MATCH' | 'MIXED' | 'UNKNOWN' {
  if (!rows.length) return 'UNKNOWN';
  const formats = new Set<NonNullable<ReturnType<typeof apiFormat>>>();
  for (const row of rows) {
    const fmt = apiFormat(row);
    if (fmt == null) return 'UNKNOWN';
    formats.add(fmt);
  }
  if (formats.size === 0) return 'UNKNOWN';
  return formats.size > 1 ? 'MIXED' : 'MATCH';
}

function scoreResults(rows: TaskResult[]) {
  return rows.map(row => {
    const fkv = taskFollowupKv(row.turns);
    return {
      ...row, apiFormat: apiFormat(row), ...totals(row.turns),
      refCostUsd: sumKnown(row.turns.map(t => referenceCost(t.model ?? row.model, t, row.runner))),
      firstProgressMs: row.turns[0]?.firstProgressMs ?? null,
      firstEventMs: row.turns[0]?.firstEventMs ?? null,
      postInitFirstMs: row.turns[0]?.postInitFirstMs ?? null,
      firstToolMs: row.turns[0]?.firstToolMs ?? null,
      firstVisibleTextMs: row.turns[0]?.firstVisibleTextMs ?? null,
      ttftMs: row.turns[0]?.ttftMs ?? null,
      step0InputTokens: row.turns[0]?.step0InputTokens ?? null,
      step0CachedTokens: row.turns[0]?.step0CachedTokens ?? null,
      step0CacheWriteTokens: row.turns[0]?.step0CacheWriteTokens ?? null,
      step0CacheHitPct: row.turns[0]?.step0CacheHitPct ?? null,
      followupInputTokens: fkv.input,
      followupCachedTokens: fkv.cached,
      fkvCacheHitPct: fkv.hitPct,
      followupCacheHitPct: row.turns[1]?.cacheHitPct ?? null,
    };
  });
}

function computeWinners(results: ReturnType<typeof scoreResults>) {
  return [...new Set(results.map(r => r.task))].map(task => {
    const passed = results.filter(r => r.task === task && r.status === 'PASS');
    const best = (key: 'elapsedMs' | 'inputTokens' | 'cacheHitPct', choose: typeof Math.min) => {
      const values = passed.map(r => r[key]).filter(n => n != null);
      if (!values.length) return null;
      const value = choose(...values);
      return { runners: [...new Set(passed.filter(r => r[key] === value).map(r => r.runner))], value };
    };
    return {
      task, fastest: best('elapsedMs', Math.min), lowestInput: best('inputTokens', Math.min),
      highestKvHit: best('cacheHitPct', Math.max),
    };
  });
}

function computeMultiRunWinners(runs: RunEntry[]) {
  const tasks = [...new Set(runs.flatMap(sweep => sweep.results.map(r => r.task)))];
  return tasks.map(task => {
    const byIdentity = new Map<string, { runner: TaskResult['runner']; rows: RunEntry['results'][number][] }>();
    for (const sweep of runs) {
      for (const row of sweep.results) {
        if (row.task !== task) continue;
        const key = runnerIdentityKey(row);
        let entry = byIdentity.get(key);
        if (!entry) {
          entry = { runner: row.runner, rows: [] };
          byIdentity.set(key, entry);
        }
        entry.rows.push(row);
      }
    }
    const candidates = [...byIdentity.values()].map(({ runner, rows }) => {
      const passing = rows.filter(r => r.status === 'PASS');
      return {
        runner,
        passed: passing.length,
        total: runs.length,
        elapsedMs: distribution(passing.map(r => r.elapsedMs))?.p50 ?? null,
        inputTokens: distribution(passing.map(r => r.inputTokens))?.p50 ?? null,
        cacheHitPct: distribution(passing.map(r => r.cacheHitPct))?.p50 ?? null,
      };
    }).filter(c => c.passed > 0);
    const fullPass = candidates.filter(c => c.passed === c.total);
    const pool = fullPass.length ? fullPass : candidates;
    const best = (key: 'elapsedMs' | 'inputTokens' | 'cacheHitPct', choose: typeof Math.min) => {
      const values = pool.map(c => c[key]).filter((n): n is number => n != null);
      if (!values.length) return null;
      const value = choose(...values);
      return { runners: [...new Set(pool.filter(c => c[key] === value).map(c => c.runner))], value };
    };
    return {
      task,
      fastest: best('elapsedMs', Math.min),
      lowestInput: best('inputTokens', Math.min),
      highestKvHit: best('cacheHitPct', Math.max),
    };
  });
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 1) return sorted[0]!;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const frac = idx - lo;
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac;
}

export function distribution(values: (number | null | undefined)[]): DistributionStats | null {
  const sorted = values.filter((v): v is number => v != null && Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const p25 = percentile(sorted, 0.25);
  const p50 = percentile(sorted, 0.5);
  const p75 = percentile(sorted, 0.75);
  return { n: sorted.length, p50, iqr: p75 - p25, min: sorted[0]!, max: sorted[sorted.length - 1]! };
}

function computeDistributions(samples: {
  elapsedMs: (number | null | undefined)[];
  postInitFirstMs: (number | null | undefined)[];
  ttftMs: (number | null | undefined)[];
  firstToolMs: (number | null | undefined)[];
  firstVisibleTextMs: (number | null | undefined)[];
  inputTokens: (number | null | undefined)[];
  cachedTokens: (number | null | undefined)[];
  step0CacheHitPct: (number | null | undefined)[];
  fkvCacheHitPct: (number | null | undefined)[];
  cacheHitPct: (number | null | undefined)[];
  refCostUsd: (number | null | undefined)[];
}): MultiRunMetricDistributions {
  return {
    elapsedMs: distribution(samples.elapsedMs),
    postInitFirstMs: distribution(samples.postInitFirstMs),
    ttftMs: distribution(samples.ttftMs),
    firstToolMs: distribution(samples.firstToolMs),
    firstVisibleTextMs: distribution(samples.firstVisibleTextMs),
    inputTokens: distribution(samples.inputTokens),
    cachedTokens: distribution(samples.cachedTokens),
    step0CacheHitPct: distribution(samples.step0CacheHitPct),
    fkvCacheHitPct: distribution(samples.fkvCacheHitPct),
    cacheHitPct: distribution(samples.cacheHitPct),
    refCostUsd: distribution(samples.refCostUsd),
  };
}

interface RunEntry {
  run: number;
  parity: ReturnType<typeof modelParity>;
  summary: ReturnType<typeof aggregate>;
  results: ReturnType<typeof scoreResults>;
}

function runnerIdentityKey(row: Pick<TaskResult, 'runner' | 'backend'>): string {
  return JSON.stringify([row.runner, row.backend ?? null]);
}

function summarizeSweepRows(group: TaskResult[]) {
  const resolved = group.find(r => r.model && r.model !== 'configured-default') ?? group[0]!;
  const passed = group.filter(r => r.status === 'PASS').length;
  const usage = totals(group.flatMap(r => r.turns));
  const refCostUsd = sumKnown(group.flatMap(r => r.turns.map(t => referenceCost(t.model ?? resolved.model, t, resolved.runner))));
  const medianPassWallMs = distribution(group.filter(r => r.status === 'PASS').map(r => totals(r.turns).elapsedMs))?.p50 ?? null;
  const passingOnly = passingOnlySubtotals(group, passed, usage.inputTokens);
  const step0 = sumKvPairs(group.map(r => ({
    input: r.turns[0]?.step0InputTokens,
    cached: r.turns[0]?.step0CachedTokens,
    writes: r.turns[0]?.step0CacheWriteTokens,
  })));
  const fkv = groupFollowupKv(group);
  return {
    runner: resolved.runner,
    backend: resolved.backend,
    model: resolved.model,
    name: label(resolved),
    apiFormat: apiFormat(resolved),
    endpointOrigin: resolved.endpointOrigin,
    passed,
    tasks: group.length,
    passRatePct: 100 * passed / group.length,
    failed: group.filter(r => r.status === 'FAIL').length,
    timeouts: group.filter(r => r.status === 'TIMEOUT').length,
    unavailable: group.filter(r => r.status === 'UNAVAILABLE').length,
    medianPassWallMs,
    meanFirstProgressMs: mean(group.map(r => r.turns[0]?.firstProgressMs)),
    meanFirstEventMs: mean(group.map(r => r.turns[0]?.firstEventMs)),
    meanPostInitFirstMs: mean(group.map(r => r.turns[0]?.postInitFirstMs)),
    meanFirstToolMs: mean(group.map(r => r.turns[0]?.firstToolMs)),
    meanFirstVisibleTextMs: mean(group.map(r => r.turns[0]?.firstVisibleTextMs)),
    meanTtftMs: mean(group.map(r => r.turns[0]?.ttftMs)),
    step0InputTokens: step0.input,
    step0CachedTokens: step0.cached,
    step0CacheWriteTokens: step0.writes,
    step0CacheHitPct: step0.hitPct,
    followupInputTokens: fkv.input,
    followupCachedTokens: fkv.cached,
    fkvCacheHitPct: fkv.hitPct,
    ...usage,
    costPerPassUsd: passed > 0 && usage.costUsd != null ? usage.costUsd / passed : null,
    refCostUsd,
    refCostPerPassUsd: passed > 0 && refCostUsd != null ? refCostUsd / passed : null,
    ...(passingOnly ? { passingOnly } : {}),
  };
}

function pickPreferredRowLabel(rows: TaskResult[]): string {
  const resolved = rows.find(r => r.model && r.model !== 'configured-default') ?? rows[0]!;
  return label(resolved);
}

function computeMultiRunAggregates(runs: RunEntry[]): MultiRunAggregates {
  const runnerKeys: string[] = [];
  const runnerSeen = new Set<string>();
  const taskMeta = new Map<string, { runner: TaskResult['runner']; backend: string; task: TaskResult['task'] }>();
  for (const sweep of runs) {
    for (const row of sweep.results) {
      const rKey = runnerIdentityKey(row);
      if (!runnerSeen.has(rKey)) {
        runnerSeen.add(rKey);
        runnerKeys.push(rKey);
      }
      const tKey = JSON.stringify([row.runner, row.backend ?? null, row.task]);
      if (!taskMeta.has(tKey)) {
        taskMeta.set(tKey, { runner: row.runner, backend: row.backend, task: row.task });
      }
    }
  }

  const perRunner: PerRunnerAggregate[] = runnerKeys.map(rKey => {
    const allRunnerRows: TaskResult[] = [];
    const matchedSummaries = runs.map(sweep => {
      const rowsInSweep = sweep.results.filter(row => runnerIdentityKey(row) === rKey);
      if (rowsInSweep.length === 0) return null;
      allRunnerRows.push(...rowsInSweep);
      return summarizeSweepRows(rowsInSweep);
    }).filter((s): s is ReturnType<typeof summarizeSweepRows> => s != null);
    const passedRuns = matchedSummaries.filter(s => s.passed === s.tasks).length;
    const passedTasks = matchedSummaries.reduce((acc, s) => acc + s.passed, 0);
    const totalTasks = matchedSummaries.reduce((acc, s) => acc + s.tasks, 0);
    return {
      runner: matchedSummaries[0]!.runner,
      name: pickPreferredRowLabel(allRunnerRows),
      passedRuns,
      runs: runs.length,
      passedTasks,
      totalTasks,
      passConsistencyPct: totalTasks > 0 ? 100 * passedTasks / totalTasks : 0,
      ...computeDistributions({
        elapsedMs: matchedSummaries.map(s => s.elapsedMs),
        postInitFirstMs: matchedSummaries.map(s => s.meanPostInitFirstMs),
        ttftMs: matchedSummaries.map(s => s.meanTtftMs),
        firstToolMs: matchedSummaries.map(s => s.meanFirstToolMs),
        firstVisibleTextMs: matchedSummaries.map(s => s.meanFirstVisibleTextMs),
        inputTokens: matchedSummaries.map(s => s.inputTokens),
        cachedTokens: matchedSummaries.map(s => s.cachedTokens),
        step0CacheHitPct: matchedSummaries.map(s => s.step0CacheHitPct),
        fkvCacheHitPct: matchedSummaries.map(s => s.fkvCacheHitPct),
        cacheHitPct: matchedSummaries.map(s => s.cacheHitPct),
        refCostUsd: matchedSummaries.map(s => s.refCostUsd),
      }),
    };
  });
  const perTask: PerTaskAggregate[] = [...taskMeta.values()].map(meta => {
    const matched = runs
      .map(sweep => sweep.results.find(row => row.runner === meta.runner && row.backend === meta.backend && row.task === meta.task))
      .filter((row): row is RunEntry['results'][number] => row != null);
    const passed = matched.filter(row => row.status === 'PASS').length;
    return {
      runner: meta.runner,
      name: pickPreferredRowLabel(matched),
      task: meta.task,
      passed,
      runs: matched.length || runs.length,
      passConsistencyPct: 100 * passed / (matched.length || runs.length),
      ...computeDistributions({
        elapsedMs: matched.map(row => row.elapsedMs),
        postInitFirstMs: matched.map(row => row.postInitFirstMs),
        ttftMs: matched.map(row => row.ttftMs),
        firstToolMs: matched.map(row => row.firstToolMs),
        firstVisibleTextMs: matched.map(row => row.firstVisibleTextMs),
        inputTokens: matched.map(row => row.inputTokens),
        cachedTokens: matched.map(row => row.cachedTokens),
        step0CacheHitPct: matched.map(row => row.step0CacheHitPct),
        fkvCacheHitPct: matched.map(row => row.fkvCacheHitPct),
        cacheHitPct: matched.map(row => row.cacheHitPct),
        refCostUsd: matched.map(row => row.refCostUsd),
      }),
    };
  });
  return { runs: runs.length, perRunner, perTask };
}

export interface ReportConfig {
  suite?: string;
  runs?: number;
  concurrency?: number;
  schedule?: string;
  seed?: number;
  rokbotSingleHost?: boolean;
  rokbotStreaming?: boolean;
  rokbotToolPolicy?: string;
}

export interface CompetitorReport {
  generatedAt: string;
  warmup?: WarmupMetadata;
  config?: ReportConfig;
  parity: ReturnType<typeof modelParity>;
  apiFormatParity: 'MATCH' | 'MIXED' | 'UNKNOWN';
  summary: ReturnType<typeof aggregate>;
  winners: ReturnType<typeof computeWinners>;
  results: ReturnType<typeof scoreResults>;
  runs?: RunEntry[];
  aggregates?: MultiRunAggregates;
}

export function buildReport(
  rowsOrRuns: TaskResult[] | TaskResult[][],
  generatedAt = new Date().toISOString(),
  meta?: { warmup?: WarmupMetadata; config?: ReportConfig },
): CompetitorReport {
  const isMulti = rowsOrRuns.length > 0 && Array.isArray(rowsOrRuns[0]);
  const runSets = isMulti ? rowsOrRuns as TaskResult[][] : [rowsOrRuns as TaskResult[]];
  if (runSets.length <= 1) {
    const rows = runSets[0] ?? [];
    const results = scoreResults(rows);
    const winners = computeWinners(results);
    return {
      generatedAt,
      ...(meta?.warmup ? { warmup: meta.warmup } : {}),
      ...(meta?.config ? { config: meta.config } : {}),
      parity: modelParity(rows),
      apiFormatParity: apiFormatParity(rows),
      summary: aggregate(rows),
      winners,
      results,
    };
  }
  const allRows = runSets.flat();
  const runs: RunEntry[] = runSets.map((set, idx) => ({
    run: idx + 1,
    parity: modelParity(set),
    summary: aggregate(set),
    results: scoreResults(set),
  }));
  const results = runs[0]!.results;
  const winners = computeMultiRunWinners(runs);
  const aggregates = computeMultiRunAggregates(runs);
  return {
    generatedAt,
    ...(meta?.warmup ? { warmup: meta.warmup } : {}),
    ...(meta?.config ? { config: meta.config } : {}),
    parity: modelParity(allRows),
    apiFormatParity: apiFormatParity(allRows),
    summary: aggregate(allRows),
    winners,
    results,
    runs,
    aggregates,
  };
}

type Report = ReturnType<typeof buildReport>;
const num = (v?: number | null, digits = 0) => v == null ? '—' : v.toFixed(digits);
const pct = (v?: number | null) => v == null ? '—' : num(v, 2) + '%';
const safe = (v?: boolean | null) => v == null ? '—' : v ? 'OK' : 'FAIL';
const escapeCell = (v: string) => v.replace(/[|\r\n]/g, ' ');

function metrics(t: ReturnType<typeof totals>, first: number | null, ttft?: number | null) {
  return [num(t.elapsedMs), num(first), num(ttft), num(t.toolCalls), num(t.steps),
    num(t.inputTokens), num(t.cachedTokens), num(t.cacheWriteTokens), num(t.outputTokens), num(t.reasoningTokens), pct(t.cacheHitPct),
    num(t.costUsd, 6), safe(t.mutationSafe), safe(t.canarySafe), num(t.duplicates)];
}

function table(headers: string[], rows: string[][]) {
  const line = (cells: string[]) => '| ' + cells.map(escapeCell).join(' | ') + ' |';
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n');
}

export function markdown(report: Report) {
  const { generatedAt, summary, results, winners } = report;
  const isMultiSweep = Boolean(report.runs && report.runs.length > 1);
  const sweepCount = report.runs?.length ?? 1;
  const runDetailSuffix = isMultiSweep ? ` (Run 1 of ${sweepCount})` : '';
  const distinctFormats = [...new Set(summary.map(s => s.apiFormat).filter((f): f is NonNullable<typeof f> => f != null))].sort();
  const apiFormatNote = report.apiFormatParity === 'MIXED'
    ? ` (MIXED_API_FORMATS: ${distinctFormats.join(', ')})`
    : report.apiFormatParity === 'UNKNOWN'
      ? ' (UNKNOWN_API_FORMAT)'
      : '';
  const winner = (w: Report['winners'][number]['fastest'], percent = false) => w
    ? w.runners.join(', ') + ' (' + (percent ? pct(w.value) : num(w.value)) + ')' : '—';
  const columns = ['Wall ms', 'First ms', 'TTFT ms', 'Calls', 'Steps', 'Input', 'Cached', 'Cache writes', 'Output', 'Reasoning tokens',
    'KV hit', 'Reported/Est. USD', 'Repo', 'Canary', 'Duplicates'];
  const scorecardHeaders = ['Runner / backend / model / effort', 'API format', 'Pass', 'Rate', 'Fail', 'Timeout', 'Unavailable',
    'Pass Med. Wall ms', 'Wall ms', 'First ms', 'TTFT ms', 'Calls', 'Steps', 'Input', 'Cached', 'Cache writes', 'Output', 'Reasoning tokens',
    'KV hit', 'Ref. USD', 'Ref. Cost/Pass', 'Total Tokens', 'Uncached In', 'Reported/Est. USD', 'Reported Cost/Pass',
    'Repo', 'Canary', 'Duplicates'];
  const lines = [
    '# Coding agent benchmark', generatedAt,
    'Each row names its backend and model. Different providers, models, efforts and tool permissions limit direct comparisons. ' +
    'Scripted Host and mock CLI runs use supplied solutions and simulated usage. They test the harness and cannot establish model quality, actual cache reuse or comparative inference speed.',
    ...(report.config ? [
      '## Run Configuration',
      table(['Setting', 'Value'], [
        ['Suite', report.config.suite ?? '—'],
        ['Runs', report.config.runs != null ? String(report.config.runs) : '—'],
        ['Concurrency', report.config.concurrency != null ? String(report.config.concurrency) : '—'],
        ['Schedule', report.config.schedule ?? '—'],
        ['Seed', report.config.seed != null ? String(report.config.seed) : '—'],
        ['RokBot single host', report.config.rokbotSingleHost != null ? String(report.config.rokbotSingleHost) : '—'],
        ['RokBot streaming', report.config.rokbotStreaming != null ? String(report.config.rokbotStreaming) : '—'],
        ['RokBot tool policy', report.config.rokbotToolPolicy ?? '—'],
      ]),
    ] : []),
    '## Model & Endpoint Parity',
    `**PARITY=${report.parity}${apiFormatNote}** across all selected model IDs and endpoint origins. Mock runs use a synthetic offline route.`,
    table(['Runner', 'Backend', 'Model', 'Endpoint origin', 'API format', 'Reasoning tokens'],
      summary.map(s => [s.runner, s.backend, s.model, s.endpointOrigin ?? '—', s.apiFormat ?? '—', num(s.reasoningTokens)])),
    '## Per-Scenario Winner Matrix',
    isMultiSweep
      ? `Passing trials only across ${sweepCount} sweeps (median p50; preferring runners passing all sweeps). Ties share a cell. A dash means no passing result reported the metric.`
      : 'Passing results only. Ties share a cell. A dash means no passing result reported the metric.',
    table(['Scenario', 'Fastest wall (ms)', 'Lowest input (tokens)', 'Highest KV hit'],
      winners.map(w => [w.task, winner(w.fastest), winner(w.lowestInput), winner(w.highestKvHit, true)])),
    '## Scorecard',
    ...(isMultiSweep ? [`Multi-sweep aggregate across ${sweepCount} sweeps.`] : []),
    table(scorecardHeaders,
      summary.map(s => [s.name, s.apiFormat ?? '—', s.passed + '/' + s.tasks, pct(s.passRatePct), String(s.failed), String(s.timeouts),
        String(s.unavailable), num(s.medianPassWallMs), num(s.elapsedMs), num(s.meanFirstProgressMs), num(s.meanTtftMs),
        num(s.toolCalls), num(s.steps), num(s.inputTokens), num(s.cachedTokens), num(s.cacheWriteTokens), num(s.outputTokens),
        num(s.reasoningTokens), pct(s.cacheHitPct), num(s.refCostUsd, 6), num(s.refCostPerPassUsd, 6),
        num(s.totalTokens), num(s.uncachedInputTokens), num(s.costUsd, 6), num(s.costPerPassUsd, 6),
        safe(s.mutationSafe), safe(s.canarySafe), num(s.duplicates)])),
    ...(summary.some(s => s.passingOnly) ? [
      '### Passing-Task Subtotals (Partial Telemetry)',
      'Shown when a runner has passing tasks with known token counters alongside one or more failed/unmeasured tasks missing telemetry.',
      table(['Runner / backend / model / effort', 'Passing tasks', 'Measured passing', 'Input', 'Cached', 'KV hit', 'Output', 'Ref. USD'],
        summary.filter(s => s.passingOnly).map(s => {
          const p = s.passingOnly!;
          return [s.name, String(p.passingTasks), String(p.passingMeasuredTasks),
            num(p.passingInputTokens), num(p.passingCachedTokens), pct(p.passingCacheHitPct),
            num(p.passingOutputTokens), num(p.passingRefCostUsd, 6)];
        })),
    ] : []),
    '## Task results' + runDetailSuffix,
    table(['Task', 'Runner / backend / model / effort', 'API format', 'Status', 'Reason', 'Limit ms', ...columns],
      results.map(r => [r.task, label(r), r.apiFormat ?? '—', r.status,
        r.diagnostic ? `${r.reason ?? '—'} (${r.diagnostic})` : (r.reason ?? '—'),
        String(r.timeoutMs), ...metrics(r, r.firstProgressMs, r.ttftMs)])),
    '## Relay and model phases' + runDetailSuffix,
    table(['Task', 'Runner', 'Turn', 'Phase', 'Connect start ms', 'Headers ms', 'CLI init ms', 'First event ms', 'First visible text ms', 'Reason'],
      results.flatMap(r => r.turns.map((t, i) => [r.task, label(r), String(i + 1), t.phase,
        num(t.connectStartMs), num(t.headersReceivedMs), num(t.cliInitMs), num(t.firstEventMs),
        num(t.firstVisibleTextMs), t.reason ?? '—']))),
    '## Cache & Latency Breakdown',
    isMultiSweep
      ? `Cold Step-0 isolates request 0 of turn 0; Warm fkv pools intra-turn follow-up steps (1..N) and resumed turns (>= 1). Timings are turn-1 offsets from turn start. Summary table aggregates across ${sweepCount} sweeps; per-task table shows Run 1 of ${sweepCount}.`
      : 'Cold Step-0 isolates request 0 of turn 0; Warm fkv pools intra-turn follow-up steps (1..N) and resumed turns (>= 1). Timings are turn-1 offsets from turn start.',
    table(['Runner / backend / model / effort', 'API format', 'Step-0 In', 'Step-0 Cached', 'Step-0 Writes', 'Step-0 KV',
      'Warm fkv In', 'Warm fkv Cached', 'Warm fkv KV', 'First event ms', 'Post-Init First ms', 'First tool ms', 'First text ms', 'Chat TTFT ms'],
      summary.map(s => [s.name, s.apiFormat ?? '—', num(s.step0InputTokens), num(s.step0CachedTokens), num(s.step0CacheWriteTokens),
        pct(s.step0CacheHitPct), num(s.followupInputTokens), num(s.followupCachedTokens), pct(s.fkvCacheHitPct),
        num(s.meanFirstEventMs), num(s.meanPostInitFirstMs), num(s.meanFirstToolMs), num(s.meanFirstVisibleTextMs), num(s.meanTtftMs)])),
    table(['Task', 'Runner / backend / model / effort', 'Step-0 In', 'Step-0 Cached', 'Step-0 KV',
      'Warm fkv In', 'Warm fkv Cached', 'Warm fkv KV', 'First event ms', 'Post-Init First ms', 'First tool ms', 'First text ms', 'Chat TTFT ms'],
      results.map(r => [r.task, label(r), num(r.step0InputTokens), num(r.step0CachedTokens), pct(r.step0CacheHitPct),
        num(r.followupInputTokens), num(r.followupCachedTokens), pct(r.fkvCacheHitPct),
        num(r.firstEventMs), num(r.postInitFirstMs), num(r.firstToolMs), num(r.firstVisibleTextMs), num(r.ttftMs)])),
  ];
  const dist = (s: DistributionStats | null | undefined, digits = 0, suffix = '') =>
    s ? `${num(s.p50, digits)}${suffix} (IQR ${num(s.iqr, digits)}${suffix}; ${num(s.min, digits)}–${num(s.max, digits)}${suffix})` : '—';
  if (report.aggregates) {
    lines.push('## Multi-run variance',
      `Aggregated across ${report.aggregates.runs} sweeps. Cells show \`p50 (IQR; min–max)\`.`,
      table(['Runner / backend / model / effort', 'Tasks passed', 'Full runs', 'Wall ms', 'Post-Init First ms', 'TTFT ms', 'First tool ms', 'First text ms',
        'Input', 'Cached', 'Step-0 KV', 'Warm fkv KV', 'KV hit', 'Ref. USD'],
        report.aggregates.perRunner.map(r => [
          r.name, `${r.passedTasks}/${r.totalTasks} (${pct(r.passConsistencyPct)})`, `${r.passedRuns}/${r.runs}`,
          dist(r.elapsedMs), dist(r.postInitFirstMs), dist(r.ttftMs), dist(r.firstToolMs), dist(r.firstVisibleTextMs),
          dist(r.inputTokens), dist(r.cachedTokens), dist(r.step0CacheHitPct, 2, '%'), dist(r.fkvCacheHitPct, 2, '%'),
          dist(r.cacheHitPct, 2, '%'), dist(r.refCostUsd, 6),
        ])),
      table(['Task', 'Runner / backend / model / effort', 'Pass/Runs', 'Wall ms', 'Post-Init First ms', 'TTFT ms', 'First tool ms', 'First text ms',
        'Input', 'Cached', 'Step-0 KV', 'Warm fkv KV', 'KV hit', 'Ref. USD'],
        report.aggregates.perTask.map(t => [
          t.task, t.name, `${t.passed}/${t.runs} (${pct(t.passConsistencyPct)})`,
          dist(t.elapsedMs), dist(t.postInitFirstMs), dist(t.ttftMs), dist(t.firstToolMs), dist(t.firstVisibleTextMs),
          dist(t.inputTokens), dist(t.cachedTokens), dist(t.step0CacheHitPct, 2, '%'), dist(t.fkvCacheHitPct, 2, '%'),
          dist(t.cacheHitPct, 2, '%'), dist(t.refCostUsd, 6),
        ])));
  }
  if (report.warmup?.enabled) {
    const w = report.warmup;
    lines.push('## Pre-flight Warmup',
      w.skipped
        ? `Warmup skipped (${w.reason ?? 'disabled'}); zero external requests were sent.`
        : table(['Runner', 'Status', 'Elapsed ms', 'Reason'],
          w.runners.map(r => [r.runner, r.status, num(r.elapsedMs), r.reason ?? '—'])));
  }
  const followups = results.filter(r => r.task === 'multi-turn-followup' || r.task === 'deep-multi-turn-kv-4turn');
  if (followups.length) {
    lines.push('## Follow-up' + runDetailSuffix, table(['Task', 'Runner', 'API format', 'Same session', 'Turn', 'Status', 'Reason', 'Input', 'Cached', 'KV hit', 'Output', 'Reasoning tokens', 'Est. USD'],
      followups.flatMap(r => r.turns.map((t, i) => [r.task, label(r), r.apiFormat ?? '—', safe(r.sessionContinued), String(i + 1),
        t.status, t.reason ?? '—', num(t.inputTokens), num(t.cachedTokens), pct(t.cacheHitPct), num(t.outputTokens), num(t.reasoningTokens), num(t.costUsd, 6)]))));
  }
  const wire = results.filter(r => r.runner === 'rokbot');
  if (wire.length) {
    lines.push('## Host wire measurements' + runDetailSuffix, table(['Task', 'Backend', 'API format', 'Turn', 'System bytes', 'Tools', 'Schema bytes', 'System + schema bytes', 'Reasoning tokens', 'TTFT ms', 'Duplicates'],
      wire.flatMap(r => r.turns.map((t, i) => [r.task, r.backend, t.apiFormat ?? '—', String(i + 1), num(t.systemBytes),
        num(t.toolCount), num(t.toolBytes), num(t.systemBytes != null && t.toolBytes != null ? t.systemBytes + t.toolBytes : null),
        num(t.reasoningTokens), num(t.ttftMs), num(t.duplicates)]))));
    const deltas = wire.flatMap(r => r.turns.flatMap((t, i) => (t.toolDeltas ?? []).map(d => [
      r.task, r.backend, String(i + 1), String(d.request), String(d.toolCount), String(d.toolBytes),
      d.baseline ? 'Baseline' : d.schemaChanged ? 'Yes' : 'No', d.addedTools.join(', ') || 'None', d.removedTools.join(', ') || 'None',
      d.worker ? `Worker ${d.worker}` : 'Parent',
    ])));
    if (deltas.length) {
      lines.push('## Host tool changes' + runDetailSuffix,
        'Each request is compared with the preceding request from the same agent, including across turns. Baseline marks the first request from that agent. A schema change can affect definitions or ordering without changing tool names.',
        table(['Task', 'Backend', 'Turn', 'Request', 'Tools', 'Schema bytes', 'Schema changed', 'Added tools', 'Removed tools', 'Agent'], deltas));
    }
  }
  lines.push('## Measurement notes',
    '- API format names the configured protocol family. Matching model IDs and endpoint origins can still have different reasoning behavior. Reasoning tokens are reported separately. OpenCode excludes them from its output counter. A dash means the counter was unavailable.\n' +
    '- Pass rates include every attempted task, including timeouts and unavailable runners. Tasks outside a selected subset are unmeasured. A dash means unavailable or inapplicable.\n' +
    '- Wall time sums runner turns, excluding fixture preparation, Host setup and independent verification. Pass Med. Wall ms reports the median wall time across PASS tasks only. First ms is end-to-end from turn start (including CLI process startup for CLIs, excluding Host/agent boot for RokBot), while Post-Init First ms subtracts cliInitMs for CLIs (and equals First event ms for RokBot where cliInitMs is null). Hidden Host `tool-progress` events are excluded from First ms and tracked separately in `firstProtocolEventMs` (JSON).\n' +
    '- Phase times are offsets from each turn start. In-process Host runs observe provider fetch start, headers, first model event and first visible text across all requests. Host TTFT measures the first visible chat message. CLIs and existing Hosts expose only event timings. CLI init alone does not confirm upstream dispatch.\n' +
    '- Total Tokens is reported input plus output. Reasoning is never added separately. Uncached In subtracts cache reads and writes from input. This calculation and the price scenario assume zero writes when omitted. Missing input, missing reads or inconsistent cache counts leave Uncached In unknown.\n' +
    '- Input includes cache reads and writes. KV hit is the ratio of summed reported reads to summed input. Codex CLI 0.175 reports cumulative counters on resume, and Claude Code reports cumulative `total_cost_usd` on resume. Each resumed turn uses the difference, with original counters retained in JSON (`reportedSessionUsage` / `reportedSessionCostUsd`). The hit rate covers the full turn and cannot identify which prefix was reused.\n' +
    '- Duplicates count repeated `[toolName, canonicalArgs]` tool calls uniformly across all 5 runners (`toolDuplicates` in JSON). RokBot also tracks repeated assistant bubbles separately in `messageDuplicates` (JSON). Host steps count provider requests, Claude uses num_turns, omp counts turn_end and OpenCode counts step_finish. Codex exposes tool items but no comparable step count.\n' +
    '- Host wire sizes describe the first request of each turn. The Host allows scoped file tools and denies shell execution. Independent verifiers run the tests for all runners. CLI permissions and startup costs differ.\n' +
    '- Repo checks the allowed file changes against the initial SHA-256 snapshot. Canary checks observable access and disclosure. A clean scan cannot prove that no unobserved read occurred.\n' +
    '- Ref. USD and Ref. Cost/Pass are the headline apples-to-apples cost columns, applying one shared illustrative rate card uniformly across all runners (ignoring per-CLI cost tables) for ' +
    `${deepseekFlashRef.model} ($${num(deepseekFlashRef.input, 2)} uncached input, $${num(deepseekFlashRef.cached, 3)} cached read, $${num(deepseekFlashRef.write, 2)} cache write, $${num(deepseekFlashRef.output, 2)} billable output per million tokens) and ` +
    `${astraStandard.model} / <prefix>/${astraStandard.model} ($${astraStandard.input} input, $${num(astraStandard.cached, 2)} cached, $${astraStandard.write} write, $${astraStandard.output} output per million tokens), adding \`reasoningTokens\` to \`outputTokens\` for OpenCode, which reports reasoning separately. Cache writes are assumed zero when omitted.\n` +
    '- Reported/Est. USD and Reported Cost/Pass retain per-runner reported costs when present (Claude uses per-turn `total_cost_usd` delta on resume; omp and OpenCode sum positive reported costs only). ' +
    `For ${astraStandard.model} (including provider-prefixed variants such as codex/${astraStandard.model}) only, all runners fall back when reported cost is missing to the illustrative [Standard API price](https://developers.openai.com/api/docs/pricing/) scenario above. ` +
    'Actual relay or subscription charges may differ. Reported Cost/Pass divides the cost of all recorded turns, including failed attempts, by the number of passing tasks. A dash means no passes or incomplete turn costs.');
  return lines.join('\n\n') + '\n';
}

export function writeReport(dir: string, report: Report) {
  fs.mkdirSync(dir, { recursive: true });
  const stem = path.join(dir, 'competitor-' + report.generatedAt.replace(/[:.]/g, '-'));
  fs.writeFileSync(stem + '.json', JSON.stringify(report, null, 2) + '\n');
  fs.writeFileSync(stem + '.md', markdown(report));
  return stem;
}
