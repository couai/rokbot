import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { VoiceSidecarState, type VoiceCallTurnInput } from '../src/kernel/voice-tools.js';
import { ScenarioKeySchema } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';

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
  tools?: Array<{ type: string; function?: { name: string } }>;
  reasoning_effort?: string;
}

type MockHandler = (
  body: RecordedCall,
  callIndex: number,
  res: http.ServerResponse,
) => void | Promise<void>;

function writeSseReply(res: http.ServerResponse, reply: string, usage = true) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-voice-test',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-voice-test',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      ...(usage ? { usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 } } : {}),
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
      id: 'chatcmpl-voice-tool',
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
      id: 'chatcmpl-voice-tool',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function startMockOpenAi(handler?: MockHandler) {
  return new Promise<{ url: string; calls: RecordedCall[]; close: () => Promise<void> }>((resolve) => {
    const calls: RecordedCall[] = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedCall;
        const idx = calls.length;
        calls.push(body);
        if (handler) {
          await handler(body, idx, res);
          return;
        }
        writeSseReply(res, `Reply from ${body.model}`);
        return;
      }
      res.writeHead(404);
      res.end();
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-route-'));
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

function getToolNames(call: RecordedCall): string[] {
  return (call.tools ?? []).map((t) => t.function?.name ?? '').filter(Boolean);
}

describe('voice frontdesk architecture & dedicated voice call model routing', () => {
  it('uses scenarioRoutes.voiceCall with sanitized history and lightweight orchestration tools only', async () => {
    expect(ScenarioKeySchema.safeParse('voiceCall').success).toBe(true);

    const mock = await startMockOpenAi();
    const { server, admin } = createServerAndAdmin();

    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [
          { id: 'prof-primary', name: 'Primary', providerId: 'p-mock', model: 'primary-heavy-model' },
          { id: 'prof-voice', name: 'VoiceFast', providerId: 'p-mock', model: 'voice-fast-chat' },
        ],
        defaultRoute: { profileId: 'prof-primary', effort: 'medium', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {
          voiceCall: { profileId: 'prof-voice', effort: 'default' },
        },
      },
      'ok',
      null,
    );

    // Seed main transcript with text + tool-call/tool-result entries
    server.db.appendTranscriptEntry('main', {
      id: 'u-1',
      kind: 'message',
      role: 'user',
      content: 'Remember my favorite tea is oolong.',
    } as never);
    server.db.appendTranscriptEntry('main', {
      id: 'tc-1',
      kind: 'tool-call',
      toolCallId: 'call_1',
      name: 'HostSystemInfo',
      input: {},
    } as never);
    server.db.appendTranscriptEntry('main', {
      id: 'tr-1',
      kind: 'tool-result',
      toolCallId: 'call_1',
      output: { platform: 'linux' },
      isError: false,
    } as never);
    server.db.appendTranscriptEntry('main', {
      id: 'a-1',
      kind: 'message',
      role: 'assistant',
      content: 'Got it, I will remember oolong tea.',
    } as never);

    const deltas: string[] = [];
    const res = await server.kernel.streamVoiceTurn(
      'main',
      admin.id,
      'What tea do I like?',
      (d) => deltas.push(d),
      undefined,
      [
        { speaker: 'user', text: 'Hey there' },
        { speaker: 'assistant', text: 'Hi, how can I help?' },
      ],
    );

    expect(res.ok).toBe(true);
    expect(res.text).toBe('Reply from voice-fast-chat');
    expect(deltas.join('')).toBe('Reply from voice-fast-chat');

    expect(mock.calls).toHaveLength(1);
    const call = mock.calls[0]!;
    expect(call.model).toBe('voice-fast-chat');
    // Only lightweight isolated voice worker tools are exposed (never heavy computer/box tools)
    const toolNames = getToolNames(call);
    expect(toolNames).toContain('RunVoiceTask');
    expect(toolNames).toContain('SteerVoiceTask');
    expect(toolNames).toContain('CheckVoiceTaskStatus');
    expect(toolNames).toContain('CancelVoiceTask');
    expect(toolNames).toContain('EndVoiceCall');
    expect(toolNames).not.toContain('HostSystemInfo');
    expect(toolNames).not.toContain('box_exec');
    // Tool history must be stripped in voice frontdesk mode
    expect(call.messages.some((m) => m.role === 'tool')).toBe(false);
    expect(call.messages.some((m) => Array.isArray(m.tool_calls) && m.tool_calls.length > 0)).toBe(false);
    // Prior text conversation + prior call turns are preserved
    const serialized = JSON.stringify(call.messages);
    expect(serialized).toContain('oolong');
    expect(serialized).toContain('Hi, how can I help?');
    expect(serialized).toContain('[Voice call live status]');

    // Usage recorded under kind='voice' with the voiceCall model
    const usageRows = server.db.db
      .prepare("SELECT model, kind FROM token_usage_events WHERE kind = 'voice'")
      .all() as Array<{ model: string; kind: string }>;
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]?.model).toBe('voice-fast-chat');
  });

  it('replays full caller envelopes and anchors a runtime change once, even during concurrent chat activity', async () => {
    const mock = await startMockOpenAi();
    const { server, admin } = createServerAndAdmin();
    server.db.saveModelConfig({
      version: 1,
      providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
      profiles: [{ id: 'mock', name: 'Mock', providerId: 'p-mock', model: 'mock' }],
      defaultRoute: { profileId: 'mock', effort: 'default', fallbacks: [] },
      botRoutes: {}, scenarioRoutes: {},
    }, 'ok', null);
    const session = new VoiceSidecarState();
    const prior: VoiceCallTurnInput[] = [];
    const speak = async (text: string) => {
      const caller: VoiceCallTurnInput = { speaker: 'user', text };
      const result = await server.kernel.streamVoiceTurn('main', admin.id, text, () => {}, undefined, prior,
        undefined, { responseId: 'voice-' + prior.length, session, caller });
      expect(result.ok).toBe(true);
      prior.push(caller, { speaker: 'assistant', text: result.text });
    };
    server.db.setHostSettings(admin.id, 'admin', { userTimeZone: 'Asia/Shanghai' });
    await speak('First question');
    const key = 'main:main:parent:voice';
    const first = server.db.getPromptBaseline(key)!;
    server.db.setHostSettings(admin.id, 'admin', { userTimeZone: 'America/Toronto' });
    server.db.appendTranscriptEntry('main', {
      kind: 'message', id: 'parallel', role: 'user', content: 'parallel text chat', timestampMs: Date.now(),
    } as never);
    await speak('Second question');
    const updated = server.db.getPromptBaseline(key)!;
    expect(updated.lastRuntimeDigest).not.toBe(first.lastRuntimeDigest);
    expect(updated.lastRuntimeSectionsJson).toContain('America/Toronto');
    expect(updated.pinnedSystemPrompt).toBe(first.pinnedSystemPrompt);
    await speak('Third question');
    for (let i = 1; i < mock.calls.length; i++) {
      const prev = mock.calls[i - 1]!.messages;
      const current = mock.calls[i]!.messages;
      expect(JSON.stringify(current.slice(0, prev.length))).toBe(JSON.stringify(prev));
      expect(JSON.stringify(current)).not.toContain('parallel text chat');
      expect(current.filter((m) => m.role === 'user' && String(m.content).includes('<system-reminder>'))).toHaveLength(1);
    }
    expect(mock.calls[1]!.messages.at(-1)?.content).toContain('Time zone: America/Toronto');
    expect(mock.calls[2]!.messages.at(-1)?.content).not.toContain('<system-reminder>');
    expect(JSON.stringify(prior)).not.toContain('Voice call live status');
    expect(server.db.getActiveTranscriptAfterSeq('main', 0, 100).some((e) => e.kind === 'runtime-context')).toBe(false);
  });

  it('defaults to Bot model (with sanitized history and lightweight tools) when no voice model is set', async () => {
    const mock = await startMockOpenAi();
    const { server, admin } = createServerAndAdmin();

    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [
          { id: 'prof-default', name: 'Default', providerId: 'p-mock', model: 'default-model' },
          { id: 'prof-bot', name: 'BotModel', providerId: 'p-mock', model: 'bot-own-model' },
        ],
        defaultRoute: { profileId: 'prof-default', effort: 'high', fallbacks: [] },
        botRoutes: { main: { profileId: 'prof-bot', effort: 'high', fallbacks: [] } },
        botVoiceRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const res = await server.kernel.streamVoiceTurn('main', admin.id, 'Hello', () => {});
    expect(res.ok).toBe(true);
    expect(res.text).toBe('Reply from bot-own-model');
    expect(mock.calls).toHaveLength(1);
    const call = mock.calls[0]!;
    expect(call.model).toBe('bot-own-model');
    // High effort inherited from main chat route is downgraded for low-latency voice turns
    expect(call.reasoning_effort).toBe('low');
    const toolNames = getToolNames(call);
    expect(toolNames).toContain('RunVoiceTask');
    expect(toolNames).not.toContain('HostSystemInfo');
  });

  it('enforces precedence botVoiceRoutes > scenarioRoutes.voiceCall > botRoutes > defaultRoute and skips stale IDs', async () => {
    const mock = await startMockOpenAi();
    const { server, admin } = createServerAndAdmin();

    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [
          { id: 'prof-default', name: 'Default', providerId: 'p-mock', model: 'default-model' },
          { id: 'prof-bot', name: 'Bot', providerId: 'p-mock', model: 'bot-model' },
          { id: 'prof-global-voice', name: 'GlobalVoice', providerId: 'p-mock', model: 'global-voice-model' },
          { id: 'prof-bot-voice', name: 'BotVoice', providerId: 'p-mock', model: 'bot-voice-model' },
        ],
        defaultRoute: { profileId: 'prof-default', effort: 'default', fallbacks: [] },
        botRoutes: { main: { profileId: 'prof-bot', effort: 'default', fallbacks: [] } },
        botVoiceRoutes: { main: { profileId: 'prof-bot-voice', effort: 'default' } },
        scenarioRoutes: { voiceCall: { profileId: 'prof-global-voice', effort: 'default' } },
      },
      'ok',
      null,
    );

    const r1 = await server.kernel.streamVoiceTurn('main', admin.id, 'hi 1', () => {});
    expect(r1.text).toBe('Reply from bot-voice-model');

    // Stale botVoiceRoutes entry falls back to global scenarioRoutes.voiceCall
    server.db.mutateModelConfig((cfg) => {
      cfg.botVoiceRoutes = { main: { profileId: 'prof-stale-missing', effort: 'default' } };
      return { config: cfg, result: null };
    });
    const r2 = await server.kernel.streamVoiceTurn('main', admin.id, 'hi 2', () => {});
    expect(r2.text).toBe('Reply from global-voice-model');

    // Stale global scenarioRoutes.voiceCall falls back to botRoutes[main]
    server.db.mutateModelConfig((cfg) => {
      cfg.botVoiceRoutes = {};
      cfg.scenarioRoutes = { voiceCall: { profileId: 'prof-deleted-global', effort: 'default' } };
      return { config: cfg, result: null };
    });
    const r3 = await server.kernel.streamVoiceTurn('main', admin.id, 'hi 3', () => {});
    expect(r3.text).toBe('Reply from bot-model');
  });

  it('normalizes leading assistant turns and merges consecutive same-role turns even without a dedicated voice route', async () => {
    const mock = await startMockOpenAi();
    const { server, admin } = createServerAndAdmin();

    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-primary', name: 'Primary', providerId: 'p-mock', model: 'primary-model' }],
        defaultRoute: { profileId: 'prof-primary', effort: 'medium', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    server.db.appendTranscriptEntry('main', {
      id: 'u-0',
      kind: 'message',
      role: 'user',
      content: 'Oldest user message (dropped by slice)',
    } as never);
    server.db.appendTranscriptEntry('main', {
      id: 'a-0',
      kind: 'message',
      role: 'assistant',
      content: 'Leading assistant after slice (must be dropped)',
    } as never);
    for (let i = 1; i <= 4; i++) {
      server.db.appendTranscriptEntry('main', {
        id: `u-${i}`,
        kind: 'message',
        role: 'user',
        content: `User turn ${i}`,
      } as never);
      server.db.appendTranscriptEntry('main', {
        id: `a-${i}`,
        kind: 'message',
        role: 'assistant',
        content: `Assistant turn ${i}`,
      } as never);
    }
    server.db.appendTranscriptEntry('main', {
      id: 'u-tool-a',
      kind: 'message',
      role: 'user',
      content: 'Check disk space',
    } as never);
    server.db.appendTranscriptEntry('main', {
      id: 'tc-only',
      kind: 'tool-call',
      toolCallId: 'call_only',
      name: 'HostSystemInfo',
      input: {},
    } as never);
    server.db.appendTranscriptEntry('main', {
      id: 'tr-only',
      kind: 'tool-result',
      toolCallId: 'call_only',
      output: { ok: true },
      isError: false,
    } as never);
    server.db.appendTranscriptEntry('main', {
      id: 'u-tool-b',
      kind: 'message',
      role: 'user',
      content: 'And check memory too',
    } as never);
    server.db.appendTranscriptEntry('main', {
      id: 'a-last',
      kind: 'message',
      role: 'assistant',
      content: 'All healthy.',
    } as never);

    const res = await server.kernel.streamVoiceTurn(
      'main',
      admin.id,
      'Final caller question',
      () => {},
      undefined,
      [
        { speaker: 'assistant', text: 'Adjacent assistant call turn' },
        { speaker: 'user', text: 'First call user turn' },
        { speaker: 'user', text: 'Second call user turn' },
      ],
    );

    expect(res.ok).toBe(true);
    expect(mock.calls).toHaveLength(1);
    const nonSys = mock.calls[0]!.messages.filter((m) => m.role !== 'system');
    expect(nonSys.length).toBeGreaterThan(0);
    expect(nonSys[0]!.role).toBe('user');
    expect(JSON.stringify(nonSys)).not.toContain('Leading assistant after slice');
    for (let i = 1; i < nonSys.length; i++) {
      expect(nonSys[i]!.role).not.toBe(nonSys[i - 1]!.role);
    }
    const mergedToolUsers = nonSys.find(
      (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('Check disk space'),
    );
    expect(String(mergedToolUsers?.content ?? '')).toMatch(
      /Check disk space(?:\n\n\[Local time: [^\]]+\])?\n\nAnd check memory too/,
    );
    const finalUser = nonSys[nonSys.length - 1]!;
    expect(finalUser.role).toBe('user');
    expect(String(finalUser.content)).toContain('First call user turn\n\nSecond call user turn\n\n[Voice call');
    expect(String(finalUser.content)).toContain('Final caller question');
  });

  it('runs action requests in an isolated voice worker via RunVoiceTask with zero main-chat pollution', async () => {
    let voiceCalls = 0;
    const mock = await startMockOpenAi((body, _idx, res) => {
      if (body.model === 'voice-fast-chat') {
        if (voiceCalls === 0) {
          voiceCalls++;
          writeSseToolCall(res, {
            id: 'call_dispatch_1',
            name: 'RunVoiceTask',
            arguments: { task: '打开 MBP 上的 Safari 检查当前网页', includeLiveScreen: true },
          });
          return;
        }
        writeSseReply(res, '好，我这就帮你打开 Safari。');
        return;
      }
      writeSseReply(res, 'Safari 已经打开了。');
    });

    const { server, admin } = createServerAndAdmin();
    const notices: Array<{ agentId: string; userId: string; kind: string; summary: string; origin?: string }> = [];
    server.kernel.setVoiceMainThreadNoticeHandler((n) => notices.push(n));
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [
          { id: 'prof-primary', name: 'Primary', providerId: 'p-mock', model: 'primary-heavy-model' },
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

    const fakePngBase64 = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
    const res = await server.kernel.streamVoiceTurn(
      'main',
      admin.id,
      '帮我操作 MBP 打开 Safari',
      () => {},
      undefined,
      [],
      { images: [{ mimeType: 'image/png', base64: fakePngBase64 }], note: 'app: "Finder"' },
    );

    expect(res.ok).toBe(true);
    expect(res.dispatchedVoiceTask).toBe(true);
    expect(res.voiceWorkerId).toBeTruthy();
    expect(res.dispatchedToMainThread).toBeUndefined();
    expect(res.text).toContain('Safari');

    // Wait for isolated voice worker to finish
    await new Promise((r) => setTimeout(r, 150));
    const tail = server.db.getTranscriptTail('main', undefined, 20).entries;
    expect(tail.some((e) => e.kind === 'user-attachment')).toBe(false);
    expect(
      tail.some((e) => String((e as { content?: string }).content ?? '').includes('[语音通话派单]')),
    ).toBe(false);
    expect(mock.calls.some((c) => c.model === 'primary-heavy-model')).toBe(true);
    expect(notices.some((n) => n.kind === 'task-completed' && n.origin === 'voice')).toBe(true);
  });

  it('handles CancelVoiceTask and injects [Voice call live status] including pending approvals', async () => {
    let voiceCalls = 0;
    const mock = await startMockOpenAi((_body, _idx, res) => {
      if (voiceCalls === 0) {
        voiceCalls++;
        writeSseToolCall(res, {
          id: 'call_cancel_1',
          name: 'CancelVoiceTask',
          arguments: { reason: 'user asked to stop' },
        });
        return;
      }
      writeSseReply(res, '已为你停止。');
    });

    const { server, admin } = createServerAndAdmin();
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-primary', name: 'Primary', providerId: 'p-mock', model: 'voice-model' }],
        defaultRoute: { profileId: 'prof-primary', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const now = Date.now();
    server.db.db
      .prepare(
        `INSERT INTO approvals (id, agent_id, entry_id, approval_type, tool_name, action_signature, tool_args_json, status, expires_at_ms, created_at_ms)
         VALUES (?, 'main', 'entry-1', 'cua-approval', 'cua_click', 'sig-1', '{}', 'pending', ?, ?)`,
      )
      .run('apr-voice-1', now + 60_000, now);

    const res = await server.kernel.streamVoiceTurn('main', admin.id, '停一下别点了', () => {});
    expect(res.ok).toBe(true);
    expect(res.text).toContain('停止');
    const firstPrompt = String(mock.calls[0]?.messages.at(-1)?.content ?? '');
    expect(firstPrompt).toContain('[Voice call live status]');
    expect(firstPrompt).toContain('waiting for user approval (cua_click)');
  });

  it('retries Step 0 once without tools when provider rejects tools with HTTP 400', async () => {
    let attempt = 0;
    const mock = await startMockOpenAi((body, _idx, res) => {
      if (attempt === 0 && Array.isArray(body.tools) && body.tools.length > 0) {
        attempt++;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Model does not support tools parameter' } }));
        return;
      }
      writeSseReply(res, 'Retry without tools succeeded');
    });

    const { server, admin } = createServerAndAdmin();
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [{ id: 'prof-primary', name: 'Primary', providerId: 'p-mock', model: 'no-tools-local' }],
        defaultRoute: { profileId: 'prof-primary', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const res = await server.kernel.streamVoiceTurn('main', admin.id, 'Hello local model', () => {});
    expect(res.ok).toBe(true);
    expect(res.text).toBe('Retry without tools succeeded');
    expect(mock.calls).toHaveLength(2);
    expect((mock.calls[0]!.tools ?? []).length).toBeGreaterThan(0);
    expect((mock.calls[1]!.tools ?? []).length).toBe(0);
  });

  it('surfaces real voice LLM errors and empty replies via WS instead of fake buildVoiceReply template', async () => {
    const mock = await startMockOpenAi((_body, idx, res) => {
      if (idx === 0) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'local backend crashed' } }));
        return;
      }
      // Second call: reasoning-only reply (no spoken text)
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-think-only',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: '<think>still thinking</think>' }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-think-only',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const { server, admin } = createServerAndAdmin();
    await server.start(false);
    // Keyless local provider on botRoutes while defaultRoute stays prov-demo
    server.db.saveModelConfig(
      {
        version: 1,
        providers: [
          { id: 'prov-demo', name: 'Demo', apiFormat: 'openai', baseUrl: 'demo://local', apiKey: '' },
          { id: 'p-local-qwen', name: 'LocalQwen', apiFormat: 'openai', baseUrl: mock.url, apiKey: '' },
        ],
        profiles: [
          { id: 'prof-demo', name: 'Demo', providerId: 'prov-demo', model: 'rokbot-demo-1' },
          { id: 'prof-qwen', name: 'Local Qwen', providerId: 'p-local-qwen', model: 'local-qwen4' },
        ],
        defaultRoute: { profileId: 'prof-demo', effort: 'default', fallbacks: [] },
        botRoutes: { main: { profileId: 'prof-qwen', effort: 'default', fallbacks: [] } },
        botVoiceRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    // Keyless localhost provider on botRoutes must NOT be treated as demo mode
    expect(server.kernel.isDemoVoiceRoute('main')).toBe(false);

    const sess = server.voice.createSession({
      agentId: 'main',
      userId: admin.id,
      deviceId: 'dev-ws-err',
      origin: server.url,
    });
    const ws = new WebSocket(sess.websocketUrl, ['realtime', `xai-client-secret.${sess.clientSecret}`]);
    const events: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    ws.on('message', (raw) => {
      events.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
    });

    const waitForCount = async (pred: () => boolean, timeoutMs = 4000) => {
      const start = Date.now();
      while (!pred() && Date.now() - start < timeoutMs) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(pred()).toBe(true);
    };

    // Turn 1: HTTP 500 error -> error event (voice_llm_failed), response.done(failed), NO fake template
    ws.send(
      JSON.stringify({
        type: 'conversation.item.create',
        item: { role: 'user', content: [{ type: 'input_text', text: '操作MBP' }] },
      }),
    );
    await waitForCount(() => events.filter((e) => e.type === 'response.done').length >= 1);
    const err1 = events.find((e) => e.type === 'error');
    expect(err1).toBeTruthy();
    expect(err1?.code).toBe('voice_llm_failed');
    expect(JSON.stringify(events)).not.toContain('已收到你的语音消息');

    // Turn 2: reasoning-only empty reply -> error event (voice_empty_reply), NO fake template
    ws.send(
      JSON.stringify({
        type: 'conversation.item.create',
        item: { role: 'user', content: [{ type: 'input_text', text: '还是没有反应' }] },
      }),
    );
    await waitForCount(() => events.filter((e) => e.type === 'response.done').length >= 2);
    const err2 = events.filter((e) => e.type === 'error')[1];
    expect(err2?.code).toBe('voice_empty_reply');
    expect(String(err2?.message ?? '')).toContain('reasoning');
    expect(JSON.stringify(events)).not.toContain('已收到你的语音消息');

    ws.close();
  });

  it('persists and clears voice call models via HTTP endpoints /local/model/summary, /voice-call-route, and /agents/:id/voice-model', async () => {
    const mock = await startMockOpenAi();
    const { server } = createServerAndAdmin();
    await server.start(false);
    const token = server.auth.login(
      { deviceName: 'Test', platform: 'desktop', clientDeviceId: 'voice-api-dev', username: 'admin', password: 'password123' },
      server.url,
    ).token;

    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [
          { id: 'prof-primary', name: 'Primary', providerId: 'p-mock', model: 'primary-model' },
          { id: 'prof-voice', name: 'Voice', providerId: 'p-mock', model: 'voice-model' },
        ],
        defaultRoute: { profileId: 'prof-primary', effort: 'default', fallbacks: [] },
        botRoutes: {},
        botVoiceRoutes: {},
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const setGlobal = await fetch(`${server.url}/local/model/voice-call-route`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'prof-voice', effort: 'low' }),
    });
    expect(setGlobal.status).toBe(200);
    expect(await setGlobal.json()).toMatchObject({
      ok: true,
      voiceCallRoute: { profileId: 'prof-voice', effort: 'low' },
    });

    const setBot = await fetch(`${server.url}/local/agents/main/voice-model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'prof-primary', effort: 'minimal' }),
    });
    expect(setBot.status).toBe(200);
    expect(await setBot.json()).toMatchObject({
      ok: true,
      agentId: 'main',
      route: { profileId: 'prof-primary', effort: 'minimal' },
    });

    const sumRes = await fetch(`${server.url}/local/model/summary`, { headers });
    expect(sumRes.status).toBe(200);
    const sumJson = (await sumRes.json()) as Record<string, unknown>;
    expect(sumJson.voiceCallRoute).toEqual({ profileId: 'prof-voice', effort: 'low' });
    expect((sumJson.botVoiceRoutes as Record<string, unknown>)?.main).toEqual({
      profileId: 'prof-primary',
      effort: 'minimal',
    });

    const clearBot = await fetch(`${server.url}/local/agents/main/voice-model`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: null }),
    });
    expect(clearBot.status).toBe(200);
    expect(await clearBot.json()).toMatchObject({ ok: true, agentId: 'main', route: null });
  });
});
