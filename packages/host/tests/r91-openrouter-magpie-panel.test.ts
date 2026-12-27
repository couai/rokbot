import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer } from '../src/server/app.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { parseOpenRouterModelsPayload } from '../src/kernel/model-catalog.js';
import { quickConnectPreset, sanitizeModelConfig } from '../src/kernel/model-presets.js';
import { maskApiKeyPreview, resolveActiveProviderCredentials } from '../src/kernel/router.js';
import {
  generateMediaImageDirect,
  generateMediaVideoDirect,
  transcribeAudioDirect,
} from '../src/server/external-services.js';
import type { FetchLike } from '../src/kernel/providers/types.js';

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r91-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

async function adminLogin(baseUrl: string): Promise<string> {
  const r = await fetch(`${baseUrl}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'test-password-123' }),
  });
  expect(r.status).toBe(200);
  return (r.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

describe('r91: OpenRouter full multi-modal support & Magpie panel', () => {
  it('parses OpenRouter multi-modal catalog accurately (chat, image, video, tts, stt, realtime, free)', () => {
    const allPayload = {
      data: [
        {
          id: 'openrouter/free',
          name: 'OpenRouter: Free Models Router',
          context_length: 200000,
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          pricing: { prompt: '0', completion: '0' },
        },
        {
          id: 'google/gemma-4-26b-a4b-it:free',
          name: 'Google: Gemma 4 26B A4B (free)',
          context_length: 262144,
          architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
          pricing: { prompt: '0', completion: '0' },
        },
        {
          id: 'z-ai/glm-5.3:free',
          name: 'Z.AI: GLM 5.3 (free)',
          context_length: 1000000,
          architecture: { input_modalities: ['text'], output_modalities: ['text'] },
          pricing: { prompt: '0', completion: '0' },
          supported_parameters: ['reasoning'],
        },
        {
          id: 'google/gemini-2.5-flash-image',
          name: 'Google: Nano Banana (Gemini Image)',
          context_length: 32768,
          architecture: { input_modalities: ['text', 'image'], output_modalities: ['image', 'text'] },
          pricing: { prompt: '0', completion: '0', image_output: '0.00003' },
        },
        {
          id: 'bytedance/seedance-2.6-flash',
          name: 'ByteDance: Seedance 2.6 Flash',
          architecture: { input_modalities: ['text'], output_modalities: ['video'] },
          pricing: { prompt: '0', completion: '0' },
        },
        {
          id: 'resembleai/chatterbox-multilingual',
          name: 'Resemble AI: Chatterbox Multilingual',
          architecture: { input_modalities: ['text'], output_modalities: ['speech'] },
          supported_voices: ['default', 'warm'],
          pricing: { prompt: '0.000001', completion: '0' },
        },
        {
          id: 'inworld/inworld-stt-1.5',
          name: 'Inworld: STT-1.5',
          architecture: { input_modalities: ['audio'], output_modalities: ['transcription'] },
          pricing: { prompt: '0.00002', completion: '0' },
        },
        {
          id: 'google/lyria-4',
          name: 'Google: Lyria 4',
          architecture: { input_modalities: ['text', 'audio'], output_modalities: ['text', 'audio'] },
          pricing: { prompt: '0', completion: '0', request: '0.1' },
        },
        {
          id: 'openai/text-embedding-3-small',
          name: 'OpenAI: Text Embedding 3 Small',
          architecture: { input_modalities: ['text'], output_modalities: ['embeddings'] },
          pricing: { prompt: '0.00000002', completion: '0' },
        },
      ],
    };
    const videoPayload = {
      data: [
        {
          id: 'bytedance/seedance-2.6-flash',
          name: 'ByteDance: Seedance 2.6 Flash',
          supported_resolutions: ['720p', '1080p'],
          supported_aspect_ratios: ['16:9', '9:16'],
          supported_durations: [5, 10],
          generate_audio: true,
        },
      ],
    };

    const parsed = parseOpenRouterModelsPayload(allPayload, videoPayload);
    const byId = new Map(parsed.map((m) => [m.id, m]));

    expect(byId.get('openrouter/free')?.modality).toBe('chat');
    expect(byId.get('openrouter/free')?.isFree).toBe(true);
    expect(byId.get('openrouter/free')?.vendor).toBe('其他');

    expect(byId.get('google/gemma-4-26b-a4b-it:free')?.displayName).toBe('Gemma 4 26B A4B (free)');
    expect(byId.get('google/gemma-4-26b-a4b-it:free')?.vendor).toBe('Google');
    expect(byId.get('google/gemma-4-26b-a4b-it:free')?.isFree).toBe(true);

    expect(byId.get('z-ai/glm-5.3:free')?.vendor).toBe('智谱');
    expect(byId.get('z-ai/glm-5.3:free')?.efforts).toEqual(['low', 'medium', 'high']);

    // Paid image model with prompt:"0" but image_output:"0.00003" MUST classify as image and NOT free
    const img = byId.get('google/gemini-2.5-flash-image')!;
    expect(img.modality).toBe('image');
    expect(img.isFree).toBeUndefined();

    const vid = byId.get('bytedance/seedance-2.6-flash')!;
    expect(vid.modality).toBe('video');
    expect(vid.vendor).toBe('字节跳动');
    expect(vid.videoMeta).toEqual({
      resolutions: ['720p', '1080p'],
      aspectRatios: ['16:9', '9:16'],
      durations: [5, 10],
      generateAudio: true,
    });

    const tts = byId.get('resembleai/chatterbox-multilingual')!;
    expect(tts.modality).toBe('tts');
    expect(tts.supportedVoices).toEqual(['default', 'warm']);

    expect(byId.get('inworld/inworld-stt-1.5')?.modality).toBe('stt');
    expect(byId.get('google/lyria-4')?.modality).toBe('realtime');
    expect(byId.get('openai/text-embedding-3-small')?.modality).toBe('embedding');
  });

  it('masks api keys and routes Anthropic protocol keys to OpenRouter Anthropic endpoint', () => {
    expect(maskApiKeyPreview('sk-or-v1-abcdef916')).toBe('sk-o...f916');
    expect(maskApiKeyPreview('short')).toBe('****');

    const resolved = resolveActiveProviderCredentials({
      id: 'prov-openrouter-free',
      name: 'OpenRouter',
      apiFormat: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      extraEndpoints: {
        openai: 'https://openrouter.ai/api/v1',
        anthropic: 'https://openrouter.ai/api',
      },
      apiKeys: [
        { id: 'k1', apiKey: 'sk-or-key-1111', protocol: 'openai', active: false },
        { id: 'k2', apiKey: 'sk-or-key-2222', protocol: 'anthropic', active: true },
      ],
    });
    expect(resolved.apiKey).toBe('sk-or-key-2222');
    expect(resolved.apiFormat).toBe('anthropic');
    expect(resolved.baseUrl).toBe('https://openrouter.ai/api');
    expect(resolved.headers?.['HTTP-Referer']).toBe('https://rokbot.dev');
    expect(resolved.headers?.['X-Title']).toBe('RokBot');
  });

  it('supports OpenRouter image generation (chat/completions modalities), JSON STT, and async video polling', async () => {
    const fakePngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
    const seenRequests: Array<{ url: string; method: string; body?: string; contentType?: string }> = [];
    let videoPollCount = 0;

    const mockFetch: FetchLike = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const bodyStr = typeof init?.body === 'string' ? init.body : undefined;
      const hdrs = init?.headers as Record<string, string> | undefined;
      seenRequests.push({ url: u, method, body: bodyStr, contentType: hdrs?.['Content-Type'] });

      if (u === 'https://openrouter.ai/api/v1/chat/completions') {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  images: [{ image_url: { url: `data:image/png;base64,${fakePngBase64}` } }],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (u === 'https://openrouter.ai/api/v1/audio/transcriptions') {
        return new Response(JSON.stringify({ text: '你好 OpenRouter', language: 'zh' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u === 'https://openrouter.ai/api/v1/videos' && method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 'vid-job-1',
            status: 'processing',
            polling_url: 'https://openrouter.ai/api/v1/videos/vid-job-1',
          }),
          { status: 202, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (u === 'https://openrouter.ai/api/v1/videos/vid-job-1' && method === 'GET') {
        videoPollCount++;
        if (videoPollCount >= 1) {
          return new Response(
            JSON.stringify({
              id: 'vid-job-1',
              status: 'completed',
              unsigned_urls: ['https://cdn.openrouter.ai/videos/out.mp4'],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }
      return new Response('not found', { status: 404 });
    };

    const imgRes = await generateMediaImageDirect({
      provider: {
        id: 'prov-openrouter-free',
        adapter: 'openrouter-images',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-or-test-key',
      },
      model: 'google/gemini-2.5-flash-image',
      prompt: 'a cute robot',
      size: '1024x1024',
      fetchImpl: mockFetch,
    });
    expect(imgRes.ok).toBe(true);
    if (imgRes.ok) {
      expect(imgRes.mimeType).toBe('image/png');
      expect(imgRes.buffer.length).toBeGreaterThan(8);
    }
    const imgBody = JSON.parse(seenRequests[0]!.body ?? '{}');
    expect(imgBody.modalities).toEqual(['image', 'text']);

    const sttRes = await transcribeAudioDirect(
      {
        provider: 'openrouter',
        endpoint: 'https://openrouter.ai/api/v1/audio/transcriptions',
        model: 'openai/whisper-large-v3',
        apiKey: 'sk-or-test-key',
      },
      {
        audio: Buffer.from('RIFFtest'),
        mimeType: 'audio/wav',
        language: 'zh',
        fetchImpl: mockFetch,
      },
    );
    expect(sttRes.ok).toBe(true);
    if (sttRes.ok) expect(sttRes.text).toBe('你好 OpenRouter');
    const sttBody = JSON.parse(seenRequests[1]!.body ?? '{}');
    expect(sttBody.input_audio?.format).toBe('wav');
    expect(typeof sttBody.input_audio?.data).toBe('string');

    const vidRes = await generateMediaVideoDirect({
      provider: {
        id: 'prov-openrouter-free',
        adapter: 'openrouter-videos',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-or-test-key',
      },
      model: 'bytedance/seedance-2.6-flash',
      prompt: 'ocean waves at sunset',
      duration: 5,
      resolution: '720p',
      aspectRatio: '16:9',
      pollIntervalMs: 100,
      fetchImpl: mockFetch,
    });
    expect(vidRes.ok).toBe(true);
    if (vidRes.ok) {
      expect(vidRes.status).toBe('completed');
      expect(vidRes.videoUrl).toBe('https://cdn.openrouter.ai/videos/out.mp4');
    }
  });

  it('persists multi-key OpenRouter config safely, queries credits, and applies default video model', async () => {
    const dataDir = makeTmpDir();
    const mockFetch: FetchLike = async (url) => {
      const u = String(url);
      if (u === 'https://openrouter.ai/api/v1/credits') {
        return new Response(
          JSON.stringify({ data: { total_credits: 25.5, total_usage: 5.25 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const server = createHostServer({
      dataDir,
      port: 0,
      forceDemoLlm: true,
      fetchImpl: mockFetch,
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'test-password-123' });
    await server.start(false);
    try {
      const baseUrl = server.url;
      const cookieHeader = await adminLogin(baseUrl);

      const getRes = await fetch(`${baseUrl}/admin/api/model`, { headers: { Cookie: cookieHeader } });
      const getJson = (await getRes.json()) as { config: Record<string, unknown> };
      const cfg = getJson.config as {
        version: number;
        providers: Array<Record<string, unknown>>;
        profiles: Array<Record<string, unknown>>;
        defaultRoute: Record<string, unknown>;
      };

      cfg.providers.push({
        id: 'prov-openrouter-free',
        name: 'OpenRouter',
        apiFormat: 'openai',
        baseUrl: 'https://openrouter.ai/api/v1',
        extraEndpoints: {
          openai: 'https://openrouter.ai/api/v1',
          anthropic: 'https://openrouter.ai/api',
        },
        apiKeys: [
          {
            id: 'key-1',
            label: 'Primary',
            apiKey: 'sk-or-v1-secretkey9916',
            protocol: 'any',
            active: true,
          },
        ],
        fetchModelsList: true,
        streamEnabled: true,
        errorHandling: 'host',
        defaultMaxImagesPerRequest: 8,
        defaultSummaryThresholdTokens: 500000,
      });

      const putRes = await fetch(`${baseUrl}/admin/api/model`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, 'x-rokbot-csrf': '1' },
        body: JSON.stringify(cfg),
      });
      expect(putRes.status).toBe(200);
      const putJson = (await putRes.json()) as { config: { providers: Array<Record<string, unknown>> } };
      const orProv = putJson.config.providers.find((p) => p.id === 'prov-openrouter-free')!;
      expect(orProv.hasApiKey).toBe(true);
      expect(orProv.keyPreview).toBe('sk-o...9916');
      expect((orProv as { apiKey?: string }).apiKey).toBeUndefined();
      const apiKeys = orProv.apiKeys as Array<Record<string, unknown>>;
      expect(apiKeys[0]?.keyPreview).toBe('sk-o...9916');
      expect(apiKeys[0]?.apiKey).toBeUndefined();

      // Re-saving without apiKey preserves stored secret & preserves explicit empty enabledMediaModels arrays
      const updatedWithEmptyMedia = JSON.parse(JSON.stringify(putJson.config)) as {
        providers: Array<Record<string, unknown>>;
      };
      const targetOr = updatedWithEmptyMedia.providers.find((p) => p.id === 'prov-openrouter-free')!;
      targetOr.enabledMediaModels = { image: [], video: [] };
      const putRes2 = await fetch(`${baseUrl}/admin/api/model`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, 'x-rokbot-csrf': '1' },
        body: JSON.stringify(updatedWithEmptyMedia),
      });
      expect(putRes2.status).toBe(200);
      const getAfterEmpty = (await (
        await fetch(`${baseUrl}/admin/api/model`, { headers: { Cookie: cookieHeader } })
      ).json()) as { config: { providers: Array<Record<string, unknown>> } };
      const orAfter = getAfterEmpty.config.providers.find((p) => p.id === 'prov-openrouter-free')!;
      expect(orAfter.enabledMediaModels).toEqual({ image: [], video: [] });

      // Query credits using preserved secret
      const credRes = await fetch(`${baseUrl}/admin/api/model/providers/prov-openrouter-free/credits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, 'x-rokbot-csrf': '1' },
        body: JSON.stringify({}),
      });
      const credJson = (await credRes.json()) as { ok: boolean; remainingCredits: number; totalUsage: number };
      expect(credJson.ok).toBe(true);
      expect(credJson.remainingCredits).toBeCloseTo(20.25, 2);
      expect(credJson.totalUsage).toBeCloseTo(5.25, 2);

      // Apply default video model -> writes media.json defaults.video
      const appVidRes = await fetch(`${baseUrl}/admin/api/model/providers/prov-openrouter-free/apply-default`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, 'x-rokbot-csrf': '1' },
        body: JSON.stringify({
          target: 'video',
          model: 'bytedance/seedance-2.6-flash',
          displayName: 'Seedance 2.6 Flash',
        }),
      });
      expect(appVidRes.status).toBe(200);
      const appVidJson = (await appVidRes.json()) as { ok: boolean; mediaConfig: { videoGen: { model: string; provider: string } } };
      expect(appVidJson.ok).toBe(true);
      expect(appVidJson.mediaConfig.videoGen.model).toBe('bytedance/seedance-2.6-flash');
      expect(appVidJson.mediaConfig.videoGen.provider).toBe('openrouter');

      const mediaJsonPath = path.join(dataDir, 'media.json');
      const mediaFile = JSON.parse(fs.readFileSync(mediaJsonPath, 'utf8')) as {
        defaults?: { video?: string };
        models?: Array<{ kind?: string; model?: string }>;
      };
      expect(mediaFile.defaults?.video).toContain('bytedance/seedance-2.6-flash');
      expect(mediaFile.models?.some((m) => m.kind === 'video' && m.model === 'bytedance/seedance-2.6-flash')).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it('compiles all inline <script> blocks in ADMIN_HTML cleanly and includes OpenRouter Magpie & Video Gen UI markers', () => {
    const scriptMatches = Array.from(ADMIN_HTML.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi));
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const [idx, m] of scriptMatches.entries()) {
      const code = m[1] ?? '';
      if (!code.trim()) continue;
      expect(() => new Function(code), `script block #${idx} syntax error`).not.toThrow();
    }
    expect(ADMIN_HTML).toContain('data-check-or-credits');
    expect(ADMIN_HTML).toContain('data-toggle-add-key');
    expect(ADMIN_HTML).toContain('data-prov-model-search');
    expect(ADMIN_HTML).toContain('data-filter-val="free"');
    expect(ADMIN_HTML).toContain('pdmSummaryThreshInput');
    expect(ADMIN_HTML).toContain('pdmMaxImgInput');
    expect(ADMIN_HTML).toContain('mcVidModelPickerBtn');
    expect(ADMIN_HTML).toContain('vidGenTestBtn');
    expect(ADMIN_HTML).toContain('filterProviderModelsList');
    expect(ADMIN_HTML).toContain('getProviderMediaEnabledIds');
    expect(ADMIN_HTML).toContain('getProviderCatalogByModality');
    expect(ADMIN_HTML).toContain('pdmModelsSlot_');
    expect(ADMIN_HTML).toContain('pdmAccountsSlot_');
    expect(ADMIN_HTML).toContain('data-edit-key-inline');
    expect(ADMIN_HTML).toContain('data-expand-more-models');
    expect(ADMIN_HTML).toContain('omitCatalog=1');
    expect(ADMIN_HTML).toContain('oauthPanelHtml + connectedProvidersHtml + subscriptionPanelHtml + commonCatalogPanelHtml');
    expect(ADMIN_HTML).toContain('connectedProvidersHtml + oauthPanelHtml + subscriptionPanelHtml + commonCatalogPanelHtml');
    const modalBackdropMatch = ADMIN_HTML.match(/\.modal-backdrop\s*\{[^}]*\}/);
    expect(modalBackdropMatch).toBeTruthy();
    expect(modalBackdropMatch?.[0]).not.toContain('backdrop-filter: blur(');
  });

  it('updates active key via top-level apiKey with redacted apiKeys, clears label with null, and honors ?omitCatalog=1', async () => {
    const dataDir = makeTmpDir();
    const server = createHostServer({
      dataDir,
      port: 0,
      forceDemoLlm: true,
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'test-password-123' });
    await server.start(false);
    try {
      const baseUrl = server.url;
      const cookieHeader = await adminLogin(baseUrl);

      const getRes = await fetch(`${baseUrl}/admin/api/model`, { headers: { Cookie: cookieHeader } });
      const getJson = (await getRes.json()) as { config: { version: number; providers: Array<Record<string, unknown>>; profiles: Array<Record<string, unknown>>; defaultRoute: Record<string, unknown> } };
      const cfg = getJson.config;
      cfg.providers.push({
        id: 'prov-openrouter-free',
        name: 'OpenRouter',
        apiFormat: 'openai',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKeys: [
          {
            id: 'key-1',
            label: 'Primary',
            apiKey: 'sk-or-v1-oldsecret1111',
            protocol: 'any',
            active: true,
          },
        ],
      });

      const createRes = await fetch(`${baseUrl}/admin/api/model`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, 'x-rokbot-csrf': '1' },
        body: JSON.stringify(cfg),
      });
      expect(createRes.status).toBe(200);
      const createdJson = (await createRes.json()) as { config: { providers: Array<Record<string, unknown>> }; syncedCatalogs?: unknown };
      expect(createdJson.syncedCatalogs).toBeDefined();

      // Re-save with top-level Bearer-prefixed apiKey while sending redacted apiKeys (no secret in array) and label: null
      const updatePayload = JSON.parse(JSON.stringify(createdJson.config)) as { providers: Array<Record<string, unknown>> };
      const targetOr = updatePayload.providers.find((p) => p.id === 'prov-openrouter-free')!;
      targetOr.apiKey = 'Bearer sk-or-v1-newsecret2222';
      (targetOr.apiKeys as Array<Record<string, unknown>>)[0]!.label = null;

      const omitRes = await fetch(`${baseUrl}/admin/api/model?omitCatalog=1`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, 'x-rokbot-csrf': '1' },
        body: JSON.stringify(updatePayload),
      });
      expect(omitRes.status).toBe(200);
      const omitJson = (await omitRes.json()) as { config: { providers: Array<Record<string, unknown>> }; syncedCatalogs?: unknown };
      expect('syncedCatalogs' in omitJson).toBe(false);

      const orAfter = omitJson.config.providers.find((p) => p.id === 'prov-openrouter-free')!;
      expect(orAfter.keyPreview).toBe('sk-o...2222');
      expect((orAfter as { apiKey?: string }).apiKey).toBeUndefined();
      const afterKeys = orAfter.apiKeys as Array<Record<string, unknown>>;
      expect(afterKeys[0]?.keyPreview).toBe('sk-o...2222');
      expect(afterKeys[0]?.label).toBeUndefined();
      expect(afterKeys[0]?.apiKey).toBeUndefined();

      // Confirm DB persisted normalized secret on both top-level and active entry
      const dbOr = server.db.getModelConfigRow().config.providers.find((p) => p.id === 'prov-openrouter-free')!;
      expect(dbOr.apiKey).toBe('sk-or-v1-newsecret2222');
      expect(dbOr.apiKeys?.[0]?.apiKey).toBe('sk-or-v1-newsecret2222');
      expect(dbOr.apiKeys?.[0]?.label).toBeUndefined();

      // Default PUT /admin/api/model still includes syncedCatalogs
      const defaultRes = await fetch(`${baseUrl}/admin/api/model`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, 'x-rokbot-csrf': '1' },
        body: JSON.stringify(omitJson.config),
      });
      expect(defaultRes.status).toBe(200);
      const defaultJson = (await defaultRes.json()) as { syncedCatalogs?: unknown };
      expect('syncedCatalogs' in defaultJson).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it('routes OpenRouter testProfile auth/headers/URLs accurately and rejects URL-as-key or missing key', async () => {
    const dataDir = makeTmpDir();
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];

    const mockFetch: FetchLike = async (url, init) => {
      const hdrs: Record<string, string> = {};
      if (init?.headers) {
        const h = new Headers(init.headers as HeadersInit);
        h.forEach((v, k) => { hdrs[k.toLowerCase()] = v; });
      }
      const u = String(url);
      seen.push({ url: u, headers: hdrs });

      if (u === 'https://openrouter.ai/api/v1/chat/completions') {
        return new Response(
          'data: {"choices":[{"delta":{"content":"pong"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      if (u === 'https://openrouter.ai/api/v1/messages') {
        return new Response(
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"pong"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      return new Response('unexpected url: ' + u, { status: 404 });
    };

    const server = createHostServer({
      dataDir,
      port: 0,
      forceDemoLlm: false,
      fetchImpl: mockFetch,
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'test-password-123' });
    await server.start(false);
    try {
      const baseUrl = server.url;
      const cookieHeader = await adminLogin(baseUrl);

      server.db.mutateModelConfig((cur) => {
        cur.providers.push(
          {
            id: 'prov-or-chat',
            name: 'OR Chat',
            apiFormat: 'openai',
            baseUrl: 'http://openrouter.ai/api/v1',
            apiKeys: [{ id: 'kc1', apiKey: 'sk-or-v1-chatkey1234', protocol: 'any', active: true }],
          },
          {
            id: 'prov-or-anth',
            name: 'OR Anth',
            apiFormat: 'openai',
            baseUrl: 'https://openrouter.ai/api/v1',
            extraEndpoints: { anthropic: 'https://openrouter.ai/api' },
            apiKeys: [{ id: 'ka1', apiKey: 'sk-or-v1-anthkey5678', protocol: 'anthropic', active: true }],
          },
          {
            id: 'prov-or-urlkey',
            name: 'OR UrlKey',
            apiFormat: 'openai',
            baseUrl: 'https://openrouter.ai/api/v1',
            apiKey: 'https://openrouter.ai/',
          },
          {
            id: 'prov-or-empty',
            name: 'OR Empty',
            apiFormat: 'openai',
            baseUrl: 'https://openrouter.ai/api/v1',
          },
        );
        cur.profiles.push(
          { id: 'prof-or-chat', name: 'OR Chat', providerId: 'prov-or-chat', model: 'prime-intellect/intellect-4:free', efforts: ['default'] },
          { id: 'prof-or-anth', name: 'OR Anth', providerId: 'prov-or-anth', model: 'anthropic/claude-sonnet-4', efforts: ['default'] },
          { id: 'prof-or-urlkey', name: 'OR UrlKey', providerId: 'prov-or-urlkey', model: 'openrouter/free', efforts: ['default'] },
          { id: 'prof-or-empty', name: 'OR Empty', providerId: 'prov-or-empty', model: 'openrouter/free', efforts: ['default'] },
        );
        return { config: cur, result: undefined };
      });

      // 1) apiKeys-only OpenRouter provider with http:// baseUrl normalizes to https:// and sends OR headers
      const chatRes = await server.router.testProfile({ profileId: 'prof-or-chat' });
      expect(chatRes.ok).toBe(true);
      expect(seen[0]?.url).toBe('https://openrouter.ai/api/v1/chat/completions');
      expect(seen[0]?.headers.authorization).toBe('Bearer sk-or-v1-chatkey1234');
      expect(seen[0]?.headers['http-referer']).toBe('https://rokbot.dev');
      expect(seen[0]?.headers['x-title']).toBe('RokBot');

      // 2) Active key with protocol: 'anthropic' hits /api/v1/messages with BOTH x-api-key and Authorization: Bearer
      const anthRes = await server.router.testProfile({ profileId: 'prof-or-anth' });
      expect(anthRes.ok).toBe(true);
      expect(seen[1]?.url).toBe('https://openrouter.ai/api/v1/messages');
      expect(seen[1]?.headers['x-api-key']).toBe('sk-or-v1-anthkey5678');
      expect(seen[1]?.headers.authorization).toBe('Bearer sk-or-v1-anthkey5678');
      expect(seen[1]?.headers['http-referer']).toBe('https://rokbot.dev');
      expect(seen[1]?.headers['x-title']).toBe('RokBot');

      // 3) Stored URL-as-key fast-fails (400) without calling upstream fetch
      const countBeforeGuards = seen.length;
      const urlKeyRes = await server.router.testProfile({ profileId: 'prof-or-urlkey' });
      expect(urlKeyRes.ok).toBe(false);
      expect(urlKeyRes.statusCode).toBe(400);
      expect(urlKeyRes.error).toMatch(/网址|API Key/);
      expect(seen.length).toBe(countBeforeGuards);

      // 4) /credits endpoint also rejects URL-as-key with actionable Chinese message
      const credRes = await fetch(`${baseUrl}/admin/api/model/providers/prov-or-urlkey/credits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, 'x-rokbot-csrf': '1' },
        body: JSON.stringify({}),
      });
      const credJson = (await credRes.json()) as { ok: boolean; error?: string };
      expect(credJson.ok).toBe(false);
      expect(credJson.error).toMatch(/网址|API Key/);
      expect(seen.length).toBe(countBeforeGuards);

      // 5) Missing OpenRouter key fast-fails (401) without calling upstream fetch
      const emptyRes = await server.router.testProfile({ profileId: 'prof-or-empty' });
      expect(emptyRes.ok).toBe(false);
      expect(emptyRes.statusCode).toBe(401);
      expect(emptyRes.error).toMatch(/OpenRouter API Key/);
      expect(seen.length).toBe(countBeforeGuards);
    } finally {
      await server.stop();
    }
  });

  it('guards quickConnectPreset against URL keys, updates only the active key, and redacts sanitizeModelConfig', async () => {
    const dataDir = makeTmpDir();
    const server = createHostServer({
      dataDir,
      port: 0,
      forceDemoLlm: true,
    });
    await server.start(false);
    try {
      // Reject URL-as-key with 400
      let caughtStatus: number | undefined;
      try {
        quickConnectPreset(server.db, {
          presetId: 'openrouter-free',
          apiKey: 'https://openrouter.ai/',
        });
      } catch (err) {
        caughtStatus = (err as { status?: number }).status;
      }
      expect(caughtStatus).toBe(400);

      // Seed existing 2-key OpenRouter provider (index 0 inactive, index 1 active)
      server.db.mutateModelConfig((cur) => {
        cur.providers.push({
          id: 'prov-openrouter-free',
          name: 'OpenRouter',
          apiFormat: 'openai',
          baseUrl: 'https://openrouter.ai/api/v1',
          apiKey: 'sk-or-v1-old11111',
          apiKeys: [
            { id: 'k0', apiKey: 'sk-or-v1-keep0000', protocol: 'any', active: false },
            { id: 'k1', apiKey: 'sk-or-v1-old11111', protocol: 'any', active: true },
          ],
        });
        return { config: cur, result: undefined };
      });

      quickConnectPreset(server.db, {
        presetId: 'openrouter-free',
        baseUrl: 'http://openrouter.ai/api/v1',
        apiKey: 'Bearer sk-or-v1-new22222',
        model: 'openrouter/free',
        autoSync: false,
      });

      const cfg = server.db.getModelConfigRow().config;
      const stored = cfg.providers.find((p) => p.id === 'prov-openrouter-free')!;
      expect(stored.baseUrl).toBe('https://openrouter.ai/api/v1');
      expect(stored.apiKey).toBe('sk-or-v1-new22222');
      expect(stored.apiKeys?.[0]?.apiKey).toBe('sk-or-v1-keep0000');
      expect(stored.apiKeys?.[1]?.apiKey).toBe('sk-or-v1-new22222');

      const sanitized = sanitizeModelConfig(cfg);
      const sanProv = sanitized.providers.find((p) => p.id === 'prov-openrouter-free')!;
      expect(sanProv.hasApiKey).toBe(true);
      expect(sanProv.keyPreview).toBe('sk-o...2222');
      expect((sanProv as { apiKey?: string }).apiKey).toBeUndefined();
      expect(sanProv.apiKeys?.[0]?.keyPreview).toBe('sk-o...0000');
      expect(sanProv.apiKeys?.[1]?.keyPreview).toBe('sk-o...2222');
      expect((sanProv.apiKeys?.[0] as { apiKey?: string } | undefined)?.apiKey).toBeUndefined();
      expect((sanProv.apiKeys?.[1] as { apiKey?: string } | undefined)?.apiKey).toBeUndefined();
    } finally {
      await server.stop();
    }
  });

  it('wires catalog defaultHeaders (including Perplexity X-Pplx-Integration) with case-insensitive overrides', async () => {
    // 1. Default catalog header injected for Perplexity base URLs
    const pplxRoot = resolveActiveProviderCredentials({
      id: 'prov-pplx',
      name: 'Perplexity',
      apiFormat: 'openai',
      baseUrl: 'https://api.perplexity.ai',
      apiKey: 'pplx-test-1234',
    });
    expect(pplxRoot.headers?.['X-Pplx-Integration']).toBe('rokbot');

    const pplxV1 = resolveActiveProviderCredentials({
      id: 'prov-pplx-v1',
      name: 'Perplexity v1',
      apiFormat: 'openai',
      baseUrl: 'https://api.perplexity.ai/v1',
      apiKey: 'pplx-test-1234',
    });
    expect(pplxV1.headers?.['X-Pplx-Integration']).toBe('rokbot');

    // 2. User-configured headers override defaults (exact and different casing, no duplicate key)
    const pplxExactOverride = resolveActiveProviderCredentials({
      id: 'prov-pplx-override',
      name: 'Perplexity Custom',
      apiFormat: 'openai',
      baseUrl: 'https://api.perplexity.ai',
      apiKey: 'pplx-test-1234',
      headers: { 'X-Pplx-Integration': 'custom-app' },
    });
    expect(pplxExactOverride.headers?.['X-Pplx-Integration']).toBe('custom-app');

    const pplxCaseOverride = resolveActiveProviderCredentials({
      id: 'prov-pplx-case',
      name: 'Perplexity Lower',
      apiFormat: 'openai',
      baseUrl: 'https://api.perplexity.ai',
      apiKey: 'pplx-test-1234',
      headers: { 'x-pplx-integration': 'lower-custom' },
    });
    expect(pplxCaseOverride.headers?.['x-pplx-integration']).toBe('lower-custom');
    expect(pplxCaseOverride.headers?.['X-Pplx-Integration']).toBeUndefined();

    // 3. Unrelated or spoofed hostnames must NOT receive X-Pplx-Integration
    const openai = resolveActiveProviderCredentials({
      id: 'prov-openai',
      name: 'OpenAI',
      apiFormat: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-1234',
    });
    expect(openai.headers?.['X-Pplx-Integration']).toBeUndefined();

    const spoofed = resolveActiveProviderCredentials({
      id: 'prov-spoof',
      name: 'Spoofed',
      apiFormat: 'openai',
      baseUrl: 'https://api.perplexity.ai.evil.com/v1',
      apiKey: 'sk-test-1234',
    });
    expect(spoofed.headers?.['X-Pplx-Integration']).toBeUndefined();

    // 4. Outgoing HTTP request in ModelRouter.testProfile includes X-Pplx-Integration: rokbot
    const seenHeaders: Array<Record<string, string>> = [];
    const seenUrls: string[] = [];
    const mockFetch: FetchLike = async (url, init) => {
      seenUrls.push(String(url));
      const h = new Headers(init?.headers as HeadersInit | undefined);
      const obj: Record<string, string> = {};
      h.forEach((v, k) => {
        obj[k.toLowerCase()] = v;
      });
      seenHeaders.push(obj);
      const sse =
        'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\n' +
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
        'data: [DONE]\n\n';
      return new Response(sse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const server = await createHostServer({
      dataDir: makeTmpDir(),
      port: 0,
      host: '127.0.0.1',
      adminPassword: 'test-admin-password-123',
      demoLlm: false,
      fetchImpl: mockFetch,
    });
    await server.start(false);
    try {
      const testRes = await server.router.testProfile({
        providerId: 'prov-pplx-inline',
        apiFormat: 'openai',
        baseUrl: 'https://api.perplexity.ai',
        apiKey: 'pplx-test-1234',
        model: 'sonar',
      });
      expect(testRes.ok).toBe(true);
      expect(seenUrls[0]).toBe('https://api.perplexity.ai/chat/completions');
      expect(seenHeaders[0]?.['x-pplx-integration']).toBe('rokbot');
    } finally {
      await server.stop();
    }
  });
});
