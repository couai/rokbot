import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthService } from '../src/auth/service.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { BoundedStaticFileCache } from '../src/server/app/static-assets.js';
import {
  findMigrationTokenOwner,
  handlePublicMigrationInbox,
  MAX_MIGRATION_PACKAGES,
  MAX_MIGRATION_TOTAL_BYTES,
  MIGRATION_INBOX_POST_LIMIT,
  type ParsedMigrationPackage,
} from '../src/server/migrate.js';
import { proxyVncWebSocket } from '../src/server/vnc/websocket.js';
import { HostDatabase } from '../src/storage/db.js';
import { HttpError } from '../src/util/http.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createDbFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-hardening-db-'));
  const db = new HostDatabase(dir);
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      // ignore
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db };
}

async function bootHostFixture(webDistDir?: string): Promise<{
  dir: string;
  server: HostServer;
  adminToken: string;
  adminUserId: string;
}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-hardening-srv-'));
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
    ...(webDistDir ? { webDistDir } : {}),
  });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  await server.start(false);
  const adminToken = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'Test' }).token;
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, server, adminToken, adminUserId: admin.id };
}

function makeMockJsonPostRequest(
  payload: unknown,
  opts: { remoteAddress?: string; contentType?: string; contentLength?: number } = {},
): http.IncomingMessage {
  const bodyBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload), 'utf8');
  const stream = new PassThrough() as unknown as http.IncomingMessage;
  stream.method = 'POST';
  stream.headers = {
    'content-type': opts.contentType ?? 'application/json',
    ...(opts.contentLength !== undefined ? { 'content-length': String(opts.contentLength) } : {}),
  };
  (stream as unknown as { socket: { remoteAddress: string } }).socket = {
    remoteAddress: opts.remoteAddress ?? '203.0.113.10',
  };
  queueMicrotask(() => {
    (stream as unknown as PassThrough).end(bodyBuf);
  });
  return stream;
}

function makeMockRes(): {
  res: http.ServerResponse;
  statusCode: () => number;
  headers: () => Record<string, unknown>;
  body: () => string;
} {
  let code = 200;
  let hdrs: Record<string, unknown> = {};
  const chunks: Buffer[] = [];
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writeHead(status: number, headers?: Record<string, unknown>) {
      code = status;
      hdrs = headers ?? {};
      this.headersSent = true;
      return this;
    },
    end(data?: Buffer | string) {
      if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
      this.writableEnded = true;
      return this;
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    statusCode: () => code,
    headers: () => hdrs,
    body: () => Buffer.concat(chunks).toString('utf8'),
  };
}

describe('Task 1: Migration inbox rate limit, quotas, and token lookup optimization', () => {
  it('findMigrationTokenOwner skips JSON.parse for non-matching migrate_tokens rows', () => {
    const { db } = createDbFixture();
    const auth = new AuthService(db);
    const u1 = auth.createUser({ username: 'u1', password: 'password123', role: 'member' });
    const u2 = auth.createUser({ username: 'u2', password: 'password123', role: 'member' });
    const u3 = auth.createUser({ username: 'u3', password: 'password123', role: 'member' });

    db.setJsonScope(`migrate_tokens:${u1.id}`, [{ id: 'tok-alpha', active: true }]);
    db.setJsonScope(`migrate_tokens:${u2.id}`, [{ id: 'tok-beta', active: true }]);
    db.setJsonScope(`migrate_tokens:${u3.id}`, [{ id: 'tok-target-999', label: 'Target', active: true }]);

    const parseSpy = vi.spyOn(JSON, 'parse');
    const miss = findMigrationTokenOwner(db, 'tok-does-not-exist');
    expect(miss).toBeNull();
    expect(parseSpy).toHaveBeenCalledTimes(0);

    const hit = findMigrationTokenOwner(db, 'tok-target-999');
    expect(hit).toMatchObject({
      userId: u3.id,
      token: { id: 'tok-target-999', label: 'Target' },
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it('enforces per-IP and per-token rate limits (429) with bounded bucket eviction', async () => {
    const { db } = createDbFixture();
    const auth = new AuthService(db);
    const user = auth.createUser({ username: 'alice', password: 'password123', role: 'member' });
    const now = Date.now();
    db.setJsonScope(`migrate_tokens:${user.id}`, [
      { id: 'tok-ip-test-1', active: true, expiresAt: now + 3600_000, scope: 'single', label: 'A' },
      { id: 'tok-ip-test-2', active: true, expiresAt: now + 3600_000, scope: 'single', label: 'B' },
      { id: 'tok-shared', active: true, expiresAt: now + 3600_000, scope: 'single', label: 'Shared' },
    ]);

    // 1. Per-IP limit across different tokens
    for (let i = 0; i < MIGRATION_INBOX_POST_LIMIT; i++) {
      const tok = i % 2 === 0 ? 'tok-ip-test-1' : 'tok-ip-test-2';
      const mock = makeMockRes();
      await handlePublicMigrationInbox(
        makeMockJsonPostRequest({ userMemory: `note-${i}` }, { remoteAddress: '198.51.100.5' }),
        mock.res,
        tok,
        db,
      );
      expect(mock.statusCode()).toBe(201);
    }
    await expect(
      handlePublicMigrationInbox(
        makeMockJsonPostRequest({ userMemory: 'overflow' }, { remoteAddress: '198.51.100.5' }),
        makeMockRes().res,
        'tok-ip-test-1',
        db,
      ),
    ).rejects.toMatchObject({ status: 429 });

    // 2. Per-token limit across distinct client IPs
    for (let i = 0; i < MIGRATION_INBOX_POST_LIMIT; i++) {
      const mock = makeMockRes();
      await handlePublicMigrationInbox(
        makeMockJsonPostRequest({ userMemory: `shared-${i}` }, { remoteAddress: `198.51.101.${i + 1}` }),
        mock.res,
        'tok-shared',
        db,
      );
      expect(mock.statusCode()).toBe(201);
    }
    await expect(
      handlePublicMigrationInbox(
        makeMockJsonPostRequest({ userMemory: 'shared-over' }, { remoteAddress: '198.51.101.99' }),
        makeMockRes().res,
        'tok-shared',
        db,
      ),
    ).rejects.toMatchObject({ status: 429 });
  });

  it('enforces >= 20 package count quota (400), total byte quota (413), and corrupt ZIP rejection (400) via HTTP', async () => {
    const { server, adminToken, adminUserId } = await bootHostFixture();
    const tokRes = await fetch(`${server.url}/local/migrate/tokens`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Quota Test', scope: 'single' }),
    });
    expect(tokRes.status).toBe(201);
    const { token } = (await tokRes.json()) as { token: { id: string } };

    // Corrupt ZIP returns 400 instead of 500
    const badZipRes = await fetch(`${server.url}/api/migrate/inbox/${token.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: Buffer.from('not-a-valid-zip'),
    });
    expect(badZipRes.status).toBe(400);

    // Seed 20 stored packages -> 21st upload is rejected with 400
    const dummyPkgs: ParsedMigrationPackage[] = Array.from({ length: MAX_MIGRATION_PACKAGES }, (_, i) => ({
      id: `pkg-seed-${i}`,
      tokenId: token.id,
      label: 'Seed',
      scope: 'single',
      uploadedAtMs: Date.now(),
      format: 'json',
      userMemory: 'ok',
      bots: [],
      skills: [],
      automations: [],
      imported: false,
    }));
    server.db.setJsonScope(`migrate_packages:${adminUserId}`, dummyPkgs);

    const overCountRes = await fetch(`${server.url}/api/migrate/inbox/${token.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userMemory: '21st package' }),
    });
    expect(overCountRes.status).toBe(400);

    // Seed a single package occupying the total byte quota -> next upload returns 413
    const hugeMemory = 'x'.repeat(MAX_MIGRATION_TOTAL_BYTES);
    server.db.setJsonScope(`migrate_packages:${adminUserId}`, [
      { ...dummyPkgs[0]!, id: 'pkg-huge', userMemory: hugeMemory },
    ]);
    const overBytesRes = await fetch(`${server.url}/api/migrate/inbox/${token.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userMemory: 'small extra payload' }),
    });
    expect(overBytesRes.status).toBe(413);
  });
});

describe('Task 2: Non-blocking async + bounded cached static assets and avatars', () => {
  it('BoundedStaticFileCache evicts LRU entries on count and byte limits and invalidates on mtime/size change', () => {
    const cache = new BoundedStaticFileCache(3, 10, 6);
    cache.set('/a', 100, 4, '"a"', Buffer.from('aaaa'));
    cache.set('/b', 100, 4, '"b"', Buffer.from('bbbb'));
    // Touch /a so /b becomes LRU
    expect(cache.get('/a', 100, 4)?.etag).toBe('"a"');
    // Adding /c (4 bytes) exceeds maxTotalBytes (4+4+4=12 > 10), evicting /b
    cache.set('/c', 100, 4, '"c"', Buffer.from('cccc'));
    expect(cache.get('/b', 100, 4)).toBeUndefined();
    expect(cache.get('/a', 100, 4)?.buf?.toString()).toBe('aaaa');
    // Mtime or size change invalidates
    expect(cache.get('/a', 101, 4)).toBeUndefined();
    // Oversized file (>6 bytes) stores metadata only (buf: null) so 304 ETag remains usable without RAM bloat
    cache.set('/big', 200, 9, '"big"', Buffer.from('123456789'));
    const big = cache.get('/big', 200, 9);
    expect(big?.etag).toBe('"big"');
    expect(big?.buf).toBeNull();
  });

  it('serves /web/* asynchronously with cache hits, 304 before readFile, mtime invalidation, and strict path safety', async () => {
    const webDist = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-webdist-async-'));
    cleanups.push(() => fs.rmSync(webDist, { recursive: true, force: true }));
    fs.mkdirSync(path.join(webDist, 'assets'), { recursive: true });
    const indexPath = path.join(webDist, 'index.html');
    const jsPath = path.join(webDist, 'assets', 'bundle-12345678.js');
    fs.writeFileSync(indexPath, '<!doctype html><html><body>v1</body></html>');
    fs.writeFileSync(jsPath, 'console.log("v1");');

    const { server } = await bootHostFixture(webDist);

    const existsSyncSpy = vi.spyOn(fs, 'existsSync');
    const statSyncSpy = vi.spyOn(fs, 'statSync');
    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    const readFileAsyncSpy = vi.spyOn(fs.promises, 'readFile');

    // First request populates cache
    const res1 = await fetch(`${server.url}/web/assets/bundle-12345678.js`);
    expect(res1.status).toBe(200);
    expect(await res1.text()).toBe('console.log("v1");');
    const etag1 = res1.headers.get('etag')!;
    expect(etag1).toMatch(/^"web-/);
    expect(readFileAsyncSpy).toHaveBeenCalledTimes(1);

    // Second request with If-None-Match hits cache and returns 304 without readFile
    const res304 = await fetch(`${server.url}/web/assets/bundle-12345678.js`, {
      headers: { 'If-None-Match': etag1 },
    });
    expect(res304.status).toBe(304);
    expect(readFileAsyncSpy).toHaveBeenCalledTimes(1);

    // Third request without If-None-Match serves 200 from cached buffer without readFile
    const res200 = await fetch(`${server.url}/web/assets/bundle-12345678.js`);
    expect(res200.status).toBe(200);
    expect(await res200.text()).toBe('console.log("v1");');
    expect(readFileAsyncSpy).toHaveBeenCalledTimes(1);

    // Updating file on disk invalidates cache (different size/mtimeMs)
    fs.writeFileSync(jsPath, 'console.log("v2-updated");');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(jsPath, future, future);
    const resUpdated = await fetch(`${server.url}/web/assets/bundle-12345678.js`, {
      headers: { 'If-None-Match': etag1 },
    });
    expect(resUpdated.status).toBe(200);
    expect(await resUpdated.text()).toBe('console.log("v2-updated");');
    expect(resUpdated.headers.get('etag')).not.toBe(etag1);
    expect(readFileAsyncSpy).toHaveBeenCalledTimes(2);

    // Path traversal stays blocked (encoded slash prevents WHATWG URL pre-normalization, plus direct outside-root check)
    const outsideSecret = path.join(path.dirname(webDist), 'secret.txt');
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_WEB_DIST');
    cleanups.push(() => fs.rmSync(outsideSecret, { force: true }));
    for (const trav of ['/web/assets/..%2fsecret.txt', '/web/assets/%2e%2e%2fsecret.txt']) {
      const travRes = await fetch(`${server.url}${trav}`);
      expect(travRes.status).toBe(403);
    }

    // Zero synchronous fs calls in static-assets.ts for served webDist files
    const syncExistsForServed = existsSyncSpy.mock.calls.filter(
      ([p]) => typeof p === 'string' && p.startsWith(webDist),
    );
    expect(syncExistsForServed).toHaveLength(0);
    expect(statSyncSpy).not.toHaveBeenCalled();
    expect(readFileSyncSpy).not.toHaveBeenCalled();
  });

  it('serves /avatars/:id asynchronously with cache hits and 304 without readFile', async () => {
    const { server, adminToken } = await bootHostFixture();
    const pngStub = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const setAvRes = await fetch(`${server.url}/api/setAgentAvatarBytes`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'main', pngBase64: pngStub.toString('base64') }),
    });
    expect(setAvRes.status).toBe(200);
    const { avatarUrl } = (await setAvRes.json()) as { avatarUrl: string };

    const existsSyncSpy = vi.spyOn(fs, 'existsSync');
    const statSyncSpy = vi.spyOn(fs, 'statSync');
    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    const openAsyncSpy = vi.spyOn(fs.promises, 'open');

    // Unsigned unauthenticated remains 404
    const unauth = await fetch(`${server.url}/avatars/main`);
    expect(unauth.status).toBe(404);

    // First signed fetch reads from disk once
    const av1 = await fetch(`${server.url}${avatarUrl}`);
    expect(av1.status).toBe(200);
    expect(Buffer.from(await av1.arrayBuffer())).toEqual(pngStub);
    const etag = av1.headers.get('etag')!;
    const callsAfterFirst = openAsyncSpy.mock.calls.length;
    expect(callsAfterFirst).toBe(1);

    // Second signed fetch serves from cache (no disk open/read)
    const av2 = await fetch(`${server.url}${avatarUrl}`);
    expect(av2.status).toBe(200);
    expect(Buffer.from(await av2.arrayBuffer())).toEqual(pngStub);
    expect(openAsyncSpy.mock.calls.length).toBe(callsAfterFirst);

    // Conditional If-None-Match returns 304 without disk open/read
    const av304 = await fetch(`${server.url}${avatarUrl}`, {
      headers: { 'If-None-Match': etag },
    });
    expect(av304.status).toBe(304);
    expect(openAsyncSpy.mock.calls.length).toBe(callsAfterFirst);

    expect(existsSyncSpy).not.toHaveBeenCalled();
    expect(statSyncSpy).not.toHaveBeenCalled();
    expect(readFileSyncSpy).not.toHaveBeenCalled();
  });
});

describe('Task 3: VNC WebSocket proxy upstream timeout & early disconnect cleanup', () => {
  it('destroys hanging upstreamReq and closes client socket on connect/upgrade timeout', async () => {
    const upstreamSockets = new Set<net.Socket>();
    const upstreamServer = http.createServer((_req, _res) => {
      // Never respond to HTTP requests
    });
    upstreamServer.on('upgrade', (_req, sock) => {
      // Accept TCP + upgrade request, then stall forever without sending 101;
      // close server half on client EOF just like standard TCP/WS servers.
      const netSock = sock as net.Socket;
      upstreamSockets.add(netSock);
      netSock.on('end', () => netSock.destroy());
      netSock.resume();
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstreamServer.address() as net.AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const s of upstreamSockets) s.destroy();
          upstreamServer.close(() => resolve());
        }),
    );

    const origHttpRequest = http.request.bind(http);
    let capturedUpstreamReq: http.ClientRequest | undefined;
    vi.spyOn(http, 'request').mockImplementation(((...args: Parameters<typeof http.request>) => {
      const r = origHttpRequest(...args);
      capturedUpstreamReq = r;
      return r;
    }) as typeof http.request);

    const clientSocket = new PassThrough() as unknown as net.Socket & PassThrough;
    const chunks: Buffer[] = [];
    clientSocket.on('data', (c: Buffer) => chunks.push(c));
    const closedPromise = new Promise<void>((resolve) => clientSocket.once('close', () => resolve()));

    const registerVncViewer = vi.fn();
    const unregisterVncViewer = vi.fn();
    const req = Object.assign(new EventEmitter(), {
      headers: { host: '127.0.0.1', upgrade: 'websocket', connection: 'Upgrade' },
      socket: { remoteAddress: '127.0.0.1' },
    }) as unknown as http.IncomingMessage;

    proxyVncWebSocket(
      req,
      clientSocket,
      Buffer.alloc(0),
      { registerVncViewer, unregisterVncViewer },
      { agentId: 'main', slot: 'desktop', token: '1' },
      { origin: `http://127.0.0.1:${upstreamPort}`, isDisabled: false, isHost: false },
      { connectTimeoutMs: 60 },
    );

    await closedPromise;
    expect(Buffer.concat(chunks).toString('utf8')).toContain('504 Gateway Timeout');
    expect(capturedUpstreamReq?.destroyed).toBe(true);
    expect(registerVncViewer).not.toHaveBeenCalled();

    // Upstream socket should receive FIN/close as a result of upstreamReq.destroy()
    await new Promise<void>((resolve) => {
      const sock = [...upstreamSockets][0];
      if (!sock || sock.destroyed) {
        resolve();
        return;
      }
      sock.once('close', () => resolve());
      setTimeout(resolve, 1000);
    });
    const stalledSock = [...upstreamSockets][0];
    expect(stalledSock?.destroyed).toBe(true);
  });

  it('destroys upstreamReq immediately when client disconnects before upgrade', async () => {
    let serverUpgradeSocket: net.Socket | undefined;
    const upstreamEnded = Promise.withResolvers<void>();
    const upgradeSeen = Promise.withResolvers<void>();
    const upstreamServer = http.createServer();
    upstreamServer.on('upgrade', (_req, sock) => {
      serverUpgradeSocket = sock as net.Socket;
      serverUpgradeSocket.once('end', () => {
        serverUpgradeSocket?.destroy();
        upstreamEnded.resolve();
      });
      serverUpgradeSocket.resume();
      upgradeSeen.resolve();
      // Hold open until client cancels
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstreamServer.address() as net.AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          serverUpgradeSocket?.destroy();
          upstreamServer.close(() => resolve());
        }),
    );

    const origHttpRequest = http.request.bind(http);
    let capturedUpstreamReq: http.ClientRequest | undefined;
    vi.spyOn(http, 'request').mockImplementation(((...args: Parameters<typeof http.request>) => {
      const r = origHttpRequest(...args);
      capturedUpstreamReq = r;
      return r;
    }) as typeof http.request);

    const clientSocket = new PassThrough() as unknown as net.Socket & PassThrough;
    const registerVncViewer = vi.fn();
    const unregisterVncViewer = vi.fn();
    const req = Object.assign(new EventEmitter(), {
      headers: { host: '127.0.0.1', upgrade: 'websocket', connection: 'Upgrade' },
      socket: { remoteAddress: '127.0.0.1' },
    }) as unknown as http.IncomingMessage;

    proxyVncWebSocket(
      req,
      clientSocket,
      Buffer.alloc(0),
      { registerVncViewer, unregisterVncViewer },
      { agentId: 'main', slot: 'desktop', token: '1' },
      { origin: `http://127.0.0.1:${upstreamPort}`, isDisabled: false, isHost: false },
      { connectTimeoutMs: 5000 },
    );

    await upgradeSeen.promise;
    // Simulate client disconnecting before upstream responds with 101
    clientSocket.destroy();

    await upstreamEnded.promise;
    expect(capturedUpstreamReq?.destroyed).toBe(true);
    expect(serverUpgradeSocket?.destroyed).toBe(true);
    expect(registerVncViewer).not.toHaveBeenCalled();
  });

  it('clears connect timeout after 101 upgrade so active idle tunnels stay open', async () => {
    let serverUpgradeSocket: net.Socket | undefined;
    const upstreamServer = http.createServer();
    upstreamServer.on('upgrade', (_req, sock) => {
      serverUpgradeSocket = sock as net.Socket;
      sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstreamServer.address() as net.AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          serverUpgradeSocket?.destroy();
          upstreamServer.close(() => resolve());
        }),
    );

    const clientSocket = new PassThrough() as unknown as net.Socket & PassThrough;
    const chunks: Buffer[] = [];
    const upgraded = Promise.withResolvers<void>();
    clientSocket.on('data', (c: Buffer) => {
      chunks.push(c);
      if (Buffer.concat(chunks).toString('utf8').includes('101 Switching Protocols')) {
        upgraded.resolve();
      }
    });

    const registerVncViewer = vi.fn();
    const unregisterVncViewer = vi.fn();
    const req = Object.assign(new EventEmitter(), {
      headers: { host: '127.0.0.1', upgrade: 'websocket', connection: 'Upgrade' },
      socket: { remoteAddress: '127.0.0.1' },
    }) as unknown as http.IncomingMessage;

    proxyVncWebSocket(
      req,
      clientSocket,
      Buffer.alloc(0),
      { registerVncViewer, unregisterVncViewer },
      { agentId: 'main', slot: 'desktop', token: '1' },
      { origin: `http://127.0.0.1:${upstreamPort}`, isDisabled: false, isHost: false },
      { connectTimeoutMs: 60 },
    );

    await upgraded.promise;
    // Wait longer than connectTimeoutMs (60ms) to confirm active tunnel isn't killed by connect timeout
    await new Promise((r) => setTimeout(r, 120));
    expect(clientSocket.destroyed).toBe(false);
    expect(serverUpgradeSocket?.destroyed).toBe(false);
    expect(registerVncViewer).toHaveBeenCalledTimes(1);

    const viewerClosed = Promise.withResolvers<void>();
    clientSocket.once('close', () => viewerClosed.resolve());
    clientSocket.destroy();
    await viewerClosed.promise;
    expect(unregisterVncViewer).toHaveBeenCalledTimes(1);
  });
});

// Keep HttpError referenced in case of type-only usage checks
void HttpError;
