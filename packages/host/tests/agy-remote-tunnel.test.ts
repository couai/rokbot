import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { AgyEmbeddedProxy, discoverAntigravityHub } from '../src/plugins/agy-embedded-proxy.js';
import { AgyTailcatForwarder } from '../src/plugins/agy-tunnel.js';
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
});
