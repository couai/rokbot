import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { DesktopAgyEmbeddedProxy, DesktopAgyRemoteService, DesktopAgyTailcatServe } from '../src/main/agy-remote.js';
import { HostBridge } from '../src/main/host-bridge.js';
import { acceptRawWebSocket, connectRawWebSocket } from '../src/main/raw-ws.js';

const tempDirs: string[] = [];
const services: DesktopAgyRemoteService[] = [];
const servers: Array<http.Server> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  while (services.length) await services.pop()!.stop();
  while (servers.length) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe('DesktopAgyRemoteService', () => {
  it('auto-discovers Antigravity hub, serves embedded proxy, starts mock tailcat serve, and gracefully handles legacy Host 404', async () => {
    const daemonDir = await makeTempDir('desk-agy-daemon-');
    const stateDir = await makeTempDir('desk-agy-state-');

    const mockHub = http.createServer((req, res) => {
      if (req.url === '/check') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ csrf: req.headers['x-codeium-csrf-token'] ?? null }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><script>{"csrfToken":"OLD"}</script></html>');
    });
    await new Promise<void>((resolve) => mockHub.listen(0, '127.0.0.1', resolve));
    servers.push(mockHub);
    const hubPort = (mockHub.address() as { port: number }).port;

    await fs.writeFile(
      path.join(daemonDir, 'hub_test.json'),
      JSON.stringify({ pid: process.pid, httpPort: hubPort, csrfToken: 'desk-csrf-42' }),
    );

    const fakeTailcat = path.join(stateDir, 'fake-tailcat.mjs');
    const mockLink = `tailcat://connect/tc${'b'.repeat(40)}?port=8000`;
    await fs.writeFile(
      fakeTailcat,
      `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', (line) => {
  const cfg = JSON.parse(line);
  if (cfg.mode === 'serve') {
    if (typeof cfg.target !== 'string' || !/^[^/:]+:\\d+$/.test(cfg.target)) {
      process.stdout.write(JSON.stringify({ error: 'invalid tunnel target' }) + '\\n');
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ ready: true, identity: { k: 'v' }, status: { link: '${mockLink}', state: 'ready' } }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );

    // Legacy host returning 404 on tunnel upgrade
    const legacyHost = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>((resolve) => legacyHost.listen(0, '127.0.0.1', resolve));
    servers.push(legacyHost);
    const legacyPort = (legacyHost.address() as { port: number }).port;

    const svc = new DesktopAgyRemoteService({
      stateDir,
      machineId: 'test-mbp',
      daemonDir,
      verifyDesktopProcess: false,
      tailcatBinaryPath: fakeTailcat,
      getAccount: async () => ({ id: 'acct-legacy', gatewayUrl: `http://127.0.0.1:${legacyPort}`, token: 'tok' }),
    });
    services.push(svc);
    await svc.start();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const cur = svc.getStatus();
      if (cur.tailcatLink === mockLink && cur.tunnelUnsupported) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const st = svc.getStatus();
    expect(st.running).toBe(true);
    expect(st.hubOnline).toBe(true);
    expect(st.hubPort).toBe(hubPort);
    expect(st.tailcatLink).toBe(mockLink);
    expect(st.tunnelUnsupported).toBe(true);

    const headers = { 'x-rokbot-local-token': svc.proxy.authToken };
    const checkRes = await fetch(`${st.proxyUrl}/check`, { headers });
    const checkJson = (await checkRes.json()) as { csrf: string };
    expect(checkJson.csrf).toBe('desk-csrf-42');

    const html = await (await fetch(`${st.proxyUrl}/`, { headers })).text();
    expect(html).toContain('"csrfToken":"desk-csrf-42"');

    await svc.stop();
    expect(svc.getStatus().running).toBe(false);
  });

  it('DesktopAgyEmbeddedProxy gzips and caches immutable ?v= assets and injects theme shim into HTML', async () => {
    const daemonDir = await makeTempDir('desk-agy-gzip-daemon-');
    const bigJs = `window.__bigBundle = "${'x'.repeat(8192)}";`;
    const mockHub = http.createServer((req, res) => {
      if (req.url?.startsWith('/main.js')) {
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
        res.end(bigJs);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>AGY</title></head><body><script>{"csrfToken":"OLD"}</script></body></html>');
    });
    await new Promise<void>((resolve) => mockHub.listen(0, '127.0.0.1', resolve));
    servers.push(mockHub);
    const hubPort = (mockHub.address() as { port: number }).port;
    await fs.writeFile(
      path.join(daemonDir, 'hub_gz.json'),
      JSON.stringify({ pid: process.pid, httpPort: hubPort, csrfToken: 'gz-csrf' }),
    );

    const proxy = new DesktopAgyEmbeddedProxy({ daemonDir, verifyDesktopProcess: false });
    const proxyUrl = await proxy.start();
    try {
      const authHeaders = { 'x-rokbot-local-token': proxy.authToken };
      const html = await (await fetch(`${proxyUrl}/`, { headers: authHeaders })).text();
      expect(html).toContain('"csrfToken":"gz-csrf"');
      expect(html).toContain('__rokbotAgyLocalThemeShim');

      const jsRes = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        http.get(`${proxyUrl}/main.js?v=abc123`, { headers: { ...authHeaders, 'Accept-Encoding': 'gzip' } }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        }).on('error', reject);
      });
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers['content-encoding']).toBe('gzip');
      expect(jsRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(zlib.gunzipSync(jsRes.body).toString('utf8')).toBe(bigJs);

      // Second request should be served from in-memory LRU cache even if hub changes
      const jsRes2 = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        http.get(`${proxyUrl}/main.js?v=abc123`, { headers: { ...authHeaders, 'Accept-Encoding': 'gzip' } }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        }).on('error', reject);
      });
      expect(jsRes2.status).toBe(200);
      expect(jsRes2.headers['content-encoding']).toBe('gzip');
      expect(zlib.gunzipSync(jsRes2.body).toString('utf8')).toBe(bigJs);
    } finally {
      await proxy.stop();
    }
  });

  it('DesktopAgyRemoteService.reconnect() ignores stale close events from aborted tunnels', async () => {
    const daemonDir = await makeTempDir('desk-agy-recon-daemon-');
    const stateDir = await makeTempDir('desk-agy-recon-state-');
    let upgradeCount = 0;
    const cryptoMod = await import('node:crypto');
    const upgradedSockets = new Set<import('node:stream').Duplex>();
    const wsServer = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    wsServer.on('upgrade', (req, sock) => {
      upgradeCount += 1;
      upgradedSockets.add(sock);
      sock.on('close', () => upgradedSockets.delete(sock));
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = cryptoMod.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      sock.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => wsServer.listen(0, '127.0.0.1', resolve));
    const port = (wsServer.address() as { port: number }).port;

    const svc = new DesktopAgyRemoteService({
      stateDir,
      machineId: 'mbp-recon',
      daemonDir,
      verifyDesktopProcess: false,
      tailcatBinaryPath: path.join(stateDir, 'missing-tailcat'),
      getAccount: async () => ({ id: 'a1', gatewayUrl: `http://127.0.0.1:${port}`, token: 'tok' }),
    });
    try {
      await svc.start();
      const waitConnected = async () => {
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline && !svc.getStatus().tunnelConnected) {
          await new Promise((r) => setTimeout(r, 20));
        }
      };
      await waitConnected();
      expect(svc.getStatus().tunnelConnected).toBe(true);

      svc.reconnect();
      await waitConnected();
      await new Promise((r) => setTimeout(r, 150));
      expect(svc.getStatus().tunnelConnected).toBe(true);
      expect(upgradeCount).toBe(2);
    } finally {
      await svc.stop();
      for (const s of upgradedSockets) s.destroy();
      wsServer.closeAllConnections?.();
      await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    }
  });

  it('HostBridge.resolvePluginUiUrl routes local agy-remote directly to loopback when hubOnline', async () => {
    const tmp = await makeTempDir('desk-hb-agy-');
    const cipher: SafeCipher = {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    };
    const store = new CredentialStore({
      filePath: path.join(tmp, 'accounts.json'),
      cipher,
    });
    await store.upsertAccount({
      gatewayUrl: 'https://host.example.com',
      deviceId: 'dev-1',
      clientDeviceId: 'mbp-self',
      token: 'tok-123',
      label: 'Self',
      makeActive: true,
    });
    let hubOnline = true;
    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'mbp-self',
      getLocalAgyProxy: () => ({
        proxyUrl: 'http://127.0.0.1:50097',
        machineId: 'mbp-self',
        hubOnline,
      }),
    });

    const selfUrl = await bridge.resolvePluginUiUrl('/plugins/agy-remote/?ticket=t1&theme=dark&lang=zh&machine=mbp-self');
    expect(selfUrl).toBe('http://127.0.0.1:50097/?theme=dark&lang=zh&hostTheme=dark');

    const defaultSelfUrl = await bridge.resolvePluginUiUrl('/plugins/agy-remote/?ticket=t2&theme=light&lang=zh');
    expect(defaultSelfUrl).toBe('http://127.0.0.1:50097/?theme=light&lang=zh&hostTheme=light');

    const remoteMachineUrl = await bridge.resolvePluginUiUrl('/plugins/agy-remote/?ticket=t3&machine=other-pc');
    expect(remoteMachineUrl).toBe('https://host.example.com/plugins/agy-remote/?ticket=t3&machine=other-pc');

    hubOnline = false;
    const offlineFallbackUrl = await bridge.resolvePluginUiUrl('/plugins/agy-remote/?ticket=t4&machine=mbp-self');
    expect(offlineFallbackUrl).toBe('https://host.example.com/plugins/agy-remote/?ticket=t4&machine=mbp-self');
  });

  it('DesktopAgyEmbeddedProxy marks ECONNREFUSED hub port unreachable so health reports hubOnline=false', async () => {
    const daemonDir = await makeTempDir('desk-agy-dead-hub-');
    // Allocate and immediately close a port to guarantee ECONNREFUSED
    const tmpSrv = http.createServer();
    await new Promise<void>((r) => tmpSrv.listen(0, '127.0.0.1', r));
    const deadPort = (tmpSrv.address() as { port: number }).port;
    await new Promise<void>((r) => tmpSrv.close(() => r()));

    await fs.writeFile(
      path.join(daemonDir, 'hub_dead.json'),
      JSON.stringify({ pid: process.pid, httpPort: deadPort, csrfToken: 'stale-csrf' }),
    );

    const proxy = new DesktopAgyEmbeddedProxy({ daemonDir, verifyDesktopProcess: false });
    const proxyUrl = await proxy.start();
    try {
      const authHeaders = { 'x-rokbot-local-token': proxy.authToken };
      // Initially sees hub_*.json
      expect(proxy.getHub()?.httpPort).toBe(deadPort);

      // Request hits dead port -> ECONNREFUSED -> 502 + marks port unreachable
      const res = await fetch(`${proxyUrl}/`, { headers: authHeaders });
      expect(res.status).toBe(502);

      // Now getHub() and /__agy_health report offline during cooldown
      expect(proxy.getHub()).toBeNull();
      const health = (await (await fetch(`${proxyUrl}/__agy_health`, { headers: authHeaders })).json()) as { hubOnline: boolean };
      expect(health.hubOnline).toBe(false);
    } finally {
      await proxy.stop();
    }
  });

  it('DesktopAgyTailcatServe forwards relay config in mode=serve stdin JSON', async () => {
    const stateDir = await makeTempDir('desk-agy-relay-');
    const capturedFile = path.join(stateDir, 'captured-cfg.json');
    const fakeTailcat = path.join(stateDir, 'fake-tailcat-relay.mjs');
    const mockLink = `tailcat://connect/tc${'r'.repeat(40)}?port=8000`;
    await fs.writeFile(
      fakeTailcat,
      `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', (line) => {
  fs.writeFileSync(${JSON.stringify(capturedFile)}, line, 'utf8');
  process.stdout.write(JSON.stringify({ ready: true, status: { link: '${mockLink}', state: 'ready' } }) + '\\n');
});
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );

    const serve = new DesktopAgyTailcatServe({ stateDir, binaryPath: fakeTailcat });
    try {
      const link = await serve.start('http://127.0.0.1:59056', { relay: 'derp.example.com:18080' });
      expect(link).toBe(mockLink);
      const cfg = JSON.parse(await fs.readFile(capturedFile, 'utf8')) as Record<string, unknown>;
      expect(cfg.mode).toBe('serve');
      expect(cfg.target).toBe('127.0.0.1:59056');
      expect(cfg.relay).toBe('derp.example.com:18080');
    } finally {
      serve.stop();
    }
  });

  it('connectRawWebSocket and tunnel ws_open strip sec-websocket-extensions while preserving sec-websocket-protocol', async () => {
    const seenUpgradeHeaders: Array<http.IncomingHttpHeaders> = [];
    const sockets: Array<{ close: (code?: number, reason?: string) => void }> = [];
    const hubServer = http.createServer();
    hubServer.on('upgrade', (req, sock, head) => {
      seenUpgradeHeaders.push(req.headers);
      const client = acceptRawWebSocket(req, sock, head, {});
      if (client) sockets.push(client);
    });
    await new Promise<void>((r) => hubServer.listen(0, '127.0.0.1', r));
    servers.push(hubServer);
    const hubPort = (hubServer.address() as { port: number }).port;

    // 1. Direct connectRawWebSocket strips permessage-deflate negotiation header
    await new Promise<void>((resolve, reject) => {
      const h = connectRawWebSocket({
        url: `ws://127.0.0.1:${hubPort}/connect-websocket`,
        headers: {
          'sec-websocket-extensions': 'permessage-deflate; client_max_window_bits',
          'sec-websocket-protocol': 'custom.sub',
          'sec-websocket-key': 'bad-caller-key',
          'sec-websocket-version': '99',
          'sec-websocket-accept': 'bad-accept',
        },
        onOpen: (ws) => {
          ws.close(1000);
        },
        onClose: () => resolve(),
        onUpgradeRejected: (st) => reject(new Error(`Unexpected HTTP ${st}`)),
      });
      setTimeout(() => {
        h.abort();
        reject(new Error('timeout'));
      }, 3000).unref();
    });
    expect(seenUpgradeHeaders[0]?.['sec-websocket-extensions']).toBeUndefined();
    expect(seenUpgradeHeaders[0]?.['sec-websocket-protocol']).toBe('custom.sub');
    expect(seenUpgradeHeaders[0]?.['sec-websocket-version']).toBe('13');

    // 2. Tunnel ws_open through DesktopAgyRemoteService strips sec-websocket-extensions too
    const daemonDir = await makeTempDir('desk-agy-ws-daemon-');
    const stateDir = await makeTempDir('desk-agy-ws-state-');
    await fs.writeFile(
      path.join(daemonDir, 'hub_ws.json'),
      JSON.stringify({ pid: process.pid, httpPort: hubPort, csrfToken: 'ws-csrf' }),
    );
    let openedSeen = false;
    const mockHost = http.createServer();
    mockHost.on('upgrade', (req, sock, head) => {
      const client = acceptRawWebSocket(req, sock, head, {
        onMessage: (buf) => {
          const msg = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
          if (msg.type === 'hello') {
            client?.sendText(
              JSON.stringify({
                type: 'ws_open',
                wsId: 'ws-1',
                path: '/connect-websocket',
                headers: {
                  'sec-websocket-extensions': 'permessage-deflate; client_max_window_bits',
                  'sec-websocket-protocol': 'voice.v1',
                  host: 'evil.example',
                  origin: 'https://evil.example',
                },
              }),
            );
          } else if (msg.type === 'ws_open' && msg.wsId === 'ws-1') {
            openedSeen = true;
          }
        },
      });
      if (client) sockets.push(client);
    });
    await new Promise<void>((r) => mockHost.listen(0, '127.0.0.1', r));
    servers.push(mockHost);
    const hostPort = (mockHost.address() as { port: number }).port;

    const svc = new DesktopAgyRemoteService({
      stateDir,
      machineId: 'test-ws-mbp',
      daemonDir,
      verifyDesktopProcess: false,
      tailcatBinaryPath: path.join(stateDir, 'missing-tailcat'),
      getAccount: async () => ({ id: 'acct-ws', gatewayUrl: `http://127.0.0.1:${hostPort}`, token: 'tok-ws' }),
    });
    services.push(svc);
    await svc.start();
    const deadline = Date.now() + 5_000;
    while (!openedSeen && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    for (const s of sockets) s.close(1000);
    expect(openedSeen).toBe(true);
    expect(seenUpgradeHeaders.length).toBeGreaterThanOrEqual(2);
    const tunneledHeaders = seenUpgradeHeaders[1]!;
    expect(tunneledHeaders['sec-websocket-extensions']).toBeUndefined();
    expect(tunneledHeaders['sec-websocket-protocol']).toBe('voice.v1');
  });
});
