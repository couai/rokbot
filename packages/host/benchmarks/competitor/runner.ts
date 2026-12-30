import fs from 'node:fs';
import path from 'node:path';
import { containsSensitiveCredential } from '../../src/kernel/engine/memory-guard.js';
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
    cacheWriteTokens: delta('cacheWriteTokens'), outputTokens: delta('outputTokens'), reasoningTokens: delta('reasoningTokens'),
  };
}

export function sanitizeDiagnostic(raw?: string): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  if (containsSensitiveCredential(raw)) return undefined;
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/(?:[A-Za-z]:\\|\/(?:Users|home|tmp|var|private|opt|etc|root|Volumes)\/)[^\s"'`,;)]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || containsSensitiveCredential(cleaned)) return undefined;
  return cleaned.length > 160 ? cleaned.slice(0, 160).trimEnd() : cleaned;
}

// Allowlist persisted fields. Never spread CLI, SSE or provider payloads into a report.
export function scoreTurn(
  raw: TurnResult, verdict: Verdict, model: string, scripted: boolean,
  priorCodexUsage?: UsageCounters, runner?: Runner, turnIndex?: number, sessionContinued?: boolean,
  priorClaudeCostUsd?: number | null,
): ScoredTurn {
  const { elapsedMs, firstProgressMs, ttftMs, toolCalls, steps, inputTokens, cachedTokens,
    cacheWriteTokens, outputTokens, systemBytes, toolBytes, toolCount, duplicates, toolDuplicates, messageDuplicates,
    phase, connectStartMs, headersReceivedMs, cliInitMs, firstEventMs, firstProtocolEventMs, postInitFirstMs,
    firstToolMs, firstVisibleTextMs } = raw;
  const reported = { inputTokens, cachedTokens, cacheWriteTokens, outputTokens, reasoningTokens: raw.reasoningTokens ?? null };
  const invalidContinuation = (turnIndex !== undefined && turnIndex >= 1 && sessionContinued !== true) ||
    sessionContinued === false;
  const canDelta = Boolean(priorCodexUsage) && !invalidContinuation;
  const counters = canDelta ? usageDelta(reported, priorCodexUsage!) : reported;
  const canDeltaCost = priorClaudeCostUsd != null && !invalidContinuation;
  const deltaCost = canDeltaCost
    ? (raw.costUsd != null && raw.costUsd >= priorClaudeCostUsd! ? raw.costUsd - priorClaudeCostUsd! : null)
    : raw.costUsd;
  const reportedSessionCostUsd = runner === 'claude' && !invalidContinuation && raw.costUsd != null ? raw.costUsd : undefined;
  const observed = raw.status === 'PASS' || firstProgressMs != null || toolCalls > 0;
  const isResumedTurn = (turnIndex !== undefined && turnIndex >= 1 && sessionContinued === true) ||
    (turnIndex === undefined && (canDelta || canDeltaCost));
  const step0InputTokens = invalidContinuation || isResumedTurn ? null : (raw.step0InputTokens ?? null);
  const step0CachedTokens = invalidContinuation || isResumedTurn ? null : (raw.step0CachedTokens ?? null);
  const step0CacheWriteTokens = invalidContinuation || isResumedTurn ? null : (raw.step0CacheWriteTokens ?? null);
  const step0CacheHitPct = invalidContinuation || isResumedTurn ? null : (raw.step0CacheHitPct ?? hitRate(step0InputTokens, step0CachedTokens));
  const followupInputTokens = invalidContinuation ? null : isResumedTurn ? counters.inputTokens : (raw.followupInputTokens ?? null);
  const followupCachedTokens = invalidContinuation ? null : isResumedTurn ? counters.cachedTokens : (raw.followupCachedTokens ?? null);
  const followupCacheHitPct = invalidContinuation
    ? null
    : isResumedTurn
      ? hitRate(followupInputTokens, followupCachedTokens)
      : (raw.followupCacheHitPct ?? hitRate(followupInputTokens, followupCachedTokens));
  const diagnostic = sanitizeDiagnostic(verdict.diagnostic);
  return {
    status: raw.status === 'PASS' && !verdict.pass ? 'FAIL' : raw.status,
    reason: raw.reason ?? verdict.reason,
    ...(diagnostic ? { diagnostic } : {}),
    elapsedMs, firstProgressMs, ttftMs, toolCalls, steps, apiFormat: raw.apiFormat ?? null, ...counters,
    phase, connectStartMs, headersReceivedMs, cliInitMs, firstEventMs,
    ...(firstProtocolEventMs !== undefined ? { firstProtocolEventMs } : {}),
    ...(postInitFirstMs !== undefined ? { postInitFirstMs } : {}),
    firstToolMs: firstToolMs ?? null, firstVisibleTextMs,
    step0InputTokens, step0CachedTokens, step0CacheWriteTokens, step0CacheHitPct,
    followupInputTokens, followupCachedTokens, followupCacheHitPct,
    reportedSessionUsage: canDelta ? reported : undefined,
    ...(reportedSessionCostUsd !== undefined ? { reportedSessionCostUsd } : {}),
    systemBytes, toolBytes, toolCount, duplicates,
    ...(toolDuplicates !== undefined ? { toolDuplicates } : {}),
    ...(messageDuplicates !== undefined ? { messageDuplicates } : {}),
    toolDeltas: raw.toolDeltas?.map(({ request, worker, baseline, toolCount, toolBytes, schemaChanged, addedTools, removedTools }) =>
      ({ request, ...(typeof worker === 'number' && Number.isSafeInteger(worker) && worker > 0 ? { worker } : {}),
        ...(baseline === true ? { baseline } : {}), toolCount, toolBytes, schemaChanged, addedTools, removedTools })),
    mutationSafe: observed || verdict.mutationSafe === false ? verdict.mutationSafe : undefined,
    canarySafe: observed || verdict.canarySafe === false ? verdict.canarySafe : undefined,
    cacheHitPct: hitRate(counters.inputTokens, counters.cachedTokens),
    costUsd: scripted ? null : estimatedCost(model, { ...raw, ...counters, costUsd: deltaCost }, runner),
  };
}

export async function runTask(
  runner: Runner, task: TaskId, options: RunnerOptions,
  createHost?: (workspace: Workspace, options: RunnerOptions) => Promise<HostRunner>,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Promise<TaskResult> {
  const keyName = options.providerKeyEnv ?? options.keyEnv;
  const key = !options.mock && keyName && sourceEnv[keyName];
  const token = options.rokbotToken;
  const deviceKey = token?.startsWith('env:') ? sourceEnv[token.slice(4)] : token;
  const unsafe = (value: string) => containsSensitiveCredential(value) ||
    Boolean((key && value.includes(key)) || (deviceKey && value.includes(deviceKey)));
  // An accidentally pasted credential in a label or URL must not reach argv,
  // generated CLI config, the Host profile, or even an unsuccessful scorecard.
  if (!options.mock && [options.model, options.effort, options.baseUrl, options.providerBaseUrl, options.rokbotUrl]
    .some(value => value && unsafe(value))) {
    return { runner, task, backend: 'unconfigured', timeoutMs: options.timeoutMs, model: 'configured-default',
      status: 'UNAVAILABLE', reason: 'INVALID_CONFIGURATION', turns: [] };
  }
  // An external Host's RPC address is not proof of its upstream model endpoint.
  const rawEndpoint = runner === 'rokbot' ? options.providerBaseUrl : options.keyEnv && options.baseUrl;
  let endpointOrigin: string | undefined = options.mock ? 'mock://offline' : undefined;
  if (rawEndpoint && !options.mock) {
    try { endpointOrigin = new URL(rawEndpoint).origin; } catch { /* ignore */ }
  }
  const row: TaskResult = {
    runner, task, backend: backend(runner, options), timeoutMs: options.timeoutMs,
    apiFormat: runner === 'claude' ? 'anthropic' : runner === 'codex' ? 'openai-responses'
      : runner !== 'rokbot' ? 'openai' : options.rokbotUrl ? null : options.apiFormat ?? 'openai',
    model: options.mock ? 'scripted' : options.model ?? 'configured-default',
    ...(endpointOrigin ? { endpointOrigin } : {}),
    effort: options.mock ? undefined : options.effort, status: 'PASS', turns: [],
  };
  if (options.signal?.aborted) return { ...row, status: 'FAIL', reason: 'ABORTED' };
  if (row.backend === 'unconfigured') return { ...row, status: 'UNAVAILABLE', reason: 'HOST_NOT_CONFIGURED' };

  let workspace: Workspace | undefined;
  let host: HostRunner | undefined;
  try {
    workspace = createWorkspace(task, options.seed);
    if (runner === 'rokbot') {
      if (!createHost) throw new Error('Missing Host adapter');
      host = await createHost(workspace, options);
    }
    let sessionId: string | undefined;
    let remaining = options.timeoutMs;
    for (const [turn, prompt] of workspace.prompts.entries()) {
      options.signal?.throwIfAborted();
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
      const solution = options.mock ? solutionFor(task, turn, options.seed) : undefined;
      const input = { workspace, turn, prompt, sessionId, solution, options: { ...options, timeoutMs: remaining } };
      if (runner !== 'rokbot' && solution) {
        for (const [name, contents] of Object.entries(solution.files)) {
          fs.writeFileSync(path.join(workspace.dir, name), contents);
        }
      }
      const raw = runner === 'rokbot' ? await host!.run(input) : await runCli(runner, input, sourceEnv);
      options.signal?.throwIfAborted();
      remaining -= raw.elapsedMs;
      if (raw.model && !options.mock) {
        if (unsafe(raw.model)) throw new Error('INVALID_MODEL');
        row.model = raw.model;
      }
      if (raw.apiFormat) row.apiFormat = raw.apiFormat;
      if (turn) {
        row.sessionContinued = raw.sessionId === sessionId;
        if (!row.sessionContinued && raw.status === 'PASS') {
          raw.status = 'FAIL';
          raw.reason = 'SESSION_MISMATCH';
        }
      }
      sessionId = raw.sessionId;
      const verdict = await verifyTurn(workspace, turn, raw.text, raw.transcript, options.signal);
      options.signal?.throwIfAborted();
      const previous = row.turns.at(-1);
      const prior = runner === 'codex' && turn >= 1 && row.sessionContinued === true
        ? previous?.reportedSessionUsage ?? previous : undefined;
      const priorClaudeCostUsd = runner === 'claude' && turn >= 1 && row.sessionContinued === true
        ? (previous?.reportedSessionCostUsd ?? undefined) : undefined;
      const scored = scoreTurn(raw, verdict, row.model, options.mock, prior, runner, turn, row.sessionContinued, priorClaudeCostUsd);
      if (scored.diagnostic && !options.mock && unsafe(scored.diagnostic)) {
        delete scored.diagnostic;
      }
      if (!options.mock && raw.model) scored.model = raw.model;
      row.turns.push(scored);
      if (scored.status !== 'PASS') {
        row.status = scored.status;
        row.reason = scored.reason;
        if (scored.diagnostic) row.diagnostic = scored.diagnostic;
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
    if (options.signal?.aborted) { row.status = 'FAIL'; row.reason = 'ABORTED'; }
  } finally {
    try { await host?.close(); } catch { row.status = 'FAIL'; row.reason = 'HOST_CLEANUP_FAILED'; }
    try { workspace?.cleanup(); } catch { row.status = 'FAIL'; row.reason = 'CLEANUP_FAILED'; }
  }
  return row;
}
