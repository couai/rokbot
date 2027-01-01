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

import { DesktopAgyEmbeddedProxy } from '../src/main/agy-remote.js';
import { CodingWorkbenchService } from '../src/main/coding-workbench/index.js';
import { EmbeddedWorkbenchHttpServer } from '../src/main/coding-workbench/remote-server.js';
import { LocalPermissionStore } from '../src/main/local-permissions.js';
import {
  isAllowedLoopbackOriginHeader,
  StableLoopbackProxy,
} from '../src/main/stable-loopback-proxy.js';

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
  delete process.env.ROKBOT_WEB_URL;
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Wave 26D: Loopback Origin & Local CSRF Security', () => {
  it('isAllowedLoopbackOriginHeader rejects arbitrary loopback ports unless allowedPort or expectedOrigins matches', () => {
    // Generic unparameterized calls must fail closed on arbitrary loopback ports
    expect(isAllowedLoopbackOriginHeader('http://localhost:3000')).toBe(false);
    expect(isAllowedLoopbackOriginHeader('http://127.0.0.1:9999')).toBe(false);
    expect(isAllowedLoopbackOriginHeader('http://[::1]:5173')).toBe(false);
    expect(isAllowedLoopbackOriginHeader('file:///tmp/evil.html')).toBe(false);
    expect(isAllowedLoopbackOriginHeader('null')).toBe(false);
    expect(isAllowedLoopbackOriginHeader(['http://127.0.0.1:18998', 'http://localhost:3000'])).toBe(false);

    // Electron renderer scheme and absent Origin remain allowed
    expect(isAllowedLoopbackOriginHeader('rokbot-app://app')).toBe(true);
    expect(isAllowedLoopbackOriginHeader(undefined)).toBe(true);

    // Parameterized allowedPort accepts only that exact loopback port
    expect(isAllowedLoopbackOriginHeader('http://127.0.0.1:18998', { allowedPort: 18998 })).toBe(true);
    expect(isAllowedLoopbackOriginHeader('http://localhost:18998', { allowedPort: 18998 })).toBe(true);
    expect(isAllowedLoopbackOriginHeader('http://[::1]:18998', { allowedPort: 18998 })).toBe(true);
    expect(isAllowedLoopbackOriginHeader('http://localhost:3000', { allowedPort: 18998 })).toBe(false);
    expect(isAllowedLoopbackOriginHeader('http://127.0.0.1:9999', { allowedPort: 18998 })).toBe(false);
    expect(isAllowedLoopbackOriginHeader('https://127.0.0.1:18998', { allowedPort: 18998 })).toBe(false);

    // Explicit expectedOrigins allows configured Desktop dev origin only
    expect(
      isAllowedLoopbackOriginHeader('http://127.0.0.1:5173', {
        allowedPort: 18998,
        expectedOrigins: ['http://127.0.0.1:5173'],
      }),
    ).toBe(true);
    expect(
      isAllowedLoopbackOriginHeader('http://localhost:3000', {
        allowedPort: 18998,
        expectedOrigins: ['http://127.0.0.1:5173'],
      }),
    ).toBe(false);
  });

  it('EmbeddedWorkbenchHttpServer blocks cross-port loopback Origins on mutating HTTP & WS and blocks bodyless/non-JSON mutating requests', async () => {
    const dataDir = await makeTempDir('rokbot-w26d-wb-data-');
    const projDir = await makeTempDir('rokbot-w26d-wb-proj-');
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
    const thread = await service.createThread({ projectId: proj.id, title: 'W26D Thread' });

    // Cross-port loopback Origins rejected (403) on BOTH mutating HTTP and WS upgrade
    for (const badOrigin of ['http://localhost:3000', 'http://127.0.0.1:9999', 'http://[::1]:5173']) {
      expect(
        (
          await rawHttpRequest({
            port,
            method: 'POST',
            path: `/api/threads/${encodeURIComponent(thread.id)}/interrupt`,
            headers: { Origin: badOrigin, 'Content-Type': 'application/json' },
            body: '{}',
          })
        ).status,
      ).toBe(403);
      expect(
        await rawWsUpgradeStatus({
          port,
          path: `/api/terminal?threadId=${encodeURIComponent(thread.id)}`,
          headers: { Origin: badOrigin },
        }),
      ).toBe(403);
    }

    // Bodyless POST (no Content-Type), text/plain POST, and bodyless DELETE rejected (415) even from own origin
    const authHdr = { 'x-rokbot-local-token': srv.authToken };
    expect(
      (
        await rawHttpRequest({
          port,
          method: 'POST',
          path: `/api/threads/${encodeURIComponent(thread.id)}/interrupt`,
          headers: { ...authHdr, Origin: `http://127.0.0.1:${port}` },
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await rawHttpRequest({
          port,
          method: 'POST',
          path: `/api/threads/${encodeURIComponent(thread.id)}/interrupt`,
          headers: { ...authHdr, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'text/plain' },
          body: '{}',
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await rawHttpRequest({
          port,
          method: 'DELETE',
          path: `/api/threads/${encodeURIComponent(thread.id)}`,
          headers: { ...authHdr, Origin: `http://127.0.0.1:${port}` },
        })
      ).status,
    ).toBe(415);

    // Matching own listening origin + valid JSON POST & WS succeed
    expect(
      (
        await rawHttpRequest({
          port,
          method: 'POST',
          path: `/api/threads/${encodeURIComponent(thread.id)}/interrupt`,
          headers: { ...authHdr, Origin: `http://localhost:${port}`, 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(200);
    expect(
      await rawWsUpgradeStatus({
        port,
        path: `/api/terminal?threadId=${encodeURIComponent(thread.id)}`,
        headers: { ...authHdr, Origin: `http://127.0.0.1:${port}` },
      }),
    ).toBe(101);
  });

  it('DesktopAgyEmbeddedProxy blocks cross-port loopback Origins on HTTP/WS and blocks bodyless or text/plain mutating requests', async () => {
    const daemonDir = await makeTempDir('rokbot-w26d-agy-daemon-');
    const brainDir = await makeTempDir('rokbot-w26d-agy-brain-');

    const hubSeen: Array<{ method?: string; url?: string; origin?: string; csrf?: string }> = [];
    const mockHub = http.createServer((req, res) => {
      hubSeen.push({
        method: req.method,
        url: req.url,
        origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
        csrf: typeof req.headers['x-codeium-csrf-token'] === 'string' ? req.headers['x-codeium-csrf-token'] : undefined,
      });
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
      path.join(daemonDir, 'hub_w26d.json'),
      JSON.stringify({ pid: process.pid, httpPort: hubPort, csrfToken: 'tok-w26d' }),
    );

    const proxy = new DesktopAgyEmbeddedProxy({ daemonDir, brainDir, verifyDesktopProcess: false });
    cleanups.push(() => proxy.stop());
    await proxy.start();
    const port = proxy.port;

    // Cross-port loopback Origins rejected (403) on /__agy_caffeinate, Hub HTTP routes, and WS upgrade
    for (const badOrigin of ['http://localhost:3000', 'http://127.0.0.1:9999']) {
      expect(
        (
          await rawHttpRequest({
            port,
            method: 'POST',
            path: '/__agy_caffeinate',
            headers: { Origin: badOrigin, 'Content-Type': 'application/json' },
            body: '{"enabled":false}',
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await rawHttpRequest({
            port,
            method: 'POST',
            path: '/rpc/SendMessage',
            headers: { Origin: badOrigin, 'Content-Type': 'application/json' },
            body: '{}',
          })
        ).status,
      ).toBe(403);
      expect(
        await rawWsUpgradeStatus({
          port,
          path: '/ws',
          headers: { Origin: badOrigin },
        }),
      ).toBe(403);
    }

    // Bodyless POST (no Content-Type) and text/plain POST rejected (415) on /__agy_caffeinate, /__agy_push/test, and Hub RPC
    const authHdr = { 'x-rokbot-local-token': proxy.authToken };
    for (const mutPath of ['/__agy_caffeinate', '/__agy_push/test', '/rpc/SendMessage']) {
      expect(
        (
          await rawHttpRequest({
            port,
            method: 'POST',
            path: mutPath,
            headers: { ...authHdr, Origin: `http://127.0.0.1:${port}` },
          })
        ).status,
      ).toBe(415);
      expect(
        (
          await rawHttpRequest({
            port,
            method: 'POST',
            path: mutPath,
            headers: { ...authHdr, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'text/plain' },
            body: '{"enabled":false}',
          })
        ).status,
      ).toBe(415);
    }

    // Nothing reached the upstream Hub from rejected requests
    expect(hubSeen).toHaveLength(0);

    // Matching own listening origin + valid JSON POST & WS succeed cleanly
    expect(
      (
        await rawHttpRequest({
          port,
          method: 'POST',
          path: '/__agy_caffeinate',
          headers: { ...authHdr, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
          body: '{"enabled":false}',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await rawHttpRequest({
          port,
          method: 'POST',
          path: '/__agy_push/test',
          headers: { ...authHdr, Origin: `http://localhost:${port}`, 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await rawHttpRequest({
          port,
          method: 'POST',
          path: '/rpc/SendMessage',
          headers: { ...authHdr, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
          body: '{"hello":"world"}',
        })
      ).status,
    ).toBe(200);
    expect(hubSeen).toEqual([
      {
        method: 'POST',
        url: '/rpc/SendMessage',
        origin: `http://127.0.0.1:${hubPort}`,
        csrf: 'tok-w26d',
      },
    ]);
    expect(
      await rawWsUpgradeStatus({
        port,
        path: '/ws',
        headers: { ...authHdr, Origin: `http://127.0.0.1:${port}` },
      }),
    ).toBe(101);
  });

  it('respects configured Desktop Vite dev origin (ROKBOT_WEB_URL) while still rejecting unrelated ports', async () => {
    process.env.ROKBOT_WEB_URL = 'http://127.0.0.1:5173';

    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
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

    const authHdr = { 'x-rokbot-local-token': proxy.authToken };
    expect(
      (
        await rawHttpRequest({
          port: proxy.port,
          path: '/plugins/agy-remote/',
          headers: { ...authHdr, Origin: 'http://127.0.0.1:5173' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await rawHttpRequest({
          port: proxy.port,
          path: '/plugins/agy-remote/',
          headers: { ...authHdr, Origin: 'http://localhost:3000' },
        })
      ).status,
    ).toBe(403);
  });
});
