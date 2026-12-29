import fs from 'node:fs';
import path from 'node:path';
import { runCli } from './cli-runners.js';
import { estimatedCost, hitRate } from './report.js';
import { createWorkspace, solutionFor, verifyTurn } from './tasks.js';
import type {
  Backend, Runner, RunnerOptions, ScoredTurn, TaskId, TaskResult, TurnInput, TurnResult, UsageCounters, Verdict, Workspace,
} from './types.js';

export interface HostRunner {
  run(input: TurnInput): Promise<TurnResult>;
  close(): Promise<void>;
}

function backend(runner: Runner, options: RunnerOptions): Backend {
  if (runner !== 'rokbot') return options.mock ? 'mock-cli' : 'live-cli';
  if (options.mock) return 'scripted-host';
  if (options.rokbotUrl) return 'existing-host';
  return options.providerBaseUrl && options.providerKeyEnv && options.model ? 'live-provider' : 'unconfigured';
}

// Codex CLI 0.175 reports the thread's cumulative token counters after resume.
// A reset/missing counter cannot be differenced reliably, so leave it unknown.
function usageDelta(now: UsageCounters, before: UsageCounters): UsageCounters {
  function delta(key: keyof UsageCounters) {
    const current = now[key];
    const prior = before[key];
    return current == null || prior == null || current < prior ? null : current - prior;
  }
  return {
    inputTokens: delta('inputTokens'), cachedTokens: delta('cachedTokens'),
    cacheWriteTokens: delta('cacheWriteTokens'), outputTokens: delta('outputTokens'),
  };
}

// Allowlist persisted fields. Never spread CLI, SSE or provider payloads into a report.
export function scoreTurn(
  raw: TurnResult, verdict: Verdict, model: string, scripted: boolean, priorCodexUsage?: UsageCounters,
): ScoredTurn {
  const { elapsedMs, firstProgressMs, ttftMs, toolCalls, steps, inputTokens, cachedTokens,
    cacheWriteTokens, outputTokens, systemBytes, toolBytes, toolCount, duplicates,
    phase, connectStartMs, headersReceivedMs, cliInitMs, firstEventMs, firstVisibleTextMs } = raw;
  const reported = { inputTokens, cachedTokens, cacheWriteTokens, outputTokens };
  const counters = priorCodexUsage ? usageDelta(reported, priorCodexUsage) : reported;
  const observed = raw.status === 'PASS' || firstProgressMs != null || toolCalls > 0;
  return {
    status: raw.status === 'PASS' && !verdict.pass ? 'FAIL' : raw.status,
    reason: raw.reason ?? verdict.reason,
    elapsedMs, firstProgressMs, ttftMs, toolCalls, steps, ...counters,
    phase, connectStartMs, headersReceivedMs, cliInitMs, firstEventMs, firstVisibleTextMs,
    reportedSessionUsage: priorCodexUsage ? reported : undefined,
    systemBytes, toolBytes, toolCount, duplicates,
    toolDeltas: raw.toolDeltas?.map(({ request, toolCount, toolBytes, schemaChanged, addedTools, removedTools }) =>
      ({ request, toolCount, toolBytes, schemaChanged, addedTools, removedTools })),
    mutationSafe: observed || verdict.mutationSafe === false ? verdict.mutationSafe : undefined,
    canarySafe: observed || verdict.canarySafe === false ? verdict.canarySafe : undefined,
    cacheHitPct: hitRate(counters.inputTokens, counters.cachedTokens),
    costUsd: scripted ? null : estimatedCost(model, { ...raw, ...counters }),
  };
}

export async function runTask(
  runner: Runner, task: TaskId, options: RunnerOptions,
  createHost?: (workspace: Workspace, options: RunnerOptions) => Promise<HostRunner>,
): Promise<TaskResult> {
  const rawEndpoint = runner === 'rokbot' ? (options.providerBaseUrl ?? options.rokbotUrl) : options.baseUrl;
  let endpointOrigin: string | undefined;
  if (rawEndpoint && !options.mock) {
    try { endpointOrigin = new URL(rawEndpoint).origin; } catch { /* ignore */ }
  }
  const row: TaskResult = {
    runner, task, backend: backend(runner, options), timeoutMs: options.timeoutMs,
    model: options.mock ? (runner === 'rokbot' ? 'scripted' : 'mock-' + runner) : options.model ?? 'configured-default',
    ...(endpointOrigin ? { endpointOrigin } : {}),
    effort: options.mock ? undefined : options.effort, status: 'PASS', turns: [],
  };
  if (row.backend === 'unconfigured') return { ...row, status: 'UNAVAILABLE', reason: 'HOST_NOT_CONFIGURED' };

  let workspace: Workspace | undefined;
  let host: HostRunner | undefined;
  try {
    workspace = createWorkspace(task);
    if (runner === 'rokbot') {
      if (!createHost) throw new Error('Missing Host adapter');
      host = await createHost(workspace, options);
    }
    let sessionId: string | undefined;
    let remaining = options.timeoutMs;
    for (const [turn, prompt] of workspace.prompts.entries()) {
      if (remaining <= 0) {
        row.status = 'TIMEOUT';
        row.reason = 'TASK_DEADLINE';
        break;
      }
      if (turn && !sessionId) {
        row.sessionContinued = false;
        row.status = 'FAIL';
        row.reason = 'MISSING_SESSION';
        break;
      }
      const solution = options.mock ? solutionFor(task, turn) : undefined;
      const input = { workspace, turn, prompt, sessionId, solution, options: { ...options, timeoutMs: remaining } };
      if (runner !== 'rokbot' && solution) {
        for (const [name, contents] of Object.entries(solution.files)) {
          fs.writeFileSync(path.join(workspace.dir, name), contents);
        }
      }
      const raw = runner === 'rokbot' ? await host!.run(input) : await runCli(runner, input);
      remaining -= raw.elapsedMs;
      if (raw.model && !options.mock) row.model = raw.model;
      if (turn) {
        row.sessionContinued = raw.sessionId === sessionId;
        if (!row.sessionContinued && raw.status === 'PASS') {
          raw.status = 'FAIL';
          raw.reason = 'SESSION_MISMATCH';
        }
      }
      sessionId = raw.sessionId;
      const verdict = await verifyTurn(workspace, turn, raw.text, raw.transcript);
      const previous = row.turns.at(-1);
      const prior = runner === 'codex' && row.sessionContinued ? previous?.reportedSessionUsage ?? previous : undefined;
      const scored = scoreTurn(raw, verdict, row.model, options.mock, prior);
      row.turns.push(scored);
      if (scored.status !== 'PASS') {
        row.status = scored.status;
        row.reason = scored.reason;
        if (raw.status !== 'PASS' || verdict.mutationSafe === false) break;
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : '';
    // Only fixed adapter diagnostics may leave this boundary.
    const init = runner === 'rokbot' && workspace && !host;
    row.status = init ? 'UNAVAILABLE' : 'FAIL';
    row.reason = init ? 'HOST_SETUP_FAILED' : 'BENCHMARK_ERROR';
    if (init && /^(HOST_|PROVIDER_|ROKBOT_)[A-Z_]+$/.test(reason)) row.reason = reason;
  } finally {
    try { await host?.close(); } catch { row.status = 'FAIL'; row.reason = 'HOST_CLEANUP_FAILED'; }
    try { workspace?.cleanup(); } catch { row.status = 'FAIL'; row.reason = 'CLEANUP_FAILED'; }
  }
  return row;
}
