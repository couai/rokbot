import type { BenchCaseSpec, BenchSuite } from '../types.js';
import { ARCHITECTURE_STRESS_CASES } from './architecture-stress.js';
import { CUA_EFFICIENCY_CASES } from './cua-efficiency.js';
import { EXPANDED_BATCH1_CASES } from './expanded-scenarios-b1.js';
import { EXPANDED_BATCH2_CASES } from './expanded-scenarios-b2.js';
import { INTERJECTION_DUAL_BRAIN_CASES } from './interjection-dual-brain.js';
import { MEMORY_RETRIEVAL_EVAL_CASES } from './memory-retrieval-eval.js';
import { PRODUCT_POLISH_CASES } from './product-polish.js';
import { RELIABILITY_CASES } from './reliability.js';
import { RESPONSIVENESS_CASES } from './responsiveness.js';
import { TASK_COMPLETION_CASES } from './task-completion.js';

export const ALL_BENCH_CASES: readonly BenchCaseSpec[] = [
  ...RESPONSIVENESS_CASES,
  ...TASK_COMPLETION_CASES,
  ...INTERJECTION_DUAL_BRAIN_CASES,
  ...PRODUCT_POLISH_CASES,
  ...RELIABILITY_CASES,
  ...MEMORY_RETRIEVAL_EVAL_CASES,
  ...ARCHITECTURE_STRESS_CASES,
  ...CUA_EFFICIENCY_CASES,
  ...EXPANDED_BATCH1_CASES,
  ...EXPANDED_BATCH2_CASES,
];

export function selectBenchCases(opts: {
  suite?: BenchSuite;
  filter?: string;
} = {}): BenchCaseSpec[] {
  const suite = opts.suite ?? 'core';
  let selected =
    suite === 'full' ? [...ALL_BENCH_CASES] : ALL_BENCH_CASES.filter((c) => c.suite === 'core');

  if (opts.filter && opts.filter.trim().length > 0) {
    const terms = opts.filter
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    selected = selected.filter((c) =>
      terms.some(
        (t) =>
          c.id.toLowerCase().includes(t) ||
          c.title.toLowerCase().includes(t) ||
          c.dimension.toLowerCase().includes(t),
      ),
    );
  }

  return selected;
}
