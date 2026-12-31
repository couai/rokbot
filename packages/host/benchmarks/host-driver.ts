import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { ModelRoutingConfig } from '@rokbot/protocol';
import Database from 'better-sqlite3';
import WebSocket from 'ws';
import type {
  AutoApproveDecision,
  AutoApproveOption,
  SseTurnMetrics,
  TranscriptEntryLike,
  VoiceCallResult,
  VoiceCallTurnResult,
  WireRequestRecord,
} from './types.js';

/** Both clocks belong to the benchmark process. A 429 is still a successful dispatch. */
export function firstWireOverheadMs(
  records: readonly Pick<WireRequestRecord, 'timestampMs'>[],
  promptSentAtMs: number,
  throughMs: number,
): number | null {
  let first = Infinity;
  for (const { timestampMs } of records) {
    if (timestampMs >= promptSentAtMs && timestampMs <= throughMs) first = Math.min(first, timestampMs);
  }
  return Number.isFinite(first) ? first - promptSentAtMs : null;
}

/** Sequential prompts only. Concurrent cases must identify each stream themselves. */
export function meanDispatchOverheadMs(
  records: readonly Pick<WireRequestRecord, 'timestampMs'>[],
  turns: readonly Pick<SseTurnMetrics, 'promptSentAtMs' | 'ttftMs' | 'latencyMs'>[],
  asyncSends: readonly number[] = [],
): number | null {
  if (!turns.length) return null;
  let total = 0;
  let previousEnd = -Infinity;
  for (const { promptSentAtMs, ttftMs, latencyMs } of turns) {
    if (promptSentAtMs <= previousEnd) return null;
    const end = promptSentAtMs + (ttftMs ?? latencyMs);
    // Interjection cases start the settle clock before reading the transcript.
    // The original dispatch is measured once, regardless of subsequent interjections.
    const sent = asyncSends.find((t) => t >= promptSentAtMs && t <= end) ?? promptSentAtMs;
    const elapsed = firstWireOverheadMs(records, sent, end);
    if (elapsed === null) return null;
    total += elapsed;
    previousEnd = end;
  }
  return Math.round(total / turns.length);
}

export function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      srv.close(() => resolve(addr.port));
    });
  });
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((r) => setTimeout(r, ms));
}

export interface SpawnedHostHandle {
  url: string;
  port: number;
  dataDir: string;
  workspaceDir: string;
  stderrTail: () => string;
  restart: (opts?: { crash?: boolean }) => Promise<void>;
  stop: () => Promise<void>;
}

export async function spawnHostProcess(opts: {
  cliPath: string;
  dataDir?: string;
  workspaceDir?: string;
  port?: number;
  adminPassword: string;
  mockTtsUrl?: string;
  startupTimeoutMs?: number;
}): Promise<SpawnedHostHandle> {
  const port = opts.port ?? (await getFreePort());
  const dataDir = opts.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-bench-data-'));
  const ownsDataDir = !opts.dataDir;
  const workspaceDir =
    opts.workspaceDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-bench-rootws-'));
  const ownsWsDir = !opts.workspaceDir;

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  if (opts.mockTtsUrl) {
    fs.writeFileSync(
      path.join(dataDir, 'voice.json'),
      JSON.stringify(
        {
          enabled: true,
          tts: {
            enabled: true,
            provider: 'openai',
            endpoint: opts.mockTtsUrl,
            apiKey: 'sk-bench-tts',
            model: 'bench-tts',
            voice: 'alloy',
          },
        },
        null,
        2,
      ),
      'utf8',
    );
  }

  const stderrLines: string[] = [];
  const url = `http://127.0.0.1:${port}`;
  let child: ChildProcess | null = null;

  const captureLine = (chunk: Buffer) => {
    const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
    for (const l of lines) {
      stderrLines.push(l);
      if (stderrLines.length > 80) stderrLines.shift();
    }
  };

  const stopProcessOnly = async (crash = false) => {
    const proc = child;
    child = null;
    if (!proc) return;
    if (proc.exitCode === null && proc.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 3000);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          proc.kill(crash ? 'SIGKILL' : 'SIGTERM');
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
  };

  const startProcess = async () => {
    const proc: ChildProcess = spawn(
      process.execPath,
      [
        opts.cliPath,
        '--port',
        String(port),
        '--host',
        '127.0.0.1',
        '--data',
        dataDir,
        '--admin-password',
        opts.adminPassword,
        '--box-mode',
        'host',
        '--host-box-workspace',
        workspaceDir,
        '--host-box-gui',
        'off',
      ],
      {
        env: {
          ...process.env,
          ROKBOT_DEMO_LLM: '0',
          ROKBOT_DATA_DIR: dataDir,
          ROKBOT_BENCH_WIRE_META: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    child = proc;

    proc.stderr?.on('data', captureLine);
    proc.stdout?.on('data', () => {
      // consume stdout to prevent backpressure stalls
    });

    const deadline = Date.now() + (opts.startupTimeoutMs ?? 20_000);
    let ready = false;
    let exitInfo: string | null = null;
    proc.once('exit', (code, signal) => {
      exitInfo = `code=${code} signal=${signal}`;
    });

    while (Date.now() < deadline) {
      if (exitInfo) {
        throw new Error(
          `Host process exited prematurely (${exitInfo}). Logs:\n${stderrLines.join('\n')}`,
        );
      }
      try {
        const resp = await fetch(`${url}/health`);
        if (resp.ok) {
          ready = true;
          break;
        }
      } catch {
        // retry
      }
      await sleep(100);
    }

    if (!ready) {
      await stopProcessOnly();
      throw new Error(
        `Host process failed to become healthy within timeout. Logs:\n${stderrLines.join('\n')}`,
      );
    }
  };

  const stop = async () => {
    await stopProcessOnly();
    if (ownsDataDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
    if (ownsWsDir) {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  };

  try {
    await startProcess();
  } catch (err) {
    await stop();
    throw err;
  }

  return {
    url,
    port,
    dataDir,
    workspaceDir,
    stderrTail: () => stderrLines.join('\n'),
    restart: async (opts) => {
      await stopProcessOnly(opts?.crash);
      await startProcess();
    },
    stop,
  };
}

interface SseEventEnvelope {
  atMs: number;
  channel: string;
  payload: Record<string, unknown>;
}

function extractAssistantTextFromEntry(e: TranscriptEntryLike): string {
  if (!e) return '';
  if (e.kind === 'send-message') {
    if (e.voice_memo || e.message?.voice_memo || e.message?.type === 'voice') return '';
    return typeof e.message?.content === 'string' ? e.message.content : '';
  }
  if (e.kind === 'message' && e.role === 'assistant') {
    return typeof e.content === 'string'
      ? e.content
      : typeof e.message?.content === 'string'
        ? e.message.content
        : '';
  }
  return '';
}

function extractVoiceMemoTextFromEntry(e: TranscriptEntryLike): string {
  if (!e) return '';
  if (
    e.kind === 'send-message' &&
    (e.voice_memo || e.message?.voice_memo || e.message?.type === 'voice')
  ) {
    const first = e.message?.attachments?.[0];
    return typeof first?.transcript === 'string' ? first.transcript : '';
  }
  return '';
}

function computeMaxSilentGapMs(
  startedAtMs: number,
  activeEndMs: number,
  timestamps: readonly number[],
): number {
  const endMs = Math.max(startedAtMs, activeEndMs);
  const points: number[] = [startedAtMs];
  for (const ts of timestamps) {
    if (ts >= startedAtMs && ts <= endMs) {
      points.push(ts);
    }
  }
  points.push(endMs);
  points.sort((a, b) => a - b);

  let maxGap = 0;
  for (let i = 1; i < points.length; i++) {
    const gap = points[i]! - points[i - 1]!;
    if (gap > maxGap) maxGap = gap;
  }
  return maxGap;
}

function countDuplicateAssistantBubbles(messages: readonly string[]): number {
  const seen = new Set<string>();
  let duplicates = 0;
  for (const raw of messages) {
    const norm = raw.trim().replace(/\s+/g, ' ').toLowerCase();
    if (!norm) continue;
    if (seen.has(norm)) {
      duplicates += 1;
    } else {
      seen.add(norm);
    }
  }
  return duplicates;
}

export class HostBenchClient {
  private token = '';
  private adminCookie = '';
  private sseAbort: AbortController | null = null;
  private sseLoopPromise: Promise<void> | null = null;
  private readonly sseListeners = new Set<(evt: SseEventEnvelope) => void>();

  constructor(
    readonly baseUrl: string,
    private readonly adminPassword: string,
    private readonly adminUsername = 'admin',
  ) {}

  async init(): Promise<void> {
    const loginRes = await fetch(`${this.baseUrl}/admin/api/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-rokbot-csrf': '1',
      },
      body: JSON.stringify({
        username: this.adminUsername,
        password: this.adminPassword,
      }),
    });
    if (!loginRes.ok) {
      const txt = await loginRes.text().catch(() => '');
      throw new Error(`Admin login failed (${loginRes.status}): ${txt}`);
    }
    const setCookie = loginRes.headers.get('set-cookie');
    if (setCookie) {
      this.adminCookie = setCookie.split(';')[0]!;
    }

    const pairRes = await fetch(`${this.baseUrl}/connect/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceName: 'BenchRunner',
        platform: 'desktop',
        clientDeviceId: `bench-${Date.now()}`,
        username: this.adminUsername,
        password: this.adminPassword,
      }),
    });
    if (!pairRes.ok) {
      const txt = await pairRes.text().catch(() => '');
      throw new Error(`Device pair failed (${pairRes.status}): ${txt}`);
    }
    const paired = (await pairRes.json()) as { token: string };
    this.token = paired.token;
  }

  async reconnectAfterRestart(): Promise<void> {
    await this.close();
    await this.init();
    await this.connectSse();
  }

  async close(): Promise<void> {
    this.sseAbort?.abort();
    this.sseAbort = null;
    if (this.sseLoopPromise) {
      await Promise.race([this.sseLoopPromise.catch(() => {}), sleep(500)]);
      this.sseLoopPromise = null;
    }
    this.sseListeners.clear();
  }

  async connectSse(): Promise<void> {
    if (this.sseAbort) return;
    const ac = new AbortController();
    this.sseAbort = ac;

    const resp = await fetch(`${this.baseUrl}/events`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'text/event-stream',
      },
      signal: ac.signal,
    });
    if (!resp.ok || !resp.body) {
      throw new Error(`SSE connect failed (${resp.status})`);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    this.sseLoopPromise = (async () => {
      let buf = '';
      try {
        while (!ac.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() ?? '';
          for (const frame of frames) {
            const lines = frame.split('\n');
            const dataLines: string[] = [];
            for (const line of lines) {
              if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trimStart());
              }
            }
            if (dataLines.length === 0) continue;
            try {
              const parsed = JSON.parse(dataLines.join('\n')) as {
                channel?: string;
                payload?: Record<string, unknown>;
              };
              if (typeof parsed.channel === 'string') {
                const evt: SseEventEnvelope = {
                  atMs: Date.now(),
                  channel: parsed.channel,
                  payload: parsed.payload ?? {},
                };
                for (const fn of this.sseListeners) {
                  try {
                    fn(evt);
                  } catch {
                    // ignore listener error
                  }
                }
              }
            } catch {
              // ignore malformed SSE frame
            }
          }
        }
      } catch {
        // aborted on close
      }
    })();
  }

  /** Authenticated raw transport for cases exercising SSE, voice and member provisioning. */
  async fetchLocal(route: string, init: RequestInit = {}): Promise<Response> {
    const url = new URL(route, this.baseUrl);
    if (url.origin !== new URL(this.baseUrl).origin) throw new Error('Expected a local Host route');
    const headers = new Headers(init.headers);
    if (url.pathname.startsWith('/admin/api/')) {
      headers.set('Cookie', this.adminCookie);
      headers.set('x-rokbot-csrf', '1');
    } else {
      headers.set('Authorization', `Bearer ${this.token}`);
    }
    return fetch(url, { ...init, headers, redirect: 'error' });
  }

  async rpc<T = unknown>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    const resp = await fetch(`${this.baseUrl}/api/${encodeURIComponent(method)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`RPC ${method} failed (${resp.status}): ${txt}`);
    }
    const text = await resp.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  async configureModel(config: ModelRoutingConfig): Promise<void> {
    const resp = await fetch(`${this.baseUrl}/admin/api/model`, {
      method: 'PUT',
      headers: {
        Cookie: this.adminCookie,
        'x-rokbot-csrf': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(config),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`PUT /admin/api/model failed (${resp.status}): ${txt}`);
    }
  }

  async disableBackgroundMemory(): Promise<void> {
    const resp = await fetch(`${this.baseUrl}/admin/api/memory/config`, {
      method: 'PUT',
      headers: {
        Cookie: this.adminCookie,
        'x-rokbot-csrf': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        enabled: false,
        preCompactionFlush: false,
        autoDreamEnabled: false,
      }),
    });
    if (!resp.ok && resp.status !== 404 && resp.status !== 405) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`PUT /admin/api/memory/config failed (${resp.status}): ${txt}`);
    }
  }

  async setHostSettings(patch: Record<string, unknown>): Promise<void> {
    await this.rpc('setHostSettings', patch);
  }

  async setBotToolPermissions(agentId: string, perms: Record<string, unknown>): Promise<void> {
    const resp = await fetch(
      `${this.baseUrl}/admin/api/agents/${encodeURIComponent(agentId)}/tool-permissions`,
      {
        method: 'PUT',
        headers: {
          Cookie: this.adminCookie,
          'x-rokbot-csrf': '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(perms),
      },
    );
    if (!resp.ok && resp.status !== 404) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`PUT tool-permissions failed (${resp.status}): ${txt}`);
    }
  }

  async setBotWorkspaceDir(agentId: string, workspaceDir: string): Promise<void> {
    try {
      const resp = await fetch(
        `${this.baseUrl}/admin/api/bots/${encodeURIComponent(agentId)}/box`,
        {
          method: 'PUT',
          headers: {
            Cookie: this.adminCookie,
            'x-rokbot-csrf': '1',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ workspaceDir }),
        },
      );
      if (resp.ok) return;
    } catch {
      // Fallback for older commits
    }
    try {
      await this.rpc('updateAgent', {
        id: agentId,
        profile: { workspaceDir },
      });
    } catch {
      // Older commits may not support workspaceDir on updateAgent
    }
  }

  async createAgent(opts: {
    name: string;
    instructions?: string;
    workspaceDir?: string;
  }): Promise<string> {
    const res = await this.rpc<{ agent: { id: string } }>('createAgent', {
      name: opts.name,
      instructions: opts.instructions ?? '',
      isIntroductionSuppressed: true,
      isKickstartRequested: false,
    });
    const agentId = res.agent.id;
    if (opts.workspaceDir) {
      await this.setBotWorkspaceDir(agentId, opts.workspaceDir);
    }
    return agentId;
  }

  async getAgent(agentId: string): Promise<Record<string, unknown>> {
    return this.rpc<Record<string, unknown>>('getAgent', { id: agentId });
  }

  async getTranscriptTail(agentId: string, limit = 100): Promise<TranscriptEntryLike[]> {
    const res = await this.rpc<{ entries?: TranscriptEntryLike[] }>('getAgentTranscriptTail', {
      id: agentId,
      limit,
    });
    return Array.isArray(res?.entries) ? res.entries : [];
  }

  async inspectContext(agentId: string): Promise<Record<string, unknown>> {
    const resp = await fetch(`${this.baseUrl}/local/context/${encodeURIComponent(agentId)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!resp.ok) return {};
    return (await resp.json()) as Record<string, unknown>;
  }

  async getSessionProjection(agentId: string): Promise<Record<string, unknown>> {
    try {
      const res = (await this.rpc('getSessionProjection', { agentId })) as {
        projection?: Record<string, unknown>;
      };
      return res?.projection ?? {};
    } catch {
      return {};
    }
  }

  async compactContext(
    agentId: string,
    scope: 'main' | 'workers' | 'all' = 'main',
  ): Promise<Record<string, unknown>> {
    const resp = await fetch(
      `${this.baseUrl}/local/context/${encodeURIComponent(agentId)}/compact`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ scope, force: true }),
      },
    );
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      return { ok: false, status: resp.status, error: txt };
    }
    return (await resp.json()) as Record<string, unknown>;
  }

  async getUsageReport(): Promise<Record<string, unknown>> {
    const resp = await fetch(`${this.baseUrl}/local/usage/report?range=7d&limit=500`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!resp.ok) return {};
    return (await resp.json()) as Record<string, unknown>;
  }

  async uploadAttachment(
    agentId: string,
    filename: string,
    _mimeType: string,
    data: Buffer,
  ): Promise<{ path: string; name: string }> {
    const res = await this.rpc<{ path: string }>('uploadAttachment', {
      agentId,
      filename,
      bytesBase64: data.toString('base64'),
    });
    return { path: res.path, name: filename };
  }

  async callSuggestions(
    agentId: string,
    promptDraft: string,
    opts: { abortAfterMs?: number } = {},
  ): Promise<{
    ok: boolean;
    status: number;
    aborted: boolean;
    latencyMs: number;
    itemsCount: number;
  }> {
    const startMs = Date.now();
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (opts.abortAfterMs !== undefined && opts.abortAfterMs > 0) {
      timer = setTimeout(() => ac.abort(), opts.abortAfterMs);
    }

    try {
      const resp = await fetch(`${this.baseUrl}/local/suggestions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          agentId,
          locale: 'zh',
          quotes: promptDraft ? [promptDraft] : [],
          promptDraft,
        }),
        signal: ac.signal,
      });
      const latencyMs = Math.max(0, Date.now() - startMs);
      let itemsCount = 0;
      if (resp.ok) {
        try {
          const data = (await resp.json()) as { items?: unknown[]; suggestions?: unknown[] };
          if (Array.isArray(data.items)) itemsCount = data.items.length;
          else if (Array.isArray(data.suggestions)) itemsCount = data.suggestions.length;
        } catch {
          itemsCount = 0;
        }
      }
      return {
        ok: resp.ok,
        status: resp.status,
        aborted: false,
        latencyMs,
        itemsCount,
      };
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startMs);
      const isAbort =
        ac.signal.aborted ||
        (err instanceof Error && (err.name === 'AbortError' || err.message.includes('aborted')));
      return {
        ok: false,
        status: 0,
        aborted: isAbort,
        latencyMs,
        itemsCount: 0,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async resolveApproval(
    agentId: string,
    entryId: string,
    decision: AutoApproveDecision = 'allow-once',
  ): Promise<void> {
    await this.rpc('resolveApproval', { agentId, entryId, decision });
  }

  async interruptAgentRun(agentId: string): Promise<void> {
    await this.rpc('interruptAgentRun', { id: agentId });
  }

  async regenerateMessage(agentId: string, entryId?: string): Promise<void> {
    await this.rpc('regenerateMessage', {
      id: agentId,
      agentId,
      ...(entryId ? { entryId } : {}),
    });
  }

  async firePromptAsync(
    agentId: string,
    prompt: string,
    extra?: { attachmentPaths?: string[]; attachmentNames?: string[] },
  ): Promise<{ clientNonce: string; sentAtMs: number }> {
    const clientNonce = `bench-${randomUUID()}`;
    const sentAtMs = Date.now();
    await this.rpc('sendPrompt', {
      agentId,
      clientNonce,
      prompt,
      ...(extra?.attachmentPaths ? { attachmentPaths: extra.attachmentPaths } : {}),
      ...(extra?.attachmentNames ? { attachmentNames: extra.attachmentNames } : {}),
    });
    return { clientNonce, sentAtMs };
  }

  async waitForAgentSettle(
    agentId: string,
    sinceEntryIds: Set<string>,
    startedAtMs: number,
    opts: {
      timeoutMs?: number;
      autoApprove?: AutoApproveOption;
      onRunning?: (info: { elapsedMs: number }) => Promise<void> | void;
      onRunningDelayMs?: number;
      waitForWorkers?: boolean;
    } = {},
    dispatch?: () => Promise<unknown>,
  ): Promise<SseTurnMetrics> {
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const deadline = startedAtMs + timeoutMs;
    const waitForWorkers = opts.waitForWorkers !== false;

    let firstTokenAtMs: number | null = null;
    let firstActivityAtMs: number | null = null;
    const sseTimestamps: number[] = [];
    let sseEventCount = 0;
    let liveProgressCount = 0;
    let lastStopEventAtMs: number | null = null;

    const approvalsResolved: Array<{ entryId: string; decision: string; atMs: number }> = [];
    const seenApprovalIds = new Set<string>();
    let sawRunning = false;
    let onRunningFired = false;
    let idleSinceMs: number | null = null;
    let timedOut = false;

    const listener = (evt: SseEventEnvelope) => {
      if (evt.channel === 'transcript' && evt.payload.agentId === agentId) {
        const entry = evt.payload.entry as TranscriptEntryLike | undefined;
        if (entry?.kind === 'tool-progress') return;
        if (entry?.id && sinceEntryIds.has(entry.id)) return;
        sseEventCount += 1;
        sseTimestamps.push(evt.atMs);

        if (entry) {
          if (
            firstActivityAtMs === null &&
            entry.kind !== 'turn-started' &&
            entry.kind !== 'message'
          ) {
            firstActivityAtMs = evt.atMs;
          }
          if (
            entry.kind === 'tool-call' ||
            entry.kind === 'tool-result' ||
            entry.kind === 'progress' ||
            entry.kind === 'worker-progress' ||
            entry.streaming === true
          ) {
            liveProgressCount += 1;
          }
          const txt = extractAssistantTextFromEntry(entry);
          if (firstTokenAtMs === null && txt.trim().length > 0) {
            firstTokenAtMs = evt.atMs;
          }
        }
      } else if (evt.channel === 'agent-upserted') {
        const ag = evt.payload.agent as Record<string, unknown> | undefined;
        if (ag?.id !== agentId) return;
        sseEventCount += 1;
        sseTimestamps.push(evt.atMs);
        if (ag.activeProgress && typeof ag.activeProgress === 'object') {
          liveProgressCount += 1;
          if (firstActivityAtMs === null) firstActivityAtMs = evt.atMs;
        }
        if (ag.isRunning === true) {
          sawRunning = true;
          idleSinceMs = null;
          lastStopEventAtMs = null;
        } else if (ag.isRunning === false) {
          lastStopEventAtMs = evt.atMs;
        }
      } else if (evt.payload.agentId === agentId) {
        sseEventCount += 1;
        sseTimestamps.push(evt.atMs);
      }
    };
    this.sseListeners.add(listener);

    try {
      // A fast Host can stream or even settle before the admission RPC responds.
      if (dispatch) await dispatch();
      while (Date.now() < deadline) {
        const agent = await this.getAgent(agentId);
        const isRunning = Boolean(agent.isRunning);
        if (isRunning) {
          sawRunning = true;
          idleSinceMs = null;
          lastStopEventAtMs = null;
        }

        if (
          opts.onRunning &&
          !onRunningFired &&
          (sawRunning || Date.now() - startedAtMs >= (opts.onRunningDelayMs ?? 350))
        ) {
          if (Date.now() - startedAtMs >= (opts.onRunningDelayMs ?? 350)) {
            onRunningFired = true;
            await opts.onRunning({ elapsedMs: Date.now() - startedAtMs });
            idleSinceMs = null;
            continue;
          }
        }

        const awaiting = agent.awaitingUserResponse as
          | { kind?: string; entryId?: string }
          | null
          | undefined;
        if (opts.autoApprove && awaiting?.kind === 'approval' && typeof awaiting.entryId === 'string') {
          if (!seenApprovalIds.has(awaiting.entryId)) {
            seenApprovalIds.add(awaiting.entryId);
            const decision: AutoApproveDecision =
              typeof opts.autoApprove === 'function'
                ? opts.autoApprove(awaiting.entryId, approvalsResolved.length)
                : opts.autoApprove;
            try {
              await this.resolveApproval(agentId, awaiting.entryId, decision);
              approvalsResolved.push({
                entryId: awaiting.entryId,
                decision,
                atMs: Date.now(),
              });
              idleSinceMs = null;
            } catch {
              // Approval may have been resolved concurrently
            }
          }
        }

        if (!isRunning) {
          let workersRunning = 0;
          let bgJobsRunning = 0;
          if (waitForWorkers) {
            const [ctx, proj] = await Promise.all([
              this.inspectContext(agentId),
              this.getSessionProjection(agentId),
            ]);
            const workers = Array.isArray(ctx.workers)
              ? (ctx.workers as Array<{ status?: string; inFlight?: boolean }>)
              : [];
            workersRunning = workers.filter(
              (w) => w.inFlight === true || w.status === 'running' || w.status === 'queued',
            ).length;
            const bgJobs = Array.isArray(proj.backgroundJobs)
              ? (proj.backgroundJobs as Array<{ status?: string }>)
              : [];
            bgJobsRunning = bgJobs.filter((j) => j.status === 'running').length;
          }
          if (workersRunning === 0 && bgJobsRunning === 0) {
            const settleWindowMs =
              sawRunning || firstTokenAtMs !== null || firstActivityAtMs !== null ? 280 : 1200;
            if (idleSinceMs === null) {
              idleSinceMs = Date.now();
            } else if (Date.now() - idleSinceMs >= settleWindowMs) {
              break;
            }
          } else {
            idleSinceMs = null;
          }
        }

        await sleep(60);
      }

      if (Date.now() >= deadline) {
        timedOut = true;
      }
    } finally {
      this.sseListeners.delete(listener);
    }

    const settledAtMs = Date.now();
    const activeEndMs = timedOut
      ? settledAtMs
      : (lastStopEventAtMs ?? idleSinceMs ?? settledAtMs);
    const maxSilentGapMs = computeMaxSilentGapMs(startedAtMs, activeEndMs, sseTimestamps);

    const tail = await this.getTranscriptTail(agentId, 160);
    const newEntries = tail.filter((e) => !e.id || !sinceEntryIds.has(e.id));

    const assistantMessages: string[] = [];
    const voiceMemoTexts: string[] = [];
    const toolsCalled: string[] = [];
    let turnId: string | undefined;
    let requestId: string | undefined;

    for (const e of newEntries) {
      if (!turnId && typeof e.turnId === 'string') turnId = e.turnId;
      if (!requestId && typeof e.requestId === 'string') requestId = e.requestId;
      if (e.kind === 'tool-call') {
        const tName = typeof e.name === 'string' ? e.name : e.toolCall?.name;
        if (typeof tName === 'string' && tName) {
          toolsCalled.push(tName);
        }
      }
      const vm = extractVoiceMemoTextFromEntry(e);
      if (vm) voiceMemoTexts.push(vm);
      const isKickoff = e.kind === 'send-message' && typeof e.id === 'string' && e.id.startsWith('kickoff-');
      if (!isKickoff) {
        const txt = extractAssistantTextFromEntry(e);
        if (txt.trim().length > 0) assistantMessages.push(txt);
      }
    }

    const assistantText = assistantMessages.join('\n\n').trim();
    if (firstTokenAtMs === null && assistantText.length > 0) {
      firstTokenAtMs = settledAtMs;
    }

    const duplicateAssistantCount = countDuplicateAssistantBubbles(assistantMessages);

    return {
      turnId,
      requestId,
      promptSentAtMs: startedAtMs,
      firstTokenAtMs,
      firstActivityAtMs,
      settledAtMs,
      ttftMs: firstTokenAtMs !== null ? Math.max(0, firstTokenAtMs - startedAtMs) : null,
      firstActivityMs:
        firstActivityAtMs !== null ? Math.max(0, firstActivityAtMs - startedAtMs) : null,
      latencyMs: Math.max(0, settledAtMs - startedAtMs),
      maxSilentGapMs,
      sseEventCount,
      liveProgressCount,
      duplicateAssistantCount,
      assistantText,
      assistantMessages,
      voiceMemoTexts,
      toolsCalled,
      approvalsResolved,
      newEntries,
      timedOut,
    };
  }

  async sendPromptAndWait(
    agentId: string,
    prompt: string,
    opts: {
      timeoutMs?: number;
      autoApprove?: AutoApproveOption;
      onRunning?: (info: { elapsedMs: number }) => Promise<void> | void;
      onRunningDelayMs?: number;
      waitForWorkers?: boolean;
    } = {},
  ): Promise<SseTurnMetrics> {
    const before = await this.getTranscriptTail(agentId, 160);
    const sinceIds = new Set(before.map((e) => e.id).filter((id): id is string => Boolean(id)));
    return this.waitForAgentSettle(agentId, sinceIds, Date.now(), opts, () =>
      this.firePromptAsync(agentId, prompt),
    );
  }

  async sendPromptWithAttachments(
    agentId: string,
    prompt: string,
    attachmentPaths: string[],
    attachmentNames?: string[],
    opts: {
      timeoutMs?: number;
      autoApprove?: AutoApproveOption;
      waitForWorkers?: boolean;
    } = {},
  ): Promise<SseTurnMetrics> {
    const before = await this.getTranscriptTail(agentId, 160);
    const sinceIds = new Set(before.map((e) => e.id).filter((id): id is string => Boolean(id)));
    return this.waitForAgentSettle(agentId, sinceIds, Date.now(), opts, () =>
      this.firePromptAsync(agentId, prompt, { attachmentPaths, attachmentNames }),
    );
  }

  async runVoiceCallSession(
    agentId: string,
    turns: string[],
    opts: { timeoutMs?: number } = {},
  ): Promise<VoiceCallResult> {
    const sessRes = await fetch(`${this.baseUrl}/local/voice/session`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ agentId }),
    });
    if (!sessRes.ok) {
      const txt = await sessRes.text().catch(() => '');
      return {
        callId: '',
        turns: [],
        endedByAgent: false,
        closeCode: null,
        receiptEntry: null,
        error: `Voice session failed (${sessRes.status}): ${txt}`,
      };
    }

    const sess = (await sessRes.json()) as {
      callId: string;
      websocketUrl: string;
      clientSecret: string;
    };

    const timeoutMs = opts.timeoutMs ?? 25_000;
    const turnResults: VoiceCallTurnResult[] = [];
    let endedByAgent = false;
    let endReason: string | undefined;
    let closeCode: number | null = null;
    let errText: string | undefined;

    await new Promise<void>((resolve) => {
      const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
      let turnIdx = 0;
      let curText = '';
      let curStartMs = 0;
      let curTtftMs: number | null = null;
      let curEvents: string[] = [];
      let closed = false;

      const finish = () => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        try {
          if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'bench_done');
        } catch {
          // ignore
        }
        resolve();
      };

      const timer = setTimeout(() => {
        errText = 'Voice call timed out';
        finish();
      }, timeoutMs);

      const sendNextTurn = () => {
        if (turnIdx >= turns.length) {
          // Allow brief grace period if agent already triggered voice.ended
          setTimeout(() => {
            if (!closed) finish();
          }, 800);
          return;
        }
        const text = turns[turnIdx]!;
        curText = '';
        curStartMs = Date.now();
        curTtftMs = null;
        curEvents = [];
        ws.send(
          JSON.stringify({
            type: 'conversation.item.create',
            item: { role: 'user', content: [{ type: 'input_text', text }] },
          }),
        );
      };

      ws.on('error', (err) => {
        errText = err.message;
        finish();
      });

      ws.on('message', (raw) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = String(msg.type ?? '');
        curEvents.push(type);

        if (type === 'session.created') {
          sendNextTurn();
          return;
        }

        if (type === 'response.audio_transcript.delta' || type === 'response.text.delta') {
          const delta = typeof msg.delta === 'string' ? msg.delta : '';
          if (delta) {
            if (curTtftMs === null) curTtftMs = Date.now() - curStartMs;
            curText += delta;
          }
          return;
        }

        if (type === 'response.done') {
          const userText = turns[turnIdx] ?? '';
          turnResults.push({
            userText,
            assistantText: curText.trim(),
            promptSentAtMs: curStartMs,
            ttftMs: curTtftMs,
            latencyMs: Date.now() - curStartMs,
            events: [...curEvents],
          });
          turnIdx += 1;
          if (!endedByAgent && turnIdx < turns.length) {
            setTimeout(sendNextTurn, 50);
          } else if (!endedByAgent) {
            setTimeout(finish, 400);
          }
          return;
        }

        if (type === 'voice.ended') {
          endedByAgent = msg.endedBy === 'agent';
          if (typeof msg.reason === 'string') endReason = msg.reason;
          ws.send(
            JSON.stringify({
              type: 'response.playback.done',
              ...(typeof msg.item_id === 'string' ? { item_id: msg.item_id } : {}),
            }),
          );
        }
      });

      ws.on('close', (code) => {
        closeCode = code;
        closed = true;
        clearTimeout(timer);
        resolve();
      });
    });

    await sleep(150);
    const tail = await this.getTranscriptTail(agentId, 30);
    const receiptEntry = tail.find((e) => e.kind === 'voice-call') ?? null;

    return {
      callId: sess.callId,
      turns: turnResults,
      endedByAgent,
      ...(endReason ? { endReason } : {}),
      closeCode,
      receiptEntry,
      ...(errText ? { error: errText } : {}),
    };
  }
}

export function selectModelProfile(
  config: ModelRoutingConfig,
  selector: string,
): ModelRoutingConfig {
  const needle = selector.trim();
  if (!needle) return config;
  const profiles = config.profiles ?? [];
  if (profiles.length === 0) {
    throw new Error(`Cannot select profile "${needle}": model config has no profiles.`);
  }
  const low = needle.toLowerCase();
  const matched =
    profiles.find((p) => p.id === needle) ??
    profiles.find((p) => p.id.toLowerCase() === low) ??
    profiles.find((p) => p.model.toLowerCase() === low) ??
    profiles.find((p) => (p.name ?? '').toLowerCase() === low) ??
    profiles.find(
      (p) =>
        p.id.toLowerCase().includes(low) ||
        p.model.toLowerCase().includes(low) ||
        (p.name ?? '').toLowerCase().includes(low),
    );

  if (!matched) {
    const avail = profiles.map((p) => `${p.id} (${p.model})`).join(', ');
    throw new Error(`Profile "${needle}" not found in model config. Available: ${avail}`);
  }

  const effort = config.defaultRoute?.effort ?? 'default';
  const targetRoute = { profileId: matched.id, effort };
  return {
    ...config,
    defaultRoute: {
      profileId: matched.id,
      effort,
      fallbacks: [],
    },
    botRoutes: {},
    botVoiceRoutes: {},
    scenarioRoutes: {
      voiceCall: targetRoute,
      subagent: targetRoute,
      suggestions: targetRoute,
      summarization: targetRoute,
      compaction: targetRoute,
    },
  };
}

export function loadModelConfigFromSource(opts: {
  modelConfigFile?: string;
  modelFromDataDir?: string;
  profile?: string;
}): ModelRoutingConfig {
  let loaded: ModelRoutingConfig;

  if (opts.modelConfigFile) {
    const raw = fs.readFileSync(path.resolve(opts.modelConfigFile), 'utf8');
    loaded = JSON.parse(raw) as ModelRoutingConfig;
  } else if (opts.modelFromDataDir) {
    const dbPath = path.join(path.resolve(opts.modelFromDataDir), 'host.db');
    if (!fs.existsSync(dbPath)) {
      throw new Error(`No host.db found in ${opts.modelFromDataDir}`);
    }
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const row = db.prepare('SELECT config_json FROM model_config WHERE id = 1').get() as
        | { config_json?: string }
        | undefined;
      if (!row?.config_json) {
        throw new Error(`model_config row missing in ${dbPath}`);
      }
      loaded = JSON.parse(row.config_json) as ModelRoutingConfig;
    } finally {
      db.close();
    }
  } else {
    const apiKey = process.env.BENCH_API_KEY || process.env.OPENAI_API_KEY || '';
    const baseUrl =
      process.env.BENCH_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
    const model = process.env.BENCH_MODEL || 'gpt-4.1';
    if (!apiKey) {
      throw new Error(
        'Tier 2 live mode requires --model-config <json>, --model-from-data <dir>, or BENCH_API_KEY / OPENAI_API_KEY env var.',
      );
    }
    loaded = {
      version: 1,
      providers: [
        {
          id: 'p-bench',
          name: 'BenchProvider',
          apiFormat: 'openai',
          baseUrl,
          apiKey,
        },
      ],
      profiles: [
        {
          id: 'prof-bench',
          name: model,
          providerId: 'p-bench',
          model,
          contextWindowTokens: 128_000,
        },
      ],
      defaultRoute: {
        profileId: 'prof-bench',
        effort: 'default',
        fallbacks: [],
      },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {
        voiceCall: {
          profileId: 'prof-bench',
          effort: 'default',
        },
      },
    };
  }

  return opts.profile ? selectModelProfile(loaded, opts.profile) : loaded;
}

export function extractSecretNeedles(config: ModelRoutingConfig): string[] {
  const needles: string[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim().replace(/^Bearer\s+/i, '');
    if (trimmed.length >= 6 && !seen.has(trimmed)) {
      seen.add(trimmed);
      needles.push(trimmed);
    }
  };
  for (const p of config.providers ?? []) {
    add(p.apiKey);
    const headers = (p as { headers?: Record<string, unknown> }).headers;
    if (headers && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) {
        if (/auth|key|token|secret/i.test(k)) add(v);
      }
    }
  }
  return needles;
}
