import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { containsSensitiveCredential } from '../../src/kernel/engine/memory-guard.js';
import { runCli } from './cli-runners.js';
import { buildReport, writeReport } from './report.js';
import { runTask, type HostRunner } from './runner.js';
import { snapshot } from './tasks.js';
import {
  runners, suites, taskIds,
  type Runner, type RunnerOptions, type ScheduleMode, type TaskResult, type WarmupMetadata, type WarmupRunnerResult, type Workspace,
} from './types.js';

const help = `pnpm bench:competitor [options]
  --mock                         Script all selected runners (offline, no provider credentials)
  --runners <name,...>           Default: ${runners.join(',')} (live unless --mock)
  --suite core6|full10|full11|realworld|all  Select scenarios (default full10)
  --tasks <id,...>               Select tasks within the suite (default all)
  --concurrency <N>              Independent runner/task jobs, 1..16 (default 1)
  --schedule <mode>              interleaved (default) or runner-first
  --runs <N>                     Repeat the suite N times (1..10, default 1)
  --seed <N>                     Optional non-negative integer seed for parameterized fixtures
  --warmup                       Pre-flight unscored read-only turn per active live runner (skipped under --mock)
  --timeout-ms 90000             Runner time budget per task, shared between turns
  --codex-model <id>             --codex-effort <level>
  --claude-model <id>            --claude-effort <level>
  --omp-model <id>               --opencode-model <id>
  --shared-model <id>            Run all selected harnesses on the exact same model ID
  --shared-base-url <url>        Shared compatible endpoint (derives /v1 for OpenAI clients, origin for Claude)
  --shared-key-env <NAME>        Env var name holding the shared API key (never printed or saved)
  --claude-base-url <url>        --claude-key-env <NAME>
  --codex-base-url <url>         --codex-key-env <NAME>
  --omp-base-url <url>           --omp-key-env <NAME>
  --opencode-base-url <url>      --opencode-key-env <NAME>
  --rokbot-scripted              Script RokBot only (selected CLIs still run live)
  --rokbot-url <url>             Dedicated Host on the same filesystem
  --rokbot-token env:NAME        Host device credential (prefer an environment reference)
  --rokbot-model <id>            Host profile/model or local provider model
  --rokbot-api-format <format>   openai (default), openai-responses, or anthropic for an isolated or scripted Host
  --rokbot-single-host           Share one disposable per-bot Host across all tasks (exercises cohort KV cache)
  --rokbot-streaming             Enable streamingReplies on disposable RokBot Host (default false)
  --rokbot-provider-base-url <url> --rokbot-provider-key-env <NAME>
                                 Isolated local Host with a compatible provider
  --strict                       Exit 1 on any non-pass or multi-runner parity mismatch (automatic for --mock)

Task IDs
  ${taskIds.join('\n  ')}
`;

function select<T extends string>(value: string | undefined, all: readonly T[]): T[] {
  const selected = value === undefined ? [...all] : value.split(',').map(v => v.trim());
  if (!selected.every(v => all.includes(v as T))) throw new Error('Unknown selection');
  return [...new Set(selected)] as T[];
}

class OptionError extends Error {}
const concurrencyError = '--concurrency must be an integer from 1 to 16.';
const removedExecutionModeError = '--rokbot-execution-mode has been removed; RokBot now uses one unified engine.';

export function parseOptions(args: string[]) {
  let v: ReturnType<typeof parseArgs>['values'];
  try {
    ({ values: v } = parseArgs({
      args, options: {
        help: { type: 'boolean', short: 'h' }, mock: { type: 'boolean' }, strict: { type: 'boolean' },
        warmup: { type: 'boolean' },
        runners: { type: 'string' }, tasks: { type: 'string' }, 'timeout-ms': { type: 'string' },
        suite: { type: 'string' }, concurrency: { type: 'string' },
        schedule: { type: 'string' }, runs: { type: 'string' }, seed: { type: 'string' },
        runner: { type: 'string' }, task: { type: 'string' },
        'codex-model': { type: 'string' }, 'codex-effort': { type: 'string' },
        'claude-model': { type: 'string' }, 'claude-effort': { type: 'string' },
        'omp-model': { type: 'string' }, 'opencode-model': { type: 'string' },
        'shared-model': { type: 'string' }, 'shared-base-url': { type: 'string' }, 'shared-key-env': { type: 'string' },
        'claude-base-url': { type: 'string' }, 'claude-key-env': { type: 'string' },
        'codex-base-url': { type: 'string' }, 'codex-key-env': { type: 'string' },
        'omp-base-url': { type: 'string' }, 'omp-key-env': { type: 'string' },
        'opencode-base-url': { type: 'string' }, 'opencode-key-env': { type: 'string' },
        'rokbot-scripted': { type: 'boolean' }, 'rokbot-single-host': { type: 'boolean' }, 'rokbot-streaming': { type: 'boolean' },
        'rokbot-url': { type: 'string' },
        'rokbot-model': { type: 'string' }, 'rokbot-token': { type: 'string' }, 'rokbot-api-format': { type: 'string' },
        'rokbot-execution-mode': { type: 'string' }, 'rokbot-mode': { type: 'string' },
        'rokbot-provider-base-url': { type: 'string' }, 'rokbot-provider-key-env': { type: 'string' },
      },
    }));
  } catch (err) {
    if (err instanceof Error && (err.message.includes('--rokbot-execution-mode') || err.message.includes('--rokbot-mode'))) {
      throw new OptionError(removedExecutionModeError);
    }
    throw err;
  }
  if (v['rokbot-execution-mode'] !== undefined || v['rokbot-mode'] !== undefined) {
    throw new OptionError(removedExecutionModeError);
  }
  const suite = (v.suite ?? 'full10') as keyof typeof suites;
  if (!(suite in suites)) {
    throw new OptionError('--suite must be ' + Object.keys(suites).join(' or ') + '.');
  }
  if (v.concurrency !== undefined && !/^(?:[1-9]|1[0-6])$/.test(String(v.concurrency))) throw new OptionError(concurrencyError);
  const concurrency = Number(v.concurrency ?? 1);
  const schedule = (v.schedule ?? 'interleaved') as ScheduleMode;
  if (schedule !== 'interleaved' && schedule !== 'runner-first') {
    throw new OptionError('--schedule must be interleaved or runner-first.');
  }
  if (v.runs !== undefined && !/^(?:[1-9]|10)$/.test(String(v.runs))) {
    throw new OptionError('--runs must be an integer from 1 to 10.');
  }
  const runs = Number(v.runs ?? 1);
  let seed: number | undefined;
  if (v.seed !== undefined) {
    const rawSeed = String(v.seed);
    if (!/^\d+$/.test(rawSeed) || !Number.isSafeInteger(Number(rawSeed))) {
      throw new OptionError('--seed must be a non-negative safe integer.');
    }
    seed = Number(rawSeed);
  }
  const warmup = Boolean(v.warmup);
  const rokbotStreaming = Boolean(v['rokbot-streaming']);
  const timeoutMs = Number(v['timeout-ms'] ?? 90_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new Error('Bad deadline');
  const mock = Boolean(v.mock);
  const scripted = mock || Boolean(v['rokbot-scripted']);
  const token = typeof v['rokbot-token'] === 'string' ? v['rokbot-token'] : undefined;
  const sharedKey = typeof v['shared-key-env'] === 'string' ? v['shared-key-env'] : undefined;
  if (v['rokbot-url'] && v['rokbot-provider-base-url']) throw new Error('Conflicting Host modes');
  if (v['rokbot-single-host'] && v['rokbot-url']) {
    throw new OptionError('--rokbot-single-host cannot be combined with --rokbot-url.');
  }
  if (v['rokbot-single-host'] && scripted) {
    throw new OptionError('--rokbot-single-host cannot be combined with --mock or --rokbot-scripted.');
  }
  const apiFormat = typeof v['rokbot-api-format'] === 'string' ? v['rokbot-api-format'] : 'openai';
  if (apiFormat !== 'openai' && apiFormat !== 'openai-responses' && apiFormat !== 'anthropic') {
    throw new Error('Invalid API format');
  }
  if (!scripted && v['rokbot-url'] && v['rokbot-api-format']) throw new Error('External Host controls its provider');
  const str = (key: string) => {
    const val = v[key as keyof typeof v];
    return typeof val === 'string' ? val : undefined;
  };
  const sharedBase = str('shared-base-url');
  const sharedModel = str('shared-model');
  for (const [flag, value] of Object.entries(v)) {
    if (typeof value !== 'string') continue;
    const name = flag.endsWith('-key-env') ? value : flag === 'rokbot-token' && value.startsWith('env:') ? value.slice(4) : undefined;
    if (name !== undefined && !/^[A-Za-z_][A-Za-z_0-9]*$/.test(name)) throw new Error('Bad environment name');
    if (flag.endsWith('-url')) {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('Invalid endpoint');
      }
    }
    if (flag.endsWith('-model') || flag.endsWith('-effort') || flag.endsWith('-url') || flag.endsWith('-key-env')) {
      if (!value.trim() || containsSensitiveCredential(value) || /[\r\n]/.test(value)) throw new Error('Invalid configuration');
    }
  }
  const rokbotProviderBase = str('rokbot-provider-base-url') ?? (sharedBase && !v['rokbot-url']
    ? sharedBase.replace(/\/+$/, '') + (new URL(sharedBase).pathname === '/' ? '/v1' : '') : undefined);
  function cli(name: Exclude<Runner, 'rokbot'>): RunnerOptions {
    return {
      mock, timeoutMs, model: sharedModel ?? str(`${name}-model`),
      baseUrl: str(`${name}-base-url`) ?? sharedBase, keyEnv: str(`${name}-key-env`) ?? sharedKey,
      ...(seed !== undefined ? { seed } : {}),
    };
  }
  const options: Record<Runner, RunnerOptions> = {
    codex: { ...cli('codex'), effort: str('codex-effort') },
    claude: { ...cli('claude'), effort: str('claude-effort'), isolateConfig: Boolean(str('claude-base-url') ?? sharedBase) },
    omp: cli('omp'), opencode: cli('opencode'),
    rokbot: scripted ? {
      mock: true, timeoutMs,
      ...(v['rokbot-api-format'] ? { apiFormat } : {}),
      ...(seed !== undefined ? { seed } : {}),
      ...(rokbotStreaming ? { streamingReplies: true } : {}),
    } : {
      mock: false, timeoutMs, apiFormat,
      model: sharedModel ?? str('rokbot-model'), rokbotUrl: str('rokbot-url'),
      rokbotToken: token, singleHost: Boolean(v['rokbot-single-host']),
      ...(seed !== undefined ? { seed } : {}),
      ...(rokbotStreaming ? { streamingReplies: true } : {}),
      providerBaseUrl: rokbotProviderBase, providerKeyEnv: str('rokbot-provider-key-env') ?? sharedKey,
    },
  };
  return {
    help: Boolean(v.help), strict: mock || Boolean(v.strict), options, suite, concurrency,
    warmup, schedule, runs, ...(seed !== undefined ? { seed } : {}),
    runners: select(str('runners') ?? str('runner'), runners), tasks: select(str('tasks') ?? str('task'), suites[suite]),
  };
}

export interface ScheduleSlot {
  runnerIdx: number;
  taskIdx: number;
  canonicalIndex: number;
}

export function buildScheduleOrder(runnerCount: number, taskCount: number, schedule: ScheduleMode): ScheduleSlot[] {
  const slots: ScheduleSlot[] = [];
  if (schedule === 'runner-first') {
    for (let r = 0; r < runnerCount; r++) {
      for (let t = 0; t < taskCount; t++) {
        slots.push({ runnerIdx: r, taskIdx: t, canonicalIndex: r * taskCount + t });
      }
    }
    return slots;
  }
  for (let t = 0; t < taskCount; t++) {
    for (let offset = 0; offset < runnerCount; offset++) {
      const r = (offset + t) % runnerCount;
      slots.push({ runnerIdx: r, taskIdx: t, canonicalIndex: r * taskCount + t });
    }
  }
  return slots;
}

async function createHost(ws: Workspace, options: RunnerOptions, env: NodeJS.ProcessEnv): Promise<HostRunner> {
  const { createRokbotRunner } = await import('./rokbot.js');
  const token = options.rokbotToken;
  return createRokbotRunner(ws, {
    ...options, rokbotToken: token?.startsWith('env:') ? env[token.slice(4)] : token,
  }, name => env[name]);
}

// Claim indexes synchronously. Each worker owns a complete conversation, including cleanup.
// Wait for all workers before restoring the environment, even if a job unexpectedly rejects.
export async function runJobs<T>(
  jobs: readonly (() => Promise<T>)[], concurrency: number, signal: AbortSignal,
): Promise<T[]> {
  let next = 0;
  const rows: T[] = [];
  async function worker() {
    while (!signal.aborted && next < jobs.length) {
      const index = next++;
      rows[index] = await jobs[index]!();
    }
  }
  const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
  const failed = workers.find(w => w.status === 'rejected');
  if (failed) throw failed.reason;
  return rows;
}

function snapshotsMatch(before: Record<string, string>, after: Record<string, string>): boolean {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (before[key] !== after[key]) return false;
  }
  return true;
}

async function runWarmup(
  config: ReturnType<typeof parseOptions>,
  sourceEnv: NodeJS.ProcessEnv,
  signal: AbortSignal,
  sharedHost?: import('./rokbot.js').SharedRokbotHost,
): Promise<{ metadata?: WarmupMetadata; cleanupFailed: boolean }> {
  if (!config.warmup) return { cleanupFailed: false };
  if (config.runners.every(r => config.options[r].mock)) {
    return { metadata: { enabled: true, skipped: true, reason: 'mock', elapsedMs: 0, runners: [] }, cleanupFailed: false };
  }
  const prompt = 'Reply with OK.';
  const warmupStart = performance.now();
  const warmupRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-bench-warmup-')));
  let cleanupFailed = false;
  try {
    const jobs = config.runners.map((runner) => async (): Promise<WarmupRunnerResult> => {
      const opts: RunnerOptions = {
        ...config.options[runner],
        timeoutMs: Math.min(config.options[runner].timeoutMs, 30_000),
        readOnly: true,
        signal,
      };
      if (opts.mock) return { runner, status: 'SKIPPED', elapsedMs: 0, reason: 'scripted' };
      const started = performance.now();
      if (runner === 'rokbot') {
        const keyReady = Boolean(opts.providerBaseUrl && opts.providerKeyEnv && opts.model && sourceEnv[opts.providerKeyEnv]);
        if (!opts.rokbotUrl && !keyReady) {
          return { runner, status: 'UNAVAILABLE', elapsedMs: 0, reason: 'HOST_NOT_CONFIGURED' };
        }
        const wsDir = path.join(warmupRoot, 'rokbot', 'ws');
        fs.mkdirSync(wsDir, { recursive: true });
        const before = snapshot(wsDir);
        const ws: Workspace = { id: 'bugfix-unit-test', dir: wsDir, prompts: [prompt], before: {}, cleanup: () => {} };
        let host: HostRunner | undefined;
        let outcome: WarmupRunnerResult;
        try {
          host = await (sharedHost ? sharedHost.createRunner(ws, opts) : createHost(ws, opts, sourceEnv));
          const res = await host.run({ workspace: ws, turn: 0, prompt, options: opts });
          outcome = { runner, status: res.status, elapsedMs: Math.round(performance.now() - started), ...(res.reason ? { reason: res.reason } : {}) };
        } catch {
          outcome = { runner, status: 'FAIL', elapsedMs: Math.round(performance.now() - started), reason: 'WARMUP_FAILED' };
        } finally {
          if (host) {
            try {
              await host.close();
            } catch {
              cleanupFailed = true;
              console.error('HOST_CLEANUP_FAILED');
              outcome = { runner, status: 'FAIL', elapsedMs: Math.round(performance.now() - started), reason: 'HOST_CLEANUP_FAILED' };
            }
          }
        }
        if (outcome.reason !== 'HOST_CLEANUP_FAILED') {
          let mutated = false;
          try {
            mutated = !snapshotsMatch(before, snapshot(wsDir));
          } catch {
            mutated = true;
          }
          if (mutated) return { ...outcome, status: 'FAIL', reason: 'UNEXPECTED_MUTATION' };
        }
        return outcome;
      }
      const needsProvider = runner === 'omp' || runner === 'opencode';
      if ((needsProvider && (!opts.baseUrl || !opts.keyEnv || !opts.model)) || Boolean(opts.baseUrl) !== Boolean(opts.keyEnv)) {
        return { runner, status: 'UNAVAILABLE', elapsedMs: 0, reason: 'CLI_NOT_CONFIGURED' };
      }
      if (opts.keyEnv && !sourceEnv[opts.keyEnv]) {
        return { runner, status: 'UNAVAILABLE', elapsedMs: 0, reason: 'CLI_KEY_MISSING' };
      }
      const wsDir = path.join(warmupRoot, runner, 'ws');
      fs.mkdirSync(wsDir, { recursive: true });
      const before = snapshot(wsDir);
      const ws: Workspace = { id: 'bugfix-unit-test', dir: wsDir, prompts: [prompt], before: {}, cleanup: () => {} };
      try {
        const res = await runCli(runner, { workspace: ws, turn: 0, prompt, options: opts }, sourceEnv);
        let mutated = false;
        try {
          mutated = !snapshotsMatch(before, snapshot(wsDir));
        } catch {
          mutated = true;
        }
        if (mutated) {
          return { runner, status: 'FAIL', elapsedMs: Math.round(performance.now() - started), reason: 'UNEXPECTED_MUTATION' };
        }
        return { runner, status: res.status, elapsedMs: Math.round(performance.now() - started), ...(res.reason ? { reason: res.reason } : {}) };
      } catch {
        return { runner, status: 'FAIL', elapsedMs: Math.round(performance.now() - started), reason: 'WARMUP_FAILED' };
      }
    });
    const results = await runJobs(jobs, config.concurrency, signal);
    return { metadata: { enabled: true, elapsedMs: Math.round(performance.now() - warmupStart), runners: results }, cleanupFailed };
  } finally {
    try {
      fs.rmSync(warmupRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      cleanupFailed = true;
      // Check cleanupFailed synchronously only if not already returned; ignore transient background child races.
    }
  }
}

export async function main(root: string, scratch: string, args: string[]) {
  let config: ReturnType<typeof parseOptions>;
  try {
    config = parseOptions(args);
  } catch (error) {
    // parseArgs and URL errors can include arbitrary argument values.
    console.error(error instanceof OptionError ? error.message
      : error instanceof Error && error.message.includes("'--concurrency'") ? concurrencyError
      : 'Invalid competitor benchmark options. See --help.');
    return 2;
  }
  if (config.help) {
    console.log(help);
    return 0;
  }
  const controller = new AbortController();
  const interrupt = () => controller.abort(130);
  const terminate = () => controller.abort(143);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  const original = process.env;
  const sourceEnv = { ...original };
  const overrides = { HOME: scratch, USERPROFILE: scratch, TMPDIR: scratch, TMP: scratch, TEMP: scratch };
  const isolateHost = config.runners.includes('rokbot') && !config.options.rokbot.rokbotUrl;
  let sharedHost: import('./rokbot.js').SharedRokbotHost | undefined;
  let cleanupFailed = false;
  let warmupMeta: WarmupMetadata | undefined;
  const allRunRows: TaskResult[][] = [];
  try {
    if (isolateHost) {
      // Host modules read process.env, os.homedir() and os.tmpdir(). Set a single
      // disposable environment for the whole batch, never swap it between workers.
      Object.assign(original, overrides);
      process.env = { ...overrides, PATH: sourceEnv.PATH, ROKBOT_DATA_DIR: scratch,
        ROKBOT_DEMO_LLM: '0', ROKBOT_DISABLE_MODELS_DEV_SYNC: '1' };
    }
    const rokbotOpts = config.options.rokbot;
    const canStartShared =
      config.runners.includes('rokbot') &&
      rokbotOpts.singleHost &&
      !rokbotOpts.mock &&
      !rokbotOpts.rokbotUrl &&
      Boolean(rokbotOpts.providerBaseUrl && rokbotOpts.providerKeyEnv && rokbotOpts.model && sourceEnv[rokbotOpts.providerKeyEnv]);
    if (canStartShared) {
      const { createSharedRokbotHost } = await import('./rokbot.js');
      try {
        const extraWarmup = config.warmup ? 1 : 0;
        sharedHost = await createSharedRokbotHost(
          rokbotOpts,
          config.tasks.length * config.runs + extraWarmup,
          name => sourceEnv[name],
          controller.signal,
        );
      } catch (err) {
        if (controller.signal.aborted) return controller.signal.reason as number;
        const code = err instanceof Error ? err.message : '';
        if (code !== 'MISSING_PROVIDER_CONFIG' && code !== 'INVALID_CONFIGURATION') throw err;
        sharedHost = undefined;
      }
    }
    const warmupResult = await runWarmup(config, sourceEnv, controller.signal, sharedHost);
    warmupMeta = warmupResult.metadata;
    if (warmupResult.cleanupFailed) cleanupFailed = true;
    if (controller.signal.aborted) return controller.signal.reason as number;
    const scheduleSlots = buildScheduleOrder(config.runners.length, config.tasks.length, config.schedule);
    for (let runIdx = 0; runIdx < config.runs; runIdx++) {
      const jobs = scheduleSlots.map(slot => async () => {
        const runner = config.runners[slot.runnerIdx]!;
        const task = config.tasks[slot.taskIdx]!;
        const options = { ...config.options[runner], signal: controller.signal };
        const row = await runTask(
          runner, task, options,
          (ws, opts) => sharedHost ? sharedHost.createRunner(ws, opts) : createHost(ws, opts, sourceEnv),
          sourceEnv,
        );
        const elapsed = row.turns.reduce((n, t) => n + t.elapsedMs, 0);
        const prefix = config.runs > 1 ? `[run ${runIdx + 1}/${config.runs}] ` : '';
        console.log(prefix + [runner, row.backend, task, row.status, row.reason, elapsed + 'ms'].filter(Boolean).join(' '));
        return row;
      });
      const execRows = await runJobs(jobs, config.concurrency, controller.signal);
      if (controller.signal.aborted) return controller.signal.reason as number;
      const canonicalRows = new Array<TaskResult>(scheduleSlots.length);
      for (let i = 0; i < scheduleSlots.length; i++) {
        canonicalRows[scheduleSlots[i]!.canonicalIndex] = execRows[i]!;
      }
      allRunRows.push(canonicalRows);
    }
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    if (sharedHost) {
      try {
        await sharedHost.close();
      } catch {
        cleanupFailed = true;
        console.error('HOST_CLEANUP_FAILED');
      }
    }
    if (isolateHost) {
      process.env = original;
      for (const key of Object.keys(overrides)) {
        if (sourceEnv[key] === undefined) delete original[key];
        else original[key] = sourceEnv[key];
      }
    }
  }
  const reportConfig = {
    suite: config.suite,
    runs: config.runs,
    concurrency: config.concurrency,
    schedule: config.schedule,
    ...(config.seed !== undefined ? { seed: config.seed } : {}),
    rokbotSingleHost: Boolean(config.options.rokbot.singleHost),
    rokbotStreaming: Boolean(config.options.rokbot.streamingReplies),
    rokbotToolPolicy: 'scoped-file-only (10 allowed tools, shell denied)',
  };
  const report = buildReport(
    config.runs === 1 ? allRunRows[0]! : allRunRows,
    undefined,
    { ...(warmupMeta ? { warmup: warmupMeta } : {}), config: reportConfig },
  );
  const stem = writeReport(path.join(root, 'benchmarks/results'), report);
  for (const group of report.summary) console.log(group.name + '  ' + group.passed + '/' + group.tasks + ' passed');
  console.log('PARITY=' + report.parity);
  console.log(stem + '.md\n' + stem + '.json');
  const flatRows = allRunRows.flat();
  const mismatch = config.runners.length > 1 && report.parity !== 'MATCH';
  return cleanupFailed || (config.strict && (mismatch || flatRows.some(row => row.status !== 'PASS'))) ? 1 : 0;
}
