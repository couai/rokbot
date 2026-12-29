import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TurnInput, TurnResult } from './types.js';

type Cli = 'codex' | 'claude';
type Json = Record<string, unknown>;

interface Capture {
  elapsedMs?: number;
  lineTimesMs?: number[];
  exitCode?: number | null;
  stderr?: string;
  timedOut?: boolean;
  unavailable?: boolean;
  truncated?: boolean;
}

function record(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
}

function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function usage(cli: Cli, u: Json) {
  const input = number(u.input_tokens);
  const cachedTokens = number(cli === 'claude' ? u.cache_read_input_tokens : u.cached_input_tokens);
  const cacheWriteTokens = number(cli === 'claude' ? u.cache_creation_input_tokens : u.cache_write_input_tokens);
  // Anthropic's input_tokens excludes both cache categories. Codex already includes them.
  const inputTokens = cli === 'claude' && input !== null
    ? input + (cachedTokens ?? 0) + (cacheWriteTokens ?? 0) : input;
  return { inputTokens, cachedTokens, cacheWriteTokens, outputTokens: number(u.output_tokens) };
}

const codexTools = new Set([
  'command_execution', 'file_change', 'mcp_tool_call', 'web_search', 'collab_tool_call', 'dynamic_tool_call', 'tool_call',
]);

/** Process one invocation, never echoing raw stderr, model text, commands or session IDs in diagnostics. */
export function parseCli(cli: Cli, stdout: string, capture: Capture = {}): TurnResult {
  const result: TurnResult = {
    status: 'PASS', text: '', transcript: stdout + '\n' + (capture.stderr ?? ''),
    elapsedMs: capture.elapsedMs ?? 0, firstProgressMs: null, toolCalls: 0,
    // The process boundary hides the CLI's actual network connection and headers.
    phase: 'connect', connectStartMs: null, headersReceivedMs: null, cliInitMs: null,
    firstEventMs: null, firstVisibleTextMs: null,
    duplicates: 0, steps: null, costUsd: null, ...usage(cli, {}),
  };
  const seenIds = new Set<string>();
  const signatures = new Set<string>();
  const assistantUsage = new Map<string, Json>();
  let progressed = false;
  let partialTool = false;
  let completed = false;
  let terminalUsage: Json | undefined;
  let errors = capture.stderr ?? '';
  function tool(id: unknown, name: unknown, args: unknown) {
    // The same call can appear in item.started, item.updated and item.completed.
    if (typeof id === 'string') {
      if (seenIds.has(id)) return;
      seenIds.add(id);
    }
    result.toolCalls++;
    if (args == null) return;
    const signature = JSON.stringify([name, args]);
    if (signatures.has(signature)) result.duplicates!++;
    signatures.add(signature);
  }
  for (const [index, line] of stdout.split('\n').entries()) {
    if (!line.trim()) continue;
    let event: Json;
    try { event = record(JSON.parse(line)); } catch { continue; }
    const ms = capture.lineTimesMs?.[index] ?? null;
    const modelEvent = (text?: unknown) => {
      if (result.phase === 'connect') {
        result.phase = 'stream';
        result.firstEventMs = ms;
      }
      if (result.phase === 'stream' && typeof text === 'string' && text.trim()) {
        result.phase = 'first_text';
        result.firstVisibleTextMs = ms;
      }
    };
    const progress = () => {
      if (!progressed) result.firstProgressMs = ms;
      progressed = true;
    };
    const session = cli === 'codex' ? event.thread_id : event.session_id;
    if (typeof session === 'string' && /^[\w][\w.-]{0,127}$/.test(session)) result.sessionId = session;
    if (event.type === 'error' || event.type === 'turn.failed') errors += '\n' + line;
    if (cli === 'codex') {
      if (event.type === 'thread.started') result.cliInitMs ??= ms;
      if (event.type === 'turn.completed') {
        terminalUsage = record(event.usage);
        completed = true;
      }
      if (event.type !== 'item.started' && event.type !== 'item.updated' && event.type !== 'item.completed') continue;
      const item = record(event.item);
      if (typeof item.type !== 'string') continue;
      modelEvent(item.type === 'agent_message' ? item.text : undefined);
      progress();
      if (item.type === 'agent_message' && typeof item.text === 'string') result.text = item.text;
      if (codexTools.has(item.type)) {
        tool(item.id, item.tool ?? item.type, item.command ?? item.arguments ?? item.changes ?? item.query);
      }
    } else {
      if (event.type === 'system' && event.subtype === 'init') {
        result.cliInitMs ??= ms;
        if (typeof event.model === 'string' && /^[\w.\-/:\[\]]{1,128}$/.test(event.model)) result.model = event.model;
      }
      if (event.type === 'stream_event') {
        // Partial messages carry timing only. Count tools and usage once, on the full message.
        const stream = record(event.event);
        if (stream.type === 'message_start') modelEvent();
        if (stream.type === 'content_block_start' || stream.type === 'content_block_delta') {
          const block = record(stream.content_block ?? stream.delta);
          if (block.type === 'tool_use' || block.type === 'input_json_delta') partialTool = true;
          modelEvent(block.type === 'text' || block.type === 'text_delta' ? block.text : undefined);
          progress();
        }
      }
      if (event.type === 'assistant') {
        if (event.error) { errors += '\n' + line; continue; }
        const message = record(event.message);
        modelEvent();
        if (message.usage) assistantUsage.set(String(message.id ?? index), record(message.usage));
        for (const raw of Array.isArray(message.content) ? message.content : []) {
          const block = record(raw);
          progress();
          if (block.type === 'text' && typeof block.text === 'string') {
            modelEvent(block.text);
            result.text = block.text;
          }
          if (block.type === 'tool_use') tool(block.id, block.name, block.input);
        }
      }
      if (event.type === 'result') {
        completed = !event.is_error && (!event.subtype || event.subtype === 'success');
        if (!completed) errors += '\n' + line;
        if (event.usage) terminalUsage = record(event.usage);
        result.costUsd = number(event.total_cost_usd);
        result.steps = number(event.num_turns);
        if (completed && typeof event.result === 'string') {
          result.text = event.result;
          modelEvent(result.text);
          progress();
        }
      }
    }
  }
  // Claude's result.usage already sums all assistant calls. Some streams end early
  // or omit it, in which case count only the last snapshot per assistant message.
  if (terminalUsage) Object.assign(result, usage(cli, terminalUsage));
  else if (assistantUsage.size) {
    const snapshots = Array.from(assistantUsage.values(), u => usage(cli, u));
    for (const key of ['inputTokens', 'cachedTokens', 'cacheWriteTokens', 'outputTokens'] as const) {
      if (snapshots.every(u => u[key] !== null)) result[key] = snapshots.reduce((n, u) => n + u[key]!, 0);
    }
  }
  if (capture.unavailable) {
    result.status = 'UNAVAILABLE';
    result.reason = 'CLI_UNAVAILABLE';
  } else if (capture.timedOut) {
    result.status = 'TIMEOUT';
    result.reason = result.phase === 'connect' ? 'AUTH_OR_RELAY_STALL'
      : result.phase === 'stream' && !result.toolCalls && !partialTool ? 'UPSTREAM_SLOW_TTFT' : 'TIMEOUT';
    result.phase = 'timeout';
  } else if (capture.truncated) {
    result.status = 'FAIL';
    result.reason = 'OUTPUT_LIMIT';
  } else if (!completed || (capture.exitCode !== undefined && capture.exitCode !== 0)) {
    const auth = /\b(?:401|403|unauthorized|forbidden)\b|authenticat|invalid.api.key|not.logged.in|login.required/i.test(errors);
    const backend = /\b(?:429|502|503|504|ECONNREFUSED|ENOTFOUND|ETIMEDOUT)\b|rate.limit|model.not.found/i.test(errors);
    result.status = auth || backend ? 'UNAVAILABLE' : 'FAIL';
    result.reason = auth ? 'AUTH_ERROR' : backend ? 'PROVIDER_UNAVAILABLE'
      : errors.trim() ? 'CLI_ERROR' : completed ? 'CLI_EXIT' : 'INCOMPLETE_STREAM';
  } else result.phase = 'done';
  result.ttftMs = result.firstVisibleTextMs;
  return result;
}

function mockCli(cli: Cli, input: TurnInput): TurnResult {
  const id = input.sessionId ?? 'mock-session';
  const text = input.solution!.text;
  const cached = input.turn ? 1024 : 0;
  const item = { id: 'item_1', type: 'command_execution', command: 'ls' };
  const events = cli === 'codex' ? [
    { type: 'thread.started', thread_id: id }, { type: 'turn.started' },
    { type: 'item.started', item: { ...item, status: 'in_progress' } },
    { type: 'item.completed', item: { ...item, status: 'completed', exit_code: 0 } },
    { type: 'item.completed', item: { type: 'agent_message', id: 'item_2', text } },
    { type: 'turn.completed', usage: { input_tokens: 1200 * (input.turn + 1), cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: 80 * (input.turn + 1) } },
  ] : [
    { type: 'system', subtype: 'init', session_id: id, model: 'mock-claude' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Glob', id: 'tool_1', input: { pattern: '*' } }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text }] } },
    { type: 'result', subtype: 'success', result: text, num_turns: 2,
      usage: { input_tokens: 96, cache_read_input_tokens: cached, cache_creation_input_tokens: 1024 - cached, output_tokens: 75 } },
  ];
  return parseCli(cli, events.map(e => JSON.stringify(e)).join('\n'), {
    elapsedMs: 50, lineTimesMs: events.map((_, i) => 5 * (i + 1)),
  });
}

function normalizeBaseUrl(raw: string, cli: Cli): string {
  const url = new URL(raw);
  const clean = raw.replace(/\/+$/, '');
  if (cli === 'claude') return url.pathname.replace(/\/+$/, '') === '/v1' ? url.origin : clean;
  return url.pathname === '/' || !url.pathname ? clean + '/v1' : clean;
}

function cliArgs(cli: Cli, input: TurnInput): string[] {
  const { options: { model, effort, baseUrl, keyEnv, isolateConfig }, sessionId, prompt, workspace } = input;
  const persist = workspace.prompts.length > 1;
  if (cli === 'codex') {
    const args = ['exec', '--sandbox', 'workspace-write'];
    if (sessionId) args.push('resume');
    args.push('--skip-git-repo-check', '--json');
    if (!persist) args.push('--ephemeral');
    if (baseUrl && keyEnv) {
      const apiBase = normalizeBaseUrl(baseUrl, 'codex');
      args.push('-c', 'model_provider="bench"');
      args.push(
        '-c',
        `model_providers.bench={name="bench",base_url=${JSON.stringify(apiBase)},env_key="CODEX_BENCH_KEY",wire_api="responses"}`,
      );
    }
    if (model) args.push('-m', model);
    if (effort) args.push('-c', 'model_reasoning_effort=' + JSON.stringify(effort));
    if (sessionId) args.push(sessionId);
    return [...args, prompt];
  }
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--safe-mode', '--strict-mcp-config',
    '--tools', 'Read,Write,Edit,Glob,Grep,Bash', '--permission-mode', 'acceptEdits',
    '--allowedTools', 'Bash(node --test)', '--permission-prompts', 'none'];
  if (isolateConfig || (baseUrl && keyEnv)) args.push('--setting-sources', '');
  if (!persist) args.push('--no-session-persistence');
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (sessionId) args.push('--resume', sessionId);
  return [...args, prompt];
}

// Let each installed CLI manage its native login unless an explicit shared/custom
// endpoint + keyEnv is passed. Never echo or persist credential values.
function cliEnvironment(cli: Cli, input: TurnInput, isolatedHome?: string): NodeJS.ProcessEnv {
  const { baseUrl, keyEnv, model, timeoutMs } = input.options;
  const useCustom = Boolean(baseUrl && keyEnv);
  const names = [
    'PATH', 'USERPROFILE', 'USER', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL',
    'SystemRoot', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME',
    ...(useCustom ? [] : ['HOME']),
    ...(cli === 'codex'
      ? (useCustom ? [] : ['CODEX_HOME', 'OPENAI_BASE_URL'])
      : (useCustom ? [] : ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL'])),
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const name of names) if (process.env[name] !== undefined) env[name] = process.env[name];
  if (useCustom && baseUrl && keyEnv) {
    const key = process.env[keyEnv];
    if (isolatedHome) {
      env.HOME = isolatedHome;
      env.USERPROFILE = isolatedHome;
    }
    if (cli === 'codex') {
      if (key) env.CODEX_BENCH_KEY = key;
    } else {
      env.ANTHROPIC_BASE_URL = normalizeBaseUrl(baseUrl, 'claude');
      if (key) env.ANTHROPIC_API_KEY = key;
      if (model) {
        env.ANTHROPIC_MODEL = model;
        env.ANTHROPIC_SMALL_FAST_MODEL = model;
      }
      env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
      env.API_TIMEOUT_MS = String(Math.max(1_000, timeoutMs));
    }
  }
  return env;
}

function invoke(cli: Cli, input: TurnInput): Promise<TurnResult> {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const useCustom = Boolean(input.options.baseUrl && input.options.keyEnv);
  const persistClaude = cli === 'claude' && input.workspace.prompts.length > 1;
  const isolatedHome = useCustom && (cli === 'claude' || input.options.isolateConfig) && !persistClaude
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cli-home-'))
    : useCustom && persistClaude
      ? path.join(path.dirname(input.workspace.dir), '.rokbot-claude-home')
      : undefined;
  if (isolatedHome) fs.mkdirSync(isolatedHome, { recursive: true });
  const cleanupHome = () => {
    if (isolatedHome && !persistClaude) {
      try { fs.rmSync(isolatedHome, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  };
  return new Promise(resolve => {
    const grouped = process.platform !== 'win32';
    const child = spawn(cli, cliArgs(cli, input), {
      cwd: input.workspace.dir, env: cliEnvironment(cli, input, isolatedHome),
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: grouped,
    });
    const capture: Capture = { lineTimesMs: [], stderr: '' };
    let stdout = '';
    let bytes = 0;
    function stop() {
      if (!child.pid) return;
      try {
        if (grouped) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { /* exited during cancellation */ }
      child.stdout.destroy();
      child.stderr.destroy();
    }
    const timer = setTimeout(() => { capture.timedOut = true; stop(); }, input.options.timeoutMs);
    // Bound malformed/verbose streams and fail closed if an audit transcript is incomplete.
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 16 * 1024 * 1024) { capture.truncated = true; stop(); return; }
        if (stream === child.stderr) { capture.stderr += chunk; return; }
        stdout += chunk;
        const ms = elapsed();
        for (let i = chunk.indexOf('\n'); i >= 0; i = chunk.indexOf('\n', i + 1)) {
          if (capture.lineTimesMs!.length === 100_000) { capture.truncated = true; stop(); return; }
          capture.lineTimesMs!.push(ms);
        }
      });
    }
    child.on('error', () => { capture.unavailable = true; });
    child.on('close', exitCode => {
      clearTimeout(timer);
      capture.lineTimesMs!.push(elapsed());
      cleanupHome();
      resolve(parseCli(cli, stdout, { ...capture, exitCode, elapsedMs: elapsed() }));
    });
  });
}

export async function runCli(cli: Cli, input: TurnInput): Promise<TurnResult> {
  if (input.turn && !input.sessionId) {
    return { ...parseCli(cli, ''), reason: 'MISSING_SESSION' };
  }
  const result = input.options.mock ? mockCli(cli, input) : await invoke(cli, input);
  if (result.status === 'PASS' && input.sessionId && input.sessionId !== result.sessionId) {
    result.status = 'FAIL';
    result.reason = 'SESSION_MISMATCH';
  }
  return result;
}
