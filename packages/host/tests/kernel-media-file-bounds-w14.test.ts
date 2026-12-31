import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { clearExternalServiceConfigCache } from '../src/server/external-services.js';

const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_BOX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

describe('Kernel media & file bounds hardening (w14)', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminUserId: string;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(async () => {
    clearExternalServiceConfigCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-media-bounds-w14-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    const setup = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    adminUserId = setup.id;
    await server.start(false);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    clearExternalServiceConfigCache();
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeVideoMediaConfig(baseUrl: string): void {
    fs.writeFileSync(
      path.join(tmpDir, 'media.json'),
      JSON.stringify({
        providers: [
          {
            id: 'vid-p',
            adapter: 'openrouter-videos',
            baseUrl,
            apiKey: 'sk-v',
            enabled: true,
          },
        ],
        models: [{ id: 'vid-m', providerId: 'vid-p', kind: 'video', model: 'veo-test', enabled: true }],
        defaults: { video: 'vid-m' },
      }),
    );
    clearExternalServiceConfigCache();
  }

  it('GenerateVideo blocks SSRF URLs (loopback/private/metadata/file) before calling hooks.fetchImpl', async () => {
    writeVideoMediaConfig('https://video.example.test/v1');
    const badUrls = [
      'http://127.0.0.1/secret.mp4',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/internal.mp4',
      'http://localhost:8080/video.mp4',
      'file:///etc/passwd',
    ];

    for (const badUrl of badUrls) {
      const seenDownloadUrls: string[] = [];
      server.kernel.tools.setHooks({
        fetchImpl: (async (url: string | URL | Request) => {
          const u = String(url);
          if (u.endsWith('/videos')) {
            return new Response(JSON.stringify({ id: 'job-ssrf', status: 'succeeded', video_url: badUrl }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          seenDownloadUrls.push(u);
          return new Response(Buffer.from('should-not-fetch'), { status: 200 });
        }) as typeof fetch,
      });

      const res = await server.kernel.tools.execute('main', adminUserId, 'GenerateVideo', {
        prompt: 'ssrf test',
      });
      expect(res.isError).toBeFalsy();
      expect(res.videoAttachment).toBeUndefined();
      expect((res.output as { sentToChat: boolean; downloadWarning?: string }).sentToChat).toBe(false);
      expect((res.output as { downloadWarning?: string }).downloadWarning).toMatch(
        /SSRF blocked|Unsupported URL protocol/i,
      );
      expect(seenDownloadUrls).toEqual([]);
    }
  });

  it('GenerateVideo enforces redirect: error and rejects 3xx redirects with hooks.fetchImpl', async () => {
    writeVideoMediaConfig('https://video.example.test/v1');
    let observedRedirect: RequestRedirect | undefined;
    server.kernel.tools.setHooks({
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith('/videos')) {
          return new Response(
            JSON.stringify({ id: 'job-redir', status: 'succeeded', video_url: 'https://cdn.example.test/out.mp4' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        observedRedirect = init?.redirect;
        return new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1/internal-secret.mp4' },
        });
      }) as typeof fetch,
    });

    const res = await server.kernel.tools.execute('main', adminUserId, 'GenerateVideo', {
      prompt: 'redirect test',
    });
    expect(observedRedirect).toBe('error');
    expect(res.videoAttachment).toBeUndefined();
    expect((res.output as { sentToChat: boolean; downloadWarning?: string }).sentToChat).toBe(false);
    expect((res.output as { downloadWarning?: string }).downloadWarning).toMatch(/redirect/i);
  });

  it('GenerateVideo rejects oversized video streams (>100 MiB) without unbounded buffering and cancels stream', async () => {
    writeVideoMediaConfig('https://video.example.test/v1');

    // Case 1: Declared Content-Length > 100 MiB cancels body without reading
    let declaredCancelled = false;
    server.kernel.tools.setHooks({
      fetchImpl: (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.endsWith('/videos')) {
          return new Response(
            JSON.stringify({ id: 'job-cl', status: 'succeeded', video_url: 'https://cdn.example.test/huge.mp4' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        const stream = new ReadableStream({
          cancel() {
            declaredCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'content-type': 'video/mp4',
            'content-length': String(MAX_VIDEO_BYTES + 1),
          },
        });
      }) as typeof fetch,
    });

    const clRes = await server.kernel.tools.execute('main', adminUserId, 'GenerateVideo', { prompt: 'huge cl' });
    expect(clRes.videoAttachment).toBeUndefined();
    expect((clRes.output as { sentToChat: boolean }).sentToChat).toBe(false);
    expect((clRes.output as { downloadWarning?: string }).downloadWarning).toMatch(/too large/i);
    expect(declaredCancelled).toBe(true);

    // Case 2: Chunked stream > 100 MiB without Content-Length aborts via readBoundedResponseBuffer
    let streamCancelled = false;
    let chunksSent = 0;
    const oneMiB = new Uint8Array(1024 * 1024);
    server.kernel.tools.setHooks({
      fetchImpl: (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.endsWith('/videos')) {
          return new Response(
            JSON.stringify({ id: 'job-stream', status: 'succeeded', video_url: 'https://cdn.example.test/stream.mp4' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (chunksSent >= 105) {
              controller.close();
              return;
            }
            chunksSent += 1;
            controller.enqueue(oneMiB);
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        });
      }) as typeof fetch,
    });

    const streamRes = await server.kernel.tools.execute('main', adminUserId, 'GenerateVideo', { prompt: 'huge stream' });
    expect(streamRes.videoAttachment).toBeUndefined();
    expect((streamRes.output as { sentToChat: boolean }).sentToChat).toBe(false);
    expect((streamRes.output as { downloadWarning?: string }).downloadWarning).toMatch(/exceeds maximum size/i);
    expect(streamCancelled).toBe(true);
    expect(chunksSent).toBeGreaterThanOrEqual(101);
    expect(chunksSent).toBeLessThanOrEqual(102);
  });

  it('GenerateVideo native fetch path validates DNS, pins resolved IP via createPinnedFetch, and blocks 302 redirects', async () => {
    let videoUrlToReturn = 'https://rebind.example.test/out.mp4';
    const apiSrv = http.createServer((req, res) => {
      if (req.url?.endsWith('/videos')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'job-native', status: 'succeeded', video_url: videoUrlToReturn }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => apiSrv.listen(0, '127.0.0.1', resolve));
    const apiPort = (apiSrv.address() as { port: number }).port;
    cleanups.push(async () => {
      apiSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => apiSrv.close(() => resolve()));
    });

    writeVideoMediaConfig(`http://127.0.0.1:${apiPort}/v1`);
    server.kernel.tools.setHooks({ fetchImpl: undefined });

    // 1. DNS resolving to private/loopback IP is blocked before any outbound request
    const lookupSpy = vi
      .spyOn(dns.promises, 'lookup')
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    const httpsReqSpy = vi.spyOn(https, 'request');

    const rebindRes = await server.kernel.tools.execute('main', adminUserId, 'GenerateVideo', {
      prompt: 'dns rebind',
    });
    expect(lookupSpy).toHaveBeenCalled();
    expect(httpsReqSpy).not.toHaveBeenCalled();
    expect(rebindRes.videoAttachment).toBeUndefined();
    expect((rebindRes.output as { sentToChat: boolean; downloadWarning?: string }).sentToChat).toBe(false);
    expect((rebindRes.output as { downloadWarning?: string }).downloadWarning).toMatch(/SSRF blocked resolved IP 127\.0\.0\.1/);

    // 2. Public DNS IP pins lookup in createPinnedFetch and rejects 302 redirect
    lookupSpy.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    videoUrlToReturn = 'https://cdn.example.test/redirect.mp4';
    let pinnedAddressSeen: string | undefined;
    httpsReqSpy.mockImplementation(((_url: unknown, options: unknown, cb: unknown) => {
      const opts = (typeof options === 'function' ? {} : options) as {
        lookup?: (host: string, opts: { all?: boolean }, fn: (err: Error | null, addr: unknown, fam?: number) => void) => void;
      };
      const callback = (typeof options === 'function' ? options : cb) as (res: http.IncomingMessage) => void;
      if (opts.lookup) {
        opts.lookup('cdn.example.test', {}, (_err, addr) => {
          pinnedAddressSeen = String(addr);
        });
      }
      const reqStream = new PassThrough() as unknown as http.ClientRequest & PassThrough;
      reqStream.end = (() => {
        const resMsg = new PassThrough() as unknown as http.IncomingMessage & PassThrough;
        resMsg.statusCode = 302;
        resMsg.headers = { location: 'http://127.0.0.1/secret.mp4' };
        queueMicrotask(() => callback(resMsg));
        return reqStream;
      }) as typeof reqStream.end;
      return reqStream;
    }) as typeof https.request);

    const redirRes = await server.kernel.tools.execute('main', adminUserId, 'GenerateVideo', {
      prompt: 'native redir',
    });
    expect(pinnedAddressSeen).toBe('93.184.216.34');
    expect(redirRes.videoAttachment).toBeUndefined();
    expect((redirRes.output as { sentToChat: boolean; downloadWarning?: string }).sentToChat).toBe(false);
    expect((redirRes.output as { downloadWarning?: string }).downloadWarning).toMatch(/unexpected redirect/i);

    // 3. Public DNS IP succeeds via createPinnedFetch + readBoundedResponseBuffer
    const fakeMp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
    videoUrlToReturn = 'https://cdn.example.test/ok.mp4';
    httpsReqSpy.mockImplementation(((_url: unknown, options: unknown, cb: unknown) => {
      const callback = (typeof options === 'function' ? options : cb) as (res: http.IncomingMessage) => void;
      const reqStream = new PassThrough() as unknown as http.ClientRequest & PassThrough;
      reqStream.end = (() => {
        const resMsg = new PassThrough() as unknown as http.IncomingMessage & PassThrough;
        resMsg.statusCode = 200;
        resMsg.headers = { 'content-type': 'video/mp4' };
        queueMicrotask(() => {
          callback(resMsg);
          resMsg.end(fakeMp4);
        });
        return reqStream;
      }) as typeof reqStream.end;
      return reqStream;
    }) as typeof https.request);

    const okRes = await server.kernel.tools.execute('main', adminUserId, 'GenerateVideo', {
      prompt: 'native ok',
    });
    expect(okRes.isError).toBeFalsy();
    expect((okRes.output as { sentToChat: boolean }).sentToChat).toBe(true);
    expect(okRes.videoAttachment?.sizeBytes).toBe(fakeMp4.length);
  });

  it('CopyToBox rejects oversized host files (>32 MiB) before opening/reading, checks fstat consistency, and chunks via fs.promises.open', async () => {
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });

    // 1. Oversized file (> 32 MiB) rejected before fs.promises.open or fs.readFileSync
    const hugePath = path.join(attDir, 'huge.bin');
    const fdHuge = fs.openSync(hugePath, 'w');
    fs.ftruncateSync(fdHuge, MAX_BOX_FILE_BYTES + 1);
    fs.closeSync(fdHuge);

    const openSpy = vi.spyOn(fs.promises, 'open');
    const readSyncSpy = vi.spyOn(fs, 'readFileSync');

    const hugeRes = await server.kernel.tools.execute('main', adminUserId, 'CopyToBox', {
      hostPath: hugePath,
    });
    expect(hugeRes.isError).toBe(true);
    expect((hugeRes.output as { error: string }).error).toMatch(/exceeds maximum size/i);
    expect(openSpy).not.toHaveBeenCalled();
    expect(readSyncSpy).not.toHaveBeenCalled();

    // 2. fstat size mismatch (TOCTOU) rejected without writing to box
    const smallPath = path.join(attDir, 'small.bin');
    fs.writeFileSync(smallPath, Buffer.alloc(128, 0x61));
    const writeChunkSpy = vi.fn(async () => ({ ok: true }));
    const boxRetrySpy = vi.spyOn(server.kernel.tools, 'withBoxClientRetry').mockImplementation(async (_a, _u, fn) => {
      return { missing: false as const, value: await fn({ writeFileChunk: writeChunkSpy } as never) };
    });

    const origOpen = fs.promises.open.bind(fs.promises);
    openSpy.mockImplementationOnce(async (p, flags) => {
      const fh = await origOpen(p, flags);
      const origStat = fh.stat.bind(fh);
      vi.spyOn(fh, 'stat').mockImplementation(async () => {
        const st = await origStat();
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: 999 });
      });
      return fh;
    });

    const mismatchRes = await server.kernel.tools.execute('main', adminUserId, 'CopyToBox', {
      hostPath: smallPath,
    });
    expect(mismatchRes.isError).toBe(true);
    expect((mismatchRes.output as { error: string }).error).toMatch(/size changed/i);
    expect(writeChunkSpy).not.toHaveBeenCalled();

    // 3. Multi-chunk file (>4 MiB) streams asynchronously in bounded 4 MiB chunks via fs.promises.open
    openSpy.mockRestore();
    readSyncSpy.mockClear();
    const openSpy2 = vi.spyOn(fs.promises, 'open');
    const multiPath = path.join(attDir, 'multi.bin');
    const payloadSize = 5 * 1024 * 1024 + 17;
    const payload = Buffer.alloc(payloadSize, 0x42);
    payload[0] = 0x11;
    payload[payloadSize - 1] = 0x99;
    fs.writeFileSync(multiPath, payload);

    const writtenChunks: Array<{ offset: number; data: string; truncate: boolean; mkdirs: boolean; final: boolean }> = [];
    boxRetrySpy.mockImplementation(async (_a, _u, fn) => {
      const mockClient = {
        writeFileChunk: async (chunk: {
          path: string;
          offset: number;
          data: string;
          truncate: boolean;
          mkdirs: boolean;
          final: boolean;
        }) => {
          writtenChunks.push({
            offset: chunk.offset,
            data: chunk.data,
            truncate: chunk.truncate,
            mkdirs: chunk.mkdirs,
            final: chunk.final,
          });
          return { ok: true };
        },
      };
      return { missing: false as const, value: await fn(mockClient as never) };
    });

    const okRes = await server.kernel.tools.execute('main', adminUserId, 'CopyToBox', {
      hostPath: multiPath,
      boxPath: '/workspace/multi.bin',
    });
    expect(okRes.isError).toBeFalsy();
    expect((okRes.output as { ok: boolean; sizeBytes: number }).sizeBytes).toBe(payloadSize);
    expect(openSpy2).toHaveBeenCalledTimes(1);
    expect(readSyncSpy).not.toHaveBeenCalled();
    expect(writtenChunks).toHaveLength(2);
    expect(writtenChunks[0]).toMatchObject({ offset: 0, truncate: true, mkdirs: true, final: false });
    expect(writtenChunks[1]).toMatchObject({ offset: 4 * 1024 * 1024, truncate: false, mkdirs: false, final: true });
    const reconstructed = Buffer.concat(writtenChunks.map((c) => Buffer.from(c.data, 'base64')));
    expect(reconstructed.equals(payload)).toBe(true);
  });

  it('UpdateAvatar rejects oversized/empty local files via pre-read lstat/fstat without calling readFile or box fallback', async () => {
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });

    const updateAvatarMock = vi.fn(() => ({ ok: true, avatarVersion: 2 }));
    server.kernel.tools.setHooks({ updateAvatarFn: updateAvatarMock });

    const readPromisesSpy = vi.spyOn(fs.promises, 'readFile');
    const readSyncSpy = vi.spyOn(fs, 'readFileSync');
    const openSpy = vi.spyOn(fs.promises, 'open');
    const boxRetrySpy = vi.spyOn(server.kernel.tools, 'withBoxClientRetry');

    // 1. Oversized local avatar (>5 MiB) rejected at lstat before open/readFile/box
    const hugeAvatar = path.join(attDir, 'huge-avatar.png');
    const fdHuge = fs.openSync(hugeAvatar, 'w');
    fs.ftruncateSync(fdHuge, MAX_AVATAR_BYTES + 1);
    fs.closeSync(fdHuge);

    const hugeRes = await server.kernel.tools.execute('main', adminUserId, 'UpdateAvatar', {
      path: hugeAvatar,
    });
    expect(hugeRes.isError).toBe(true);
    expect((hugeRes.output as { error: string }).error).toContain(`${MAX_AVATAR_BYTES}`);
    expect(openSpy).not.toHaveBeenCalled();
    expect(readPromisesSpy).not.toHaveBeenCalled();
    expect(readSyncSpy).not.toHaveBeenCalled();
    expect(boxRetrySpy).not.toHaveBeenCalled();
    expect(updateAvatarMock).not.toHaveBeenCalled();

    // 2. Empty local avatar rejected before readFile
    const emptyAvatar = path.join(attDir, 'empty-avatar.png');
    fs.writeFileSync(emptyAvatar, Buffer.alloc(0));

    const emptyRes = await server.kernel.tools.execute('main', adminUserId, 'UpdateAvatar', {
      path: emptyAvatar,
    });
    expect(emptyRes.isError).toBe(true);
    expect(readPromisesSpy).not.toHaveBeenCalled();
    expect(boxRetrySpy).not.toHaveBeenCalled();

    // 3. fstat TOCTOU growth (>5 MiB) rejected before fs.promises.readFile
    const toctouAvatar = path.join(attDir, 'toctou-avatar.png');
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    fs.writeFileSync(toctouAvatar, validPng);
    const origOpen = fs.promises.open.bind(fs.promises);
    openSpy.mockImplementationOnce(async (p, flags) => {
      const fh = await origOpen(p, flags);
      const origStat = fh.stat.bind(fh);
      vi.spyOn(fh, 'stat').mockImplementation(async () => {
        const st = await origStat();
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: MAX_AVATAR_BYTES + 10 });
      });
      return fh;
    });

    const toctouRes = await server.kernel.tools.execute('main', adminUserId, 'UpdateAvatar', {
      path: toctouAvatar,
    });
    expect(toctouRes.isError).toBe(true);
    expect(readPromisesSpy).not.toHaveBeenCalled();
    expect(updateAvatarMock).not.toHaveBeenCalled();

    // 4. Valid PNG avatar reads asynchronously via the verified FileHandle (no sync read or path-reopen TOCTOU)
    openSpy.mockClear();
    readSyncSpy.mockClear();
    const okRes = await server.kernel.tools.execute('main', adminUserId, 'UpdateAvatar', {
      path: toctouAvatar,
    });
    expect(okRes.isError).toBeFalsy();
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(readPromisesSpy).not.toHaveBeenCalled();
    expect(readSyncSpy).not.toHaveBeenCalled();
    openSpy.mockRestore();
    expect(updateAvatarMock).toHaveBeenCalledTimes(1);
    expect(updateAvatarMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'main',
        userId: adminUserId,
        mimeType: 'image/png',
        imageBytes: validPng,
      }),
    );
  });
});
