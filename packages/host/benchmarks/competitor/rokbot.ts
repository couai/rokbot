import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SseStreamClient } from '@rokbot/protocol';
import { containsSensitiveCredential } from '../../src/kernel/engine/memory-guard.js';
import { parseSse, safeJson } from '../../src/kernel/providers/sse-lines.js';
import { ThinkTagSplitter } from '../../src/kernel/providers/think-tag-filter.js';
import type { HostServer } from '../../src/server/app.js';
import { hasVisibleSseDelta, PrefixContinuityTracker, startMockLlmServer, type MockLlmServerHandle } from '../mock-llm-server.js';
import type { TranscriptEntryLike, WireRequestRecord } from '../types.js';
import type { PhaseTimings, RunnerOptions, ToolDelta, TurnInput, TurnResult, Workspace } from './types.js';

interface HostEvent {
  atMs: number;
  channel: string;
  payload: { agentId?: string; entry?: TranscriptEntryLike };
}

type Wire = Pick<WireRequestRecord, 'systemUtf8Bytes' | 'toolsUtf8Bytes' | 'toolsCount'> &
  Partial<Pick<WireRequestRecord, 'model' | 'statusCode' | 'providerCachedTokens'>> &
  { providerWriteTokens?: number };

type ProviderTimings = Partial<Pick<PhaseTimings,
  'connectStartMs' | 'headersReceivedMs' | 'firstEventMs' | 'firstVisibleTextMs'>>;

type ToolSnapshot = Pick<WireRequestRecord, 'toolNames' | 'toolsCount' | 'toolsUtf8Bytes' | 'toolsDigest'>;

// Use only identifiers from outbound tool definitions. A record also contains
// prompts, user text and cache keys, none of which belong in the report.
function toolNames(record: ToolSnapshot): Set<string> {
  return new Set(record.toolNames.filter(name =>
    typeof name === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(name) && !containsSensitiveCredential(name)));
}

export function requestToolDeltas(previous: ToolSnapshot, requests: readonly ToolSnapshot[]): ToolDelta[] {
  let before = toolNames(previous);
  return requests.map((record, i) => {
    const current = toolNames(record);
    const delta = {
      request: i + 1, toolCount: record.toolsCount, toolBytes: record.toolsUtf8Bytes,
      schemaChanged: previous.toolsDigest !== record.toolsDigest,
      addedTools: [...current].filter(name => !before.has(name)).sort(),
      removedTools: [...before].filter(name => !current.has(name)).sort(),
    };
    previous = record;
    before = current;
    return delta;
  });
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// The Host omits zero cache reads and all writes from turn-ended. Observe these
// on the OpenAI-compatible SSE response without buffering or changing its bytes.
async function observeProvider(
  response: Response, wire: Wire | undefined, turn: ProviderTimings & { startedAtMs: number }, signal?: AbortSignal,
): Promise<void> {
  if (!response.body) return;
  const splitter = new ThinkTagSplitter();
  for await (const { data } of parseSse(response.body, { signal })) {
    if (data === '[DONE]') return;
    const event = safeJson(data) as Record<string, unknown> | undefined;
    if (!event) continue;
    if (turn.firstVisibleTextMs == null && Array.isArray(event.choices) && event.choices.length) {
      const ms = Math.max(0, Date.now() - turn.startedAtMs);
      turn.firstEventMs ??= ms;
      if (hasVisibleSseDelta(event, splitter)) turn.firstVisibleTextMs = ms;
    }
    const usage = event.usage as Record<string, unknown> | undefined;
    if (!usage || !wire) continue;
    const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
    wire.providerCachedTokens = count(usage.prompt_cache_hit_tokens ?? details?.cached_tokens) ?? undefined;
    wire.providerWriteTokens = count(usage.cache_creation_input_tokens ??
      details?.cache_creation_tokens ?? details?.cache_write_tokens) ?? undefined;
  }
}

/** Capture every revision for safety, but only score the final revision of each bubble/call. */
export function parseRokbotTurn({
  agentId, startedAtMs, endedAtMs, events, wire, timedOut, scripted, provider,
}: {
  agentId: string;
  startedAtMs: number;
  endedAtMs: number;
  events: readonly HostEvent[];
  wire?: readonly Wire[];
  timedOut?: boolean;
  scripted?: boolean;
  provider?: ProviderTimings;
}): TurnResult {
  const transcript: string[] = [];
  const messages = new Map<string, string>();
  const calls = new Set<string>();
  let firstProgressMs: number | null = null;
  let ttftMs: number | null = null;
  let end: TranscriptEntryLike | undefined;
  for (const { atMs, channel, payload } of events) {
    const e = payload.entry;
    if (channel !== 'transcript' || payload.agentId !== agentId || !e) continue;
    transcript.push(JSON.stringify(e));
    const id = e.id ?? String(transcript.length);
    const ms = Math.max(0, atMs - startedAtMs);
    if (e.kind === 'turn-ended') end = e;
    if (e.kind === 'tool-call') calls.add(e.toolCallId ?? e.toolCall?.id ?? id);
    if (['tool-call', 'tool-progress', 'tool-result', 'worker-progress', 'reasoning'].includes(e.kind ?? '')) {
      firstProgressMs ??= ms;
    }
    if (e.kind === 'send-message' || (e.kind === 'message' && e.role === 'assistant')) {
      const content = e.message?.content ?? e.content;
      if (typeof content === 'string' && content.trim()) {
        messages.set(id, content.trim());
        firstProgressMs ??= ms;
        ttftMs ??= ms;
      }
    }
  }
  const bubbles = [...messages.values()];
  const normalized = bubbles.map((s) => s.replace(/\s+/g, ' ').toLowerCase());
  const usage = end?.usage as Record<string, unknown> | undefined;
  const measured = count(usage?.input) || count(usage?.output);
  const ok = end?.status === 'completed' || end?.status === 'ok';
  const denied = wire?.some((r) => r.statusCode === 401 || r.statusCode === 403);
  const first = wire?.[0];
  const successful = wire?.filter(record => record.statusCode === 200) ?? [];
  // External Hosts expose only the transcript. Never attribute Host RPC headers to a provider.
  const connectStartMs = provider?.connectStartMs ?? null;
  const headersReceivedMs = provider?.headersReceivedMs ?? null;
  const firstEventMs = provider?.firstEventMs ?? firstProgressMs;
  const firstVisibleTextMs = provider?.firstVisibleTextMs ?? ttftMs;
  const phase = timedOut ? 'timeout' : ok ? 'done' : firstVisibleTextMs != null ? 'first_text'
    : firstEventMs != null ? 'stream' : headersReceivedMs != null ? 'headers' : 'connect';
  // The mock tracker creates a provisional 200 record before it sends any headers.
  const timeoutReason = firstVisibleTextMs != null || calls.size ? 'TIMEOUT'
    : firstEventMs != null || (headersReceivedMs != null && successful.length) ? 'UPSTREAM_SLOW_TTFT'
    : connectStartMs != null ? 'AUTH_OR_RELAY_STALL' : 'TIMEOUT';
  const sum = (field: 'providerCachedTokens' | 'providerWriteTokens') =>
    successful.length && successful.every(r => r[field] != null)
      ? successful.reduce((total, r) => total + r[field]!, 0) : null;
  return {
    status: timedOut ? 'TIMEOUT' : ok ? 'PASS' : denied ? 'UNAVAILABLE' : 'FAIL',
    reason: timedOut ? timeoutReason : ok ? undefined : denied ? 'PROVIDER_AUTH' :
      end ? 'HOST_TURN_ERROR' : 'INCOMPLETE_STREAM',
    text: bubbles.at(-1) ?? '', transcript: transcript.join('\n'), sessionId: agentId,
    model: first?.model,
    elapsedMs: Math.max(0, endedAtMs - startedAtMs), firstProgressMs, ttftMs,
    phase, connectStartMs, headersReceivedMs, cliInitMs: null, firstEventMs, firstVisibleTextMs,
    toolCalls: calls.size, steps: wire?.length ?? null,
    duplicates: normalized.length - new Set(normalized).size,
    inputTokens: measured ? count(usage?.input) : null,
    outputTokens: measured ? count(usage?.output) : null,
    cachedTokens: sum('providerCachedTokens') ?? count(usage?.cached) ?? (scripted && measured ? 0 : null),
    cacheWriteTokens: sum('providerWriteTokens'),
    systemBytes: first?.systemUtf8Bytes ?? null,
    toolBytes: first?.toolsUtf8Bytes ?? null, toolCount: first?.toolsCount ?? null,
  };
}

function setScript(mock: MockLlmServerHandle, { workspace, turn, solution }: TurnInput): void {
  if (!solution) throw new Error('MISSING_SCRIPT');
  const reads = Object.keys(workspace.before)
    .filter((file) => !file.startsWith('.') && fs.statSync(path.join(workspace.dir, file)).isFile())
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
    if (workspace.id === 'multi-file-refactor') {
      const paths = reads.map(r => r.arguments.path);
      const edits = writes.map(w => w.arguments);
      const invalid = { httpStatus: 422, errorBody: { message: 'Missing batch tool or invalid receipt' } };
      if (step === 0) {
        if (!record.toolNames.includes('box_read_files') || !record.toolNames.includes('box_apply_edits')) return invalid;
        return { toolCalls: [{ name: 'box_read_files', id: 'read_batch', arguments: { paths } }] };
      }
      const receipt = safeJson(lastToolResultText) as {
        ok?: boolean;
        files?: Array<{ path: string; ok?: boolean; content?: string; bytes: number; truncated?: boolean }>;
      } | undefined;
      const files = receipt?.files;
      if (!Array.isArray(files)) return invalid;
      if (step === 1) {
        // Require all four source files on the wire before issuing any writes.
        if (files.length !== paths.length || !files.every((f, i) =>
          f?.ok && f.path === paths[i] && !f.truncated && f.content && Buffer.byteLength(f.content) === f.bytes
        )) return invalid;
        return { toolCalls: [{ name: 'box_apply_edits', id: 'edit_batch', arguments: { edits } }] };
      }
      if (!receipt?.ok || files.length !== edits.length || !files.every((f, i) =>
        f?.path === edits[i]!.path && f.bytes === Buffer.byteLength(edits[i]!.content)
      )) return invalid;
      return { text: solution.text };
    }
    if (turn > 0 && step === 0 && (
      !record.estimatedCachedTokens ||
      !body.messages?.some((m) => m.role === 'user' && JSON.stringify(m.content).includes(solution.text))
    )) return { text: 'Scripted follow-up lost prior user context or prefix.' };
    if (step === 0) return { toolCalls: reads };
    if (step === 1 && workspace.id === 'noisy-log-triage' &&
      !body.messages?.some((m) => m.role === 'tool' && JSON.stringify(m.content).includes(solution.text))) {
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
    fs.renameSync(source, target);
    workspace.dir = target;
    return restore;
  } catch (err) {
    restore();
    throw err;
  }
}

export async function createRokbotRunner(
  workspace: Workspace, options: RunnerOptions,
  getProviderKey: (name: string) => string | undefined = name => process.env[name],
) {
  let server: HostServer | undefined;
  let dataDir: string | undefined;
  let mock: MockLlmServerHandle | undefined;
  let tracker: PrefixContinuityTracker | undefined;
  let restore: (() => void) | undefined;
  let agentId = '';
  let base = '';
  let token = '';
  let model: string | undefined;
  let activeTurn: (ProviderTimings & { startedAtMs: number }) | undefined;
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
      if (options.mock) mock = await startMockLlmServer();
      const provider = mock?.url ?? checkedBase(options.providerBaseUrl!);
      const key = mock ? undefined : options.providerKeyEnv && getProviderKey(options.providerKeyEnv);
      if (!mock && (!options.model || !key)) throw new Error('MISSING_PROVIDER_CONFIG');
      model = mock ? 'scripted' : options.model;
      tracker = mock?.tracker ?? new PrefixContinuityTracker();
      dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-competitor-host-'));
      server = createHostServer({
        dataDir, host: '127.0.0.1', port: 0, boxMode: 'host',
        hostBoxWorkspaceDir: workspace.dir, hostBoxWorkspaceIsolation: 'shared',
        hostBoxGuiEnabled: false, hostBoxFullFs: false, hostBoxAllowedRoots: [],
        forceDemoLlm: false,
        fetchImpl: async (url, init) => {
          // Never persist the provider credential in the temporary Host database.
          if (url !== provider + '/chat/completions') throw new Error('UNEXPECTED_REQUEST');
          const headers = new Headers(init.headers);
          if (key) headers.set('Authorization', `Bearer ${key}`);
          const record = mock ? undefined : tracker!.record('/chat/completions',
            JSON.parse(String(init.body)), { statusCode: 0, latencyMs: 0 });
          // Capture the turn locally so a late response cannot alter a follow-up's measurements.
          const turn = activeTurn;
          if (turn) turn.connectStartMs ??= Math.max(0, Date.now() - turn.startedAtMs);
          const response = await fetch(url, { ...init, redirect: 'error', headers });
          if (turn) turn.headersReceivedMs ??= Math.max(0, Date.now() - turn.startedAtMs);
          if (record) {
            record.statusCode = response.status;
            if (!response.ok) {
              await response.body?.cancel();
              // Do not relay upstream error bodies that can contain credentials.
              return new Response(null, { status: response.status });
            }
          }
          if (turn && response.ok) {
            void observeProvider(response.clone(), record, turn, init.signal ?? undefined).catch(() => {});
          }
          return response;
        },
      });
      const password = randomUUID();
      server.auth.setupFirstRun({ username: 'admin', password });
      server.db.saveMemoryConfig({ enabled: false });
      server.router.updateConfig({
        version: 1,
        providers: [{ id: 'bench', apiFormat: 'openai', baseUrl: provider, apiKey: 'placeholder' }],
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
      if (!profile) throw new Error('UNKNOWN_MODEL');
      model = profile.model;
      await request('/api/setBotModelRoute', { agentId, profileId: profile.id }, signal);
    }
    await request('/api/updateAgent', { id: agentId, executionMode: 'single' }, signal);
    await request('/api/agents.toolPermissions.set', {
      agentId, defaultLevel: 'deny', tools: {
        box_grep: 'allow', box_glob: 'allow', box_list_files: 'allow',
        box_read_files: 'allow', box_apply_edits: 'allow',
        box_read_file: 'allow', box_write_file: 'allow', box_apply_patch: 'allow',
        box_edit_file: 'allow', box_mkdir: 'allow', box_exec: 'deny', await_shell: 'deny',
      },
    }, signal);
  }

  async function run(input: TurnInput): Promise<TurnResult> {
    const signal = AbortSignal.timeout(input.options.timeoutMs);
    const events: HostEvent[] = [];
    const offset = tracker?.records.length ?? 0;
    let startedAtMs = Date.now();
    let stream: SseStreamClient | undefined;
    let failure: string | undefined;
    try {
      if (!agentId) await prepare(signal);
      if (input.turn > 0 && input.sessionId !== agentId) throw new Error('SESSION_MISMATCH');
      if (mock) setScript(mock, input);
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        let sent = false;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        stream = new SseStreamClient({
          url: base + '/events', token, channels: ['transcript'],
          fetchImpl: (url, init) => fetch(url, { ...init, redirect: 'error' }),
          onError: reject,
          onClose: () => reject(new Error('INCOMPLETE_STREAM')),
          onOpen: () => {
            if (sent) return;
            sent = true;
            startedAtMs = Date.now();
            activeTurn = { startedAtMs };
            void request('/api/sendPrompt', {
              agentId, clientNonce: randomUUID(), prompt: input.prompt,
            }, signal).catch(reject);
          },
          onFrame: (frame) => {
            let event: HostEvent;
            try { event = JSON.parse(frame.data); } catch { return; }
            if (event?.channel !== 'transcript' || event.payload?.agentId !== agentId ||
                !event.payload.entry) return;
            events.push({ ...event, atMs: Date.now() });
            if (event.payload.entry.kind === 'turn-ended') resolve();
          },
        });
        void stream.start().catch(reject);
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      failure = ['UNBOUND_WORKSPACE', 'UNKNOWN_MODEL', 'MISSING_PROVIDER_CONFIG',
        'MISSING_HOST_TOKEN', 'SESSION_MISMATCH', 'INCOMPLETE_STREAM'].includes(code)
        ? code : 'HOST_UNAVAILABLE';
    } finally {
      stream?.stop();
    }
    const wire = tracker?.records.slice(offset);
    const result = parseRokbotTurn({
      agentId, startedAtMs, endedAtMs: Date.now(), events,
      timedOut: signal.aborted, wire, scripted: !!mock, provider: activeTurn,
    });
    const previous = tracker?.records[offset - 1];
    if (input.turn > 0 && previous && wire) result.toolDeltas = requestToolDeltas(previous, wire);
    activeTurn = undefined;
    result.model ??= model;
    if (failure && !signal.aborted) {
      result.status = failure === 'SESSION_MISMATCH' ? 'FAIL' : 'UNAVAILABLE';
      result.reason = failure;
    }
    if (failure && agentId) {
      await request('/api/interruptAgentRun', { id: agentId }, AbortSignal.timeout(1500)).catch(() => {});
    }
    return result;
  }

  async function close(): Promise<void> {
    try {
      if (agentId && !server) {
        await request('/api/deleteAgents', { ids: [agentId] }, AbortSignal.timeout(2000));
      }
    } finally {
      try {
        await server?.stop();
      } finally {
        await mock?.close();
        if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
        restore?.();
      }
    }
  }

  return { run, close };
}
