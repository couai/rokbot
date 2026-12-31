import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FetchLike } from '../src/kernel/providers/types.js';
import {
  clearExternalServiceConfigCache,
  generateMediaImageDirect,
  generateMediaImageWithResult,
  generateMediaVideoDirect,
  generateMediaVideoWithResult,
  runWebFetch,
  runWebSearch,
  runWebSearchDirect,
  synthesizeSpeechDirect,
  transcribeAudio,
  transcribeAudioDirect,
} from '../src/server/external-services.js';
import {
  readBoundedExternalBuffer,
  readBoundedExternalJson,
  readBoundedExternalText,
  readErrorSnippet,
  safeExternalFetch,
} from '../src/server/external-services/http.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  clearExternalServiceConfigCache();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startLocalTestServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, port: number) => void,
): Promise<{ port: number; baseUrl: string }> {
  const srv = http.createServer((req, res) => handler(req, res, port));
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  return { port, baseUrl: `http://127.0.0.1:${port}` };
}

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const FAKE_MP3 = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 0x03]), Buffer.alloc(64, 0x11)]);

describe('external-services hardening (w12)', () => {
  describe('1. Primary & secondary SSRF, DNS rebinding, redirects & credential origin isolation', () => {
    it('blocks literal SSRF targets on primary endpoints even with custom fetchImpl', async () => {
      const fetchSpy = vi.fn<FetchLike>(async () => new Response('{}', { status: 200 }));
      const badUrls = [
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.1/v1',
        'http://192.168.1.50/v1',
        'http://metadata.google.internal/computeMetadata/v1/',
        'file:///etc/passwd',
      ];

      for (const bad of badUrls) {
        const tts = await synthesizeSpeechDirect(
          { tts: { endpoint: bad, apiKey: 'k' } },
          { text: 'hi', fetchImpl: fetchSpy },
        );
        expect(tts.ok, bad).toBe(false);

        const stt = await transcribeAudioDirect(
          { endpoint: bad, apiKey: 'k' },
          { audio: Buffer.from('RIFF'), fetchImpl: fetchSpy },
        );
        expect(stt.ok, bad).toBe(false);

        const img = await generateMediaImageDirect({
          provider: { id: 'p', adapter: 'openai-images', baseUrl: bad, apiKey: 'k' },
          model: 'gpt-image-1',
          prompt: 'cat',
          fetchImpl: fetchSpy,
        });
        expect(img.ok, bad).toBe(false);

        const vid = await generateMediaVideoDirect({
          provider: { id: 'p', adapter: 'openai-videos', baseUrl: bad, apiKey: 'k' },
          model: 'sora-1',
          prompt: 'cat',
          fetchImpl: fetchSpy,
        });
        expect(vid.ok, bad).toBe(false);

        const ws = await runWebSearchDirect(
          { id: 'w', adapter: 'tavily', baseUrl: bad, apiKey: 'k' },
          'hello',
          5,
          fetchSpy,
        );
        expect(ws.ok, bad).toBe(false);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('blocks non-loopback domains resolving to 127.0.0.1 or metadata IPs on primary endpoints while allowing literal 127.0.0.1', async () => {
      const fetchSpy = vi.fn<FetchLike>(async () => new Response('{}', { status: 200 }));
      const rebindLoopback = async () => [{ address: '127.0.0.1', family: 4 }];
      const rebindMeta = async () => [{ address: '169.254.169.254', family: 4 }];

      await expect(
        safeExternalFetch('https://evil-rebind.example/v1/audio/speech', {}, {
          allowLocalhost: true,
          lookupFn: rebindLoopback,
          fetchImpl: fetchSpy,
        }),
      ).rejects.toThrow(/SSRF blocked resolved IP 127\.0\.0\.1/);

      await expect(
        safeExternalFetch('https://evil-meta.example/v1/images', {}, {
          allowLocalhost: true,
          lookupFn: rebindMeta,
          fetchImpl: fetchSpy,
        }),
      ).rejects.toThrow(/SSRF blocked resolved IP 169\.254\.169\.254/);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Real localhost HTTP test server works via native pinned fetch AND rejects 302 redirects
      const secretHits: string[] = [];
      const srv = await startLocalTestServer((req, res, port) => {
        if (req.url === '/redirect') {
          res.writeHead(302, { Location: `http://127.0.0.1:${port}/secret` });
          res.end();
          return;
        }
        if (req.url === '/secret') {
          secretHits.push(req.url);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ secret: 'nope' }));
          return;
        }
        if (req.url === '/v1/audio/speech') {
          res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
          res.end(FAKE_MP3);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: 'local ok' }));
      });

      const okTts = await synthesizeSpeechDirect(
        { tts: { endpoint: `${srv.baseUrl}/v1/audio/speech`, apiKey: 'k' } },
        { text: 'hello local' },
      );
      expect(okTts.ok).toBe(true);

      const okStt = await transcribeAudioDirect(
        { endpoint: `${srv.baseUrl}/v1/audio/transcriptions`, apiKey: 'k' },
        { audio: Buffer.from('RIFFdata'), mimeType: 'audio/wav' },
      );
      expect(okStt).toMatchObject({ ok: true, text: 'local ok' });

      const redirTts = await synthesizeSpeechDirect(
        { tts: { endpoint: `${srv.baseUrl}/redirect`, apiKey: 'k' } },
        { text: 'redirect test' },
      );
      expect(redirTts.ok).toBe(false);
      if (!redirTts.ok) expect(redirTts.error).toMatch(/redirect/i);
      expect(secretHits).toHaveLength(0);
    });

    it('rejects loopback/private/metadata/file secondary URLs in TTS, Image, and Video', async () => {
      const secondaryHitUrls: string[] = [];
      const makeMock = (secondaryUrl: string): FetchLike => async (input) => {
        const u = String(input);
        if (u.includes('/audio/speech')) {
          return Response.json({ audio_url: secondaryUrl });
        }
        if (u.includes('/chat/completions')) {
          return Response.json({ choices: [{ message: { images: [{ image_url: { url: secondaryUrl } }] } }] });
        }
        if (u.includes('/images/generations')) {
          return Response.json({ data: [{ url: secondaryUrl }] });
        }
        if (u.includes('/videos')) {
          return Response.json({ id: 'vid-1', status: 'processing', polling_url: secondaryUrl });
        }
        secondaryHitUrls.push(u);
        return new Response('secret', { status: 200 });
      };

      for (const badSecondary of [
        'http://127.0.0.1:8080/internal',
        'http://localhost:8080/internal',
        'http://[::1]:8080/internal',
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.2/private',
        'http://metadata.google.internal/secret',
        'file:///etc/passwd',
      ]) {
        const mock = makeMock(badSecondary);

        const tts = await synthesizeSpeechDirect(
          { tts: { endpoint: 'https://tts.example.test/v1/audio/speech', apiKey: 'k' } },
          { text: 'hi', fetchImpl: mock },
        );
        expect(tts.ok, `tts ${badSecondary}`).toBe(false);

        const orImg = await generateMediaImageDirect({
          provider: { id: 'or', adapter: 'openrouter-images', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'k' },
          model: 'img-1',
          prompt: 'cat',
          fetchImpl: mock,
        });
        expect(orImg.ok, `orImg ${badSecondary}`).toBe(false);

        const stdImg = await generateMediaImageDirect({
          provider: { id: 'oai', adapter: 'openai-images', baseUrl: 'https://img.example.test/v1', apiKey: 'k' },
          model: 'gpt-image-1',
          prompt: 'cat',
          fetchImpl: mock,
        });
        expect(stdImg.ok, `stdImg ${badSecondary}`).toBe(false);

        const vid = await generateMediaVideoDirect({
          provider: { id: 'vid', adapter: 'openai-videos', baseUrl: 'https://vid.example.test/v1', apiKey: 'k' },
          model: 'sora-1',
          prompt: 'waves',
          pollIntervalMs: 100,
          fetchImpl: mock,
        });
        expect(vid.ok, `vid ${badSecondary}`).toBe(false);
      }

      expect(secondaryHitUrls).toHaveLength(0);
    });

    it('rejects 3xx redirects on custom fetchImpl and only forwards Authorization/provider headers to same-origin polling_url', async () => {
      const seenPolls: Array<{ url: string; auth: string | null; custom: string | null }> = [];

      // Cross-origin polling_url must strip Authorization & provider.headers
      const crossOriginRes = await generateMediaVideoDirect({
        provider: {
          id: 'vid-cross',
          adapter: 'openai-videos',
          baseUrl: 'https://api.video.example/v1',
          apiKey: 'super-secret-token',
          headers: { 'X-Provider-Secret': 'secret-hdr' },
        },
        model: 'sora-1',
        prompt: 'ocean',
        pollIntervalMs: 100,
        fetchImpl: async (url, init) => {
          const u = String(url);
          const hdrs = new Headers(init?.headers);
          if (u === 'https://api.video.example/v1/videos') {
            return Response.json({
              id: 'job-1',
              status: 'processing',
              polling_url: 'https://poll.thirdparty.example/status/job-1',
            });
          }
          seenPolls.push({
            url: u,
            auth: hdrs.get('authorization'),
            custom: hdrs.get('x-provider-secret'),
          });
          return Response.json({ status: 'completed', video_url: 'https://cdn.example/out.mp4' });
        },
      });
      expect(crossOriginRes.ok).toBe(true);
      expect(seenPolls).toEqual([
        { url: 'https://poll.thirdparty.example/status/job-1', auth: null, custom: null },
      ]);

      // Same-origin polling_url preserves Authorization & provider.headers
      seenPolls.length = 0;
      const sameOriginRes = await generateMediaVideoDirect({
        provider: {
          id: 'vid-same',
          adapter: 'openai-videos',
          baseUrl: 'https://api.video.example/v1',
          apiKey: 'super-secret-token',
          headers: { 'X-Provider-Secret': 'secret-hdr' },
        },
        model: 'sora-1',
        prompt: 'ocean',
        pollIntervalMs: 100,
        fetchImpl: async (url, init) => {
          const u = String(url);
          const hdrs = new Headers(init?.headers);
          if (u === 'https://api.video.example/v1/videos') {
            return Response.json({
              id: 'job-2',
              status: 'processing',
              polling_url: 'https://api.video.example/v1/jobs/job-2',
            });
          }
          seenPolls.push({
            url: u,
            auth: hdrs.get('authorization'),
            custom: hdrs.get('x-provider-secret'),
          });
          return Response.json({ status: 'completed', video_url: 'https://cdn.example/out2.mp4' });
        },
      });
      expect(sameOriginRes.ok).toBe(true);
      expect(seenPolls).toEqual([
        {
          url: 'https://api.video.example/v1/jobs/job-2',
          auth: 'Bearer super-secret-token',
          custom: 'secret-hdr',
        },
      ]);

      // Redirect returned by custom fetchImpl on secondary image URL is rejected
      const redirImg = await generateMediaImageDirect({
        provider: { id: 'oai', adapter: 'openai-images', baseUrl: 'https://img.example.test/v1', apiKey: 'k' },
        model: 'gpt-image-1',
        prompt: 'cat',
        fetchImpl: async (url) => {
          if (String(url).includes('/images/generations')) {
            return Response.json({ data: [{ url: 'https://cdn.example.test/pic.png' }] });
          }
          return new Response('', { status: 302, headers: { Location: 'http://169.254.169.254/secret' } });
        },
      });
      expect(redirImg.ok).toBe(false);
      if (!redirImg.ok) expect(redirImg.error).toMatch(/redirect/i);
    });
  });

  describe('2. Bounded reads, zip-bomb & oversized response guards', () => {
    it('bounds readErrorSnippet to <= 8 KiB and cancels remaining stream chunks', async () => {
      let enqueued = 0;
      let cancelled = false;
      const hugeStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (enqueued >= 100) {
            controller.close();
            return;
          }
          enqueued += 1;
          controller.enqueue(new Uint8Array(4096).fill(0x45)); // 'E'
        },
        cancel() {
          cancelled = true;
        },
      });
      const resp = new Response(hugeStream, { status: 500 });
      const snippet = await readErrorSnippet(resp);
      expect(snippet.length).toBe(200);
      expect(cancelled).toBe(true);
      expect(enqueued).toBeLessThan(10);
    });

    it('rejects oversized payloads in readBoundedExternalBuffer/Text/Json and cancels body', async () => {
      let cancelled = false;
      let chunksPulled = 0;
      const oversizedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunksPulled >= 10) {
            controller.close();
            return;
          }
          chunksPulled += 1;
          controller.enqueue(new Uint8Array(512).fill(0x61));
        },
        cancel() {
          cancelled = true;
        },
      });
      await expect(
        readBoundedExternalBuffer(new Response(oversizedStream, { status: 200 }), 600, 'Test payload'),
      ).rejects.toThrow(/exceeds maximum size/);
      expect(cancelled).toBe(true);

      await expect(
        readBoundedExternalText(
          new Response('x', { status: 200, headers: { 'content-length': '9999999' } }),
          1024,
          'Declared oversized',
        ),
      ).rejects.toThrow(/exceeds maximum size/);

      await expect(
        readBoundedExternalJson(new Response('{"a":"' + 'b'.repeat(2048) + '"}'), 512, 'Big JSON'),
      ).rejects.toThrow(/exceeds maximum size/);
    });

    it('caps decompressed bytes in web-fetch pinnedWebGet / runWebFetch on gzip bombs', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected unpinned fetch'));
      vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);

      // 4 MiB payload compressed to small gzip stream
      const bombHtml = `<head><title>Bomb</title></head><p>${'A'.repeat(4 * 1024 * 1024)}</p>`;
      const gz = gzipSync(bombHtml);
      let destroyed = false;
      vi.spyOn(https, 'get').mockImplementation((_url, _opts, receive) => {
        // Emit in small chunks so cancellation stops decompression early
        let offset = 0;
        const readable = new Readable({
          read() {
            if (offset >= gz.length) {
              this.push(null);
              return;
            }
            const end = Math.min(offset + 1024, gz.length);
            this.push(gz.subarray(offset, end));
            offset = end;
          },
          destroy(_err, cb) {
            destroyed = true;
            cb(null);
          },
        });
        const res = Object.assign(readable, {
          statusCode: 200,
          headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' },
        });
        receive!(res as unknown as http.IncomingMessage);
        return new EventEmitter() as http.ClientRequest;
      });

      const fetched = await runWebFetch('.', 'https://example.test/bomb', 5000);
      expect(fetched.ok).toBe(true);
      expect(fetched.truncated).toBe(true);
      expect(fetched.title).toBe('Bomb');
      expect(fetched.content.length).toBe(5000);
      expect(destroyed).toBe(true);
    });

    it('bounds STT and Codex SSE / image reads on oversized payloads', async () => {
      const bigStt = await transcribeAudioDirect(
        { endpoint: 'https://stt.example.test/v1/audio/transcriptions', apiKey: 'k' },
        {
          audio: Buffer.from('RIFF'),
          fetchImpl: async () =>
            new Response('{"text":"ok"}', {
              status: 200,
              headers: { 'content-length': String(10 * 1024 * 1024), 'content-type': 'application/json' },
            }),
        },
      );
      expect(bigStt.ok).toBe(false);
      if (!bigStt.ok) expect(bigStt.error).toMatch(/exceeds maximum size/);

      const bigImg = await generateMediaImageDirect({
        provider: { id: 'oai', adapter: 'openai-images', baseUrl: 'https://img.example.test/v1', apiKey: 'k' },
        model: 'gpt-image-1',
        prompt: 'cat',
        fetchImpl: async (url) => {
          if (String(url).includes('/images/generations')) {
            return Response.json({ data: [{ url: 'https://cdn.example.test/huge.png' }] });
          }
          return new Response(TINY_PNG, {
            status: 200,
            headers: { 'content-length': String(100 * 1024 * 1024), 'content-type': 'image/png' },
          });
        },
      });
      expect(bigImg.ok).toBe(false);
      if (!bigImg.ok) expect(bigImg.error).toMatch(/exceeds maximum size/);
    });
  });

  describe('3. OAuth abort racing, media-video sleepAbortable & budget, web-search signal/clamping, and 5xx/429 retry', () => {
    it('races oauthResolver against AbortSignal in media-image and media-video', async () => {
      const imgAc = new AbortController();
      setTimeout(() => imgAc.abort(new Error('img oauth cancelled')), 25);
      const t0 = Date.now();
      const imgRes = await generateMediaImageDirect({
        provider: { id: 'codex', adapter: 'chatgpt-codex-images', baseUrl: 'https://chatgpt.com/backend-api/codex', oauthAccountId: 'acct-1' },
        model: 'gpt-image-1',
        prompt: 'cat',
        timeoutMs: 30_000,
        signal: imgAc.signal,
        resolveOAuthToken: () => new Promise(() => {}),
        fetchImpl: async () => {
          throw new Error('should not fetch');
        },
      });
      expect(imgRes.ok).toBe(false);
      if (!imgRes.ok) expect(imgRes.error).toContain('img oauth cancelled');
      expect(Date.now() - t0).toBeLessThan(500);

      const vidAc = new AbortController();
      setTimeout(() => vidAc.abort(new Error('vid oauth cancelled')), 25);
      const t1 = Date.now();
      const vidRes = await generateMediaVideoDirect({
        provider: { id: 'vid', adapter: 'openai-videos', baseUrl: 'https://vid.example.test/v1', oauthAccountId: 'acct-2' },
        model: 'sora-1',
        prompt: 'waves',
        timeoutMs: 30_000,
        signal: vidAc.signal,
        resolveOAuthToken: () => new Promise(() => {}),
        fetchImpl: async () => {
          throw new Error('should not fetch');
        },
      });
      expect(vidRes.ok).toBe(false);
      if (!vidRes.ok) expect(vidRes.error).toContain('vid oauth cancelled');
      expect(Date.now() - t1).toBeLessThan(500);
    });

    it('wakes media-video polling sleepAbortable immediately on abort and enforces cross-candidate totalBudgetMs', async () => {
      const pollAc = new AbortController();
      setTimeout(() => pollAc.abort(new Error('poll aborted')), 30);
      const t0 = Date.now();
      const abortedPoll = await generateMediaVideoDirect({
        provider: { id: 'vid', adapter: 'openai-videos', baseUrl: 'https://vid.example.test/v1', apiKey: 'k' },
        model: 'sora-1',
        prompt: 'waves',
        pollIntervalMs: 10_000,
        timeoutMs: 30_000,
        signal: pollAc.signal,
        fetchImpl: async () => Response.json({ id: 'job-sleep', status: 'processing' }),
      });
      expect(abortedPoll.ok).toBe(false);
      if (!abortedPoll.ok) expect(abortedPoll.error).toContain('poll aborted');
      expect(Date.now() - t0).toBeLessThan(500);

      // Cross-candidate totalBudgetMs stops before trying candidate 2 when candidate 1 exhausts budget
      const dir = makeTempDir('rokbot-vid-budget-');
      fs.writeFileSync(
        path.join(dir, 'media.json'),
        JSON.stringify({
          providers: [
            { id: 'v1', adapter: 'openai-videos', baseUrl: 'https://v1.example.test/v1', apiKey: 'k1', enabled: true },
            { id: 'v2', adapter: 'openai-videos', baseUrl: 'https://v2.example.test/v1', apiKey: 'k2', enabled: true },
          ],
          models: [
            { id: 'm1', providerId: 'v1', kind: 'video', model: 'sora-1', enabled: true },
            { id: 'm2', providerId: 'v2', kind: 'video', model: 'sora-2', enabled: true },
          ],
          defaults: { video: 'm1' },
        }),
      );
      const hitUrls: string[] = [];
      const budgetRes = await generateMediaVideoWithResult(dir, {
        prompt: 'sunset',
        timeoutMs: 120,
        fetchImpl: async (url, init) => {
          hitUrls.push(String(url));
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('budget timed out')));
          });
        },
      });
      expect(budgetRes.ok).toBe(false);
      expect(hitUrls).toEqual(['https://v1.example.test/v1/videos']);
    });

    it('supports AbortSignal, maxResults clamping (1..20), and error body cancellation in web-search', async () => {
      const seenBodies: Array<Record<string, unknown>> = [];
      let ddgCancelled = false;
      const mockSearchFetch: FetchLike = async (url, init) => {
        const u = String(url);
        if (u.includes('duckduckgo.com')) {
          let pulled = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(c) {
              if (pulled >= 20) {
                c.close();
                return;
              }
              pulled += 1;
              c.enqueue(new TextEncoder().encode('rate limited '.repeat(200)));
            },
            cancel() {
              ddgCancelled = true;
            },
          });
          return new Response(stream, { status: 400 });
        }
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return Response.json({
          results: Array.from({ length: 30 }, (_, i) => ({
            title: `R${i}`,
            url: `https://example.test/${i}`,
            content: 'snippet',
          })),
        });
      };

      const prov = { id: 'tv', adapter: 'tavily', baseUrl: 'https://api.tavily.com', apiKey: 'k' };
      const minRes = await runWebSearchDirect(prov, 'q', -5, mockSearchFetch);
      expect(minRes.ok).toBe(true);
      expect(minRes.results).toHaveLength(1);
      expect(seenBodies.at(-1)?.max_results).toBe(1);

      const maxRes = await runWebSearchDirect(prov, 'q', 999, mockSearchFetch);
      expect(maxRes.ok).toBe(true);
      expect(maxRes.results).toHaveLength(20);
      expect(seenBodies.at(-1)?.max_results).toBe(20);

      const nanRes = await runWebSearchDirect(prov, 'q', Number.NaN, mockSearchFetch);
      expect(nanRes.ok).toBe(true);
      expect(nanRes.results).toHaveLength(8);
      expect(seenBodies.at(-1)?.max_results).toBe(8);

      // DuckDuckGo error cancels stream cleanly
      const ddgRes = await runWebSearchDirect(
        { id: 'ddg', adapter: 'duckduckgo', baseUrl: 'https://api.duckduckgo.com' },
        'q',
        5,
        mockSearchFetch,
      );
      expect(ddgRes.ok).toBe(false);
      expect(ddgRes.error).toContain('DuckDuckGo HTTP 400');
      expect(ddgCancelled).toBe(true);

      // AbortSignal cancels in-flight search promptly
      const wsAc = new AbortController();
      setTimeout(() => wsAc.abort(new Error('search aborted')), 25);
      const t0 = Date.now();
      const abortedSearch = await runWebSearchDirect(
        prov,
        'q',
        5,
        async (_url, init) =>
          await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')));
          }),
        { signal: wsAc.signal },
      );
      expect(abortedSearch.ok).toBe(false);
      expect(Date.now() - t0).toBeLessThan(500);
    });

    it('retries 5xx only on final candidate and honors 429 Retry-After across stt, media-image, media-video & web-search', async () => {
      // 1. STT: 2 candidates (primary 503 fails over immediately without retry; single/final 503 retries once; 429 Retry-After: 0 retries)
      const sttDirPair = makeTempDir('rokbot-stt-pair-');
      fs.writeFileSync(
        path.join(sttDirPair, 'speech.json'),
        JSON.stringify({
          enabled: true,
          provider: 'openai',
          endpoint: 'https://stt-p1.example.test/v1/audio/transcriptions',
          apiKey: 'k1',
          fallbacks: [
            { enabled: true, provider: 'openai', endpoint: 'https://stt-p2.example.test/v1/audio/transcriptions', apiKey: 'k2' },
          ],
        }),
      );
      const sttCalls: string[] = [];
      const sttPairRes = await transcribeAudio(sttDirPair, {
        audio: Buffer.from('RIFF'),
        fetchImpl: async (url) => {
          const u = String(url);
          sttCalls.push(u);
          if (u.includes('stt-p1')) return new Response('bad gateway', { status: 503 });
          if (sttCalls.filter((x) => x.includes('stt-p2')).length === 1) {
            return new Response('busy', { status: 503 });
          }
          return Response.json({ text: 'recovered stt' });
        },
      });
      expect(sttPairRes?.text).toBe('recovered stt');
      expect(sttCalls).toEqual([
        'https://stt-p1.example.test/v1/audio/transcriptions',
        'https://stt-p2.example.test/v1/audio/transcriptions',
        'https://stt-p2.example.test/v1/audio/transcriptions',
      ]);

      // 2. media-image: 2 candidates (primary 503 fails over immediately; final 503 retries; 429 Retry-After: 0 retries)
      const imgDirPair = makeTempDir('rokbot-img-pair-');
      fs.writeFileSync(
        path.join(imgDirPair, 'media.json'),
        JSON.stringify({
          providers: [
            { id: 'ip1', adapter: 'openai-images', baseUrl: 'https://img-p1.example.test/v1', apiKey: 'k1', enabled: true },
            { id: 'ip2', adapter: 'openai-images', baseUrl: 'https://img-p2.example.test/v1', apiKey: 'k2', enabled: true },
          ],
          models: [
            { id: 'im1', providerId: 'ip1', kind: 'image', model: 'm1', enabled: true },
            { id: 'im2', providerId: 'ip2', kind: 'image', model: 'm2', enabled: true },
          ],
          defaults: { image: 'im1' },
        }),
      );
      const imgCalls: string[] = [];
      const imgPairRes = await generateMediaImageWithResult(imgDirPair, {
        prompt: 'sunset',
        fetchImpl: async (url) => {
          const u = String(url);
          imgCalls.push(u);
          if (u.includes('img-p1')) return new Response('unavailable', { status: 503 });
          const p2Count = imgCalls.filter((x) => x.includes('img-p2')).length;
          if (p2Count === 1) return new Response('rate limit', { status: 429, headers: { 'retry-after': '0' } });
          if (p2Count === 2) return new Response('gateway timeout', { status: 504 });
          return Response.json({ data: [{ b64_json: TINY_PNG.toString('base64') }] });
        },
      });
      expect(imgPairRes.ok).toBe(true);
      expect(imgCalls).toEqual([
        'https://img-p1.example.test/v1/images/generations',
        'https://img-p2.example.test/v1/images/generations',
        'https://img-p2.example.test/v1/images/generations',
        'https://img-p2.example.test/v1/images/generations',
      ]);

      // 3. web-search: 2 candidates (primary 503 fails over immediately; final 503 + 429 Retry-After: 0 retries)
      const wsDirPair = makeTempDir('rokbot-ws-pair-');
      fs.writeFileSync(
        path.join(wsDirPair, 'web-services.json'),
        JSON.stringify({
          providers: [
            { id: 'wp1', adapter: 'tavily', baseUrl: 'https://ws-p1.example.test', apiKey: 'k1', enabled: true },
            { id: 'wp2', adapter: 'exa', baseUrl: 'https://ws-p2.example.test', apiKey: 'k2', enabled: true },
          ],
          defaults: { search: 'wp1', searchFallbacks: ['wp2'] },
        }),
      );
      const wsCalls: string[] = [];
      const wsPairRes = await runWebSearch(wsDirPair, 'rokbot', 5, async (url) => {
        const u = String(url);
        wsCalls.push(u);
        if (u.includes('ws-p1')) return new Response('down', { status: 502 });
        const p2Count = wsCalls.filter((x) => x.includes('ws-p2')).length;
        if (p2Count === 1) return new Response('rate limit', { status: 429, headers: { 'retry-after': '0' } });
        if (p2Count === 2) return new Response('down', { status: 503 });
        return Response.json({ results: [{ title: 'OK', url: 'https://ok.example', text: 'done' }] });
      });
      expect(wsPairRes.ok).toBe(true);
      expect(wsCalls).toEqual([
        'https://ws-p1.example.test/search',
        'https://ws-p2.example.test/search',
        'https://ws-p2.example.test/search',
        'https://ws-p2.example.test/search',
      ]);
    });
  });
});
