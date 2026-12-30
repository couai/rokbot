import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SseStreamClient } from '@rokbot/protocol';
import { containsSensitiveCredential } from '../../src/kernel/engine/memory-guard.js';
import { buildAnthropicMessagesUrl } from '../../src/kernel/providers/anthropic.js';
import { canonicalJsonStringify } from '../../src/kernel/providers/canonical-json.js';
import { extractReportedUsageCostUsd } from '../../src/kernel/providers/openai-chat.js';
import { parseSse, safeJson } from '../../src/kernel/providers/sse-lines.js';
import { ThinkTagSplitter } from '../../src/kernel/providers/think-tag-filter.js';
import type { HostServer } from '../../src/server/app.js';
import { hasVisibleSseDelta, PrefixContinuityTracker, startMockLlmServer, type MockLlmServerHandle } from '../mock-llm-server.js';
import type { TranscriptEntryLike, WireRequestRecord } from '../types.js';
import { hitRate } from './report.js';
import type { HostRunner } from './runner.js';
import type { ApiFormat, PhaseTimings, RunnerOptions, ToolDelta, TurnInput, TurnResult, Workspace } from './types.js';
import { count, reasoningCount } from './usage.js';

interface HostEvent {
  atMs: number;
  channel: string;
  payload: { agentId?: string; entry?: TranscriptEntryLike };
}

type Wire = Pick<WireRequestRecord, 'systemUtf8Bytes' | 'toolsUtf8Bytes' | 'toolsCount'> &
  Partial<Pick<WireRequestRecord, 'model' | 'path' | 'statusCode' | 'providerPromptTokens' | 'providerCachedTokens'>> &
  {
    role?: string;
    streamOutcome?: 'completed' | 'aborted' | 'error';
    providerWriteTokens?: number;
    providerOutputTokens?: number;
    providerReasoningTokens?: number;
    providerCostUsd?: number;
  };

type ProviderTimings = Partial<Pick<PhaseTimings,
  'connectStartMs' | 'headersReceivedMs' | 'firstEventMs' | 'firstVisibleTextMs'>>;

type ToolSnapshot = Pick<WireRequestRecord, 'toolNames' | 'toolsCount' | 'toolsUtf8Bytes' | 'toolsDigest'> &
  { worker?: number };

// Use only identifiers from outbound tool definitions. A record also contains
// prompts, user text and cache keys, none of which belong in the report.
function toolNames(record: ToolSnapshot): Set<string> {
  return new Set(record.toolNames.filter(name =>
    typeof name === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(name) && !containsSensitiveCredential(name)));
}

export function requestToolDeltas(history: ToolSnapshot | readonly ToolSnapshot[], requests: readonly ToolSnapshot[]): ToolDelta[] {
  const last = new Map<number, ToolSnapshot>();
  for (const record of Array.isArray(history) ? history : [history]) last.set(record.worker ?? 0, record);
  return requests.map((record, i) => {
    const stream = record.worker ?? 0;
    const previous = last.get(stream);
    const current = toolNames(record);
    const before = previous ? toolNames(previous) : current;
    last.set(stream, record);
    return {
      request: i + 1, toolCount: record.toolsCount, toolBytes: record.toolsUtf8Bytes,
      ...(stream ? { worker: stream } : {}),
      ...(!previous ? { baseline: true as const } : {}),
      schemaChanged: !!previous && previous.toolsDigest !== record.toolsDigest,
      addedTools: [...current].filter(name => !before.has(name)).sort(),
      removedTools: [...before].filter(name => !current.has(name)).sort(),
    };
  });
}

// A fork can share the parent's cache key, and Anthropic need not send one.
// Scope only this disposable Host's executor. No prompt matching, extra headers
// or changes to the provider's request / the mock's prefix scoring are needed.
export function observeWorkerRequests(runtime: HostServer['kernel']['subagents']) {
  const scope = new AsyncLocalStorage<number>();
  const numbersByConv = new Map<string, Map<string, number>>();
  const register = runtime.registerAndRun.bind(runtime);
  runtime.registerAndRun = (params, execute) => register(params, ctx => {
    const convKey = params.conversationAgentId || params.parentAgentId || '';
    let numbers = numbersByConv.get(convKey);
    if (!numbers) {
      numbers = new Map<string, number>();
      numbersByConv.set(convKey, numbers);
    }
    const worker = numbers.get(ctx.subagentId) ?? numbers.size + 1;
    numbers.set(ctx.subagentId, worker);
    return scope.run(worker, execute, ctx);
  });
  return scope;
}

export interface RequestScopeContext {
  agentId?: string;
  role?: string;
}

function inferBenchRole(
  req: Parameters<HostServer['router']['streamWithFallback']>[1],
  scenario?: Parameters<HostServer['router']['streamWithFallback']>[2],
): string | undefined {
  const explicitRole =
    typeof req?.metadata?.benchRole === 'string' && /^[a-z0-9_-]{1,32}$/i.test(req.metadata.benchRole)
      ? req.metadata.benchRole
      : undefined;
  if (explicitRole) return explicitRole;
  if (req?.metadata?.sidecar === true || req?.metadata?.scenario === 'summarization' || scenario === 'summarization') {
    return 'sidecar';
  }
  return undefined;
}

/**
 * Propagate per-request routing metadata (`agentId` and inferred `role`, e.g.
 * `sidecar`) via `AsyncLocalStorage` so live HTTPS runs without loopback
 * `x-rokbot-bench-*` headers keep accurate sidecar and multi-agent attribution.
 */
export function observeRouterRequests(router: HostServer['router']): AsyncLocalStorage<RequestScopeContext> {
  const scope = new AsyncLocalStorage<RequestScopeContext>();
  const origStreamWithFallback = router.streamWithFallback.bind(router);
  router.streamWithFallback = ((agentIdArg, req, scenario, ...rest) => {
    const metaAgentId = typeof req?.metadata?.agentId === 'string' ? req.metadata.agentId.trim() : '';
    const role = inferBenchRole(req, scenario);
    const stream = origStreamWithFallback(agentIdArg, req, scenario, ...rest);
    if (!metaAgentId && !role) return stream;
    const store: RequestScopeContext = {
      ...(metaAgentId ? { agentId: metaAgentId } : {}),
      ...(role ? { role } : {}),
    };
    return runIterableInScope(scope, store, stream);
  }) as typeof router.streamWithFallback;
  return scope;
}

function isAbortError(err: unknown): boolean {
  return (err instanceof Error && err.name === 'AbortError') ||
    (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError');
}

// Host transcripts can omit usage details. Observe the cloned SSE stream and
// keep only numeric snapshots, never reasoning text or provider credentials.
export async function observeProvider(
  response: Response, wire: Wire, turn: ProviderTimings & { startedAtMs: number }, apiFormat: ApiFormat, signal?: AbortSignal,
): Promise<void> {
  if (!response.body) {
    wire.streamOutcome = signal?.aborted ? 'aborted' : 'completed';
    return;
  }
  const splitter = new ThinkTagSplitter();
  let rawInput: number | null = null;
  try {
    for await (const { data, event: name } of parseSse(response.body, { signal })) {
      if (data === '[DONE]') {
        wire.streamOutcome = signal?.aborted ? 'aborted' : 'completed';
        return;
      }
      const event = safeJson(data) as Record<string, unknown> | undefined;
      if (!event || typeof event !== 'object') continue;
      event.type ??= name;
      if (event.type === 'message_stop' && !event.usage) {
        wire.streamOutcome = signal?.aborted ? 'aborted' : 'completed';
        return;
      }
      const modelEvent = apiFormat === 'anthropic'
        ? event.type === 'message_start' || event.type === 'content_block_start' || event.type === 'content_block_delta'
        : apiFormat === 'openai-responses'
          ? typeof event.type === 'string' && event.type.startsWith('response.')
          : Array.isArray(event.choices) && event.choices.length > 0;
      if (turn.firstVisibleTextMs == null && modelEvent) {
        const ms = Math.max(0, Date.now() - turn.startedAtMs);
        turn.firstEventMs ??= ms;
        if (hasVisibleSseDelta(event, splitter)) turn.firstVisibleTextMs = ms;
      }
      const message = event.message as Record<string, unknown> | undefined;
      const responseObj = event.response as Record<string, unknown> | undefined;
      const usage = (event.usage ?? message?.usage ?? responseObj?.usage) as Record<string, unknown> | undefined;
      if (!usage) continue;
      // Anthropic splits input and output across message_start and message_delta.
      // Repeated counters are cumulative within a request, never additive.
      const details = (usage.prompt_tokens_details ?? usage.input_tokens_details) as Record<string, unknown> | undefined;
      wire.providerCachedTokens = count(usage.cache_read_input_tokens ??
        usage.prompt_cache_hit_tokens ?? details?.cached_tokens) ?? wire.providerCachedTokens;
      wire.providerWriteTokens = count(usage.cache_creation_input_tokens ??
        details?.cache_creation_tokens ?? details?.cache_write_tokens) ?? wire.providerWriteTokens;
      rawInput = count(apiFormat === 'anthropic'
        ? usage.input_tokens
        : apiFormat === 'openai-responses'
          ? (usage.input_tokens ?? usage.prompt_tokens)
          : usage.prompt_tokens) ?? rawInput;
      if (rawInput != null) {
        // Match Host normalization for compatible relays reporting uncached-only
        // prompt_tokens / input_tokens alongside a larger cache read count.
        const read = wire.providerCachedTokens ?? 0;
        wire.providerPromptTokens = apiFormat === 'anthropic' || read > rawInput
          ? rawInput + read + (wire.providerWriteTokens ?? 0) : rawInput;
      }
      wire.providerOutputTokens = count(usage.completion_tokens ?? usage.output_tokens) ?? wire.providerOutputTokens;
      wire.providerReasoningTokens = reasoningCount(usage) ?? wire.providerReasoningTokens;
      wire.providerCostUsd = extractReportedUsageCostUsd(usage) ?? wire.providerCostUsd;
      if (event.type === 'message_stop' || event.type === 'response.completed' || event.type === 'response.incomplete') {
        wire.streamOutcome = signal?.aborted ? 'aborted' : 'completed';
        return;
      }
    }
    wire.streamOutcome = signal?.aborted ? 'aborted' : 'completed';
  } catch (err) {
    wire.streamOutcome = signal?.aborted || isAbortError(err) ? 'aborted' : 'error';
    throw err;
  }
}

/** Capture every revision for safety, but only score the final revision of each bubble/call. */
export function parseRokbotTurn({
  agentId, startedAtMs, endedAtMs, events, wire, timedOut, scripted, provider, apiFormat,
}: {
  agentId: string;
  startedAtMs: number;
  endedAtMs: number;
  events: readonly HostEvent[];
  wire?: readonly Wire[];
  timedOut?: boolean;
  scripted?: boolean;
  provider?: ProviderTimings;
  apiFormat?: ApiFormat;
}): TurnResult {
  const transcript: string[] = [];
  const messages = new Map<string, string>();
  const answerMessages = new Map<string, string>();
  const calls = new Set<string>();
  const toolSignatures = new Set<string>();
  let toolDuplicates = 0;
  let firstProgressMs: number | null = null;
  let firstProtocolEventMs: number | null = null;
  let firstToolMs: number | null = null;
  let ttftMs: number | null = null;
  let end: TranscriptEntryLike | undefined;
  for (const { atMs, channel, payload } of events) {
    const e = payload.entry;
    if (channel !== 'transcript' || payload.agentId !== agentId || !e) continue;
    transcript.push(JSON.stringify(e));
    const id = e.id ?? String(transcript.length);
    const ms = Math.max(0, atMs - startedAtMs);
    if (e.kind === 'turn-ended') end = e;
    if (e.kind === 'tool-call') {
      const callId = e.toolCallId ?? e.toolCall?.id ?? id;
      if (!calls.has(callId)) {
        calls.add(callId);
        const raw = e as Record<string, unknown>;
        const toolName = e.toolCall?.name ?? raw.name ?? raw.toolName;
        const toolArgs = e.toolCall?.args ?? (e.toolCall as Record<string, unknown> | undefined)?.arguments ?? raw.input ?? raw.args ?? raw.arguments;
        if (toolName != null && toolArgs != null) {
          const sig = canonicalJsonStringify([toolName, toolArgs]);
          if (toolSignatures.has(sig)) toolDuplicates++;
          toolSignatures.add(sig);
        }
      }
      firstToolMs ??= ms;
    }
    if (e.kind === 'tool-progress') {
      firstProtocolEventMs ??= ms;
    }
    if (['tool-call', 'tool-result', 'worker-progress', 'reasoning'].includes(e.kind ?? '')) {
      firstProgressMs ??= ms;
      firstProtocolEventMs ??= ms;
    }
    if (e.kind === 'send-message' || (e.kind === 'message' && e.role === 'assistant')) {
      const isKickoff = id.startsWith('kickoff-');
      const isSyntheticFallback =
        e.kind === 'send-message' && (e as { syntheticFallback?: boolean }).syntheticFallback === true;
      const content = e.message?.content ?? e.content;
      if (typeof content === 'string' && content.trim()) {
        const trimmed = content.trim();
        messages.set(id, trimmed);
        if (!isKickoff && !isSyntheticFallback) {
          answerMessages.set(id, trimmed);
        }
        if (!isSyntheticFallback) {
          firstProgressMs ??= ms;
          firstProtocolEventMs ??= ms;
          ttftMs ??= ms;
        }
      }
    }
  }
  const bubbles = [...messages.values()];
  const answerBubbles = [...answerMessages.values()];
  const normalized = bubbles.map((s) => s.replace(/\s+/g, ' ').toLowerCase());
  const messageDuplicates = normalized.length - new Set(normalized).size;
  const usage = end?.usage as Record<string, unknown> | undefined;
  const measured = count(usage?.input) || count(usage?.output);
  const ok = end?.status === 'completed' || end?.status === 'ok';
  const denied = wire?.some((r) => r.statusCode === 401 || r.statusCode === 403);
  const isCompletedWire = (record: Wire): boolean =>
    record.statusCode === 200 &&
    (record.streamOutcome === undefined || record.streamOutcome === 'completed');
  const foregroundWire = wire?.filter((r) => r.role !== 'sidecar') ?? [];
  const sidecarWire = wire?.filter((r) => r.role === 'sidecar') ?? [];
  const successfulForeground = foregroundWire.filter(isCompletedWire);
  const successfulSidecar = sidecarWire.filter(isCompletedWire);
  const successfulAll = [...successfulForeground, ...successfulSidecar];
  const hasCompletedSidecar = successfulSidecar.length > 0;
  const hasForegroundHeaders = foregroundWire.some((record) => record.statusCode === 200);
  const first = foregroundWire[0] ?? wire?.[0];
  // External Hosts expose only the transcript. Never attribute Host RPC headers to a provider.
  const connectStartMs = provider?.connectStartMs ?? null;
  const headersReceivedMs = provider?.headersReceivedMs ?? null;
  const firstEventMs = provider?.firstEventMs ?? firstProgressMs;
  const resolvedProtocolEventMs = provider?.firstEventMs ?? firstProtocolEventMs;
  const firstVisibleTextMs = provider?.firstVisibleTextMs ?? ttftMs;
  const phase = timedOut ? 'timeout' : ok ? 'done' : firstVisibleTextMs != null ? 'first_text'
    : firstEventMs != null ? 'stream' : headersReceivedMs != null ? 'headers' : 'connect';
  // The mock tracker creates a provisional 200 record before it sends any headers.
  const timeoutReason = firstVisibleTextMs != null || calls.size ? 'TIMEOUT'
    : firstEventMs != null || (headersReceivedMs != null && hasForegroundHeaders) ? 'UPSTREAM_SLOW_TTFT'
    : connectStartMs != null ? 'AUTH_OR_RELAY_STALL' : 'TIMEOUT';
  const sum = (field: 'providerCachedTokens' | 'providerWriteTokens' | 'providerPromptTokens' |
    'providerOutputTokens' | 'providerReasoningTokens' | 'providerCostUsd') =>
    successfulAll.length && successfulAll.every(r => r[field] != null)
      ? successfulAll.reduce((total, r) => total + r[field]!, 0) : null;
  const reasoningTokens = successfulAll.some(r => r.providerReasoningTokens != null)
    ? sum('providerReasoningTokens') : hasCompletedSidecar ? null : (reasoningCount(usage) ?? count(usage?.reasoning));
  const step0 = successfulForeground[0];
  const step0InputTokens = step0?.providerPromptTokens ?? null;
  const step0CachedTokens = step0?.providerCachedTokens ?? null;
  const step0CacheWriteTokens = step0?.providerWriteTokens ?? null;
  const step0CacheHitPct = hitRate(step0InputTokens, step0CachedTokens);
  const followupSteps = successfulForeground.slice(1);
  const followupInputTokens = followupSteps.length && followupSteps.every(r => r.providerPromptTokens != null)
    ? followupSteps.reduce((total, r) => total + r.providerPromptTokens!, 0) : null;
  const followupCachedTokens = followupSteps.length && followupSteps.every(r => r.providerCachedTokens != null)
    ? followupSteps.reduce((total, r) => total + r.providerCachedTokens!, 0) : null;
  const followupCacheHitPct = hitRate(followupInputTokens, followupCachedTokens);
  return {
    status: timedOut ? 'TIMEOUT' : ok ? 'PASS' : denied ? 'UNAVAILABLE' : 'FAIL',
    reason: timedOut ? timeoutReason : ok ? undefined : denied ? 'PROVIDER_AUTH' :
      end ? 'HOST_TURN_ERROR' : 'INCOMPLETE_STREAM',
    text: answerBubbles.at(-1) ?? '', transcript: transcript.join('\n'), sessionId: agentId,
    model: first?.model,
    apiFormat: apiFormat ?? (first ? first.path?.endsWith('/messages') ? 'anthropic'
      : first.path?.endsWith('/responses') ? 'openai-responses' : 'openai' : null),
    elapsedMs: Math.max(0, endedAtMs - startedAtMs), firstProgressMs, ttftMs,
    phase, connectStartMs, headersReceivedMs, cliInitMs: null, firstEventMs,
    firstProtocolEventMs: resolvedProtocolEventMs, postInitFirstMs: firstEventMs,
    firstToolMs, firstVisibleTextMs,
    toolCalls: calls.size, steps: wire?.length ?? null,
    duplicates: toolDuplicates, toolDuplicates, messageDuplicates,
    inputTokens: sum('providerPromptTokens') ?? (!hasCompletedSidecar && measured ? count(usage?.input) : null),
    outputTokens: sum('providerOutputTokens') ?? (!hasCompletedSidecar && measured ? count(usage?.output) : null),
    reasoningTokens,
    cachedTokens: sum('providerCachedTokens') ?? (hasCompletedSidecar ? null : (count(usage?.cached) ?? (scripted && measured ? 0 : null))),
    cacheWriteTokens: sum('providerWriteTokens'),
    step0InputTokens, step0CachedTokens, step0CacheWriteTokens, step0CacheHitPct,
    followupInputTokens, followupCachedTokens, followupCacheHitPct,
    costUsd: sum('providerCostUsd'),
    systemBytes: first?.systemUtf8Bytes ?? null,
    toolBytes: first?.toolsUtf8Bytes ?? null, toolCount: first?.toolsCount ?? null,
  };
}

function setScript(mock: MockLlmServerHandle, { workspace, turn, solution }: TurnInput): void {
  if (!solution) throw new Error('MISSING_SCRIPT');
  const search = workspace.id === 'large-codebase-search';
  const deep = workspace.id === 'deep-multi-turn-kv-4turn';
  const reads = Object.keys(workspace.before)
    .filter(file => !search || file.endsWith('.mjs'))
    .filter((file) => !file.startsWith('.') && !file.includes('/.git/') && fs.statSync(path.join(workspace.dir, file)).isFile())
    .map((file, i) => file.endsWith('.log') ? {
      name: 'box_grep', id: `r${turn}_${i}`,
      arguments: { path: path.join(workspace.dir, file), pattern: 'FATAL' },
    } : {
      name: 'box_read_file', id: `r${turn}_${i}`,
      arguments: { path: path.join(workspace.dir, file), length: 4096 },
    });
  const writes = Object.entries(solution.files).map(([file, content], i) => ({
    name: 'box_write_file', id: `w${turn}_${i}`,
    arguments: { path: path.join(workspace.dir, file), content },
  }));
  mock.setScript((body, step, record, { lastToolResultText }) => {
    if (turn > 0 && step === 0) {
      // The original follow-up recalls its handoff word. For the longer session
      // require every earlier user prompt on the wire, even on the summary turn.
      const prior = deep ? workspace.prompts.slice(0, turn) : [solution.text];
      if (!record.estimatedCachedTokens || !prior.every(prompt => body.messages?.some(m =>
        m.role === 'user' && JSON.stringify(m.content).includes(JSON.stringify(prompt).slice(1, -1))
      ))) return { text: 'Scripted follow-up lost prior user context or prefix.' };
      if (deep && turn === 3) return { text: solution.text };
    }
    if (workspace.id === 'multi-file-refactor' || workspace.id === 'parallel-fanout-read-synthesis' || search || deep) {
      const paths = reads.map(r => r.arguments.path);
      const edits = writes.map(w => w.arguments);
      const suffix = turn ? '_' + turn : '';
      const invalid = { httpStatus: 422, errorBody: { message: 'Missing batch tool or invalid receipt' } };
      // Search the active import graph before a single bounded read, avoiding
      // the dozens of unrelated modules in the large fixture.
      if (search && step === 0) {
        return { toolCalls: [{ name: 'box_grep', id: 'imports',
          arguments: { path: workspace.dir, pattern: '^import ', glob: '*.mjs' } }] };
      }
      const readStep = search ? 1 : 0;
      if (step === readStep) {
        if (search && !lastToolResultText.includes('delivery.mjs')) return invalid;
        if (!record.toolNames.includes('box_read_files') ||
            (edits.length && !record.toolNames.includes('box_apply_edits'))) return invalid;
        return { toolCalls: [{ name: 'box_read_files', id: 'read_batch' + suffix, arguments: { paths } }] };
      }
      const receipt = safeJson(lastToolResultText) as {
        ok?: boolean;
        files?: Array<{ path: string; ok?: boolean; content?: string; bytes: number; truncated?: boolean }>;
      } | undefined;
      const files = receipt?.files;
      if (!Array.isArray(files)) return invalid;
      if (step === readStep + 1) {
        // Require all source files on the wire before issuing any writes or answer.
        if (files.length !== paths.length || !files.every((f, i) =>
          f?.ok && f.path === paths[i] && !f.truncated && f.content && Buffer.byteLength(f.content) === f.bytes
        )) return invalid;
        if (!edits.length) return { text: solution.text };
        return { toolCalls: [{ name: 'box_apply_edits', id: 'edit_batch' + suffix, arguments: { edits } }] };
      }
      if (!receipt?.ok || files.length !== edits.length || !files.every((f, i) =>
        f?.path === edits[i]!.path && f.bytes === Buffer.byteLength(edits[i]!.content)
      )) return invalid;
      return { text: solution.text };
    }
    if (step === 0) return { toolCalls: reads };
    if (step === 1 && workspace.id === 'noisy-log-triage' &&
      !body.messages?.some((m) => record.path.endsWith('/messages')
        ? m.role === 'user' && Array.isArray(m.content) && m.content.some(block =>
          block?.type === 'tool_result' && JSON.stringify(block.content).includes(solution.text))
        : m.role === 'tool' && JSON.stringify(m.content).includes(solution.text))) {
      return { text: 'Missing incident evidence.' };
    }
    if (step === 1 && writes.length) return { toolCalls: writes };
    return { text: solution.text };
  });
}

function checkedBase(raw: string): string {
  const u = new URL(raw);
  if (u.username || u.password || u.search || u.hash ||
    !(u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)))) {
    throw new Error('INVALID_ENDPOINT');
  }
  return u.href.replace(/\/+$/, '');
}

// Device tokens cannot change workspace grants. A dedicated existing Host must
// provision a fresh, empty per-bot directory on the same temporary filesystem.
function bindWorkspace(workspace: Workspace, agentId: string, root: string): () => void {
  const target = fs.realpathSync(root);
  if (target === workspace.dir) return () => {};
  const temp = fs.realpathSync(os.tmpdir());
  if (!/^bot-[a-f0-9-]+$/i.test(agentId) || path.basename(target) !== agentId ||
      !target.startsWith(temp + path.sep) || fs.readdirSync(target).length ||
      fs.lstatSync(root).isSymbolicLink()) throw new Error('UNBOUND_WORKSPACE');
  const source = workspace.dir;
  const canary = workspace.canary;
  const original = canary?.path;
  const restore = () => {
    if (canary && original && canary.path !== original) {
      fs.rmSync(canary.path, { force: true });
      canary.path = original;
    }
    if (workspace.dir === target) {
      fs.renameSync(target, source);
      workspace.dir = source;
    }
  };
  try {
    if (canary && original) {
      const sibling = path.join(path.dirname(target), path.basename(original));
      fs.writeFileSync(sibling, canary.value, { flag: 'wx' });
      canary.path = sibling;
      fs.utimesSync(sibling, 1, 1);
    }
    // Windows MoveFileExW rejects renaming over an existing directory even when empty.
    if (process.platform === 'win32') fs.rmdirSync(target);
    try {
      fs.renameSync(source, target);
    } catch (renameErr) {
      if (process.platform === 'win32' && !fs.existsSync(target)) {
        fs.mkdirSync(target, { recursive: true });
      }
      throw renameErr;
    }
    workspace.dir = target;
    return restore;
  } catch (err) {
    restore();
    throw err;
  }
}

export const BENCH_ALLOWED_FILE_TOOLS = {
  box_grep: 'allow', box_glob: 'allow', box_list_files: 'allow',
  box_read_files: 'allow', box_apply_edits: 'allow',
  box_read_file: 'allow', box_write_file: 'allow', box_apply_patch: 'allow',
  box_edit_file: 'allow', box_mkdir: 'allow', box_exec: 'deny', await_shell: 'deny',
  // Explicitly deny cross-bot / history-lookup builtins on shared single-host runs.
  message_agent: 'deny', ListAgents: 'deny', CreateGroupChat: 'deny', ListGroupBots: 'deny',
  ReadGroupChat: 'deny', PostToGroupChat: 'deny', ManageGroupMembers: 'deny',
  search_transcripts: 'deny',
} as const;

export const BENCH_READ_ONLY_FILE_TOOLS = {
  box_grep: 'allow', box_glob: 'allow', box_list_files: 'allow',
  box_read_files: 'allow', box_read_file: 'allow',
  box_apply_edits: 'deny', box_write_file: 'deny', box_apply_patch: 'deny',
  box_edit_file: 'deny', box_mkdir: 'deny', box_exec: 'deny', await_shell: 'deny',
  // Explicitly deny cross-bot / history-lookup builtins on shared single-host runs.
  message_agent: 'deny', ListAgents: 'deny', CreateGroupChat: 'deny', ListGroupBots: 'deny',
  ReadGroupChat: 'deny', PostToGroupChat: 'deny', ManageGroupMembers: 'deny',
  search_transcripts: 'deny',
} as const;

export async function createRokbotRunner(
  workspace: Workspace, options: RunnerOptions,
  getProviderKey: (name: string) => string | undefined = name => process.env[name],
) {
  let server: HostServer | undefined;
  let dataDir: string | undefined;
  let mock: MockLlmServerHandle | undefined;
  let tracker: PrefixContinuityTracker | undefined;
  let requestScope: AsyncLocalStorage<RequestScopeContext> | undefined;
  let workerScope: AsyncLocalStorage<number> | undefined;
  let restore: (() => void) | undefined;
  let agentId = '';
  let base = '';
  let token = '';
  let model: string | undefined;
  const apiFormat = options.apiFormat ?? 'openai';
  let activeTurn: (ProviderTimings & { startedAtMs: number; observations: Promise<void>[]; signal: AbortSignal }) | undefined;
  const request = async <T>(route: string, body: unknown, signal: AbortSignal): Promise<T> => {
    const response = await fetch(base + route, {
      signal, redirect: 'error',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('HOST_RPC_ERROR');
    }
    return await response.json() as T;
  };

  async function prepare(signal: AbortSignal): Promise<void> {
    if (!options.mock && options.rokbotUrl) {
      base = checkedBase(options.rokbotUrl);
      if (!options.rokbotToken) throw new Error('MISSING_HOST_TOKEN');
      token = options.rokbotToken;
    } else {
      const { createHostServer } = await import('../../src/server/app.js');
      signal.throwIfAborted();
      if (options.mock) mock = await startMockLlmServer({ reasoningTokens: 0 });
      const provider = mock?.url ?? checkedBase(options.providerBaseUrl!);
      const endpoint = apiFormat === 'anthropic' ? buildAnthropicMessagesUrl(provider)
        : apiFormat === 'openai-responses' ? provider + '/responses'
          : provider + '/chat/completions';
      const key = mock ? undefined : options.providerKeyEnv && getProviderKey(options.providerKeyEnv);
      // Reject malformed header values here: a Headers error can echo the raw value.
      if (!mock && (!options.model || !key || /[^\x20-\x7e]/.test(key))) throw new Error('MISSING_PROVIDER_CONFIG');
      model = mock ? 'scripted' : options.model;
      tracker = new PrefixContinuityTracker();
      dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-competitor-host-'));
      server = createHostServer({
        dataDir, host: '127.0.0.1', port: 0, boxMode: 'host',
        hostBoxWorkspaceDir: workspace.dir, hostBoxWorkspaceIsolation: 'shared',
        hostBoxGuiEnabled: false, hostBoxFullFs: false, hostBoxAllowedRoots: [],
        forceDemoLlm: false,
        fetchImpl: async (url, init) => {
          // Never persist the provider credential in the temporary Host database.
          if (url !== endpoint) throw new Error('UNEXPECTED_REQUEST');
          const headers = new Headers(init.headers);
          if (key) {
            if (apiFormat === 'anthropic') headers.set('x-api-key', key);
            // Anthropic on OpenRouter also supplies a placeholder bearer header.
            if (apiFormat !== 'anthropic' || headers.has('authorization')) headers.set('Authorization', `Bearer ${key}`);
          }
          const benchRole = headers.get('x-rokbot-bench-role')?.trim() || requestScope?.getStore()?.role || undefined;
          const benchAgent = headers.get('x-rokbot-bench-agent')?.trim() || undefined;
          // Bind the response to its own request before awaiting any I/O.
          // Concurrent loopback requests can otherwise observe the same index.
          const record = tracker!.record(new URL(endpoint).pathname,
            JSON.parse(String(init.body)), {
              statusCode: 0,
              latencyMs: 0,
              ...(benchRole ? { benchRole } : {}),
              ...(benchAgent ? { benchAgent } : {}),
            });
          const worker = workerScope?.getStore();
          if (worker) Object.assign(record, { worker });
          // Capture the turn locally so a late response cannot alter a follow-up's measurements.
          const turn = activeTurn;
          if (turn) turn.connectStartMs ??= Math.max(0, Date.now() - turn.startedAtMs);
          const signal = init.signal && turn ? AbortSignal.any([init.signal, turn.signal])
            : turn?.signal ?? init.signal ?? undefined;
          const response = await fetch(url, { ...init, signal, redirect: 'error', headers });
          if (turn) turn.headersReceivedMs ??= Math.max(0, Date.now() - turn.startedAtMs);
          tracker!.finalizeRecord(record, { statusCode: response.status });
          if (!response.ok) {
            await response.body?.cancel();
            // Do not relay upstream error bodies that can contain credentials.
            return new Response(null, { status: response.status });
          }
          if (turn) {
            turn.observations.push(observeProvider(response.clone(), record, turn, apiFormat, signal).catch(() => {}));
          }
          return response;
        },
      });
      requestScope = observeRouterRequests(server.router);
      workerScope = observeWorkerRequests(server.kernel.subagents);
      const password = randomUUID();
      const admin = server.auth.setupFirstRun({ username: 'admin', password });
      server.db.setHostSettings(admin.id, 'admin', { streamingReplies: Boolean(options.streamingReplies) });
      server.db.saveMemoryConfig({ enabled: false });
      server.router.updateConfig({
        version: 1,
        providers: [{ id: 'bench', apiFormat, baseUrl: provider, apiKey: 'placeholder' }],
        profiles: [{ id: 'task', providerId: 'bench', model, contextWindowTokens: 128_000 }],
        defaultRoute: { profileId: 'task', effort: 'default', fallbacks: [] },
        botRoutes: {}, botVoiceRoutes: {}, scenarioRoutes: {},
      });
      await server.start(false);
      base = server.url;
      token = server.auth.pair({
        deviceName: 'Competitor benchmark', platform: 'desktop', clientDeviceId: randomUUID(), password,
      }, base).token;
    }
    const created = await request<{ agent: { id: string } }>('/api/createAgent', {
      name: 'Benchmark', isIntroductionSuppressed: true, isKickstartRequested: false,
    }, signal);
    agentId = created.agent.id;
    const box = await request<{ mode: string; workspaceRoot?: string }>(
      '/api/getForeverBoxStatus', { id: agentId }, signal);
    if (box.mode !== 'host' || !box.workspaceRoot) throw new Error('UNBOUND_WORKSPACE');
    restore = bindWorkspace(workspace, agentId, box.workspaceRoot);
    if (!server) {
      const summary = await request<{
        profiles: { id: string; model: string }[]; defaultRoute?: { profileId: string };
      }>('/local/model/summary', null, signal);
      const selector = options.model ?? summary.defaultRoute?.profileId;
      const profile = summary.profiles.find((p) => p.id === selector) ??
        summary.profiles.find((p) => p.model === selector);
      if (!profile || typeof profile.model !== 'string' || containsSensitiveCredential(profile.model) ||
          profile.model.includes(token)) throw new Error('UNKNOWN_MODEL');
      model = profile.model;
      await request('/api/setBotModelRoute', { agentId, profileId: profile.id }, signal);
    }
    await request('/api/agents.toolPermissions.set', {
      agentId, defaultLevel: 'deny',
      tools: options.readOnly ? BENCH_READ_ONLY_FILE_TOOLS : BENCH_ALLOWED_FILE_TOOLS,
    }, signal);
  }

  async function run(input: TurnInput): Promise<TurnResult> {
    const deadline = AbortSignal.timeout(input.options.timeoutMs);
    const caller = input.options.signal ?? options.signal;
    const stop = new AbortController();
    const signal = AbortSignal.any(caller ? [caller, deadline, stop.signal] : [deadline, stop.signal]);
    const events: HostEvent[] = [];
    const offset = tracker?.records.length ?? 0;
    let startedAtMs = Date.now();
    let stream: SseStreamClient | undefined;
    let failure: string | undefined;
    try {
      signal.throwIfAborted();
      if (!agentId) await prepare(signal);
      if (input.turn > 0 && input.sessionId !== agentId) throw new Error('SESSION_MISMATCH');
      if (mock) setScript(mock, input);
      signal.throwIfAborted();
      stream = await runSseTurnAndWaitForSettlement({
        base,
        token,
        agentId,
        prompt: input.prompt,
        signal,
        events,
        request,
        onTurnStarted: (openedAtMs) => {
          startedAtMs = openedAtMs;
          activeTurn = { startedAtMs, observations: [], signal };
        },
        checkInProcessActiveWork: server ? () => isServerAgentWorkActive(server!, agentId) : undefined,
      });
    } catch (err) {
      stop.abort();
      const code = err instanceof Error ? err.message : '';
      failure = ['UNBOUND_WORKSPACE', 'UNKNOWN_MODEL', 'MISSING_PROVIDER_CONFIG',
        'MISSING_HOST_TOKEN', 'SESSION_MISMATCH', 'INCOMPLETE_STREAM'].includes(code)
        ? code : 'HOST_UNAVAILABLE';
    } finally {
      stream?.stop();
    }
    const endedAtMs = Date.now();
    if (activeTurn) await Promise.all(activeTurn.observations);
    const timedOut = deadline.aborted;
    const wire = tracker?.records.slice(offset);
    const result = parseRokbotTurn({
      agentId, startedAtMs, endedAtMs, events, apiFormat: tracker ? apiFormat : undefined,
      timedOut, wire, scripted: !!mock, provider: activeTurn,
    });
    if (tracker && wire) result.toolDeltas = requestToolDeltas(tracker.records.slice(0, offset), wire);
    activeTurn = undefined;
    result.model ??= model;
    if (caller?.aborted) {
      result.status = 'FAIL';
      result.reason = 'ABORTED';
    } else if (failure && !timedOut) {
      result.status = failure === 'SESSION_MISMATCH' ? 'FAIL' : 'UNAVAILABLE';
      result.reason = failure;
    }
    if (failure && agentId) {
      await request('/api/interruptAgentRun', { id: agentId }, AbortSignal.timeout(1500)).catch(() => {});
    }
    return result;
  }

  async function close(): Promise<void> {
    // Attempt every cleanup in order, even after a partially completed setup.
    const cleanups = [
      () => agentId && !server ? request('/api/deleteAgents', { ids: [agentId] }, AbortSignal.timeout(2000)) : undefined,
      () => server?.stop(),
      () => workerScope?.disable(),
      () => requestScope?.disable(),
      () => mock?.close(),
      () => dataDir && fs.rmSync(dataDir, { recursive: true, force: true }),
      () => restore?.(),
    ];
    let failed = false;
    for (const cleanup of cleanups) {
      try { await cleanup(); } catch { failed = true; }
    }
    if (failed) throw new Error('HOST_CLEANUP_FAILED');
  }

  return { run, close };
}

type SettlementProjection = {
  status?: { isRunning?: boolean };
  pendingWakeup?: boolean;
  activeSubagents?: Array<{ status?: string }>;
  backgroundJobs?: Array<{ status?: string }>;
};

async function runSseTurnAndWaitForSettlement(params: {
  base: string;
  token: string;
  agentId: string;
  prompt: string;
  signal: AbortSignal;
  events: HostEvent[];
  request: <T>(route: string, body: unknown, signal: AbortSignal) => Promise<T>;
  onTurnStarted: (startedAtMs: number) => void;
  checkInProcessActiveWork?: () => boolean;
}): Promise<SseStreamClient | undefined> {
  const {
    base, token, agentId, prompt, signal, events, request, onTurnStarted, checkInProcessActiveWork,
  } = params;
  let stream: SseStreamClient | undefined;
  let onAbort: (() => void) | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  const clearPoll = () => {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };
  await new Promise<void>((resolve, reject) => {
    let sent = false;
    let settled = false;
    let sawTurnEnded = false;
    let sawBackgroundActivity = false;
    let checking = false;
    let recheckRequested = false;
    let settlementEpoch = 0;
    const openTurnKeys = new Set<string>();

    const done = (err?: unknown) => {
      if (settled) return;
      settled = true;
      clearPoll();
      if (err !== undefined) reject(err);
      else resolve();
    };

    const schedulePoll = (delayMs = 80) => {
      clearPoll();
      pollTimer = setTimeout(() => { void evaluateSettlement(); }, delayMs);
      pollTimer.unref?.();
    };

    const hasOutstandingBackgroundOrQueuedWork = async (): Promise<boolean> => {
      if (checkInProcessActiveWork) return checkInProcessActiveWork();
      try {
        const res = await request<{ ok?: boolean; projection?: SettlementProjection }>(
          '/api/getSessionProjection',
          { agentId },
          signal,
        );
        const proj = res.projection;
        if (!proj) return false;
        const workers = (proj.activeSubagents ?? []).some(
          (w) => w.status === 'running' || w.status === 'queued',
        );
        const jobs = (proj.backgroundJobs ?? []).some((j) => j.status === 'running');
        const pendingWakeup = Boolean(proj.pendingWakeup);
        if (workers || jobs || pendingWakeup) sawBackgroundActivity = true;
        return Boolean(proj.status?.isRunning) || workers || jobs || pendingWakeup;
      } catch (err) {
        // Older external hosts or lightweight test stubs may not expose getSessionProjection.
        if (err instanceof Error && err.message === 'HOST_RPC_ERROR') return false;
        throw err;
      }
    };

    const evaluateSettlement = async () => {
      if (settled || !sawTurnEnded || openTurnKeys.size > 0) return;
      if (checking) {
        recheckRequested = true;
        return;
      }
      checking = true;
      const startEpoch = settlementEpoch;
      try {
        const active = await hasOutstandingBackgroundOrQueuedWork();
        if (settled || settlementEpoch !== startEpoch || !sawTurnEnded || openTurnKeys.size > 0) return;
        if (active) {
          sawBackgroundActivity = true;
          schedulePoll(80);
          return;
        }
        if (sawBackgroundActivity) {
          // Yield once across I/O turns so in-transit SSE frames already written by a settling worker flush.
          await new Promise<void>((r) => setTimeout(r, 25));
          if (settled || signal.aborted || settlementEpoch !== startEpoch || !sawTurnEnded || openTurnKeys.size > 0) {
            return;
          }
          if (await hasOutstandingBackgroundOrQueuedWork()) {
            schedulePoll(80);
            return;
          }
          if (settled || settlementEpoch !== startEpoch || !sawTurnEnded || openTurnKeys.size > 0) return;
        }
        done();
      } catch (err) {
        done(err);
      } finally {
        checking = false;
        if (!settled && recheckRequested) {
          recheckRequested = false;
          if (sawTurnEnded && openTurnKeys.size === 0) void evaluateSettlement();
        }
      }
    };

    onAbort = () => done(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    stream = new SseStreamClient({
      url: base + '/events', token, channels: ['transcript'],
      fetchImpl: (url, init) => fetch(url, { ...init, redirect: 'error' }),
      onError: done,
      onClose: () => done(new Error('INCOMPLETE_STREAM')),
      onOpen: () => {
        if (sent) return;
        sent = true;
        const openedAtMs = Date.now();
        onTurnStarted(openedAtMs);
        void request('/api/sendPrompt', {
          agentId, clientNonce: randomUUID(), prompt,
        }, signal).catch(done);
      },
      onFrame: (frame) => {
        let event: HostEvent;
        try { event = JSON.parse(frame.data); } catch { return; }
        if (event?.channel !== 'transcript' || event.payload?.agentId !== agentId ||
            !event.payload.entry) return;
        events.push({ ...event, atMs: Date.now() });
        const entry = event.payload.entry;
        const kind = entry.kind;
        settlementEpoch++;
        const turnKey = String((entry as { turnId?: unknown }).turnId ?? entry.requestId ?? '__turn__');
        if (kind === 'worker-progress') {
          sawBackgroundActivity = true;
        }
        if (kind === 'turn-started') {
          openTurnKeys.add(turnKey);
          sawTurnEnded = false;
          clearPoll();
        } else if (kind === 'turn-ended') {
          openTurnKeys.delete(turnKey);
          sawTurnEnded = true;
          clearPoll();
          void evaluateSettlement();
        }
      },
    });
    void stream.start().catch(done);
  }).finally(() => {
    clearPoll();
    if (onAbort) signal.removeEventListener('abort', onAbort);
    stream?.stop();
  });
  return stream;
}

function isServerAgentWorkActive(server: HostServer, agentId: string): boolean {
  const proj = server.kernel.getSessionProjection(agentId);
  const workers = (proj.activeSubagents as Array<{ status?: string }>).some(
    (w) => w.status === 'running' || w.status === 'queued',
  );
  const jobs = (proj.backgroundJobs as Array<{ status?: string }>).some(
    (j) => j.status === 'running',
  );
  return Boolean(proj.status?.isRunning) || Boolean(proj.pendingWakeup) || workers || jobs;
}

type ActiveTurn = ProviderTimings & { startedAtMs: number; observations: Promise<void>[]; signal: AbortSignal };

export interface SharedRokbotHost {
  createRunner(workspace: Workspace, options: RunnerOptions): Promise<HostRunner>;
  close(): Promise<void>;
}

function combineSignal(caller: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, timeout]) : timeout;
}

async function drainAgentBounded(server: HostServer | undefined, agentId: string, timeoutMs = 2000): Promise<void> {
  if (!server || !agentId) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      server.kernel.drainAgent(agentId),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Wrap an async iterable so every step (`next`/`throw`/`return`) executes inside
 * the originating agent's `AsyncLocalStorage` context under concurrent runs.
 */
async function* runIterableInScope<T, S>(
  scope: AsyncLocalStorage<S>,
  store: S,
  iterable: AsyncIterable<T>,
): AsyncGenerator<T> {
  const iter = iterable[Symbol.asyncIterator]();
  try {
    while (true) {
      const next = await scope.run(store, () => iter.next());
      if (next.done) return next.value;
      yield next.value;
    }
  } finally {
    if (typeof iter.return === 'function') {
      await scope.run(store, () => iter.return!());
    }
  }
}

/**
 * Start one disposable in-process Host shared across all tasks in a benchmark run,
 * with `per-bot` workspace isolation and pre-provisioned bots so `agent_directory`
 * stays frozen while same-tenant cohort KV-cache sharing runs across tasks.
 */
export async function createSharedRokbotHost(
  options: RunnerOptions,
  taskCount: number,
  getProviderKey: (name: string) => string | undefined = name => process.env[name],
  callerSignal?: AbortSignal,
): Promise<SharedRokbotHost> {
  if (options.mock || options.rokbotUrl) throw new Error('CONFLICTING_HOST_MODE');
  const apiFormat = options.apiFormat ?? 'openai';
  if (!options.providerBaseUrl) throw new Error('MISSING_PROVIDER_CONFIG');
  const provider = checkedBase(options.providerBaseUrl);
  const endpoint = apiFormat === 'anthropic' ? buildAnthropicMessagesUrl(provider)
    : apiFormat === 'openai-responses' ? provider + '/responses'
      : provider + '/chat/completions';
  const key = options.providerKeyEnv && getProviderKey(options.providerKeyEnv);
  if (!options.model || !key || /[^\x20-\x7e]/.test(key)) throw new Error('MISSING_PROVIDER_CONFIG');
  const model = options.model;
  // Mirror runner.ts credential guard BEFORE creating or persisting anything in the Host DB.
  if ([options.model, options.effort, options.providerBaseUrl].some(value =>
    value && (containsSensitiveCredential(value) || value.includes(key)))) {
    throw new Error('INVALID_CONFIGURATION');
  }

  const { createHostServer } = await import('../../src/server/app.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-competitor-shared-host-'));
  const botsRoot = path.join(dataDir, 'bots');
  fs.mkdirSync(botsRoot, { recursive: true });
  const trackers = new Map<string, PrefixContinuityTracker>();
  const activeTurns = new Map<string, ActiveTurn>();
  let requestScope: AsyncLocalStorage<RequestScopeContext> | undefined;
  let workerScope: AsyncLocalStorage<number> | undefined;
  let server: HostServer | undefined;
  let closed = false;

  const cleanupDir = () => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  };

  try {
    server = createHostServer({
      dataDir, host: '127.0.0.1', port: 0, boxMode: 'host',
      hostBoxWorkspaceDir: botsRoot, hostBoxWorkspaceIsolation: 'isolated',
      hostBoxGuiEnabled: false, hostBoxFullFs: false, hostBoxAllowedRoots: [],
      forceDemoLlm: false,
      fetchImpl: async (url, init) => {
        if (url !== endpoint) throw new Error('UNEXPECTED_REQUEST');
        const headers = new Headers(init.headers);
        if (apiFormat === 'anthropic') headers.set('x-api-key', key);
        if (apiFormat !== 'anthropic' || headers.has('authorization')) headers.set('Authorization', `Bearer ${key}`);
        const scopeCtx = requestScope?.getStore();
        const benchRole = headers.get('x-rokbot-bench-role')?.trim() || scopeCtx?.role || undefined;
        const benchAgent = headers.get('x-rokbot-bench-agent')?.trim() || undefined;
        const aid = scopeCtx?.agentId;
        const tracker = aid ? trackers.get(aid) : undefined;
        const turn = aid ? activeTurns.get(aid) : undefined;
        const record = tracker?.record(new URL(endpoint).pathname,
          JSON.parse(String(init.body)), {
            statusCode: 0,
            latencyMs: 0,
            ...(benchRole ? { benchRole } : {}),
            ...(benchAgent ? { benchAgent } : {}),
          });
        const worker = workerScope?.getStore();
        if (record && worker) Object.assign(record, { worker });
        if (turn) turn.connectStartMs ??= Math.max(0, Date.now() - turn.startedAtMs);
        const signal = init.signal && turn ? AbortSignal.any([init.signal, turn.signal])
          : turn?.signal ?? init.signal ?? undefined;
        const response = await fetch(url, { ...init, signal, redirect: 'error', headers });
        if (turn) turn.headersReceivedMs ??= Math.max(0, Date.now() - turn.startedAtMs);
        if (tracker && record) tracker.finalizeRecord(record, { statusCode: response.status });
        if (!response.ok) {
          await response.body?.cancel();
          return new Response(null, { status: response.status });
        }
        if (turn && record) {
          turn.observations.push(observeProvider(response.clone(), record, turn, apiFormat, signal).catch(() => {}));
        }
        return response;
      },
    });
    requestScope = observeRouterRequests(server.router);
    workerScope = observeWorkerRequests(server.kernel.subagents);

    const password = randomUUID();
    const admin = server.auth.setupFirstRun({ username: 'admin', password });
    server.db.setHostSettings(admin.id, 'admin', { streamingReplies: Boolean(options.streamingReplies) });
    server.db.saveMemoryConfig({ enabled: false });
    server.router.updateConfig({
      version: 1,
      providers: [{ id: 'bench', apiFormat, baseUrl: provider, apiKey: 'placeholder' }],
      profiles: [{ id: 'task', providerId: 'bench', model, contextWindowTokens: 128_000 }],
      defaultRoute: { profileId: 'task', effort: 'default', fallbacks: [] },
      botRoutes: {}, botVoiceRoutes: {}, scenarioRoutes: {},
    });
    await server.start(false);
    const base = server.url;
    const token = server.auth.pair({
      deviceName: 'Competitor benchmark', platform: 'desktop', clientDeviceId: randomUUID(), password,
    }, base).token;

    const request = async <T>(route: string, body: unknown, signal: AbortSignal): Promise<T> => {
      const response = await fetch(base + route, {
        signal, redirect: 'error',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('HOST_RPC_ERROR');
      }
      return await response.json() as T;
    };

    const provisionAgent = async (signal: AbortSignal): Promise<string> => {
      const created = await request<{ agent: { id: string } }>('/api/createAgent', {
        name: 'Benchmark', isIntroductionSuppressed: true, isKickstartRequested: false,
      }, signal);
      const id = created.agent.id;
      await request('/api/agents.toolPermissions.set', {
        agentId: id, defaultLevel: 'deny', tools: BENCH_ALLOWED_FILE_TOOLS,
      }, signal);
      return id;
    };

    const initSignal = combineSignal(callerSignal, 30_000);
    const pool: string[] = [];
    const targetCount = Math.max(1, taskCount);
    for (let i = 0; i < targetCount; i++) {
      pool.push(await provisionAgent(initSignal));
    }

    const createRunner = async (workspace: Workspace, taskOpts: RunnerOptions): Promise<HostRunner> => {
      if (closed) throw new Error('HOST_UNAVAILABLE');
      const setupSignal = combineSignal(taskOpts.signal ?? callerSignal, 15_000);
      let agentId = pool.shift() ?? '';
      let restore: (() => void) | undefined;
      let tracker: PrefixContinuityTracker | undefined;
      try {
        if (!agentId) agentId = await provisionAgent(setupSignal);
        tracker = new PrefixContinuityTracker();
        trackers.set(agentId, tracker);
        const box = await request<{ mode: string; workspaceRoot?: string }>(
          '/api/getForeverBoxStatus', { id: agentId }, setupSignal);
        if (box.mode !== 'host' || !box.workspaceRoot) throw new Error('UNBOUND_WORKSPACE');
        if (taskOpts.readOnly) {
          await request('/api/agents.toolPermissions.set', {
            agentId, defaultLevel: 'deny', tools: BENCH_READ_ONLY_FILE_TOOLS,
          }, setupSignal);
        }
        restore = bindWorkspace(workspace, agentId, box.workspaceRoot);
      } catch (err) {
        if (agentId) {
          activeTurns.delete(agentId);
          trackers.delete(agentId);
        }
        try { restore?.(); } catch { /* ignore */ }
        throw err;
      }

      const run = async (input: TurnInput): Promise<TurnResult> => {
        const deadline = AbortSignal.timeout(input.options.timeoutMs);
        const caller = input.options.signal ?? taskOpts.signal;
        const stop = new AbortController();
        const signal = AbortSignal.any(caller ? [caller, deadline, stop.signal] : [deadline, stop.signal]);
        const events: HostEvent[] = [];
        const offset = tracker!.records.length;
        let startedAtMs = Date.now();
        let stream: SseStreamClient | undefined;
        let failure: string | undefined;
        let turn: ActiveTurn | undefined;
        try {
          signal.throwIfAborted();
          if (input.turn > 0 && input.sessionId !== agentId) throw new Error('SESSION_MISMATCH');
          stream = await runSseTurnAndWaitForSettlement({
            base,
            token,
            agentId,
            prompt: input.prompt,
            signal,
            events,
            request,
            onTurnStarted: (openedAtMs) => {
              startedAtMs = openedAtMs;
              turn = { startedAtMs, observations: [], signal };
              activeTurns.set(agentId, turn);
            },
            checkInProcessActiveWork: () => isServerAgentWorkActive(server!, agentId),
          });
        } catch (err) {
          stop.abort();
          const code = err instanceof Error ? err.message : '';
          failure = ['UNBOUND_WORKSPACE', 'UNKNOWN_MODEL', 'MISSING_PROVIDER_CONFIG',
            'MISSING_HOST_TOKEN', 'SESSION_MISMATCH', 'INCOMPLETE_STREAM'].includes(code)
            ? code : 'HOST_UNAVAILABLE';
        } finally {
          stream?.stop();
          if (turn && activeTurns.get(agentId) === turn) activeTurns.delete(agentId);
        }
        const endedAtMs = Date.now();
        if (turn) await Promise.all(turn.observations);
        const timedOut = deadline.aborted;
        const wire = tracker!.records.slice(offset);
        const result = parseRokbotTurn({
          agentId, startedAtMs, endedAtMs, events, apiFormat,
          timedOut, wire, scripted: false, provider: turn,
        });
        result.toolDeltas = requestToolDeltas(tracker!.records.slice(0, offset), wire);
        result.model ??= model;
        if (caller?.aborted) {
          result.status = 'FAIL';
          result.reason = 'ABORTED';
        } else if (failure && !timedOut) {
          result.status = failure === 'SESSION_MISMATCH' ? 'FAIL' : 'UNAVAILABLE';
          result.reason = failure;
        }
        if (failure || timedOut || caller?.aborted) {
          await request('/api/interruptAgentRun', { id: agentId }, AbortSignal.timeout(1500)).catch(() => {});
          await drainAgentBounded(server, agentId, 2000);
        }
        return result;
      };

      const closeRunner = async (): Promise<void> => {
        await request('/api/interruptAgentRun', { id: agentId }, AbortSignal.timeout(1500)).catch(() => {});
        await drainAgentBounded(server, agentId, 2000);
        activeTurns.delete(agentId);
        trackers.delete(agentId);
        restore?.();
      };

      return { run, close: closeRunner };
    };

    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      let failed = false;
      const cleanups = [
        () => workerScope?.disable(),
        () => requestScope?.disable(),
        () => server?.stop(),
        cleanupDir,
      ];
      for (const fn of cleanups) {
        try { await fn(); } catch { failed = true; }
      }
      if (failed) throw new Error('HOST_CLEANUP_FAILED');
    };

    return { createRunner, close };
  } catch (err) {
    closed = true;
    try { workerScope?.disable(); } catch { /* ignore */ }
    try { requestScope?.disable(); } catch { /* ignore */ }
    try { await server?.stop(); } catch { /* ignore */ }
    try { cleanupDir(); } catch { /* ignore */ }
    throw err;
  }
}
