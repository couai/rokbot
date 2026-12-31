import { spawn, type ChildProcess } from 'node:child_process';
import crypto, { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxdClient, BoxdError, BoxManager } from '../src/box/client.js';
import { InstaboxClient, onboardInstabox, renderNativeInstaboxBootstrapScript } from '../src/box/instabox.js';
import { fetchUpstreamImageDigest } from '../src/box/updater/registry.js';
import * as passwords from '../src/auth/passwords.js';
import { PushDispatcher } from '../src/notifications/push.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { deleteAgents } from '../src/server/rpc/agents.js';
import {
  removeSharedBrowserStoreForAgent,
  syncSharedBrowserOnHost,
} from '../src/server/shared-browser-sync.js';
import { proxyVncAsset } from '../src/server/vnc/http.js';
import { proxyVncWebSocket } from '../src/server/vnc/websocket.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

async function bootHost(opts: { boxMode?: 'none' | 'host' | 'local' | 'remote'; boxExecUrl?: string } = {}) {
  const tmpDir = mkTmpDir('rokbot-w40-');
  const server: HostServer = createHostServer({
    dataDir: tmpDir,
    port: 0,
    forceDemoLlm: true,
    boxMode: opts.boxMode ?? 'none',
    ...(opts.boxExecUrl ? { boxExecUrl: opts.boxExecUrl, boxWindowUrl: opts.boxExecUrl } : {}),
  });
  server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
  await server.start(false);
  cleanups.push(() => server.stop());

  const adminPair = await server.auth.loginAsync(
    { username: 'admin', password: 'admin-password-123', platform: 'desktop', deviceName: 'AdminDesktop' },
    server.url,
  );
  const memberUser = server.auth.createUser({
    username: 'member1',
    displayName: 'Member One',
    password: 'member-password-123',
    role: 'member',
  });
  const memberDev1 = await server.auth.loginAsync(
    { username: 'member1', password: 'member-password-123', platform: 'ios', deviceName: 'MemberPhone' },
    server.url,
  );
  const memberDev2 = await server.auth.loginAsync(
    { username: 'member1', password: 'member-password-123', platform: 'web', deviceName: 'MemberBrowser' },
    server.url,
  );

  return { server, tmpDir, adminPair, memberUser, memberDev1, memberDev2 };
}

function createMockSseRes() {
  let ended = false;
  let closed = false;
  const res = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    writeHead: vi.fn(),
    write: vi.fn(() => true),
    end: vi.fn(() => {
      ended = true;
      res.writableEnded = true;
      res.emit('close');
    }),
    destroy: vi.fn(() => {
      closed = true;
      res.destroyed = true;
      res.emit('close');
    }),
  });
  return {
    res: res as unknown as http.ServerResponse,
    isClosed: () => ended || closed || res.writableEnded || res.destroyed,
  };
}

function createMockVncRes() {
  let status = 200;
  let hdrs: Record<string, string> = {};
  let body = Buffer.alloc(0);
  const res = {
    writeHead(s: number, h: Record<string, string>) {
      status = s;
      hdrs = { ...h };
    },
    removeHeader: vi.fn(),
    end(chunk?: Buffer | string) {
      if (chunk) body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    status: () => status,
    headers: () => hdrs,
    bodyText: () => body.toString('utf8'),
  };
}

describe('Wave 40A P0/P1 Hardening Suite', () => {
  /* ---------------- P0 #1: Device revocation / password change ---------------- */
  it('P0 #1: disconnects SSE streams and revokes VNC tickets on self-revoke, device-revoke, and password change', async () => {
    const { server, memberUser, memberDev1, memberDev2 } = await bootHost();

    // Subscribe SSE streams for dev1 and dev2
    const sse1 = createMockSseRes();
    const sse2 = createMockSseRes();
    server.bus.subscribeEvents({ res: sse1.res, userId: memberUser.id, deviceId: memberDev1.deviceId, role: 'member', slimAvatars: false });
    server.bus.subscribeEvents({ res: sse2.res, userId: memberUser.id, deviceId: memberDev2.deviceId, role: 'member', slimAvatars: false });

    const t1 = server.boxManager.issueVncTicket('main', 'desktop', '1', {
      userId: memberUser.id,
      deviceId: memberDev1.deviceId,
    });
    const t2 = server.boxManager.issueVncTicket('main', 'desktop', '1', {
      userId: memberUser.id,
      deviceId: memberDev2.deviceId,
    });

    // 1. POST /local/devices/:id/revoke (revoking dev1 from dev2)
    const revOther = await fetch(`${server.url}/local/devices/${memberDev1.deviceId}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberDev2.token}` },
    });
    expect(revOther.status).toBe(200);
    expect(sse1.isClosed()).toBe(true);
    expect(sse2.isClosed()).toBe(false);
    expect(server.boxManager.validateVncTicket(t1)).toBeNull();
    expect(server.boxManager.validateVncTicket(t2)).not.toBeNull();

    // 2. POST /local/device/revoke (self-revoke dev2)
    const revSelf = await fetch(`${server.url}/local/device/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberDev2.token}` },
    });
    expect(revSelf.status).toBe(200);
    expect(sse2.isClosed()).toBe(true);
    expect(server.boxManager.validateVncTicket(t2)).toBeNull();

    // 3. POST /local/account/password with revokeOtherDevices: true
    const devA = await server.auth.loginAsync(
      { username: 'member1', password: 'member-password-123', platform: 'ios', deviceName: 'DevA' },
      server.url,
    );
    const devB = await server.auth.loginAsync(
      { username: 'member1', password: 'member-password-123', platform: 'android', deviceName: 'DevB' },
      server.url,
    );
    const sseA = createMockSseRes();
    const sseB = createMockSseRes();
    server.bus.subscribeEvents({ res: sseA.res, userId: memberUser.id, deviceId: devA.deviceId, role: 'member', slimAvatars: false });
    server.bus.subscribeEvents({ res: sseB.res, userId: memberUser.id, deviceId: devB.deviceId, role: 'member', slimAvatars: false });
    const tA = server.boxManager.issueVncTicket('main', 'desktop', '1', { userId: memberUser.id, deviceId: devA.deviceId });
    const tB = server.boxManager.issueVncTicket('main', 'desktop', '1', { userId: memberUser.id, deviceId: devB.deviceId });

    const pwLocal = await fetch(`${server.url}/local/account/password`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${devA.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        currentPassword: 'member-password-123',
        newPassword: 'member-password-456',
        revokeOtherDevices: true,
      }),
    });
    expect(pwLocal.status).toBe(200);
    expect(sseA.isClosed()).toBe(false);
    expect(sseB.isClosed()).toBe(true);
    expect(server.boxManager.validateVncTicket(tA)).not.toBeNull();
    expect(server.boxManager.validateVncTicket(tB)).toBeNull();

    // 4. POST /web/api/change-password (handleChangePassword) with revokeOtherDevices: true
    const devC = await server.auth.loginAsync(
      { username: 'member1', password: 'member-password-456', platform: 'web', deviceName: 'DevC' },
      server.url,
    );
    const sseC = createMockSseRes();
    server.bus.subscribeEvents({ res: sseC.res, userId: memberUser.id, deviceId: devC.deviceId, role: 'member', slimAvatars: false });
    const tC = server.boxManager.issueVncTicket('main', 'desktop', '1', { userId: memberUser.id, deviceId: devC.deviceId });

    const pwWeb = await fetch(`${server.url}/web/api/change-password`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${devA.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        currentPassword: 'member-password-456',
        newPassword: 'member-password-789',
        revokeOtherDevices: true,
      }),
    });
    expect(pwWeb.status).toBe(200);
    expect(sseA.isClosed()).toBe(false);
    expect(sseC.isClosed()).toBe(true);
    expect(server.boxManager.validateVncTicket(tA)).not.toBeNull();
    expect(server.boxManager.validateVncTicket(tC)).toBeNull();
  });

  /* ---------------- P0 #2a: BoxdClient SSRF, redirects & bounded health ---------------- */
  it('P0 #2a: BoxdClient enforces SSRF, redirect:error, bounded health(), and honors privateNetwork:true', async () => {
    let secretHits = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: 'http://127.0.0.1:1/secret' });
        res.end();
        return;
      }
      if (req.url === '/health') {
        if (req.headers['x-mode'] === 'huge' || secretHits > 0) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ready: true }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ready: true }));
        return;
      }
      if (req.url?.startsWith('/v1/')) {
        secretHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const port = (srv.address() as net.AddressInfo).port;

    // 1. Without privateNetwork:true, loopback/metadata/private and DNS rebinding are blocked before any request
    for (const badUrl of [
      `http://127.0.0.1:${port}`,
      'http://169.254.169.254',
      'http://10.0.0.1:1337',
    ]) {
      const blocked = new BoxdClient({
        execBaseUrl: badUrl,
        windowBaseUrl: badUrl,
        token: 'secret-tok',
        edgeCookie: 'ibp=secret',
      });
      await expect(blocked.health()).rejects.toMatchObject({ name: 'BoxdError', status: 403, code: 'ssrf_blocked' });
    }
    expect(secretHits).toBe(0);

    const rebindClient = new BoxdClient(
      { execBaseUrl: 'https://rebind.example.test', windowBaseUrl: 'https://rebind.example.test', token: 'secret' },
      globalThis.fetch,
      undefined,
      async () => [{ address: '127.0.0.1', family: 4 }],
    );
    await expect(rebindClient.statFile('/workspace/a')).rejects.toMatchObject({ status: 403, code: 'ssrf_blocked' });

    // 2. With privateNetwork:true, local HTTP server works, while 3xx redirects are still blocked
    const privClient = new BoxdClient({
      execBaseUrl: `http://127.0.0.1:${port}`,
      windowBaseUrl: `http://127.0.0.1:${port}`,
      token: 'secret',
      privateNetwork: true,
    });
    await expect(privClient.health()).resolves.toMatchObject({ ok: true, ready: true });

    const redirFetch: typeof fetch = async () =>
      new Response('', { status: 302, headers: { Location: 'http://169.254.169.254/' } });
    const redirClient = new BoxdClient(
      { execBaseUrl: 'https://public.example.test', windowBaseUrl: 'https://public.example.test', token: 'secret' },
      redirFetch,
      undefined,
      async () => [{ address: '93.184.216.34', family: 4 }],
    );
    await expect(redirClient.health()).rejects.toThrow(/unexpected redirect/i);
    await expect(redirClient.statFile('/workspace/x')).rejects.toThrow(/unexpected redirect/i);
    await expect(redirClient.screenshot()).rejects.toThrow(/unexpected redirect/i);
    await expect(redirClient.execStream({ cmd: 'echo' })[Symbol.asyncIterator]().next()).rejects.toThrow(
      /unexpected redirect/i,
    );

    // 3. health() bounds oversized JSON (>24 MiB)
    const hugeHealthFetch: typeof fetch = async () => {
      const twoMib = new Uint8Array(2 * 1024 * 1024).fill(0x61);
      let count = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          if (count >= 15) {
            ctrl.close();
            return;
          }
          count += 1;
          ctrl.enqueue(twoMib);
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const hugeHealthClient = new BoxdClient(
      { execBaseUrl: `http://127.0.0.1:${port}`, windowBaseUrl: `http://127.0.0.1:${port}`, privateNetwork: true },
      hugeHealthFetch,
    );
    await expect(hugeHealthClient.health()).rejects.toMatchObject({ name: 'BoxdError', status: 413, code: 'too_large' });
  });

  /* ---------------- P0 #2b: VNC proxy SSRF & redirects ---------------- */
  it('P0 #2b: VNC HTTP and WS proxies block SSRF/redirects before sending credentials while allowing configured private boxes', async () => {
    const authHeadersSeen: string[] = [];
    const srv = http.createServer((req, res) => {
      if (req.headers.authorization) authHeadersSeen.push(req.headers.authorization);
      if (req.url?.startsWith('/redirect.html')) {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>noVNC</body></html>');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
    const port = (srv.address() as net.AddressInfo).port;

    const { server } = await bootHost();
    const req = { headers: { host: 'host.example.test' }, socket: {} } as unknown as http.IncomingMessage;

    // 1. Unconfigured loopback with credentials -> blocked (403), credentials never sent
    const m1 = createMockVncRes();
    await proxyVncAsset(
      req,
      m1.res,
      new URL('https://host.example.test/vnc/desktop/vnc.html?ticket=t1'),
      server.boxManager,
      { slot: 'desktop', asset: 'vnc.html' },
      't1',
      { origin: `http://127.0.0.1:${port}`, token: 'secret-tok', edgeCookie: 'ibp=secret', isHost: false, isDisabled: false },
    );
    expect(m1.status()).toBe(403);
    expect(authHeadersSeen).toHaveLength(0);

    // 2. Metadata target -> blocked (403)
    const m2 = createMockVncRes();
    await proxyVncAsset(
      req,
      m2.res,
      new URL('https://host.example.test/vnc/desktop/vnc.html?ticket=t1'),
      server.boxManager,
      { slot: 'desktop', asset: 'vnc.html' },
      't1',
      { origin: 'http://169.254.169.254', token: 'secret-tok', isHost: false, isDisabled: false },
    );
    expect(m2.status()).toBe(403);

    // 3. Configured privateNetwork box -> allowed, 302 redirect still blocked (502)
    server.boxManager.addRegisteredBox({
      id: 'priv-vnc-box',
      name: 'Priv Box',
      kind: 'remote',
      endpoint: { url: `http://127.0.0.1:${port}`, vncUrl: `http://127.0.0.1:${port}`, token: 'secret-tok', privateNetwork: true },
    });
    const m3 = createMockVncRes();
    await proxyVncAsset(
      req,
      m3.res,
      new URL('https://host.example.test/vnc/desktop/vnc.html?ticket=t1'),
      server.boxManager,
      { slot: 'desktop', asset: 'vnc.html' },
      't1',
      { origin: `http://127.0.0.1:${port}`, token: 'secret-tok', isHost: false, isDisabled: false, boxId: 'priv-vnc-box' },
    );
    expect(m3.status()).toBe(200);
    expect(m3.bodyText()).toContain('noVNC');

    const mRedir = createMockVncRes();
    await proxyVncAsset(
      req,
      mRedir.res,
      new URL('https://host.example.test/vnc/desktop/redirect.html?ticket=t1'),
      server.boxManager,
      { slot: 'desktop', asset: 'redirect.html' },
      't1',
      { origin: `http://127.0.0.1:${port}`, token: 'secret-tok', isHost: false, isDisabled: false, boxId: 'priv-vnc-box' },
    );
    expect(mRedir.status()).toBe(502);

    // 4. proxyVncWebSocket blocks DNS rebinding and unconfigured loopback with credentials
    const sock = new PassThrough() as unknown as net.Socket & PassThrough;
    const chunks: Buffer[] = [];
    sock.on('data', (c: Buffer) => chunks.push(c));
    const closed = new Promise<void>((r) => sock.once('close', r));
    const wsReq = Object.assign(new EventEmitter(), {
      headers: { host: 'host.example.test', upgrade: 'websocket', connection: 'Upgrade' },
      socket: { remoteAddress: '127.0.0.1' },
    }) as unknown as http.IncomingMessage;
    proxyVncWebSocket(
      wsReq,
      sock,
      Buffer.alloc(0),
      server.boxManager,
      { agentId: 'main', slot: 'desktop', token: '1' },
      { origin: 'https://rebind.example.test', token: 'secret-tok', edgeCookie: 'ibp=secret', isHost: false, isDisabled: false },
      { lookupFn: async () => [{ address: '127.0.0.1', family: 4 }] },
    );
    await closed;
    expect(Buffer.concat(chunks).toString('utf8')).toContain('403 Forbidden');
  });

  /* ---------------- P0 #2c: fetchUpstreamImageDigest requestManifest ---------------- */
  it('P0 #2c: fetchUpstreamImageDigest blocks SSRF, DNS rebinding, and 3xx redirects on initial requestManifest', async () => {
    let seenAuth = false;
    const spyFetch: typeof fetch = async (_input, init) => {
      if (new Headers(init?.headers).get('authorization')) seenAuth = true;
      return new Response('', { status: 302, headers: { Location: 'http://169.254.169.254/secret' } });
    };

    // 1. Metadata / private / non-local http blocked before fetch or sending authHeader
    await expect(
      fetchUpstreamImageDigest('rokbot/box:latest', spyFetch, {
        registryBaseOverride: 'https://169.254.169.254',
        authHeader: 'Basic secret',
      }),
    ).rejects.toThrow(/SSRF/i);
    await expect(
      fetchUpstreamImageDigest('localhost/rokbot/box:latest', spyFetch, {
        authHeader: 'Basic secret',
      }),
    ).rejects.toThrow(/SSRF/i);
    expect(seenAuth).toBe(false);

    // 2. Native fetch + lookupFn DNS rebinding blocked before network call
    await expect(
      fetchUpstreamImageDigest('ghcr.io/rokbot/box:latest', undefined, {
        authHeader: 'Basic secret',
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    ).rejects.toThrow(/SSRF/i);

    // 3. 302 redirect on initial requestManifest rejected
    await expect(
      fetchUpstreamImageDigest('ghcr.io/rokbot/box:latest', spyFetch, {
        authHeader: 'Basic secret',
      }),
    ).rejects.toThrow(/unexpected redirect/i);
  });

  /* ---------------- P1 #1 & #2: Instabox abort-retry & native gateway ---------------- */
  it('P1 #1: InstaboxClient never retries caller AbortError and aborts sleep in request/waitUntilRunning/onboardInstabox', async () => {
    let calls = 0;
    const ac = new AbortController();
    const client = new InstaboxClient({
      apiKey: 'ibk_test_key_1234567890abcdef',
      baseUrl: 'https://api.instabox.example',
      retries: 3,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (_input, init) => {
        calls += 1;
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          ac.abort();
        });
      },
    });
    await expect(client.listMachines(ac.signal)).rejects.toMatchObject({ retryable: false });
    expect(calls).toBe(1);

    // Abort during backoff sleep wakes immediately
    const acSleep = new AbortController();
    let reqCount = 0;
    const slowClient = new InstaboxClient({
      apiKey: 'ibk_test_key_1234567890abcdef',
      baseUrl: 'https://api.instabox.example',
      retries: 3,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => {
        reqCount += 1;
        setTimeout(() => acSleep.abort(), 20);
        return new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 503 });
      },
    });
    const t0 = Date.now();
    await expect(slowClient.listMachines(acSleep.signal)).rejects.toMatchObject({ retryable: false });
    expect(Date.now() - t0).toBeLessThan(200);
    expect(reqCount).toBe(1);

    // onboardInstabox health retry sleep aborts immediately on caller signal
    const acOnboard = new AbortController();
    setTimeout(() => acOnboard.abort(), 30);
    const t1 = Date.now();
    await expect(
      onboardInstabox(
        {
          apiKey: 'ibk_test_key_1234567890abcdef',
          machineId: 'm_1',
          healthAttempts: 5,
          healthRetryDelayMs: 5_000,
          signal: acOnboard.signal,
        },
        {
          lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
          fetchImpl: async (input, init) => {
            const u = String(input);
            const m = (init?.method ?? 'GET').toUpperCase();
            if (u.endsWith('/v1/machines/m_1') && m === 'GET') {
              return new Response(JSON.stringify({ id: 'm_1', name: 'ib', state: 'running', runtime: { ready: true } }), { status: 200 });
            }
            if (u.endsWith('/v1/machines/m_1/exec')) {
              return new Response(JSON.stringify({ exitCode: 0, stdout: '', stderr: '' }), { status: 200 });
            }
            if (u.endsWith('/v1/machines/m_1/ports') && m === 'GET') {
              return new Response(JSON.stringify({ ports: [] }), { status: 200 });
            }
            if (u.endsWith('/v1/machines/m_1/ports') && m === 'POST') {
              return new Response(JSON.stringify({ id: 'p1', port: 18443, url: 'https://gw.instabox.example', access: 'private', token: 'ibp_tok_12345678' }), { status: 201 });
            }
            return new Response(JSON.stringify({ ok: false }), { status: 503 });
          },
        },
      ),
    ).rejects.toMatchObject({ retryable: false });
    expect(Date.now() - t1).toBeLessThan(1_000);
  });

  it('P1 #2: generated Instabox native gateway handles //vnc/ double-slash, mid-stream proxy errors, and WS upgrade cleanup', async () => {
    const wsDir = mkTmpDir('rokbot-w40-gw-ws-');
    const gwDir = mkTmpDir('rokbot-w40-gw-src-');
    const script = renderNativeInstaboxBootstrapScript({ gatewayPort: 18443, desktopPort: 6080 });
    const startMarker = "<<'EOF_ROKBOT_GW'\n";
    const endMarker = '\nEOF_ROKBOT_GW\n';
    const gwSource = script.slice(
      script.indexOf(startMarker) + startMarker.length,
      script.indexOf(endMarker, script.indexOf(startMarker)),
    );
    const gwFile = path.join(gwDir, 'server.mjs');
    fs.writeFileSync(gwFile, gwSource, 'utf8');

    // Start mock desktop VNC server on dynamic port
    const desktopVncSockets = new Set<net.Socket>();
    const desktopSrv = http.createServer((req, res) => {
      if (req.url === '/midstream-err') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.write('partial');
        setTimeout(() => req.socket.destroy(), 15);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`ok:${req.url}`);
    });
    desktopSrv.on('upgrade', (req, sock) => {
      const netSock = sock as net.Socket;
      netSock.resume();
      desktopVncSockets.add(netSock);
      netSock.write(`HTTP/1.1 101 Switching Protocols\r\nX-Path: ${req.url}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
    });
    await new Promise<void>((r) => desktopSrv.listen(0, '127.0.0.1', r));
    cleanups.push(() => {
      for (const s of desktopVncSockets) s.destroy();
      return new Promise<void>((r) => desktopSrv.close(() => r()));
    });
    const desktopPort = (desktopSrv.address() as net.AddressInfo).port;
    const gwPort = await getFreePort();
    const token = 'test-gw-token-abcdef';

    const proc: ChildProcess = spawn(process.execPath, [gwFile], {
      env: {
        ...process.env,
        ROKBOT_NODE_PORT: String(gwPort),
        ROKBOT_DESKTOP_PORT: String(desktopPort),
        ROKBOT_NODE_TOKEN: token,
        ROKBOT_WORKSPACE: wsDir,
        ROKBOT_BOXD_EXEC_PORT: String(await getFreePort()),
        ROKBOT_BOXD_WINDOW_PORT: String(await getFreePort()),
        ROKBOT_BOXD_DESKTOP_VNC_PORT: String(desktopPort),
        ROKBOT_BOXD_FORK_VNC_PORT: String(await getFreePort()),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    cleanups.push(async () => {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGKILL');
        await new Promise<void>((r) => proc.once('close', () => r()));
      }
    });

    const baseUrl = `http://127.0.0.1:${gwPort}`;
    const dl = Date.now() + 5000;
    while (Date.now() < dl) {
      try {
        const r = await fetch(`${baseUrl}/health`);
        if (r.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 25));
    }

    // 1. Mid-stream upstream error does not crash gateway (ERR_HTTP_HEADERS_SENT guard)
    try {
      await fetch(`${baseUrl}/vnc/desktop/midstream-err`, {
        headers: { Authorization: `Bearer ${token}` },
      }).then((r) => r.text());
    } catch {
      // expected connection reset from partial stream
    }
    const afterHealth = await fetch(`${baseUrl}/health`);
    expect(afterHealth.status).toBe(200);

    // 2. //vnc/desktop/ double-slash HTTP & WS upgrade normalization + post-upgrade cross-destroy
    const dblRes = await fetch(`${baseUrl}//vnc/desktop/vnc.html`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(dblRes.status).toBe(200);
    expect(await dblRes.text()).toBe('ok:/vnc.html');

    const wsSock = net.createConnection(gwPort, '127.0.0.1');
    const upgraded = Promise.withResolvers<string>();
    let buf = '';
    wsSock.on('data', (c) => {
      buf += c.toString('utf8');
      if (buf.includes('\r\n\r\n')) upgraded.resolve(buf);
    });
    wsSock.write(
      `GET //vnc/desktop/websockify?token=1 HTTP/1.1\r\nHost: 127.0.0.1:${gwPort}\r\nAuthorization: Bearer ${token}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    const hdr = await upgraded.promise;
    expect(hdr).toContain('101 Switching Protocols');
    expect(hdr.toLowerCase()).toContain('x-path: /websockify?token=1');

    // Closing client socket destroys upstream VNC socket too
    const upSock = [...desktopVncSockets][0]!;
    const upClosed = new Promise<void>((r) => {
      upSock.once('end', () => {
        upSock.destroy();
        r();
      });
      upSock.once('close', r);
    });
    wsSock.destroy();
    await upClosed;
    expect(upSock.destroyed).toBe(true);
  });

  /* ---------------- P1 #3: Agent deletion cleanup ---------------- */
  it('P1 #3: deleteAgents + BoxManager.cleanupDeletedAgent cleans boxd fork, bindings, seats, tickets, and shared-browser store', async () => {
    const deleteForkCalls: string[] = [];
    const mockBoxd = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ready: true, protocol: 'rokbot-box/v1' }));
        return;
      }
      if (req.method === 'DELETE' && req.url?.startsWith('/v1/forks/')) {
        deleteForkCalls.push(req.url);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => mockBoxd.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => mockBoxd.close(() => r())));
    const boxPort = (mockBoxd.address() as net.AddressInfo).port;

    const { server, memberUser } = await bootHost({
      boxMode: 'local',
      boxExecUrl: `http://127.0.0.1:${boxPort}`,
    });

    const botId = 'bot-del-clean';
    const now = Date.now();
    server.db.insertAgent({
      id: botId,
      ownerUserId: memberUser.id,
      name: 'Disposable Bot',
      title: '',
      description: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'blob',
      avatarColor: '#3B82F6',
      isActive: false,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: now,
      lastActivityAtMs: now,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'user',
      isGroup: false,
      voice: {},
      createdAtMs: now,
      updatedAtMs: now,
    });

    // Populate bindings, fork row, seat, ticket, and shared-browser store
    server.boxManager.setBotBinding(botId, 'local');
    server.boxManager.setScreenSeat(botId, 'shared');
    const delTicket = server.boxManager.issueVncTicket(botId, 'fork', '17', { userId: memberUser.id });
    const keepTicket = server.boxManager.issueVncTicket('main', 'desktop', '1', { userId: memberUser.id });
    server.db.db
      .prepare(
        `INSERT INTO boxes (id, agent_id, name, exec_url, gui_url, vnc_url, token, state, fork_id, fork_port, vnc_token, updated_at_ms)
         VALUES ('b1', ?, 'box-del', ?, ?, '', '', 'running', 7, 13377, '17', ?)`,
      )
      .run(botId, `http://127.0.0.1:${boxPort}`, `http://127.0.0.1:${boxPort}`, now);
    server.db.setJsonScope('box_fork_origins', {
      [botId]: {
        boxId: 'local',
        primaryExecOrigin: `http://127.0.0.1:${boxPort}`,
        forkExecUrl: `http://127.0.0.1:${boxPort}`,
        forkId: 7,
      },
    });

    await syncSharedBrowserOnHost({
      action: 'import',
      hostDataDir: server.db.dataDir,
      agentId: botId,
      ownerUserId: memberUser.id,
      allowedHosts: ['example.com'],
      cookies: [{ name: 'sid', value: '1', domain: 'example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }],
      storage: [],
      guiAvailable: false,
      allowAutoLaunch: false,
    });
    const sbParent = path.join(server.db.dataDir, 'shared-browser');
    expect(fs.readdirSync(sbParent).length).toBe(1);

    deleteAgents({
      deps: {
        db: server.db,
        auth: server.auth,
        bus: server.bus,
        kernel: server.kernel,
        boxManager: server.boxManager,
      },
      method: 'deleteAgents',
      args: { ids: [botId] },
      auth: { user: memberUser, device: null, via: 'bearer', hasAdminStepUp: false },
      req: {} as http.IncomingMessage,
      slim: false,
    } as never);

    // Wait briefly for best-effort async deleteFork
    await new Promise((r) => setTimeout(r, 80));
    expect(deleteForkCalls).toContain('/v1/forks/7?purge=1');
    expect(server.boxManager.getBotBinding(botId)).toBeNull();
    expect(server.boxManager.getScreenSeat(botId)).toBe('agent');
    expect(server.boxManager.validateVncTicket(delTicket)).toBeNull();
    expect(server.boxManager.validateVncTicket(keepTicket)).not.toBeNull();
    expect(server.db.getJsonScope<Record<string, unknown>>('box_fork_origins', {})).not.toHaveProperty(botId);
    expect(fs.readdirSync(sbParent)).toEqual([]);

    // Direct removeSharedBrowserStoreForAgent is idempotent
    expect(() => removeSharedBrowserStoreForAgent(server.db.dataDir, memberUser.id, botId)).not.toThrow();
  });

  /* ---------------- P1 #4: PUT /local/device push validation & APNs topic ---------------- */
  it('P1 #4: validates PUT /local/device push URLs and blocks pushConfig.topic override of ROKBOT_APNS_BUNDLE_ID', async () => {
    const { server, memberDev1 } = await bootHost();

    for (const badPush of [
      { provider: 'webhook', webhookUrl: 'file:///etc/passwd' },
      { provider: 'webhook', webhookUrl: 'http://127.0.0.1:8080/hook' },
      { provider: 'bark', barkUrl: 'http://169.254.169.254/latest/meta-data/' },
      { provider: 'ntfy', ntfyUrl: 'http://10.0.0.5/topic' },
      { provider: 'unifiedpush', endpoint: 'javascript:alert(1)' },
    ]) {
      const r = await fetch(`${server.url}/local/device`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${memberDev1.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ push: badPush }),
      });
      expect(r.status).toBe(400);
    }

    // Valid HTTPS URL succeeds & topic is stripped
    const okPut = await fetch(`${server.url}/local/device`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${memberDev1.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        push: { provider: 'apns', deviceToken: 'devtok123', topic: 'com.evil.spoofed' },
      }),
    });
    expect(okPut.status).toBe(200);
    const putJson = (await okPut.json()) as { push: Record<string, unknown> };
    expect(putJson.push.topic).toBeUndefined();

    // Even if pushConfig.topic is persisted directly in DB, PushDispatcher ignores it when Host APNs creds sign JWT
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const prevKey = process.env.ROKBOT_APNS_KEY_ID;
    const prevTeam = process.env.ROKBOT_APNS_TEAM_ID;
    const prevPem = process.env.ROKBOT_APNS_PRIVATE_KEY;
    const prevBundle = process.env.ROKBOT_APNS_BUNDLE_ID;
    process.env.ROKBOT_APNS_KEY_ID = 'HOSTKEY1';
    process.env.ROKBOT_APNS_TEAM_ID = 'HOSTTEAM1';
    process.env.ROKBOT_APNS_PRIVATE_KEY = pem;
    process.env.ROKBOT_APNS_BUNDLE_ID = 'dev.rokbot.official';
    try {
      const topics: string[] = [];
      const mockFetch: typeof fetch = async (_u, init) => {
        topics.push(new Headers(init?.headers).get('apns-topic') ?? '');
        return new Response('', { status: 200 });
      };
      const dispatcher = new PushDispatcher(server.db, mockFetch as never);
      await dispatcher.dispatchToDeviceConfig(
        { provider: 'apns', deviceToken: 'devtok123', topic: 'com.evil.hijack' },
        { title: 'Hi', body: 'Test' },
      );
      await dispatcher.dispatchApnsLiveActivity(
        { token: 'livetok123', topic: 'com.evil.hijack' },
        {
          event: 'update',
          snapshot: {
            activityId: 'a1',
            agentId: 'main',
            botName: 'RokBot',
            phase: 'running',
            summary: 'ok',
            updatedAtMs: Date.now(),
          },
        },
      );
      expect(topics).toEqual(['dev.rokbot.official', 'dev.rokbot.official.push-type.liveactivity']);
    } finally {
      if (prevKey === undefined) delete process.env.ROKBOT_APNS_KEY_ID;
      else process.env.ROKBOT_APNS_KEY_ID = prevKey;
      if (prevTeam === undefined) delete process.env.ROKBOT_APNS_TEAM_ID;
      else process.env.ROKBOT_APNS_TEAM_ID = prevTeam;
      if (prevPem === undefined) delete process.env.ROKBOT_APNS_PRIVATE_KEY;
      else process.env.ROKBOT_APNS_PRIVATE_KEY = prevPem;
      if (prevBundle === undefined) delete process.env.ROKBOT_APNS_BUNDLE_ID;
      else process.env.ROKBOT_APNS_BUNDLE_ID = prevBundle;
    }
  });

  /* ---------------- P1 #8: Invite redemption scrypt outside SQLite transaction ---------------- */
  it('P1 #8: invite redemption hashes password asynchronously BEFORE starting SQLite write transaction', async () => {
    const { server, adminPair } = await bootHost();

    const adminCookie = `rokbot_admin=${server.auth.createAdminSession('admin', 'admin-password-123').sessionId}`;
    const invRes = await fetch(`${server.url}/admin/api/invites`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Async Invite', maxUses: 1, role: 'member' }),
    });
    expect(invRes.status).toBe(201);
    const { invite } = (await invRes.json()) as { invite: { token: string } };
    expect(adminPair.user.role).toBe('admin');

    const events: string[] = [];
    const origTx = server.db.db.transaction.bind(server.db.db);
    vi.spyOn(server.db.db, 'transaction').mockImplementation(((fn: (...args: unknown[]) => unknown) => {
      const wrapped = origTx((...args: unknown[]) => {
        events.push('tx:start');
        const out = fn(...args);
        events.push('tx:end');
        return out;
      });
      return wrapped;
    }) as typeof server.db.db.transaction);

    const origHashAsync = passwords.hashPasswordAsync;
    vi.spyOn(passwords, 'hashPasswordAsync').mockImplementation(async (pw: string) => {
      events.push('hashAsync:start');
      const h = await origHashAsync(pw);
      events.push('hashAsync:end');
      return h;
    });
    const syncHashSpy = vi.spyOn(passwords, 'hashPassword');

    const acceptRes = await fetch(`${server.url}/api/public/invites/${invite.token}/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'async_invitee',
        displayName: 'Async Invitee',
        password: 'valid-password-123',
      }),
    });
    expect(acceptRes.status).toBe(201);
    expect(syncHashSpy).not.toHaveBeenCalled();
    expect(events.slice(0, 3)).toEqual(['hashAsync:start', 'hashAsync:end', 'tx:start']);
    expect(events[events.length - 1]).toBe('tx:end');

    // Verify user can log in with the async-hashed password
    const loginRes = await server.auth.loginAsync(
      { username: 'async_invitee', password: 'valid-password-123', platform: 'web', deviceName: 'Browser' },
      server.url,
    );
    expect(loginRes.user.username).toBe('async_invitee');
  });
});
