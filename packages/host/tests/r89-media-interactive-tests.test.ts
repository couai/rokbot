import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('r89: language-filtered voice fetch, confirm-to-merge, dot fix & live media tests', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost(fetchImpl?: typeof fetch) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r89-'));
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

  it('fetch passes language=zh & sort_by=task_count without overwriting saved list; save merge/remove syncs voice.json', async () => {
    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url.includes('api.fish.audio/model')) {
        return new Response(
          JSON.stringify({
            items: [
              { _id: 'new-zh-1', title: '新中文女声', languages: ['zh'], tags: ['female'] },
              { _id: 'existing-1', title: 'AD学姐', languages: ['zh'], tags: ['female'] },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const ctx = await setupHost(mockFetch);
    // Seed existing saved voice
    ctx.server.db.setJsonScope('media_fetched_voices', {
      'prov-fish-audio': {
        cacheKey: 'prov-fish-audio',
        provider: 'fish',
        voices: [{ id: 'existing-1', referenceId: 'existing-1', voice: 'existing-1', name: 'AD学姐', languages: ['zh'], provider: 'fish', isSelf: true }],
        fetchedAtMs: 1,
      },
    });

    // Fetch preview (commit omitted -> false)
    const fetched = await ctx.adminJson('POST', '/media-config/voices/fetch', {
      providerId: 'prov-fish-audio',
      provider: 'fish',
      baseUrl: 'https://api.fish.audio/v1',
      apiKey: 'fish-key-123',
      scope: 'popular',
      language: 'zh',
      sortBy: 'task_count',
    });
    expect(fetched.status).toBe(200);
    expect(fetched.json.committed).toBe(false);
    expect(seenUrls.some((u) => u.includes('language=zh') && u.includes('sort_by=task_count'))).toBe(true);

    // Existing saved list must NOT have been overwritten
    const afterFetch = await ctx.adminJson('GET', '/media-config/voices');
    const savedVoices1 = ((afterFetch.json.cache as Record<string, { voices: Array<{ id: string }> }>)['prov-fish-audio']?.voices) ?? [];
    expect(savedVoices1.map((v) => v.id)).toEqual(['existing-1']);

    // Merge new candidate
    const merged = await ctx.adminJson('POST', '/media-config/voices/save', {
      cacheKey: 'prov-fish-audio',
      provider: 'fish',
      mode: 'merge',
      voices: [
        { id: 'new-zh-1', referenceId: 'new-zh-1', name: '新中文女声', languages: ['zh'], provider: 'fish' },
        { id: 'existing-1', referenceId: 'existing-1', name: 'AD学姐', languages: ['zh'], provider: 'fish' },
      ],
    });
    expect(merged.status).toBe(200);
    expect(merged.json.addedCount).toBe(1);
    expect(merged.json.totalCount).toBe(2);

    const voiceJsonAfterMerge = JSON.parse(fs.readFileSync(path.join(ctx.tmpDir, 'voice.json'), 'utf8')) as {
      selection: { candidates: Array<{ referenceId?: string }> };
    };
    expect(voiceJsonAfterMerge.selection.candidates.map((c) => c.referenceId)).toEqual(['existing-1', 'new-zh-1']);

    // Remove one voice
    const removed = await ctx.adminJson('POST', '/media-config/voices/save', {
      cacheKey: 'prov-fish-audio',
      provider: 'fish',
      mode: 'remove',
      voiceId: 'new-zh-1',
    });
    expect(removed.status).toBe(200);
    expect(removed.json.removedCount).toBe(1);
    expect(removed.json.totalCount).toBe(1);
  });

  it('supports test-tts, test-stt (direct + TTS loopback), test-image, and test-web-search', async () => {
    const fakeMp3 = Buffer.from('ID3fake-mp3-audio-bytes');
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.fish.audio/v1/tts')) {
        return new Response(fakeMp3, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
      }
      if (url.includes('voice.cosfoc.com/voice-relay/transcriptions')) {
        return new Response(JSON.stringify({ text: '你好，这是一段语音识别测试。', language: 'zh' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('code.cosfoc.com/v1/images/generations')) {
        return new Response(JSON.stringify({ data: [{ b64_json: fakePng.toString('base64') }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('api.deepseek.com/v1/tools/search')) {
        return new Response(
          JSON.stringify({
            answer: '今日 AI 摘要',
            results: [{ title: 'AI 新闻', url: 'https://example.com/ai', snippet: '摘要内容' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('unexpected url: ' + url, { status: 500 });
    };

    const ctx = await setupHost(mockFetch);
    await ctx.adminJson('PUT', '/media-config', {
      tts: {
        enabled: true,
        provider: 'fish',
        baseUrl: 'https://api.fish.audio/v1',
        endpoint: 'https://api.fish.audio/v1/tts',
        apiKey: 'fish-key',
        model: 's3-pro-free',
        referenceId: 'ref-1',
        voice: 'ref-1',
      },
      stt: {
        enabled: true,
        provider: 'openai',
        baseUrl: 'https://voice.cosfoc.com/voice-relay/transcriptions',
        endpoint: 'https://voice.cosfoc.com/voice-relay/transcriptions',
        apiKey: 'vr-key',
        model: 'fish-audio/transcribe-2-pro:free',
        language: 'zh',
      },
      imageGen: {
        enabled: true,
        provider: 'openai',
        baseUrl: 'https://code.cosfoc.com/v1',
        endpoint: 'https://code.cosfoc.com/v1/images/generations',
        apiKey: 'mag-key',
        model: 'codex/gpt-image-2',
      },
      webSearch: {
        enabled: true,
        provider: 'deepseek-tools',
        baseUrl: 'https://api.deepseek.com',
        endpoint: 'https://api.deepseek.com/v1/tools/search',
        apiKey: 'ds-key',
      },
    });

    const tts = await ctx.adminJson('POST', '/media-config/test-tts', { text: '你好测试', voice: 'ref-2' });
    expect(tts.status).toBe(200);
    expect(tts.json.ok).toBe(true);
    expect(tts.json.contentType).toBe('audio/mpeg');
    expect(tts.json.bytes).toBe(fakeMp3.length);
    expect(tts.json.voice).toBe('ref-2');

    const sttDirect = await ctx.adminJson('POST', '/media-config/test-stt', {
      audioBase64: fakeMp3.toString('base64'),
      mimeType: 'audio/mpeg',
    });
    expect(sttDirect.status).toBe(200);
    expect(sttDirect.json.ok).toBe(true);
    expect(sttDirect.json.text).toBe('你好，这是一段语音识别测试。');

    const sttLoop = await ctx.adminJson('POST', '/media-config/test-stt', {
      autoSampleText: '你好，这是一段语音识别测试。',
    });
    expect(sttLoop.status).toBe(200);
    expect(sttLoop.json.ok).toBe(true);
    expect(sttLoop.json.usedAutoSample).toBe(true);
    expect(sttLoop.json.text).toBe('你好，这是一段语音识别测试。');

    const img = await ctx.adminJson('POST', '/media-config/test-image', {});
    expect(img.status).toBe(200);
    expect(img.json.ok).toBe(true);
    expect(img.json.mimeType).toBe('image/png');
    expect(img.json.model).toBe('codex/gpt-image-2');

    const ws = await ctx.adminJson('POST', '/media-config/test-web-search', {});
    expect(ws.status).toBe(200);
    expect(ws.json.ok).toBe(true);
    expect(ws.json.answer).toBe('今日 AI 摘要');
    expect(Array.isArray(ws.json.results)).toBe(true);
    expect((ws.json.results as unknown[]).length).toBe(1);
  });

  it('ADMIN_HTML hides empty test badges, uses in-place slots & compiles inline JS cleanly', () => {
    expect(ADMIN_HTML).toContain('.inline-test-result:empty');
    expect(ADMIN_HTML).toContain('ttsFetchLangSelect');
    expect(ADMIN_HTML).toContain('sttRecordBtn');
    expect(ADMIN_HTML).toContain('imgTestPrompt');
    expect(ADMIN_HTML).toContain('wsTestQuery');
    expect(ADMIN_HTML).toContain('ttsPreviewConfirmBtn');
    expect(ADMIN_HTML).toContain('ttsToggleManageVoicesBtn');
    expect(ADMIN_HTML).toContain('ttsAudioSlot');
    expect(ADMIN_HTML).toContain('sttResultSlot');
    expect(ADMIN_HTML).toContain('imgResultSlot');
    expect(ADMIN_HTML).toContain('wsResultSlot');
    expect(ADMIN_HTML).toContain('data-no-enhance="1"');
    expect(ADMIN_HTML).toContain('_ttsPreviewSeq');
    expect(ADMIN_HTML).toContain('data-keep-scroll');
    expect(ADMIN_HTML).not.toContain('<audio id="ttsPreviewAudioEl" controls autoplay');

    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(ADMIN_HTML);
    expect(scriptMatch).toBeTruthy();
    expect(() => new vm.Script(scriptMatch![1]!)).not.toThrow();
  });
});
