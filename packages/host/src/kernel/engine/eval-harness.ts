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
