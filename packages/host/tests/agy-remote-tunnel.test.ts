import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { AgyEmbeddedProxy, discoverAntigravityHub } from '../src/plugins/agy-embedded-proxy.js';
import {
  buildAgyMountShimScript,
  createAgyRuntimeContext,
  fetchAgyHealth,
  handleAgyRemoteHttp,
  resolveAgyTarget,
  rewriteAgyHtml,
} from '../src/plugins/agy-remote.js';
import { AgyTailcatForwarder, locateTailcatBinary } from '../src/plugins/agy-tunnel.js';
import { HostServer } from '../src/server/app.js';

const tempDirs: string[] = [];
const servers: Array<{ close(): Promise<void> }> = [];
const hostServers: HostServer[] = [];
const proxies: AgyEmbeddedProxy[] = [];
const forwarders: AgyTailcatForwarder[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (proxies.length) await proxies.pop()!.stop();
  while (forwarders.length) forwarders.pop()!.closeAll();
  while (hostServers.length) await hostServers.pop()!.stop();
  while (servers.length) await servers.pop()!.close();
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function startMockHub(csrfToken: string): Promise<{ port: number; close(): Promise<void> }> {
  const wss = new WebSocketServer({ noServer: true });
  const srv = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    if (reqUrl === '/echo-headers') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ csrf: req.headers['x-codeium-csrf-token'] ?? null }));
      return;
    }
    if (reqUrl === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html lang="en"><head></head><body><script>window.__cfg={"csrfToken":"OLD"};</script><a href="/app">ok</a></body></html>');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  srv.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      const gotCsrf = String(req.headers['x-codeium-csrf-token'] ?? '');
      ws.on('message', (msg) => {
        ws.send(`${gotCsrf}:${msg.toString()}`);
      });
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  const close = () =>
    new Promise<void>((resolve) => {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      wss.close();
      srv.closeAllConnections?.();
      srv.close(() => resolve());
      setTimeout(resolve, 1_500).unref?.();
    });
  servers.push({ close });
  return { port, close };
}

describe('AGY Remote auto-discovery, embedded proxy, Tailcat forwarder & WS tunnel', () => {
  it('discoverAntigravityHub selects live newest hub and skips dead PIDs', async () => {
    const daemonDir = await makeTempDir('agy-daemon-');
    const oldFile = path.join(daemonDir, 'hub_old.json');
    const newFile = path.join(daemonDir, 'hub_new.json');
    const deadFile = path.join(daemonDir, 'hub_dead.json');

    await fs.writeFile(oldFile, JSON.stringify({ pid: process.pid, httpPort: 41001, csrfToken: 'tok-old' }));
    await fs.writeFile(newFile, JSON.stringify({ pid: process.pid, httpPort: 41002, csrfToken: 'tok-new' }));
    await fs.writeFile(deadFile, JSON.stringify({ pid: 999999, httpPort: 41003, csrfToken: 'tok-dead' }));
    const now = Date.now() / 1000;
    await fs.utimes(oldFile, now - 30, now - 30);
    await fs.utimes(newFile, now - 2, now - 2);
    await fs.utimes(deadFile, now, now);

    const found = discoverAntigravityHub({ daemonDir, verifyDesktopProcess: false });
    expect(found).not.toBeNull();
    expect(found!.httpPort).toBe(41002);
    expect(found!.csrfToken).toBe('tok-new');
  });

  it('AgyEmbeddedProxy injects CSRF header/token, guards /__lan/ SSRF and /__agy_brain/ traversal', async () => {
    const daemonDir = await makeTempDir('agy-proxy-daemon-');
    const brainDir = await makeTempDir('agy-proxy-brain-');
    const hub = await startMockHub('secret-csrf-123');
    await fs.writeFile(
      path.join(daemonDir, 'hub_live.json'),
      JSON.stringify({ pid: process.pid, httpPort: hub.port, csrfToken: 'secret-csrf-123' }),
    );

    const proxy = new AgyEmbeddedProxy({ daemonDir, brainDir, verifyDesktopProcess: false });
    proxies.push(proxy);
    const proxyUrl = await proxy.start();

    const healthRes = await fetch(`${proxyUrl}/__agy_health`);
    const health = (await healthRes.json()) as { ok: boolean; hubOnline: boolean; hubPort: number };
    expect(health.ok).toBe(true);
    expect(health.hubOnline).toBe(true);
    expect(health.hubPort).toBe(hub.port);

    const hdrRes = await fetch(`${proxyUrl}/echo-headers`);
    const hdrJson = (await hdrRes.json()) as { csrf: string };
    expect(hdrJson.csrf).toBe('secret-csrf-123');

    const htmlRes = await fetch(`${proxyUrl}/`);
    const html = await htmlRes.text();
    expect(html).toContain('"csrfToken":"secret-csrf-123"');
    expect(html).toContain('lang="zh-CN"');

    // SSRF guard: public IP must be blocked
    const ssrfRes = await fetch(`${proxyUrl}/__lan/8.8.8.8:80/`);
    expect(ssrfRes.status).toBe(403);

    // Path traversal guard on /__agy_brain/
    const travRes = await fetch(`${proxyUrl}/__agy_brain/11111111-1111-1111-1111-111111111111/..%2f..%2fetc/passwd`);
    expect(travRes.status).toBe(404);

    // WebSocket upgrade injects CSRF header
    const wsEcho = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`${proxyUrl.replace(/^http:/, 'ws:')}/ws`);
      ws.once('open', () => ws.send('ping-msg'));
      ws.once('message', (data) => {
        ws.close();
        resolve(data.toString());
      });
      ws.once('error', reject);
    });
    expect(wsEcho).toBe('secret-csrf-123:ping-msg');
  });

  it('HostServer routes /plugins/agy-remote/* and WS over AgyTunnelHub with per-user isolation', async () => {
    const dataDir = await makeTempDir('rokbot-host-agy-');
    const daemonDir = await makeTempDir('agy-host-daemon-');
    const hub = await startMockHub('tunnel-csrf-999');
    await fs.writeFile(
      path.join(daemonDir, 'hub_tunnel.json'),
      JSON.stringify({ pid: process.pid, httpPort: hub.port, csrfToken: 'tunnel-csrf-999' }),
    );
    const proxy = new AgyEmbeddedProxy({ daemonDir, verifyDesktopProcess: false });
    proxies.push(proxy);
    const proxyUrl = await proxy.start();

    const host = new HostServer({ dataDir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
    hostServers.push(host);
    await host.start(false);

    const userA = host.auth.createUser({ username: 'alice', password: 'password-alice-1', role: 'admin', displayName: 'Alice' });
    const userB = host.auth.createUser({ username: 'bob', password: 'password-bob-1', role: 'member', displayName: 'Bob' });
    const tokA = host.auth.login({ username: 'alice', password: 'password-alice-1', deviceName: 'MacA', platform: 'desktop' }, 'http://127.0.0.1').token;
    const tokB = host.auth.login({ username: 'bob', password: 'password-bob-1', deviceName: 'MacB', platform: 'desktop' }, 'http://127.0.0.1').token;
    expect(userA.id).not.toBe(userB.id);

    // Install agy-remote plugin (strict opt-in; no auto-seeding)
    const installRes = await fetch(`${host.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'agy-remote' }),
    });
    expect(installRes.status).toBe(200);

    // Simulated desktop WS tunnel client for userA
    const wsUrl = `${host.url.replace(/^http:/, 'ws:')}/local/plugins/agy-remote/tunnel?machineId=mbp-alice`;
    const deskWs = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${tokA}` } });
    const localWsMap = new Map<string, WebSocket>();
    await new Promise<void>((resolve, reject) => {
      deskWs.once('open', () => {
        deskWs.send(
          JSON.stringify({
            type: 'hello',
            label: 'Alice MBP',
            platform: 'darwin',
            hubOnline: true,
            hubPid: process.pid,
            hubPort: hub.port,
          }),
        );
        resolve();
      });
      deskWs.once('error', reject);
    });
    deskWs.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (msg.type === 'http_req') {
        const reqId = String(msg.reqId);
        const pReq = http.request(
          {
            host: '127.0.0.1',
            port: proxy.port,
            method: String(msg.method ?? 'GET'),
            path: String(msg.path ?? '/'),
            headers: { ...((msg.headers ?? {}) as Record<string, string>), host: `127.0.0.1:${proxy.port}` },
          },
          (pRes) => {
            deskWs.send(JSON.stringify({ type: 'http_res_start', reqId, status: pRes.statusCode ?? 200, headers: pRes.headers }));
            pRes.on('data', (c: Buffer) => deskWs.send(JSON.stringify({ type: 'http_res_chunk', reqId, data: c.toString('base64') })));
            pRes.on('end', () => deskWs.send(JSON.stringify({ type: 'http_res_end', reqId })));
          },
        );
        pReq.end();
      } else if (msg.type === 'ws_open') {
        const wsId = String(msg.wsId);
        const lw = new WebSocket(`${proxyUrl.replace(/^http:/, 'ws:')}${String(msg.path ?? '/')}`);
        localWsMap.set(wsId, lw);
        lw.once('open', () => deskWs.send(JSON.stringify({ type: 'ws_open', wsId })));
        lw.on('message', (d, isBinary) => {
          const buf = Buffer.isBuffer(d) ? d : Buffer.from(String(d));
          deskWs.send(JSON.stringify({ type: 'ws_msg', wsId, isBinary, data: buf.toString('base64') }));
        });
        lw.on('close', () => deskWs.send(JSON.stringify({ type: 'ws_close', wsId, code: 1000 })));
      } else if (msg.type === 'ws_msg') {
        const lw = localWsMap.get(String(msg.wsId));
        if (lw?.readyState === WebSocket.OPEN) {
          lw.send(Buffer.from(String(msg.data ?? ''), 'base64').toString('utf8'));
        }
      } else if (msg.type === 'ws_close') {
        localWsMap.get(String(msg.wsId))?.close();
      }
    });

    // Wait briefly for hello frame processing
    await new Promise((r) => setTimeout(r, 50));

    // User A sees their machine; User B does NOT (per-user isolation)
    const listA = (await (await fetch(`${host.url}/local/plugins/agy-remote/machines`, { headers: { Authorization: `Bearer ${tokA}` } })).json()) as {
      machines: Array<{ machineId: string }>;
    };
    expect(listA.machines.some((m) => m.machineId === 'mbp-alice')).toBe(true);

    const listB = (await (await fetch(`${host.url}/local/plugins/agy-remote/machines`, { headers: { Authorization: `Bearer ${tokB}` } })).json()) as {
      machines: Array<{ machineId: string }>;
    };
    expect(listB.machines.some((m) => m.machineId === 'mbp-alice')).toBe(false);

    // HTTP through tunnel gets mount shim + CSRF token injected
    const htmlRes = await fetch(`${host.url}/plugins/agy-remote/`, {
      headers: { Authorization: `Bearer ${tokA}`, Accept: 'text/html' },
    });
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('__rokbotAgyMountShim');
    expect(html).toContain('stripBase');
    expect(html).toContain('tunnel-csrf-999');

    // WebSocket echo through tunnel
    const wsEcho = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`${host.url.replace(/^http:/, 'ws:')}/plugins/agy-remote/ws`, {
        headers: { Authorization: `Bearer ${tokA}` },
      });
      ws.once('open', () => ws.send('hello-tunnel'));
      ws.once('message', (d) => {
        ws.close();
        resolve(d.toString());
      });
      ws.once('error', reject);
    });
    expect(wsEcho).toBe('tunnel-csrf-999:hello-tunnel');

    for (const lw of localWsMap.values()) {
      try {
        lw.close();
      } catch {
        // ignore
      }
    }
    localWsMap.clear();
    deskWs.close();
  });

  it('AgyTailcatForwarder speaks stdin/stdout JSON forward protocol', async () => {
    const tmp = await makeTempDir('agy-tc-fwd-');
    const fakeBin = path.join(tmp, 'fake-tailcat.mjs');
    await fs.writeFile(
      fakeBin,
      `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', (line) => {
  const cfg = JSON.parse(line);
  if (cfg.mode === 'forward') {
    process.stdout.write(JSON.stringify({ ready: true, identity: { id: 'fwd' }, status: { localURL: 'http://127.0.0.1:49999', listening: true } }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    const fwd = new AgyTailcatForwarder({ stateDir: tmp, binaryPath: fakeBin });
    forwarders.push(fwd);
    const link = `tailcat://connect/tc${'a'.repeat(40)}?port=8000`;
    const localUrl = await fwd.resolve(link, 2_000);
    expect(localUrl).toBe('http://127.0.0.1:49999');
  });

  it('locateTailcatBinary resolves explicit executable and buildAgyMountShimScript propagates ?machine=', async () => {
    const tmp = await makeTempDir('agy-tc-loc-');
    const fakeBin = path.join(tmp, 'rokbot-tailcat');
    await fs.writeFile(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(locateTailcatBinary(fakeBin)).toBe(path.resolve(fakeBin));
    expect(locateTailcatBinary(path.join(tmp, 'missing-bin'))).toBeUndefined();

    const shim = buildAgyMountShimScript('/plugins/agy-remote', 'zh');
    expect(shim).toContain("INIT_MACHINE = initParams.get('machine')");
    expect(shim).toContain('function appendMachine(');
    expect(shim).toContain('appendMachine(prefixPath(');
  });

  it('removes X-Frame-Options, streams non-HTML assets, falls back on stale machine cookie, and uses heartbeat fallback in fetchAgyHealth', async () => {
    const dataDir = await makeTempDir('rokbot-host-agy-stream-');
    const host = new HostServer({ dataDir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
    hostServers.push(host);
    await host.start(false);

    const user = host.auth.createUser({ username: 'alice2', password: 'password-alice-2', role: 'admin', displayName: 'Alice2' });
    const tok = host.auth.login({ username: 'alice2', password: 'password-alice-2', deviceName: 'MacA', platform: 'desktop' }, 'http://127.0.0.1').token;

    await fetch(`${host.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'agy-remote' }),
    });

    const wsUrl = `${host.url.replace(/^http:/, 'ws:')}/local/plugins/agy-remote/tunnel?machineId=mbp-live`;
    const deskWs = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${tok}` } });
    try {
      const largeJs = Buffer.from(`console.log("ok");/*${'a'.repeat(20_000)}*/`, 'utf8');
      let stallHealth = false;
      await new Promise<void>((resolve, reject) => {
        deskWs.once('open', () => {
          deskWs.send(
            JSON.stringify({
              type: 'hello',
              label: 'Alice Live MBP',
              platform: 'darwin',
              hubOnline: true,
              hubPid: process.pid,
              hubPort: 55547,
            }),
          );
          resolve();
        });
        deskWs.once('error', reject);
      });
      deskWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.type !== 'http_req') return;
        const reqId = String(msg.reqId);
        const reqPath = String(msg.path ?? '/');
        if (reqPath === '/__agy_health') {
          if (stallHealth) return; // simulate busy tunnel timing out probe
          deskWs.send(JSON.stringify({ type: 'http_res_start', reqId, status: 200, headers: { 'content-type': 'application/json' } }));
          deskWs.send(JSON.stringify({ type: 'http_res_chunk', reqId, data: Buffer.from(JSON.stringify({ ok: true, hubOnline: true, hubPid: process.pid, hubPort: 55547 })).toString('base64') }));
          deskWs.send(JSON.stringify({ type: 'http_res_end', reqId }));
          return;
        }
        if (reqPath.startsWith('/main.js')) {
          deskWs.send(
            JSON.stringify({
              type: 'http_res_start',
              reqId,
              status: 200,
              headers: {
                'content-type': 'application/javascript; charset=utf-8',
                'x-frame-options': 'SAMEORIGIN',
                'x-test-machine': 'mbp-live',
                'content-length': String(largeJs.length),
              },
            }),
          );
          // Send in two chunks to prove streaming path emits headers & body cleanly
          deskWs.send(JSON.stringify({ type: 'http_res_chunk', reqId, data: largeJs.subarray(0, 8192).toString('base64') }));
          setTimeout(() => {
            deskWs.send(JSON.stringify({ type: 'http_res_chunk', reqId, data: largeJs.subarray(8192).toString('base64') }));
            deskWs.send(JSON.stringify({ type: 'http_res_end', reqId }));
          }, 25);
          return;
        }
        deskWs.send(JSON.stringify({ type: 'http_res_start', reqId, status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }));
        deskWs.send(JSON.stringify({ type: 'http_res_chunk', reqId, data: Buffer.from('<!doctype html><html><head></head><body>ok</body></html>').toString('base64') }));
        deskWs.send(JSON.stringify({ type: 'http_res_end', reqId }));
      });
      await new Promise((r) => setTimeout(r, 50));

      // Stale rokbot_agy_machine cookie should fall back to mbp-live, and X-Frame-Options must be stripped
      const jsRes = await fetch(`${host.url}/plugins/agy-remote/main.js?v=1`, {
        headers: { Authorization: `Bearer ${tok}`, Cookie: 'rokbot_agy_machine=stale-offline-id' },
      });
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get('x-frame-options')).toBeNull();
      expect(jsRes.headers.get('x-test-machine')).toBe('mbp-live');
      const gotJs = Buffer.from(await jsRes.arrayBuffer());
      expect(gotJs.equals(largeJs)).toBe(true);

      // Explicit ?machine=does-not-exist stays strict in Tier 2 (does NOT match mbp-live)
      const explicitTarget = await resolveAgyTarget(
        { upstreamUrl: 'auto' },
        host.agyRuntime,
        user.id,
        'does-not-exist',
        { allowMachineFallback: false },
      );
      expect(explicitTarget?.machineId).not.toBe('mbp-live');

      const explicitMiss = await fetch(`${host.url}/plugins/agy-remote/main.js?machine=does-not-exist`, {
        headers: { Authorization: `Bearer ${tok}` },
      });
      expect(explicitMiss.headers.get('x-test-machine')).toBeNull();
      expect(explicitMiss.headers.get('x-frame-options')).toBeNull();

      // When /__agy_health probe stalls on an open, fresh tunnel, fetchAgyHealth falls back to heartbeat status
      stallHealth = true;
      const liveHealth = await fetchAgyHealth({ upstreamUrl: 'auto' }, host.agyRuntime, user.id, 'mbp-live');
      expect(liveHealth.online).toBe(true);
      expect(liveHealth.transport).toBe('tunnel');
      expect(liveHealth.hubOnline).toBe(true);
      expect(liveHealth.machineId).toBe('mbp-live');
    } finally {
      deskWs.close();
    }
  }, 15_000);

  it('rewriteAgyHtml and handleAgyRemoteHttp propagate ?machine= without cookies, support Referer fallback, and render friendly offline HTML on upstream 502', async () => {
    const html = rewriteAgyHtml(
      '<!doctype html><html><head><link rel="stylesheet" href="/compiled_tailwind.css?v=b631f49d"><style>body{background:url(/bg.png)}</style></head><body><script src="/main.js?v=ab5ba791"></script></body></html>',
      '/plugins/agy-remote',
      'zh',
      'mbp-live',
    );
    expect(html).toContain('src="/plugins/agy-remote/main.js?v=ab5ba791&machine=mbp-live"');
    expect(html).toContain('href="/plugins/agy-remote/compiled_tailwind.css?v=b631f49d&machine=mbp-live"');
    expect(html).toContain('url(/plugins/agy-remote/bg.png?machine=mbp-live)');
    expect(html).toContain('var INIT_MACHINE = "mbp-live";');

    const deadWinSrv = http.createServer((_req, res) => {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('connect ECONNREFUSED 127.0.0.1:60874');
    });
    await new Promise<void>((r) => deadWinSrv.listen(0, '127.0.0.1', r));
    servers.push({
      close: () =>
        new Promise<void>((r) => {
          deadWinSrv.closeAllConnections?.();
          deadWinSrv.close(() => r());
        }),
    });
    const deadWinPort = (deadWinSrv.address() as { port: number }).port;

    const liveMbpSrv = http.createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><head><link rel="stylesheet" href="/compiled_tailwind.css?v=1"></head><body><script src="/main.js?v=ab5ba791"></script></body></html>');
        return;
      }
      if (req.url?.startsWith('/main.js')) {
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
        res.end('console.log("mbp-live");');
        return;
      }
      if (req.url?.startsWith('/font.woff2')) {
        res.writeHead(200, { 'content-type': 'font/woff2' });
        res.end('FONT-OK');
        return;
      }
      res.writeHead(404);
      res.end('nf');
    });
    await new Promise<void>((r) => liveMbpSrv.listen(0, '127.0.0.1', r));
    servers.push({
      close: () =>
        new Promise<void>((r) => {
          liveMbpSrv.closeAllConnections?.();
          liveMbpSrv.close(() => r());
        }),
    });
    const liveMbpPort = (liveMbpSrv.address() as { port: number }).port;

    const runtime = createAgyRuntimeContext({
      getTailcatRelayConfig: () => ({ relay: 'derp.example.com:18080' }),
    });
    const linkWin = `tailcat://connect/tc${'w'.repeat(40)}`;
    const linkMbp = `tailcat://connect/tc${'m'.repeat(40)}`;
    let forwarderCalls = 0;
    runtime.tailcatForwarder.isAvailable = () => true;
    runtime.tailcatForwarder.resolve = async (link: string) => {
      forwarderCalls += 1;
      if (link === linkWin) return `http://127.0.0.1:${deadWinPort}`;
      if (link === linkMbp) return `http://127.0.0.1:${liveMbpPort}`;
      return null;
    };

    const kv = new Map<string, unknown>();
    const fakeDb = {
      getJsonScope: (k: string, def: unknown) => (kv.has(k) ? kv.get(k) : def),
      setJsonScope: (k: string, v: unknown) => {
        kv.set(k, v);
      },
    };
    const fakeEngine = {
      getInstalled: (id: string) =>
        id === 'agy-remote' ? { id, enabled: true, config: { upstreamUrl: 'auto', defaultLang: 'zh' } } : null,
      verifyUiTicketDetails: () => null,
    };
    const fakeAuth = { user: { id: 'u-multi' } };

    const hostSrv = http.createServer((req, res) => {
      const url = new URL(req.url || '/', `http://${req.headers.host}`);
      void handleAgyRemoteHttp(req, res, url, fakeAuth as never, {
        db: fakeDb as never,
        engine: fakeEngine as never,
        bus: {} as never,
        runtime,
      });
    });
    hostSrv.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', `http://${req.headers.host}`);
      runtime.tunnelHub.handleDesktopUpgrade(req, socket, head, url, fakeAuth as never);
    });
    await new Promise<void>((r) => hostSrv.listen(0, '127.0.0.1', r));
    const hostPort = (hostSrv.address() as { port: number }).port;
    const hostUrl = `http://127.0.0.1:${hostPort}`;

    const attachHttpProxy = (ws: WebSocket, port: number) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.type !== 'http_req') return;
        const reqId = String(msg.reqId);
        const pReq = http.request(
          {
            host: '127.0.0.1',
            port,
            method: String(msg.method ?? 'GET'),
            path: String(msg.path ?? '/'),
            headers: { ...((msg.headers ?? {}) as Record<string, string>), host: `127.0.0.1:${port}` },
          },
          (pRes) => {
            ws.send(JSON.stringify({ type: 'http_res_start', reqId, status: pRes.statusCode ?? 200, headers: pRes.headers }));
            pRes.on('data', (c: Buffer) => ws.send(JSON.stringify({ type: 'http_res_chunk', reqId, data: c.toString('base64') })));
            pRes.on('end', () => ws.send(JSON.stringify({ type: 'http_res_end', reqId })));
          },
        );
        pReq.end();
      });
    };

    const wsMbp = new WebSocket(`ws://127.0.0.1:${hostPort}/tunnel?machineId=mbp-live`);
    const wsWin = new WebSocket(`ws://127.0.0.1:${hostPort}/tunnel?machineId=win-dead`);
    const mbpWelcome = new Promise<Record<string, unknown>>((r) => {
      wsMbp.once('message', (raw) => r(JSON.parse(raw.toString()) as Record<string, unknown>));
    });
    attachHttpProxy(wsMbp, liveMbpPort);
    attachHttpProxy(wsWin, deadWinPort);
    const mbpOpen = new Promise<void>((r) => wsMbp.once('open', () => r()));
    const winOpen = new Promise<void>((r) => wsWin.once('open', () => r()));
    servers.push({
      close: async () => {
        wsMbp.close();
        wsWin.close();
        runtime.tunnelHub.closeAll();
        hostSrv.closeAllConnections?.();
        await new Promise<void>((r) => hostSrv.close(() => r()));
      },
    });
    await Promise.all([mbpOpen, winOpen]);
    const welcomeMsg = await mbpWelcome;
    expect(welcomeMsg.type).toBe('welcome');
    expect(welcomeMsg.tailcatRelay).toBe('derp.example.com:18080');
    wsMbp.send(JSON.stringify({ type: 'hello', label: 'MBP', platform: 'darwin', hubOnline: true, tailcatLink: linkMbp }));
    await new Promise((r) => setTimeout(r, 30));
    wsWin.send(JSON.stringify({ type: 'hello', label: 'WIN', platform: 'win32', hubOnline: true, tailcatLink: linkWin }));
    await new Promise((r) => setTimeout(r, 30));

    // Default resolveAgyTarget prefers fast WS tunnel and does NOT spawn tailcatForwarder
    const defaultTarget = await resolveAgyTarget({ upstreamUrl: 'auto' }, runtime, 'u-multi', 'mbp-live');
    expect(defaultTarget?.kind).toBe('tunnel');
    expect(forwarderCalls).toBe(0);

    // Explicit preferDirectHttp uses tailcatForwarder when requested by HTTP-only tools
    const directTarget = await resolveAgyTarget({ upstreamUrl: 'auto' }, runtime, 'u-multi', 'mbp-live', { preferDirectHttp: true });
    expect(directTarget?.kind).toBe('http');
    expect(forwarderCalls).toBe(1);

    // 1. HTML request for mbp-live embeds ?machine=mbp-live into rewritten script/link URLs (over WS tunnel)
    const htmlRes = await fetch(`${hostUrl}/plugins/agy-remote/?machine=mbp-live`, {
      headers: { Accept: 'text/html' },
    });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('x-frame-options')).toBeNull();
    const htmlBody = await htmlRes.text();
    const srcMatch = /src="([^"]*main\.js[^"]*)"/.exec(htmlBody);
    expect(srcMatch?.[1]).toBe('/plugins/agy-remote/main.js?v=ab5ba791&machine=mbp-live');

    // 2. Fetching that exact rewritten asset URL with NO cookies routes to mbp-live (not dead win-dead)
    const jsRes = await fetch(`${hostUrl}${srcMatch![1]}`);
    expect(jsRes.status).toBe(200);
    expect(await jsRes.text()).toBe('console.log("mbp-live");');

    // 3. Fetching CSS-referenced asset with NO ?machine= and NO cookies, ONLY Referer, routes to mbp-live
    const fontRes = await fetch(`${hostUrl}/plugins/agy-remote/font.woff2`, {
      headers: { Referer: `${hostUrl}/plugins/agy-remote/compiled_tailwind.css?v=1&machine=mbp-live` },
    });
    expect(fontRes.status).toBe(200);
    expect(await fontRes.text()).toBe('FONT-OK');

    // 4. Navigating HTML to win-dead (upstream plain-text 502 ECONNREFUSED) returns friendly offline HTML
    const deadHtmlRes = await fetch(`${hostUrl}/plugins/agy-remote/?machine=win-dead`, {
      headers: { Accept: 'text/html' },
    });
    expect(deadHtmlRes.status).toBe(502);
    expect(deadHtmlRes.headers.get('content-type')).toContain('text/html');
    expect(deadHtmlRes.headers.get('x-frame-options')).toBeNull();
    const deadHtml = await deadHtmlRes.text();
    expect(deadHtml).toContain('未检测到在线的反重力托管端');
    expect(deadHtml).toContain('ECONNREFUSED');
    expect(forwarderCalls).toBe(1);
  });

  it('keeps tunneled Connect-RPC streaming responses open past short idle timeout and upgrades shim cookies & download clicks', async () => {
    const shim = buildAgyMountShimScript('/plugins/agy-remote', 'zh');
    expect(shim).toContain('HTMLAnchorElement.prototype.click');
    expect(shim).toContain("a.hasAttribute('download')");
    expect(shim).toContain("Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')");
    expect(shim).toContain('SameSite=None');
    expect(shim).toContain('navigator.sendBeacon');

    const runtime = createAgyRuntimeContext();
    const fakeAuth = { user: { id: 'u-stream', role: 'admin' } };
    const hostSrv = http.createServer((req, res) => {
      const url = new URL(req.url || '/', `http://${req.headers.host}`);
      void handleAgyRemoteHttp(req, res, url, fakeAuth as never, {
        db: {
          getJsonScope: () => 's'.repeat(40),
          setJsonScope: () => undefined,
        } as never,
        engine: {
          getInstalled: (id: string) => (id === 'agy-remote' ? { id, enabled: true, config: { upstreamUrl: 'auto' } } : null),
          verifyUiTicketDetails: () => null,
        } as never,
        bus: {} as never,
        runtime,
      });
    });
    hostSrv.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', `http://${req.headers.host}`);
      if (url.pathname === '/tunnel') {
        runtime.tunnelHub.handleDesktopUpgrade(req, socket, head, url, fakeAuth as never);
      } else {
        const session = runtime.tunnelHub.getSession('u-stream', 'm-stream');
        if (session) runtime.tunnelHub.proxyWebSocket(session, req, socket, head, url.pathname);
        else socket.destroy();
      }
    });
    await new Promise<void>((r) => hostSrv.listen(0, '127.0.0.1', r));
    const hostPort = (hostSrv.address() as { port: number }).port;
    const deskWs = new WebSocket(`ws://127.0.0.1:${hostPort}/tunnel?machineId=m-stream`);
    servers.push({
      close: async () => {
        deskWs.close();
        runtime.tunnelHub.closeAll();
        hostSrv.closeAllConnections?.();
        await new Promise<void>((r) => hostSrv.close(() => r()));
      },
    });
    await new Promise<void>((r) => deskWs.once('open', () => r()));
    deskWs.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (msg.type === 'http_req') {
        const reqId = String(msg.reqId);
        deskWs.send(
          JSON.stringify({
            type: 'http_res_start',
            reqId,
            status: 200,
            headers: { 'content-type': 'application/connect+json' },
          }),
        );
        setTimeout(() => {
          deskWs.send(
            JSON.stringify({
              type: 'http_res_chunk',
              reqId,
              data: Buffer.from('chunk-after-delay').toString('base64'),
            }),
          );
          deskWs.send(JSON.stringify({ type: 'http_res_end', reqId }));
        }, 160);
      } else if (msg.type === 'ws_open') {
        deskWs.send(JSON.stringify({ type: 'ws_open', wsId: String(msg.wsId) }));
      }
    });
    deskWs.send(JSON.stringify({ type: 'hello', label: 'Stream', platform: 'darwin', hubOnline: true }));
    await new Promise((r) => setTimeout(r, 30));

    const session = runtime.tunnelHub.getSession('u-stream', 'm-stream')!;
    // Direct proxyHttp test with short opts.timeoutMs (80ms) must stay open for application/connect+json (> 160ms)
    const streamRes = await runtime.tunnelHub.proxyHttp(session, {
      method: 'POST',
      path: '/exa.language_server_pb.LanguageServerService/StreamEvents',
      headers: { 'content-type': 'application/connect+json' },
      timeoutMs: 80,
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.body.toString('utf8')).toBe('chunk-after-delay');

    // HTTP route sets x-accel-buffering: no for streaming Connect-RPC
    const httpRes = await fetch(`http://127.0.0.1:${hostPort}/plugins/agy-remote/exa.Test/Stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/connect+json' },
    });
    expect(httpRes.status).toBe(200);
    expect(httpRes.headers.get('x-accel-buffering')).toBe('no');
    expect(await httpRes.text()).toBe('chunk-after-delay');

    // proxyWebSocket tracks entry with heartbeatTimer and cleans up on close
    const ws = new WebSocket(`ws://127.0.0.1:${hostPort}/ws-keepalive`);
    await new Promise<void>((r) => ws.once('open', () => r()));
    expect(session.pendingWs.size).toBe(1);
    const wsEntry = [...session.pendingWs.values()][0]!;
    expect(wsEntry.heartbeatTimer).toBeDefined();
    ws.close();
    await new Promise((r) => setTimeout(r, 40));
    expect(session.pendingWs.size).toBe(0);
    expect(wsEntry.heartbeatTimer).toBeUndefined();
  });

  it('shim buffers Request bodies for HTTP/1.1 WebView fetch, maps relative WebSockets & Workers, and tunnel sanitizes WS close code 1005', async () => {
    const shim = buildAgyMountShimScript('/plugins/agy-remote', 'zh', 'mbp-1');
    expect(shim).toContain('input.clone().arrayBuffer()');
    expect(shim).toContain("abs.protocol === 'https:' ? 'wss:' : (abs.protocol === 'http:' ? 'ws:' : '')");
    expect(shim).toContain('window.Worker = WrappedWorker');

    const { renderAgyOfflineHtml } = await import('../src/plugins/agy-remote/pages.js');
    const offlineHtml = renderAgyOfflineHtml('offline');
    expect(offlineHtml).toContain("location.replace('/plugins/agy-remote/'");

    const dataDir = await makeTempDir('rokbot-host-agy-cookie-');
    const host = new HostServer({ dataDir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
    hostServers.push(host);
    await host.start(false);

    const user = host.auth.createUser({ username: 'cookieuser', password: 'password-cookie-1', role: 'admin', displayName: 'CookieUser' });
    const tok = host.auth.login({ username: 'cookieuser', password: 'password-cookie-1', deviceName: 'Mac', platform: 'desktop' }, 'http://127.0.0.1').token;
    await fetch(`${host.url}/local/plugins/marketplace/install`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'agy-remote' }),
    });

    const ticketRes = await fetch(`${host.url}/local/plugins/ui-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'agy-remote' }),
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    const seenCloseCodes: number[] = [];
    const seenWsOpenHeaders: Array<Record<string, string>> = [];
    const wsUrl = `${host.url.replace(/^http:/, 'ws:')}/local/plugins/agy-remote/tunnel?machineId=mbp-cookie`;
    const deskWs = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${tok}` } });
    try {
      await new Promise<void>((r) => deskWs.once('open', () => r()));
      deskWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.type === 'http_req') {
          const reqId = String(msg.reqId);
          deskWs.send(JSON.stringify({ type: 'http_res_start', reqId, status: 200, headers: { 'content-type': 'application/json' } }));
          deskWs.send(JSON.stringify({ type: 'http_res_chunk', reqId, data: Buffer.from('{"ok":true,"models":[{"id":"m1"}]}').toString('base64') }));
          deskWs.send(JSON.stringify({ type: 'http_res_end', reqId }));
        } else if (msg.type === 'ws_open') {
          seenWsOpenHeaders.push((msg.headers ?? {}) as Record<string, string>);
          deskWs.send(JSON.stringify({ type: 'ws_open', wsId: String(msg.wsId) }));
        } else if (msg.type === 'ws_close') {
          seenCloseCodes.push(Number(msg.code));
        }
      });
      deskWs.send(JSON.stringify({ type: 'hello', label: 'Cookie MBP', platform: 'darwin', hubOnline: true }));
      await new Promise((r) => setTimeout(r, 40));

      // Initial ticket GET (no Authorization header) issues rokbot_agy_session cookie
      const initRes = await fetch(`${host.url}/plugins/agy-remote/?theme=light&lang=zh&ticket=${encodeURIComponent(ticket)}`, {
        headers: { Accept: 'text/html' },
      });
      expect(initRes.status).toBe(200);
      const setCookies = initRes.headers.getSetCookie?.() ?? [initRes.headers.get('set-cookie') ?? ''];
      const sessionCookie = setCookies.map((c) => c.split(';')[0]!).find((c) => c.startsWith('rokbot_agy_session='));
      expect(sessionCookie).toBeTruthy();

      // Cookie-authenticated Connect-RPC POST without Authorization header succeeds
      const postRes = await fetch(`${host.url}/plugins/agy-remote/exa.language_server_pb.LanguageServerService/GetModelStatuses?machine=mbp-cookie`, {
        method: 'POST',
        headers: {
          Cookie: sessionCookie!,
          Origin: host.url,
          Referer: `${host.url}/?theme=light&lang=zh`,
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'application/proto',
          'Connect-Protocol-Version': '1',
        },
        body: new Uint8Array([10, 0]),
      });
      expect(postRes.status).toBe(200);
      expect(await postRes.json()).toMatchObject({ ok: true, models: [{ id: 'm1' }] });

      // Closing a WebSocket without status code (1005 on wire) must sanitize to 1000
      // AND tunnel ws_open headers must strip sec-websocket-extensions (permessage-deflate) while keeping subprotocol
      const clientWs = new WebSocket(`${host.url.replace(/^http:/, 'ws:')}/plugins/agy-remote/ws?machine=mbp-cookie`, 'rokbot-sub', {
        headers: {
          Cookie: sessionCookie!,
          Origin: host.url,
          'Sec-WebSocket-Extensions': 'permessage-deflate; client_max_window_bits',
        },
      });
      await new Promise<void>((r) => clientWs.once('open', () => r()));
      clientWs.close(); // emits 1005 internally in ws
      await new Promise((r) => setTimeout(r, 50));
      expect(seenCloseCodes).toEqual([1000]);
      expect(seenWsOpenHeaders[0]?.['sec-websocket-extensions']).toBeUndefined();
      expect(seenWsOpenHeaders[0]?.['sec-websocket-protocol']).toBe('rokbot-sub');
      expect(user.id).toBeTruthy();
    } finally {
      deskWs.close();
    }
  });
});
