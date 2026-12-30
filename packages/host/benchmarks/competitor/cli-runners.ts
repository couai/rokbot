import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { containsSensitiveCredential } from '../../src/kernel/engine/memory-guard.js';
import { canonicalJsonStringify } from '../../src/kernel/providers/canonical-json.js';
import { hitRate } from './report.js';
import type { Runner, TurnInput, TurnResult, UsageCounters } from './types.js';
import { count, reasoningCount } from './usage.js';

type Cli = Exclude<Runner, 'rokbot'>;
type Json = Record<string, unknown>;

interface Capture {
  elapsedMs?: number;
  lineTimesMs?: number[];
  exitCode?: number | null;
  stderr?: string;
  timedOut?: boolean;
  aborted?: boolean;
  unavailable?: boolean;
  truncated?: boolean;
}

function record(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
}

function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function usage(cli: 'claude' | 'codex', u: Json) {
  const input = number(u.input_tokens);
  const cachedTokens = number(cli === 'claude' ? u.cache_read_input_tokens : u.cached_input_tokens);
  const cacheWriteTokens = number(cli === 'claude' ? u.cache_creation_input_tokens : u.cache_write_input_tokens);
  // Anthropic's input_tokens excludes both cache categories. Codex already includes them.
  const inputTokens = cli === 'claude' && input !== null
    ? input + (cachedTokens ?? 0) + (cacheWriteTokens ?? 0) : input;
  return { inputTokens, cachedTokens, cacheWriteTokens, outputTokens: number(u.output_tokens), reasoningTokens: reasoningCount(u) };
}

// These two CLIs emit per-step counters, excluding both cache categories from input.
// Preserve an unknown counter if even one step omits it. Zero cost from a relay
// means no pricing information, whereas an explicit zero token count is meaningful.
function addStep(result: TurnResult, cli: 'omp' | 'opencode', u: Json, cost: unknown) {
  const cache = record(u.cache);
  const input = count(u.input);
  const cachedTokens = count(cli === 'omp' ? u.cacheRead : cache.read);
  const cacheWriteTokens = count(cli === 'omp' ? u.cacheWrite : cache.write);
  const counters = {
    inputTokens: input == null ? null : input + (cachedTokens ?? 0) + (cacheWriteTokens ?? 0),
    cachedTokens, cacheWriteTokens, outputTokens: count(u.output),
    reasoningTokens: count(cli === 'omp' ? u.reasoningTokens : u.reasoning),
  };
  for (const key of Object.keys(counters) as (keyof UsageCounters)[]) {
    const previous = result.steps ? result[key] : 0;
    const value = counters[key];
    result[key] = previous == null || value == null ? null : previous + value;
  }
  if (result.steps === 0) {
    result.step0InputTokens = counters.inputTokens;
    result.step0CachedTokens = counters.cachedTokens;
    result.step0CacheWriteTokens = counters.cacheWriteTokens;
    result.step0CacheHitPct = hitRate(counters.inputTokens, counters.cachedTokens);
  } else {
    const prevIn = result.steps === 1 ? 0 : result.followupInputTokens;
    const prevCached = result.steps === 1 ? 0 : result.followupCachedTokens;
    result.followupInputTokens = prevIn == null || counters.inputTokens == null ? null : prevIn + counters.inputTokens;
    result.followupCachedTokens = prevCached == null || counters.cachedTokens == null ? null : prevCached + counters.cachedTokens;
    result.followupCacheHitPct = hitRate(result.followupInputTokens, result.followupCachedTokens);
  }
  const amount = number(cost);
  if (amount) result.costUsd = (result.costUsd ?? 0) + amount;
  result.steps = (result.steps ?? 0) + 1;
}

function modelId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\w.\-/:\[\]]{1,128}$/.test(value) && !containsSensitiveCredential(value)
    ? value : undefined;
}

const codexTools = new Set([
  'command_execution', 'file_change', 'mcp_tool_call', 'web_search', 'collab_tool_call', 'dynamic_tool_call', 'tool_call',
]);

/** Process one invocation, never echoing raw stderr, model text, commands or session IDs in diagnostics. */
export function parseCli(cli: Cli, stdout: string, capture: Capture = {}): TurnResult {
  const result: TurnResult = {
    apiFormat: cli === 'claude' ? 'anthropic' : cli === 'codex' ? 'openai-responses' : 'openai',
    status: 'PASS', text: '', transcript: stdout + '\n' + (capture.stderr ?? ''),
    elapsedMs: capture.elapsedMs ?? 0, firstProgressMs: null, toolCalls: 0,
    // The process boundary hides the CLI's actual network connection and headers.
    phase: 'connect', connectStartMs: null, headersReceivedMs: null, cliInitMs: null,
    firstEventMs: null, firstProtocolEventMs: null, postInitFirstMs: null, firstToolMs: null, firstVisibleTextMs: null,
    duplicates: 0, toolDuplicates: 0, steps: cli === 'omp' || cli === 'opencode' ? 0 : null, costUsd: null,
    inputTokens: null, cachedTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null,
    step0InputTokens: null, step0CachedTokens: null, step0CacheWriteTokens: null, step0CacheHitPct: null,
    followupInputTokens: null, followupCachedTokens: null, followupCacheHitPct: null,
  };
  const seenIds = new Set<string>();
  const signatures = new Set<string>();
  const assistantUsage = new Map<string, Json | null>();
  let activeClaudeMessageKey: string | null = null;
  let pendingClaudeStreamKey: string | null = null;
  let claudeStreamIndex = 0;
  let progressed = false;
  let partialTool = false;
  let completed = false;
  let terminalUsage: Json | undefined;
  let errors = capture.stderr ?? '';
  function mergeUsagePatch(prev: Json | null | undefined, patch: Json): Json {
    const merged: Json = prev ? { ...prev } : {};
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined && value !== null) merged[key] = value;
    }
    return merged;
  }
  function tool(id: unknown, name: unknown, args: unknown, ms: number | null) {
    result.firstToolMs ??= ms;
    // The same call can appear in item.started, item.updated and item.completed.
    if (typeof id === 'string') {
      if (seenIds.has(id)) return;
      seenIds.add(id);
    }
    result.toolCalls++;
    if (args == null) return;
    const signature = canonicalJsonStringify([name, args]);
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
    const session = cli === 'codex' ? event.thread_id : cli === 'claude' ? event.session_id
      : cli === 'opencode' ? event.sessionID : event.type === 'session' ? event.id : undefined;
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
      if (item.type === 'error') errors += '\n' + line;
      if (item.type === 'reasoning' || item.type === 'agent_message' || codexTools.has(item.type)) {
        modelEvent(item.type === 'agent_message' ? item.text : undefined);
        progress();
      }
      if (item.type === 'agent_message' && typeof item.text === 'string') result.text = item.text;
      if (codexTools.has(item.type)) {
        tool(item.id, item.tool ?? item.type, item.command ?? item.arguments ?? item.changes ?? item.query, ms);
      }
    } else if (cli === 'claude') {
      if (event.type === 'system' && event.subtype === 'init') {
        result.cliInitMs ??= ms;
        result.model = modelId(event.model);
      }
      if (event.type === 'stream_event') {
        // Partial messages carry timing and step usage deltas; count tools once on the full message.
        const stream = record(event.event);
        if (stream.type === 'message_start') {
          modelEvent();
          pendingClaudeStreamKey = null;
          const msg = record(stream.message);
          const msgId = typeof msg.id === 'string' && msg.id ? msg.id : null;
          const msgUsage = stream.message && typeof stream.message === 'object' &&
            msg.usage && typeof msg.usage === 'object' && !Array.isArray(msg.usage)
            ? record(msg.usage) : null;
          if (msgId || msgUsage) {
            const key = msgId ?? ('stream:' + (++claudeStreamIndex));
            activeClaudeMessageKey = key;
            if (msgUsage) {
              assistantUsage.set(key, mergeUsagePatch(assistantUsage.get(key), msgUsage));
            } else if (!assistantUsage.has(key)) {
              assistantUsage.set(key, null);
            }
          } else {
            activeClaudeMessageKey = null;
          }
        }
        if (stream.type === 'message_delta' && stream.usage && typeof stream.usage === 'object' && !Array.isArray(stream.usage)) {
          if (!activeClaudeMessageKey) activeClaudeMessageKey = 'stream:' + (++claudeStreamIndex);
          assistantUsage.set(activeClaudeMessageKey, mergeUsagePatch(assistantUsage.get(activeClaudeMessageKey), record(stream.usage)));
        }
        if (stream.type === 'message_stop') {
          pendingClaudeStreamKey = activeClaudeMessageKey;
          activeClaudeMessageKey = null;
        }
        if (stream.type === 'content_block_start' || stream.type === 'content_block_delta') {
          const block = record(stream.content_block ?? stream.delta);
          if (block.type === 'tool_use' || block.type === 'input_json_delta') {
            partialTool = true;
            result.firstToolMs ??= ms;
          }
          modelEvent(block.type === 'text' || block.type === 'text_delta' ? block.text : undefined);
          progress();
        }
      }
      if (event.type === 'assistant') {
        if (event.error) { errors += '\n' + line; continue; }
        const message = record(event.message);
        modelEvent();
        const hasId = typeof message.id === 'string' && message.id.length > 0;
        const streamKey = activeClaudeMessageKey ?? pendingClaudeStreamKey;
        pendingClaudeStreamKey = null;
        const key = hasId ? String(message.id) : (streamKey ?? String(index));
        if (hasId && streamKey?.startsWith('stream:') && !assistantUsage.has(key)) {
          const existing = assistantUsage.get(streamKey) ?? null;
          assistantUsage.delete(streamKey);
          assistantUsage.set(key, existing);
          if (activeClaudeMessageKey === streamKey) activeClaudeMessageKey = key;
        }
        const msgUsage = message.usage && typeof message.usage === 'object' && !Array.isArray(message.usage)
          ? record(message.usage) : null;
        if (!assistantUsage.has(key) || assistantUsage.get(key) === null) {
          assistantUsage.set(key, msgUsage ? mergeUsagePatch(null, msgUsage) : null);
        }
        for (const raw of Array.isArray(message.content) ? message.content : []) {
          const block = record(raw);
          progress();
          if (block.type === 'text' && typeof block.text === 'string') {
            modelEvent(block.text);
            result.text = block.text;
          }
          if (block.type === 'tool_use') tool(block.id, block.name, block.input, ms);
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
    } else if (cli === 'omp') {
      if (event.type === 'session') result.cliInitMs ??= ms;
      if (event.type === 'turn_start' || event.type === 'error') completed = false;
      if (event.type !== 'message_update' && event.type !== 'message_end' && event.type !== 'turn_end') continue;
      const message = record(event.message);
      if (message.role && message.role !== 'assistant') continue;
      // Updates and message_end are timing evidence only. turn_end is the sole
      // authoritative snapshot, even if agent_end replays the entire conversation.
      const end = event.type === 'turn_end';
      const text: string[] = [];
      const delta = record(event.assistantMessageEvent);
      if (delta.type === 'text_delta' || delta.type === 'thinking_delta' || delta.type === 'toolcall_delta') {
        if (delta.type === 'toolcall_delta') {
          partialTool = true;
          result.firstToolMs ??= ms;
        }
        modelEvent(delta.type === 'text_delta' ? delta.delta : undefined);
        progress();
      }
      for (const raw of Array.isArray(message.content) ? message.content : []) {
        const block = record(raw);
        if (block.type !== 'toolCall' && block.type !== 'thinking' && block.type !== 'text') continue;
        modelEvent(block.type === 'text' ? block.text : undefined);
        progress();
        if (block.type === 'toolCall') {
          partialTool = true;
          result.firstToolMs ??= ms;
          if (end) tool(block.id, block.name, block.arguments, ms);
        }
        if (end && block.type === 'text' && typeof block.text === 'string') text.push(block.text);
      }
      if (!end) continue;
      const u = record(message.usage);
      addStep(result, cli, u, record(u.cost).total ?? u.cost);
      if (text.length) result.text = text.join('');
      if (message.model) result.model = modelId(message.model);
      const failed = message.stopReason === 'error' || message.stopReason === 'aborted' || !!message.errorMessage;
      if (failed) errors += '\n' + line;
      completed = !failed && message.stopReason !== 'toolUse';
    } else {
      const part = record(event.part);
      if (event.type === 'step_start') { result.cliInitMs ??= ms; completed = false; }
      if (event.type === 'tool_use' || event.type === 'text') {
        modelEvent(event.type === 'text' ? part.text : undefined);
        progress();
        if (event.type === 'tool_use') tool(part.callID ?? part.id, part.tool, record(part.state).input, ms);
        else if (typeof part.text === 'string' && part.text.trim()) result.text = part.text;
      }
      if (event.type === 'step_finish') {
        addStep(result, cli, record(part.tokens), part.cost);
        completed = part.reason !== 'tool-calls' && part.reason !== 'error';
      }
      if (event.type === 'error') completed = false;
    }
  }
  // Claude's result.usage sums assistant calls but can omit individual
  // counters. Fill gaps only from complete, deduplicated message snapshots.
  if (terminalUsage && (cli === 'claude' || cli === 'codex')) Object.assign(result, usage(cli, terminalUsage));
  if (assistantUsage.size) {
    const snapshots = Array.from(assistantUsage.values(), u => u ? usage('claude', u) : null);
    const first = snapshots[0] ?? null;
    result.step0InputTokens = first?.inputTokens ?? null;
    result.step0CachedTokens = first?.cachedTokens ?? null;
    result.step0CacheWriteTokens = first?.cacheWriteTokens ?? null;
    result.step0CacheHitPct = hitRate(result.step0InputTokens, result.step0CachedTokens);
    if (snapshots.length > 1) {
      const rest = snapshots.slice(1);
      result.followupInputTokens = rest.every(u => u !== null && u.inputTokens !== null)
        ? rest.reduce((n, u) => n + u!.inputTokens!, 0) : null;
      result.followupCachedTokens = rest.every(u => u !== null && u.cachedTokens !== null)
        ? rest.reduce((n, u) => n + u!.cachedTokens!, 0) : null;
      result.followupCacheHitPct = hitRate(result.followupInputTokens, result.followupCachedTokens);
    }
    for (const key of ['inputTokens', 'cachedTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens'] as const) {
      if (result[key] == null && snapshots.every(u => u !== null && u[key] !== null)) {
        result[key] = snapshots.reduce((n, u) => n + u![key]!, 0);
      }
    }
  }
  if (capture.unavailable) {
    result.status = 'UNAVAILABLE';
    result.reason = 'CLI_UNAVAILABLE';
  } else if (capture.aborted || capture.timedOut) {
    result.status = 'TIMEOUT';
    result.reason = capture.aborted ? 'ABORTED' : result.phase === 'connect' ? 'AUTH_OR_RELAY_STALL'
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
  result.postInitFirstMs = result.firstEventMs != null && result.cliInitMs != null
    ? Math.max(0, result.firstEventMs - result.cliInitMs) : null;
  result.toolDuplicates = result.duplicates;
  return result;
}

function mockEvents(cli: Cli, input: TurnInput): object[] {
  const id = input.sessionId ?? 'mock-session';
  const text = input.solution!.text;
  const cached = input.turn ? 1024 : 0;
  if (cli === 'omp') {
    const message = {
      role: 'assistant', content: [{ type: 'toolCall', id: 'read1', name: 'read', arguments: { path: '.' } }],
      usage: { input: 80, cacheRead: cached, cacheWrite: 1024 - cached, output: 10, reasoningTokens: 0, cost: { total: 0 } },
    };
    const reply = { role: 'assistant', content: [{ type: 'text', text }],
      usage: { input: 16, cacheRead: 0, cacheWrite: 0, output: 65, reasoningTokens: 0 } };
    return [
      { type: 'session', id }, { type: 'message_end', message }, { type: 'turn_end', message },
      { type: 'message_update', message: reply }, { type: 'turn_end', message: reply },
      { type: 'agent_end', messages: [message, reply] },
    ];
  }
  if (cli === 'opencode') {
    return [
      { type: 'step_start' },
      { type: 'tool_use', part: { tool: 'read', callID: 'read1', state: { input: { path: '.' } } } },
      { type: 'step_finish', part: { reason: 'tool-calls', cost: 0,
        tokens: { input: 80, cache: { read: cached, write: 1024 - cached }, output: 10, reasoning: 0 } } },
      { type: 'step_start' }, { type: 'text', part: { text } },
      { type: 'step_finish', part: { reason: 'stop', cost: 0,
        tokens: { input: 16, cache: { read: 0, write: 0 }, output: 65, reasoning: 0 } } },
    ].map(event => ({ ...event, sessionID: id }));
  }
  if (cli === 'codex') {
    const item = { id: 'item_1', type: 'command_execution', command: 'ls' };
    return [
      { type: 'thread.started', thread_id: id }, { type: 'turn.started' },
      { type: 'item.started', item: { ...item, status: 'in_progress' } },
      { type: 'item.completed', item: { ...item, status: 'completed', exit_code: 0 } },
      { type: 'item.completed', item: { type: 'agent_message', id: 'item_2', text } },
      { type: 'turn.completed', usage: { input_tokens: 1200 * (input.turn + 1), cached_input_tokens: 1024 * input.turn,
        cache_write_input_tokens: 0, output_tokens: 80 * (input.turn + 1), reasoning_output_tokens: 12 * (input.turn + 1) } },
    ];
  }
  return [
    { type: 'system', subtype: 'init', session_id: id, model: 'mock-claude' },
    { type: 'assistant', message: { id: 'msg_0', content: [{ type: 'tool_use', name: 'Glob', id: 'tool_1', input: { pattern: '*' } }],
      usage: { input_tokens: 80, cache_read_input_tokens: cached, cache_creation_input_tokens: 1024 - cached, output_tokens: 10, reasoning_tokens: 0 } } },
    { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'text', text }],
      usage: { input_tokens: 16, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 65, reasoning_tokens: 0 } } },
    { type: 'result', subtype: 'success', result: text, num_turns: 2,
      usage: { input_tokens: 96, cache_read_input_tokens: cached, cache_creation_input_tokens: 1024 - cached,
        output_tokens: 75, reasoning_tokens: 0 } },
  ];
}

function mockCli(cli: Cli, input: TurnInput): TurnResult {
  const events = mockEvents(cli, input);
  return parseCli(cli, events.map(e => JSON.stringify(e)).join('\n'), {
    elapsedMs: 50, lineTimesMs: events.map((_, i) => 5 * (i + 1)),
  });
}

function normalizeBaseUrl(raw: string, cli: Cli): string {
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      containsSensitiveCredential(raw)) throw new Error('INVALID_CLI_ENDPOINT');
  const clean = raw.replace(/\/+$/, '');
  if (cli === 'claude') return url.pathname.replace(/\/+$/, '') === '/v1' ? url.origin : clean;
  return url.pathname === '/' || !url.pathname ? clean + '/v1' : clean;
}

export function cliArgs(cli: Cli, input: TurnInput): string[] {
  const { options: { model, effort, baseUrl, keyEnv, isolateConfig, readOnly }, sessionId, prompt, workspace } = input;
  const persist = workspace.prompts.length > 1;
  if (cli === 'omp' || cli === 'opencode') {
    const args = cli === 'omp'
      ? ['-p', '--mode', 'json', '--no-extensions', '--no-skills', '--no-rules', '--no-context-files', '--no-title',
        '--model', 'bench/' + model, '--cwd', workspace.dir]
      : readOnly
        ? ['run', '--pure', '--format', 'json', '--dir', workspace.dir, '--model', 'bench/' + model]
        : ['run', '--pure', '--format', 'json', '--auto', '--dir', workspace.dir, '--model', 'bench/' + model];
    if (sessionId) args.push(cli === 'omp' ? '--resume' : '--session', sessionId);
    return [...args, prompt];
  }
  if (cli === 'codex') {
    const args = ['exec', '--sandbox', readOnly ? 'read-only' : 'workspace-write'];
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
    '--tools', readOnly ? 'Read,Glob,Grep' : 'Read,Write,Edit,Glob,Grep,Bash'];
  if (!readOnly) args.push('--permission-mode', 'acceptEdits', '--allowedTools', 'Bash(node --test)');
  args.push('--permission-prompts', 'none');
  if (isolateConfig || (baseUrl && keyEnv)) args.push('--setting-sources', '');
  if (!persist) args.push('--no-session-persistence');
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (sessionId) args.push('--resume', sessionId);
  return [...args, prompt];
}

// A workspace owns its sibling CLI home, including sessions, until the task's
// finally block. No config writer receives the environment or credential value.
function writeProviderConfig(cli: 'omp' | 'opencode', dir: string, url: string, model: string, keyEnv: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  function write(name: string, contents: string) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, contents, { flag: 'wx', mode: 0o600 });
  }
  if (cli === 'omp') {
    write('models.yml', [
      'providers:', '  bench:', '    baseUrl: ' + JSON.stringify(url), '    api: openai-completions',
      '    apiKey: ' + keyEnv, '    models:', '      - id: ' + JSON.stringify(model), '        contextWindow: 128000', '',
    ].join('\n'));
    write('config.yml', 'modelRoles:\n  default: bench/' + model + '\n');
  } else {
    write('opencode.json', JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      provider: { bench: {
        npm: '@ai-sdk/openai-compatible', name: 'Bench',
        options: { baseURL: url, apiKey: '{env:' + keyEnv + '}' },
        models: { [model]: { name: model, limit: { context: 128000, output: 16384 } } },
      } },
      model: 'bench/' + model,
    }, null, 2) + '\n');
  }
}

export function prepareCliEnvironment(cli: Cli, input: TurnInput, sourceEnv = process.env): NodeJS.ProcessEnv {
  const { baseUrl, keyEnv, model, timeoutMs } = input.options;
  const names = ['PATH', 'USER', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SystemRoot', 'PATHEXT'];
  if (!baseUrl || !keyEnv) {
    // Retain native login support for the original two CLIs only.
    if (cli === 'omp' || cli === 'opencode') throw new Error('CLI_NOT_CONFIGURED');
    names.push('HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME');
    if (cli === 'codex') names.push('CODEX_HOME', 'OPENAI_BASE_URL');
    else names.push('CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL');
  }
  const env: NodeJS.ProcessEnv = {};
  for (const name of names) if (sourceEnv[name] !== undefined) env[name] = sourceEnv[name];
  if (!baseUrl || !keyEnv) return env;

  const key = sourceEnv[keyEnv];
  if (!key) throw new Error('CLI_KEY_MISSING');
  if ([model, baseUrl, input.options.effort, input.sessionId, keyEnv].some(value => value?.includes(key))) {
    throw new Error('INVALID_CLI_METADATA');
  }
  const home = path.join(path.dirname(input.workspace.dir), '.rokbot-' + cli + '-home');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  env.HOME = env.USERPROFILE = home;
  env.XDG_CONFIG_HOME = path.join(home, '.config');
  env.XDG_DATA_HOME = path.join(home, '.local', 'share');
  env.XDG_CACHE_HOME = path.join(home, '.cache');
  if (cli === 'codex') {
    env.CODEX_BENCH_KEY = key;
  } else if (cli === 'claude') {
    env.ANTHROPIC_BASE_URL = normalizeBaseUrl(baseUrl, 'claude');
    env.ANTHROPIC_API_KEY = key;
    if (model) env.ANTHROPIC_MODEL = env.ANTHROPIC_SMALL_FAST_MODEL = model;
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    env.API_TIMEOUT_MS = String(Math.max(1_000, timeoutMs));
  } else {
    if (!model || !modelId(model) || !/^[A-Za-z_][A-Za-z_0-9]*$/.test(keyEnv) || keyEnv in env ||
        keyEnv === 'PI_CODING_AGENT_DIR') throw new Error('CLI_NOT_CONFIGURED');
    const configDir = cli === 'omp' ? path.join(home, '.omp', 'agent') : path.join(env.XDG_CONFIG_HOME, 'opencode');
    if (cli === 'omp') env.PI_CODING_AGENT_DIR = configDir;
    writeProviderConfig(cli, configDir, normalizeBaseUrl(baseUrl, cli), model, keyEnv);
    env[keyEnv] = key;
  }
  return env;
}

function invoke(cli: Cli, input: TurnInput, sourceEnv: NodeJS.ProcessEnv): Promise<TurnResult> {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const { signal } = input.options;
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(cli, cliArgs(cli, input), {
      cwd: input.workspace.dir, env: prepareCliEnvironment(cli, input, sourceEnv),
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
    const abort = () => { capture.aborted = true; stop(); };
    signal?.addEventListener('abort', abort, { once: true });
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
      signal?.removeEventListener('abort', abort);
      try { resolve(parseCli(cli, stdout, { ...capture, exitCode, elapsedMs: elapsed() })); }
      catch { reject(new Error('CLI_PARSE_FAILED')); }
    });
  });
}

export async function runCli(cli: Cli, input: TurnInput, sourceEnv = process.env): Promise<TurnResult> {
  if (input.turn && !input.sessionId) {
    return { ...parseCli(cli, ''), reason: 'MISSING_SESSION' };
  }
  const { mock, signal, baseUrl, keyEnv, model } = input.options;
  if (signal?.aborted) return parseCli(cli, '', { aborted: true });
  if (!mock) {
    const needsProvider = cli === 'omp' || cli === 'opencode';
    if ((needsProvider && (!baseUrl || !keyEnv || !model)) || Boolean(baseUrl) !== Boolean(keyEnv)) {
      return { ...parseCli(cli, ''), status: 'UNAVAILABLE', reason: 'CLI_NOT_CONFIGURED' };
    }
    if (keyEnv && !sourceEnv[keyEnv]) return { ...parseCli(cli, ''), status: 'UNAVAILABLE', reason: 'CLI_KEY_MISSING' };
  }
  const result = mock ? mockCli(cli, input) : await invoke(cli, input, sourceEnv);
  // Untrusted CLI fields must never echo the credential into a report or resume argv.
  const key = !mock && keyEnv && sourceEnv[keyEnv];
  if (key && (result.model?.includes(key) || result.sessionId?.includes(key))) {
    return { ...parseCli(cli, ''), reason: 'INVALID_CLI_METADATA' };
  }
  if (result.status === 'PASS' && input.sessionId && input.sessionId !== result.sessionId) {
    result.status = 'FAIL';
    result.reason = 'SESSION_MISMATCH';
  }
  return result;
}
