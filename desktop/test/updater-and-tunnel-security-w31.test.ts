import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { DesktopAgyRemoteService } from '../src/main/agy-remote.js';
import type { CodingWorkbenchService } from '../src/main/coding-workbench/index.js';
import { DesktopCodingWorkbenchRemoteService } from '../src/main/coding-workbench/remote-server.js';
import type { HostBridge } from '../src/main/host-bridge.js';
import {
  acceptRawWebSocket,
  connectRawWebSocket,
  encodeWsFrame,
  forwardTunnelHttpRequest,
  isValidTunnelPath,
  type RawWsClient,
} from '../src/main/raw-ws.js';
import { UpdaterController, buildWindowsAsarUpdateScript } from '../src/main/updater.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => undefined);
  }
});

describe('w31 updater path-traversal containment', () => {
  it('sanitizes traversal manifest.version and keeps staged file strictly inside stagingDir', async () => {
    const rootDir = await makeTmp('rokbot-w31-updater-');
    const stagingDir = path.join(rootDir, 'nested', 'staging');
    await fs.mkdir(stagingDir, { recursive: true });

    const payload = Buffer.from('ROKBOT-SAFE-ASAR-PAYLOAD');
    const gzPayload = zlib.gzipSync(payload);
    const evilManifest = {
      version: '99.0.0/../../evil',
      sha256: sha256(Buffer.from('zip-unused')),
      zipUrl: 'https://updates.invalid/RokBot-win-x64.zip',
      asar: {
        electronVersion: '45.6.0',
        sha256: sha256(payload),
        gzSha256: sha256(gzPayload),
        gzSize: gzPayload.length,
        gzUrl: 'https://updates.invalid/app.asar.gz',
      },
    };

    const hostBridge = {
      request: async () => ({ status: 404, headers: {}, body: {} }),
    } as unknown as HostBridge;

    const ctrl = new UpdaterController({
      prefsFilePath: path.join(rootDir, 'prefs.json'),
      currentVersion: '0.1.0',
      platform: 'win32',
      hostBridge,
      manifestUrl: 'https://updates.invalid/win.json',
      stagingDir,
      currentElectronVersion: '45.6.0',
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('win.json')) {
          return new Response(JSON.stringify(evilManifest), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(new Uint8Array(gzPayload), { status: 200 });
      },
    });

    const checkState = await ctrl.checkForUpdates();
    expect(checkState.available).toBe(true);

    const dlState = await ctrl.downloadUpdate();
    expect(dlState.status).toBe('downloaded');
    expect(dlState.stagedPath).toBeTruthy();

    const resolvedStaging = path.resolve(stagingDir);
    const resolvedStaged = path.resolve(dlState.stagedPath!);
    expect(path.dirname(resolvedStaged)).toBe(resolvedStaging);
    expect(resolvedStaged.startsWith(resolvedStaging + path.sep)).toBe(true);
    expect(path.basename(resolvedStaged)).toBe('staged-99.0.0_____evil.bin');
    expect((await fs.readFile(resolvedStaged)).equals(payload)).toBe(true);

    // Ensure nothing was written outside stagingDir (e.g. rootDir/evil.bin or rootDir/nested/evil.bin)
    await expect(fs.access(path.join(rootDir, 'evil.bin'))).rejects.toThrow();
    await expect(fs.access(path.join(rootDir, 'nested', 'evil.bin'))).rejects.toThrow();
  });

  it('sanitizes backslash/dot-dot traversal manifest.version on darwin zip-full staging', async () => {
    const rootDir = await makeTmp('rokbot-w31-updater-mac-');
    const stagingDir = path.join(rootDir, 'staging');
    await fs.mkdir(stagingDir, { recursive: true });

    const zipBytes = Buffer.from('PK\x03\x04-MAC-ZIP-PAYLOAD');
    const evilManifest = {
      version: '..\\..\\pwned',
      sha256: sha256(zipBytes),
      size: zipBytes.length,
      zipUrl: 'https://updates.invalid/RokBot-mac.zip',
    };

    const hostBridge = {
      request: async () => ({ status: 404, headers: {}, body: {} }),
    } as unknown as HostBridge;

    const ctrl = new UpdaterController({
      prefsFilePath: path.join(rootDir, 'prefs.json'),
      currentVersion: '0.1.0',
      platform: 'darwin',
      hostBridge,
      manifestUrl: 'https://updates.invalid/mac.json',
      stagingDir,
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('mac.json')) {
          return new Response(JSON.stringify(evilManifest), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(new Uint8Array(zipBytes), { status: 200 });
      },
    });

    // compareSemver('..\\..\\pwned', '0.1.0') is 0 vs 0.1.0 -> use version with numeric prefix
    evilManifest.version = '99.1.0\\..\\..\\pwned';
    const checkState = await ctrl.checkForUpdates();
    expect(checkState.available).toBe(true);

    const dlState = await ctrl.downloadUpdate();
    const resolvedStaging = path.resolve(stagingDir);
    const resolvedStaged = path.resolve(dlState.stagedPath!);
    expect(path.dirname(resolvedStaged)).toBe(resolvedStaging);
    expect(resolvedStaged.startsWith(resolvedStaging + path.sep)).toBe(true);
    expect(path.basename(resolvedStaged)).toBe('staged-99.1.0_____pwned.zip');
  });

  it('sanitizes version in Windows batch update scripts against quote/command injection', () => {
    const script = buildWindowsAsarUpdateScript({
      parentPid: 1234,
      stagedAsarPath: 'C:\\staging\\staged.bin',
      installDir: 'C:\\Program Files\\RokBot',
      version: '1.0.0" & calc.exe & "',
    });
    expect(script).not.toContain('calc.exe & "');
    expect(script).toContain('DisplayVersion /t REG_SZ /d "1.0.0____calc.exe____"');
  });
});

describe('w31 tunnel http_req validation & raw-ws defensive error handling', () => {
  it('isValidTunnelPath rejects non-slash, protocol-relative //, backslash, whitespace, and control chars', () => {
    expect(isValidTunnelPath('/')).toBe(true);
    expect(isValidTunnelPath('/api/items?a=1&b=2')).toBe(true);

    expect(isValidTunnelPath('')).toBe(false);
    expect(isValidTunnelPath('http://evil.example/')).toBe(false);
    expect(isValidTunnelPath('//evil.example/foo')).toBe(false);
    expect(isValidTunnelPath('/foo bar')).toBe(false);
    expect(isValidTunnelPath('/foo\tbar')).toBe(false);
    expect(isValidTunnelPath('/foo\r\nHost: evil')).toBe(false);
    expect(isValidTunnelPath('/foo\\bar')).toBe(false);
    expect(isValidTunnelPath('/foo\x00bar')).toBe(false);
    expect(isValidTunnelPath('/foo\x7fbar')).toBe(false);
  });

  it('forwardTunnelHttpRequest rejects invalid paths/methods and catches synchronous http.request errors cleanly', async () => {
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${req.method}:${req.url}`);
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const port = (upstream.address() as { port: number }).port;

    const sent: Array<Record<string, unknown>> = [];
    const active = new Map<string, http.ClientRequest>();
    const sendFrame = (f: Record<string, unknown>) => sent.push(f);

    // Invalid paths
    for (const badPath of ['//evil.example/', '/has space', '/crlf\r\nInject: 1', '/back\\slash', '/nul\x00byte', 'relative']) {
      sent.length = 0;
      expect(() =>
        forwardTunnelHttpRequest({
          msg: { type: 'http_req', reqId: 'bad-path', method: 'GET', path: badPath },
          port,
          offlineError: 'offline',
          activeHttpReqs: active,
          sendFrame,
        }),
      ).not.toThrow();
      expect(sent).toEqual([{ type: 'http_res_error', reqId: 'bad-path', error: 'Invalid HTTP path' }]);
      expect(active.size).toBe(0);
    }

    // Invalid methods
    for (const badMethod of ['TRACE', 'CONNECT', 'get', 'GET / HTTP/1.1\r\n', '']) {
      sent.length = 0;
      expect(() =>
        forwardTunnelHttpRequest({
          msg: { type: 'http_req', reqId: 'bad-method', method: badMethod, path: '/' },
          port,
          offlineError: 'offline',
          activeHttpReqs: active,
          sendFrame,
        }),
      ).not.toThrow();
      expect(sent).toEqual([{ type: 'http_res_error', reqId: 'bad-method', error: 'Invalid HTTP method' }]);
      expect(active.size).toBe(0);
    }

    // Invalid header value triggers synchronous http.request() throw -> caught and converted to http_res_error
    sent.length = 0;
    expect(() =>
      forwardTunnelHttpRequest({
        msg: {
          type: 'http_req',
          reqId: 'bad-hdr',
          method: 'GET',
          path: '/ok',
          headers: { 'x-evil': 'value\r\nInjected: yes' },
        },
        port,
        offlineError: 'offline',
        activeHttpReqs: active,
        sendFrame,
      }),
    ).not.toThrow();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'http_res_error', reqId: 'bad-hdr' });
    expect(typeof sent[0]?.error).toBe('string');
    expect(active.size).toBe(0);

    // Valid allowlisted method succeeds
    sent.length = 0;
    forwardTunnelHttpRequest({
      msg: { type: 'http_req', reqId: 'good-post', method: 'POST', path: '/ok?x=1' },
      port,
      offlineError: 'offline',
      activeHttpReqs: active,
      sendFrame,
    });
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !sent.some((f) => f.type === 'http_res_end' && f.reqId === 'good-post')) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(sent.find((f) => f.type === 'http_res_start' && f.reqId === 'good-post')).toMatchObject({ status: 200 });
  });

  it('DesktopAgyRemoteService and DesktopCodingWorkbenchRemoteService return http_res_error over real WS tunnel without crashing', async () => {
    const daemonDir = await makeTmp('desk-w31-agy-daemon-');
    const stateDir = await makeTmp('desk-w31-agy-state-');

    const receivedByServer: Array<Record<string, unknown>> = [];
    const upgradedSockets = new Set<import('node:stream').Duplex>();
    let serverWsClient: RawWsClient | null = null;
    const wsServer = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    wsServer.on('upgrade', (req, sock, head) => {
      upgradedSockets.add(sock);
      sock.on('close', () => upgradedSockets.delete(sock));
      sock.on('error', () => undefined);
      serverWsClient = acceptRawWebSocket(req, sock, head, {
        onMessage: (data) => {
          try {
            receivedByServer.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
          } catch {
            // ignore
          }
        },
      });
    });
    await new Promise<void>((resolve) => wsServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
      serverWsClient?.close();
      for (const s of upgradedSockets) s.destroy();
      wsServer.closeAllConnections?.();
      return new Promise<void>((resolve) => wsServer.close(() => resolve()));
    });
    const wsPort = (wsServer.address() as { port: number }).port;

    // 1. DesktopAgyRemoteService over real WebSocket
    const agySvc = new DesktopAgyRemoteService({
      stateDir,
      machineId: 'w31-agy',
      daemonDir,
      verifyDesktopProcess: false,
      tailcatBinaryPath: path.join(stateDir, 'missing-tailcat'),
      getAccount: async () => ({ id: 'acct', gatewayUrl: `http://127.0.0.1:${wsPort}`, token: 'tok' }),
    });
    cleanups.push(() => agySvc.stop());
    await agySvc.start();

    const waitAgyConnected = async () => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && !agySvc.getStatus().tunnelConnected) {
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    await waitAgyConnected();
    expect(agySvc.getStatus().tunnelConnected).toBe(true);
    expect(serverWsClient).not.toBeNull();

    // Send malformed http_req frames over WS tunnel
    serverWsClient!.sendText(JSON.stringify({ type: 'http_req', reqId: 'agy-space', method: 'GET', path: '/bad path' }));
    serverWsClient!.sendText(JSON.stringify({ type: 'http_req', reqId: 'agy-crlf', method: 'GET', path: '/bad\r\npath' }));
    serverWsClient!.sendText(JSON.stringify({ type: 'http_req', reqId: 'agy-proto', method: 'GET', path: '//evil.com' }));
    serverWsClient!.sendText(JSON.stringify({ type: 'http_req', reqId: 'agy-meth', method: 'TRACE', path: '/__agy_health' }));
    serverWsClient!.sendText(
      JSON.stringify({
        type: 'http_req',
        reqId: 'agy-hdr',
        method: 'GET',
        path: '/__agy_health',
        headers: { 'x-bad': '1\r\n2' },
      }),
    );

    const deadlineAgy = Date.now() + 2_000;
    while (
      Date.now() < deadlineAgy &&
      receivedByServer.filter((f) => f.type === 'http_res_error').length < 5
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }

    expect(receivedByServer.find((f) => f.reqId === 'agy-space')).toMatchObject({
      type: 'http_res_error',
      error: 'Invalid HTTP path',
    });
    expect(receivedByServer.find((f) => f.reqId === 'agy-crlf')).toMatchObject({
      type: 'http_res_error',
      error: 'Invalid HTTP path',
    });
    expect(receivedByServer.find((f) => f.reqId === 'agy-proto')).toMatchObject({
      type: 'http_res_error',
      error: 'Invalid HTTP path',
    });
    expect(receivedByServer.find((f) => f.reqId === 'agy-meth')).toMatchObject({
      type: 'http_res_error',
      error: 'Invalid HTTP method',
    });
    expect(receivedByServer.find((f) => f.reqId === 'agy-hdr')).toMatchObject({
      type: 'http_res_error',
    });
    expect(agySvc.getStatus().tunnelConnected).toBe(true);
    await agySvc.stop();

    // 2. DesktopCodingWorkbenchRemoteService over real WebSocket
    receivedByServer.length = 0;
    serverWsClient = null;
    const mockWbSvc = {
      subscribe: () => () => {},
      getRuntimeSummary: () => ({
        runningCount: 0,
        waitingCount: 0,
        engines: { codex: false, claude: false, agy: false, acp: false },
      }),
      detectEngines: async () => ({}),
    } as unknown as CodingWorkbenchService;

    const wbRemote = new DesktopCodingWorkbenchRemoteService({
      service: mockWbSvc,
      machineId: 'w31-wb',
      preferredPort: 0,
      getAccount: async () => ({ id: 'acct', gatewayUrl: `http://127.0.0.1:${wsPort}`, token: 'tok' }),
    });
    cleanups.push(() => wbRemote.stop());
    await wbRemote.start();

    const deadlineWbConn = Date.now() + 3_000;
    while (Date.now() < deadlineWbConn && !wbRemote.getStatus().tunnelConnected) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(wbRemote.getStatus().tunnelConnected).toBe(true);
    expect(serverWsClient).not.toBeNull();

    serverWsClient!.sendText(JSON.stringify({ type: 'http_req', reqId: 'wb-space', method: 'GET', path: '/a b' }));
    serverWsClient!.sendText(JSON.stringify({ type: 'http_req', reqId: 'wb-meth', method: 'CONNECT', path: '/' }));
    serverWsClient!.sendText(
      JSON.stringify({
        type: 'http_req',
        reqId: 'wb-hdr',
        method: 'GET',
        path: '/',
        headers: { 'x-bad': 'val\r\ninject' },
      }),
    );

    const deadlineWbErr = Date.now() + 2_000;
    while (
      Date.now() < deadlineWbErr &&
      receivedByServer.filter((f) => f.type === 'http_res_error').length < 3
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(receivedByServer.find((f) => f.reqId === 'wb-space')).toMatchObject({
      type: 'http_res_error',
      error: 'Invalid HTTP path',
    });
    expect(receivedByServer.find((f) => f.reqId === 'wb-meth')).toMatchObject({
      type: 'http_res_error',
      error: 'Invalid HTTP method',
    });
    expect(receivedByServer.find((f) => f.reqId === 'wb-hdr')).toMatchObject({
      type: 'http_res_error',
    });
    expect(wbRemote.getStatus().tunnelConnected).toBe(true);
  });

  it('raw-ws catches synchronous exceptions thrown by opts.onMessage (single & fragmented) and closes cleanly with 1011', async () => {
    const errors: string[] = [];
    const closes: Array<{ code: number; reason: string }> = [];

    const upgradedSockets = new Set<import('node:stream').Duplex>();
    const srv = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    srv.on('upgrade', (req, sock) => {
      upgradedSockets.add(sock);
      sock.on('close', () => upgradedSockets.delete(sock));
      sock.on('error', () => undefined);
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = crypto
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      sock.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      if (req.url === '/frag') {
        // Send 2-frame fragmented text message
        const f1 = encodeWsFrame(0x1, Buffer.from('hel'), false);
        f1[0] = 0x01; // FIN=0, opcode=1
        const f2 = encodeWsFrame(0x0, Buffer.from('lo'), false); // FIN=1, opcode=0
        sock.write(Buffer.concat([f1, f2]));
      } else {
        sock.write(encodeWsFrame(0x1, Buffer.from('boom'), false));
      }
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
      for (const s of upgradedSockets) s.destroy();
      srv.closeAllConnections?.();
      return new Promise<void>((resolve) => srv.close(() => resolve()));
    });
    const port = (srv.address() as { port: number }).port;

    for (const pathName of ['/single', '/frag']) {
      errors.length = 0;
      closes.length = 0;
      await new Promise<void>((resolve) => {
        connectRawWebSocket({
          url: `ws://127.0.0.1:${port}${pathName}`,
          onMessage: () => {
            throw new Error(`handler crash ${pathName}`);
          },
          onError: (err) => errors.push(err.message),
          onClose: (code, reason) => {
            closes.push({ code, reason });
            resolve();
          },
        });
      });
      expect(errors).toEqual([`handler crash ${pathName}`]);
      expect(closes).toEqual([{ code: 1011, reason: 'message handler error' }]);
    }
  });
});
