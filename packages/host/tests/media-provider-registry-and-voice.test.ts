import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { builtinMediaModelsForProvider } from '../src/kernel/model-catalog.js';
import { findCommonProviderByBaseUrl } from '../src/kernel/provider-catalog.js';
import { createOpenAiChatProvider } from '../src/kernel/providers/openai-chat.js';
import { ADMIN_UI_CORE_MEDIA_MODEL_PICKER_JS } from '../src/server/admin-ui/core/media-model-picker.js';
import { ADMIN_UI_CAP_MODELS_MODALS_ONBOARDING_JS } from '../src/server/admin-ui/capabilities/models-modals-onboarding.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  clearExternalServiceConfigCache,
  generateMediaVideoDirect,
  readMediaConfig,
  readVoiceConfig,
  synthesizeSpeechStreamDirect,
  synthesizeSpeechDirect,
  synthesizeSpeechFromConfig,
  transcribeAudioDirect,
} from '../src/server/external-services.js';
import {
  deriveMediaEndpointForProvider,
  detectMediaProviderKind,
  getMediaProviderDescriptor,
  getUiMediaProviderRegistry,
  MEDIA_PROVIDER_REGISTRY,
  type MediaProviderDescriptor,
} from '../src/server/media-provider-registry.js';

describe('generic voice/media provider registry, provider-agnostic candidates & OpenRouter compatibility', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    clearExternalServiceConfigCache();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost(fetchImpl?: typeof fetch) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-media-reg-'));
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

  const planBase = 'https://ark.cn-beijing.volces.com/api/plan/v3';
  const planSpeech = 'https://openspeech.bytedance.com/api/v3/plan/tts/unidirectional';
  const planVideo = planBase + '/contents/generations/tasks';

  it('keeps Agent Plan separate from pay-as-you-go Ark on the same host', async () => {
    const ark = 'https://ark.cn-beijing.volces.com/api/v3';
    expect(findCommonProviderByBaseUrl(ark)?.id).toBe('volcengine-ark');
    expect(detectMediaProviderKind(ark)).not.toBe('volcengine-agent-plan');
    const plan = findCommonProviderByBaseUrl(planBase + '/')!;
    expect(plan.id).toBe('volcengine-agent-plan');
    expect(detectMediaProviderKind(planBase)).toBe(plan.id);
    expect(detectMediaProviderKind(planSpeech)).toBe(plan.id);
    expect(builtinMediaModelsForProvider({ baseUrl: ark }).map(m => m.id)).toEqual(['doubao-seedream-3-0-t2i-250415']);
    expect(builtinMediaModelsForProvider({ baseUrl: planBase }).map(m => m.id)).toContain('doubao-seed-tts-2.0');

    const ui = vm.createContext({
      URL,
      state: { providerCatalog: [findCommonProviderByBaseUrl(ark), plan] },
      planBase,
    });
    vm.runInContext(ADMIN_UI_CORE_MEDIA_MODEL_PICKER_JS + ADMIN_UI_CAP_MODELS_MODALS_ONBOARDING_JS, ui);
    expect(vm.runInContext('providerPresetVariants(state.providerCatalog[0]).map(p => p.id)', ui))
      .toEqual(['volcengine-ark', 'volcengine-agent-plan']);
    expect(vm.runInContext("collectMediaModelsForProvider({ id: 'custom', baseUrl: planBase }, 'image').map(m => m.id)", ui))
      .toEqual(plan.mediaModels!.filter(m => m.modality === 'image').map(m => m.id));

    const chat = createOpenAiChatProvider({ ...plan, apiKey: 'plan-key' }, async (url, init) => {
      expect(url).toBe(planBase + '/chat/completions');
      expect(new Headers(init.headers).get('Authorization')).toBe('Bearer plan-key');
      expect(JSON.parse(String(init.body)).model).toBe('ark-code-latest');
      return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const events = await Array.fromAsync(chat.stream({ model: plan.models[0]!, messages: [{ role: 'user', content: 'Hi' }] }));
    expect(events).toContainEqual({ type: 'done', stopReason: 'stop' });
  });

  it('binds the Agent Plan shortcut to all three generators and uses its own key', async () => {
    const calls: string[] = [];
    const ctx = await setupHost(async (input, init) => {
      const url = String(input);
      calls.push(url);
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body || '{}'));
      if (url === planSpeech) {
        expect(headers.has('Authorization')).toBe(false);
        expect(headers.get('X-Api-Key')).toBe('plan-key');
        expect(headers.get('X-Api-Resource-Id')).toBe('seed-tts-2.0');
        expect(body.req_params).toMatchObject({
          text: '你好', speaker: 'zh_female_vv_uranus_bigtts',
          audio_params: { format: 'mp3', sample_rate: 24000, speech_rate: 20 },
        });
        return new Response('{"code":0,"data":"SUQz"}\r\n{"code":0,"data":"AQI="}\n{"code":20000000}');
      }
      expect(headers.get('Authorization')).toBe('Bearer plan-key');
      if (url === planBase + '/images/generations') {
        expect(body).toEqual({ model: 'doubao-seedream-5.0-pro', prompt: 'sunset', size: '2K' });
        return Response.json({ data: [{ b64_json: 'iVBORw0KGgo=' }] });
      }
      if (url === planVideo) {
        expect(body).toMatchObject({
          model: 'doubao-seedance-2.5', content: [{ type: 'text', text: 'ocean' }],
          ratio: '16:9', resolution: '720p', duration: 5, generate_audio: false,
        });
        expect(body).not.toHaveProperty('aspect_ratio');
        expect(body).not.toHaveProperty('prompt');
        return Response.json({ id: 'task-1' });
      }
      throw new Error('Unexpected URL ' + url);
    });
    const mismatched = await ctx.adminJson('POST', '/models/quick-connect', {
      presetId: 'volcengine-ark', apiKey: 'standard-key', baseUrl: planBase + '/',
    });
    expect(mismatched.status).toBe(400);
    for (const [presetId, apiKey] of [['volcengine-ark', 'standard-key'], ['volcengine-agent-plan', 'plan-key']]) {
      const qc = await ctx.adminJson('POST', '/models/quick-connect', { presetId, apiKey, autoSync: false });
      expect(qc.json.providerId).toBe('prov-' + presetId);
    }
    const setup = await ctx.adminJson('POST', '/media-config/apply-shortcut', {
      shortcutId: 'volcengine-agent-plan', autoFetchVoices: true,
    });
    expect(setup.json.boundSections).toEqual(['tts', 'imageGen', 'videoGen']);
    expect(setup.json.voicesFetch).toMatchObject({ ok: true, voices: expect.arrayContaining([expect.objectContaining({ id: 'zh_female_vv_uranus_bigtts' })]) });
    expect(JSON.stringify(setup.json)).not.toContain('plan-key');
    const media = readMediaConfig(ctx.tmpDir);
    expect(media?.providers?.map(p => p.adapter)).toEqual(expect.arrayContaining(['seedream', 'seedance']));
    expect(media?.models?.find(m => m.kind === 'image')?.parameters).toEqual({ size: '2K' });
    expect(media?.models?.find(m => m.kind === 'video')?.parameters).toMatchObject({ duration: 5, aspectRatio: '16:9', resolution: '720p' });
    const tts = await ctx.adminJson('POST', '/media-config/test-tts', { text: '你好', speed: 1.2 });
    expect(tts.json).toMatchObject({ ok: true, audioBase64: 'SUQzAQI=', contentType: 'audio/mpeg' });
    const image = await ctx.adminJson('POST', '/media-config/test-image', { prompt: 'sunset' });
    expect(image.json).toMatchObject({ ok: true, imageBase64: 'iVBORw0KGgo=' });
    const video = await ctx.adminJson('POST', '/media-config/test-video', { prompt: 'ocean', generateAudio: false, waitForCompletion: false });
    expect(video.json).toMatchObject({ ok: true, status: 'queued', pollingUrl: planVideo + '/task-1' });
    expect(calls).toEqual([planSpeech, planBase + '/images/generations', planVideo]);
  });

  it('streams split OpenSpeech packets as PCM and rejects API errors inside HTTP 200', async () => {
    const cfg = { tts: { provider: 'volcengine-agent-plan', endpoint: planSpeech, apiKey: 'plan-key' } };
    const pcm = Buffer.alloc(128);
    const chunks = await Array.fromAsync(synthesizeSpeechStreamDirect(cfg, {
      text: 'test',
      fetchImpl: async (_, init) => {
        expect(JSON.parse(String(init.body)).req_params.audio_params.format).toBe('pcm');
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from('{"code":0,"da'));
            controller.enqueue(Buffer.from('ta":"' + pcm.toString('base64') + '"}\n{"code":20000000}\n'));
            controller.close();
          },
        }));
      },
    }));
    expect(chunks[0]?.kind).toBe('pcm');
    expect(Buffer.concat(chunks.map(c => c.data))).toEqual(pcm);
    const err = await synthesizeSpeechDirect(cfg, {
      text: 'test', fetchImpl: async () => Response.json({ code: 45000001, message: 'bad speaker' }),
    });
    expect(err).toMatchObject({ ok: false, error: expect.stringContaining('bad speaker') });
  });

  it.each([
    [{ status: 'succeeded', content: { video_url: 'https://cdn.example/video.mp4' } }, { ok: true, videoUrl: 'https://cdn.example/video.mp4' }],
    [{ status: 'failed', error: { message: 'invalid input' } }, { ok: false, error: 'invalid input' }],
    [{ status: 'expired' }, { ok: false, error: 'Video generation expired' }],
  ])('polls Seedance task IDs until a terminal state %j', async (reply, expected) => {
    const calls: string[] = [];
    const result = await generateMediaVideoDirect({
      provider: { id: 'plan', baseUrl: planVideo, adapter: 'seedance', apiKey: 'plan-key' },
      model: 'doubao-seedance-2.5', prompt: 'ocean', pollIntervalMs: 100,
      fetchImpl: async (url, init) => {
        calls.push(init.method + ' ' + url);
        return Response.json(calls.length === 1 ? { id: 'task-1' } : reply);
      },
    });
    expect(result).toMatchObject(expected);
    expect(calls).toEqual(['POST ' + planVideo, 'GET ' + planVideo + '/task-1']);
  });

  it('(1) synthesizes according to active primary provider even when candidate provider/endpoint differs, handles legacy bot voices & manual IDs', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x01]);
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        hdrs[k.toLowerCase()] = v;
      });
      calls.push({
        url,
        headers: hdrs,
        body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {},
      });
      return new Response(fakeMp3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    };

    const refId = '7f92f8afb8ec43bf81429cc1c9199cb1';
    const openRouterCfg = {
      version: 1,
      enabled: true,
      tts: {
        enabled: true,
        provider: 'openrouter',
        endpoint: 'https://openrouter.ai/api/v1/audio/speech',
        model: 'fish-audio/s3-pro:free',
        apiKey: 'sk-or-test-123',
        voice: refId,
        speed: 1.1,
      },
      selection: {
        enabled: true,
        candidates: [
          {
            id: `fish-${refId.slice(0, 8)}`,
            name: 'AD学姐',
            provider: 'fish', // dirty legacy candidate provider
            referenceId: refId,
            voice: '',
            endpoint: 'https://api.fish.audio/v1/tts', // dirty legacy candidate endpoint
          } as Record<string, unknown>,
        ],
      },
    };

    // 1a. Selecting candidate by legacy id ('fish-7f92f8af') or name ('AD学姐') sends OpenRouter /v1/audio/speech format
    const resCandidate = await synthesizeSpeechDirect(openRouterCfg, {
      text: '你好，测试 OpenRouter 音色合成',
      voice: `fish-${refId.slice(0, 8)}`,
      fetchImpl: mockFetch,
    });
    expect(resCandidate.ok).toBe(true);
    expect(calls[0]?.url).toBe('https://openrouter.ai/api/v1/audio/speech');
    expect(calls[0]?.headers['http-referer']).toBe('https://rokbot.dev');
    expect(calls[0]?.headers.model).toBeUndefined();
    expect(calls[0]?.body).toMatchObject({
      model: 'fish-audio/s3-pro:free',
      input: '你好，测试 OpenRouter 音色合成',
      voice: refId,
      response_format: 'mp3',
    });
    expect(calls[0]?.body.reference_id).toBeUndefined();

    // 1b. Legacy bot voiceId ('castor' / 'atlas') falls back to active primary's configured refId instead of sending 'castor'
    const resCastor = await synthesizeSpeechDirect(openRouterCfg, {
      text: 'Bot castor speaking',
      voice: 'castor',
      fetchImpl: mockFetch,
    });
    expect(resCastor.ok).toBe(true);
    expect(calls[1]?.body.voice).toBe(refId);

    const resAtlas = await synthesizeSpeechDirect(openRouterCfg, {
      text: 'Bot atlas speaking',
      voice: 'atlas',
      fetchImpl: mockFetch,
    });
    expect(resAtlas.ok).toBe(true);
    expect(calls[2]?.body.voice).toBe(refId);

    // 1c. Non-candidate manual voice ID passes through even when candidates list is non-empty
    const resManual = await synthesizeSpeechDirect(openRouterCfg, {
      text: 'Manual voice test',
      voice: 'manual-custom-ref-999',
      fetchImpl: mockFetch,
    });
    expect(resManual.ok).toBe(true);
    expect(calls[3]?.body.voice).toBe('manual-custom-ref-999');

    // 1d. Reverse mismatch: candidate has provider='openrouter', primary connection is Fish -> sends Fish format
    const fishPrimaryCfg = {
      version: 1,
      enabled: true,
      tts: {
        enabled: true,
        provider: 'fish',
        endpoint: 'https://api.fish.audio/v1/tts',
        model: 's3-pro-free',
        apiKey: 'sk-fish-test',
        referenceId: refId,
      },
      selection: {
        enabled: true,
        candidates: [{ id: refId, name: 'AD学姐', provider: 'openrouter', voice: refId }],
      },
    };
    const resFish = await synthesizeSpeechDirect(fishPrimaryCfg, {
      text: 'Fish direct test',
      voice: refId,
      fetchImpl: mockFetch,
    });
    expect(resFish.ok).toBe(true);
    expect(calls[4]?.url).toBe('https://api.fish.audio/v1/tts');
    expect(calls[4]?.headers.model).toBe('s3-pro-free');
    expect(calls[4]?.body).toMatchObject({
      text: 'Fish direct test',
      format: 'mp3',
      reference_id: refId,
    });

    // 1e. Explicit provider='openai' overrides URL pattern (no URL sniffing override)
    const explicitOpenAiOnTtsPath = await synthesizeSpeechDirect(
      {
        tts: {
          provider: 'openai',
          endpoint: 'https://relay.example.com/v1/tts',
          model: 'tts-1',
          apiKey: 'sk-relay',
          voice: 'nova',
        },
      },
      { text: 'Explicit provider wins', fetchImpl: mockFetch },
    );
    expect(explicitOpenAiOnTtsPath.ok).toBe(true);
    expect(calls[5]?.body).toMatchObject({
      model: 'tts-1',
      input: 'Explicit provider wins',
      voice: 'nova',
    });
    expect(calls[5]?.body.reference_id).toBeUndefined();
  });

  it('(2) voices/fetch returns no fake OpenAI list for OpenRouter fish-audio models and custom relays; voices/save saves provider-agnostic candidates', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://openrouter.ai/api/v1/audio/speech/models') {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'fish-audio/s3-pro:free',
                output_modalities: [
                  {
                    type: 'speech',
                    supported_parameters: {
                      voice: { type: 'unknown' },
                    },
                  },
                ],
              },
              {
                id: 'openai/tts-1',
                output_modalities: [
                  {
                    type: 'speech',
                    supported_parameters: {
                      voice: { type: 'enum', values: ['alloy', 'echo'] },
                    },
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://custom-tts.example.com/v1/audio/voices') {
        return new Response('not found', { status: 404 });
      }
      if (url === 'https://relay-with-voices.example.com/v1/audio/voices') {
        return new Response(
          JSON.stringify({ voices: [{ id: 'custom-v1', name: 'Custom Voice 1' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const ctx = await setupHost(mockFetch);

    // OpenRouter fish-audio/s3-pro:free has voice.type='unknown' -> MUST return empty voices + supportsManualInput=true (no fake 8 OpenAI voices!)
    const orFishRes = await ctx.adminJson('POST', '/media-config/voices/fetch', {
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'fish-audio/s3-pro:free',
    });
    expect(orFishRes.status).toBe(200);
    expect(orFishRes.json.voices).toEqual([]);
    expect(orFishRes.json.supportsManualInput).toBe(true);
    expect(orFishRes.json.manualReason).toBe('model_uses_custom_voice_id');

    // OpenRouter model with explicit voice values returns real values
    const orPresetRes = await ctx.adminJson('POST', '/media-config/voices/fetch', {
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'openai/tts-1',
    });
    expect(orPresetRes.status).toBe(200);
    expect((orPresetRes.json.voices as Array<{ id: string }>).map((v) => v.id)).toEqual(['alloy', 'echo']);

    // Custom OpenAI-compatible relay without /audio/voices -> empty + manual input (not fake OpenAI list)
    const customNoList = await ctx.adminJson('POST', '/media-config/voices/fetch', {
      provider: 'custom',
      baseUrl: 'https://custom-tts.example.com/v1',
      apiKey: 'k1',
    });
    expect(customNoList.status).toBe(200);
    expect(customNoList.json.voices).toEqual([]);
    expect(customNoList.json.supportsManualInput).toBe(true);

    // OpenAI-compatible relay that implements /v1/audio/voices returns its voices
    const customWithList = await ctx.adminJson('POST', '/media-config/voices/fetch', {
      provider: 'custom',
      baseUrl: 'https://relay-with-voices.example.com/v1',
      apiKey: 'k2',
    });
    expect(customWithList.status).toBe(200);
    expect((customWithList.json.voices as Array<{ id: string }>).map((v) => v.id)).toEqual(['custom-v1']);

    // DashScope & SiliconFlow static adapters still work cleanly via registry
    const dsRes = await ctx.adminJson('POST', '/media-config/voices/fetch', {
      provider: 'dashscope',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    });
    expect((dsRes.json.voices as Array<{ id: string }>).some((v) => v.id === 'longxiaochun_v2')).toBe(true);

    // Save manual voice ID -> voice.json has NO forced fish- prefix and NO hardcoded fish endpoint!
    const manualId = '7f92f8afb8ec43bf81429cc1c9199cb1';
    const saveRes = await ctx.adminJson('POST', '/media-config/voices/save', {
      cacheKey: 'prov-openrouter-free',
      providerId: 'prov-openrouter-free',
      provider: 'openrouter',
      mode: 'merge',
      voices: [{ id: manualId, referenceId: manualId, voice: manualId, name: '我的音色' }],
    });
    expect(saveRes.status).toBe(200);
    const voiceJson = JSON.parse(fs.readFileSync(path.join(ctx.tmpDir, 'voice.json'), 'utf8')) as {
      selection: { candidates: Array<Record<string, unknown>> };
    };
    expect(voiceJson.selection.candidates[0]).toMatchObject({
      id: manualId,
      name: '我的音色',
      referenceId: manualId,
      voice: manualId,
      provider: 'openrouter',
    });
    expect(voiceJson.selection.candidates[0]?.endpoint).toBeUndefined();
  });

  it('(3) switching primary TTS connection requires zero candidate provider edits and fails over cleanly', async () => {
    let failOpenRouter = false;
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      seen.push({ url, body });
      if (url.includes('openrouter.ai/api/v1/audio/speech')) {
        if (failOpenRouter) return new Response('or down', { status: 502 });
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x03]), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }
      if (url.includes('api.fish.audio/v1/tts')) {
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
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
        { id: 'prov-fish-audio', name: 'Fish Audio', apiFormat: 'openai', baseUrl: 'https://api.fish.audio/v1', apiKey: 'sk-fish' },
        { id: 'prov-openrouter-free', name: 'OpenRouter', apiFormat: 'openai', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-or' },
      ],
    });

    const candRef = '88888888888888888888888888888888';
    const fishCandidates = [
      { id: candRef, referenceId: candRef, voice: candRef, name: 'Host Voice', provider: 'fish' },
    ];

    // Start with [fish, openrouter]
    await ctx.adminJson('PUT', '/media-config', {
      tts: {
        enabled: true,
        voiceCandidates: fishCandidates,
        connections: [
          { id: 'tts-fish', enabled: true, providerId: 'prov-fish-audio', model: 's3-pro-free', voice: candRef },
          { id: 'tts-or', enabled: true, providerId: 'prov-openrouter-free', model: 'fish-audio/s3-pro:free', voice: candRef },
        ],
      },
    });

    // Switch primary connection order to [openrouter, fish] WITHOUT touching voiceCandidates (provider stays 'fish'!)
    await ctx.adminJson('PUT', '/media-config', {
      tts: {
        enabled: true,
        connections: [
          { id: 'tts-or', enabled: true, providerId: 'prov-openrouter-free', model: 'fish-audio/s3-pro:free', voice: candRef },
          { id: 'tts-fish', enabled: true, providerId: 'prov-fish-audio', model: 's3-pro-free', voice: candRef },
        ],
      },
    });

    const liveCfg = readVoiceConfig(ctx.tmpDir);
    expect(liveCfg?.tts?.provider).toBe('openrouter');
    expect(liveCfg?.selection?.candidates?.[0]?.provider).toBe('fish');

    // Primary synthesis uses OpenRouter format even though candidate still says provider='fish'
    const okRes = await synthesizeSpeechFromConfig(ctx.tmpDir, {
      text: '切换后无需改候选',
      voice: 'Host Voice',
      fetchImpl: mockFetch,
    });
    expect(okRes).toBeTruthy();
    expect(seen[0]?.url).toBe('https://openrouter.ai/api/v1/audio/speech');
    expect(seen[0]?.body).toMatchObject({
      model: 'fish-audio/s3-pro:free',
      voice: candRef,
      input: '切换后无需改候选',
    });

    // When OpenRouter fails, fails over seamlessly to Fish using Fish format
    seen.length = 0;
    failOpenRouter = true;
    const fbRes = await synthesizeSpeechFromConfig(ctx.tmpDir, {
      text: '主连接失败自动容灾',
      voice: 'Host Voice',
      fetchImpl: mockFetch,
    });
    expect(fbRes).toBeTruthy();
    expect(seen.map((s) => s.url)).toEqual([
      'https://openrouter.ai/api/v1/audio/speech',
      'https://api.fish.audio/v1/tts',
    ]);
    expect(seen[1]?.body).toMatchObject({
      text: '主连接失败自动容灾',
      reference_id: candRef,
    });
  });

  it('(4) registry drives backend + UI dropdowns uniformly without hardcoded Fish/provider branches', async () => {
    // 4a. UI embeds MEDIA_PROVIDER_REGISTRY dynamically, removes Fish-specific UI branches, and compiles cleanly
    expect(ADMIN_HTML).toContain('var MEDIA_PROVIDER_REGISTRY =');
    expect(ADMIN_HTML).toContain('ttsAddManualVoiceBtn');
    expect(ADMIN_HTML).toContain('ttsManualVoiceId');
    expect(ADMIN_HTML).toContain('getUiMediaProtocolsForSection');
    expect(ADMIN_HTML).toContain('getUiWebSearchProtocols');
    expect(ADMIN_HTML).not.toContain('mediaProviderSupportsFish');

    const uiReg = getUiMediaProviderRegistry();
    expect(uiReg.providers.map((p) => p.id)).toEqual(MEDIA_PROVIDER_REGISTRY.map((p) => p.id));

    const scripts = Array.from(ADMIN_HTML.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi));
    expect(scripts.length).toBeGreaterThanOrEqual(3);
    for (const [idx, m] of scripts.entries()) {
      expect(() => new vm.Script(m[1] || '', { filename: `admin-reg-script-${idx}.js` })).not.toThrow();
    }

    // 4b. Adding a provider descriptor in the single registry array drives endpoint derivation, detection, TTS/STT dispatch & UI registry
    const syntheticProvider: MediaProviderDescriptor = {
      id: 'acme-audio-test',
      label: 'Acme Audio',
      sections: ['tts', 'stt'],
      matchHosts: ['acme-audio.example'],
      matchIds: ['acme-audio'],
      defaultModels: { tts: 'acme-tts-1', stt: 'acme-stt-1' },
      endpointTemplates: {
        tts: { mode: 'append-path', path: '/audio/speech' },
        stt: { mode: 'append-path', path: '/audio/transcriptions' },
      },
      tts: {
        protocol: 'openai-speech',
        defaultVoice: 'acme-default',
        supportsManualVoiceInput: true,
        supportsVoiceFetch: true,
        voiceFetchAdapter: 'static',
        staticVoices: [{ id: 'acme-v1', name: 'Acme V1', languages: ['en'] }],
      },
      stt: { protocol: 'openai-multipart' },
    };

    const mutableReg = MEDIA_PROVIDER_REGISTRY as MediaProviderDescriptor[];
    mutableReg.push(syntheticProvider);
    // Refresh registry lookup indices isn't even needed for array-scanning helpers, and getMediaProviderDescriptor can be verified for existing entries:
    expect(detectMediaProviderKind('https://api.acme-audio.example/v1')).toBe('acme-audio-test');
    expect(deriveMediaEndpointForProvider('tts', 'openrouter', 'https://openrouter.ai/api/v1')).toEqual({
      baseUrl: 'https://openrouter.ai/api/v1',
      endpoint: 'https://openrouter.ai/api/v1/audio/speech',
    });
    expect(getUiMediaProviderRegistry().providers.some((p) => p.id === 'acme-audio-test')).toBe(true);
    mutableReg.pop();

    // 4c. Explicit STT provider='openai' overrides host sniffing; ElevenLabs STT uses registry protocol cleanly
    const seenStt: Array<{ url: string; xiKey: string | null }> = [];
    const elStt = await transcribeAudioDirect(
      {
        provider: 'elevenlabs',
        endpoint: 'https://api.elevenlabs.io/v1/speech-to-text',
        apiKey: 'el-key-stt',
        model: 'scribe_v1',
      },
      {
        audio: Buffer.from('RIFFtest'),
        mimeType: 'audio/wav',
        fetchImpl: (async (input, init) => {
          seenStt.push({
            url: String(input),
            xiKey: new Headers(init?.headers).get('xi-api-key'),
          });
          return new Response(JSON.stringify({ text: 'eleven stt ok', language_code: 'en' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as typeof fetch,
      },
    );
    expect(elStt.ok).toBe(true);
    if (elStt.ok) {
      expect(elStt.text).toBe('eleven stt ok');
      expect(elStt.provider).toBe('elevenlabs');
    }
    expect(seenStt[0]?.xiKey).toBe('el-key-stt');
    expect(getMediaProviderDescriptor('bailian')?.id).toBe('dashscope');
  });

  it('(5) unifies all media sections + webSearch under /model custom providers with live headers and extraEndpoints inheritance', async () => {
    const requests: Array<{ url: string; headers: Record<string, string>; bodyText: string }> = [];
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        hdrs[k.toLowerCase()] = v;
      });
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      requests.push({ url, headers: hdrs, bodyText });

      if (url === 'https://tts.relay.example.com/v1/audio/speech') {
        return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x05]), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }
      if (url === 'https://stt.relay.example.com/v1/audio/transcriptions') {
        return new Response(JSON.stringify({ text: 'relay stt ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://img.relay.example.com/v1/images/generations') {
        return new Response(
          JSON.stringify({ data: [{ b64_json: tinyPng.toString('base64') }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://vid.relay.example.com/v1/videos') {
        return new Response(
          JSON.stringify({ id: 'vid-1', status: 'completed', video_url: 'https://cdn.example.com/v.mp4' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://search.relay.example.com/search') {
        return new Response(
          JSON.stringify({
            answer: 'Relay answer',
            results: [{ title: 'Relay hit', url: 'https://example.com', snippet: 'snippet' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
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
          id: 'prov-custom-relay',
          name: 'My Custom Relay',
          apiFormat: 'openai',
          baseUrl: 'https://relay.example.com/v1',
          apiKey: 'rk-initial-1',
          headers: { 'X-Custom-Tenant': 'acme-99', 'X-Relay-Secret': 'sec-42' },
          extraEndpoints: {
            tts: 'https://tts.relay.example.com/v1/audio/speech',
            stt: 'https://stt.relay.example.com/v1/audio/transcriptions',
            image: 'https://img.relay.example.com/v1/images/generations',
            video: 'https://vid.relay.example.com/v1/videos',
            webSearch: 'https://search.relay.example.com',
          },
        },
      ],
    });

    // Bind every capability solely via providerId — no standalone keys or custom URLs in media_config
    const putMedia = await ctx.adminJson('PUT', '/media-config', {
      tts: { enabled: true, providerId: 'prov-custom-relay', model: 'relay-tts-1', voice: 'voice-x' },
      stt: { enabled: true, providerId: 'prov-custom-relay', model: 'relay-stt-1', language: 'zh' },
      imageGen: { enabled: true, providerId: 'prov-custom-relay', model: 'relay-img-1' },
      videoGen: { enabled: true, providerId: 'prov-custom-relay', model: 'relay-vid-1' },
      webSearch: { enabled: true, provider: 'http-json', providerId: 'prov-custom-relay' },
    });
    expect(putMedia.status).toBe(200);

    const ttsTest = await ctx.adminJson('POST', '/media-config/test-tts', { text: 'hello' });
    expect(ttsTest.json.ok).toBe(true);
    const sttTest = await ctx.adminJson('POST', '/media-config/test-stt', {
      audioBase64: Buffer.from('RIFFfake').toString('base64'),
    });
    expect(sttTest.json.ok).toBe(true);
    const imgTest = await ctx.adminJson('POST', '/media-config/test-image', { prompt: 'sunset' });
    expect(imgTest.json.ok).toBe(true);
    const vidTest = await ctx.adminJson('POST', '/media-config/test-video', { prompt: 'ocean' });
    expect(vidTest.json.ok).toBe(true);
    const wsTest = await ctx.adminJson('POST', '/media-config/test-web-search', { query: 'rokbot' });
    expect(wsTest.json.ok).toBe(true);

    expect(requests.map((r) => r.url)).toEqual([
      'https://tts.relay.example.com/v1/audio/speech',
      'https://stt.relay.example.com/v1/audio/transcriptions',
      'https://img.relay.example.com/v1/images/generations',
      'https://vid.relay.example.com/v1/videos',
      'https://search.relay.example.com/search',
    ]);
    for (const r of requests) {
      expect(r.headers.authorization).toBe('Bearer rk-initial-1');
      expect(r.headers['x-custom-tenant']).toBe('acme-99');
      expect(r.headers['x-relay-secret']).toBe('sec-42');
    }

    // Update apiKey & headers ONLY in /model -> /media-config test immediately uses updated credentials live
    requests.length = 0;
    const latestModel = (await ctx.adminJson('GET', '/model')).json.config as {
      providers: Array<Record<string, unknown>>;
    };
    await ctx.adminJson('PUT', '/model', {
      ...latestModel,
      providers: latestModel.providers.map((p) =>
        p.id === 'prov-custom-relay'
          ? { ...p, apiKey: 'rk-rotated-2', headers: { 'X-Custom-Tenant': 'acme-100' } }
          : p,
      ),
    });

    const ttsRotated = await ctx.adminJson('POST', '/media-config/test-tts', { text: 'rotated' });
    expect(ttsRotated.json.ok).toBe(true);
    expect(requests[0]?.headers.authorization).toBe('Bearer rk-rotated-2');
    expect(requests[0]?.headers['x-custom-tenant']).toBe('acme-100');
  });

  it('(6) applies registry-declared media shortcuts (Fish Audio + auto voice fetch, OpenRouter) cleanly', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.fish.audio/model')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                _id: '7f92f8afb8ec43bf81429cc1c9199cb1',
                title: 'Fish 预设音色',
                languages: ['zh'],
                tags: ['warm'],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const ctx = await setupHost(mockFetch);

    // 1-click Fish Audio shortcut configures ModelProvider + extraEndpoints + binds TTS/STT + fetches voices
    const fishRes = await ctx.adminJson('POST', '/media-config/apply-shortcut', {
      shortcutId: 'fish-audio',
      apiKey: 'fish-shortcut-key-123',
      autoFetchVoices: true,
      language: 'zh',
    });
    expect(fishRes.status).toBe(200);
    expect(fishRes.json.ok).toBe(true);
    expect(fishRes.json.providerId).toBe('prov-fish-audio');
    expect(fishRes.json.boundSections).toEqual(['tts', 'stt']);

    const fishProviders = (fishRes.json.modelConfig as { providers: Array<Record<string, unknown>> }).providers;
    const fishProv = fishProviders.find((p) => p.id === 'prov-fish-audio');
    expect(fishProv).toBeTruthy();
    expect(fishProv?.extraEndpoints).toMatchObject({
      tts: 'https://api.fish.audio/v1/tts',
      stt: 'https://api.fish.audio/v1/asr',
    });

    const voicesFetch = fishRes.json.voicesFetch as { ok: boolean; voices: Array<{ id: string; name: string }> };
    expect(voicesFetch.ok).toBe(true);
    expect(voicesFetch.voices[0]).toMatchObject({
      id: '7f92f8afb8ec43bf81429cc1c9199cb1',
      name: 'Fish 预设音色',
    });

    // Apply OpenRouter shortcut on top -> binds OpenRouter primary while keeping Fish Audio as secondary failover
    const orRes = await ctx.adminJson('POST', '/media-config/apply-shortcut', {
      shortcutId: 'openrouter-free',
      apiKey: 'or-shortcut-key-456',
      sections: ['tts', 'imageGen', 'videoGen'],
    });
    expect(orRes.status).toBe(200);
    expect(orRes.json.providerId).toBe('prov-openrouter-free');
    const ttsAfterOr = (orRes.json.config as { tts: { connections: Array<Record<string, unknown>> } }).tts;
    expect(ttsAfterOr.connections.slice(0, 2).map((c) => c.providerId)).toEqual([
      'prov-openrouter-free',
      'prov-fish-audio',
    ]);
    expect(ttsAfterOr.connections[0]?.model).toBe('fish-audio/s3-pro:free');
  });

  it('(7) preserves legacy standalone configs and promotes them to unified /model providers in one click', async () => {
    const seenAuth: Array<{ url: string; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenAuth.push({ url, auth: new Headers(init?.headers).get('authorization') });
      return new Response(JSON.stringify({ text: 'local asr ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const ctx = await setupHost(mockFetch);

    // Save legacy standalone STT connection (empty providerId)
    await ctx.adminJson('PUT', '/media-config', {
      stt: {
        enabled: true,
        provider: 'custom',
        providerId: '',
        endpoint: 'http://127.0.0.1:8080/v1/asr',
        baseUrl: 'http://127.0.0.1:8080/v1/asr',
        apiKey: 'local-asr-secret',
        model: 'whisper-local',
        language: 'zh',
      },
    });

    const beforePromote = await ctx.adminJson('POST', '/media-config/test-stt', {
      audioBase64: Buffer.from('RIFFlegacy').toString('base64'),
    });
    expect(beforePromote.json.ok).toBe(true);
    expect(seenAuth[0]).toEqual({ url: 'http://127.0.0.1:8080/v1/asr', auth: 'Bearer local-asr-secret' });

    // Promote standalone STT entry to unified /model provider
    const promo = await ctx.adminJson('POST', '/media-config/promote-provider', {
      kind: 'stt',
      name: 'Mac Mini Local ASR',
    });
    expect(promo.status).toBe(200);
    expect(promo.json.ok).toBe(true);
    const promotedProvId = String(promo.json.providerId || '');
    expect(promotedProvId.startsWith('prov-')).toBe(true);

    const promoProviders = (promo.json.modelConfig as { providers: Array<Record<string, unknown>> }).providers;
    expect(promoProviders.some((p) => p.id === promotedProvId && p.name === 'Mac Mini Local ASR')).toBe(true);
    const sttAfter = (promo.json.config as { stt: { providerId?: string } }).stt;
    expect(sttAfter.providerId).toBe(promotedProvId);

    const afterPromote = await ctx.adminJson('POST', '/media-config/test-stt', {
      audioBase64: Buffer.from('RIFFpromoted').toString('base64'),
    });
    expect(afterPromote.json.ok).toBe(true);
    expect(seenAuth[1]).toEqual({ url: 'http://127.0.0.1:8080/v1/asr', auth: 'Bearer local-asr-secret' });
  });

  it('(8) UI exposes unified provider binding, custom provider modal endpoints, and shortcuts without separate media key/kind dropdowns', () => {
    expect(ADMIN_HTML).toContain('mcUnifiedProvSelect');
    expect(ADMIN_HTML).toContain('mcNewUnifiedProvBtn');
    expect(ADMIN_HTML).toContain('mcPromoteLegacyBtn');
    expect(ADMIN_HTML).toContain('data-media-shortcut');
    expect(ADMIN_HTML).toContain('pmEpVideo');
    expect(ADMIN_HTML).toContain('pmEpRealtime');
    expect(ADMIN_HTML).toContain('pmEpWebSearch');

    // Old standalone media-side provider dropdowns and Key password inputs removed
    expect(ADMIN_HTML).not.toContain('id="mcTtsProvider"');
    expect(ADMIN_HTML).not.toContain('id="mcSttProvider"');
    expect(ADMIN_HTML).not.toContain('id="mcImgProvider"');
    expect(ADMIN_HTML).not.toContain('id="mcVidProvider"');
    expect(ADMIN_HTML).not.toContain('id="mcTtsKey"');
    expect(ADMIN_HTML).not.toContain('id="mcSttKey"');
    expect(ADMIN_HTML).not.toContain('id="mcImgKey"');
    expect(ADMIN_HTML).not.toContain('id="mcVidKey"');

    const uiReg = getUiMediaProviderRegistry();
    expect(uiReg.shortcuts.some((s) => s.id === 'fish-audio')).toBe(true);
    expect(uiReg.shortcuts.some((s) => s.id === 'openrouter-free')).toBe(true);

    const scripts = Array.from(ADMIN_HTML.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi));
    for (const [idx, m] of scripts.entries()) {
      expect(() => new vm.Script(m[1] || '', { filename: `admin-unified-script-${idx}.js` })).not.toThrow();
    }
  });

  it('(9) OpenRouter fish-audio/s3-pro:free omits placeholder voice & default speed, preserves /audio/speech on Admin PUT, retries 400/404/422 & 429, and decodes JSON base64 audio', async () => {
    // 9a. UI renders conn.endpoint before conn.baseUrl so saving never clobbers /audio/speech
    expect(ADMIN_HTML).toContain('id="mcTtsUrl" value="\' + esc(conn.endpoint || conn.baseUrl || \'\')');
    expect(ADMIN_HTML).toContain('id="mcSttUrl" value="\' + esc(conn.endpoint || conn.baseUrl || \'\')');

    // 9b. Placeholder voices ('default' / 'alloy' / 'nova') & speed: 1 are omitted from request body
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x02, 0x03, 0x04]);
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({
        url,
        body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {},
      });
      return new Response(fakeMp3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
    };

    const bareOrCfg = {
      version: 1,
      enabled: true,
      tts: {
        enabled: true,
        provider: 'openrouter',
        endpoint: 'https://openrouter.ai/api/v1',
        model: 'fish-audio/s3-pro:free',
        apiKey: 'sk-or-test',
        voice: 'alloy',
        speed: 1.0,
      },
    };
    for (const v of [undefined, 'default', 'alloy', 'nova']) {
      const r = await synthesizeSpeechDirect(bareOrCfg, { text: '你好 OpenRouter', voice: v, fetchImpl: mockFetch });
      expect(r.ok).toBe(true);
    }
    expect(calls).toHaveLength(4);
    for (const c of calls) {
      expect(c.url).toBe('https://openrouter.ai/api/v1/audio/speech');
      expect(c.body).toEqual({
        model: 'fish-audio/s3-pro:free',
        input: '你好 OpenRouter',
        response_format: 'mp3',
      });
      expect(c.body.voice).toBeUndefined();
      expect(c.body.speed).toBeUndefined();
    }

    // 9c. Retry strips rejected speed & voice on 400/404/422, retries 429, and decodes JSON base64 { audio, media_type }
    const retryCalls: Array<Record<string, unknown>> = [];
    let attempt = 0;
    const retryFetch: typeof fetch = async (_input, init) => {
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      retryCalls.push(body);
      attempt += 1;
      if (attempt === 1) return new Response('rate limit', { status: 429, headers: { 'retry-after': '0' } });
      if (attempt === 2) return new Response('speed unsupported', { status: 422 });
      if (attempt === 3) return new Response('voice not found', { status: 404 });
      return new Response(
        JSON.stringify({ audio: fakeMp3.toString('base64'), media_type: 'audio/mpeg' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    const retryRes = await synthesizeSpeechDirect(
      {
        version: 1,
        enabled: true,
        tts: {
          enabled: true,
          provider: 'openrouter',
          endpoint: 'https://openrouter.ai/api/v1/audio/speech',
          model: 'fish-audio/s3-pro:free',
          apiKey: 'sk-or-test',
          speed: 1.25,
        },
      },
      { text: '测试自动回退', voice: 'bad-custom-voice-id', fetchImpl: retryFetch },
    );
    expect(retryRes.ok).toBe(true);
    if (retryRes.ok) {
      expect(retryRes.contentType).toBe('audio/mpeg');
      expect(retryRes.buffer.equals(fakeMp3)).toBe(true);
    }
    expect(retryCalls).toHaveLength(4);
    expect(retryCalls[0]).toMatchObject({ voice: 'bad-custom-voice-id', speed: 1.25 });
    expect(retryCalls[1]).toMatchObject({ voice: 'bad-custom-voice-id', speed: 1.25 });
    expect(retryCalls[2]).toMatchObject({ voice: 'bad-custom-voice-id' });
    expect(retryCalls[2]?.speed).toBeUndefined();
    expect(retryCalls[3]?.voice).toBeUndefined();
    expect(retryCalls[3]?.speed).toBeUndefined();

    // 9d. Admin PUT /media-config with bare endpoint preserves /audio/speech and clears stale 'alloy'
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
          apiKey: 'sk-or-live',
        },
      ],
    });
    await ctx.adminJson('PUT', '/media-config', {
      tts: {
        enabled: true,
        providerId: 'prov-openrouter-free',
        model: 'fish-audio/s3-pro:free',
        endpoint: 'https://openrouter.ai/api/v1',
      },
    });
    const liveVoice = readVoiceConfig(ctx.tmpDir);
    expect(liveVoice?.tts?.endpoint).toBe('https://openrouter.ai/api/v1/audio/speech');
    expect(liveVoice?.tts?.voice).toBe('');
    expect(liveVoice?.tts?.referenceId).toBeUndefined();

    // Saving a second time with bare base URL still keeps /audio/speech
    await ctx.adminJson('PUT', '/media-config', {
      tts: {
        enabled: true,
        providerId: 'prov-openrouter-free',
        model: 'fish-audio/s3-pro:free',
        baseUrl: 'https://openrouter.ai/api/v1',
        endpoint: 'https://openrouter.ai/api/v1',
      },
    });
    expect(readVoiceConfig(ctx.tmpDir)?.tts?.endpoint).toBe('https://openrouter.ai/api/v1/audio/speech');
  });
});
