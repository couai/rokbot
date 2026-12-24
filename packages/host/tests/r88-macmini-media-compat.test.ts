import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('r88: macmini media endpoint compatibility', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost(fetchImpl?: typeof fetch) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r88-'));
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

  it('preserves explicit /voice-relay/transcriptions STT endpoint and clears stale fish voice="alloy"', async () => {
    const ctx = await setupHost();

    const curModel = await ctx.adminJson('GET', '/model');
    expect(curModel.status).toBe(200);
    const cfg = (curModel.json.config ?? {}) as { providers: Array<Record<string, unknown>>; profiles: Array<Record<string, unknown>> };
    const putModel = await ctx.adminJson('PUT', '/model', {
      ...cfg,
      providers: [
        ...(cfg.providers ?? []),
        {
          id: 'prov-voice-relay',
          name: 'Voice Relay (Fish ASR)',
          apiFormat: 'openai',
          baseUrl: 'https://voice.cosfoc.com/voice-relay/transcriptions',
          apiKey: 'vr-test-secret-key',
        },
        {
          id: 'prov-fish-audio',
          name: 'Fish Audio',
          apiFormat: 'openai',
          baseUrl: 'https://api.fish.audio/v1',
          apiKey: 'fish-test-secret-key',
        },
      ],
    });
    expect(putModel.status).toBe(200);

    const putMedia = await ctx.adminJson('PUT', '/media-config', {
      stt: {
        enabled: true,
        providerId: 'prov-voice-relay',
        model: 'fish-audio/transcribe-2-pro:free',
        language: 'zh',
      },
      tts: {
        enabled: true,
        providerId: 'prov-fish-audio',
        model: 's3-pro-free',
        voice: '7f92f8afb8ec43bf81429cc1c9199cb1',
        referenceId: '7f92f8afb8ec43bf81429cc1c9199cb1',
      },
    });
    expect(putMedia.status).toBe(200);

    const cfgOut = putMedia.json.config as {
      stt: { endpoint: string; baseUrl: string; hasApiKey: boolean };
      tts: { endpoint: string; provider: string; referenceId: string };
    };
    expect(cfgOut.stt.endpoint).toBe('https://voice.cosfoc.com/voice-relay/transcriptions');
    expect(cfgOut.stt.baseUrl).toBe('https://voice.cosfoc.com/voice-relay/transcriptions');
    expect(cfgOut.stt.hasApiKey).toBe(true);
    expect(cfgOut.tts.endpoint).toBe('https://api.fish.audio/v1/tts');
    expect(cfgOut.tts.provider).toBe('fish');
    expect(cfgOut.tts.referenceId).toBe('7f92f8afb8ec43bf81429cc1c9199cb1');

    const speechJson = JSON.parse(fs.readFileSync(path.join(ctx.tmpDir, 'speech.json'), 'utf8')) as Record<string, unknown>;
    expect(speechJson.endpoint).toBe('https://voice.cosfoc.com/voice-relay/transcriptions');
    expect(speechJson.model).toBe('fish-audio/transcribe-2-pro:free');

    const voiceJson = JSON.parse(fs.readFileSync(path.join(ctx.tmpDir, 'voice.json'), 'utf8')) as {
      tts: Record<string, unknown>;
    };
    expect(voiceJson.tts.provider).toBe('fish');
    expect(voiceJson.tts.referenceId).toBe('7f92f8afb8ec43bf81429cc1c9199cb1');
    expect(voiceJson.tts.voice).toBe('');
  });

  it('syncs deepseek-tools webSearch config into web-services.json without wiping existing responses-search providers', async () => {
    const ctx = await setupHost();
    fs.writeFileSync(
      path.join(ctx.tmpDir, 'web-services.json'),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'magpie-grok-search',
            name: 'Magpie Grok 搜索',
            adapter: 'responses-search',
            baseUrl: 'https://code.cosfoc.com/v1',
            apiKey: 'existing-magpie-key',
            enabled: true,
            model: 'grok/grok-4.7',
          },
        ],
        defaults: { search: 'magpie-grok-search' },
        models: [],
      }),
      'utf8',
    );

    const putMedia = await ctx.adminJson('PUT', '/media-config', {
      webSearch: {
        enabled: true,
        provider: 'deepseek-tools',
        baseUrl: 'https://api.deepseek.com',
        endpoint: 'https://api.deepseek.com/v1/tools/search',
        apiKey: 'ds-test-key',
        maxResults: 8,
      },
    });
    expect(putMedia.status).toBe(200);

    const wsJson = JSON.parse(fs.readFileSync(path.join(ctx.tmpDir, 'web-services.json'), 'utf8')) as {
      providers: Array<Record<string, unknown>>;
      defaults: Record<string, unknown>;
    };
    expect(wsJson.providers.some((p) => p.id === 'magpie-grok-search' && p.apiKey === 'existing-magpie-key')).toBe(true);
    const ds = wsJson.providers.find((p) => p.adapter === 'deepseek-tools');
    expect(ds).toBeDefined();
    expect(ds?.baseUrl).toBe('https://api.deepseek.com');
    expect(ds?.apiKey).toBe('ds-test-key');
    expect(wsJson.defaults.search).toBe(ds?.id);
    expect(wsJson.defaults.fetch).toBe(ds?.id);
  });

  it('rejects HTTP 401 and accepts HTTP 400 on POST-only /transcriptions relay probes', async () => {
    let mockPostStatus = 401;
    let mockDeepSeekStatus = 200;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/voice-relay/transcriptions')) {
        if (method === 'HEAD' || method === 'GET') {
          return new Response('', { status: 404 });
        }
        return new Response(JSON.stringify({ error: 'file required' }), { status: mockPostStatus });
      }
      if (url.includes('api.deepseek.com/models')) {
        return new Response(JSON.stringify({ data: [] }), { status: mockDeepSeekStatus });
      }
      return new Response('', { status: 401 });
    };

    const ctx = await setupHost(mockFetch);

    // Generic 401 should fail
    const badGeneric = await ctx.adminJson('POST', '/media-config/test', {
      kind: 'imageGen',
      config: { enabled: true, provider: 'openai', baseUrl: 'https://example.com/v1/images/generations', apiKey: 'bad' },
    });
    expect(badGeneric.status).toBe(200);
    expect(badGeneric.json.ok).toBe(false);

    // POST-only STT relay returning 401 should fail
    mockPostStatus = 401;
    const badRelay = await ctx.adminJson('POST', '/media-config/test', {
      kind: 'stt',
      config: { enabled: true, provider: 'openai', endpoint: 'https://voice.cosfoc.com/voice-relay/transcriptions', apiKey: 'bad' },
    });
    expect(badRelay.status).toBe(200);
    expect(badRelay.json.ok).toBe(false);

    // POST-only STT relay returning 400 (valid auth, missing audio file) should succeed
    mockPostStatus = 400;
    const okRelay = await ctx.adminJson('POST', '/media-config/test', {
      kind: 'stt',
      config: { enabled: true, provider: 'openai', endpoint: 'https://voice.cosfoc.com/voice-relay/transcriptions', apiKey: 'good' },
    });
    expect(okRelay.status).toBe(200);
    expect(okRelay.json.ok).toBe(true);

    // DeepSeek probe uses /models and checks 2xx
    mockDeepSeekStatus = 200;
    const okDs = await ctx.adminJson('POST', '/media-config/test', {
      kind: 'webSearch',
      config: { enabled: true, provider: 'deepseek-tools', baseUrl: 'https://api.deepseek.com', apiKey: 'good' },
    });
    expect(okDs.status).toBe(200);
    expect(okDs.json.ok).toBe(true);

    mockDeepSeekStatus = 401;
    const badDs = await ctx.adminJson('POST', '/media-config/test', {
      kind: 'webSearch',
      config: { enabled: true, provider: 'deepseek-tools', baseUrl: 'https://api.deepseek.com', apiKey: 'bad' },
    });
    expect(badDs.status).toBe(200);
    expect(badDs.json.ok).toBe(false);
  });
});
