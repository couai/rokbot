import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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
  tools?: unknown[];
}

function startMockOpenAi() {
  return new Promise<{ url: string; calls: RecordedCall[]; close: () => Promise<void> }>((resolve) => {
    const calls: RecordedCall[] = [];
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedCall;
        calls.push(body);
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        const reply = `Reply from ${body.model}`;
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
            usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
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

describe('voiceCall scenario route (lightweight voice sidecar)', () => {
  it('routes streamVoiceTurn to scenarioRoutes.voiceCall with sanitized history and no tools when configured', async () => {
    expect(ScenarioKeySchema.safeParse('voiceCall').success).toBe(true);

    const mock = await startMockOpenAi();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-route-'));
    tmpDirs.push(dataDir);
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
    servers.push(server);
    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'password123',
    });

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
      [{ speaker: 'user', text: 'Hey there' }, { speaker: 'assistant', text: 'Hi, how can I help?' }],
    );

    expect(res.ok).toBe(true);
    expect(res.text).toBe('Reply from voice-fast-chat');
    expect(deltas.join('')).toBe('Reply from voice-fast-chat');

    expect(mock.calls).toHaveLength(1);
    const call = mock.calls[0]!;
    expect(call.model).toBe('voice-fast-chat');
    expect(!call.tools || call.tools.length === 0).toBe(true);
    // Tool history must be stripped in voice sidecar mode
    expect(call.messages.some((m) => m.role === 'tool')).toBe(false);
    expect(call.messages.some((m) => Array.isArray(m.tool_calls) && m.tool_calls.length > 0)).toBe(false);
    // Prior text conversation + prior call turns are preserved
    const serialized = JSON.stringify(call.messages);
    expect(serialized).toContain('oolong');
    expect(serialized).toContain('Hi, how can I help?');

    // Usage recorded under kind='voice' with the voiceCall model
    const usageRows = server.db.db
      .prepare("SELECT model, kind FROM token_usage_events WHERE kind = 'voice'")
      .all() as Array<{ model: string; kind: string }>;
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]?.model).toBe('voice-fast-chat');
  });

  it('keeps default behavior (primary model + tools) when scenarioRoutes.voiceCall is unset', async () => {
    const mock = await startMockOpenAi();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-default-'));
    tmpDirs.push(dataDir);
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
    servers.push(server);
    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'password123',
    });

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
        scenarioRoutes: {},
      },
      'ok',
      null,
    );

    const res = await server.kernel.streamVoiceTurn('main', admin.id, 'Hello', () => {});
    expect(res.ok).toBe(true);
    expect(res.text).toBe('Reply from primary-heavy-model');
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]!.model).toBe('primary-heavy-model');
    expect(Array.isArray(mock.calls[0]!.tools) && mock.calls[0]!.tools!.length > 0).toBe(true);
  });

  it('normalizes leading assistant turns and merges consecutive same-role turns in voice sidecar mode', async () => {
    const mock = await startMockOpenAi();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-norm-'));
    tmpDirs.push(dataDir);
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
    servers.push(server);
    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'password123',
    });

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
        scenarioRoutes: {
          voiceCall: { profileId: 'prof-voice', effort: 'default' },
        },
      },
      'ok',
      null,
    );

    // Seed 13 messages so .slice(-12) starts on an assistant turn ('a-0'), and insert a tool-only assistant turn
    // between two user messages so consecutive user turns appear after tool stripping.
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
    // Consecutive user turns separated only by a tool-only assistant turn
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

    // Also include consecutive user priorCallTurns ending with user right before voicePrompt (user)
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
    // 1) Never starts with assistant
    expect(nonSys[0]!.role).toBe('user');
    expect(JSON.stringify(nonSys)).not.toContain('Leading assistant after slice');
    // 2) Strictly alternating user/assistant roles (no adjacent same-role turns)
    for (let i = 1; i < nonSys.length; i++) {
      expect(nonSys[i]!.role).not.toBe(nonSys[i - 1]!.role);
    }
    // 3) Consecutive same-role content merged with '\n\n'
    const mergedToolUsers = nonSys.find(
      (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('Check disk space'),
    );
    expect(mergedToolUsers?.content).toContain('Check disk space\n\nAnd check memory too');

    const finalUser = nonSys[nonSys.length - 1]!;
    expect(finalUser.role).toBe('user');
    expect(String(finalUser.content)).toContain('First call user turn\n\nSecond call user turn\n\n[Voice call');
    expect(String(finalUser.content)).toContain('Final caller question');
  });

  it('ignores stale scenarioRoutes.voiceCall.profileId missing from config.profiles', async () => {
    const mock = await startMockOpenAi();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-stale-'));
    tmpDirs.push(dataDir);
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: false });
    servers.push(server);
    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'password123',
    });

    server.db.saveModelConfig(
      {
        version: 1,
        providers: [{ id: 'p-mock', name: 'Mock', apiFormat: 'openai', baseUrl: mock.url, apiKey: 'sk-test' }],
        profiles: [
          { id: 'prof-primary', name: 'Primary', providerId: 'p-mock', model: 'primary-heavy-model' },
        ],
        defaultRoute: { profileId: 'prof-primary', effort: 'medium', fallbacks: [] },
        botRoutes: {},
        scenarioRoutes: {
          voiceCall: { profileId: 'prof-deleted-stale', effort: 'default' },
        },
      },
      'ok',
      null,
    );

    const res = await server.kernel.streamVoiceTurn('main', admin.id, 'Still works?', () => {});
    expect(res.ok).toBe(true);
    expect(res.text).toBe('Reply from primary-heavy-model');
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]!.model).toBe('primary-heavy-model');
    // Primary fallback keeps full tool access instead of silently disabling tools
    expect(Array.isArray(mock.calls[0]!.tools) && mock.calls[0]!.tools!.length > 0).toBe(true);
  });
});
