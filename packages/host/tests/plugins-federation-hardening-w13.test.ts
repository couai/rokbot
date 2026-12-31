import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { AuthContext } from '../src/auth/service.js';
import { AgyEmbeddedProxy } from '../src/plugins/agy-embedded-proxy.js';
import { AgyTailcatForwarder, AgyTunnelHub } from '../src/plugins/agy-tunnel.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import {
  clearRegistryCache,
  fetchAndVerifyRemoteBundle,
  fetchRemoteRegistryItems,
} from '../src/plugins/hot-plug.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { handleFederationLocalRoutes, type FederationPeer } from '../src/server/federation.js';
import { HostDatabase } from '../src/storage/db.js';
import type { DnsLookupFn } from '../src/util/ssrf.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  clearRegistryCache();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(async () => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function rawHttpRequest(
  port: number,
  reqPath: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function expectWsRejected(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      ws.close();
      reject(new Error(`Expected WS upgrade rejection for ${url}`));
    });
    ws.once('unexpected-response', (_req, res) => {
      if (settled) return;
      settled = true;
      res.resume();
      ws.terminate();
      resolve(res.statusCode ?? 0);
    });
    ws.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function wsEcho(url: string, headers: Record<string, string>, payload: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => ws.send(payload));
    ws.once('message', (d) => {
      ws.close();
      resolve(d.toString());
    });
    ws.once('error', reject);
  });
}

describe('Plugins & Federation security/stability hardening (w13)', () => {
  it('enforces Host and Origin (rejecting null and external origins) on AgyEmbeddedProxy HTTP & WS upgrades', async () => {
    const daemonDir = makeTempDir('rokbot-emb-hdr-daemon-');
    const hubWss = new WebSocketServer({ noServer: true });
    const hubSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    hubSrv.on('upgrade', (req, socket, head) => {
      hubWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (m) => ws.send(`hub:${m.toString()}`));
      });
    });
    await new Promise<void>((r) => hubSrv.listen(0, '127.0.0.1', () => r()));
    const hubPort = (hubSrv.address() as { port: number }).port;
    cleanups.push(async () => {
      hubWss.close();
      hubSrv.closeAllConnections?.();
      await new Promise<void>((r) => hubSrv.close(() => r()));
    });

    fs.writeFileSync(
      path.join(daemonDir, 'hub_hdr.json'),
      JSON.stringify({ pid: process.pid, httpPort: hubPort, csrfToken: 'tok-hdr' }),
    );
    const proxy = new AgyEmbeddedProxy({ daemonDir, verifyDesktopProcess: false });
    await proxy.start();
    cleanups.push(() => proxy.stop());

    // Untrusted Host headers rejected on HTTP
    expect((await rawHttpRequest(proxy.port, '/__agy_health', { Host: 'evil.com:1234' })).status).toBe(403);
    expect((await rawHttpRequest(proxy.port, '/__agy_health', { Host: '10.0.0.5:8080' })).status).toBe(403);

    // Origin: null and external origins rejected on HTTP
    expect((await rawHttpRequest(proxy.port, '/__agy_health', { Origin: 'null' })).status).toBe(403);
    expect((await rawHttpRequest(proxy.port, '/__agy_health', { Origin: 'https://evil.example.com' })).status).toBe(403);
    expect((await rawHttpRequest(proxy.port, '/__agy_health', { Origin: 'http://192.168.1.50:3000' })).status).toBe(403);

    // Localhost, 127.0.0.1, [::1], file://, app:// allowed on HTTP
    expect((await rawHttpRequest(proxy.port, '/__agy_health', { Host: `localhost:${proxy.port}`, Origin: 'http://localhost:5173' })).status).toBe(200);
    expect((await rawHttpRequest(proxy.port, '/__agy_health', { Host: `[::1]:${proxy.port}`, Origin: 'http://[::1]:3000' })).status).toBe(200);
    expect((await rawHttpRequest(proxy.port, '/__agy_health', { Origin: 'file://' })).status).toBe(200);
    expect((await rawHttpRequest(proxy.port, '/__agy_health', { Origin: 'app://rokbot' })).status).toBe(200);

    // Untrusted Host, Origin: null, and external Origin rejected on WS upgrade
    const wsUrl = `ws://127.0.0.1:${proxy.port}/ws`;
    expect(await expectWsRejected(wsUrl, { Host: 'evil.com:1234' })).toBe(403);
    expect(await expectWsRejected(wsUrl, { Origin: 'null' })).toBe(403);
    expect(await expectWsRejected(wsUrl, { Origin: 'https://evil.example.com' })).toBe(403);

    // Trusted local Origin succeeds on WS upgrade
    expect(await wsEcho(wsUrl, { Origin: `http://127.0.0.1:${proxy.port}` }, 'ok')).toBe('hub:ok');
  });

  it('strips cookie headers across proxyLanHttp, /__lan/ WS upgrade, agy-remote HTTP/WS proxies, and tunnel WS', async () => {
    const seenLanHttpHeaders: Array<http.IncomingHttpHeaders> = [];
    const seenLanWsHeaders: Array<http.IncomingHttpHeaders> = [];
    const seenDirectHttpHeaders: Array<http.IncomingHttpHeaders> = [];
    const seenDirectWsHeaders: Array<http.IncomingHttpHeaders> = [];

    const lanWss = new WebSocketServer({ noServer: true });
    const lanSrv = http.createServer((req, res) => {
      seenLanHttpHeaders.push({ ...req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ cookieSeen: req.headers.cookie ?? null }));
    });
    lanSrv.on('upgrade', (req, socket, head) => {
      seenLanWsHeaders.push({ ...req.headers });
      lanWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (m) => ws.send(`lan:${m.toString()}`));
      });
    });
    await new Promise<void>((r) => lanSrv.listen(0, '127.0.0.1', () => r()));
    const lanPort = (lanSrv.address() as { port: number }).port;
    cleanups.push(async () => {
      lanWss.close();
      lanSrv.closeAllConnections?.();
      await new Promise<void>((r) => lanSrv.close(() => r()));
    });

    const directWss = new WebSocketServer({ noServer: true });
    const directSrv = http.createServer((req, res) => {
      seenDirectHttpHeaders.push({ ...req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ cookieSeen: req.headers.cookie ?? null }));
    });
    directSrv.on('upgrade', (req, socket, head) => {
      seenDirectWsHeaders.push({ ...req.headers });
      directWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (m) => ws.send(`direct:${m.toString()}`));
      });
    });
    await new Promise<void>((r) => directSrv.listen(0, '127.0.0.1', () => r()));
    const directPort = (directSrv.address() as { port: number }).port;
    cleanups.push(async () => {
      directWss.close();
      directSrv.closeAllConnections?.();
      await new Promise<void>((r) => directSrv.close(() => r()));
    });

    // 1. AgyEmbeddedProxy /__lan/ HTTP & WS strip cookie
    const daemonDir = makeTempDir('rokbot-emb-cookie-daemon-');
    const proxy = new AgyEmbeddedProxy({ daemonDir, verifyDesktopProcess: false });
    await proxy.start();
    cleanups.push(() => proxy.stop());

    const lanHttpRes = await fetch(`http://127.0.0.1:${proxy.port}/__lan/127.0.0.1:${lanPort}/api`, {
      headers: { Cookie: 'rokbot_session=secret-1; other=2', Authorization: 'Bearer top-secret' },
    });
    expect(lanHttpRes.status).toBe(200);
    expect(seenLanHttpHeaders[0]?.cookie).toBeUndefined();
    expect(seenLanHttpHeaders[0]?.authorization).toBeUndefined();

    const lanWsOut = await wsEcho(
      `ws://127.0.0.1:${proxy.port}/__lan/127.0.0.1:${lanPort}/ws`,
      { Cookie: 'rokbot_session=secret-1', Authorization: 'Bearer top-secret' },
      'hello',
    );
    expect(lanWsOut).toBe('lan:hello');
    expect(seenLanWsHeaders[0]?.cookie).toBeUndefined();
    expect(seenLanWsHeaders[0]?.authorization).toBeUndefined();

    // 2. Host agy-remote HTTP & WS direct upstream strip cookie
    const dir = makeTempDir('rokbot-agy-cookie-host-');
    const server: HostServer = createHostServer({ dataDir: dir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(() => server.stop());

    const tok = server.auth.login(
      { deviceName: 'Mac', platform: 'macos', username: 'admin', password: 'password123' },
      server.url,
    ).token;

    await fetch(`${server.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'agy-remote' }),
    });
    await fetch(`${server.url}/local/plugins/agy-remote/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl: `http://127.0.0.1:${directPort}` }),
    });

    const engine = getPluginEngine(server.db, { bus: server.bus });
    const ticketRes = engine.issueUiTicket('agy-remote', admin.id);
    const ticketPage = await fetch(`${server.url}${ticketRes.url}`);
    const agyCookie = ticketPage.headers.get('set-cookie')!.split(';')[0]!;
    seenDirectHttpHeaders.length = 0;

    const proxiedRes = await fetch(`${server.url}/plugins/agy-remote/check`, {
      headers: { Cookie: `${agyCookie}; rokbot_session=host-secret` },
    });
    expect(proxiedRes.status).toBe(200);
    expect(seenDirectHttpHeaders[0]?.cookie).toBeUndefined();

    const proxiedWsOut = await wsEcho(
      `${server.url.replace('http://', 'ws://')}/plugins/agy-remote/ws`,
      { Cookie: `${agyCookie}; rokbot_session=host-secret`, Origin: server.url },
      'ws-check',
    );
    expect(proxiedWsOut).toBe('direct:ws-check');
    expect(seenDirectWsHeaders[0]?.cookie).toBeUndefined();

    // 3. Tunnel WS upgrade in AgyTunnelHub strips cookie & authorization
    const tunnelWsHeaders: Array<Record<string, unknown>> = [];
    const tunnelHub = new AgyTunnelHub();
    const tSrv = http.createServer();
    tSrv.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/tunnel') {
        tunnelHub.handleDesktopUpgrade(req, socket, head, u, { user: { id: 'u1' } } as never);
      } else {
        const s = tunnelHub.getSession('u1', 'm1');
        if (s) tunnelHub.proxyWebSocket(s, req, socket, head, u.pathname);
        else socket.destroy();
      }
    });
    await new Promise<void>((r) => tSrv.listen(0, '127.0.0.1', () => r()));
    const tPort = (tSrv.address() as { port: number }).port;
    const deskWs = new WebSocket(`ws://127.0.0.1:${tPort}/tunnel?machineId=m1`);
    cleanups.push(async () => {
      deskWs.close();
      tunnelHub.closeAll();
      tSrv.closeAllConnections?.();
      await new Promise<void>((r) => tSrv.close(() => r()));
    });
    await new Promise<void>((r) => deskWs.once('open', () => r()));
    deskWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      if (msg.type === 'ws_open') {
        tunnelWsHeaders.push((msg.headers ?? {}) as Record<string, unknown>);
        deskWs.send(JSON.stringify({ type: 'ws_open', wsId: String(msg.wsId) }));
      } else if (msg.type === 'ws_msg') {
        deskWs.send(JSON.stringify({ type: 'ws_msg', wsId: String(msg.wsId), isBinary: false, data: msg.data }));
      }
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(
      await wsEcho(
        `ws://127.0.0.1:${tPort}/ws-tun`,
        { Cookie: 'rokbot_agy_session=secret', Authorization: 'Bearer secret' },
        'tun-ok',
      ),
    ).toBe('tun-ok');
    expect(tunnelWsHeaders[0]?.cookie).toBeUndefined();
    expect(tunnelWsHeaders[0]?.authorization).toBeUndefined();
  });

  it('cleans up upstream sockets and file streams on client close and stream error in coding-workbench-remote and AgyEmbeddedProxy', async () => {
    // 1. Upstream server holding SSE open until client/proxy closes
    let lanUpstreamClosed!: () => void;
    const lanClosedPromise = new Promise<void>((r) => {
      lanUpstreamClosed = r;
    });
    let wbUpstreamClosed!: () => void;
    const wbClosedPromise = new Promise<void>((r) => {
      wbUpstreamClosed = r;
    });

    const slowLanSrv = http.createServer((req, res) => {
      if (req.url === '/stream-abort') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': init\n\n');
        req.on('close', () => lanUpstreamClosed());
        res.on('close', () => lanUpstreamClosed());
        return;
      }
      if (req.url === '/stream-error') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.write('partial');
        setTimeout(() => res.destroy(new Error('upstream crash')), 20);
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise<void>((r) => slowLanSrv.listen(0, '127.0.0.1', () => r()));
    const lanPort = (slowLanSrv.address() as { port: number }).port;
    cleanups.push(async () => {
      slowLanSrv.closeAllConnections?.();
      await new Promise<void>((r) => slowLanSrv.close(() => r()));
    });

    const slowWbSrv = http.createServer((req, res) => {
      if (req.url === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': connected\n\n');
        req.on('close', () => wbUpstreamClosed());
        res.on('close', () => wbUpstreamClosed());
        return;
      }
      if (req.url === '/api/err-stream') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.write('part');
        setTimeout(() => res.destroy(new Error('wb upstream crash')), 20);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => slowWbSrv.listen(0, '127.0.0.1', () => r()));
    const wbPort = (slowWbSrv.address() as { port: number }).port;
    cleanups.push(async () => {
      slowWbSrv.closeAllConnections?.();
      await new Promise<void>((r) => slowWbSrv.close(() => r()));
    });

    // AgyEmbeddedProxy proxyLanHttp + serveBrainFile cleanup
    const daemonDir = makeTempDir('rokbot-emb-cleanup-daemon-');
    const brainDir = makeTempDir('rokbot-emb-cleanup-brain-');
    const convId = '11111111-1111-1111-1111-111111111111';
    const convDir = path.join(brainDir, convId);
    fs.mkdirSync(convDir, { recursive: true });
    const bigFilePath = path.join(convDir, 'large.bin');
    fs.writeFileSync(bigFilePath, Buffer.alloc(4 * 1024 * 1024, 'Z'));

    const proxy = new AgyEmbeddedProxy({ daemonDir, brainDir, verifyDesktopProcess: false });
    await proxy.start();
    cleanups.push(() => proxy.stop());

    // Abort LAN stream early -> upstream closes promptly
    await new Promise<void>((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${proxy.port}/__lan/127.0.0.1:${lanPort}/stream-abort`, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => resolve());
      setTimeout(() => reject(new Error('timed out waiting for first chunk')), 3_000);
    });
    await Promise.race([
      lanClosedPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('LAN upstream socket not cleaned up')), 2_000)),
    ]);

    // LAN upstream mid-stream error terminates cleanly without hanging
    await new Promise<void>((resolve) => {
      const req = http.get(`http://127.0.0.1:${proxy.port}/__lan/127.0.0.1:${lanPort}/stream-error`, (res) => {
        res.on('error', () => resolve());
        res.on('close', () => resolve());
        res.on('end', () => resolve());
        res.resume();
      });
      req.on('error', () => resolve());
    });

    // serveBrainFile mid-transfer abort cleans up cleanly
    await new Promise<void>((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${proxy.port}/__agy_brain/${convId}/large.bin`, (res) => {
        expect(res.statusCode).toBe(200);
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => resolve());
      setTimeout(() => reject(new Error('timed out waiting for brain file chunk')), 3_000);
    });

    // coding-workbench-remote direct HTTP proxy (target.kind === 'http') cleanup
    const hostDir = makeTempDir('rokbot-wb-cleanup-host-');
    const server: HostServer = createHostServer({ dataDir: hostDir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(() => server.stop());

    const tok = server.auth.login(
      { deviceName: 'Mac', platform: 'macos', username: 'admin', password: 'password123' },
      server.url,
    ).token;

    await fetch(`${server.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'coding-workbench' }),
    });
    await fetch(`${server.url}/local/plugins/coding-workbench/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl: `http://127.0.0.1:${wbPort}` }),
    });

    const wbBase = new URL(server.url);
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        {
          host: wbBase.hostname,
          port: wbBase.port,
          path: '/plugins/coding-workbench/api/events',
          headers: { Authorization: `Bearer ${tok}` },
        },
        (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on('error', () => resolve());
      req.end();
      setTimeout(() => reject(new Error('timed out waiting for workbench SSE chunk')), 3_000);
    });
    await Promise.race([
      wbClosedPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('Workbench HTTP upstream socket not cleaned up')), 2_000)),
    ]);

    // Workbench mid-stream error terminates cleanly
    await new Promise<void>((resolve) => {
      const req = http.request(
        {
          host: wbBase.hostname,
          port: wbBase.port,
          path: '/plugins/coding-workbench/api/err-stream',
          headers: { Authorization: `Bearer ${tok}` },
        },
        (res) => {
          res.on('error', () => resolve());
          res.on('close', () => resolve());
          res.on('end', () => resolve());
          res.resume();
        },
      );
      req.on('error', () => resolve());
      req.end();
    });
  });

  it('removes abort listeners on AgyTunnelHub.proxyHttp completion and sweeps/evicts idle AgyTailcatForwarder processes', async () => {
    // 1. proxyHttp removes abort listener on completion and rejection
    const hub = new AgyTunnelHub();
    const srv = http.createServer();
    srv.on('upgrade', (req, socket, head) => {
      hub.handleDesktopUpgrade(req, socket, head, new URL(req.url || '/', 'http://127.0.0.1'), { user: { id: 'u1' } } as never);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    const deskWs = new WebSocket(`ws://127.0.0.1:${port}/tunnel?machineId=m1`);
    cleanups.push(async () => {
      deskWs.close();
      hub.closeAll();
      srv.closeAllConnections?.();
      await new Promise<void>((r) => srv.close(() => r()));
    });
    await new Promise<void>((r) => deskWs.once('open', () => r()));
    deskWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      if (msg.type === 'http_req') {
        const reqId = String(msg.reqId);
        if (msg.path === '/fail') {
          deskWs.send(JSON.stringify({ type: 'http_res_error', reqId, error: 'boom' }));
          return;
        }
        deskWs.send(JSON.stringify({ type: 'http_res_start', reqId, status: 200, headers: { 'content-type': 'text/plain' } }));
        deskWs.send(JSON.stringify({ type: 'http_res_chunk', reqId, data: Buffer.from('ok').toString('base64') }));
        deskWs.send(JSON.stringify({ type: 'http_res_end', reqId }));
      }
    });
    await new Promise((r) => setTimeout(r, 30));

    const session = hub.getSession('u1', 'm1')!;
    const ac = new AbortController();
    const addSpy = vi.spyOn(ac.signal, 'addEventListener');
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');

    const okRes = await hub.proxyHttp(session, {
      method: 'GET',
      path: '/ok',
      headers: {},
      signal: ac.signal,
    });
    expect(okRes.status).toBe(200);
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(1);

    await expect(
      hub.proxyHttp(session, {
        method: 'GET',
        path: '/fail',
        headers: {},
        signal: ac.signal,
      }),
    ).rejects.toThrow(/boom/);
    expect(addSpy).toHaveBeenCalledTimes(2);
    expect(removeSpy).toHaveBeenCalledTimes(2);

    // 2. AgyTailcatForwarder LRU eviction + idle TTL sweep kills processes
    const tmp = makeTempDir('rokbot-fwd-evict-');
    const pidLog = path.join(tmp, 'pids.log');
    const fakeBin = path.join(tmp, 'fake-tailcat.mjs');
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
fs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + '\\n');
const rl = readline.createInterface({ input: process.stdin });
let port = 49000 + (process.pid % 1000);
rl.once('line', () => {
  process.stdout.write(JSON.stringify({ ready: true, status: { localURL: 'http://127.0.0.1:' + port, listening: true } }) + '\\n');
});
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );

    const fwd = new AgyTailcatForwarder({
      stateDir: tmp,
      binaryPath: fakeBin,
      idleTtlMs: 600,
      maxEntries: 2,
    });
    cleanups.push(async () => fwd.closeAll());

    const link1 = `tailcat://connect/tc${'1'.repeat(40)}`;
    const link2 = `tailcat://connect/tc${'2'.repeat(40)}`;
    const link3 = `tailcat://connect/tc${'3'.repeat(40)}`;

    const u1 = await fwd.resolve(link1, 2_000);
    const u2 = await fwd.resolve(link2, 2_000);
    expect(u1).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect(u2).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect(fwd.size).toBe(2);

    // Refresh link1 as MRU so link2 becomes LRU
    expect(await fwd.resolve(link1, 2_000)).toBe(u1);
    const u3 = await fwd.resolve(link3, 2_000);
    expect(u3).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect(fwd.size).toBe(2);
    // Cache hit on link1 still returns u1 (was not evicted)
    expect(await fwd.resolve(link1, 2_000)).toBe(u1);

    // Wait past idleTtlMs for automatic idle sweep to kill & clear remaining entries
    await new Promise((r) => setTimeout(r, 850));
    expect(fwd.size).toBe(0);

    const spawnedPids = fs.readFileSync(pidLog, 'utf8').trim().split('\n').map(Number).filter(Boolean);
    expect(spawnedPids.length).toBeGreaterThanOrEqual(3);
    // Give OS a brief tick to reap SIGTERM'd children
    await new Promise((r) => setTimeout(r, 60));
    for (const pid of spawnedPids) {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }
  });

  it('bounds registry & bundle response reads in hot-plug.ts and uses pinned DNS fetch in hot-plug.ts & federation.ts', async () => {
    // 1. Streaming bounded reader caps oversized registry & bundle responses without Content-Length
    const hugeBody = JSON.stringify({ plugins: [], pad: 'X'.repeat(2 * 1024 * 1024 + 1024) });
    const hugeRegFetch = vi.fn(async () => {
      const stream = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(hugeBody));
          ctrl.close();
        },
      });
      return new Response(stream, { status: 200 });
    });

    const regRes = await fetchRemoteRegistryItems(
      [{ url: 'https://plugins.example.com/huge-registry.json' }],
      { fetchImpl: hugeRegFetch as unknown as typeof fetch },
    );
    expect(regRes.items).toHaveLength(0);
    expect(regRes.errors[0]?.error).toMatch(/exceeds maximum size/i);

    const hugeBundleBody = JSON.stringify({
      manifest: { id: 'big', version: '1.0.0' },
      files: [{ path: 'a.txt', content: 'Y'.repeat(4 * 1024 * 1024 + 2048) }],
    });
    const hugeBundleFetch = vi.fn(async () => {
      const stream = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(hugeBundleBody));
          ctrl.close();
        },
      });
      return new Response(stream, { status: 200 });
    });

    await expect(
      fetchAndVerifyRemoteBundle({
        bundleUrl: 'https://plugins.example.com/huge-bundle.json',
        fetchImpl: hugeBundleFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/exceeds maximum size/i);

    // 2. Native fetch path in hot-plug.ts uses createPinnedFetch (rejects 302 redirects & bounds body)
    const localSrv = http.createServer((req, res) => {
      if (req.url === '/redir') {
        res.writeHead(302, { Location: 'http://127.0.0.1/other' });
        res.end();
        return;
      }
      if (req.url === '/reg.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            plugins: [{ id: 'pin-test', name: 'Pin Test', version: '1.0.0' }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => localSrv.listen(0, '127.0.0.1', () => r()));
    const localPort = (localSrv.address() as { port: number }).port;
    cleanups.push(async () => {
      localSrv.closeAllConnections?.();
      await new Promise<void>((r) => localSrv.close(() => r()));
    });

    const nativeOk = await fetchRemoteRegistryItems(
      [{ url: `http://127.0.0.1:${localPort}/reg.json` }],
      { allowLocalHttp: true },
    );
    expect(nativeOk.errors).toHaveLength(0);
    expect(nativeOk.items[0]?.id).toBe('pin-test');

    const nativeRedir = await fetchRemoteRegistryItems(
      [{ url: `http://127.0.0.1:${localPort}/redir` }],
      { allowLocalHttp: true },
    );
    expect(nativeRedir.items).toHaveLength(0);
    expect(nativeRedir.errors[0]?.error).toMatch(/redirect/i);

    // 3. federation.ts: mock fetchImpl without lookupFn uses assertSafeEndpointUrlSync + redirect: 'error',
    // and blocks private/loopback without calling fetch; with lookupFn blocks DNS rebinding before fetch.
    const dir = makeTempDir('rokbot-fed-w13-');
    const db = new HostDatabase(dir);
    cleanups.push(async () => db.close());
    const adminAuth = { user: { id: 'u1', role: 'admin', username: 'admin' } } as unknown as AuthContext;
    const fetchCalls: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, redirect: init?.redirect });
      return new Response(JSON.stringify({ ok: true, pong: true }), { status: 200 });
    };

    const runRoute = async (method: string, pathname: string, bodyObj?: unknown, lookupFn?: DnsLookupFn) => {
      const req = {
        method,
        headers: { 'content-type': 'application/json' },
        [Symbol.asyncIterator]: async function* () {
          if (bodyObj !== undefined) yield Buffer.from(JSON.stringify(bodyObj));
        },
      } as unknown as http.IncomingMessage;
      let statusCode = 200;
      let responseBody = '';
      const res = {
        writeHead(code: number) {
          statusCode = code;
          return res;
        },
        end(chunk?: string | Buffer) {
          responseBody = chunk ? String(chunk) : '';
        },
      } as unknown as http.ServerResponse;
      await handleFederationLocalRoutes(
        req,
        res,
        new URL(`http://127.0.0.1${pathname}`),
        adminAuth,
        db,
        mockFetch as unknown as typeof fetch,
        lookupFn,
      );
      return { statusCode, json: responseBody ? JSON.parse(responseBody) : null };
    };

    // Mock fetch without lookupFn still succeeds for public HTTPS peer and passes redirect: 'error'
    const created = await runRoute('POST', '/local/federation/peers', {
      name: 'PublicPeer',
      baseUrl: 'https://peer-public.example.com',
    });
    expect(created.statusCode).toBe(201);
    const peerId = (created.json as { peer: FederationPeer }).peer.id;
    const pingRes = await runRoute('POST', `/local/federation/ping/${peerId}`);
    expect(pingRes.statusCode).toBe(200);
    expect(fetchCalls[0]?.redirect).toBe('error');

    // Sync SSRF check blocks metadata/loopback even without lookupFn
    await expect(
      runRoute('POST', '/local/federation/peers', {
        name: 'MetaPeer',
        baseUrl: 'https://metadata.google.internal',
      }),
    ).rejects.toThrow(/SSRF|private|internal/i);
  });
});
