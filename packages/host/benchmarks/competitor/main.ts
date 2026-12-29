import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildReport, writeReport } from './report.js';
import { runTask, type HostRunner } from './runner.js';
import { runners, taskIds, type Runner, type RunnerOptions, type TaskResult, type Workspace } from './types.js';

const help = `pnpm bench:competitor [options]
  --mock                         Script all runners (offline, no provider credentials)
  --runners rokbot,codex,claude  Select runners (default all, CLIs run live unless --mock)
  --tasks <id,...>               Select tasks (default all)
  --timeout-ms 90000             Runner time budget per task, shared between turns
  --codex-model <id>            --codex-effort <level>
  --claude-model <id>           --claude-effort <level>
  --shared-model <id>            Run all selected harnesses on the exact same model ID
  --shared-base-url <url>        Shared compatible endpoint (derives /v1 for Codex/RokBot, origin for Claude)
  --shared-key-env <NAME>        Env var name holding the shared API key (never printed or saved)
  --claude-base-url <url>        --claude-key-env <NAME>
  --codex-base-url <url>         --codex-key-env <NAME>
  --rokbot-scripted              Script RokBot only (selected CLIs still run live)
  --rokbot-url <url>             Dedicated Host on the same filesystem
  --rokbot-token env:NAME        Host device credential (prefer an environment reference)
  --rokbot-model <id>            Host profile/model or local provider model
  --rokbot-provider-base-url <url> --rokbot-provider-key-env <NAME>
                                 Isolated local Host with an OpenAI-compatible provider
  --strict                       Exit 1 on any non-pass (automatic for --mock)

Task IDs
  ${taskIds.join('\n  ')}
`;

function select<T extends string>(value: string | undefined, all: readonly T[]): T[] {
  const selected = value === undefined ? [...all] : value.split(',').map(v => v.trim());
  if (!selected.every(v => all.includes(v as T))) throw new Error('Unknown selection');
  return [...new Set(selected)] as T[];
}

export function parseOptions(args: string[]) {
  const { values: v } = parseArgs({
    args, options: {
      help: { type: 'boolean', short: 'h' }, mock: { type: 'boolean' }, strict: { type: 'boolean' },
      runners: { type: 'string' }, tasks: { type: 'string' }, 'timeout-ms': { type: 'string' },
      runner: { type: 'string' }, task: { type: 'string' },
      'codex-model': { type: 'string' }, 'codex-effort': { type: 'string' },
      'claude-model': { type: 'string' }, 'claude-effort': { type: 'string' },
      'shared-model': { type: 'string' }, 'shared-base-url': { type: 'string' }, 'shared-key-env': { type: 'string' },
      'claude-base-url': { type: 'string' }, 'claude-key-env': { type: 'string' },
      'codex-base-url': { type: 'string' }, 'codex-key-env': { type: 'string' },
      'rokbot-scripted': { type: 'boolean' }, 'rokbot-url': { type: 'string' },
      'rokbot-model': { type: 'string' }, 'rokbot-token': { type: 'string' },
      'rokbot-provider-base-url': { type: 'string' }, 'rokbot-provider-key-env': { type: 'string' },
    },
  });
  const timeoutMs = Number(v['timeout-ms'] ?? 90_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new Error('Bad deadline');
  const mock = v.mock ?? false;
  const scripted = mock || !!v['rokbot-scripted'];
  const token = v['rokbot-token'];
  const key = v['rokbot-provider-key-env'];
  const sharedKey = v['shared-key-env'];
  const claudeKey = v['claude-key-env'] ?? sharedKey;
  const codexKey = v['codex-key-env'] ?? sharedKey;
  for (const name of [key, sharedKey, claudeKey, codexKey, token?.startsWith('env:') ? token.slice(4) : undefined]) {
    if (name !== undefined && !/^[A-Za-z_][A-Za-z_0-9]*$/.test(name)) throw new Error('Bad environment name');
  }
  if (v['rokbot-url'] && v['rokbot-provider-base-url']) throw new Error('Conflicting Host modes');
  const sharedBase = v['shared-base-url'];
  const rokbotProviderBase = v['rokbot-provider-base-url'] ?? (sharedBase && !v['rokbot-url'] ? sharedBase.replace(/\/+$/, '') + (new URL(sharedBase).pathname === '/' ? '/v1' : '') : undefined);
  for (const endpoint of [v['rokbot-url'], rokbotProviderBase, sharedBase, v['claude-base-url'], v['codex-base-url']]) {
    if (!endpoint) continue;
    const url = new URL(endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('Invalid endpoint');
    }
  }
  const sharedModel = v['shared-model'];
  const options: Record<Runner, RunnerOptions> = {
    codex: {
      mock, timeoutMs, model: sharedModel ?? v['codex-model'], effort: v['codex-effort'],
      baseUrl: v['codex-base-url'] ?? sharedBase, keyEnv: codexKey,
    },
    claude: {
      mock, timeoutMs, model: sharedModel ?? v['claude-model'], effort: v['claude-effort'],
      baseUrl: v['claude-base-url'] ?? sharedBase, keyEnv: claudeKey, isolateConfig: Boolean(v['claude-base-url'] ?? sharedBase),
    },
    rokbot: scripted ? { mock: true, timeoutMs } : {
      mock: false, timeoutMs, model: sharedModel ?? v['rokbot-model'], rokbotUrl: v['rokbot-url'],
      rokbotToken: token, providerBaseUrl: rokbotProviderBase, providerKeyEnv: key ?? sharedKey,
    },
  };
  return {
    help: v.help, strict: mock || v.strict, options,
    runners: select(v.runners ?? v.runner, runners), tasks: select(v.tasks ?? v.task, taskIds),
  };
}

async function createHost(ws: Workspace, options: RunnerOptions, env: NodeJS.ProcessEnv): Promise<HostRunner> {
  const { createRokbotRunner } = await import('./rokbot.js');
  const token = options.rokbotToken;
  return createRokbotRunner(ws, {
    ...options, rokbotToken: token?.startsWith('env:') ? env[token.slice(4)] : token,
  }, name => env[name]);
}

export async function main(root: string, scratch: string, args: string[]) {
  let config: ReturnType<typeof parseOptions>;
  try {
    config = parseOptions(args);
  } catch {
    console.error('Invalid competitor benchmark options. See --help.');
    return 2;
  }
  if (config.help) {
    console.log(help);
    return 0;
  }
  const rows: TaskResult[] = [];
  for (const runner of config.runners) {
    const options = config.options[runner];
    const original = process.env;
    const overrides = { HOME: scratch, USERPROFILE: scratch, TMPDIR: scratch, TMP: scratch, TEMP: scratch };
    const restore = new Map<string, string | undefined>();
    try {
      if (runner === 'rokbot' && !options.rokbotUrl) {
        // No inherited model routes, user profile, telemetry or unrelated credentials.
        // os.homedir() and os.tmpdir() also consult the native environment.
        for (const [key, value] of Object.entries(overrides)) {
          restore.set(key, original[key]);
          original[key] = value;
        }
        process.env = { ...overrides, PATH: original.PATH, ROKBOT_DATA_DIR: scratch, ROKBOT_DEMO_LLM: '0', ROKBOT_DISABLE_MODELS_DEV_SYNC: '1' };
      }
      for (const task of config.tasks) {
        const row = await runTask(runner, task, options, (ws, opts) => createHost(ws, opts, original));
        rows.push(row);
        const elapsed = row.turns.reduce((n, t) => n + t.elapsedMs, 0);
        console.log([runner, row.backend, task, row.status, row.reason, elapsed + 'ms'].filter(Boolean).join(' '));
      }
    } finally {
      process.env = original;
      for (const [key, value] of restore) {
        if (value === undefined) delete original[key];
        else original[key] = value;
      }
    }
  }
  const report = buildReport(rows);
  const stem = writeReport(path.join(root, 'benchmarks/results'), report);
  for (const group of report.summary) console.log(group.name + '  ' + group.passed + '/' + group.tasks + ' passed');
  console.log(stem + '.md\n' + stem + '.json');
  return config.strict && rows.some(row => row.status !== 'PASS') ? 1 : 0;
}
