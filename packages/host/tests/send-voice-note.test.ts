import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PromptAssembler } from '../src/kernel/prompt-assembler.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { recoverInterruptedRuns } from '../src/kernel/turn-continuity.js';
import { clearExternalServiceConfigCache, isTtsConfigured } from '../src/server/external-services.js';
import { estimateMp3DurationMs, parseMp3DurationMs } from '../src/server/voice.js';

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

  it('returns immediately with a synthesizing voice bar, patches audio on completion, emits SSE appended+updated, and updates summary preview', async () => {
    const fakeMp3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), Buffer.alloc(12_000, 0x55)]);
    const capturedCalls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const events: Array<{ type: string; entry: Record<string, unknown> }> = [];
    const origPublish = server.bus.publish.bind(server.bus);
    server.bus.publish = ((channel, payload, scope) => {
      if (channel === 'transcript') {
        const p = payload as { type: string; entry?: Record<string, unknown> };
        if (p.entry) events.push({ type: p.type, entry: p.entry });
      }
      return origPublish(channel, payload, scope);
    }) as typeof server.bus.publish;

    let resolveTts!: (resp: Response) => void;
    const ttsPromise = new Promise<Response>((resolve) => {
      resolveTts = resolve;
    });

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
        return ttsPromise;
      }) as typeof fetch,
    });

    try {
      // Must return BEFORE TTS fetch resolves!
      const execRes = await server.kernel.tools.execute('main', adminUserId, 'SendVoiceNote', {
        text: '**你好**，查看 [文档](https://example.com)！',
      });
      expect(execRes.isError).toBeFalsy();
      expect(execRes.voiceAttachment).toBeUndefined();
      const out = execRes.output as { ok: boolean; entryId: string; status: string; durationMs?: number; transcript: string };
      expect(out.ok).toBe(true);
      expect(out.status).toBe('synthesizing');
      expect(out.durationMs).toBeUndefined();
      expect(out.transcript).toBe('你好，查看 文档！');

      // Immediately persisted in DB and broadcast as 'appended' with audioStatus='synthesizing', NO path, NO fake durationMs
      const initialEntry = server.db.getTranscriptEntry('main', out.entryId) as
        | { kind: string; voice_memo: boolean; message: { type: string; attachments: Array<Record<string, unknown>> } }
        | null;
      expect(initialEntry).toBeDefined();
      expect(initialEntry?.voice_memo).toBe(true);
      expect(initialEntry?.message.type).toBe('voice');
      expect(initialEntry?.message.attachments[0]?.audioStatus).toBe('synthesizing');
      expect(initialEntry?.message.attachments[0]?.path).toBeUndefined();
      expect(initialEntry?.message.attachments[0]?.durationMs).toBeUndefined();
      expect(initialEntry?.message.attachments[0]?.transcript).toBe('你好，查看 文档！');

      expect(events.some((e) => e.type === 'appended' && e.entry.id === out.entryId)).toBe(true);

      // Now let upstream TTS finish
      resolveTts(new Response(fakeMp3, { status: 200, headers: { 'content-type': 'audio/mpeg' } }));
      await server.kernel.tools.waitForVoiceSynthesis('main', out.entryId);

      expect(capturedCalls).toHaveLength(1);
      expect(capturedCalls[0]?.url).toBe('https://tts.example.test/v1/audio/speech');
      expect(capturedCalls[0]?.body.input).toBe('你好，查看 文档！');
      expect(capturedCalls[0]?.body.voice).toBe('custom-voice-nova-1');

      // Same entry is updated in-place with path, sizeBytes, audioStatus='ready'
      const patchedEntry = server.db.getTranscriptEntry('main', out.entryId) as
        | { kind: string; voice_memo: boolean; message: { type: string; attachments: Array<{ kind: string; path: string; sizeBytes: number; audioStatus: string; transcript: string }> } }
        | null;
      const att = patchedEntry?.message.attachments[0];
      expect(att?.audioStatus).toBe('ready');
      expect(att?.sizeBytes).toBe(fakeMp3.length);
      expect(att?.transcript).toBe('你好，查看 文档！');
      expect(att?.path && fs.existsSync(att.path)).toBe(true);

      // SSE 'updated' event emitted for the same entryId
      expect(events.some((e) => e.type === 'updated' && e.entry.id === out.entryId)).toBe(true);

      // No duplicate entry appended
      const tail = server.db.getTranscriptTail('main', undefined, 10).entries;
      const voiceEntries = tail.filter((e) => (e as { voice_memo?: boolean }).voice_memo === true);
      expect(voiceEntries).toHaveLength(1);

      // Verify DB attachment record persisted
      const attRow = server.db.db
        .prepare('SELECT file_name, mime_type, size_bytes FROM attachments WHERE file_path = ?')
        .get(att!.path) as { file_name: string; mime_type: string; size_bytes: number } | undefined;
      expect(attRow?.mime_type).toBe('audio/mpeg');
      expect(attRow?.size_bytes).toBe(fakeMp3.length);

      // Verify sidebar summary preview uses transcript instead of empty string
      const summary = server.db.toAgentSummary(server.db.getAgentRecord('main') ?? agent);
      expect(summary.lastMessagePreview).toBe('你好，查看 文档！');

      // Verify attachment stream endpoint serves the exact synthesized bytes
      const streamRes = await fetch(
        `${server.url}/local/attachments/stream?agentId=main&path=${encodeURIComponent(att!.path)}`,
        { headers: authHeader },
      );
      expect(streamRes.status).toBe(200);
      const body = Buffer.from(await streamRes.arrayBuffer());
      expect(body.equals(fakeMp3)).toBe(true);
    } finally {
      server.bus.publish = origPublish;
    }
  });

  it('transitions entry to failed on upstream HTTP 401 and recovers via POST /local/voice/memo/retry', async () => {
    const fakeMp3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), Buffer.alloc(6_000, 0x44)]);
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

    let shouldFail = true;
    server.kernel.tools.setHooks({
      fetchImpl: (async () => {
        if (shouldFail) {
          return new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(fakeMp3, {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      }) as typeof fetch,
    });

    const execRes = await server.kernel.tools.execute('main', adminUserId, 'SendVoiceNote', {
      text: '测试失败透传',
    });
    expect(execRes.isError).toBeFalsy();
    const entryId = (execRes.output as { entryId: string }).entryId;
    await server.kernel.tools.waitForVoiceSynthesis('main', entryId);

    const failedEntry = server.db.getTranscriptEntry('main', entryId) as {
      message: { attachments: Array<{ audioStatus?: string; audioError?: string; path?: string }> };
    };
    expect(failedEntry.message.attachments[0]?.audioStatus).toBe('failed');
    expect(failedEntry.message.attachments[0]?.audioError).toMatch(/401/);
    expect(failedEntry.message.attachments[0]?.path).toBeUndefined();

    // Retry succeeds via HTTP endpoint
    shouldFail = false;
    const retryResp = await fetch(`${server.url}/local/voice/memo/retry`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', entryId }),
    });
    expect(retryResp.status).toBe(200);
    const retryJson = (await retryResp.json()) as { ok: boolean; status: string };
    expect(retryJson.ok).toBe(true);
    expect(retryJson.status).toBe('synthesizing');

    await server.kernel.tools.waitForVoiceSynthesis('main', entryId);

    const recoveredEntry = server.db.getTranscriptEntry('main', entryId) as {
      message: { attachments: Array<{ audioStatus?: string; audioError?: string; path?: string }> };
    };
    expect(recoveredEntry.message.attachments[0]?.audioStatus).toBe('ready');
    expect(recoveredEntry.message.attachments[0]?.audioError).toBeUndefined();
    expect(recoveredEntry.message.attachments[0]?.path && fs.existsSync(recoveredEntry.message.attachments[0].path)).toBe(true);
  });

  it('recovers stale synthesizing entries on startup and skips writing when entry is deleted mid-synthesis', async () => {
    // 1. Stale synthesizing entry flipped to failed by recoverInterruptedRuns
    server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'voice-stale-1',
      streaming: false,
      voice_memo: true,
      message: {
        type: 'voice',
        voice_memo: true,
        content: '',
        attachments: [
          {
            kind: 'audio',
            fileName: 'voice-stale-1.mp3',
            mimeType: 'audio/mpeg',
            durationMs: 2000,
            transcript: 'Stale note',
            audioStatus: 'synthesizing',
          },
        ],
      },
      timestampMs: Date.now(),
    });
    recoverInterruptedRuns(server.db, server.bus);
    const recovered = server.db.getTranscriptEntry('main', 'voice-stale-1') as {
      message: { attachments: Array<{ audioStatus?: string; audioError?: string }> };
    };
    expect(recovered.message.attachments[0]?.audioStatus).toBe('failed');
    expect(recovered.message.attachments[0]?.audioError).toMatch(/restart/i);

    // 2. Deleted entry mid-synthesis leaves no orphan file or DB attachment row
    fs.writeFileSync(
      path.join(tmpDir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: {
          enabled: true,
          provider: 'openai',
          endpoint: 'https://tts.example.test/v1/audio/speech',
          apiKey: 'sk-test',
        },
      }),
    );
    clearExternalServiceConfigCache();
    let resolveSlow!: (resp: Response) => void;
    server.kernel.tools.setHooks({
      fetchImpl: (async () =>
        new Promise<Response>((resolve) => {
          resolveSlow = resolve;
        })) as typeof fetch,
    });
    const execRes = await server.kernel.tools.execute('main', adminUserId, 'SendVoiceNote', {
      text: '将被删除的语音',
    });
    const entryId = (execRes.output as { entryId: string }).entryId;
    server.db.db.prepare('DELETE FROM transcript_entries WHERE agent_id = ? AND id = ?').run('main', entryId);

    const beforeCount = (server.db.db.prepare('SELECT COUNT(*) as c FROM attachments').get() as { c: number }).c;
    resolveSlow(new Response(Buffer.alloc(1024, 0x11), { status: 200, headers: { 'content-type': 'audio/mpeg' } }));
    await server.kernel.tools.waitForVoiceSynthesis('main', entryId);
    const afterCount = (server.db.db.prepare('SELECT COUNT(*) as c FROM attachments').get() as { c: number }).c;
    expect(afterCount).toBe(beforeCount);
    expect(server.db.getTranscriptEntry('main', entryId)).toBeNull();
  });

  it('parses accurate MP3 durations from MPEG CBR frames and Xing VBR headers while falling back for dummy buffers', () => {
    // Build 100 valid MPEG-1 Layer III 128kbps 44.1kHz stereo frames (header: 0xFF 0xFB 0x90 0x00)
    // Formula: floor(144 * 128000 / 44100) = 417 bytes per frame; 100 frames = 100 * 1152 / 44100 = 2612ms
    const frameSize = 417;
    const frameCount = 100;
    const cbrFrames = Buffer.alloc(frameSize * frameCount, 0x00);
    for (let i = 0; i < frameCount; i++) {
      const off = i * frameSize;
      cbrFrames[off] = 0xff;
      cbrFrames[off + 1] = 0xfb;
      cbrFrames[off + 2] = 0x90;
      cbrFrames[off + 3] = 0x00;
    }
    expect(parseMp3DurationMs(cbrFrames)).toBe(2612);
    expect(estimateMp3DurationMs(cbrFrames, 'short', 1.0)).toBe(2612);

    // Prepend ID3v2 header (10 bytes + 16 bytes tag) and append ID3v1 TAG (128 bytes)
    const id3v2 = Buffer.alloc(26, 0x00);
    id3v2.write('ID3', 0, 'ascii');
    id3v2[3] = 3;
    id3v2[9] = 16;
    const id3v1 = Buffer.alloc(128, 0x00);
    id3v1.write('TAG', 0, 'ascii');
    const wrappedCbr = Buffer.concat([id3v2, cbrFrames, id3v1]);
    expect(parseMp3DurationMs(wrappedCbr)).toBe(2612);

    // Xing VBR header: 1000 frames of MPEG-1 Layer III 44.1kHz = 26122ms
    const xingFrame = Buffer.alloc(frameSize, 0x00);
    xingFrame[0] = 0xff;
    xingFrame[1] = 0xfb;
    xingFrame[2] = 0x90;
    xingFrame[3] = 0x00; // stereo -> sideInfoSize = 32 -> Xing at offset 36
    xingFrame.write('Xing', 36, 'ascii');
    xingFrame.writeUInt32BE(0x01, 40); // frames flag
    xingFrame.writeUInt32BE(1000, 44);
    expect(parseMp3DurationMs(xingFrame)).toBe(26122);

    // Dummy non-MPEG buffer returns null and estimateMp3DurationMs falls back to ~48kbps heuristic
    const dummy = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 0]), Buffer.alloc(12_000, 0x55)]);
    expect(parseMp3DurationMs(dummy)).toBeNull();
    expect(estimateMp3DurationMs(dummy, '你好', 1.0)).toBe(2002);
  });

  it('delivers SendVoiceNote cleanly with OpenRouter fish-audio/s3-pro:free using bare /api/v1 endpoint and placeholder bot voice', async () => {
    const fakeMp3 = Buffer.concat([
      Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
      Buffer.alloc(4096, 0x22),
    ]);
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    fs.writeFileSync(
      path.join(tmpDir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: {
          enabled: true,
          provider: 'openrouter',
          endpoint: 'https://openrouter.ai/api/v1',
          apiKey: 'sk-or-test',
          model: 'fish-audio/s3-pro:free',
          voice: 'default',
          speed: 1.0,
        },
      }),
    );
    clearExternalServiceConfigCache();
    server.db.updateAgentFields('main', { voice: { voiceId: 'alloy', speed: 1.0 } });

    server.kernel.tools.setHooks({
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const hdrs: Record<string, string> = {};
        new Headers(init?.headers).forEach((v, k) => {
          hdrs[k.toLowerCase()] = v;
        });
        calls.push({
          url: String(url),
          headers: hdrs,
          body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
        });
        return new Response(fakeMp3, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
      }) as typeof fetch,
    });

    const execRes = await server.kernel.tools.execute('main', adminUserId, 'SendVoiceNote', {
      text: '你好，这是一条 OpenRouter 免费语音条',
    });
    expect(execRes.isError).toBeFalsy();
    const entryId = (execRes.output as { entryId: string }).entryId;
    await server.kernel.tools.waitForVoiceSynthesis('main', entryId);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://openrouter.ai/api/v1/audio/speech');
    expect(calls[0]?.headers['http-referer']).toBe('https://rokbot.dev');
    expect(calls[0]?.body).toEqual({
      model: 'fish-audio/s3-pro:free',
      input: '你好，这是一条 OpenRouter 免费语音条',
      response_format: 'mp3',
    });

    const patched = server.db.getTranscriptEntry('main', entryId) as {
      message: { attachments: Array<{ audioStatus?: string; sizeBytes?: number; path?: string }> };
    };
    expect(patched.message.attachments[0]?.audioStatus).toBe('ready');
    expect(patched.message.attachments[0]?.sizeBytes).toBe(fakeMp3.length);
    expect(patched.message.attachments[0]?.path && fs.existsSync(patched.message.attachments[0].path)).toBe(true);
  });
});
