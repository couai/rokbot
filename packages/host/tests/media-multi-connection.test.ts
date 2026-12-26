import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  generateMediaImageWithResult,
  generateMediaVideoWithResult,
  readSpeechConfig,
  readVoiceConfig,
  runWebSearch,
  synthesizeSpeechFromConfig,
  transcribeAudio,
} from '../src/server/external-services.js';

describe('multi-connection Voice & Media config, redaction, live sync & runtime failover', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost(fetchImpl?: typeof fetch) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-media-multi-'));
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

  it('redacts nested connection apiKeys, preserves secrets on partial update, syncs model keys live, and keeps secondary on flat PUT', async () => {
    const ctx = await setupHost();
    const initialModel = await ctx.adminJson('GET', '/model');
    const cfg = initialModel.json.config as { providers: Array<Record<string, unknown>> };
    await ctx.adminJson('PUT', '/model', {
      ...cfg,
      providers: [
        ...cfg.providers,
        { id: 'prov-or', name: 'OpenRouter', apiFormat: 'openai', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-or-v1' },
        { id: 'prov-fish', name: 'Fish Audio', apiFormat: 'openai', baseUrl: 'https://api.fish.audio/v1', apiKey: 'sk-fish-v1' },
      ],
    });

    const putMulti = await ctx.adminJson('PUT', '/media-config', {
      tts: {
        enabled: true,
        connections: [
          { id: 'tts-1', label: 'Primary Fish', enabled: true, providerId: 'prov-fish', model: 's3-pro-free', voice: 'ref-a' },
          { id: 'tts-2', label: 'Backup OpenRouter', enabled: true, providerId: 'prov-or', model: 'tts-1', voice: 'alloy' },
        ],
      },
      webSearch: {
        enabled: true,
        connections: [
          { id: 'ws-1', label: 'Primary Tavily', enabled: true, provider: 'tavily', baseUrl: 'https://api.tavily.com', apiKey: 'tvly-secret-1' },
          { id: 'ws-2', label: 'Backup Exa', enabled: true, provider: 'exa', baseUrl: 'https://api.exa.ai', apiKey: 'exa-secret-2' },
        ],
      },
    });
    expect(putMulti.status).toBe(200);
    const ttsOut = (putMulti.json.config as Record<string, Record<string, unknown>>).tts!;
    const ttsConns = ttsOut.connections as Array<Record<string, unknown>>;
    expect(ttsConns.length).toBe(2);
    expect(ttsConns[0]!.apiKey).toBeUndefined();
    expect(ttsConns[0]!.hasApiKey).toBe(true);
    expect(ttsConns[1]!.apiKey).toBeUndefined();
    expect(ttsConns[1]!.hasApiKey).toBe(true);

    const wsOut = (putMulti.json.config as Record<string, Record<string, unknown>>).webSearch!;
    const wsConns = wsOut.connections as Array<Record<string, unknown>>;
    expect(wsConns[0]!.apiKey).toBeUndefined();
    expect(wsConns[0]!.hasApiKey).toBe(true);
    expect(wsConns[1]!.apiKey).toBeUndefined();
    expect(wsConns[1]!.hasApiKey).toBe(true);

    // Partial update without apiKey preserves stored ws keys
    const putPartial = await ctx.adminJson('PUT', '/media-config', {
      webSearch: {
        enabled: true,
        connections: [
          { id: 'ws-1', label: 'Primary Tavily Edited', enabled: true, provider: 'tavily', baseUrl: 'https://api.tavily.com' },
          { id: 'ws-2', label: 'Backup Exa', enabled: true, provider: 'exa', baseUrl: 'https://api.exa.ai' },
        ],
      },
    });
    expect(putPartial.status).toBe(200);
    const rawStored = ctx.server.db.getJsonScope<Record<string, Record<string, unknown>>>('media_config', {});
    const storedWsConns = rawStored.webSearch!.connections as Array<Record<string, unknown>>;
    expect(storedWsConns[0]!.apiKey).toBe('tvly-secret-1');
    expect(storedWsConns[1]!.apiKey).toBe('exa-secret-2');

    // Updating provider keys in /model updates BOTH primary and secondary live
    const m2 = await ctx.adminJson('GET', '/model');
    const c2 = m2.json.config as { providers: Array<Record<string, unknown>> };
    await ctx.adminJson('PUT', '/model', {
      ...c2,
      providers: c2.providers.map((p) => {
        if (p.id === 'prov-fish') return { ...p, apiKey: 'sk-fish-v2' };
        if (p.id === 'prov-or') return { ...p, apiKey: 'sk-or-v2' };
        return p;
      }),
    });
    const liveVoice = readVoiceConfig(ctx.tmpDir);
    expect(liveVoice?.tts?.apiKey).toBe('sk-fish-v2');
    expect(liveVoice?.ttsFallbacks?.[0]?.apiKey).toBe('sk-or-v2');

    // Legacy flat PUT updates connections[0] WITHOUT erasing connections[1]
    await ctx.adminJson('PUT', '/media-config', {
      tts: { enabled: true, providerId: 'prov-fish', model: 's2.1-pro', voice: 'ref-b' },
    });
    const afterFlat = await ctx.adminJson('GET', '/media-config');
    const afterConns = ((afterFlat.json.config as Record<string, Record<string, unknown>>).tts!.connections as Array<Record<string, unknown>>);
    expect(afterConns.length).toBe(2);
    expect(afterConns[0]!.model).toBe('s2.1-pro');
    expect(afterConns[1]!.id).toBe('tts-2');
    expect(afterConns[1]!.providerId).toBe('prov-or');
  });

  it('fails over primary -> secondary across TTS, STT, Image, Video & Web Search, and supports quick-switch & connectionId test', async () => {
    let failPrimary = true;
    const seenAuths: string[] = [];
    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      seenUrls.push(url);
      seenAuths.push(auth);

      // TTS
      if (url.includes('tts-primary.example')) {
        return failPrimary
          ? new Response('primary down', { status: 500 })
          : new Response(new Uint8Array([0x49, 0x44, 0x33, 0x03]), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
      }
      if (url.includes('tts-backup.example')) {
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
      }
      // STT
      if (url.includes('stt-primary.example')) {
        return failPrimary
          ? new Response('stt primary down', { status: 500 })
          : new Response(JSON.stringify({ text: 'from primary' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('stt-backup.example')) {
        return new Response(JSON.stringify({ text: 'from backup' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      // Image
      if (url.includes('img-primary.example')) {
        return failPrimary
          ? new Response('img primary down', { status: 500 })
          : new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('primary-png').toString('base64') }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('img-backup.example')) {
        return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from('backup-png').toString('base64') }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      // Video
      if (url.includes('vid-primary.example')) {
        return failPrimary
          ? new Response('vid primary down', { status: 500 })
          : new Response(JSON.stringify({ id: 'job-p', status: 'completed', video_url: 'https://cdn.example/primary.mp4' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('vid-backup.example')) {
        return new Response(JSON.stringify({ id: 'job-b', status: 'completed', video_url: 'https://cdn.example/backup.mp4' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      // Web Search
      if (url.includes('ws-primary.example')) {
        return failPrimary
          ? new Response('ws primary down', { status: 500 })
          : new Response(JSON.stringify({ results: [{ title: 'Primary', url: 'https://p.example', snippet: 'p' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('ws-backup.example')) {
        return new Response(JSON.stringify({ results: [{ title: 'Backup', url: 'https://b.example', snippet: 'b' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('ok', { status: 200 });
    };

    const ctx = await setupHost(mockFetch);
    await ctx.adminJson('PUT', '/media-config', {
      tts: {
        enabled: true,
        connections: [
          { id: 't1', enabled: true, provider: 'openai', baseUrl: 'https://tts-primary.example/v1', endpoint: 'https://tts-primary.example/v1/audio/speech', apiKey: 'k-t1', model: 'tts-1', voice: 'alloy' },
          { id: 't2', enabled: true, provider: 'openai', baseUrl: 'https://tts-backup.example/v1', endpoint: 'https://tts-backup.example/v1/audio/speech', apiKey: 'k-t2', model: 'tts-1', voice: 'nova' },
        ],
      },
      stt: {
        enabled: true,
        connections: [
          { id: 's1', enabled: true, provider: 'openai', baseUrl: 'https://stt-primary.example/v1', endpoint: 'https://stt-primary.example/v1/audio/transcriptions', apiKey: 'k-s1', model: 'whisper-1' },
          { id: 's2', enabled: true, provider: 'openai', baseUrl: 'https://stt-backup.example/v1', endpoint: 'https://stt-backup.example/v1/audio/transcriptions', apiKey: 'k-s2', model: 'whisper-1' },
        ],
      },
      imageGen: {
        enabled: true,
        connections: [
          { id: 'i1', enabled: true, provider: 'openai', baseUrl: 'https://img-primary.example/v1', apiKey: 'k-i1', model: 'gpt-image-1' },
          { id: 'i2', enabled: true, provider: 'openai', baseUrl: 'https://img-backup.example/v1', apiKey: 'k-i2', model: 'gpt-image-1' },
        ],
      },
      videoGen: {
        enabled: true,
        connections: [
          { id: 'v1', enabled: true, provider: 'openai', baseUrl: 'https://vid-primary.example/v1', apiKey: 'k-v1', model: 'sora-1' },
          { id: 'v2', enabled: true, provider: 'openai', baseUrl: 'https://vid-backup.example/v1', apiKey: 'k-v2', model: 'sora-2' },
        ],
      },
      webSearch: {
        enabled: true,
        connections: [
          { id: 'w1', enabled: true, provider: 'tavily', baseUrl: 'https://ws-primary.example', apiKey: 'k-w1' },
          { id: 'w2', enabled: true, provider: 'exa', baseUrl: 'https://ws-backup.example', apiKey: 'k-w2' },
        ],
      },
    });

    // Failover when primary returns 500
    const ttsRes = await synthesizeSpeechFromConfig(ctx.tmpDir, { text: 'hello', fetchImpl: mockFetch });
    expect(ttsRes).toBeTruthy();
    expect(seenUrls.some((u) => u.includes('tts-backup.example'))).toBe(true);

    const sttRes = await transcribeAudio(ctx.tmpDir, { audio: Buffer.from('RIFF'), mimeType: 'audio/wav', fetchImpl: mockFetch });
    expect(sttRes?.text).toBe('from backup');

    const imgRes = await generateMediaImageWithResult(ctx.tmpDir, { prompt: 'cat', fetchImpl: mockFetch });
    expect(imgRes.ok).toBe(true);
    if (imgRes.ok) expect(imgRes.buffer.toString('utf8')).toBe('backup-png');

    const vidRes = await generateMediaVideoWithResult(ctx.tmpDir, { prompt: 'waves', fetchImpl: mockFetch });
    expect(vidRes.ok).toBe(true);
    if (vidRes.ok) expect(vidRes.videoUrl).toBe('https://cdn.example/backup.mp4');

    const wsRes = await runWebSearch(ctx.tmpDir, 'news', 5, mockFetch);
    expect(wsRes.ok).toBe(true);
    expect(wsRes.results[0]?.title).toBe('Backup');

    // Quick-switch: promote s2 to primary -> goes straight to backup even when primary is healthy
    failPrimary = false;
    seenUrls.length = 0;
    await ctx.adminJson('PUT', '/media-config', {
      stt: {
        enabled: true,
        connections: [
          { id: 's2', enabled: true, provider: 'openai', baseUrl: 'https://stt-backup.example/v1', endpoint: 'https://stt-backup.example/v1/audio/transcriptions', model: 'whisper-1' },
          { id: 's1', enabled: true, provider: 'openai', baseUrl: 'https://stt-primary.example/v1', endpoint: 'https://stt-primary.example/v1/audio/transcriptions', model: 'whisper-1' },
        ],
      },
    });
    expect(readSpeechConfig(ctx.tmpDir)?.endpoint).toContain('stt-backup.example');
    const sttSwitched = await transcribeAudio(ctx.tmpDir, { audio: Buffer.from('RIFF'), mimeType: 'audio/wav', fetchImpl: mockFetch });
    expect(sttSwitched?.text).toBe('from backup');
    expect(seenUrls.some((u) => u.includes('stt-primary.example'))).toBe(false);

    // Per-connection test inherits stored apiKey for secondary connectionId
    seenAuths.length = 0;
    const testSec = await ctx.adminJson('POST', '/media-config/test', {
      kind: 'tts',
      connectionId: 't2',
      config: { enabled: true, provider: 'openai', endpoint: 'https://tts-backup.example/v1/audio/speech' },
    });
    expect(testSec.status).toBe(200);
    expect(seenAuths.some((a) => a === 'Bearer k-t2')).toBe(true);
  });

  it('ships collapsible multi-connection quick-switch UI markers in ADMIN_HTML with valid JS', () => {
    for (const marker of [
      'media-cap-list',
      'media-cap-card',
      'media-cap-header',
      'media-quick-pill',
      'data-media-expand',
      'data-media-quick-switch',
      'data-media-add-conn',
      'data-media-set-primary',
      'data-media-move-conn',
      'data-media-del-conn',
      'mediaExpandedKey',
      'mediaSelectedConnId',
      'mediaPendingApiKeys',
      'syncActiveMediaEditorToState',
      'buildMediaSectionPayload',
      'mcRvProviderId',
      'mcSttProviderId',
      'mcTtsProviderId',
      'mcImgProviderId',
      'mcVidProviderId',
      'mcRvModelPickerBtn',
      'mcSttModelPickerBtn',
      'mcTtsModelPickerBtn',
      'mcImgModelPickerBtn',
      'mcVidModelPickerBtn',
      'fetchTtsVoicesBtn',
      'ttsAudioSlot',
      'sttResultSlot',
      'imgResultSlot',
      'wsResultSlot',
    ]) {
      expect(ADMIN_HTML, marker).toContain(marker);
    }

    const scripts = Array.from(ADMIN_HTML.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi));
    expect(scripts.length).toBeGreaterThanOrEqual(3);
    for (const [idx, m] of scripts.entries()) {
      expect(() => new vm.Script(m[1] || '', { filename: `admin-script-${idx}.js` })).not.toThrow();
    }
  });
});
