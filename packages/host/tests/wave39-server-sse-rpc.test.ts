import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus, MAX_SSE_STREAMS_PER_USER } from '../src/events/bus.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { handleRequest } from '../src/server/app/routes.js';
import { HostDatabase } from '../src/storage/db.js';
import { isHttpsRequest, resolveForwardedProto } from '../src/util/http.js';
import { uuid } from '../src/util/ids.js';
import { RateLimiter } from '../src/util/rate-limit.js';

function createFakeSseResponse(opts?: { writableLength?: number; throwOnWrite?: boolean; throwAtWriteCount?: number }) {
  const emitter = new EventEmitter();
  const chunks: string[] = [];
  let writeCount = 0;

  const res = Object.assign(emitter, {
    writableEnded: false,
    destroyed: false,
    writableLength: opts?.writableLength ?? 0,
    statusCode: 0,
    headers: {} as Record<string, string | string[]>,
    setWritableLength(n: number) {
      res.writableLength = n;
    },
    setTimeout() {},
    setHeader(k: string, v: string | string[]) {
      res.headers[k.toLowerCase()] = v;
    },
    writeHead(status: number, hdrs?: Record<string, string>) {
      res.statusCode = status;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) {
          res.headers[k.toLowerCase()] = v;
        }
      }
    },
    write(chunk: string) {
      writeCount += 1;
      if (opts?.throwOnWrite || (opts?.throwAtWriteCount && writeCount >= opts.throwAtWriteCount)) {
        throw new Error('EPIPE');
      }
      chunks.push(String(chunk));
      return true;
    },
    destroy() {
      res.destroyed = true;
      return res;
    },
    end(chunk?: string) {
      if (chunk) chunks.push(String(chunk));
      res.writableEnded = true;
      emitter.emit('close');
      return res;
    },
    chunks,
  });

  return res as unknown as ServerResponse & {
    chunks: string[];
    statusCode: number;
    headers: Record<string, string | string[]>;
    setWritableLength: (n: number) => void;
  };
}

describe('Wave 39B: Host server, SSE lifecycle, proxy origin, hot-path CORS/media, and RPC bounds', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    delete process.env.ROKBOT_TRUSTED_PROXIES;
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function bootHost() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w39-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
      keepaliveMs: 60_000,
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return { server, tmpDir };
  }

  function makeDb(): HostDatabase {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w39-db-'));
    const db = new HostDatabase(dir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return db;
  }

  it('1. disconnects active /events and /notifications/events streams on /web/api/logout and /web/api/change-password(revokeOtherDevices)', async () => {
    const { server } = await bootHost();

    const webLoginRes = await fetch(`${server.url}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'admin-password-123',
        deviceName: 'Web Tab',
        platform: 'web',
        clientKind: 'web',
        clientDeviceId: 'web-dev-1',
      }),
    });
    expect(webLoginRes.status).toBe(201);
    const webCookie = (webLoginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const webJson = (await webLoginRes.json()) as { deviceId: string; token: string };

    const otherLoginRes = await fetch(`${server.url}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'admin-password-123',
        deviceName: 'Desktop App',
        platform: 'desktop',
        clientKind: 'mac',
        clientDeviceId: 'desk-dev-1',
      }),
    });
    expect(otherLoginRes.status).toBe(201);
    const otherJson = (await otherLoginRes.json()) as { deviceId: string; token: string };

    const openStream = async (pathname: string, headers: Record<string, string>) => {
      const ac = new AbortController();
      cleanups.push(() => ac.abort());
      const res = await fetch(`${server.url}${pathname}`, { headers, signal: ac.signal });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      await reader.read(); // consume initial retry frame
      const closedPromise = (async () => {
        try {
          while (true) {
            const { done } = await reader.read();
            if (done) return 'ended';
          }
        } catch {
          return 'aborted';
        }
      })();
      return { ac, closedPromise };
    };

    const webEvents = await openStream('/events?channels=agents', { Cookie: webCookie });
    const webNotifs = await openStream('/notifications/events', { Cookie: webCookie });
    const otherEvents = await openStream('/events?channels=agents', {
      Authorization: `Bearer ${otherJson.token}`,
    });
    const otherNotifs = await openStream('/notifications/events', {
      Authorization: `Bearer ${otherJson.token}`,
    });

    expect(server.bus.getOnlineDeviceIds().has(webJson.deviceId)).toBe(true);
    expect(server.bus.getOnlineDeviceIds().has(otherJson.deviceId)).toBe(true);

    // Logout web device -> only web device streams close
    const logoutRes = await fetch(`${server.url}/web/api/logout`, {
      method: 'POST',
      headers: { Cookie: webCookie, 'x-rokbot-web': '1' },
    });
    expect(logoutRes.status).toBe(200);

    await expect(webEvents.closedPromise).resolves.toBe('ended');
    await expect(webNotifs.closedPromise).resolves.toBe('ended');
    expect(server.bus.getOnlineDeviceIds().has(webJson.deviceId)).toBe(false);
    expect(server.bus.getOnlineDeviceIds().has(otherJson.deviceId)).toBe(true);

    // Re-login a new web device, open streams, then change password with revokeOtherDevices=true
    const web2Res = await fetch(`${server.url}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'admin-password-123',
        deviceName: 'Web Tab 2',
        platform: 'web',
        clientKind: 'web',
        clientDeviceId: 'web-dev-2',
      }),
    });
    const web2Cookie = (web2Res.headers.get('set-cookie') ?? '').split(';')[0]!;
    const web2Json = (await web2Res.json()) as { deviceId: string };
    const web2Events = await openStream('/events?channels=agents', { Cookie: web2Cookie });

    const chpwRes = await fetch(`${server.url}/web/api/change-password`, {
      method: 'POST',
      headers: {
        Cookie: web2Cookie,
        'x-rokbot-web': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        currentPassword: 'admin-password-123',
        newPassword: 'new-admin-password-456',
        revokeOtherDevices: true,
      }),
    });
    expect(chpwRes.status).toBe(200);

    await expect(otherEvents.closedPromise).resolves.toBe('ended');
    await expect(otherNotifs.closedPromise).resolves.toBe('ended');
    expect(server.bus.getOnlineDeviceIds().has(otherJson.deviceId)).toBe(false);
    expect(server.bus.getOnlineDeviceIds().has(web2Json.deviceId)).toBe(true);
    web2Events.ac.abort();
  });

  it('2. enforces per-user & global SSE caps, unrefs keepalive timers, and drops failed subscribers across write paths', () => {
    const db = makeDb();
    const timers: Array<{ unref: ReturnType<typeof vi.fn> }> = [];
    const origSetInterval = globalThis.setInterval;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: TimerHandler, ms?: number) => {
      const t = origSetInterval(fn, ms);
      const unrefSpy = vi.fn(() => t);
      (t as unknown as { unref: () => typeof t }).unref = unrefSpy;
      timers.push({ unref: unrefSpy });
      return t;
    }) as typeof globalThis.setInterval);
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    const bus = new EventBus(db, { keepaliveMs: 60_000 });
    cleanups.push(() => bus.closeAll());

    // 32 concurrent streams for one user succeed (16 tabs * 2 streams or 32 tabs)
    const opened: ReturnType<typeof createFakeSseResponse>[] = [];
    for (let i = 0; i < MAX_SSE_STREAMS_PER_USER; i++) {
      const res = createFakeSseResponse();
      const accepted = bus.subscribeEvents({
        res,
        userId: 'u1',
        deviceId: `dev-${i}`,
        role: 'member',
        slimAvatars: false,
      });
      expect(accepted).toBe(true);
      expect(res.statusCode).toBe(200);
      opened.push(res);
    }
    expect(setIntervalSpy).toHaveBeenCalledTimes(MAX_SSE_STREAMS_PER_USER);
    for (const t of timers) {
      expect(t.unref).toHaveBeenCalledOnce();
    }

    // 33rd stream for same user is rejected with 429
    const overflowRes = createFakeSseResponse();
    const overflowAccepted = bus.subscribeEvents({
      res: overflowRes,
      userId: 'u1',
      deviceId: 'dev-overflow',
      role: 'member',
      slimAvatars: false,
    });
    expect(overflowAccepted).toBe(false);
    expect(overflowRes.statusCode).toBe(429);
    expect(overflowRes.writableEnded).toBe(true);

    // Different user can still open streams
    const otherUserRes = createFakeSseResponse();
    expect(
      bus.subscribeNotifications({
        res: otherUserRes,
        userId: 'u2',
        deviceId: 'u2-dev',
        foreground: true,
      }),
    ).toBe(true);
    expect(otherUserRes.statusCode).toBe(200);

    // Closing one u1 stream frees a slot for reconnect
    opened[0]!.end();
    const reconnectRes = createFakeSseResponse();
    expect(
      bus.subscribeSimpleStream('plugins', reconnectRes, 'u1'),
    ).toBe(true);
    expect(reconnectRes.statusCode).toBe(200);

    // Global cap check
    const boundedBus = new EventBus(db, { keepaliveMs: 60_000, maxStreamsPerUser: 10, maxStreamsGlobal: 3 });
    cleanups.push(() => boundedBus.closeAll());
    for (let i = 0; i < 3; i++) {
      expect(
        boundedBus.subscribeEvents({
          res: createFakeSseResponse(),
          userId: `global-u-${i}`,
          role: 'member',
          slimAvatars: false,
        }),
      ).toBe(true);
    }
    const globalOverflow = createFakeSseResponse();
    expect(
      boundedBus.subscribeEvents({
        res: globalOverflow,
        userId: 'global-u-3',
        role: 'member',
        slimAvatars: false,
      }),
    ).toBe(false);
    expect(globalOverflow.statusCode).toBe(429);

    // Failure during replay / fallback drops subscriber & clears timer immediately
    const clearsBefore = clearIntervalSpy.mock.calls.length;
    const failReplayRes = createFakeSseResponse({ throwAtWriteCount: 2 });
    const replayAccepted = bus.subscribeEvents({
      res: failReplayRes,
      userId: 'u3',
      deviceId: 'u3-fail-replay',
      role: 'member',
      lastEventId: 'nonexistent-cursor',
      slimAvatars: false,
    });
    expect(replayAccepted).toBe(false);
    expect(failReplayRes.destroyed).toBe(true);
    expect(bus.getOnlineDeviceIds().has('u3-fail-replay')).toBe(false);
    expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(clearsBefore);

    // Failure during publish and publishAgentsSnapshot drops subscriber & clears timer immediately
    const stalledLive = createFakeSseResponse();
    expect(
      bus.subscribeEvents({
        res: stalledLive,
        userId: 'u4',
        deviceId: 'u4-stalled',
        role: 'member',
        slimAvatars: false,
      }),
    ).toBe(true);
    stalledLive.setWritableLength(5 * 1024 * 1024);
    const clearsBeforePublish = clearIntervalSpy.mock.calls.length;
    bus.publish('tray', { trays: [] }, { ownerUserId: 'u4' });
    expect(stalledLive.destroyed).toBe(true);
    expect(bus.getOnlineDeviceIds().has('u4-stalled')).toBe(false);
    expect(clearIntervalSpy.mock.calls.length).toBe(clearsBeforePublish + 1);

    const stalledSnap = createFakeSseResponse();
    expect(
      bus.subscribeEvents({
        res: stalledSnap,
        userId: 'u4',
        deviceId: 'u4-snap',
        role: 'member',
        slimAvatars: false,
      }),
    ).toBe(true);
    stalledSnap.setWritableLength(5 * 1024 * 1024);
    const clearsBeforeSnap = clearIntervalSpy.mock.calls.length;
    bus.publishAgentsSnapshot('u4');
    expect(stalledSnap.destroyed).toBe(true);
    expect(bus.getOnlineDeviceIds().has('u4-snap')).toBe(false);
    expect(clearIntervalSpy.mock.calls.length).toBe(clearsBeforeSnap + 1);
  });

  it('3. ignores untrusted X-Forwarded-Proto from non-loopback peers, restricts proto to http/https, and rejects malformed Host headers', async () => {
    // Direct unit checks on isHttpsRequest / resolveForwardedProto
    const lanReq = {
      headers: { host: '192.168.1.10:8787', 'x-forwarded-proto': 'https' },
      socket: { remoteAddress: '192.168.1.50', encrypted: false },
    } as unknown as IncomingMessage;
    expect(isHttpsRequest(lanReq)).toBe(false);
    expect(resolveForwardedProto(lanReq)).toBeNull();

    const missingRemoteReq = {
      headers: { host: 'evil.example', 'x-forwarded-proto': 'https' },
      socket: {},
    } as unknown as IncomingMessage;
    expect(isHttpsRequest(missingRemoteReq)).toBe(false);
    expect(resolveForwardedProto(missingRemoteReq)).toBeNull();

    for (const loopback of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      const proxyReq = {
        headers: { host: 'rokbot.example', 'x-forwarded-proto': 'https, http' },
        socket: { remoteAddress: loopback },
      } as unknown as IncomingMessage;
      expect(isHttpsRequest(proxyReq)).toBe(true);
      expect(resolveForwardedProto(proxyReq)).toBe('https');

      const badProtoReq = {
        headers: { host: 'rokbot.example', 'x-forwarded-proto': 'javascript' },
        socket: { remoteAddress: loopback },
      } as unknown as IncomingMessage;
      expect(isHttpsRequest(badProtoReq)).toBe(false);
      expect(resolveForwardedProto(badProtoReq)).toBeNull();
    }

    process.env.ROKBOT_TRUSTED_PROXIES = '10.0.0.5, 172.18.0.2';
    const trustedProxyReq = {
      headers: { host: 'rokbot.example', 'x-forwarded-proto': 'https' },
      socket: { remoteAddress: '::ffff:10.0.0.5' },
    } as unknown as IncomingMessage;
    expect(isHttpsRequest(trustedProxyReq)).toBe(true);
    expect(resolveForwardedProto(trustedProxyReq)).toBe('https');

    const untrustedLanReq = {
      headers: { host: 'rokbot.example', 'x-forwarded-proto': 'https' },
      socket: { remoteAddress: '10.0.0.6' },
    } as unknown as IncomingMessage;
    expect(isHttpsRequest(untrustedLanReq)).toBe(false);
    expect(resolveForwardedProto(untrustedLanReq)).toBeNull();

    // End-to-end handleRequest origin/cookie/Host tests
    const { server, tmpDir } = await bootHost();
    const db = server.db;
    const baseCtx = {
      services: {
        db,
        auth: server.auth,
        bus: server.bus,
        router: server.router,
        kernel: server.kernel,
        hotReloadConfig: () => ({ ok: true }) as never,
        boxManager: server.boxManager,
        connectors: server.connectors,
        cuaRelay: server.cuaRelay,
        scheduler: server.scheduler,
        attachments: server.attachments,
        voice: server.voice,
        localExec: server.localExec,
        agyRuntime: {} as never,
        workbenchRuntime: {} as never,
        oauth: server.oauth,
        composio: server.composio,
        modelOAuth: server.modelOAuth,
        linkPreview: server.linkPreview,
        updates: server.updates,
        rpc: server.rpc,
        push: server.push,
        port: 8787,
        vnc: {} as never,
        mcp: {} as never,
        pluginTriggers: {} as never,
        pluginProxyRegistry: {} as never,
        modelOAuthQuota: undefined,
        oauthQuota: {} as never,
        providerPlugins: {} as never,
        magpiePlugins: {} as never,
        requestHostRestart: () => false,
        canRestartHost: () => false,
        boxUpdater: {} as never,
        tailcat: server.tailcat,
      },
      webDistDir: tmpDir,
      rateLimiter: new RateLimiter(),
    };

    // Malformed Host with slash/userinfo -> 400
    for (const badHost of ['evil.com/path', 'user@evil.com', 'evil.com?x=1', 'bad host']) {
      const res = createFakeSseResponse();
      const req = {
        method: 'GET',
        url: '/health',
        headers: { host: badHost },
        socket: { remoteAddress: '127.0.0.1' },
      } as unknown as IncomingMessage;
      await handleRequest(baseCtx as never, req, res);
      expect(res.statusCode).toBe(400);
    }

    // Loopback reverse proxy with evil X-Forwarded-Proto: javascript falls back to http://, never javascript://
    const resJsProto = createFakeSseResponse();
    const reqJsProto = new PassThrough() as unknown as IncomingMessage & {
      method: string;
      url: string;
      headers: Record<string, string>;
      socket: { remoteAddress: string };
    };
    reqJsProto.method = 'POST';
    reqJsProto.url = '/connect/login';
    reqJsProto.headers = {
      host: 'rokbot.example',
      'x-forwarded-proto': 'javascript',
      'content-type': 'application/json',
    };
    reqJsProto.socket = { remoteAddress: '127.0.0.1' };
    (reqJsProto as unknown as PassThrough).end(
      Buffer.from(
        JSON.stringify({
          username: 'admin',
          password: 'admin-password-123',
          deviceName: 'Web',
          platform: 'web',
        }),
      ),
    );
    await handleRequest(baseCtx as never, reqJsProto, resJsProto);
    expect(resJsProto.statusCode).toBe(201);
    const bodyJs = JSON.parse(resJsProto.chunks.join('')) as { gatewayUrl: string };
    expect(bodyJs.gatewayUrl.startsWith('http://rokbot.example')).toBe(true);
    expect(String(resJsProto.headers['set-cookie'])).not.toContain('Secure');

    // Untrusted LAN client spoofing X-Forwarded-Proto: https gets http:// and NO Secure cookie
    const resLan = createFakeSseResponse();
    const reqLan = new PassThrough() as unknown as IncomingMessage & {
      method: string;
      url: string;
      headers: Record<string, string>;
      socket: { remoteAddress: string };
    };
    reqLan.method = 'POST';
    reqLan.url = '/connect/login';
    reqLan.headers = {
      host: '192.168.1.10:8787',
      'x-forwarded-proto': 'https',
      'content-type': 'application/json',
    };
    reqLan.socket = { remoteAddress: '192.168.1.50' };
    (reqLan as unknown as PassThrough).end(
      Buffer.from(
        JSON.stringify({
          username: 'admin',
          password: 'admin-password-123',
          deviceName: 'LAN Web',
          platform: 'web',
        }),
      ),
    );
    await handleRequest(baseCtx as never, reqLan, resLan);
    expect(resLan.statusCode).toBe(201);
    const bodyLan = JSON.parse(resLan.chunks.join('')) as { gatewayUrl: string };
    expect(bodyLan.gatewayUrl.startsWith('http://192.168.1.10:8787')).toBe(true);
    expect(String(resLan.headers['set-cookie'])).not.toContain('Secure');
  });

  it('4. short-circuits applyCors DB query on non-cross-origin requests and resolves ticketed/voice media asynchronously', async () => {
    const { server } = await bootHost();
    const getJsonScopeSpy = vi.spyOn(server.db, 'getJsonScope');

    // No Origin header -> 0 getJsonScope('global') queries
    getJsonScopeSpy.mockClear();
    const rNoOrigin = await fetch(`${server.url}/health`);
    expect(rNoOrigin.status).toBe(200);
    expect(getJsonScopeSpy.mock.calls.filter((c) => c[0] === 'global')).toHaveLength(0);

    // Same-origin header -> CORS allowed, 0 getJsonScope('global') queries
    getJsonScopeSpy.mockClear();
    const rSameOrigin = await fetch(`${server.url}/health`, {
      headers: { Origin: server.url },
    });
    expect(rSameOrigin.status).toBe(200);
    expect(rSameOrigin.headers.get('access-control-allow-origin')).toBe(server.url);
    expect(getJsonScopeSpy.mock.calls.filter((c) => c[0] === 'global')).toHaveLength(0);

    // App-shell origin -> CORS allowed, 0 getJsonScope('global') queries
    getJsonScopeSpy.mockClear();
    const rAppOrigin = await fetch(`${server.url}/health`, {
      headers: { Origin: 'rokbot-app://app' },
    });
    expect(rAppOrigin.status).toBe(200);
    expect(rAppOrigin.headers.get('access-control-allow-origin')).toBe('rokbot-app://app');
    expect(getJsonScopeSpy.mock.calls.filter((c) => c[0] === 'global')).toHaveLength(0);

    // Cross-origin in corsAllowedOrigins -> falls through to DB and allows origin immediately on live mutation
    server.db.setJsonScope('global', { corsAllowedOrigins: ['https://console.rokbot.example'] });
    getJsonScopeSpy.mockClear();
    const rAllowed = await fetch(`${server.url}/health`, {
      headers: { Origin: 'https://console.rokbot.example' },
    });
    expect(rAllowed.status).toBe(200);
    expect(rAllowed.headers.get('access-control-allow-origin')).toBe('https://console.rokbot.example');
    expect(getJsonScopeSpy.mock.calls.filter((c) => c[0] === 'global').length).toBeGreaterThan(0);

    // Async attachment resolution for ticketed media and voice memo stream
    const attachDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attachDir, { recursive: true });
    const mediaPath = path.join(attachDir, 'sample.txt');
    const memoPath = path.join(attachDir, 'memo.mp3');
    fs.writeFileSync(mediaPath, 'ticketed-content');
    fs.writeFileSync(memoPath, Buffer.from('ID3-demo-audio'));

    const secret = 'w39-media-secret';
    server.db.setJsonScope('audio_ticket_secret', { key: secret });
    const exp = String(Date.now() + 60_000);
    const mediaSig = createHmac('sha256', secret).update(`main|${mediaPath}|${exp}`).digest('hex');

    server.db.appendTranscriptEntry('main', {
      id: 'memo-entry-1',
      kind: 'send-message',
      message: {
        type: 'audio',
        attachments: [{ kind: 'audio', path: memoPath }],
      },
      timestampMs: Date.now(),
    } as never);
    const memoSig = createHmac('sha256', secret).update(`memo|main|memo-entry-1|${exp}`).digest('hex');

    const syncSpy = vi.spyOn(server.attachments, 'resolveAttachmentFile');
    const asyncSpy = vi.spyOn(server.attachments, 'resolveAttachmentFileAsync');

    const mediaRes = await fetch(
      `${server.url}/local/attachments/stream?agentId=main&path=${encodeURIComponent(mediaPath)}&exp=${exp}&ticket=${mediaSig}`,
    );
    expect(mediaRes.status).toBe(200);
    expect(await mediaRes.text()).toBe('ticketed-content');

    const memoRes = await fetch(
      `${server.url}/local/voice/memo/stream?agentId=main&entryId=memo-entry-1&exp=${exp}&ticket=${memoSig}`,
    );
    expect(memoRes.status).toBe(200);
    expect(await memoRes.text()).toBe('ID3-demo-audio');

    expect(syncSpy).not.toHaveBeenCalled();
    expect(asyncSpy).toHaveBeenCalledTimes(2);
  });

  it('5. bounds createAgent and workflow RPC fields and handles editMessage/regenerateMessage beyond 500 topic entries', async () => {
    const { server } = await bootHost();
    const { token } = server.auth.pair(
      { deviceName: 'w39-rpc', platform: 'desktop', clientDeviceId: 'w39-rpc-1', password: 'admin-password-123' },
      server.url,
    );
    const rpc = async (method: string, body: unknown) => {
      const res = await fetch(`${server.url}/api/${method}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    // Bounded createAgent fields (matching updateAgent)
    expect((await rpc('createAgent', { name: 'Bot', title: 't'.repeat(201) })).status).toBe(400);
    expect((await rpc('createAgent', { name: 'Bot', description: 'd'.repeat(1001) })).status).toBe(400);
    expect((await rpc('createAgent', { name: 'Bot', instructions: 'i'.repeat(32001) })).status).toBe(400);
    expect((await rpc('createAgent', { name: 'Bot', avatarShape: 's'.repeat(41) })).status).toBe(400);
    expect((await rpc('createAgent', { name: 'Bot', avatarColor: 'c'.repeat(41) })).status).toBe(400);

    const botRes = await rpc('createAgent', {
      name: 'LargeTopicBot',
      title: 'Title',
      description: 'Desc',
      instructions: 'Be helpful',
      isIntroductionSuppressed: true,
    });
    expect(botRes.status).toBe(200);
    const botId = (botRes.body.agent as { id: string }).id;

    // Bounded workflow create/update/run fields
    expect((await rpc('createAgentWorkflow', { id: botId, name: '' })).status).toBe(400);
    expect((await rpc('createAgentWorkflow', { id: botId, name: 'n'.repeat(121) })).status).toBe(400);
    expect((await rpc('createAgentWorkflow', { id: botId, name: 'WF', description: 'd'.repeat(1001) })).status).toBe(400);
    expect((await rpc('createAgentWorkflow', { id: botId, name: 'WF', content: 'x'.repeat(32001) })).status).toBe(400);

    const wfCreated = await rpc('createAgentWorkflow', { id: botId, name: 'ValidWF', content: 'step 1' });
    expect(wfCreated.status).toBe(200);
    const wfId = wfCreated.body.id as string;

    expect((await rpc('updateAgentWorkflow', { id: botId, workflowId: wfId, name: 'n'.repeat(121) })).status).toBe(400);
    expect((await rpc('updateAgentWorkflow', { id: botId, workflowId: wfId, description: 'd'.repeat(1001) })).status).toBe(400);
    expect((await rpc('updateAgentWorkflow', { id: botId, workflowId: wfId, content: 'x'.repeat(32001) })).status).toBe(400);
    expect((await rpc('runAgentWorkflow', { id: botId, workflowId: wfId, input: 'i'.repeat(32001) })).status).toBe(400);

    // Populate >650 entries in current topic, with an early user batch (u1 + u2) and assistant reply (a1)
    const now = Date.now();
    server.db.appendTranscriptEntry(botId, {
      id: 'early-u1',
      kind: 'message',
      role: 'user',
      content: 'Early user message',
      batchId: 'early-batch',
      clientNonce: 'early-nonce',
      timestampMs: now,
    } as never);
    server.db.appendTranscriptEntry(botId, {
      id: 'early-u2',
      kind: 'user-attachment',
      caption: 'Early attachment',
      fileName: 'doc.txt',
      batchId: 'early-batch',
      clientNonce: 'early-nonce',
      timestampMs: now + 1,
    } as never);
    server.db.appendTranscriptEntry(botId, {
      id: 'early-a1',
      kind: 'send-message',
      message: { type: 'text', content: 'Early assistant reply' },
      timestampMs: now + 2,
    } as never);
    for (let i = 0; i < 650; i++) {
      server.db.appendTranscriptEntry(botId, {
        id: `filler-${i}`,
        kind: i % 2 === 0 ? 'message' : 'send-message',
        ...(i % 2 === 0
          ? { role: 'user', content: `Turn ${i}` }
          : { message: { type: 'text', content: `Reply ${i}` } }),
        timestampMs: now + 10 + i,
      } as never);
    }

    // regenerateMessage targeting early assistant entry (>650 entries back) must succeed, not 404
    const regenAssistant = await rpc('regenerateMessage', { id: botId, entryId: 'early-a1' });
    expect(regenAssistant.status).toBe(200);
    expect(regenAssistant.body.ok).toBe(true);
    expect((regenAssistant.body.branchedIds as string[])).toContain('early-a1');
    expect((regenAssistant.body.branchedIds as string[])).not.toContain('early-u1');
    expect((regenAssistant.body.branchedIds as string[])).not.toContain('early-u2');
    await server.kernel.drainAgent(botId);

    // Populate another >600 entries on a second bot to test editMessage(rerun: true) preserving batch sibling >600 entries back
    const bot2Res = await rpc('createAgent', { name: 'EditLargeTopicBot', isIntroductionSuppressed: true });
    const bot2Id = (bot2Res.body.agent as { id: string }).id;
    server.db.appendTranscriptEntry(bot2Id, {
      id: 'b2-u1',
      kind: 'message',
      role: 'user',
      content: 'Original question',
      batchId: 'b2-batch',
      clientNonce: 'b2-nonce',
      timestampMs: now,
    } as never);
    server.db.appendTranscriptEntry(bot2Id, {
      id: 'b2-u2',
      kind: 'user-attachment',
      caption: 'Original attachment',
      fileName: 'img.png',
      batchId: 'b2-batch',
      clientNonce: 'b2-nonce',
      timestampMs: now + 1,
    } as never);
    server.db.appendTranscriptEntry(bot2Id, {
      id: 'b2-a1',
      kind: 'send-message',
      message: { type: 'text', content: 'Old answer' },
      timestampMs: now + 2,
    } as never);
    for (let i = 0; i < 620; i++) {
      server.db.appendTranscriptEntry(bot2Id, {
        id: `b2-filler-${i}`,
        kind: 'send-message',
        message: { type: 'text', content: `Filler ${i}` },
        timestampMs: now + 10 + i,
      } as never);
    }

    const editEarly = await rpc('editMessage', {
      id: bot2Id,
      entryId: 'b2-u1',
      content: 'Edited question',
      rerun: true,
    });
    expect(editEarly.status).toBe(200);
    expect(editEarly.body.ok).toBe(true);
    const editBranched = editEarly.body.branchedIds as string[];
    expect(editBranched).not.toContain('b2-u1');
    expect(editBranched).not.toContain('b2-u2');
    expect(editBranched).toContain('b2-a1');
    await server.kernel.drainAgent(bot2Id);
  });
});
