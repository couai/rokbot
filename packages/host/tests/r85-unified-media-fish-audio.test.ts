import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { quickConnectPreset } from '../src/kernel/model-presets.js';
import { COMMON_PROVIDER_CATALOG } from '../src/kernel/provider-catalog.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { createHostServer } from '../src/server/app.js';
import { synthesizeSpeechFromConfig } from '../src/server/external-services.js';
import { ADMIN_UI_PROVIDER_ICONS_JS } from '../src/server/provider-icons.js';

describe('r85: unified Voice & Media provider selector, Fish Audio & 1-click voice fetching', () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      await cleanupFns.pop()!();
    }
  });

  it('includes Fish Audio, ElevenLabs, Deepgram, and Fal.ai with authentic icons and mediaModels', () => {
    for (const id of ['fish-audio', 'elevenlabs', 'deepgram', 'fal-ai']) {
      const preset = COMMON_PROVIDER_CATALOG.find((p) => p.id === id);
      expect(preset, id).toBeTruthy();
      expect(preset?.category).toBe('media');
      expect((preset?.mediaModels ?? []).length).toBeGreaterThan(0);
    }
    const fish = COMMON_PROVIDER_CATALOG.find((p) => p.id === 'fish-audio')!;
    expect(fish.freeTier).toBe(true);
    expect(fish.mediaModels?.[0]?.id).toBe('s3-pro-free');
    expect(fish.mediaModels?.map((m) => m.id)).toEqual(
      expect.arrayContaining(['s3-pro-free', 's2.1-pro-free', 's3-pro', 's2.1-pro', 's2-pro', 'speech-1.6', 's1', 'asr']),
    );
    expect(ADMIN_UI_PROVIDER_ICONS_JS).toContain('"fishaudio":');
    expect(ADMIN_UI_PROVIDER_ICONS_JS).toContain('"elevenlabs":');
    expect(ADMIN_UI_PROVIDER_ICONS_JS).toContain('"deepgram":');
    expect(ADMIN_UI_PROVIDER_ICONS_JS).toContain('"fal":');
  });

  it('ships unified media selector & 1-click Fish Audio voice UI markers with valid inline JS', () => {
    for (const marker of [
      'mcRvProviderId',
      'mcSttProviderId',
      'mcTtsProviderId',
      'mcImgProviderId',
      'mcRvModelPickerBtn',
      'mcSttModelPickerBtn',
      'mcTtsModelPickerBtn',
      'mcImgModelPickerBtn',
      'openMediaModelPickerPopover',
      'renderMediaModelPickerTriggerHtml',
      'collectMediaModelsForProvider',
      's3-pro-free',
      'fetchTtsVoicesBtn',
      'goModelsFromMediaBtn',
      'media-unified-banner',
      'media-linked-strip',
      'media-voice-chip',
      'ttsVoiceSearchInput',
      'fishaudio',
      '一键获取音色',
      'qcApplyMediaDefault',
    ]) {
      expect(ADMIN_HTML, marker).toContain(marker);
    }

    const scriptMatches = Array.from(ADMIN_HTML.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi));
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const m of scriptMatches) {
      expect(() => new Function(m[1] || '')).not.toThrow();
    }
  });

  it('connects Fish Audio media-only preset, inherits credentials in media-config, fetches deduplicated voices & synthesizes speech', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rok-r85-'));
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      const hdrs: Record<string, string> = {};
      if (init?.headers) {
        const h = new Headers(init.headers);
        h.forEach((v, k) => { hdrs[k.toLowerCase()] = v; });
      }
      const bodyStr = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url, method, headers: hdrs, ...(bodyStr ? { body: bodyStr } : {}) });

      if (url.startsWith('https://api.fish.audio/model')) {
        const u = new URL(url);
        if (u.searchParams.get('self') === 'true') {
          return new Response(
            JSON.stringify({
              items: [
                { _id: 'ref-self-1', title: '我的专属女声', languages: ['zh'], tags: ['warm'], author: { nickname: 'Me' } },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            items: [
              { _id: 'ref-self-1', title: '我的专属女声', languages: ['zh'] }, // duplicate to verify dedup
              { _id: 'ref-pop-2', title: '新闻男主播', languages: ['zh'], tags: ['news'], author: { nickname: 'Fish' } },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('https://api.elevenlabs.io/v1/voices')) {
        return new Response(
          JSON.stringify({
            voices: [{ voice_id: 'el-rachel', name: 'Rachel', labels: { accent: 'american' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://api.fish.audio/v1/tts' && method === 'POST') {
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x03]), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const host = createHostServer({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      forceDemoLlm: false,
      fetchImpl: mockFetch as typeof fetch,
    });
    await host.start(false);
    cleanupFns.push(async () => {
      await host.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const setupRes = await fetch(`${host.url}/admin/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'StrongPassword123!', displayName: 'Admin' }),
    });
    const cookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const hdrs = { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: cookie };

    // 1. Quick-connect Fish Audio (media-only preset, no dummy chat profiles!)
    const prevProfilesCount = host.db.getModelConfigRow().config.profiles.length;
    const qc = quickConnectPreset(host.db, {
      presetId: 'fish-audio',
      apiKey: 'fish-secret-key-999',
      models: [],
      setAsDefault: true,
    });
    expect(qc.ok).toBe(true);
    expect(qc.providerId).toBe('prov-fish-audio');
    expect(qc.defaultRouteChanged).toBe(false);
    expect(host.db.getModelConfigRow().config.profiles.length).toBe(prevProfilesCount);

    const syncedV2 = host.db.getJsonScope<Record<string, { models: Array<{ id: string; modality: string }> }>>(
      'model_catalog_synced_v2',
      {},
    );
    expect(syncedV2['prov-fish-audio']?.models.map((m) => m.id)).toEqual(
      expect.arrayContaining(['s3-pro-free', 's2.1-pro-free', 's3-pro', 's2.1-pro', 's2-pro', 'speech-1.6', 's1', 'asr']),
    );

    // 2. Fetch Fish Audio voices (self + popular, deduplicated)
    const fetchRes = await fetch(`${host.url}/admin/api/media-config/voices/fetch`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ providerId: 'prov-fish-audio', scope: 'all', commit: true }),
    });
    expect(fetchRes.status).toBe(200);
    const fetchJson = (await fetchRes.json()) as {
      ok: boolean;
      provider: string;
      voices: Array<{ id: string; name: string; isSelf?: boolean }>;
    };
    expect(fetchJson.ok).toBe(true);
    expect(fetchJson.provider).toBe('fish');
    expect(fetchJson.voices.length).toBe(2);
    expect(fetchJson.voices[0]).toMatchObject({ id: 'ref-self-1', name: '我的专属女声', isSelf: true });
    expect(fetchJson.voices[1]).toMatchObject({ id: 'ref-pop-2', name: '新闻男主播', isSelf: false });
    expect(JSON.stringify(fetchJson)).not.toContain('fish-secret-key-999');

    // Verify cached via GET /media-config/voices
    const cacheRes = await fetch(`${host.url}/admin/api/media-config/voices?providerId=prov-fish-audio`, { headers: hdrs });
    const cacheJson = (await cacheRes.json()) as { entry: { voices: unknown[] } };
    expect(cacheJson.entry.voices.length).toBe(2);

    // 3. Test ElevenLabs voice fetch & OpenAI fallback
    const elRes = await fetch(`${host.url}/admin/api/media-config/voices/fetch`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ provider: 'elevenlabs', baseUrl: 'https://api.elevenlabs.io/v1', apiKey: 'el-key-123' }),
    });
    const elJson = (await elRes.json()) as { voices: Array<{ id: string }> };
    expect(elJson.voices[0]?.id).toBe('el-rachel');

    const oaRes = await fetch(`${host.url}/admin/api/media-config/voices/fetch`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ provider: 'openai' }),
    });
    const oaJson = (await oaRes.json()) as { voices: Array<{ id: string }> };
    expect(oaJson.voices.map((v) => v.id)).toContain('alloy');

    // 4. PUT /media-config referencing unified providerId -> inherits key, derives /v1/tts (never /v1/v1/tts!), syncs voice.json
    const putRes = await fetch(`${host.url}/admin/api/media-config`, {
      method: 'PUT',
      headers: hdrs,
      body: JSON.stringify({
        tts: {
          enabled: true,
          providerId: 'prov-fish-audio',
          model: 's3-pro-free',
          voice: 'ref-self-1',
          voiceCandidates: fetchJson.voices,
        },
      }),
    });
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as {
      config: { tts: { provider: string; endpoint: string; hasApiKey: boolean; referenceId: string } };
    };
    expect(putJson.config.tts.provider).toBe('fish');
    expect(putJson.config.tts.endpoint).toBe('https://api.fish.audio/v1/tts');
    expect(putJson.config.tts.hasApiKey).toBe(true);
    expect(putJson.config.tts.referenceId).toBe('ref-self-1');
    expect(JSON.stringify(putJson)).not.toContain('fish-secret-key-999');

    const voiceJson = JSON.parse(fs.readFileSync(path.join(dataDir, 'voice.json'), 'utf8')) as {
      tts: { provider: string; endpoint: string; model: string; referenceId: string };
      selection: { enabled: boolean; candidates: Array<{ id: string; referenceId?: string }> };
    };
    expect(voiceJson.tts.provider).toBe('fish');
    expect(voiceJson.tts.endpoint).toBe('https://api.fish.audio/v1/tts');
    expect(voiceJson.tts.model).toBe('s3-pro-free');
    expect(voiceJson.tts.referenceId).toBe('ref-self-1');
    expect(voiceJson.selection.candidates.length).toBe(2);

    // 5. Connectivity test probes GET https://api.fish.audio/model?page_size=1
    const testRes = await fetch(`${host.url}/admin/api/media-config/test`, {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({ kind: 'tts', config: { providerId: 'prov-fish-audio' } }),
    });
    const testJson = (await testRes.json()) as { ok: boolean };
    expect(testJson.ok).toBe(true);

    // 6. synthesizeSpeechFromConfig sends Fish Audio model header + reference_id
    const synth = await synthesizeSpeechFromConfig(dataDir, {
      text: '你好，这是 Fish Audio 语音测试。',
      fetchImpl: mockFetch as typeof fetch,
    });
    expect(synth).toBeTruthy();
    const ttsCall = calls.find((c) => c.url === 'https://api.fish.audio/v1/tts' && c.method === 'POST');
    expect(ttsCall).toBeTruthy();
    expect(ttsCall!.headers.authorization).toBe('Bearer fish-secret-key-999');
    expect(ttsCall!.headers.model).toBe('s3-pro-free');
    expect(JSON.parse(ttsCall!.body || '{}')).toMatchObject({ reference_id: 'ref-self-1', format: 'mp3' });
  });
});
