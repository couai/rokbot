import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PromptAssembler } from '../src/kernel/prompt-assembler.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { clearExternalServiceConfigCache, isTtsConfigured } from '../src/server/external-services.js';

describe('SendVoiceNote tool & TTS voice memo delivery', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminUserId: string;
  let authHeader: Record<string, string>;
  let prevTtsUrl: string | undefined;

  beforeEach(async () => {
    prevTtsUrl = process.env.ROKBOT_TTS_URL;
    delete process.env.ROKBOT_TTS_URL;
    clearExternalServiceConfigCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-note-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    const setup = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    adminUserId = setup.id;
    const login = server.auth.login(
      { username: 'admin', password: 'password123', deviceName: 'test' },
      'http://127.0.0.1',
    );
    authHeader = { Authorization: `Bearer ${login.token}` };
    await server.start(false);
  });

  afterEach(async () => {
    if (prevTtsUrl === undefined) {
      delete process.env.ROKBOT_TTS_URL;
    } else {
      process.env.ROKBOT_TTS_URL = prevTtsUrl;
    }
    clearExternalServiceConfigCache();
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('exposes SendVoiceNote and fails clearly when TTS is not configured', async () => {
    const tools = server.kernel.tools.getToolsForAgent('main').map((t) => t.name);
    expect(tools).toContain('SendVoiceNote');
    expect(isTtsConfigured(tmpDir)).toBe(false);

    const res = await server.kernel.tools.execute('main', adminUserId, 'SendVoiceNote', {
      text: '你好，这是一条测试语音。',
    });
    expect(res.isError).toBe(true);
    expect((res.output as { ok: boolean; error: string }).ok).toBe(false);
    expect((res.output as { error: string }).error).toMatch(/Voice & Media/i);
  });

  it('treats TTS as configured even when realtimeVoice enabled=false, injects prompt hint, synthesizes MP3, serves stream, and updates summary preview', async () => {
    const fakeMp3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), Buffer.alloc(12_000, 0x55)]);
    const capturedCalls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];

    fs.writeFileSync(
      path.join(tmpDir, 'voice.json'),
      JSON.stringify({
        enabled: false,
        tts: {
          enabled: true,
          provider: 'openai',
          endpoint: 'https://tts.example.test/v1/audio/speech',
          apiKey: 'sk-test-tts',
          model: 'gpt-4o-mini-tts',
          voice: 'alloy',
        },
      }),
    );
    clearExternalServiceConfigCache();

    expect(isTtsConfigured(tmpDir)).toBe(true);

    // Assign a per-bot voice override to confirm Bot voice precedence (non-generic ID avoids legacy alias fallback)
    const agent = server.db.getAgentRecord('main')!;
    server.db.updateAgentFields('main', { voice: { voiceId: 'custom-voice-nova-1' } });
    const updatedAgent = server.db.getAgentRecord('main')!;

    const assembler = new PromptAssembler(server.db);
    const assembled = assembler.assemble({
      speaker: updatedAgent,
      conversation: updatedAgent,
      userId: adminUserId,
      role: 'parent',
    });
    expect(assembled.prompt).toContain('## Configured media capabilities');
    expect(assembled.prompt).toContain('SendVoiceNote');

    server.kernel.tools.setHooks({
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const hdrs: Record<string, string> = {};
        if (init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)) {
          for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
            hdrs[k.toLowerCase()] = v;
          }
        }
        capturedCalls.push({
          url: String(url),
          headers: hdrs,
          body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
        });
        return new Response(fakeMp3, {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      }) as typeof fetch,
    });

    const execRes = await server.kernel.tools.execute('main', adminUserId, 'SendVoiceNote', {
      text: '**你好**，查看 [文档](https://example.com)！',
    });
    expect(execRes.isError).toBeFalsy();
    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]?.url).toBe('https://tts.example.test/v1/audio/speech');
    expect(capturedCalls[0]?.body.input).toBe('你好，查看 文档！');
    expect(capturedCalls[0]?.body.voice).toBe('custom-voice-nova-1');

    expect(execRes.voiceAttachment).toBeDefined();
    expect(execRes.voiceAttachment?.mimeType).toBe('audio/mpeg');
    expect(execRes.voiceAttachment?.durationMs).toBeGreaterThan(0);
    expect(execRes.voiceAttachment?.transcript).toBe('你好，查看 文档！');
    expect(fs.existsSync(execRes.voiceAttachment!.path)).toBe(true);

    // Verify DB attachment record persisted
    const attRow = server.db.db
      .prepare('SELECT file_name, mime_type, size_bytes FROM attachments WHERE file_path = ?')
      .get(execRes.voiceAttachment!.path) as { file_name: string; mime_type: string; size_bytes: number } | undefined;
    expect(attRow?.mime_type).toBe('audio/mpeg');
    expect(attRow?.size_bytes).toBe(fakeMp3.length);

    // Publish transcript artifact via kernel private helper
    await (server.kernel as unknown as {
      publishToolArtifacts: (
        agentId: string,
        ownerUserId: string,
        requestId: string,
        res: typeof execRes,
      ) => Promise<void>;
    }).publishToolArtifacts('main', adminUserId, 'req-voice-1', execRes);

    const tail = server.db.getTranscriptTail('main', undefined, 10).entries;
    const voiceEntry = tail.find((e) => (e as { voice_memo?: boolean }).voice_memo === true) as
      | { kind: string; voice_memo: boolean; message: { type: string; attachments: Array<{ kind: string; path: string; transcript: string }> } }
      | undefined;
    expect(voiceEntry).toBeDefined();
    expect(voiceEntry?.kind).toBe('send-message');
    expect(voiceEntry?.message.type).toBe('voice');
    expect(voiceEntry?.message.attachments[0]?.kind).toBe('audio');
    expect(voiceEntry?.message.attachments[0]?.transcript).toBe('你好，查看 文档！');

    // Verify sidebar summary preview uses transcript instead of empty string
    const summary = server.db.toAgentSummary(server.db.getAgentRecord('main') ?? agent);
    expect(summary.lastMessagePreview).toBe('你好，查看 文档！');

    // Verify attachment stream endpoint serves the exact synthesized bytes
    const streamRes = await fetch(
      `${server.url}/local/attachments/stream?agentId=main&path=${encodeURIComponent(execRes.voiceAttachment!.path)}`,
      { headers: authHeader },
    );
    expect(streamRes.status).toBe(200);
    const body = Buffer.from(await streamRes.arrayBuffer());
    expect(body.equals(fakeMp3)).toBe(true);
  });

  it('returns an explicit error on upstream TTS HTTP 401 instead of falling back to fake WAV', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: {
          enabled: true,
          provider: 'openai',
          endpoint: 'https://tts.example.test/v1/audio/speech',
          apiKey: 'bad-key',
          model: 'tts-1',
          voice: 'alloy',
        },
      }),
    );
    clearExternalServiceConfigCache();

    server.kernel.tools.setHooks({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    });

    const execRes = await server.kernel.tools.execute('main', adminUserId, 'SendVoiceNote', {
      text: '测试失败透传',
    });
    expect(execRes.isError).toBe(true);
    expect((execRes.output as { error: string }).error).toMatch(/401/);
    expect(execRes.voiceAttachment).toBeUndefined();
  });
});
