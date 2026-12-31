import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { AgyEmbeddedProxy } from '../src/plugins/agy-embedded-proxy.js';
import { AgyTunnelHub, DEFAULT_TUNNEL_MAX_BUFFERED_BYTES } from '../src/plugins/agy-tunnel.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { resolveAllowedCorsOrigin } from '../src/util/http.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function expectWsRejected(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      ws.close();
      reject(new Error(`Expected WebSocket upgrade to be rejected for ${url}`));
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

async function wsEcho(url: string, headers: Record<string, string>, payload: string): Promise<string> {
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

describe('Plugin CSRF, cross-port Origin / WS protection, CORS hardening & proxy buffer caps', () => {
  it('hardens resolveAllowedCorsOrigin and applyCors against untrusted cross-port loopback origins', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cors-hardening-'));
    const server = createHostServer({ dataDir: dir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const hostUrl = new URL(server.url);
    const sameOrigin = `${hostUrl.protocol}//${hostUrl.host}`;
    const crossPortOrigin = `http://localhost:5173`;
    const crossPortLoopback = `http://127.0.0.1:5173`;

    // Unit-level resolveAllowedCorsOrigin checks
    expect(
      resolveAllowedCorsOrigin({ headers: { origin: crossPortOrigin, host: hostUrl.host } } as never),
    ).toBeNull();
    expect(
      resolveAllowedCorsOrigin({ headers: { origin: crossPortLoopback, host: hostUrl.host } } as never),
    ).toBeNull();
    expect(
      resolveAllowedCorsOrigin({ headers: { origin: crossPortOrigin, host: `localhost:${hostUrl.port}` } } as never),
    ).toBeNull();
    expect(
      resolveAllowedCorsOrigin({ headers: { origin: sameOrigin, host: hostUrl.host } } as never),
    ).toBe(sameOrigin);
    expect(
      resolveAllowedCorsOrigin({ headers: { origin: 'rokbot-app://app', host: hostUrl.host } } as never),
    ).toBe('rokbot-app://app');
    expect(
      resolveAllowedCorsOrigin({ headers: { origin: 'file://', host: hostUrl.host } } as never),
    ).toBe('file://');

    // Cross-port loopback does NOT get ACAO or ACAC on /api/*, /plugins/*, or OPTIONS preflight
    for (const reqPath of ['/health', '/api/listAgents', '/plugins/coding-workbench/', '/plugins/agy-remote/']) {
      const getRes = await fetch(`${server.url}${reqPath}`, {
        headers: { Origin: crossPortOrigin },
      });
      expect(getRes.headers.get('access-control-allow-origin')).toBeNull();
      expect(getRes.headers.get('access-control-allow-credentials')).toBeNull();

      const optRes = await fetch(`${server.url}${reqPath}`, {
        method: 'OPTIONS',
        headers: { Origin: crossPortOrigin, 'Access-Control-Request-Method': 'POST' },
      });
      expect(optRes.status).toBe(204);
      expect(optRes.headers.get('access-control-allow-origin')).toBeNull();
      expect(optRes.headers.get('access-control-allow-credentials')).toBeNull();
    }

    // Even app:// does NOT get Access-Control-Allow-Credentials: true on /plugins/*
    const appPluginRes = await fetch(`${server.url}/plugins/coding-workbench/`, {
      headers: { Origin: 'rokbot-app://app' },
    });
    expect(appPluginRes.headers.get('access-control-allow-credentials')).toBeNull();
    expect(appPluginRes.headers.get('access-control-allow-origin')).toBeNull();

    // app:// DOES still get ACAO + ACAC on /api/*
    const appApiRes = await fetch(`${server.url}/health`, {
      headers: { Origin: 'rokbot-app://app' },
    });
    expect(appApiRes.headers.get('access-control-allow-origin')).toBe('rokbot-app://app');
    expect(appApiRes.headers.get('access-control-allow-credentials')).toBe('true');

    // Same-origin gets ACAO + ACAC on both /health and /plugins/*
    const samePluginRes = await fetch(`${server.url}/plugins/coding-workbench/`, {
      headers: { Origin: sameOrigin },
    });
    expect(samePluginRes.headers.get('access-control-allow-origin')).toBe(sameOrigin);
    expect(samePluginRes.headers.get('access-control-allow-credentials')).toBe('true');

    // Admin setup rejects untrusted cross-port Origin
    const badAdminOrigin = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: {
        Origin: crossPortOrigin,
        'Content-Type': 'application/json',
        'x-rokbot-csrf': '1',
      },
      body: JSON.stringify({ username: 'admin', password: 'password123' }),
    });
    expect(badAdminOrigin.status).toBe(403);
  });

  it('blocks cookie-authenticated CSRF mutations and WS hijacking on /plugins/coding-workbench/* while preserving same-origin and Bearer flows', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-wb-csrf-'));
    const server: HostServer = createHostServer({ dataDir: dir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const bearerTok = server.auth.login(
      { deviceName: 'Mac', platform: 'macos', username: 'admin', password: 'password123' },
      server.url,
    ).token;

    const webLogin = await fetch(`${server.url}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceName: 'Browser',
        platform: 'web',
        clientKind: 'web',
        clientDeviceId: 'wb-browser-1',
        username: 'admin',
        password: 'password123',
      }),
    });
    const webCookie = webLogin.headers.get('set-cookie')!.split(';')[0]!;

    await fetch(`${server.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearerTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'coding-workbench' }),
    });

    const upstreamCalls: string[] = [];
    const tunnelWs = new WebSocket(
      `${server.url.replace('http://', 'ws://')}/local/plugins/coding-workbench/proxy-tunnel?machineId=wb-mac`,
      { headers: { Authorization: `Bearer ${bearerTok}` } },
    );
    tunnelWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      if (msg.type === 'welcome') {
        tunnelWs.send(JSON.stringify({ type: 'hello', label: 'WB Mac', platform: 'darwin', hubOnline: true }));
        return;
      }
      if (msg.type === 'http_req') {
        const reqId = String(msg.reqId);
        upstreamCalls.push(`${String(msg.method)} ${String(msg.path)}`);
        tunnelWs.send(
          JSON.stringify({
            type: 'http_res_start',
            reqId,
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
        tunnelWs.send(
          JSON.stringify({
            type: 'http_res_chunk',
            reqId,
            data: Buffer.from(JSON.stringify({ ok: true })).toString('base64'),
          }),
        );
        tunnelWs.send(JSON.stringify({ type: 'http_res_end', reqId }));
        return;
      }
      if (msg.type === 'ws_open') {
        tunnelWs.send(JSON.stringify({ type: 'ws_open', wsId: String(msg.wsId) }));
        return;
      }
      if (msg.type === 'ws_msg') {
        const text = Buffer.from(String(msg.data ?? ''), 'base64').toString('utf8');
        tunnelWs.send(
          JSON.stringify({
            type: 'ws_msg',
            wsId: String(msg.wsId),
            isBinary: false,
            data: Buffer.from(`wb-echo:${text}`, 'utf8').toString('base64'),
          }),
        );
      }
    });
    await new Promise<void>((r) => tunnelWs.once('open', () => r()));
    await new Promise((r) => setTimeout(r, 50));
    cleanups.push(async () => {
      tunnelWs.close();
    });

    const engine = getPluginEngine(server.db, { bus: server.bus });
    const ticketRes = engine.issueUiTicket('coding-workbench', admin.id);
    const uiRes = await fetch(`${server.url}${ticketRes.url}`);
    expect(uiRes.status).toBe(200);
    const wbCookie = uiRes.headers.get('set-cookie')!.split(';')[0]!;
    expect(wbCookie).toContain('rokbot_wb_session=');

    const sameOrigin = server.url;
    const wbMutationUrl = `${server.url}/plugins/coding-workbench/api/threads`;
    const callsBefore = upstreamCalls.length;

    // Cross-port / cross-site cookie-authenticated mutations must be blocked before hitting upstream
    for (const badHeaders of [
      { Cookie: wbCookie, Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
      { Cookie: wbCookie, 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
      { Cookie: wbCookie, 'Sec-Fetch-Site': 'same-site', 'Content-Type': 'application/json' },
      { Cookie: wbCookie, Origin: 'null', 'Content-Type': 'application/json' },
      { Cookie: wbCookie, Referer: 'http://localhost:5173/evil', 'Content-Type': 'application/json' },
      { Cookie: webCookie, 'x-rokbot-web': '1', Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
    ]) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const res = await fetch(wbMutationUrl, {
          method,
          headers: badHeaders,
          body: JSON.stringify({ title: 'csrf' }),
        });
        expect(res.status).toBe(403);
      }
    }
    expect(upstreamCalls.length).toBe(callsBefore);

    // Same-origin cookie-authenticated mutation succeeds
    const okSameOrigin = await fetch(wbMutationUrl, {
      method: 'POST',
      headers: {
        Cookie: wbCookie,
        Origin: sameOrigin,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'legit' }),
    });
    expect(okSameOrigin.status).toBe(200);

    // Bearer-authenticated mutation succeeds even with cross-origin Origin / Sec-Fetch-Site
    const okBearer = await fetch(wbMutationUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearerTok}`,
        Origin: 'http://localhost:5173',
        'Sec-Fetch-Site': 'cross-site',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'bearer' }),
    });
    expect(okBearer.status).toBe(200);

    // WebSocket upgrade hijacking checks
    const wbWsUrl = `${server.url.replace('http://', 'ws://')}/plugins/coding-workbench/api/terminal`;
    expect(await expectWsRejected(wbWsUrl, { Cookie: wbCookie, Origin: 'http://localhost:5173' })).toBe(403);
    expect(await expectWsRejected(wbWsUrl, { Cookie: webCookie, Origin: 'http://localhost:5173' })).toBe(403);
    expect(await expectWsRejected(wbWsUrl, { Cookie: wbCookie, 'Sec-Fetch-Site': 'cross-site' })).toBe(403);
    expect(await expectWsRejected(wbWsUrl, { Cookie: wbCookie, 'Sec-Fetch-Site': 'same-site' })).toBe(403);
    expect(await expectWsRejected(wbWsUrl, { Cookie: wbCookie, Origin: 'null' })).toBe(403);

    // Same-origin cookie WS succeeds
    expect(
      await wsEcho(wbWsUrl, { Cookie: wbCookie, Origin: sameOrigin, 'Sec-Fetch-Site': 'same-origin' }, 'hi'),
    ).toBe('wb-echo:hi');

    // Bearer WS with cross-origin Origin succeeds
    expect(
      await wsEcho(wbWsUrl, { Authorization: `Bearer ${bearerTok}`, Origin: 'https://mobile.example.com' }, 'hi-bearer'),
    ).toBe('wb-echo:hi-bearer');
  });

  it('blocks cookie-authenticated CSRF mutations and WS hijacking on /plugins/agy-remote/* while preserving same-origin and Bearer flows', async () => {
    const mockUpstream = http.createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head></head><body>AGY</body></html>');
        return;
      }
      if (req.url === '/__agy_caffeinate' && req.method !== 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, method: req.method }));
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    const wss = new WebSocketServer({ server: mockUpstream, path: '/ws-echo' });
    wss.on('connection', (ws) => ws.on('message', (d) => ws.send(`agy-echo:${d.toString()}`)));
    await new Promise<void>((r) => mockUpstream.listen(0, '127.0.0.1', () => r()));
    const upstreamUrl = `http://127.0.0.1:${(mockUpstream.address() as { port: number }).port}`;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-agy-csrf-'));
    const server = createHostServer({ dataDir: dir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      wss.close();
      await new Promise<void>((r) => mockUpstream.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const bearerTok = server.auth.login(
      { deviceName: 'Mac', platform: 'macos', username: 'admin', password: 'password123' },
      server.url,
    ).token;

    const webLogin = await fetch(`${server.url}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceName: 'Browser',
        platform: 'web',
        clientKind: 'web',
        clientDeviceId: 'agy-browser-1',
        username: 'admin',
        password: 'password123',
      }),
    });
    const webCookie = webLogin.headers.get('set-cookie')!.split(';')[0]!;

    await fetch(`${server.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearerTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'agy-remote' }),
    });
    await fetch(`${server.url}/local/plugins/agy-remote/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${bearerTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ upstreamUrl }),
    });

    const engine = getPluginEngine(server.db, { bus: server.bus });
    const ticketRes = engine.issueUiTicket('agy-remote', admin.id);
    const uiRes = await fetch(`${server.url}${ticketRes.url}`);
    expect(uiRes.status).toBe(200);
    const agyCookie = uiRes.headers.get('set-cookie')!.split(';')[0]!;
    expect(agyCookie).toContain('rokbot_agy_session=');

    const sameOrigin = server.url;
    const agyMutUrl = `${server.url}/plugins/agy-remote/__agy_caffeinate`;

    for (const badHeaders of [
      { Cookie: agyCookie, Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
      { Cookie: agyCookie, 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
      { Cookie: agyCookie, 'Sec-Fetch-Site': 'same-site', 'Content-Type': 'application/json' },
      { Cookie: agyCookie, Origin: 'null', 'Content-Type': 'application/json' },
      { Cookie: webCookie, 'x-rokbot-web': '1', Origin: 'http://localhost:5173', 'Content-Type': 'application/json' },
    ]) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const res = await fetch(agyMutUrl, {
          method,
          headers: badHeaders,
          body: JSON.stringify({ enabled: true }),
        });
        expect(res.status).toBe(403);
      }
    }

    const okSame = await fetch(agyMutUrl, {
      method: 'POST',
      headers: {
        Cookie: agyCookie,
        Origin: sameOrigin,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ enabled: true }),
    });
    expect(okSame.status).toBe(200);

    const okBearer = await fetch(agyMutUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearerTok}`,
        Origin: 'http://localhost:5173',
        'Sec-Fetch-Site': 'cross-site',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ enabled: true }),
    });
    expect(okBearer.status).toBe(200);

    const agyWsUrl = `${server.url.replace('http://', 'ws://')}/plugins/agy-remote/ws-echo`;
    expect(await expectWsRejected(agyWsUrl, { Cookie: agyCookie, Origin: 'http://localhost:5173' })).toBe(403);
    expect(await expectWsRejected(agyWsUrl, { Cookie: webCookie, Origin: 'http://localhost:5173' })).toBe(403);
    expect(await expectWsRejected(agyWsUrl, { Cookie: agyCookie, 'Sec-Fetch-Site': 'cross-site' })).toBe(403);
    expect(await expectWsRejected(agyWsUrl, { Cookie: agyCookie, 'Sec-Fetch-Site': 'same-site' })).toBe(403);

    expect(
      await wsEcho(agyWsUrl, { Cookie: agyCookie, Origin: sameOrigin, 'Sec-Fetch-Site': 'same-origin' }, 'ping'),
    ).toBe('agy-echo:ping');
    expect(
      await wsEcho(agyWsUrl, { Authorization: `Bearer ${bearerTok}`, Origin: 'https://mobile.example.com' }, 'ping-b'),
    ).toBe('agy-echo:ping-b');
  });

  it('caps buffered upstream HTML/manifest/i18n/tunnel responses and pending WS queue cleanly without OOM', async () => {
    // 1. Direct upstream > 16 MiB HTML/manifest in agy-remote/http-proxy.ts returns 502 cleanly
    const over16M = 16 * 1024 * 1024 + 64 * 1024;
    const chunk256K = Buffer.alloc(256 * 1024, 'A');
    const hugeUpstream = http.createServer((req, res) => {
      if (req.url === '/declared-huge') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(over16M),
        });
        res.end();
        return;
      }
      if (req.url === '/chunked-huge' || req.url === '/__agy_manifest.webmanifest') {
        res.writeHead(200, {
          'Content-Type': req.url === '/__agy_manifest.webmanifest' ? 'application/manifest+json' : 'text/html; charset=utf-8',
        });
        let sent = 0;
        const pump = () => {
          while (sent < over16M && !res.destroyed) {
            sent += chunk256K.length;
            if (!res.write(chunk256K)) {
              res.once('drain', pump);
              return;
            }
          }
          if (!res.destroyed) res.end();
        };
        pump();
        return;
      }
      if (req.url === '/i18n/en.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        let sent = 0;
        while (sent < 128 * 1024 && !res.destroyed) {
          sent += 32 * 1024;
          res.write('x'.repeat(32 * 1024));
        }
        res.end();
        return;
      }
      if (req.url === '/lan-huge') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html>' + 'L'.repeat(128 * 1024) + '</html>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html>' + 'H'.repeat(128 * 1024) + '</html>');
    });
    await new Promise<void>((r) => hugeUpstream.listen(0, '127.0.0.1', () => r()));
    const hugePort = (hugeUpstream.address() as { port: number }).port;
    const hugeUrl = `http://127.0.0.1:${hugePort}`;
    cleanups.push(
      () =>
        new Promise<void>((r) => {
          hugeUpstream.closeAllConnections?.();
          hugeUpstream.close(() => r());
        }),
    );

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cap-'));
    const server = createHostServer({ dataDir: dir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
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
      body: JSON.stringify({ upstreamUrl: hugeUrl }),
    });

    const declaredRes = await fetch(`${server.url}/plugins/agy-remote/declared-huge`, {
      headers: { Authorization: `Bearer ${tok}` },
    });
    expect(declaredRes.status).toBe(502);

    const chunkedHtmlRes = await fetch(`${server.url}/plugins/agy-remote/chunked-huge`, {
      headers: { Authorization: `Bearer ${tok}` },
    });
    expect(chunkedHtmlRes.status).toBe(502);

    const chunkedManifestRes = await fetch(`${server.url}/plugins/agy-remote/__agy_manifest.webmanifest`, {
      headers: { Authorization: `Bearer ${tok}` },
    });
    expect(chunkedManifestRes.status).toBe(502);

    // 2. AgyEmbeddedProxy caps hub HTML, LAN HTML, and i18n JSON buffering with 502
    const daemonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-emb-cap-'));
    fs.writeFileSync(
      path.join(daemonDir, 'hub_cap.json'),
      JSON.stringify({ pid: process.pid, httpPort: hugePort, csrfToken: 'tok-cap' }),
    );
    const embProxy = new AgyEmbeddedProxy({
      daemonDir,
      verifyDesktopProcess: false,
      maxBufferedResponseBytes: 32 * 1024,
    });
    const embUrl = await embProxy.start();
    cleanups.push(async () => {
      await embProxy.stop();
      fs.rmSync(daemonDir, { recursive: true, force: true });
    });

    expect((await fetch(`${embUrl}/`)).status).toBe(502);
    expect((await fetch(`${embUrl}/__lan/127.0.0.1:${hugePort}/lan-huge`)).status).toBe(502);
    expect((await fetch(`${embUrl}/i18n/en.json`)).status).toBe(502);

    // 3. AgyTunnelHub caps non-streamed buffered responses (default 16 MiB and custom) & pre-open WS queue
    expect(DEFAULT_TUNNEL_MAX_BUFFERED_BYTES).toBe(16 * 1024 * 1024);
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

    const abortsSeen: string[] = [];
    await new Promise<void>((r) => deskWs.once('open', () => r()));
    deskWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      if (msg.type === 'http_req') {
        const reqId = String(msg.reqId);
        deskWs.send(JSON.stringify({ type: 'http_res_start', reqId, status: 200, headers: { 'content-type': 'text/html' } }));
        const part = Buffer.alloc(16 * 1024, 'B').toString('base64');
        for (let i = 0; i < 4; i++) {
          deskWs.send(JSON.stringify({ type: 'http_res_chunk', reqId, data: part }));
        }
        deskWs.send(JSON.stringify({ type: 'http_res_end', reqId }));
      } else if (msg.type === 'http_abort') {
        abortsSeen.push(String(msg.reqId));
      }
      // Intentionally do NOT reply with ws_open so client frames queue in pendingOut
    });
    await new Promise((r) => setTimeout(r, 40));

    const session = tunnelHub.getSession('u1', 'm1')!;
    await expect(
      tunnelHub.proxyHttp(session, {
        method: 'GET',
        path: '/huge',
        headers: {},
        maxBufferedBytes: 32 * 1024,
      }),
    ).rejects.toThrow(/exceeded/);
    await new Promise((r) => setTimeout(r, 40));
    expect(session.pendingHttp.size).toBe(0);
    expect(abortsSeen.length).toBe(1);

    // Pre-open WS queue > 16 MiB closes cleanly with 1009
    const clientWs = new WebSocket(`ws://127.0.0.1:${tPort}/ws-flood`);
    await new Promise<void>((r) => clientWs.once('open', () => r()));
    const closedPromise = new Promise<number>((resolve) => {
      clientWs.once('close', (code) => resolve(code));
    });
    const bigFrame = Buffer.alloc(4 * 1024 * 1024, 'W');
    for (let i = 0; i < 5; i++) {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(bigFrame);
      }
    }
    const closeCode = await closedPromise;
    expect(closeCode).toBe(1009);
    expect(session.pendingWs.size).toBe(0);
  }, 20_000);
});
