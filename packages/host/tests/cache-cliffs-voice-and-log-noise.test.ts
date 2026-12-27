import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OMITTED_PAGE_STATE_NOTE,
  OMITTED_TOOL_RESULT_MARKER,
  pruneHistoricalToolResults,
} from '../src/kernel/context-pruning.js';
import { computeActiveTranscriptWindow, stablePrefixMessageDigest } from '../src/kernel/kernel.js';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { capVoiceReasoningEffort } from '../src/kernel/voice-tools.js';
import { AgyRemoteEventBridge } from '../src/plugins/agy-remote.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  synthesizeSpeechFromConfigWithResult,
  synthesizeSpeechStreamFromConfig,
} from '../src/server/external-services.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedCall {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[] }>;
  tools?: Array<{ type: string; function?: { name: string } }>;
  reasoning_effort?: string;
}

function writeSseReply(res: http.ServerResponse, reply: string) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeSseToolCall(
  res: http.ServerResponse,
  toolCall: { id: string; name: string; arguments: Record<string, unknown> },
) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-tool',
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: toolCall.id,
                type: 'function',
                function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-tool',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 120, completion_tokens: 16, total_tokens: 136 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function startMockOpenAi(
  handler: (body: RecordedCall, callIndex: number, res: http.ServerResponse) => void,
) {
  return new Promise<{ url: string; calls: RecordedCall[]; close: () => Promise<void> }>((resolve) => {
    const calls: RecordedCall[] = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedCall;
        const idx = calls.length;
        calls.push(body);
        handler(body, idx, res);
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      const close = () => new Promise<void>((r) => srv.close(() => r()));
      mockServers.push({ close });
      resolve({ url: `http://127.0.0.1:${addr.port}/v1`, calls, close });
    });
  });
}

function createServerAndAdmin() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cache-voice-log-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  return { server, admin, dataDir };
}

describe('KV cache cliff fixes, voice cache stability, and log noise suppression', () => {
  it('scales active transcript window by model context size and preserves compact voice window', () => {
    expect(computeActiveTranscriptWindow(409_600)).toEqual({ limit: 1200, windowStride: 320 });
    expect(computeActiveTranscriptWindow(256_000)).toEqual({ limit: 1200, windowStride: 320 });
    expect(computeActiveTranscriptWindow(200_000)).toEqual({ limit: 600, windowStride: 160 });
    expect(computeActiveTranscriptWindow(128_000)).toEqual({ limit: 600, windowStride: 160 });
    expect(computeActiveTranscriptWindow(64_000)).toEqual({ limit: 300, windowStride: 80 });
    expect(computeActiveTranscriptWindow(409_600, { voiceCallMode: true })).toEqual({
      limit: 200,
      windowStride: 64,
    });
  });

  it('gates Phase-2 oversized tool eviction behind maxContextTokens * phase2ActivateRatio while keeping Phase 1 active', () => {
    const big = 'x'.repeat(10_000);
    const snap = 's'.repeat(1_500);
    const msgs: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    for (let i = 0; i < 6; i++) {
      msgs.push({ role: 'tool', toolCallId: `ps-${i}`, name: 'browser_snapshot', content: snap });
    }
    for (let i = 0; i < 9; i++) {
      msgs.push({ role: 'tool', toolCallId: `bx-${i}`, name: 'box_exec', content: big });
    }
    msgs.push({ role: 'user', content: 'latest' });

    // Large window (well below 55%): Phase 1 still evicts stale snapshots, Phase 2 leaves box_exec intact.
    const underBudget = pruneHistoricalToolResults(msgs, {
      enabled: true,
      maxContextTokens: 400_000,
      phase2ActivateRatio: 0.55,
    });
    const underSnapshots = underBudget.filter((m) => m.role === 'tool' && m.name === 'browser_snapshot');
    const underBox = underBudget.filter((m) => m.role === 'tool' && m.name === 'box_exec');
    expect(underSnapshots.some((m) => m.content === OMITTED_PAGE_STATE_NOTE)).toBe(true);
    expect(underBox.every((m) => !m.content.includes(OMITTED_TOOL_RESULT_MARKER))).toBe(true);

    // Small window (>= 55%): Phase 2 evicts oldest oversized outputs in batches.
    const overBudget = pruneHistoricalToolResults(msgs, {
      enabled: true,
      maxContextTokens: 40_000,
      phase2ActivateRatio: 0.55,
    });
    const overBox = overBudget.filter((m) => m.role === 'tool' && m.name === 'box_exec');
    expect(overBox.some((m) => m.content.includes(OMITTED_TOOL_RESULT_MARKER))).toBe(true);

    // Omitting maxContextTokens preserves unconditional legacy behavior.
    const legacy = pruneHistoricalToolResults(msgs, { enabled: true });
    const legacyBox = legacy.filter((m) => m.role === 'tool' && m.name === 'box_exec');
    expect(legacyBox.some((m) => m.content.includes(OMITTED_TOOL_RESULT_MARKER))).toBe(true);
  });

  it('normalizes tool message isError=false and isError=undefined in stablePrefixMessageDigest', () => {
    const baseUndefined: ChatMessage = {
      role: 'tool',
      toolCallId: 'tc-1',
      name: 'box_exec',
      content: 'ok',
    };
    const baseFalse: ChatMessage = {
      role: 'tool',
      toolCallId: 'tc-1',
      name: 'box_exec',
      content: 'ok',
      isError: false,
    };
    const baseTrue: ChatMessage = {
      role: 'tool',
      toolCallId: 'tc-1',
      name: 'box_exec',
      content: 'ok',
      isError: true,
    };
    expect(stablePrefixMessageDigest(baseFalse)).toBe(stablePrefixMessageDigest(baseUndefined));
    expect(stablePrefixMessageDigest(baseTrue)).not.toBe(stablePrefixMessageDigest(baseUndefined));
  });

  it('preserves default effort on loopback voice routes while keeping high-effort downgrade and explicit overrides', () => {
    // Loopback + default effort + model listing 'none' -> keeps 'default' (omits reasoning_effort).
    expect(
      capVoiceReasoningEffort('default', ['none', 'low', 'medium', 'high'], false, {
        preserveDefaultEffort: true,
      }),
    ).toBe('default');
    expect(
      capVoiceReasoningEffort(undefined, ['none', 'low', 'high'], false, {
        preserveDefaultEffort: true,
      }),
    ).toBe('default');

    // Loopback + high effort -> still downgrades to 'low'.
    expect(
      capVoiceReasoningEffort('high', ['none', 'low', 'medium', 'high'], false, {
        preserveDefaultEffort: true,
      }),
    ).toBe('low');

    // Non-loopback -> still selects 'none' when supported.
    expect(
      capVoiceReasoningEffort('default', ['none', 'low', 'high'], false, {
        preserveDefaultEffort: false,
      }),
    ).toBe('none');

    // Explicit dedicated voice route effort -> always honored.
    expect(
      capVoiceReasoningEffort('medium', ['none', 'low', 'medium'], true, {
        preserveDefaultEffort: true,
      }),
    ).toBe('medium');
  });

  it('omits reasoning_effort on loopback default voice route and keeps identical tools across voice steps 0 and 1', async () => {
    const mock = await startMockOpenAi((_body, idx, res) => {
      if (idx === 0) {
        writeSseToolCall(res, { id: 'call-status-1', name: 'CheckVoiceTaskStatus', arguments: {} });
        return;
      }
      writeSseReply(res, '目前没有正在运行的语音任务。');
    });
    const { server, admin } = createServerAndAdmin();

    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-local', name: 'LocalQwen', apiFormat: 'openai', baseUrl: mock.url, apiKey: '' }],
        profiles: [
          {
            id: 'prof-local',
            name: 'LocalQwen4',
            providerId: 'p-local',
            model: 'huihui-qwen4-35b-a3b-iq4xs',
            efforts: ['none', 'low', 'medium', 'high'],
          },
        ],
        defaultRoute: { profileId: 'prof-local', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const res = await server.kernel.streamVoiceTurn('main', admin.id, '帮我看看后台进度', () => {});
    expect(res.ok).toBe(true);
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[0]!.reasoning_effort).toBeUndefined();
    expect(mock.calls[1]!.reasoning_effort).toBeUndefined();
    expect((mock.calls[0]!.tools ?? []).length).toBeGreaterThan(0);
    expect(mock.calls[1]!.tools).toEqual(mock.calls[0]!.tools);
  });

  it('suppresses offline/disconnected tunnel noise and throttles repeated ECONNREFUSED in AgyRemoteEventBridge', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchJson = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:64670');
    });
    const proxyHttp = vi.fn(async () => {
      throw new Error('AGY desktop tunnel disconnected');
    });

    const offlineSession = {
      info: { userId: 'u1', machineId: 'm-offline', hubOnline: false },
      ws: { readyState: 1, OPEN: 1 },
    };
    const closedSession = {
      info: { userId: 'u1', machineId: 'm-closed', hubOnline: true },
      ws: { readyState: 3, OPEN: 1 },
    };
    const liveDeadLsSession = {
      info: { userId: 'u1', machineId: 'm-dead-ls', hubOnline: true },
      ws: { readyState: 1, OPEN: 1 },
    };

    const bridge = new AgyRemoteEventBridge(
      {} as never,
      {} as never,
      { getInstalled: () => null } as never,
      {
        tunnelHub: {
          setTaskDoneHandler: () => {},
          setSessionConnectHandler: () => {},
          listSessions: () => [offlineSession, closedSession, liveDeadLsSession],
          fetchJson,
          proxyHttp,
        },
        getLocalProxyUrl: async () => null,
      } as never,
      {} as never,
    );

    const bridgeAny = bridge as unknown as {
      stopped: boolean;
      pollTargetTrajectories: (target: unknown) => Promise<void>;
      ensureTunnelSse: (target: unknown) => void;
    };
    bridgeAny.stopped = false;

    // Offline hub or closed ws: skipped silently without RPC or warn.
    await bridgeAny.pollTargetTrajectories({
      kind: 'tunnel',
      key: 'tunnel:u1:m-offline',
      session: offlineSession,
    });
    await bridgeAny.pollTargetTrajectories({
      kind: 'tunnel',
      key: 'tunnel:u1:m-closed',
      session: closedSession,
    });
    expect(fetchJson).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();

    // Tunnel SSE disconnect: suppressed silently.
    bridgeAny.ensureTunnelSse({
      kind: 'tunnel',
      key: 'tunnel:u1:m-dead-ls',
      session: liveDeadLsSession,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(proxyHttp).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();

    // Repeated ECONNREFUSED: logs once, backs off second call, and pollNow clears backoff.
    const deadTarget = {
      kind: 'tunnel',
      key: 'tunnel:u1:m-dead-ls',
      session: liveDeadLsSession,
    };
    await bridgeAny.pollTargetTrajectories(deadTarget);
    await bridgeAny.pollTargetTrajectories(deadTarget);
    expect(fetchJson).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0] ?? '')).toContain('ECONNREFUSED');

    // pollNow clears backoff while throttle still suppresses duplicate warning within 15 min.
    (bridge as unknown as { engine: { getInstalled: () => unknown } }).engine = {
      getInstalled: () => ({ enabled: true, config: {} }),
    };
    await bridge.pollNow();
    expect(fetchJson).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('does not invoke onError or console.error on aborted TTS requests', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tts-abort-'));
    tmpDirs.push(dataDir);
    fs.writeFileSync(
      path.join(dataDir, 'voice.json'),
      JSON.stringify({
        version: 1,
        enabled: true,
        tts: {
          enabled: true,
          provider: 'openai',
          endpoint: 'https://example.invalid/v1/audio/speech',
          apiKey: 'sk-dummy',
          model: 'tts-1',
        },
      }),
    );

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onErrorDirect = vi.fn();
    const onErrorStream = vi.fn();
    const ac = new AbortController();
    ac.abort(new DOMException('barge-in', 'AbortError'));

    const prevVitest = process.env.VITEST;
    try {
      delete process.env.VITEST;

      const directRes = await synthesizeSpeechFromConfigWithResult(dataDir, {
        text: '你好',
        signal: ac.signal,
        onError: onErrorDirect,
        fetchImpl: vi.fn(),
      });
      expect(directRes.ok).toBe(false);
      expect(onErrorDirect).not.toHaveBeenCalled();

      let threw = false;
      try {
        for await (const _chunk of synthesizeSpeechStreamFromConfig(dataDir, {
          text: '你好',
          signal: ac.signal,
          onError: onErrorStream,
          fetchImpl: vi.fn(),
        })) {
          // no-op
        }
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
      expect(onErrorStream).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      if (prevVitest !== undefined) process.env.VITEST = prevVitest;
    }
  });
});
