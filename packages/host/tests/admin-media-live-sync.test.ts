import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  readSpeechConfig,
  readVoiceConfig,
  synthesizeSpeechFromConfig,
  transcribeAudio,
} from '../src/server/external-services.js';

describe('admin media live sync & provider switching', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost(fetchImpl?: typeof fetch) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-media-live-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
    await server.start(false);

    const loginRes = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
    });
    const adminCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

    const adminJson = async (method: string, route: string, body?: unknown) => {
      const res = await fetch(`${server.url}/admin/api${route}`, {
        method,
        headers: {
          Cookie: adminCookie,
          'x-rokbot-csrf': '1',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    return { server, tmpDir, adminJson };
  }

  it('reads live model_config credentials immediately after PUT /admin/api/model without re-saving media-config', async () => {
    const seen: Array<{ url: string; auth?: string; body?: unknown }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs = new Headers(init?.headers);
      seen.push({ url, auth: hdrs.get('authorization') ?? undefined });
      if (url.includes('openrouter.ai/api/v1/audio/transcriptions')) {
        return new Response(JSON.stringify({ text: 'hello live', language: 'en' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('api.fish.audio/v1/tts')) {
        const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        seen[seen.length - 1]!.body = parsedBody;
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00]), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const ctx = await setupHost(mockFetch);
    const initialModel = await ctx.adminJson('GET', '/model');
    const cfg = initialModel.json.config as {
      providers: Array<Record<string, unknown>>;
      profiles: Array<Record<string, unknown>>;
    };

    // Seed providers with initial keys
    await ctx.adminJson('PUT', '/model', {
      ...cfg,
      providers: [
        ...cfg.providers,
        {
          id: 'prov-openrouter-free',
          name: 'OpenRouter',
          apiFormat: 'openai',
          baseUrl: 'https://openrouter.ai/api/v1',
          apiKey: 'sk-or-old-key',
        },
        {
          id: 'prov-fish-audio',
          name: 'Fish Audio',
          apiFormat: 'openai',
          baseUrl: 'https://api.fish.audio/v1',
          apiKey: 'sk-fish-old-key',
        },
      ],
    });

    await ctx.adminJson('PUT', '/media-config', {
      stt: {
        enabled: true,
        providerId: 'prov-openrouter-free',
        model: 'openai/whisper-large-v3',
        language: 'auto',
      },
      tts: {
        enabled: true,
        providerId: 'prov-fish-audio',
        model: 's3-pro-free',
        voice: '7f92f8afb8ec43bf81429cc1c9199cb1',
        referenceId: '7f92f8afb8ec43bf81429cc1c9199cb1',
      },
    });

    // Simulate stale disk files on disk — runtime MUST still read Admin DB live!
    fs.writeFileSync(
      path.join(ctx.tmpDir, 'speech.json'),
      JSON.stringify({ enabled: true, provider: 'openrouter', endpoint: 'https://openrouter.ai/api/v1/audio/transcriptions', apiKey: 'https://openrouter.ai/' }),
      'utf8',
    );

    // Update keys ONLY via PUT /admin/api/model (no PUT /media-config call!)
    const updatedModel = await ctx.adminJson('GET', '/model');
    const cfg2 = updatedModel.json.config as {
      providers: Array<Record<string, unknown>>;
      profiles: Array<Record<string, unknown>>;
    };
    const nextProvs = cfg2.providers.map((p) => {
      if (p.id === 'prov-openrouter-free') return { ...p, apiKey: 'sk-or-new-live-key' };
      if (p.id === 'prov-fish-audio') return { ...p, apiKey: 'sk-fish-new-live-key' };
      return p;
    });
    const putModel2 = await ctx.adminJson('PUT', '/model', { ...cfg2, providers: nextProvs });
    expect(putModel2.status).toBe(200);

    // Live readers immediately see the new keys
    expect(readSpeechConfig(ctx.tmpDir)?.apiKey).toBe('sk-or-new-live-key');
    expect(readVoiceConfig(ctx.tmpDir)?.tts?.apiKey).toBe('sk-fish-new-live-key');

    // Runtime STT & TTS calls immediately use new keys
    const stt = await transcribeAudio(ctx.tmpDir, {
      audio: Buffer.from('RIFFfake'),
      mimeType: 'audio/wav',
      fetchImpl: mockFetch,
    });
    expect(stt?.text).toBe('hello live');
    expect(seen.find((c) => c.url.includes('openrouter.ai/api/v1/audio/transcriptions'))?.auth).toBe(
      'Bearer sk-or-new-live-key',
    );

    // Legacy non-hex bot voice falls back to Admin's configured 32-hex Fish referenceId
    const tts = await synthesizeSpeechFromConfig(ctx.tmpDir, {
      text: '你好测试',
      voice: 'castor',
      fetchImpl: mockFetch,
    });
    expect(tts).toBeTruthy();
    const ttsCall = seen.find((c) => c.url.includes('api.fish.audio/v1/tts'));
    expect(ttsCall?.auth).toBe('Bearer sk-fish-new-live-key');
    expect((ttsCall?.body as { reference_id?: string })?.reference_id).toBe('7f92f8afb8ec43bf81429cc1c9199cb1');

    // Disk speech.json was also synced cleanly
    const speechDisk = JSON.parse(fs.readFileSync(path.join(ctx.tmpDir, 'speech.json'), 'utf8')) as Record<string, unknown>;
    expect(speechDisk.apiKey).toBe('sk-or-new-live-key');
  });

  it('switches STT cleanly from OpenRouter to Fish Audio and prevents key leakage on keyless/built-in switch', async () => {
    const seen: Array<{ url: string; auth?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seen.push({ url, auth: new Headers(init?.headers).get('authorization') ?? undefined });
      if (url === 'https://api.fish.audio/v1/asr') {
        return new Response(JSON.stringify({ text: '鱼语音识别成功', language: 'zh' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const ctx = await setupHost(mockFetch);
    const modelResp = await ctx.adminJson('GET', '/model');
    const cfg = modelResp.json.config as { providers: Array<Record<string, unknown>> };
    await ctx.adminJson('PUT', '/model', {
      ...cfg,
      providers: [
        ...cfg.providers,
        {
          id: 'prov-openrouter-free',
          name: 'OpenRouter',
          apiFormat: 'openai',
          baseUrl: 'https://openrouter.ai/api/v1',
          apiKey: 'sk-or-secret',
        },
        {
          id: 'prov-fish-audio',
          name: 'Fish Audio',
          apiFormat: 'openai',
          baseUrl: 'https://api.fish.audio/v1',
          apiKey: 'sk-fish-secret',
        },
        {
          id: 'prov-local-keyless',
          name: 'Local Whisper',
          apiFormat: 'openai',
          baseUrl: 'http://127.0.0.1:9999/v1',
        },
      ],
    });

    // 1. Start on OpenRouter
    await ctx.adminJson('PUT', '/media-config', {
      stt: { enabled: true, providerId: 'prov-openrouter-free', model: 'fish-audio/transcribe-2-pro:free' },
    });
    expect(readSpeechConfig(ctx.tmpDir)?.provider).toBe('openrouter');
    expect(readSpeechConfig(ctx.tmpDir)?.endpoint).toBe('https://openrouter.ai/api/v1/audio/transcriptions');

    // 2. Switch to Fish Audio -> endpoint, provider, and key must ALL switch cleanly
    const swFish = await ctx.adminJson('PUT', '/media-config', {
      stt: { enabled: true, providerId: 'prov-fish-audio', model: 'asr' },
    });
    expect(swFish.status).toBe(200);
    const liveFish = readSpeechConfig(ctx.tmpDir);
    expect(liveFish?.provider).toBe('fish');
    expect(liveFish?.endpoint).toBe('https://api.fish.audio/v1/asr');
    expect(liveFish?.apiKey).toBe('sk-fish-secret');

    const asrRes = await transcribeAudio(ctx.tmpDir, {
      audio: Buffer.from('RIFFtest'),
      mimeType: 'audio/wav',
      fetchImpl: mockFetch,
    });
    expect(asrRes?.text).toBe('鱼语音识别成功');
    expect(asrRes?.provider).toBe('fish');
    expect(seen.find((c) => c.url === 'https://api.fish.audio/v1/asr')?.auth).toBe('Bearer sk-fish-secret');

    // 3. Switch to keyless provider -> Fish Audio key must NOT leak!
    await ctx.adminJson('PUT', '/media-config', {
      stt: { enabled: true, providerId: 'prov-local-keyless', model: 'whisper-1' },
    });
    expect(readSpeechConfig(ctx.tmpDir)?.apiKey ?? '').toBe('');
    const speechAfterKeyless = JSON.parse(fs.readFileSync(path.join(ctx.tmpDir, 'speech.json'), 'utf8')) as Record<string, unknown>;
    expect(speechAfterKeyless.apiKey).toBeUndefined();

    // 4. Switch back to built-in -> providerId, endpoint, and apiKey must be cleared!
    await ctx.adminJson('PUT', '/media-config', {
      stt: { enabled: true, providerId: '', provider: 'host-native', baseUrl: '', endpoint: '', clearApiKey: true },
    });
    const speechAfterBuiltin = JSON.parse(fs.readFileSync(path.join(ctx.tmpDir, 'speech.json'), 'utf8')) as Record<string, unknown>;
    expect(speechAfterBuiltin.providerId).toBeUndefined();
    expect(speechAfterBuiltin.endpoint).toBeUndefined();
    expect(speechAfterBuiltin.apiKey).toBeUndefined();
  });

  it('rejects URL-as-API-key and probes OpenRouter /api/v1/key for STT connectivity tests', async () => {
    let keyStatus = 401;
    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url === 'https://openrouter.ai/api/v1/key') {
        return new Response(JSON.stringify({ data: {} }), { status: keyStatus });
      }
      if (url.includes('/models')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const ctx = await setupHost(mockFetch);

    // URL mistakenly pasted into API key field must fail immediately with helpful message
    const urlKeyTest = await ctx.adminJson('POST', '/media-config/test', {
      kind: 'stt',
      config: {
        enabled: true,
        provider: 'openrouter',
        endpoint: 'https://openrouter.ai/api/v1/audio/transcriptions',
        apiKey: 'https://openrouter.ai/',
      },
    });
    expect(urlKeyTest.status).toBe(200);
    expect(urlKeyTest.json.ok).toBe(false);
    expect(String(urlKeyTest.json.message || '')).toContain('API Key');

    // Invalid key returns 401 from /api/v1/key (not false-positive 200 from public /models)
    keyStatus = 401;
    const badKeyTest = await ctx.adminJson('POST', '/media-config/test', {
      kind: 'stt',
      config: {
        enabled: true,
        provider: 'openrouter',
        endpoint: 'https://openrouter.ai/api/v1/audio/transcriptions',
        apiKey: 'sk-or-invalid',
      },
    });
    expect(badKeyTest.json.ok).toBe(false);
    expect(seenUrls).toContain('https://openrouter.ai/api/v1/key');

    // Valid key returns 200 from /api/v1/key
    keyStatus = 200;
    const goodKeyTest = await ctx.adminJson('POST', '/media-config/test', {
      kind: 'stt',
      config: {
        enabled: true,
        provider: 'openrouter',
        endpoint: 'https://openrouter.ai/api/v1/audio/transcriptions',
        apiKey: 'sk-or-valid',
      },
    });
    expect(goodKeyTest.json.ok).toBe(true);
  });

  it('ships auto-save provider switching & aggregator-aware sorting in ADMIN_HTML', () => {
    expect(ADMIN_HTML).toContain('detectUiMediaProviderKind');
    expect(ADMIN_HTML).toContain('deriveUiMediaEndpoint');
    expect(ADMIN_HTML).toContain('isAggregatorProv');
    const scriptMatches = Array.from(ADMIN_HTML.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi));
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const m of scriptMatches) {
      expect(() => new Function(m[1] || '')).not.toThrow();
    }
  });
});
