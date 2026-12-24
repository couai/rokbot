import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer } from '../src/server/app.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { parseOpenRouterModelsPayload } from '../src/kernel/model-catalog.js';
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
  });
});
