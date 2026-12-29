import path from 'node:path';
import { parseArgs } from 'node:util';
import { containsSensitiveCredential } from '../../src/kernel/engine/memory-guard.js';
import { buildReport, writeReport } from './report.js';
import { runTask, type HostRunner } from './runner.js';
import { runners, suites, taskIds, type Runner, type RunnerOptions, type TaskResult, type Workspace } from './types.js';

const help = `pnpm bench:competitor [options]
  --mock                         Script all selected runners (offline, no provider credentials)
  --runners <name,...>           Default: ${runners.join(',')} (live unless --mock)
  --suite core6|full10|full11    Select scenarios (default full10)
  --tasks <id,...>               Select tasks within the suite (default all)
  --concurrency <N>              Independent runner/task jobs, 1..16 (default 1)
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
  --rokbot-api-format <format>   openai (default) or anthropic for an isolated or scripted Host
  --rokbot-execution-mode <mode> adaptive or single (default single)
  --rokbot-single-host           Share one disposable per-bot Host across all tasks (exercises cohort KV cache)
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

export function parseOptions(args: string[]) {
  const { values: v } = parseArgs({
    args, options: {
      help: { type: 'boolean', short: 'h' }, mock: { type: 'boolean' }, strict: { type: 'boolean' },
      runners: { type: 'string' }, tasks: { type: 'string' }, 'timeout-ms': { type: 'string' },
      suite: { type: 'string' }, concurrency: { type: 'string' },
      runner: { type: 'string' }, task: { type: 'string' },
      'codex-model': { type: 'string' }, 'codex-effort': { type: 'string' },
      'claude-model': { type: 'string' }, 'claude-effort': { type: 'string' },
      'omp-model': { type: 'string' }, 'opencode-model': { type: 'string' },
      'shared-model': { type: 'string' }, 'shared-base-url': { type: 'string' }, 'shared-key-env': { type: 'string' },
      'claude-base-url': { type: 'string' }, 'claude-key-env': { type: 'string' },
      'codex-base-url': { type: 'string' }, 'codex-key-env': { type: 'string' },
      'omp-base-url': { type: 'string' }, 'omp-key-env': { type: 'string' },
      'opencode-base-url': { type: 'string' }, 'opencode-key-env': { type: 'string' },
      'rokbot-scripted': { type: 'boolean' }, 'rokbot-single-host': { type: 'boolean' }, 'rokbot-url': { type: 'string' },
      'rokbot-model': { type: 'string' }, 'rokbot-token': { type: 'string' }, 'rokbot-api-format': { type: 'string' },
      'rokbot-execution-mode': { type: 'string' }, 'rokbot-mode': { type: 'string' },
      'rokbot-provider-base-url': { type: 'string' }, 'rokbot-provider-key-env': { type: 'string' },
    },
  });
  const suite = v.suite ?? 'full10';
  if (suite !== 'core6' && suite !== 'full10' && suite !== 'full11') {
    throw new OptionError('--suite must be ' + Object.keys(suites).join(' or ') + '.');
  }
  if (v.concurrency !== undefined && !/^(?:[1-9]|1[0-6])$/.test(v.concurrency)) throw new OptionError(concurrencyError);
  const concurrency = Number(v.concurrency ?? 1);
  const timeoutMs = Number(v['timeout-ms'] ?? 90_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new Error('Bad deadline');
  const mock = v.mock ?? false;
  const scripted = mock || !!v['rokbot-scripted'];
  const token = v['rokbot-token'];
  const sharedKey = v['shared-key-env'];
  if (v['rokbot-url'] && v['rokbot-provider-base-url']) throw new Error('Conflicting Host modes');
  if (v['rokbot-single-host'] && v['rokbot-url']) {
    throw new OptionError('--rokbot-single-host cannot be combined with --rokbot-url.');
  }
  if (v['rokbot-single-host'] && scripted) {
    throw new OptionError('--rokbot-single-host cannot be combined with --mock or --rokbot-scripted.');
  }
  const apiFormat = v['rokbot-api-format'] ?? 'openai';
  if (apiFormat !== 'openai' && apiFormat !== 'anthropic') throw new Error('Invalid API format');
  const rawExecutionMode = v['rokbot-execution-mode'] ?? v['rokbot-mode'];
  if (rawExecutionMode !== undefined && rawExecutionMode !== 'adaptive' && rawExecutionMode !== 'single') {
    throw new OptionError('--rokbot-execution-mode must be adaptive or single.');
  }
  const executionMode = rawExecutionMode;
  if (!scripted && v['rokbot-url'] && v['rokbot-api-format']) throw new Error('External Host controls its provider');
  const sharedBase = v['shared-base-url'];
  const sharedModel = v['shared-model'];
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
  const rokbotProviderBase = v['rokbot-provider-base-url'] ?? (sharedBase && !v['rokbot-url']
    ? sharedBase.replace(/\/+$/, '') + (new URL(sharedBase).pathname === '/' ? '/v1' : '') : undefined);
  function cli(name: Exclude<Runner, 'rokbot'>): RunnerOptions {
    return {
      mock, timeoutMs, model: sharedModel ?? v[`${name}-model`],
      baseUrl: v[`${name}-base-url`] ?? sharedBase, keyEnv: v[`${name}-key-env`] ?? sharedKey,
    };
  }
  const options: Record<Runner, RunnerOptions> = {
    codex: { ...cli('codex'), effort: v['codex-effort'] },
    claude: { ...cli('claude'), effort: v['claude-effort'], isolateConfig: Boolean(v['claude-base-url'] ?? sharedBase) },
    omp: cli('omp'), opencode: cli('opencode'),
    rokbot: scripted ? { mock: true, timeoutMs, ...(executionMode ? { executionMode } : {}), ...(v['rokbot-api-format'] ? { apiFormat } : {}) } : {
      mock: false, timeoutMs, apiFormat, ...(executionMode ? { executionMode } : {}),
      model: sharedModel ?? v['rokbot-model'], rokbotUrl: v['rokbot-url'],
      rokbotToken: token, singleHost: Boolean(v['rokbot-single-host']),
      providerBaseUrl: rokbotProviderBase, providerKeyEnv: v['rokbot-provider-key-env'] ?? sharedKey,
    },
  };
  return {
    help: v.help, strict: mock || v.strict, options, suite, concurrency,
    runners: select(v.runners ?? v.runner, runners), tasks: select(v.tasks ?? v.task, suites[suite]),
  };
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
  let rows: TaskResult[];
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
        sharedHost = await createSharedRokbotHost(
          rokbotOpts,
          config.tasks.length,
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
    const jobs = config.runners.flatMap(runner => config.tasks.map(task => async () => {
      const options = { ...config.options[runner], signal: controller.signal };
      const row = await runTask(
        runner, task, options,
        (ws, opts) => sharedHost ? sharedHost.createRunner(ws, opts) : createHost(ws, opts, sourceEnv),
        sourceEnv,
      );
      const elapsed = row.turns.reduce((n, t) => n + t.elapsedMs, 0);
      console.log([runner, row.backend, task, row.status, row.reason, elapsed + 'ms'].filter(Boolean).join(' '));
      return row;
    }));
    rows = await runJobs(jobs, config.concurrency, controller.signal);
    if (controller.signal.aborted) return controller.signal.reason as number;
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
  const report = buildReport(rows);
  const stem = writeReport(path.join(root, 'benchmarks/results'), report);
  for (const group of report.summary) console.log(group.name + '  ' + group.passed + '/' + group.tasks + ' passed');
  console.log('PARITY=' + report.parity);
  console.log(stem + '.md\n' + stem + '.json');
  const mismatch = config.runners.length > 1 && report.parity !== 'MATCH';
  return cleanupFailed || (config.strict && (mismatch || rows.some(row => row.status !== 'PASS'))) ? 1 : 0;
}
