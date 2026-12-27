import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { dedupeVoiceStepContinuation } from '../src/kernel/voice-tools.js';

const servers: HostServer[] = [];
const mockServers: Array<{ close: () => Promise<void> }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  await Promise.allSettled(mockServers.splice(0).map((m) => m.close()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedCall {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_calls?: unknown[] }>;
}

function writeSseReply(res: http.ServerResponse, reply: string) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-voice',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-voice',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 60, completion_tokens: 10, total_tokens: 70 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeSseTextAndToolCall(
  res: http.ServerResponse,
  text: string,
  toolCall: { id: string; name: string; arguments: Record<string, unknown> },
) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  if (text) {
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-vt',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
      })}\n\n`,
    );
  }
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-vt',
      object: 'chat.completion.chunk',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: toolCall.id,
                type: 'function',
                function: {
                  name: toolCall.name,
                  arguments: JSON.stringify(toolCall.arguments),
                },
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
      id: 'chatcmpl-vt',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 60, completion_tokens: 15, total_tokens: 75 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function startMockOpenAi(
  handler: (body: RecordedCall, callIndex: number, res: http.ServerResponse) => void | Promise<void>,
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
        await handler(body, idx, res);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      const handle = {
        url: `http://127.0.0.1:${addr.port}/v1`,
        calls,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      };
      mockServers.push(handle);
      resolve(handle);
    });
  });
}

function createServerAndAdmin() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-iso-'));
  tmpDirs.push(dir);
  const server = createHostServer({ dataDir: dir, port: 0, host: '127.0.0.1', forceDemoLlm: false });
  servers.push(server);
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  return { server, admin, dir };
}

describe('dedupeVoiceStepContinuation', () => {
  it('strips exact repeated opening sentence or full duplicate', () => {
    expect(dedupeVoiceStepContinuation('好，我这就帮你开微信。', '好，我这就帮你开微信。')).toBe('');
    expect(dedupeVoiceStepContinuation('好，停了。', '好，停了，不点了，听你的。')).toBe('不点了，听你的。');
    expect(dedupeVoiceStepContinuation('好，停了。', '刚才没点到按钮。')).toBe('刚才没点到按钮。');
  });
});

describe('isolated voice workers, non-blocking execution, and zero stutter', () => {
  it('breaks after step 0 when RunVoiceTask succeeds and step 0 already spoke naturally (zero duplicate speech)', async () => {
    let voiceCalls = 0;
    const mock = await startMockOpenAi((body, _idx, res) => {
      if (body.model === 'voice-fast-chat') {
        voiceCalls++;
        writeSseTextAndToolCall(res, '好，我这就帮你开微信。', {
          id: 'call_rv_1',
          name: 'RunVoiceTask',
          arguments: { task: '打开微信', includeLiveScreen: true },
        });
        return;
      }
      writeSseReply(res, '微信已经打开了。');
    });

    const { server, admin } = createServerAndAdmin();
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [
          { id: 'prof-primary', name: 'Primary', providerId: 'p-mock', model: 'gpt-4o' },
          { id: 'prof-voice', name: 'VoiceFast', providerId: 'p-mock', model: 'voice-fast-chat' },
        ],
        defaultRoute: { profileId: 'prof-primary', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: { voiceCall: { profileId: 'prof-voice', effort: 'default' } },
      },
      'ok',
      null,
    );

    // Distinct valid PNG headers/payloads for frame 1 vs frame 2
    const frame1 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const frame2 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const deltas: string[] = [];
    const res = await server.kernel.streamVoiceTurn(
      'main',
      admin.id,
      '帮我开一下微信',
      (d) => deltas.push(d),
      undefined,
      [],
      {
        images: [
          { mimeType: 'image/png', base64: frame1 },
          { mimeType: 'image/png', base64: frame2 },
        ],
        note: 'app: "WeChat"',
      },
    );

    expect(res.ok).toBe(true);
    expect(res.dispatchedVoiceTask).toBe(true);
    expect(voiceCalls).toBe(1);
    expect(res.text).toBe('好，我这就帮你开微信。');
    expect(deltas.join('')).toBe('好，我这就帮你开微信。');

    // Wait for worker completion and verify single in-memory frame + zero main-chat pollution
    await new Promise((r) => setTimeout(r, 150));
    const workerCall = mock.calls.find((c) => c.model === 'gpt-4o');
    expect(workerCall).toBeTruthy();
    const userMsg = workerCall?.messages.find((m) => m.role === 'user');
    const contentParts = Array.isArray(userMsg?.content) ? userMsg.content : [];
    const imageParts = contentParts.filter((p) => (p as { type?: string }).type === 'image_url');
    expect(imageParts.length).toBe(1);
    expect(JSON.stringify(imageParts[0])).toContain(frame2);

    const tail = server.db.getTranscriptTail('main', undefined, 20).entries;
    expect(tail.some((e) => e.kind === 'user-attachment')).toBe(false);
    expect(tail.some((e) => String((e as { content?: string }).content ?? '').includes('[语音通话派单]'))).toBe(false);
  });

  it('dedupes CancelVoiceTask step 0 speech without calling step 1 and leaves chat workers running', async () => {
    let voiceCalls = 0;
    const mock = await startMockOpenAi((body, _idx, res) => {
      if (body.model === 'voice-fast-chat') {
        voiceCalls++;
        writeSseTextAndToolCall(res, '好，停了。', {
          id: 'call_cv_1',
          name: 'CancelVoiceTask',
          arguments: { reason: 'caller said stop' },
        });
        return;
      }
      writeSseReply(res, 'done');
    });

    const { server, admin } = createServerAndAdmin();
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-voice', name: 'VoiceFast', providerId: 'p-mock', model: 'voice-fast-chat' }],
        defaultRoute: { profileId: 'prof-voice', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const kernelAny = server.kernel as unknown as {
      subagents: {
        registerAndRun: (
          params: Record<string, unknown>,
          exec: (ctx: { signal: AbortSignal }) => Promise<{ ok: boolean; result: string }>,
        ) => { record: { id: string; status: string } };
        getSubagent: (id: string) => { status: string } | undefined;
      };
    };
    const chatWorker = kernelAny.subagents.registerAndRun(
      {
        parentAgentId: 'main',
        conversationAgentId: 'main',
        subagentType: 'generalPurpose',
        prompt: 'chat background task',
        background: true,
        origin: 'chat',
      },
      (ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve({ ok: false, result: '' }), { once: true });
        }),
    );
    const voiceWorker = kernelAny.subagents.registerAndRun(
      {
        parentAgentId: 'main',
        conversationAgentId: 'main',
        subagentType: 'computerUse',
        prompt: 'voice gui task',
        background: true,
        origin: 'voice',
      },
      (ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve({ ok: false, result: '' }), { once: true });
        }),
    );

    const deltas: string[] = [];
    const res = await server.kernel.streamVoiceTurn('main', admin.id, '别点了', (d) => deltas.push(d));
    await new Promise((r) => setTimeout(r, 30));

    expect(res.ok).toBe(true);
    expect(voiceCalls).toBe(1);
    expect(res.text).toBe('好，停了。');
    expect(deltas.join('')).toBe('好，停了。');
    expect(kernelAny.subagents.getSubagent(voiceWorker.record.id)?.status).toBe('aborted');
    expect(kernelAny.subagents.getSubagent(chatWorker.record.id)?.status).toBe('running');
  });

  it('delivers SteerVoiceTask into active voice worker and keeps voice completion out of main chat wakeups', async () => {
    let voiceCalls = 0;
    const mock = await startMockOpenAi((body, _idx, res) => {
      if (body.model === 'voice-fast-chat') {
        voiceCalls++;
        if (voiceCalls === 1) {
          writeSseTextAndToolCall(res, '行，我改成打开 Safari。', {
            id: 'call_sv_1',
            name: 'SteerVoiceTask',
            arguments: { instruction: '不要点微信了，改成打开 Safari' },
          });
          return;
        }
        writeSseReply(res, '好。');
        return;
      }
      writeSseReply(res, 'ok');
    });

    const { server, admin } = createServerAndAdmin();
    const notices: Array<{ kind: string; summary: string; origin?: string; subagentId?: string }> = [];
    server.kernel.setVoiceMainThreadNoticeHandler((n) => notices.push(n));
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-voice', name: 'VoiceFast', providerId: 'p-mock', model: 'voice-fast-chat' }],
        defaultRoute: { profileId: 'prof-voice', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const kernelAny = server.kernel as unknown as {
      subagents: {
        registerAndRun: (
          params: Record<string, unknown>,
          exec: (ctx: { signal: AbortSignal; drainSteers: () => string[] }) => Promise<{ ok: boolean; result: string }>,
        ) => { record: { id: string } };
      };
    };
    const receivedSteers: string[] = [];
    let releaseWorker!: () => void;
    const w = kernelAny.subagents.registerAndRun(
      {
        parentAgentId: 'main',
        conversationAgentId: 'main',
        subagentType: 'computerUse',
        prompt: 'open app',
        background: true,
        origin: 'voice',
      },
      async (ctx) => {
        await new Promise<void>((resolve) => {
          releaseWorker = resolve;
        });
        receivedSteers.push(...ctx.drainSteers());
        return { ok: true, result: 'Safari 已经打开啦。' };
      },
    );

    const res = await server.kernel.streamVoiceTurn('main', admin.id, '改成打开 Safari', () => {});
    expect(res.ok).toBe(true);
    expect(voiceCalls).toBe(1);
    releaseWorker();
    await new Promise((r) => setTimeout(r, 80));

    expect(receivedSteers).toEqual(['不要点微信了，改成打开 Safari']);
    expect(notices.some((n) => n.kind === 'task-completed' && n.origin === 'voice' && n.subagentId === w.record.id)).toBe(true);
    // Main chat transcript must NOT receive a hidden wakeup reply for voice-origin worker completion
    const tail = server.db.getTranscriptTail('main', undefined, 20).entries;
    expect(tail.some((e) => String((e as { content?: string }).content ?? '').includes('[A background task just completed]'))).toBe(false);
  });

  it('runs step 1 cleanly when step 0 produces no speech and emits fallback only if step 1 is empty', async () => {
    let voiceCalls = 0;
    const mock = await startMockOpenAi((_body, _idx, res) => {
      voiceCalls++;
      if (voiceCalls === 1) {
        writeSseTextAndToolCall(res, '', {
          id: 'call_silent_rv',
          name: 'RunVoiceTask',
          arguments: { task: '查一下天气', includeLiveScreen: false },
        });
        return;
      }
      writeSseReply(res, '好，我帮你查着，你继续说。');
    });

    const { server, admin } = createServerAndAdmin();
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-voice', name: 'VoiceFast', providerId: 'p-mock', model: 'voice-fast-chat' }],
        defaultRoute: { profileId: 'prof-voice', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const res = await server.kernel.streamVoiceTurn('main', admin.id, '帮我查天气', () => {});
    expect(res.ok).toBe(true);
    expect(voiceCalls).toBe(2);
    expect(res.text).toBe('好，我帮你查着，你继续说。');
  });

  it('configures Windows PowerShell CUA workers and fallbacks with UTF-8 no-BOM encoding', () => {
    const repoRoot = path.resolve(__dirname, '../../..');
    for (const rel of [
      'desktop/src/main/win-cua-worker.ts',
      'packages/host/src/box/win-cua-worker.ts',
      'desktop/src/main/cua-driver.ts',
      'packages/host/src/box/host-os-drivers.ts',
    ]) {
      const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      expect(src).toContain('UTF8Encoding($false)');
    }
  });
});
