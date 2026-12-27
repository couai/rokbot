/**
 * Declarative multi-agent DAG workflow engine (`RunWorkflow`).
 * Supports `subagent`, `parallel` fan-out over `items[]` with bounded concurrency,
 * and `reduce` aggregation steps with `{{steps.<id>}}` and `{{item}}` templating.
 */

export type WorkflowStepKind = 'subagent' | 'parallel' | 'reduce';

export interface WorkflowStepSpec {
  id: string;
  kind: WorkflowStepKind;
  prompt: string;
  items?: string[];
  subagentType?: string;
  maxSteps?: number;
  dependsOn?: string[];
  maxConcurrency?: number;
}

export interface WorkflowSpec {
  name?: string;
  failFast?: boolean;
  steps: WorkflowStepSpec[];
}

export interface WorkflowStepOutcome {
  id: string;
  kind: WorkflowStepKind;
  ok: boolean;
  output: string;
  itemOutputs?: string[];
  error?: string;
  durationMs: number;
}

export interface WorkflowResult {
  ok: boolean;
  name: string;
  steps: WorkflowStepOutcome[];
  outputs: Record<string, string>;
  finalOutput: string;
  durationMs: number;
  error?: string;
}

export type WorkflowStepExecutor = (params: {
  stepId: string;
  prompt: string;
  subagentType?: string;
  maxSteps?: number;
  signal?: AbortSignal;
}) => Promise<{ ok: boolean; result: string; error?: string }>;

function validateAndSortDag(steps: WorkflowStepSpec[]): WorkflowStepSpec[][] {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error('Workflow requires at least one step');
  }
  const byId = new Map<string, WorkflowStepSpec>();
  for (const s of steps) {
    const id = String(s.id ?? '').trim();
    if (!id) throw new Error('Workflow step id must be non-empty');
    if (byId.has(id)) throw new Error(`Duplicate workflow step id: "${id}"`);
    byId.set(id, { ...s, id });
  }
  for (const s of byId.values()) {
    for (const dep of s.dependsOn ?? []) {
      if (!byId.has(dep)) {
        throw new Error(`Workflow step "${s.id}" depends on unknown step "${dep}"`);
      }
      if (dep === s.id) {
        throw new Error(`Workflow step "${s.id}" cannot depend on itself`);
      }
    }
  }

  const remaining = new Map(byId);
  const completed = new Set<string>();
  const waves: WorkflowStepSpec[][] = [];
  while (remaining.size > 0) {
    const wave: WorkflowStepSpec[] = [];
    for (const s of remaining.values()) {
      const deps = s.dependsOn ?? [];
      if (deps.every((d) => completed.has(d))) {
        wave.push(s);
      }
    }
    if (wave.length === 0) {
      throw new Error(`Workflow DAG contains a cycle involving: ${[...remaining.keys()].join(', ')}`);
    }
    for (const s of wave) {
      remaining.delete(s.id);
      completed.add(s.id);
    }
    waves.push(wave);
  }
  return waves;
}

function interpolateTemplate(
  template: string,
  outputs: Record<string, string>,
  item?: string,
): string {
  let out = String(template ?? '');
  if (item !== undefined) {
    out = out.replace(/\{\{\s*item\s*\}\}/g, item);
  }
  out = out.replace(/\{\{\s*steps\.([a-zA-Z0-9_-]+)\s*\}\}/g, (_m, stepId: string) => {
    return outputs[stepId] ?? '';
  });
  return out;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal | undefined,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      if (signal?.aborted) {
        throw Object.assign(new Error('Workflow aborted'), { name: 'AbortError' });
      }
      const idx = cursor++;
      results[idx] = await fn(items[idx]!, idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function runDeclarativeWorkflow(
  spec: WorkflowSpec,
  executor: WorkflowStepExecutor,
  opts: { signal?: AbortSignal } = {},
): Promise<WorkflowResult> {
  const startedAt = Date.now();
  const name = spec.name?.trim() || 'workflow';
  const failFast = spec.failFast !== false;
  const outputs: Record<string, string> = {};
  const stepOutcomes: WorkflowStepOutcome[] = [];

  let waves: WorkflowStepSpec[][];
  try {
    waves = validateAndSortDag(spec.steps);
  } catch (err) {
    return {
      ok: false,
      name,
      steps: [],
      outputs,
      finalOutput: '',
      durationMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let abortedOrFailed = false;
  let failureReason: string | undefined;

  for (const wave of waves) {
    if (opts.signal?.aborted) {
      abortedOrFailed = true;
      failureReason = 'Workflow aborted';
      break;
    }

    const waveResults = await Promise.all(
      wave.map(async (step): Promise<WorkflowStepOutcome> => {
        const stepStart = Date.now();
        try {
          if (step.kind === 'parallel') {
            const items = Array.isArray(step.items) ? step.items : [];
            const concurrency = Math.max(1, Math.min(16, Math.floor(step.maxConcurrency ?? 4)));
            const itemResults = await mapWithConcurrency(
              items,
              concurrency,
              opts.signal,
              async (item, idx) => {
                const prompt = interpolateTemplate(step.prompt, outputs, String(item));
                const res = await executor({
                  stepId: `${step.id}[${idx}]`,
                  prompt,
                  subagentType: step.subagentType,
                  maxSteps: step.maxSteps,
                  signal: opts.signal,
                });
                if (!res.ok && failFast) {
                  throw new Error(res.error || `Parallel item ${idx} failed`);
                }
                return res.ok ? res.result : `[ERROR] ${res.error || 'failed'}`;
              },
            );
            const combined = itemResults.join('\n\n---\n\n');
            return {
              id: step.id,
              kind: step.kind,
              ok: true,
              output: combined,
              itemOutputs: itemResults,
              durationMs: Date.now() - stepStart,
            };
          }

          let prompt = interpolateTemplate(step.prompt, outputs);
          if (step.kind === 'reduce' && !/\{\{\s*steps\./.test(step.prompt) && step.dependsOn?.length) {
            const upstream = step.dependsOn
              .map((d) => `### ${d}\n${outputs[d] ?? ''}`)
              .join('\n\n');
            prompt = `${prompt}\n\n${upstream}`;
          }
          const res = await executor({
            stepId: step.id,
            prompt,
            subagentType: step.subagentType,
            maxSteps: step.maxSteps,
            signal: opts.signal,
          });
          return {
            id: step.id,
            kind: step.kind,
            ok: res.ok,
            output: res.result,
            ...(res.error ? { error: res.error } : {}),
            durationMs: Date.now() - stepStart,
          };
        } catch (err) {
          return {
            id: step.id,
            kind: step.kind,
            ok: false,
            output: '',
            error: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - stepStart,
          };
        }
      }),
    );

    for (const outcome of waveResults) {
      stepOutcomes.push(outcome);
      outputs[outcome.id] = outcome.output;
      if (!outcome.ok) {
        abortedOrFailed = true;
        failureReason = failureReason ?? `Step "${outcome.id}" failed: ${outcome.error ?? 'unknown error'}`;
      }
    }

    if (abortedOrFailed && failFast) {
      break;
    }
  }

  const lastStep = stepOutcomes[stepOutcomes.length - 1];
  return {
    ok: !abortedOrFailed,
    name,
    steps: stepOutcomes,
    outputs,
    finalOutput: lastStep?.output ?? '',
    durationMs: Date.now() - startedAt,
    ...(failureReason ? { error: failureReason } : {}),
  };
}
