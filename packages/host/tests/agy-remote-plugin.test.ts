import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function setupEnv() {
  let caffEnabled = false;
  const mockAgy = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/__agy_health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          hubOnline: true,
          hubPid: 4242,
          runningCount: 1,
          caffeinate: { enabled: caffEnabled, pid: caffEnabled ? 999 : null, since: caffEnabled ? 1000 : null },
          version: 'test-v1',
        }),
      );
      return;
    }
    if (u.pathname === '/__agy_caffeinate') {
      if (req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { enabled?: boolean };
          caffEnabled = Boolean(body.enabled);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ enabled: caffEnabled, pid: caffEnabled ? 999 : null, since: caffEnabled ? 1000 : null }));
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ enabled: caffEnabled, pid: caffEnabled ? 999 : null, since: caffEnabled ? 1000 : null }));
      return;
    }
    if (u.pathname === '/__agy_lan/ports') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ports: [
            { port: 3000, host: '127.0.0.1', command: 'node', label: 'demo-web', detail: 'vite', url: '/__lan/127.0.0.1:3000/' },
          ],
        }),
      );
      return;
    }
    if (u.pathname === '/__agy_manifest.webmanifest') {
      res.writeHead(200, { 'Content-Type': 'application/manifest+json' });
      res.end(
        JSON.stringify({
          name: '反重力',
          start_url: '/',
          scope: '/',
          icons: [{ src: '/__agy_icon_192.png', sizes: '192x192' }],
        }),
      );
      return;
    }
    if (u.pathname === '/__lan/127.0.0.1:3000/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><head><title>LAN</title></head><body><a href="/__lan/127.0.0.1:3000/app">ok</a></body></html>');
      return;
    }
    if (u.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head><title>Antigravity</title><script src="/main.js?v=1"></script></head><body><div id="root"></div></body></html>',
      );
      return;
    }
    if (u.pathname === '/main.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      res.end('window.__mockMain=true;');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  const wss = new WebSocketServer({ server: mockAgy, path: '/ws-echo' });
  wss.on('connection', (ws) => {
    ws.on('message', (data) => ws.send(`echo:${data.toString()}`));
  });

  await new Promise<void>((resolve) => mockAgy.listen(0, '127.0.0.1', () => resolve()));
  const mockPort = (mockAgy.address() as { port: number }).port;
  const mockUrl = `http://127.0.0.1:${mockPort}`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-agy-plugin-'));
  const server = new HostServer({
    dataDir: dir,
    port: 0,
    host: '127.0.0.1',
    forceDemoLlm: true,
  });
  await server.start(false);

  cleanups.push(async () => {
    await server.stop();
    wss.close();
    await new Promise<void>((resolve) => mockAgy.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const admin = server.auth.createUser({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
    role: 'admin',
  });
  const login = server.auth.login(
    { deviceName: 'Dev', platform: 'desktop', username: admin.username, password: 'password123' },
    server.url,
    '127.0.0.1',
  );

  // Install agy-remote plugin first (strict opt-in; no auto-seeding)
  const installRes = await fetch(`${server.url}/local/plugins/marketplace/install`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pluginId: 'agy-remote' }),
  });
  expect(installRes.status).toBe(200);

  // Point agy-remote plugin at mock upstream
  await fetch(`${server.url}/local/plugins/agy-remote/config`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ upstreamUrl: mockUrl }),
  });

  return { server, token: login.token, mockUrl };
}

describe('agy-remote built-in RokBot plugin', () => {
  it('stays opt-in until installed, gates unauth, proxies HTML/manifest/LAN with cookie auth, forwards WS, and runs actions', async () => {
    const optInDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-agy-plugin-optin-'));
    const server = new HostServer({
      dataDir: optInDir,
      port: 0,
      host: '127.0.0.1',
      forceDemoLlm: true,
    });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(optInDir, { recursive: true, force: true });
    });
    const admin = server.auth.createUser({
      username: 'admin-optin',
      displayName: 'Admin Opt-in',
      password: 'password123',
      role: 'admin',
    });
    const login = server.auth.login(
      { deviceName: 'Dev', platform: 'desktop', username: admin.username, password: 'password123' },
      server.url,
      '127.0.0.1',
    );

    // 0. Before install: marketplace shows installed=false, access returns 403
    const preMarket = (await fetch(`${server.url}/local/plugins/marketplace`, {
      headers: { Authorization: `Bearer ${login.token}` },
    }).then((r) => r.json())) as { items: Array<{ id: string; installed: boolean; enabled: boolean }> };
    const preItem = preMarket.items.find((i) => i.id === 'agy-remote');
    expect(preItem?.installed).toBe(false);
    expect(preItem?.enabled).toBe(false);

    const preAccess = await fetch(`${server.url}/plugins/agy-remote/`, {
      headers: { Authorization: `Bearer ${login.token}` },
    });
    expect(preAccess.status).toBe(403);

    const { server: installedServer, token } = await setupEnv();

    // 1. After install: appears in marketplace as installed & enabled
    const market = (await fetch(`${installedServer.url}/local/plugins/marketplace`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((r) => r.json())) as { items: Array<{ id: string; installed: boolean; enabled: boolean }> };
    const agyItem = market.items.find((i) => i.id === 'agy-remote');
    expect(agyItem?.installed).toBe(true);
    expect(agyItem?.enabled).toBe(true);

    // 2. Unauthenticated access rejected
    const unauth = await fetch(`${installedServer.url}/plugins/agy-remote/`);
    expect(unauth.status).toBe(401);

    // 3. open-remote action returns ticketed /plugins/agy-remote/?ticket=... URL
    const openRes = (await fetch(`${installedServer.url}/local/plugins/agy-remote/action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ actionId: 'open-remote' }),
    }).then((r) => r.json())) as { ok: boolean; openPanelUrl: string };
    expect(openRes.ok).toBe(true);
    expect(openRes.openPanelUrl).toMatch(/^\/plugins\/agy-remote\/\?ticket=/);

    // 4. First visit with ticket sets session cookie & rewrites HTML + injects mount shim
    const htmlRes = await fetch(`${installedServer.url}${openRes.openPanelUrl}`);
    expect(htmlRes.status).toBe(200);
    const setCookie = htmlRes.headers.get('set-cookie') || '';
    expect(setCookie).toContain('rokbot_agy_session=');
    const sessionCookie = setCookie.split(';')[0]!;
    const html = await htmlRes.text();
    expect(html).toContain('__rokbotAgyMountShim');
    expect(html).toContain('rokbot-agy-theme-boot');
    expect(html).toContain('colorScheme = theme');
    expect(html).toContain("initParams.get('theme') || initParams.get('hostTheme')");
    expect(html).toContain('isEmbeddedSurface');
    expect(html).toContain('normalizeHistoryUrl');
    expect(html).toContain('stripBase(parsed.pathname)');
    expect(html).toContain('WebViewDownloadBridge');
    expect(html).toContain('window.self !== window.top');
    expect(html).toContain("document.getElementById('__agy_boot')");
    expect(html).toContain("rootEl.childElementCount > 0");
    expect(html).not.toContain('}, 800);');
    const shimMatch = html.match(/<script[^>]*>([\s\S]*?__rokbotAgyMountShim[\s\S]*?)<\/script>/);
    expect(shimMatch?.[1]).toBeTruthy();
    expect(() => new Function(shimMatch![1]!)).not.toThrow();
    expect(html).toContain('src="/plugins/agy-remote/main.js?v=1"');

    // 5. Subsequent asset, health, manifest, and /__lan/ calls work with ONLY the session cookie
    const healthRes = (await fetch(`${installedServer.url}/plugins/agy-remote/__agy_health`, {
      headers: { Cookie: sessionCookie },
    }).then((r) => r.json())) as { ok: boolean; hubOnline: boolean };
    expect(healthRes.ok).toBe(true);
    expect(healthRes.hubOnline).toBe(true);

    const manifestRes = (await fetch(`${installedServer.url}/plugins/agy-remote/__agy_manifest.webmanifest`, {
      headers: { Cookie: sessionCookie },
    }).then((r) => r.json())) as { start_url: string; scope: string; icons: Array<{ src: string }> };
    expect(manifestRes.start_url).toBe('/plugins/agy-remote/');
    expect(manifestRes.scope).toBe('/plugins/agy-remote/');
    expect(manifestRes.icons[0]?.src).toBe('/plugins/agy-remote/__agy_icon_192.png');

    const lanRes = await fetch(`${installedServer.url}/plugins/agy-remote/__lan/127.0.0.1:3000/`, {
      headers: { Cookie: sessionCookie },
    });
    expect(lanRes.status).toBe(200);
    expect(await lanRes.text()).toContain('/plugins/agy-remote/__lan/127.0.0.1:3000/app');

    // 6. WebSocket upgrade proxies bidirectionally with session cookie
    const wsUrl = installedServer.url.replace(/^http:/, 'ws:') + '/plugins/agy-remote/ws-echo';
    const echoed = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { headers: { Cookie: sessionCookie } });
      ws.on('open', () => ws.send('ping-rokbot'));
      ws.on('message', (d) => {
        ws.close();
        resolve(d.toString());
      });
      ws.on('error', reject);
    });
    expect(echoed).toBe('echo:ping-rokbot');

    // 7. Toggle caffeinate & inspect-status actions
    const caffRes = (await fetch(`${installedServer.url}/local/plugins/agy-remote/action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ actionId: 'toggle-caffeinate' }),
    }).then((r) => r.json())) as { ok: boolean; data: { enabled: boolean } };
    expect(caffRes.ok).toBe(true);
    expect(caffRes.data.enabled).toBe(true);

    const statusRes = (await fetch(`${installedServer.url}/local/plugins/agy-remote/action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ actionId: 'inspect-status' }),
    }).then((r) => r.json())) as { ok: boolean; widget: { content: string } };
    expect(statusRes.ok).toBe(true);
    expect(statusRes.widget.content).toContain('demo-web');
    expect(statusRes.widget.content).toContain('已开启');
  });
});
