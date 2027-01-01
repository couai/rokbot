import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import vm from 'node:vm';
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
import { buildWorkbenchUiHtml } from '../src/main/coding-workbench/workbench-ui-html.js';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { CuaDriver, createNullSafeAdapter } from '../src/main/cua-driver.js';
import { HostBridge } from '../src/main/host-bridge.js';
import { HOST_APPROVAL_PREFIX, LegacyHostComputerBridge } from '../src/main/legacy-host-computer.js';
import { executeLocalCommand, SensitivePathError } from '../src/main/local-exec.js';
import { LocalPermissionStore } from '../src/main/local-permissions.js';
import { forwardTunnelHttpRequest } from '../src/main/raw-ws.js';
import {
  LOCAL_PROXY_BOOTSTRAP_PARAM,
  LOCAL_PROXY_COOKIE_NAME,
  LOCAL_PROXY_TOKEN_HEADER,
  StableLoopbackProxy,
} from '../src/main/stable-loopback-proxy.js';

const execFileAsync = promisify(execFile);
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

function waitFor(predicate: () => boolean, timeoutMs = 4000, label = 'waitFor'): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start >= timeoutMs) return reject(new Error(`${label} timed out`));
      setTimeout(tick, 15);
    };
    tick();
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
  }
});

describe('Wave 39C Desktop Security Fixes', () => {
  it('P0 #1: enforces per-process auth on DesktopAgyEmbeddedProxy, EmbeddedWorkbenchHttpServer, and StableLoopbackProxy, blocks /__lan/ pivots, and supports bootstrap cookies + tunnels', async () => {
    const daemonDir = await makeTempDir('w39-daemon-');
    const brainDir = await makeTempDir('w39-brain-');
    const wbDataDir = await makeTempDir('w39-wb-data-');
    const wbProjDir = await makeTempDir('w39-wb-proj-');
    const stateDir = await makeTempDir('w39-state-');

    const convId = crypto.randomUUID();
    await fs.mkdir(path.join(brainDir, convId), { recursive: true });
    await fs.writeFile(path.join(brainDir, convId, 'note.html'), '<script>alert(1)</script>', 'utf8');
    await fs.writeFile(path.join(brainDir, convId, 'pic.svg'), '<svg onload="alert(1)"/>', 'utf8');

    const seenHubHeaders: Array<http.IncomingHttpHeaders> = [];
    const mockHub = http.createServer((req, res) => {
      seenHubHeaders.push(req.headers);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><head></head><body>{"csrfToken":"OLD"}</body></html>');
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
      path.join(daemonDir, 'hub_w39.json'),
      JSON.stringify({ pid: process.pid, httpPort: hubPort, csrfToken: 'SECRET_HUB_CSRF' }),
    );

    const seenLanWsOrigins: Array<string | undefined> = [];
    const lanTarget = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, hasLocalTok: Boolean(req.headers[LOCAL_PROXY_TOKEN_HEADER]) }));
    });
    lanTarget.on('upgrade', (req, sock) => {
      seenLanWsOrigins.push(req.headers.origin);
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      sock.destroy();
    });
    await new Promise<void>((r) => lanTarget.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => lanTarget.close(() => r())));
    const lanPort = (lanTarget.address() as { port: number }).port;

    const wbService = new CodingWorkbenchService(wbDataDir, () => {});
    const wbRemote = new DesktopCodingWorkbenchRemoteService({
      service: wbService,
      machineId: 'm-wb',
      preferredPort: 0,
      getAccount: async () => null,
    });
    cleanups.push(async () => {
      await wbRemote.stop();
      wbService.dispose();
    });
    await wbRemote.server.start();
    const wbPort = wbRemote.server.port;
    const proj = await wbService.addProject(wbProjDir);
    const thread = await wbService.createThread({ projectId: proj.id, title: 'W39 Thread' });

    const agyRemote = new DesktopAgyRemoteService({
      stateDir,
      machineId: 'm-agy',
      daemonDir,
      brainDir,
      verifyDesktopProcess: false,
      tailcatBinaryPath: path.join(stateDir, 'missing-tailcat'),
      getBlockedLanPorts: () => new Set([wbPort]),
      getAccount: async () => null,
    });
    cleanups.push(() => agyRemote.stop());
    await agyRemote.proxy.start();
    const agyPort = agyRemote.proxy.port;

    const stableUpstreamHeaders: Array<http.IncomingHttpHeaders> = [];
    const stableUp = http.createServer((req, res) => {
      stableUpstreamHeaders.push(req.headers);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('stable-ok');
    });
    await new Promise<void>((r) => stableUp.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => stableUp.close(() => r())));
    const stableProxy = new StableLoopbackProxy({
      preferredPort: 0,
      resolveUpstream: async () => `http://127.0.0.1:${(stableUp.address() as { port: number }).port}`,
    });
    cleanups.push(() => stableProxy.stop());
    await stableProxy.start();

    // 1. Unauthenticated requests rejected with 401 and hub CSRF never leaked
    expect((await rawHttpRequest({ port: agyPort, path: '/' })).status).toBe(401);
    expect((await rawHttpRequest({ port: agyPort, path: '/__agy_health' })).status).toBe(401);
    expect((await rawHttpRequest({ port: agyPort, path: `/__lan/127.0.0.1:${lanPort}/` })).status).toBe(401);
    expect((await rawHttpRequest({ port: agyPort, path: `/__agy_brain/${convId}/note.html` })).status).toBe(401);
    expect(await rawWsUpgradeStatus({ port: agyPort, path: '/ws' })).toBe(401);
    expect(seenHubHeaders).toHaveLength(0);

    expect((await rawHttpRequest({ port: wbPort, path: '/' })).status).toBe(401);
    expect((await rawHttpRequest({ port: wbPort, path: '/api/snapshot' })).status).toBe(401);
    expect(
      (
        await rawHttpRequest({
          port: wbPort,
          method: 'POST',
          path: `/api/threads/${encodeURIComponent(thread.id)}/command`,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ command: 'echo PWNED' }),
        })
      ).status,
    ).toBe(401);
    expect(await rawWsUpgradeStatus({ port: wbPort, path: `/api/terminal?threadId=${encodeURIComponent(thread.id)}` })).toBe(401);
    expect((await rawHttpRequest({ port: stableProxy.port, path: '/plugins/agy-remote/' })).status).toBe(401);
    expect(await rawWsUpgradeStatus({ port: stableProxy.port, path: '/plugins/agy-remote/ws' })).toBe(401);

    // 2. Bootstrap token sets HttpOnly SameSite=Lax cookie & allows subsequent HTTP + WS while stripping local tokens upstream
    const agyNonce = agyRemote.proxy.issueBootstrapNonce();
    const bootRes = await rawHttpRequest({
      port: agyPort,
      path: `/?${LOCAL_PROXY_BOOTSTRAP_PARAM}=${encodeURIComponent(agyNonce)}`,
    });
    expect(bootRes.status).toBe(302);
    expect(bootRes.headers.location).toBe('/');
    const setCookie = String(bootRes.headers['set-cookie']?.[0] ?? '');
    expect(setCookie).toContain(`${LOCAL_PROXY_COOKIE_NAME}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    const cookiePair = setCookie.split(';', 1)[0]!;

    const authedHtml = await rawHttpRequest({ port: agyPort, path: '/', headers: { Cookie: cookiePair } });
    expect(authedHtml.status).toBe(200);
    expect(authedHtml.body).toContain('"csrfToken":"SECRET_HUB_CSRF"');
    expect(seenHubHeaders[0]?.[LOCAL_PROXY_TOKEN_HEADER]).toBeUndefined();
    expect(String(seenHubHeaders[0]?.cookie ?? '')).not.toContain(LOCAL_PROXY_COOKIE_NAME);
    expect(await rawWsUpgradeStatus({ port: agyPort, path: '/ws', headers: { Cookie: cookiePair } })).toBe(101);

    // 3. /__lan/ blocks pivots to RokBot/Hub ports even when authenticated, and strips Origin on WS upgrade to allowed LAN targets
    for (const blockedPort of [agyPort, hubPort, wbPort, 18996, 18997, 18998]) {
      expect(
        (
          await rawHttpRequest({
            port: agyPort,
            path: `/__lan/127.0.0.1:${blockedPort}/`,
            headers: { [LOCAL_PROXY_TOKEN_HEADER]: agyRemote.proxy.authToken },
          })
        ).status,
      ).toBe(403);
      expect(
        await rawWsUpgradeStatus({
          port: agyPort,
          path: `/__lan/localhost:${blockedPort}/ws`,
          headers: { [LOCAL_PROXY_TOKEN_HEADER]: agyRemote.proxy.authToken },
        }),
      ).toBe(403);
    }
    const lanOk = await rawHttpRequest({
      port: agyPort,
      path: `/__lan/127.0.0.1:${lanPort}/`,
      headers: { [LOCAL_PROXY_TOKEN_HEADER]: agyRemote.proxy.authToken },
    });
    expect(lanOk.status).toBe(200);
    expect(JSON.parse(lanOk.body)).toEqual({ ok: true, hasLocalTok: false });
    expect(
      await rawWsUpgradeStatus({
        port: agyPort,
        path: `/__lan/127.0.0.1:${lanPort}/ws`,
        headers: {
          [LOCAL_PROXY_TOKEN_HEADER]: agyRemote.proxy.authToken,
          Origin: `http://127.0.0.1:${agyPort}`,
        },
      }),
    ).toBe(101);
    expect(seenLanWsOrigins[0]).toBeUndefined();

    // 4. /__agy_brain/ adds CSP sandbox, nosniff, and attachment disposition on .html / .svg
    const brainHtml = await rawHttpRequest({
      port: agyPort,
      path: `/__agy_brain/${convId}/note.html`,
      headers: { [LOCAL_PROXY_TOKEN_HEADER]: agyRemote.proxy.authToken },
    });
    expect(brainHtml.status).toBe(200);
    expect(brainHtml.headers['content-security-policy']).toBe("sandbox; default-src 'none'");
    expect(brainHtml.headers['x-content-type-options']).toBe('nosniff');
    expect(brainHtml.headers['content-disposition']).toMatch(/^attachment;/);

    const brainSvg = await rawHttpRequest({
      port: agyPort,
      path: `/__agy_brain/${convId}/pic.svg`,
      headers: { [LOCAL_PROXY_TOKEN_HEADER]: agyRemote.proxy.authToken },
    });
    expect(brainSvg.status).toBe(200);
    expect(brainSvg.headers['content-disposition']).toMatch(/^attachment;/);

    // 5. StableLoopbackProxy strips local token & preserves Host Authorization header
    const stableRes = await rawHttpRequest({
      port: stableProxy.port,
      path: '/plugins/agy-remote/api',
      headers: {
        [LOCAL_PROXY_TOKEN_HEADER]: stableProxy.authToken,
        Authorization: 'Bearer HOST_UPSTREAM_TOKEN',
        Cookie: `${LOCAL_PROXY_COOKIE_NAME}=x; host_sid=y`,
      },
    });
    expect(stableRes.status).toBe(200);
    expect(stableUpstreamHeaders[0]?.[LOCAL_PROXY_TOKEN_HEADER]).toBeUndefined();
    expect(stableUpstreamHeaders[0]?.authorization).toBe('Bearer HOST_UPSTREAM_TOKEN');
    expect(stableUpstreamHeaders[0]?.cookie).toBe('host_sid=y');

    // 6. Authenticated tunnel calls on DesktopCodingWorkbenchRemoteService succeed
    const wbFrames: Array<Record<string, unknown>> = [];
    (wbRemote as unknown as { sendFrame: (f: Record<string, unknown>) => void }).sendFrame = (f) => wbFrames.push(f);
    (wbRemote as unknown as { handleTunnelFrame: (m: Record<string, unknown>) => void }).handleTunnelFrame({
      type: 'http_req',
      reqId: 'wb-tun-1',
      method: 'GET',
      path: '/api/snapshot',
    });
    await waitFor(() => wbFrames.some((f) => f.type === 'http_res_end' && f.reqId === 'wb-tun-1'));
    expect(wbFrames.find((f) => f.type === 'http_res_start' && f.reqId === 'wb-tun-1')?.status).toBe(200);
  });

  it('P1: agy-remote HTML proxy cap, handleUpgrade peer close, early ws_close cleanup, and duplicate reqId handling', async () => {
    const daemonDir = await makeTempDir('w39-html-daemon-');
    const stateDir = await makeTempDir('w39-html-state-');
    const bigHtml = `<html><head></head><body>${'A'.repeat(17 * 1024 * 1024)}</body></html>`;
    const mockHub = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.write(bigHtml.slice(0, 9 * 1024 * 1024));
      res.end(bigHtml.slice(9 * 1024 * 1024));
    });
    let backendClosed = false;
    const hubSockets = new Set<import('node:stream').Duplex>();
    mockHub.on('upgrade', (req, sock) => {
      hubSockets.add(sock);
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      sock.resume();
      sock.on('end', () => sock.end());
      sock.on('error', () => {});
      sock.on('close', () => {
        hubSockets.delete(sock);
        backendClosed = true;
      });
    });
    await new Promise<void>((r) => mockHub.listen(0, '127.0.0.1', r));
    cleanups.push(() => {
      for (const s of hubSockets) s.destroy();
      mockHub.closeAllConnections?.();
      return new Promise<void>((r) => mockHub.close(() => r()));
    });
    const hubPort = (mockHub.address() as { port: number }).port;
    await fs.writeFile(
      path.join(daemonDir, 'hub_cap.json'),
      JSON.stringify({ pid: process.pid, httpPort: hubPort, csrfToken: 'tok' }),
    );

    const proxy = new DesktopAgyEmbeddedProxy({ daemonDir, verifyDesktopProcess: false });
    cleanups.push(() => proxy.stop());
    await proxy.start();

    // 1. Oversized HTML falls back to streaming instead of unbounded buffering
    const bigRes = await new Promise<{ status: number; length: number }>((resolve, reject) => {
      http
        .get(
          `http://127.0.0.1:${proxy.port}/`,
          { headers: { [LOCAL_PROXY_TOKEN_HEADER]: proxy.authToken } },
          (res) => {
            let length = 0;
            res.on('data', (c: Buffer) => {
              length += c.length;
            });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, length }));
          },
        )
        .on('error', reject);
    });
    expect(bigRes.status).toBe(200);
    expect(bigRes.length).toBe(Buffer.byteLength(bigHtml, 'utf8'));

    // 2. handleUpgrade closes backend socket when client closes
    await new Promise<void>((resolve, reject) => {
      const sock = net.connect(proxy.port, '127.0.0.1', () => {
        sock.write(
          `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${LOCAL_PROXY_TOKEN_HEADER}: ${proxy.authToken}\r\n\r\n`,
        );
      });
      sock.once('data', () => {
        sock.destroy();
        resolve();
      });
      sock.on('error', reject);
    });
    await waitFor(() => backendClosed, 4000, 'backendClosed');

    // 3. Early ws_close aborts pending WS without leaking into activeLocalWs
    let stalledConnections = 0;
    const stallServer = http.createServer();
    const stallSockets = new Set<import('node:stream').Duplex>();
    stallServer.on('upgrade', (_req, sock) => {
      stalledConnections += 1;
      stallSockets.add(sock);
      sock.on('close', () => stallSockets.delete(sock));
      sock.on('error', () => {});
      // Never send 101 so WS stays connecting
    });
    await new Promise<void>((r) => stallServer.listen(0, '127.0.0.1', r));
    cleanups.push(() => {
      for (const s of stallSockets) s.destroy();
      stallServer.closeAllConnections?.();
      return new Promise<void>((r) => stallServer.close(() => r()));
    });

    const svc = new DesktopAgyRemoteService({
      stateDir,
      machineId: 'm-early',
      daemonDir,
      verifyDesktopProcess: false,
      tailcatBinaryPath: path.join(stateDir, 'missing'),
      getAccount: async () => null,
    });
    cleanups.push(() => svc.stop());
    const sent: Array<Record<string, unknown>> = [];
    (svc as unknown as { sendFrame: (f: Record<string, unknown>) => void }).sendFrame = (f) => sent.push(f);
    (svc.proxy as unknown as { actualPort: number }).actualPort = (stallServer.address() as { port: number }).port;
    const handle = (svc as unknown as { handleTunnelFrame: (m: Record<string, unknown>) => void }).handleTunnelFrame.bind(svc);
    handle({ type: 'ws_open', wsId: 'early-1', path: '/ws' });
    await waitFor(() => stalledConnections === 1, 4000, 'stalledConnections');
    handle({ type: 'ws_close', wsId: 'early-1', code: 1000, reason: 'cancelled' });
    await new Promise((r) => setTimeout(r, 50));
    expect((svc as unknown as { activeLocalWs: Map<string, unknown> }).activeLocalWs.size).toBe(0);
    expect((svc as unknown as { pendingLocalWs: Map<string, unknown> }).pendingLocalWs.size).toBe(0);
    expect(sent.some((f) => f.type === 'ws_open' && f.wsId === 'early-1')).toBe(false);

    // 4. Duplicate reqId destroys prior pReq
    let seenServerReqs = 0;
    let destroyedCount = 0;
    const slowSrv = http.createServer((_req, res) => {
      seenServerReqs += 1;
      res.on('close', () => {
        if (!res.writableEnded) destroyedCount += 1;
      });
    });
    await new Promise<void>((r) => slowSrv.listen(0, '127.0.0.1', r));
    cleanups.push(() => {
      slowSrv.closeAllConnections?.();
      return new Promise<void>((r) => slowSrv.close(() => r()));
    });
    const slowPort = (slowSrv.address() as { port: number }).port;
    const activeHttpReqs = new Map<string, http.ClientRequest>();
    const reqFrames: Array<Record<string, unknown>> = [];
    forwardTunnelHttpRequest({
      msg: { reqId: 'dup-1', method: 'GET', path: '/a' },
      port: slowPort,
      offlineError: 'offline',
      activeHttpReqs,
      sendFrame: (f) => reqFrames.push(f),
    });
    const firstReq = activeHttpReqs.get('dup-1');
    expect(firstReq).toBeDefined();
    await waitFor(() => seenServerReqs === 1, 4000, 'seenServerReqs');
    forwardTunnelHttpRequest({
      msg: { reqId: 'dup-1', method: 'GET', path: '/b' },
      port: slowPort,
      offlineError: 'offline',
      activeHttpReqs,
      sendFrame: (f) => reqFrames.push(f),
    });
    expect(firstReq?.destroyed).toBe(true);
    expect(activeHttpReqs.get('dup-1')).not.toBe(firstReq);
    await waitFor(() => destroyedCount >= 1, 4000, 'destroyedCount');
    activeHttpReqs.get('dup-1')?.destroy();
  });

  it('P0 #2: LegacyHostComputerBridge confines read/ls/grep/write/delete, catches dangling symlinks, and enforces shell safety', async () => {
    const tmpDir = await makeTempDir('w39-legacy-');
    const userDataDir = path.join(tmpDir, 'userdata');
    const localRoot = path.join(userDataDir, 'local-exec', 'workspace');
    const outsideDir = path.join(tmpDir, 'outside');
    const fakeHome = os.homedir();
    await fs.mkdir(userDataDir, { recursive: true });
    await fs.mkdir(localRoot, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(localRoot, 'in.txt'), 'inside-ok', 'utf8');
    await fs.writeFile(path.join(outsideDir, 'out.txt'), 'outside-secret', 'utf8');
    await fs.writeFile(path.join(userDataDir, 'accounts.json'), 'token-secret', 'utf8');

    // Dangling symlink inside workspace pointing to non-existent key inside ~/.ssh, and symlink pointing to userDataDir/accounts.json
    const sshDangling = path.join(localRoot, 'dangling-ssh-key');
    await fs.symlink(path.join(fakeHome, '.ssh', 'nonexistent_w39_key'), sshDangling);
    const outsideLink = path.join(localRoot, 'outside-link');
    await fs.symlink(outsideDir, outsideLink);

    const execFrames: Array<Record<string, unknown>> = [];
    const hostSrv = http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url?.startsWith('/local-exec/requests')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ kind: 'welcome', providerId: 'p-w39' })}\n\n`);
        (hostSrv as unknown as { execRes?: http.ServerResponse }).execRes = res;
        return;
      }
      if (req.method === 'POST' && req.url === '/local-exec/responses') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { frames?: Array<Record<string, unknown>> };
        for (const f of body.frames ?? []) execFrames.push(f);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => hostSrv.listen(0, '127.0.0.1', r));
    cleanups.push(() => {
      hostSrv.closeAllConnections?.();
      return new Promise<void>((r) => hostSrv.close(() => r()));
    });
    const port = (hostSrv.address() as { port: number }).port;

    const cipher: SafeCipher = {
      isEncryptionAvailable: () => false,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    };
    const store = new CredentialStore({ filePath: path.join(userDataDir, 'cred.json'), cipher, allowUnencryptedFallback: true });
    await store.upsertAccount({
      gatewayUrl: `http://127.0.0.1:${port}`,
      deviceId: 'd1',
      clientDeviceId: 'c1',
      token: 'T'.repeat(43),
      label: 'Test',
      makeActive: true,
    });
    const permStore = new LocalPermissionStore({ baseDir: path.join(userDataDir, 'perms'), defaultPermission: 'ask' });
    await permStore.load();
    const driver = new CuaDriver({ platform: 'darwin', adapter: createNullSafeAdapter('darwin'), permissionStore: permStore });
    const hostBridge = new HostBridge({ store, platform: 'darwin', clientDeviceId: 'c1' });

    const bridge = new LegacyHostComputerBridge({
      driver,
      hostBridge,
      permissionStore: permStore,
      userDataDir,
      localRoot,
      platform: 'darwin',
    });
    cleanups.push(async () => bridge.stop());
    bridge.start();

    await waitFor(() => execFrames.some((f) => f.kind === 'hello'));
    const sendExec = (frame: Record<string, unknown>) => {
      (hostSrv as unknown as { execRes?: http.ServerResponse }).execRes?.write(`data: ${JSON.stringify(frame)}\n\n`);
    };
    const waitClose = async (requestId: string) => {
      await waitFor(() =>
        execFrames.some(
          (f) =>
            f.requestId === requestId &&
            f.kind === 'control' &&
            Boolean(
              (f.message as { streamClose?: unknown; throw?: unknown } | undefined)?.streamClose ||
                (f.message as { streamClose?: unknown; throw?: unknown } | undefined)?.throw,
            ),
        ),
      );
      return execFrames.filter((f) => f.requestId === requestId);
    };

    // 1. Inside-workspace read works in ask mode; outside-workspace read/ls/grep require approval
    sendExec({ kind: 'exec', requestId: 'r-in', serverMessage: { id: 1, readArgs: { path: path.join(localRoot, 'in.txt') } } });
    const rIn = await waitClose('r-in');
    expect((rIn[0]?.message as { readResult?: { success?: { content?: string } } })?.readResult?.success?.content).toBe('inside-ok');

    sendExec({ kind: 'exec', requestId: 'r-out-ask', serverMessage: { id: 2, readArgs: { path: path.join(outsideDir, 'out.txt') } } });
    const rOutAsk = await waitClose('r-out-ask');
    expect((rOutAsk[0]?.message as { readResult?: { rejected?: { reason?: string } } })?.readResult?.rejected?.reason).toMatch(/approval/i);

    sendExec({ kind: 'exec', requestId: 'ls-out-ask', serverMessage: { id: 3, lsArgs: { path: outsideDir } } });
    const lsOutAsk = await waitClose('ls-out-ask');
    expect((lsOutAsk[0]?.message as { lsResult?: { rejected?: { reason?: string } } })?.lsResult?.rejected?.reason).toMatch(/approval/i);

    sendExec({ kind: 'exec', requestId: 'gr-out-ask', serverMessage: { id: 4, grepArgs: { path: outsideDir, pattern: 'secret' } } });
    const grOutAsk = await waitClose('gr-out-ask');
    expect((grOutAsk[0]?.message as { grepResult?: { error?: { error?: string } } })?.grepResult?.error?.error).toMatch(/approval/i);

    // Explicit approval token permits reading outside workspace (non-sensitive), while symlink inside workspace to outsideDir is NOT followed by grep
    sendExec({
      kind: 'exec',
      requestId: 'r-out-ok',
      approvalId: `${HOST_APPROVAL_PREFIX}read-out-1`,
      serverMessage: { id: 5, readArgs: { path: path.join(outsideDir, 'out.txt') } },
    });
    const rOutOk = await waitClose('r-out-ok');
    expect((rOutOk[0]?.message as { readResult?: { success?: { content?: string } } })?.readResult?.success?.content).toBe('outside-secret');

    sendExec({ kind: 'exec', requestId: 'gr-sym', serverMessage: { id: 6, grepArgs: { path: localRoot, pattern: 'outside-secret' } } });
    const grSym = await waitClose('gr-sym');
    const matches = (grSym[0]?.message as {
      grepResult?: { success?: { workspaceResults?: Record<string, { content?: { matches?: unknown[] } }> } };
    })?.grepResult?.success?.workspaceResults?.[localRoot]?.content?.matches;
    expect(matches).toEqual([]);

    // 2. Dangling symlink to ~/.ssh/nonexistent_w39_key is rejected by realpathNearest
    sendExec({ kind: 'exec', requestId: 'r-dangle', serverMessage: { id: 7, readArgs: { path: sshDangling } } });
    const rDangle = await waitClose('r-dangle');
    expect((rDangle[0]?.message as { readResult?: { rejected?: { reason?: string } } })?.readResult?.rejected?.reason).toMatch(/sensitive/i);

    // 3. Even in permission=always mode, writeArgs with confineToWorkspace:false and deleteArgs cannot escape workspace
    await permStore.setPermission('always');
    sendExec({
      kind: 'exec',
      requestId: 'w-esc',
      serverMessage: { id: 8, writeArgs: { path: path.join(outsideDir, 'pwn.txt'), fileText: 'x', confineToWorkspace: false } },
    });
    const wEsc = await waitClose('w-esc');
    expect((wEsc[0]?.message as { writeResult?: { rejected?: { reason?: string } } })?.writeResult?.rejected?.reason).toMatch(/outside workspace|stay inside workspace/i);

    sendExec({
      kind: 'exec',
      requestId: 'd-esc',
      serverMessage: { id: 9, deleteArgs: { path: path.join(outsideDir, 'out.txt') } },
    });
    const dEsc = await waitClose('d-esc');
    expect((dEsc[0]?.message as { deleteResult?: { rejected?: { reason?: string } } })?.deleteResult?.rejected?.reason).toMatch(/outside workspace|stay inside workspace/i);
    expect(await fs.readFile(path.join(outsideDir, 'out.txt'), 'utf8')).toBe('outside-secret');

    // 4. Shell commands go through local-exec safety checks & sanitizeChildEnv
    sendExec({
      kind: 'exec',
      requestId: 'sh-glob',
      serverMessage: { id: 10, shellArgs: { command: 'cat ~/.s*h/id_rsa', workingDirectory: localRoot } },
    });
    const shGlob = await waitClose('sh-glob');
    expect((shGlob[0]?.message as { shellResult?: { rejected?: { reason?: string } } })?.shellResult?.rejected?.reason).toMatch(/protected|sensitive/i);

    sendExec({
      kind: 'exec',
      requestId: 'sh-dangle',
      serverMessage: { id: 11, shellArgs: { command: 'cat ./dangling-ssh-key', workingDirectory: localRoot } },
    });
    const shDangle = await waitClose('sh-dangle');
    expect((shDangle[0]?.message as { shellResult?: { rejected?: { reason?: string } } })?.shellResult?.rejected?.reason).toMatch(/sensitive|blocked/i);

    const prevNodeOpts = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = '--version';
    try {
      sendExec({
        kind: 'exec',
        requestId: 'sh-env',
        serverMessage: { id: 12, shellArgs: { command: 'echo "OPT=$NODE_OPTIONS"', workingDirectory: localRoot } },
      });
      const shEnv = await waitClose('sh-env');
      // Non-HOME env var or stripped NODE_OPTIONS: verify either blocked or sanitized
      const rejected = (shEnv[0]?.message as { shellResult?: { rejected?: unknown } })?.shellResult?.rejected;
      expect(rejected).toBeDefined();
    } finally {
      if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = prevNodeOpts;
    }
  });

  it('P1: local-exec blocks sensitive glob wildcards & non-inline interpreter flags without breaking benign commands', async () => {
    const dir = await makeTempDir('w39-lexec-');
    const fakeHome = path.join(dir, 'home');
    const fakeSsh = path.join(fakeHome, '.ssh');
    const workDir = path.join(dir, 'work');
    await fs.mkdir(fakeSsh, { recursive: true });
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(path.join(workDir, 'a.ts'), 'export const x = 1;\n', 'utf8');
    await fs.symlink(fakeSsh, path.join(workDir, 'ssh-alias'));

    const opts = { homeDir: fakeHome };
    for (const badGlob of [
      'cat ~/.s*h/id_rsa',
      'cat ~/.ss?/id_rsa',
      'cat ~/.[s]sh/id_rsa',
      'cat ~/.ssh/*',
      'cat /etc/sh*w',
      'cat *id_rsa*',
      'cat .e?v',
      'cat ssh-alias/*',
    ]) {
      await expect(executeLocalCommand({ command: 'sh', args: ['-c', badGlob], cwd: workDir }, opts)).rejects.toBeInstanceOf(
        SensitivePathError,
      );
    }

    // Benign glob in safe workdir continues to work
    const okGlob = await executeLocalCommand({ command: 'sh', args: ['-c', 'ls *.ts'], cwd: workDir }, opts);
    expect(okGlob.exitCode).toBe(0);
    expect(okGlob.stdout.trim()).toBe('a.ts');

    // Non-inline preload flags & glued inline flags
    for (const badArgs of [
      ['--import', 'data:text/javascript,console.log(1)'],
      ['--import=data:text/javascript;base64,Y29uc29sZS5sb2coMSk='],
      ['--require', path.join(fakeSsh, 'id_rsa')],
      ['-r', 'ssh-alias/config'],
      ['--loader=data:text/javascript,export default 1'],
      ['-erequire("fs").readFileSync(process.env.HOME+"/.s"+"sh/id_rsa")'],
    ]) {
      await expect(executeLocalCommand({ command: process.execPath, args: badArgs, cwd: workDir }, opts)).rejects.toBeInstanceOf(
        SensitivePathError,
      );
    }
    await expect(
      executeLocalCommand(
        { command: 'php', args: ['-r', 'readfile(getenv("HOME")."/.s"."sh/id_rsa");'], cwd: workDir },
        opts,
      ),
    ).rejects.toBeInstanceOf(SensitivePathError);
  });

  it('P1: host-bridge confirmAuthInvalid uses AbortController timeout so verifyingAuthAccountId never pins forever', async () => {
    const dir = await makeTempDir('w39-hb-timeout-');
    const cipher: SafeCipher = {
      isEncryptionAvailable: () => false,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    };
    const store = new CredentialStore({ filePath: path.join(dir, 'accounts.json'), cipher, allowUnencryptedFallback: true });
    const acc = await store.upsertAccount({
      gatewayUrl: 'https://host.example',
      deviceId: 'd1',
      clientDeviceId: 'c1',
      token: 'T'.repeat(43),
      label: 'Host',
      makeActive: true,
    });

    vi.useFakeTimers();
    try {
      let seenSignal: AbortSignal | undefined;
      const fetchMock = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
        seenSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }) as unknown as typeof fetch;

      const onAuthInvalid = vi.fn();
      const bridge = new HostBridge({
        store,
        platform: 'darwin',
        clientDeviceId: 'c1',
        fetchImpl: fetchMock,
        onAuthInvalid,
      });

      const p = (
        bridge as unknown as { confirmAuthInvalid: (id: string, base: string, tok: string) => Promise<void> }
      ).confirmAuthInvalid(acc.id, 'https://host.example', 'tok');

      expect(seenSignal).toBeDefined();
      expect((bridge as unknown as { verifyingAuthAccountId: string | null }).verifyingAuthAccountId).toBe(acc.id);
      await vi.advanceTimersByTimeAsync(10_500);
      await p;

      expect(seenSignal?.aborted).toBe(true);
      expect((bridge as unknown as { verifyingAuthAccountId: string | null }).verifyingAuthAccountId).toBeNull();
      expect(onAuthInvalid).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('P1: workbench-ui-html highlightLine does not corrupt &#39; entities with tk-num spans', () => {
    const html = buildWorkbenchUiHtml({ initialThreadId: 't1', defaultLang: 'en' });
    const m = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(m?.[1]).toBeTruthy();
    const scriptSource = m![1]!;
    expect(() => new Function(scriptSource)).not.toThrow();

    // Extract highlightLine + esc and evaluate in isolated VM
    const escMatch = /const esc = ([^\n]+);/.exec(scriptSource);
    const hlMatch = /(function highlightLine\(raw\)\{[\s\S]*?\n  \})/.exec(scriptSource);
    expect(escMatch?.[1]).toBeTruthy();
    expect(hlMatch?.[1]).toBeTruthy();

    const ctx = vm.createContext({});
    vm.runInContext(`const esc = ${escMatch![1]}; ${hlMatch![1]}; this.highlightLine = highlightLine;`, ctx);
    const highlightLine = ctx.highlightLine as (raw: string) => string;

    // Unmatched apostrophe + number + string with apostrophe must never turn &#39; into &#<span class="tk-num">39</span>;
    const out1 = highlightLine("const msg = \"don't\" + 'x + 42");
    expect(out1).not.toContain('tk-num">39<');
    expect(out1).toContain('&#39;');
    expect(out1).toContain('<span class="tk-kw">const</span>');
    expect(out1).toContain('<span class="tk-str">&quot;don&#39;t&quot;</span>');
    expect(out1).toContain('<span class="tk-num">42</span>');

    const out2 = highlightLine("it's 100% clean");
    expect(out2).toContain('&#39;');
    expect(out2).not.toContain('tk-num">39<');
    expect(out2).toContain('<span class="tk-num">100</span>');
  });

  it('P1: WorkbenchPtyManager tracks setsid ptyChildPid and cleanly kills detached PTY process tree without orphaning', async () => {
    const dir = await makeTempDir('w39-pty-');
    const mgr = new WorkbenchPtyManager();
    cleanups.push(() => mgr.dispose());

    let out = '';
    let exitCode: number | null | undefined;
    const handle = mgr.attach('thr-pty', dir, 80, 24, {
      onData: (c) => {
        out += c.toString('utf8');
      },
      onExit: (code) => {
        exitCode = code;
      },
    });
    handle.write(
      `trap "" TERM HUP; ${JSON.stringify(process.execPath)} -e 'process.on("SIGTERM",()=>{});console.log("PTY_CHILD:"+process.pid);setInterval(()=>{},1000)'\r`,
    );

    let childPid = 0;
    await waitFor(() => {
      const m = /PTY_CHILD:(\d+)/.exec(out);
      if (m?.[1]) {
        childPid = Number(m[1]);
        return true;
      }
      return false;
    });
    const sessionMap = (mgr as unknown as { sessions: Map<string, { ptyChildPid: number | null }> }).sessions;
    expect(sessionMap.get('thr-pty')?.ptyChildPid).toBeGreaterThan(0);

    handle.kill();
    await waitFor(() => exitCode !== undefined, 4500);
    await waitFor(() => {
      try {
        process.kill(childPid, 0);
        return false;
      } catch {
        return true;
      }
    }, 1000);
    // Keep unused import satisfied
    expect(typeof execFileAsync).toBe('function');
  });
});
