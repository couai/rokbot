import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PromptAssembler } from '../src/kernel/prompt-assembler.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { clearExternalServiceConfigCache, getConfiguredMediaCapabilities } from '../src/server/external-services.js';

describe('Bot tools completeness audit fixes', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminUserId: string;
  let memberUserId: string;
  let authHeader: Record<string, string>;

  beforeEach(async () => {
    clearExternalServiceConfigCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tools-complete-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    const setup = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    adminUserId = setup.id;
    const member = server.auth.createUser({
      username: 'member1',
      password: 'password123',
      displayName: 'Member',
      role: 'member',
    });
    memberUserId = member.id;
    const login = server.auth.login(
      { username: 'admin', password: 'password123', deviceName: 'test' },
      'http://127.0.0.1',
    );
    authHeader = { Authorization: `Bearer ${login.token}` };
    await server.start(false);
  });

  afterEach(async () => {
    clearExternalServiceConfigCache();
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('GenerateVideo downloads videoUrl, persists attachment & DB row, emits video send-message, serves stream, and reports errors', async () => {
    const fakeMp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00]);
    fs.writeFileSync(
      path.join(tmpDir, 'media.json'),
      JSON.stringify({
        providers: [{ id: 'vid-p', adapter: 'openrouter-videos', baseUrl: 'https://video.example.test/v1', apiKey: 'sk-v', enabled: true }],
        models: [{ id: 'vid-m', providerId: 'vid-p', kind: 'video', model: 'veo-test', enabled: true }],
        defaults: { video: 'vid-m' },
      }),
    );
    clearExternalServiceConfigCache();

    let shouldFail = false;
    server.kernel.tools.setHooks({
      fetchImpl: (async (url: string | URL | Request) => {
        const u = String(url);
        if (shouldFail) {
          return new Response(JSON.stringify({ error: { message: 'quota exceeded' } }), { status: 429, headers: { 'content-type': 'application/json' } });
        }
        if (u.endsWith('/videos')) {
          return new Response(JSON.stringify({ id: 'job-1', status: 'succeeded', video_url: 'https://cdn.example.test/out.mp4' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(fakeMp4, { status: 200, headers: { 'content-type': 'video/mp4' } });
      }) as typeof fetch,
    });

    const okRes = await server.kernel.tools.execute('main', adminUserId, 'GenerateVideo', {
      prompt: 'a cat playing piano',
      caption: 'Demo clip',
    });
    expect(okRes.isError).toBeFalsy();
    expect(okRes.videoAttachment).toBeDefined();
    expect(okRes.videoAttachment?.mimeType).toBe('video/mp4');
    expect((okRes.output as { sentToChat: boolean }).sentToChat).toBe(true);

    await (server.kernel as unknown as {
      publishToolArtifacts: (a: string, u: string, r: string, res: typeof okRes) => Promise<void>;
    }).publishToolArtifacts('main', adminUserId, 'req-vid-1', okRes);

    const tail = server.db.getTranscriptTail('main', undefined, 10).entries;
    const vidTxtEntry = tail.find((e) => e.kind === 'send-message' && e.id?.startsWith('vid-txt-'));
    const vidEntry = tail.find((e) => (e as { message?: { type?: string } }).message?.type === 'video') as
      | { message: { type: string; content: string; attachments: Array<{ kind: string; path: string; caption?: string }> } }
      | undefined;
    expect(vidTxtEntry).toBeUndefined();
    expect(vidEntry?.message.content).toBe('Demo clip');
    expect(vidEntry?.message.attachments[0]?.kind).toBe('video');
    expect(vidEntry?.message.attachments[0]?.caption).toBe('Demo clip');

    const streamRes = await fetch(
      `${server.url}/local/attachments/stream?agentId=main&path=${encodeURIComponent(okRes.videoAttachment!.path)}`,
      { headers: authHeader },
    );
    expect(streamRes.status).toBe(200);
    expect(Buffer.from(await streamRes.arrayBuffer()).equals(fakeMp4)).toBe(true);

    shouldFail = true;
    const errRes = await server.kernel.tools.execute('main', adminUserId, 'GenerateVideo', { prompt: 'fail me' });
    expect(errRes.isError).toBe(true);
    expect((errRes.output as { error: string }).error).toMatch(/429|quota/i);
  });

  it('GenerateImage surfaces real errors on configured failures and non-demo mode, falling back only in demo unconfigured mode', async () => {
    // 1. Demo unconfigured -> procedural fallback allowed
    const demoFallback = await server.kernel.tools.execute('main', adminUserId, 'GenerateImage', { prompt: 'sunrise' });
    expect(demoFallback.isError).toBeFalsy();
    expect((demoFallback.output as { source: string }).source).toBe('fallback-procedural');

    // 2. Non-demo unconfigured -> explicit error (no fake square!)
    server.kernel.tools.setHooks({ isDemoLlmMode: () => false });
    const nonDemoUnconf = await server.kernel.tools.execute('main', adminUserId, 'GenerateImage', { prompt: 'sunrise' });
    expect(nonDemoUnconf.isError).toBe(true);
    expect((nonDemoUnconf.output as { error: string }).error).toMatch(/Voice & Media/i);

    // 3. Configured provider failing -> explicit real error even in demo mode
    server.kernel.tools.setHooks({
      isDemoLlmMode: () => true,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: { message: 'bad api key' } }), { status: 401, headers: { 'content-type': 'application/json' } })) as typeof fetch,
    });
    fs.writeFileSync(
      path.join(tmpDir, 'media.json'),
      JSON.stringify({
        providers: [{ id: 'img-p', adapter: 'openai-images', baseUrl: 'https://img.example.test/v1', apiKey: 'bad', enabled: true }],
        models: [{ id: 'img-m', providerId: 'img-p', kind: 'image', model: 'gpt-image-1', enabled: true }],
        defaults: { image: 'img-m' },
      }),
    );
    clearExternalServiceConfigCache();

    const failRes = await server.kernel.tools.execute('main', adminUserId, 'GenerateImage', { prompt: 'sunrise' });
    expect(failRes.isError).toBe(true);
    expect((failRes.output as { error: string }).error).toMatch(/401|bad api key/i);
  });

  it('TranscribeAudio transcribes audio inside agent storage, blocks escape/unconfigured, and doc_extract_text rejects .mp3', async () => {
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const audioPath = path.join(attDir, 'sample.mp3');
    fs.writeFileSync(audioPath, Buffer.from('fake-mp3-bytes'));

    // doc_extract_text rejects binary audio with TranscribeAudio hint
    const docRes = await server.kernel.tools.execute('main', adminUserId, 'doc_extract_text', { path: audioPath });
    expect(docRes.isError).toBe(true);
    expect((docRes.output as { error: string }).error).toMatch(/TranscribeAudio/i);

    // Unconfigured STT returns explicit error
    const unconfRes = await server.kernel.tools.execute('main', adminUserId, 'TranscribeAudio', { path: audioPath });
    expect(unconfRes.isError).toBe(true);
    expect((unconfRes.output as { error: string }).error).toMatch(/Voice & Media/i);

    // Path escape blocked
    const outsidePath = path.join(tmpDir, 'outside.mp3');
    fs.writeFileSync(outsidePath, Buffer.from('x'));
    const escRes = await server.kernel.tools.execute('main', adminUserId, 'TranscribeAudio', { path: outsidePath });
    expect(escRes.isError).toBe(true);
    expect((escRes.output as { error: string }).error).toMatch(/outside/i);

    // Configured STT succeeds
    fs.writeFileSync(
      path.join(tmpDir, 'speech.json'),
      JSON.stringify({ enabled: true, provider: 'openai', endpoint: 'https://stt.example.test/v1/audio/transcriptions', apiKey: 'sk-s', model: 'whisper-1' }),
    );
    clearExternalServiceConfigCache();
    server.kernel.tools.setHooks({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ text: '你好世界', language: 'zh' }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
    });
    const okRes = await server.kernel.tools.execute('main', adminUserId, 'TranscribeAudio', { path: audioPath, language: 'zh' });
    expect(okRes.isError).toBeFalsy();
    expect((okRes.output as { text: string }).text).toBe('你好世界');
  });

  it('TransferVoiceCall transfers an active call and errors when no call is active', async () => {
    const noCall = await server.kernel.tools.execute('main', adminUserId, 'TransferVoiceCall', { toAgentName: 'Helper' });
    expect(noCall.isError).toBe(true);
    expect((noCall.output as { error: string }).error).toMatch(/No active voice call/i);

    const mainAgent = server.db.getAgentRecord('main')!;
    const peer = {
      ...mainAgent,
      id: 'helper-bot',
      name: 'Helper',
      title: 'Specialist',
      isGroup: false,
      isPrimary: false,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
    server.db.insertAgent(peer);
    const sentFrames: string[] = [];
    const fakeWs = {
      OPEN: 1,
      readyState: 1,
      send: (payload: string) => {
        sentFrames.push(payload);
      },
    };
    let sessionAgentId = 'main';
    (server.voice as unknown as { activeCallsByAgent: Map<string, unknown> }).activeCallsByAgent.set('main', {
      callId: 'call-123',
      agentId: 'main',
      userId: adminUserId,
      startedAt: Date.now(),
      ws: fakeWs,
      voice: { mode: 'auto', voiceId: 'alloy', speed: 1 },
      onTransferred: (nextId: string) => {
        sessionAgentId = nextId;
      },
    });

    const trRes = await server.kernel.tools.execute('main', adminUserId, 'TransferVoiceCall', {
      toAgentName: 'Helper',
      reason: 'specialist needed',
    });
    expect(trRes.isError).toBeFalsy();
    expect((trRes.output as { toAgentId: string }).toAgentId).toBe(peer.id);
    expect(sessionAgentId).toBe(peer.id);
    expect(sentFrames.some((f) => f.includes('"voice.transferred"'))).toBe(true);
  });

  it('canvas_delete removes a canvas cleanly and ListPlugins/ManagePlugin enforce admin permissions', async () => {
    const created = await server.kernel.tools.execute('main', adminUserId, 'canvas_create', {
      title: 'Temp Canvas',
      html: '<h1>hi</h1>',
    });
    const canvasId = (created.output as { id: string }).id;
    expect(canvasId).toBeTruthy();

    const del = await server.kernel.tools.execute('main', adminUserId, 'canvas_delete', { canvasId });
    expect(del.isError).toBeFalsy();
    expect((del.output as { deleted: boolean }).deleted).toBe(true);

    const readAfter = await server.kernel.tools.execute('main', adminUserId, 'canvas_read', { canvasId });
    expect(readAfter.isError).toBe(true);

    const listPlg = await server.kernel.tools.execute('main', adminUserId, 'ListPlugins', { includeMarketplace: true });
    expect(listPlg.isError).toBeFalsy();
    expect(Array.isArray((listPlg.output as { marketplace?: { items: unknown[] } }).marketplace?.items)).toBe(true);

    const denied = await server.kernel.tools.execute('main', memberUserId, 'ManagePlugin', {
      action: 'install',
      pluginId: 'agy-remote',
    });
    expect(denied.isError).toBe(true);
    expect((denied.output as { error: string }).error).toMatch(/Admin role/i);

    const installed = await server.kernel.tools.execute('main', adminUserId, 'ManagePlugin', {
      action: 'install',
      pluginId: 'agy-remote',
    });
    expect(installed.isError).toBeFalsy();

    const disabled = await server.kernel.tools.execute('main', adminUserId, 'ManagePlugin', {
      action: 'disable',
      pluginId: 'agy-remote',
    });
    expect(disabled.isError).toBeFalsy();

    const reloaded = await server.kernel.tools.execute('main', adminUserId, 'ManagePlugin', {
      action: 'reload',
      pluginId: 'agy-remote',
    });
    expect(reloaded.isError).toBeFalsy();
  });

  it('PromptAssembler dynamically reports all configured media capabilities for parent and automation roles', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'voice.json'),
      JSON.stringify({ enabled: false, tts: { enabled: true, endpoint: 'https://tts.example.test/v1/audio/speech' } }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'speech.json'),
      JSON.stringify({ enabled: true, endpoint: 'https://stt.example.test/v1/audio/transcriptions' }),
    );
    fs.writeFileSync(
      path.join(tmpDir, 'media.json'),
      JSON.stringify({
        providers: [
          { id: 'img-p', adapter: 'openai-images', baseUrl: 'https://img.example.test/v1', enabled: true },
          { id: 'vid-p', adapter: 'openrouter-videos', baseUrl: 'https://vid.example.test/v1', enabled: true },
        ],
        models: [
          { id: 'm1', providerId: 'img-p', kind: 'image', model: 'gpt-image-1', enabled: true },
          { id: 'm2', providerId: 'vid-p', kind: 'video', model: 'veo-test', enabled: true },
        ],
      }),
    );
    clearExternalServiceConfigCache();

    expect(getConfiguredMediaCapabilities(tmpDir)).toEqual({ tts: true, stt: true, image: true, video: true });

    const assembler = new PromptAssembler(server.db);
    const agent = server.db.getAgentRecord('main')!;
    for (const role of ['parent', 'automation'] as const) {
      const assembled = assembler.assemble({ speaker: agent, conversation: agent, userId: adminUserId, role });
      expect(assembled.prompt).toContain('## Configured media capabilities');
      expect(assembled.prompt).toContain('SendVoiceNote');
      expect(assembled.prompt).toContain('TranscribeAudio');
      expect(assembled.prompt).toContain('GenerateImage');
      expect(assembled.prompt).toContain('GenerateVideo');
    }
  });
});
