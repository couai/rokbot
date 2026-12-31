import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxdClient, MAX_BOX_READ_CHUNK_BYTES } from '../src/box/client/boxd.js';
import { BoxdError } from '../src/box/boxd-types.js';
import type { BoxClientLike } from '../src/box/host-local-box.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { clearExternalServiceConfigCache } from '../src/server/external-services.js';
import { upsertVaultSecret } from '../src/storage/vault.js';

const MAX_SEND_FILE_BYTES = 32 * 1024 * 1024;

describe('Box tools bounds, grep secret scrubbing & async media writes (w28)', () => {
  const tmpDirs: string[] = [];
  const servers: HostServer[] = [];
  const httpServers: http.Server[] = [];

  function makeTmpDir(prefix = 'rokbot-w28-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  async function bootHostServer(boxMode: 'host' | 'none' = 'host') {
    clearExternalServiceConfigCache();
    const dir = makeTmpDir();
    const wsDir = path.join(dir, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    const server = createHostServer({
      dataDir: dir,
      host: '127.0.0.1',
      port: 0,
      forceDemoLlm: true,
      boxMode,
      hostBoxWorkspaceDir: wsDir,
    });
    servers.push(server);
    await server.start(false);
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.db.setHostSettings(admin.id, 'admin', { localToolPermission: 'always' });
    return { server, dir, wsDir, userId: admin.id };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearExternalServiceConfigCache();
    while (servers.length > 0) {
      try {
        await servers.pop()!.stop();
      } catch {
        // ignore
      }
    }
    while (httpServers.length > 0) {
      const srv = httpServers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    while (tmpDirs.length > 0) {
      fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('send_file rejects >32 MiB local agent-storage files and unlinks partial Box destination files on >32 MiB or >100 pages', async () => {
    const { server, dir, userId } = await bootHostServer('host');
    const agentFilesDir = path.join(dir, 'agents', 'main', 'files');
    const attDir = path.join(dir, 'agents', 'main', 'attachments');
    fs.mkdirSync(agentFilesDir, { recursive: true });

    // 1. Local agent-storage file exceeding 32 MiB is rejected cleanly
    const hugeLocal = path.join(agentFilesDir, 'huge-local.bin');
    const fd = fs.openSync(hugeLocal, 'w');
    fs.ftruncateSync(fd, MAX_SEND_FILE_BYTES + 1);
    fs.closeSync(fd);

    const localRes = await server.kernel.tools.execute('main', userId, 'send_file', {
      path: hugeLocal,
    });
    expect(localRes.isError).toBe(true);
    expect((localRes.output as { error: string }).error).toMatch(/32|exceeds maximum/i);
    expect(fs.existsSync(attDir) ? fs.readdirSync(attDir) : []).toEqual([]);

    // 2. Box file streaming chunks >32 MiB (even when res.size lies as 0) aborts and unlinks partial file
    const chunkOneMib = Buffer.alloc(1024 * 1024, 0x61).toString('base64');
    const mockOversizeClient: Partial<BoxClientLike> = {
      readFileChunk: vi.fn(async (_p, offset) => ({
        path: '/workspace/streaming-huge.bin',
        offset,
        length: 1024 * 1024,
        size: 0,
        eof: false,
        data: chunkOneMib,
        sha256: 'unused',
      })),
    };
    vi.spyOn(server.kernel.tools, 'withBoxClientRetry').mockImplementation(async (_a, _u, fn) => ({
      missing: false,
      value: await fn(mockOversizeClient as BoxClientLike),
    }));

    const streamOversizeRes = await server.kernel.tools.execute('main', userId, 'box_send_file', {
      path: '/workspace/streaming-huge.bin',
    });
    expect(streamOversizeRes.isError).toBe(true);
    expect((streamOversizeRes.output as { error: string }).error).toMatch(/exceeds maximum send_file size/i);
    expect(fs.readdirSync(attDir)).toEqual([]);

    // 3. Box file exceeding 100 pages aborts and unlinks partial destination file
    const smallChunk = Buffer.from('page-data').toString('base64');
    const mockManyPagesClient: Partial<BoxClientLike> = {
      readFileChunk: vi.fn(async (_p, offset) => ({
        path: '/workspace/many-pages.bin',
        offset,
        length: 9,
        size: 9 * 200,
        eof: false,
        data: smallChunk,
        sha256: 'unused',
      })),
    };
    vi.spyOn(server.kernel.tools, 'withBoxClientRetry').mockImplementation(async (_a, _u, fn) => ({
      missing: false,
      value: await fn(mockManyPagesClient as BoxClientLike),
    }));

    const manyPagesRes = await server.kernel.tools.execute('main', userId, 'send_file', {
      path: '/workspace/many-pages.bin',
    });
    expect(manyPagesRes.isError).toBe(true);
    expect((manyPagesRes.output as { error: string }).error).toMatch(/page limit/i);
    expect(mockManyPagesClient.readFileChunk).toHaveBeenCalledTimes(100);
    expect(fs.readdirSync(attDir)).toEqual([]);
  });

  it('box_read_file & BoxdClient.readFileChunk clamp absurd lengths and BoxdClient.requestJson bounds response size', async () => {
    // 1. BoxdClient.readFileChunk clamps absurd length to MAX_BOX_READ_CHUNK_BYTES (8 MiB)
    const capturedBodies: Array<{ path: string; offset: number; length: number }> = [];
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(
        JSON.stringify({
          path: '/workspace/test.txt',
          offset: 0,
          length: 2,
          size: 2,
          eof: true,
          data: Buffer.from('hi').toString('base64'),
          sha256: 'abc',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const client = new BoxdClient(
      { execBaseUrl: 'http://127.0.0.1:9999', windowBaseUrl: 'http://127.0.0.1:9998', token: 'tok' },
      mockFetch,
    );
    await client.readFileChunk('/workspace/test.txt', -5, 512 * 1024 * 1024);
    await client.readFileChunk('/workspace/test.txt', 10, 0);
    await client.readFileChunk('/workspace/test.txt', 0, Number.NaN);

    expect(capturedBodies).toEqual([
      { path: '/workspace/test.txt', offset: 0, length: MAX_BOX_READ_CHUNK_BYTES },
      { path: '/workspace/test.txt', offset: 10, length: 1 },
      { path: '/workspace/test.txt', offset: 0, length: 1048576 },
    ]);

    // 2. BoxdClient.requestJson rejects >24 MiB streamed response without buffering unbounded body
    let streamCancelled = false;
    let chunksSent = 0;
    const twoMib = new Uint8Array(2 * 1024 * 1024);
    const hugeFetch = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunksSent >= 20) {
            controller.close();
            return;
          }
          chunksSent += 1;
          controller.enqueue(twoMib);
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const hugeClient = new BoxdClient(
      { execBaseUrl: 'http://127.0.0.1:9999', windowBaseUrl: 'http://127.0.0.1:9998', token: 'tok' },
      hugeFetch,
    );
    await expect(hugeClient.readFileChunk('/workspace/huge.txt', 0, 1024)).rejects.toMatchObject({
      name: 'BoxdError',
      status: 413,
      code: 'too_large',
    });
    expect(streamCancelled).toBe(true);
    expect(chunksSent).toBeLessThanOrEqual(14);

    // 3. box_read_file clamps absurd length before calling client.readFileChunk
    const { server, wsDir, userId } = await bootHostServer('host');
    fs.writeFileSync(path.join(wsDir, 'small.txt'), 'hello', 'utf8');
    const readSpy = vi.fn(async (p: string, offset: number, length: number) => ({
      path: p,
      offset,
      length: 5,
      size: 5,
      eof: true,
      data: Buffer.from('hello').toString('base64'),
      sha256: 'deadbeef',
    }));
    vi.spyOn(server.kernel.tools, 'withBoxClientRetry').mockImplementation(async (_a, _u, fn) => ({
      missing: false,
      value: await fn({ readFileChunk: readSpy } as unknown as BoxClientLike),
    }));

    const res = await server.kernel.tools.execute('main', userId, 'box_read_file', {
      path: '/workspace/small.txt',
      offset: 0,
      length: 999_999_999,
    });
    expect(res.isError).toBeFalsy();
    expect(readSpy).toHaveBeenCalledWith('/workspace/small.txt', 0, MAX_BOX_READ_CHUNK_BYTES);
  });

  it('box_grep blocks credential paths/globs and live secret scans, excludes secret files, and scrubs vault secrets', async () => {
    const { server, wsDir, userId } = await bootHostServer('host');

    const secretToken = 'rokbot-vault-canary-secret-987654';
    upsertVaultSecret(server.db, {
      userId,
      name: 'TEST_GREP_SECRET',
      value: secretToken,
      scope: 'agent',
      agentId: 'main',
      envVarName: 'TEST_GREP_SECRET',
    });

    fs.writeFileSync(path.join(wsDir, '.env'), 'GREP_NEEDLE=from-dotenv\n');
    fs.writeFileSync(path.join(wsDir, '.env.local'), 'GREP_NEEDLE=from-dotenv-local\n');
    fs.writeFileSync(path.join(wsDir, '.npmrc'), '//registry.npmjs.org/:_authToken=GREP_NEEDLE\n');
    fs.writeFileSync(path.join(wsDir, '.netrc'), 'password GREP_NEEDLE\n');
    fs.writeFileSync(path.join(wsDir, '.vault-key'), 'GREP_NEEDLE\n');
    fs.mkdirSync(path.join(wsDir, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.ssh', 'id_rsa'), 'GREP_NEEDLE-ssh-key\n');
    fs.mkdirSync(path.join(wsDir, '.aws'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.aws', 'credentials'), 'GREP_NEEDLE-aws-key\n');
    fs.writeFileSync(path.join(wsDir, 'app.ts'), `const cfg = "GREP_NEEDLE ${secretToken}";\n`);

    // 1. Forbidden search paths rejected before exec
    for (const badPath of ['.env', '.env.local', '/workspace/.ssh', '/workspace/.aws/credentials', '.npmrc', '.vault-key', '.netrc']) {
      const res = await server.kernel.tools.execute('main', userId, 'box_grep', {
        pattern: 'GREP_NEEDLE',
        path: badPath,
      });
      expect(res.isError).toBe(true);
      expect((res.output as { error: string }).error).toMatch(/forbidden|blocked/i);
    }

    // 2. Forbidden globs rejected before exec
    for (const badGlob of ['.env*', '**/.env*', '*.env', '.ssh/*', '.aws/**', '.npmrc', '.vault-key', '.netrc', '{.env,*.ts}']) {
      const res = await server.kernel.tools.execute('main', userId, 'box_grep', {
        pattern: 'GREP_NEEDLE',
        path: '/workspace',
        glob: badGlob,
      });
      expect(res.isError).toBe(true);
      expect((res.output as { error: string }).error).toMatch(/forbidden|blocked/i);
    }

    // 3. Live API key prefix scan blocked by detectHostSecretScanCommand
    const scanRes = await server.kernel.tools.execute('main', userId, 'box_grep', {
      pattern: 'sk-ant-',
      path: '/workspace',
    });
    expect(scanRes.isError).toBe(true);
    expect((scanRes.output as { blocked?: boolean }).blocked).toBe(true);

    // 4. Broad grep (even with glob: '*') excludes credential files/dirs and scrubs vault secrets
    const grepRes = await server.kernel.tools.execute('main', userId, 'box_grep', {
      pattern: 'GREP_NEEDLE',
      path: '/workspace',
      glob: '*',
    });
    expect(grepRes.isError).toBeFalsy();
    const matches = (grepRes.output as { matches: string[] }).matches;
    expect(matches.length).toBe(1);
    expect(matches[0]).toContain('app.ts');
    expect(matches[0]).toContain('[REDACTED_SECRET]');
    expect(matches[0]).not.toContain(secretToken);
    expect(JSON.stringify(matches)).not.toMatch(/\.env|\.ssh|\.aws|\.npmrc|\.vault-key|\.netrc/);

    // 5. filesOnly grep excludes all credential files
    const filesRes = await server.kernel.tools.execute('main', userId, 'box_grep', {
      pattern: 'GREP_NEEDLE',
      path: '/workspace',
      filesOnly: true,
    });
    expect(filesRes.isError).toBeFalsy();
    const fileMatches = (filesRes.output as { matches: string[] }).matches;
    expect(fileMatches).toHaveLength(1);
    expect(fileMatches[0]).toMatch(/app\.ts$/);
  });

  it('GenerateVideo, render_pdf, and oasis_print_pdf write attachments asynchronously with zero mkdirSync/writeFileSync calls', async () => {
    const { server, dir, userId } = await bootHostServer('none');

    // Configure video media provider
    fs.writeFileSync(
      path.join(dir, 'media.json'),
      JSON.stringify({
        providers: [
          {
            id: 'vid-p',
            adapter: 'openrouter-videos',
            baseUrl: 'https://video.example.test/v1',
            apiKey: 'sk-v',
            enabled: true,
          },
        ],
        models: [{ id: 'vid-m', providerId: 'vid-p', kind: 'video', model: 'veo-test', enabled: true }],
        defaults: { video: 'vid-m' },
      }),
    );
    clearExternalServiceConfigCache();

    // Configure mock Oasis HTTP server for oasis_print_pdf
    const fakePdf = Buffer.from('%PDF-1.4\n% oasis async test\n');
    const oasisSrv = http.createServer((req, res) => {
      if (req.url === '/v1/print') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            engine: 'oasis',
            pdfBase64: fakePdf.toString('base64'),
            byteLength: fakePdf.length,
            url: 'https://example.com',
            title: 'Async Oasis PDF',
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    httpServers.push(oasisSrv);
    await new Promise<void>((resolve) => oasisSrv.listen(0, '127.0.0.1', () => resolve()));
    const oasisPort = (oasisSrv.address() as { port: number }).port;
    vi.stubEnv('ROKBOT_OASIS_URL', `http://127.0.0.1:${oasisPort}`);
    vi.stubEnv('ROKBOT_OASIS_TOKEN', 'test-tok');

    server.kernel.tools.setHooks({
      fetchImpl: (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.endsWith('/videos')) {
          return new Response(
            JSON.stringify({ id: 'job-async', status: 'succeeded', video_url: 'https://cdn.example.test/clip.mp4' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(Buffer.from('fake-mp4-payload'), {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        });
      }) as typeof fetch,
    });

    const mkdirSyncSpy = vi.spyOn(fs, 'mkdirSync');
    const writeFileSyncSpy = vi.spyOn(fs, 'writeFileSync');

    const vidRes = await server.kernel.tools.execute('main', userId, 'GenerateVideo', {
      prompt: 'async video test',
      fileName: 'async-clip.mp4',
    });
    expect(vidRes.isError).toBeFalsy();
    expect(vidRes.videoAttachment?.path).toBeTruthy();
    expect(fs.existsSync(vidRes.videoAttachment!.path)).toBe(true);
    expect(mkdirSyncSpy).not.toHaveBeenCalled();
    expect(writeFileSyncSpy).not.toHaveBeenCalled();

    const pdfRes = await server.kernel.tools.execute('main', userId, 'render_pdf', {
      title: 'Async PDF Test',
      markdown: '# Hello\n\nAsync write verification.',
      fileName: 'async-doc.pdf',
    });
    expect(pdfRes.isError).toBeFalsy();
    expect(pdfRes.fileAttachment?.path).toBeTruthy();
    expect(fs.existsSync(pdfRes.fileAttachment!.path)).toBe(true);
    expect(fs.readFileSync(pdfRes.fileAttachment!.path).subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(mkdirSyncSpy).not.toHaveBeenCalled();
    expect(writeFileSyncSpy).not.toHaveBeenCalled();

    server.kernel.tools.setHooks({ fetchImpl: globalThis.fetch });
    const oasisPdfRes = await server.kernel.tools.execute('main', userId, 'oasis_print_pdf', {
      url: 'https://example.com',
      fileName: 'async-oasis.pdf',
    });
    expect(oasisPdfRes.isError).toBeFalsy();
    expect(oasisPdfRes.fileAttachment?.path).toBeTruthy();
    expect(fs.existsSync(oasisPdfRes.fileAttachment!.path)).toBe(true);
    expect(mkdirSyncSpy).not.toHaveBeenCalled();
    expect(writeFileSyncSpy).not.toHaveBeenCalled();
  });
});
