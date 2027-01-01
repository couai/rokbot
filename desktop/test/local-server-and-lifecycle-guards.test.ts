import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    name: 'RokBot',
    getAppPath: () => process.cwd(),
    getPath: () => os.tmpdir(),
    getVersion: () => '0.3.11',
  },
  BrowserWindow: vi.fn(),
  clipboard: {},
  desktopCapturer: {},
  dialog: {},
  globalShortcut: {},
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  Menu: {},
  nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
  nativeTheme: {},
  Notification: { isSupported: () => false },
  powerMonitor: { on: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  screen: {},
  session: {},
  shell: { openExternal: vi.fn() },
  systemPreferences: {},
}));

import { DesktopAgyEmbeddedProxy, DesktopAgyRemoteService } from '../src/main/agy-remote.js';
import { CodingWorkbenchService } from '../src/main/coding-workbench/index.js';
import { WorkbenchPtyManager } from '../src/main/coding-workbench/pty-manager.js';
import {
  DesktopCodingWorkbenchRemoteService,
  EmbeddedWorkbenchHttpServer,
} from '../src/main/coding-workbench/remote-server.js';
import { createBeforeQuitCleanupHandler, readBoundedResponseOrStream } from '../src/main/index.js';
import { LocalPermissionStore } from '../src/main/local-permissions.js';
import { StableLoopbackProxy } from '../src/main/stable-loopback-proxy.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function rawHttpRequest(opts: {
  port: number;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path ?? '/',
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function rawWsUpgradeStatus(opts: {
  port: number;
  path: string;
  headers?: Record<string, string>;
}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: opts.port,
      path: opts.path,
      method: 'GET',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'),
        'Sec-WebSocket-Version': '13',
        ...(opts.headers ?? {}),
      },
    });
    req.on('upgrade', (_res, sock) => {
      sock.destroy();
      resolve(101);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Local Server & Proxy Security Guards', () => {
  it('EmbeddedWorkbenchHttpServer rejects Origin: null, untrusted Origins, bad Hosts, and non-JSON POSTs while allowing legitimate flows', async () => {
    const dataDir = await makeTempDir('rokbot-wb-sec-data-');
    const projDir = await makeTempDir('rokbot-wb-sec-proj-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(dataDir, 'local-exec'),
      defaultPermission: 'always',
    });
    const service = new CodingWorkbenchService(dataDir, () => {}, { permissionStore: permStore });
    const srv = new EmbeddedWorkbenchHttpServer({ service, port: 0 });
    cleanups.push(async () => {
      await srv.stop();
      service.dispose();
    });
    await srv.start();
    const port = srv.port;

    const proj = await service.addProject(projDir);
    const thread = await service.createThread({ projectId: proj.id, title: 'Sec Thread' });

    // Host header DNS rebinding protection on HTTP & WS
    expect((await rawHttpRequest({ port, path: '/api/health', headers: { Host: 'evil.example:18998' } })).status).toBe(403);
    expect(
      await rawWsUpgradeStatus({
        port,
        path: `/api/terminal?threadId=${encodeURIComponent(thread.id)}`,
        headers: { Host: 'evil.example:18998' },
      }),
    ).toBe(403);

    // Origin: null, external Origin, and unrelated cross-port loopback Origins rejected on HTTP & WS
    for (const badOrigin of [
      'null',
      'NULL',
      '',
      'https://evil.example',
      'file:///tmp/evil.html',
      'rokbot-canvas://app/c1/frame',
      'http://127.0.0.1:5173',
      'http://localhost:3000',
      'http://[::1]:3000',
    ]) {
      expect((await rawHttpRequest({ port, path: '/api/health', headers: { Origin: badOrigin } })).status).toBe(403);
      expect(
        await rawWsUpgradeStatus({
          port,
          path: `/api/terminal?threadId=${encodeURIComponent(thread.id)}`,
          headers: { Origin: badOrigin },
        }),
      ).toBe(403);
    }

    // Trusted Origins (own listening port, rokbot-app://app) and absent Origin succeed on HTTP & WS
    const authHdr = { 'x-rokbot-local-token': srv.authToken };
    for (const okOrigin of [
      undefined,
      `http://127.0.0.1:${port}`,
      `http://localhost:${port}`,
      `http://[::1]:${port}`,
      'rokbot-app://app',
    ]) {
      const headers = okOrigin !== undefined ? { ...authHdr, Origin: okOrigin } : authHdr;
      expect((await rawHttpRequest({ port, path: '/api/health', headers })).status).toBe(200);
      expect(
        await rawWsUpgradeStatus({
          port,
          path: `/api/terminal?threadId=${encodeURIComponent(thread.id)}`,
          headers,
        }),
      ).toBe(101);
    }

    // Content-Type: application/json required on JSON-parsed mutating routes
    expect(
      (
        await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/projects',
          headers: { ...authHdr, 'Content-Type': 'text/plain' },
          body: JSON.stringify({ path: projDir }),
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await rawHttpRequest({
          port,
          method: 'POST',
          path: '/api/projects',
          headers: authHdr,
          body: JSON.stringify({ path: projDir }),
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await rawHttpRequest({
          port,
          method: 'PATCH',
          path: `/api/threads/${encodeURIComponent(thread.id)}`,
          headers: { ...authHdr, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'title=hijacked',
        })
      ).status,
    ).toBe(415);

    // Valid application/json with charset succeeds, while bodyless POST without Content-Type is rejected (415)
    expect(
      (
        await rawHttpRequest({
          port,
          method: 'PATCH',
          path: `/api/threads/${encodeURIComponent(thread.id)}`,
          headers: { ...authHdr, 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ title: 'Updated Title' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await rawHttpRequest({
          port,
          method: 'POST',
          path: `/api/threads/${encodeURIComponent(thread.id)}/interrupt`,
          headers: authHdr,
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await rawHttpRequest({
          port,
          method: 'POST',
          path: `/api/threads/${encodeURIComponent(thread.id)}/interrupt`,
          headers: { ...authHdr, 'Content-Type': 'application/json' },
        })
      ).status,
    ).toBe(200);
  });

  it('DesktopCodingWorkbenchRemoteService validates ws_open path against // and \\\\ injection', () => {
    const sentFrames: Array<Record<string, unknown>> = [];
    const fakeService = {
      getRuntimeSummary: () => ({ engines: {}, runningCount: 0, waitingCount: 0 }),
    } as unknown as CodingWorkbenchService;

    const remote = new DesktopCodingWorkbenchRemoteService({
      service: fakeService,
      machineId: 'm1',
      getAccount: async () => null,
    });
    (remote as unknown as { sendFrame: (f: Record<string, unknown>) => void }).sendFrame = (f) => {
      sentFrames.push(f);
    };

    const handle = (remote as unknown as { handleTunnelFrame: (m: Record<string, unknown>) => void }).handleTunnelFrame.bind(remote);
    handle({ type: 'ws_open', wsId: 'w1', path: '//evil.example/ws' });
    handle({ type: 'ws_open', wsId: 'w2', path: '/\\evil.example/ws' });
    handle({ type: 'ws_open', wsId: 'w3', path: 'evil.example/ws' });

    expect(sentFrames).toEqual([
      { type: 'ws_close', wsId: 'w1', code: 1008, reason: 'Invalid WebSocket path' },
      { type: 'ws_close', wsId: 'w2', code: 1008, reason: 'Invalid WebSocket path' },
      { type: 'ws_close', wsId: 'w3', code: 1008, reason: 'Invalid WebSocket path' },
    ]);
  });

  it('DesktopAgyEmbeddedProxy enforces Host/Origin/Content-Type, async stat on brain files, and 16 MiB gzip cap', async () => {
    const daemonDir = await makeTempDir('desk-agy-sec-daemon-');
    const brainDir = await makeTempDir('desk-agy-sec-brain-');
    const convId = crypto.randomUUID();
    const convDir = path.join(brainDir, convId);
    await fs.mkdir(convDir, { recursive: true });
    await fs.writeFile(path.join(convDir, 'hello.txt'), 'brain-ok', 'utf8');

    const bigPayload = Buffer.alloc(17 * 1024 * 1024, 0x61); // 17 MiB > 16 MiB cap
    const mockHub = http.createServer((req, res) => {
      if (req.url === '/big.txt') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        // Chunked without Content-Length
        res.write(bigPayload.subarray(0, 9 * 1024 * 1024));
        res.end(bigPayload.subarray(9 * 1024 * 1024));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    mockHub.on('upgrade', (req, sock) => {
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      sock.destroy();
    });
    await new Promise<void>((r) => mockHub.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => mockHub.close(() => r())));
    const hubPort = (mockHub.address() as { port: number }).port;
    await fs.writeFile(
      path.join(daemonDir, 'hub_sec.json'),
      JSON.stringify({ pid: process.pid, httpPort: hubPort, csrfToken: 'tok-agy' }),
    );

    const proxy = new DesktopAgyEmbeddedProxy({ daemonDir, brainDir, verifyDesktopProcess: false });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    const port = proxy.port;

    // Host & Origin checks on HTTP & WS
    expect((await rawHttpRequest({ port, path: '/__agy_health', headers: { Host: 'evil.example:8080' } })).status).toBe(403);
    expect(await rawWsUpgradeStatus({ port, path: '/ws', headers: { Host: 'evil.example:8080' } })).toBe(403);
    expect((await rawHttpRequest({ port, path: '/__agy_health', headers: { Origin: 'null' } })).status).toBe(403);
    expect((await rawHttpRequest({ port, path: '/__agy_health', headers: { Origin: 'https://evil.example' } })).status).toBe(403);
    expect(await rawWsUpgradeStatus({ port, path: '/ws', headers: { Origin: 'null' } })).toBe(403);
    expect(await rawWsUpgradeStatus({ port, path: '/ws', headers: { Origin: 'https://evil.example' } })).toBe(403);

    // Cross-port loopback Origin rejected on HTTP & WS
    expect((await rawHttpRequest({ port, path: '/__agy_health', headers: { Origin: 'http://127.0.0.1:5173' } })).status).toBe(403);
    expect(await rawWsUpgradeStatus({ port, path: '/ws', headers: { Origin: 'http://127.0.0.1:5173' } })).toBe(403);

    // Legitimate WS & HTTP succeed (own listening origin and rokbot-app://app)
    const authHdr = { 'x-rokbot-local-token': proxy.authToken };
    expect(
      await rawWsUpgradeStatus({ port, path: '/ws', headers: { ...authHdr, Origin: `http://127.0.0.1:${port}` } }),
    ).toBe(101);
    expect(
      (await rawHttpRequest({ port, path: '/__agy_health', headers: { ...authHdr, Origin: 'rokbot-app://app' } })).status,
    ).toBe(200);

    // Content-Type: application/json enforced on POST /__agy_caffeinate
    expect(
      (
        await rawHttpRequest({
          port,
          method: 'POST',
          path: '/__agy_caffeinate',
          headers: { ...authHdr, 'Content-Type': 'text/plain' },
          body: '{"enabled":true}',
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await rawHttpRequest({
          port,
          method: 'POST',
          path: '/__agy_caffeinate',
          headers: { ...authHdr, 'Content-Type': 'application/json' },
          body: '{"enabled":false}',
        })
      ).status,
    ).toBe(200);

    // Brain file async stat serving works
    const brainRes = await rawHttpRequest({ port, path: `/__agy_brain/${convId}/hello.txt`, headers: authHdr });
    expect(brainRes.status).toBe(200);
    expect(brainRes.body).toBe('brain-ok');

    // Gzip proxy caps buffering at 16 MiB and falls back to uncompressed streaming
    const bigRes = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; length: number }>((resolve, reject) => {
      http
        .get(`http://127.0.0.1:${port}/big.txt`, { headers: { ...authHdr, 'Accept-Encoding': 'gzip' } }, (res) => {
          let length = 0;
          res.on('data', (c: Buffer) => {
            length += c.length;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, length }));
        })
        .on('error', reject);
    });
    expect(bigRes.status).toBe(200);
    expect(bigRes.headers['content-encoding']).toBeUndefined();
    expect(bigRes.length).toBe(17 * 1024 * 1024);
  });

  it('DesktopAgyRemoteService tunnel strips remote browser Origin so Host-proxied calls succeed', async () => {
    const daemonDir = await makeTempDir('desk-agy-tun-daemon-');
    const stateDir = await makeTempDir('desk-agy-tun-state-');

    const svc = new DesktopAgyRemoteService({
      stateDir,
      machineId: 'm-tun',
      daemonDir,
      verifyDesktopProcess: false,
      tailcatBinaryPath: path.join(stateDir, 'missing-tailcat'),
      getAccount: async () => null,
    });
    cleanups.push(() => svc.stop());
    await svc.proxy.start();

    const sentFrames: Array<Record<string, unknown>> = [];
    (svc as unknown as { sendFrame: (f: Record<string, unknown>) => void }).sendFrame = (f) => {
      sentFrames.push(f);
    };

    const handle = (svc as unknown as { handleTunnelFrame: (m: Record<string, unknown>) => void }).handleTunnelFrame.bind(svc);
    handle({
      type: 'http_req',
      reqId: 'r-origin',
      method: 'GET',
      path: '/__agy_health',
      headers: { origin: 'https://remote-host.rokbot.example', host: 'remote-host.rokbot.example' },
    });

    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !sentFrames.some((f) => f.type === 'http_res_end' && f.reqId === 'r-origin')) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const startFrame = sentFrames.find((f) => f.type === 'http_res_start' && f.reqId === 'r-origin');
    expect(startFrame?.status).toBe(200);

    handle({ type: 'ws_open', wsId: 'w-bad', path: '//evil.example/ws' });
    expect(sentFrames.find((f) => f.type === 'ws_close' && f.wsId === 'w-bad')).toMatchObject({
      code: 1008,
      reason: 'Invalid WebSocket path',
    });
  });

  it('StableLoopbackProxy validates Host and rejects Origin: null and untrusted Origins on HTTP and WS upgrade', async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    upstream.on('upgrade', (req, sock) => {
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      sock.destroy();
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));
    const upPort = (upstream.address() as { port: number }).port;

    const proxy = new StableLoopbackProxy({
      preferredPort: 0,
      resolveUpstream: async () => `http://127.0.0.1:${upPort}`,
    });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    const port = proxy.port;

    expect((await rawHttpRequest({ port, path: '/plugins/agy-remote/', headers: { Host: 'evil.example' } })).status).toBe(403);
    expect(await rawWsUpgradeStatus({ port, path: '/plugins/agy-remote/ws', headers: { Host: 'evil.example' } })).toBe(403);

    for (const badOrigin of ['null', 'https://evil.example', 'file:///etc/passwd', 'http://localhost:5173']) {
      expect(
        (await rawHttpRequest({ port, path: '/plugins/agy-remote/', headers: { Origin: badOrigin } })).status,
      ).toBe(403);
      expect(
        await rawWsUpgradeStatus({ port, path: '/plugins/agy-remote/ws', headers: { Origin: badOrigin } }),
      ).toBe(403);
    }

    const authHdr = { 'x-rokbot-local-token': proxy.authToken };
    expect(
      (await rawHttpRequest({ port, path: '/plugins/agy-remote/', headers: { ...authHdr, Origin: `http://localhost:${port}` } })).status,
    ).toBe(200);
    expect(
      await rawWsUpgradeStatus({ port, path: '/plugins/agy-remote/ws', headers: { ...authHdr, Origin: 'rokbot-app://app' } }),
    ).toBe(101);
  });
});

describe('PTY Termination & App Lifecycle Guards', () => {
  it('WorkbenchPtyManager escalates to SIGKILL when a process ignores SIGTERM', async () => {
    const dir = await makeTempDir('rokbot-pty-kill-');
    const mgr = new WorkbenchPtyManager();
    cleanups.push(() => mgr.dispose());

    let exitCode: number | null | undefined;
    let out = '';
    const handle = mgr.attach('thr-sigkill', dir, 80, 24, {
      onData: (chunk) => {
        out += chunk.toString('utf8');
      },
      onExit: (code) => {
        exitCode = code;
      },
    });
    // Trap SIGTERM and SIGHUP in the shell and spawn a child process that also ignores SIGTERM
    handle.write(
      `trap "" TERM HUP; ${JSON.stringify(process.execPath)} -e 'process.on("SIGTERM",()=>{});process.on("SIGHUP",()=>{});console.log("TRAP_PID:"+process.pid);setInterval(()=>{},1000)'\r`,
    );

    const pidDeadline = Date.now() + 4_000;
    let childPid = 0;
    while (Date.now() < pidDeadline) {
      const m = /TRAP_PID:(\d+)/.exec(out);
      if (m?.[1]) {
        childPid = Number(m[1]);
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(childPid).toBeGreaterThan(0);

    const start = Date.now();
    handle.kill();

    const deadline = Date.now() + 4_500;
    while (Date.now() < deadline && exitCode === undefined) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(exitCode).not.toBeUndefined();
    expect(Date.now() - start).toBeLessThan(4_500);

    // Verify grandchild process in the PTY group was also killed
    const reapDeadline = Date.now() + 500;
    let alive = true;
    while (Date.now() < reapDeadline) {
      try {
        process.kill(childPid, 0);
        await new Promise((r) => setTimeout(r, 20));
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
  });

  it('createBeforeQuitCleanupHandler enforces one-time preventDefault, awaits async cleanups, and bounds hang with timeout', async () => {
    let syncDone = 0;
    let quitCalls = 0;
    let releaseAsync!: () => void;
    const asyncTask = new Promise<void>((r) => {
      releaseAsync = r;
    });

    const handler = createBeforeQuitCleanupHandler({
      onBeforeAsyncCleanup: () => {
        syncDone += 1;
      },
      asyncCleanups: () => [asyncTask],
      quitApp: () => {
        quitCalls += 1;
      },
      timeoutMs: 2_500,
    });

    const ev1 = { preventDefault: vi.fn() };
    const ev2 = { preventDefault: vi.fn() };
    handler(ev1);
    handler(ev2); // re-entrant while running
    expect(ev1.preventDefault).toHaveBeenCalledTimes(1);
    expect(ev2.preventDefault).toHaveBeenCalledTimes(1);
    expect(syncDone).toBe(1);
    expect(quitCalls).toBe(0);

    releaseAsync();
    await new Promise((r) => setTimeout(r, 20));
    expect(quitCalls).toBe(1);

    const ev3 = { preventDefault: vi.fn() };
    handler(ev3); // after completion, does not preventDefault
    expect(ev3.preventDefault).not.toHaveBeenCalled();

    // Timeout bound check
    let hungQuit = 0;
    const hungHandler = createBeforeQuitCleanupHandler({
      asyncCleanups: () => [new Promise(() => {})],
      quitApp: () => {
        hungQuit += 1;
      },
      timeoutMs: 60,
    });
    const evHung = { preventDefault: vi.fn() };
    hungHandler(evHung);
    expect(evHung.preventDefault).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 100));
    expect(hungQuit).toBe(1);
  });

  it('readBoundedResponseOrStream buffers chunked responses <= cap and streams responses > cap', async () => {
    const smallStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1, 2, 3]));
        c.enqueue(new Uint8Array([4, 5]));
        c.close();
      },
    });
    const smallRes = new Response(smallStream, { status: 200, headers: { 'content-type': 'image/png' } });
    const smallOut = await readBoundedResponseOrStream(smallRes, 10);
    expect(smallOut.kind).toBe('buffered');
    if (smallOut.kind === 'buffered') {
      expect(Array.from(smallOut.buffer)).toEqual([1, 2, 3, 4, 5]);
    }

    const bigStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([10, 20, 30, 40]));
        c.enqueue(new Uint8Array([50, 60, 70, 80]));
        c.enqueue(new Uint8Array([90, 100]));
        c.close();
      },
    });
    const bigRes = new Response(bigStream, { status: 200, headers: { 'content-type': 'image/png' } });
    const bigOut = await readBoundedResponseOrStream(bigRes, 6);
    expect(bigOut.kind).toBe('stream');
    if (bigOut.kind === 'stream') {
      const received = new Uint8Array(await new Response(bigOut.stream).arrayBuffer());
      expect(Array.from(received)).toEqual([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
    }
  });
});
