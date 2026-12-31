import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { EventBus } from '../src/events/bus.js';
import { SpanCollector, redactTraceAttributeString } from '../src/kernel/engine/trace-telemetry.js';
import { AgyEmbeddedProxy } from '../src/plugins/agy-embedded-proxy.js';
import { httpGetJson as transportHttpGetJson, httpPostJson as transportHttpPostJson } from '../src/plugins/agy-remote-client/transport.js';
import { AgyRemoteEventBridge } from '../src/plugins/agy-remote/event-bridge.js';
import { httpGetJson as upstreamHttpGetJson, httpPostJson as upstreamHttpPostJson } from '../src/plugins/agy-remote/upstream-http.js';
import { AgyTailcatForwarder, AgyTunnelHub } from '../src/plugins/agy-tunnel.js';
import { createHostServer } from '../src/server/app.js';
import {
  VOICE_WS_AUDIO_DROP_BUFFERED_BYTES,
  VOICE_WS_MAX_BUFFERED_BYTES,
  startVoiceSession,
} from '../src/server/voice-session.js';
import type { ActiveAgentCall, PendingVoiceSession } from '../src/server/voice-call-types.js';
import { AudioStreamTicketStore } from '../src/server/voice/stream-tickets.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(err instanceof Error ? err.message : String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  cleanups.push(close);
  return { url: `http://127.0.0.1:${addr.port}`, port: addr.port, close };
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

class MockVoiceWs extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: Array<Record<string, unknown>> = [];
  throwOnSend = false;
  closeCalls: Array<{ code?: number; reason?: string }> = [];

  send(raw: string): void {
    if (this.throwOnSend) {
      throw new Error('socket write failure');
    }
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }

  terminate(): void {
    this.close(1006, 'terminated');
  }
}

describe('Wave 44D P2: AGY Proxy/Tunnel/HTTP, Voice Session/Tickets/RateLimit, and Trace Secret Redaction', () => {
  it('1. AgyEmbeddedProxy enforces actualPort Origin on privileged routes, closes backend sockets symmetrically, and times out stalled upgrades', async () => {
    const daemonDir = makeTempDir('w44-emb-daemon-');
    const brainDir = makeTempDir('w44-emb-brain-');
    const convId = '11111111-1111-1111-1111-111111111111';
    fs.mkdirSync(path.join(brainDir, convId), { recursive: true });
    fs.writeFileSync(path.join(brainDir, convId, 'note.txt'), 'hello-brain');

    const backendSockets = new Set<net.Socket>();
    const hubWss = new WebSocketServer({ noServer: true });
    const hubSrv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    hubSrv.on('connection', (sock) => {
      backendSockets.add(sock);
      sock.once('close', () => backendSockets.delete(sock));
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

    const lanSrv = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ lan: true }));
    });

    fs.writeFileSync(
      path.join(daemonDir, 'hub_live.json'),
      JSON.stringify({ pid: process.pid, httpPort: hubPort, csrfToken: 'tok-w44' }),
    );

    const proxy = new AgyEmbeddedProxy({
      daemonDir,
      brainDir,
      verifyDesktopProcess: false,
      upgradeConnectTimeoutMs: 120,
    });
    const proxyUrl = await proxy.start();
    cleanups.push(() => proxy.stop());

    // Cross-port loopback Origin allowed on /__agy_health (existing contract)
    const healthRes = await fetch(`${proxyUrl}/__agy_health`, {
      headers: { Origin: 'http://localhost:5173' },
    });
    expect(healthRes.status).toBe(200);

    // Cross-port loopback Origin rejected on privileged routes & hub proxy
    for (const p of [
      '/__agy_caffeinate',
      `/__lan/127.0.0.1:${lanSrv.port}/`,
      `/__agy_brain/${convId}/note.txt`,
      '/echo',
    ]) {
      const res = await fetch(`${proxyUrl}${p}`, {
        headers: { Origin: 'http://localhost:5173' },
      });
      expect(res.status).toBe(403);
    }

    // Wrong Host port rejected
    const badHostRes = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: proxy.port, path: '/__agy_health', headers: { Host: '127.0.0.1:65530' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(badHostRes).toBe(403);

    // Cross-port WS upgrade rejected, same-port WS upgrade succeeds
    const wsUrl = `ws://127.0.0.1:${proxy.port}/ws`;
    expect(await expectWsRejected(wsUrl, { Origin: 'http://localhost:5173' })).toBe(403);
    expect(await expectWsRejected(`ws://127.0.0.1:${proxy.port}/__lan/127.0.0.1:${lanSrv.port}/ws`, { Origin: 'http://localhost:5173' })).toBe(403);

    // Same-port Origin allowed on privileged routes
    const sameOriginBrain = await fetch(`${proxyUrl}/__agy_brain/${convId}/note.txt`, {
      headers: { Origin: proxyUrl },
    });
    expect(sameOriginBrain.status).toBe(200);
    expect(await sameOriginBrain.text()).toBe('hello-brain');

    // Symmetric close: abrupt client socket destroy closes backend socket cleanly
    const rawWs = new WebSocket(wsUrl, { headers: { Origin: proxyUrl } });
    await new Promise<void>((r) => rawWs.once('open', () => r()));
    expect(backendSockets.size).toBeGreaterThanOrEqual(1);
    rawWs.terminate();
    await new Promise((r) => setTimeout(r, 80));
    expect(backendSockets.size).toBe(0);

    // Stalled net.connect times out at upgradeConnectTimeoutMs (120ms) and destroys backend socket
    const fakeBackend = new EventEmitter() as net.Socket;
    fakeBackend.destroyed = false;
    fakeBackend.destroy = vi.fn(() => {
      fakeBackend.destroyed = true;
      return fakeBackend;
    });
    fakeBackend.write = vi.fn(() => true);
    fakeBackend.pipe = vi.fn(() => fakeBackend as never);
    const origConnect = net.connect.bind(net);
    const connectSpy = vi.spyOn(net, 'connect').mockImplementation(((...args: unknown[]) => {
      const first = args[0];
      const targetPort = typeof first === 'number' ? first : (first as { port?: number })?.port;
      if (targetPort === lanSrv.port) {
        return fakeBackend;
      }
      return (origConnect as (...a: unknown[]) => net.Socket)(...args);
    }) as never);
    try {
      const stalledStatus = await expectWsRejected(
        `ws://127.0.0.1:${proxy.port}/__lan/127.0.0.1:${lanSrv.port}/ws`,
        { Origin: proxyUrl },
      );
      expect(stalledStatus).toBe(504);
      expect(fakeBackend.destroy).toHaveBeenCalled();
    } finally {
      connectSpy.mockRestore();
    }
  });

  it('2. upstream-http, transport, and event-bridge enforce response byte caps and bounded SSE line buffers', async () => {
    const srv = await startHttpServer((req, res) => {
      if (req.url === '/declared-large') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '4096' });
        res.end('{}');
        return;
      }
      if (req.url === '/chunked-large') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"a":"');
        res.write('x'.repeat(2048));
        res.end('"}');
        return;
      }
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });

    await expect(upstreamHttpGetJson(srv.url, '/declared-large', 1_500, 1024)).rejects.toThrow(/exceeded 1024 bytes/);
    await expect(upstreamHttpGetJson(srv.url, '/chunked-large', 1_500, 1024)).rejects.toThrow(/exceeded 1024 bytes/);
    await expect(upstreamHttpPostJson(srv.url, '/chunked-large', { x: 1 }, 1_500, 1024)).rejects.toThrow(/exceeded 1024 bytes/);
    await expect(upstreamHttpGetJson(srv.url, '/ok', 1_500, 1024)).resolves.toEqual({ status: 200, data: { ok: true } });

    await expect(transportHttpGetJson(srv.url, '/declared-large', 1_500, 1024)).rejects.toThrow(/exceeded 1024 bytes/);
    await expect(transportHttpGetJson(srv.url, '/chunked-large', 1_500, 1024)).rejects.toThrow(/exceeded 1024 bytes/);
    await expect(transportHttpPostJson(srv.url, '/chunked-large', { x: 1 }, 1_500, {}, 1024)).rejects.toThrow(/exceeded 1024 bytes/);
    await expect(transportHttpGetJson(srv.url, '/ok', 1_500, 1024)).resolves.toEqual({ status: 200, data: { ok: true } });

    // Bounded SSE line/buffer cap in AgyRemoteEventBridge.createSseChunkHandler
    const dbDir = makeTempDir('w44-sse-db-');
    const db = new HostDatabase(dbDir);
    cleanups.push(() => db.close());
    db.insertUser({
      id: 'u-admin',
      username: 'admin',
      displayName: 'Admin',
      role: 'admin',
      passwordHash: 'h',
      avatarDataUrl: null,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    });
    const bus = new EventBus();
    const published: Array<Record<string, unknown>> = [];
    bus.publishNotification = (_userId, notif) => {
      published.push(notif as unknown as Record<string, unknown>);
    };
    const fakeEngine = {
      getInstalled: () => ({ id: 'agy-remote', enabled: true, config: {} }),
    };
    const bridge = new AgyRemoteEventBridge(db, bus, fakeEngine as never, undefined, undefined, {
      maxSseBufferChars: 1024,
    });
    const handler = (
      bridge as unknown as {
        createSseChunkHandler: (target: { kind: 'http'; key: string; url: string }) => (chunk: string | Buffer) => void;
      }
    ).createSseChunkHandler({ kind: 'http', key: 'http:test', url: srv.url });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Send a 3000-char line without newline, then another 2000-char tail + newline, followed by a valid task_done event
    handler('event: task_done\ndata: ');
    handler('A'.repeat(2000));
    handler('B'.repeat(2000) + '\n\n');
    handler('event: task_done\ndata: {"id":"conv-after-overflow","title":"Recovered"}\n\n');
    await new Promise((r) => setTimeout(r, 30));
    expect(warnSpy).toHaveBeenCalled();
    expect(published.length).toBe(1);
    expect(String(published[0]?.body)).toContain('Recovered');
  });

  it('3. AgyTunnelHub.proxyHttp exits early on closed streamTo, and AgyTailcatForwarder.resolve kills/evicts timed-out procs', async () => {
    // 3a. AgyTunnelHub.proxyHttp streamTo early close
    const tunnelHub = new AgyTunnelHub();
    const tSrv = http.createServer();
    tSrv.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      tunnelHub.handleDesktopUpgrade(req, socket, head, u, { user: { id: 'u1' } } as never);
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
    const aborts: string[] = [];
    deskWs.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      if (msg.type === 'http_abort') aborts.push(String(msg.reqId));
      // Intentionally do not respond to http_req so streamTo close fires mid-flight
    });
    await new Promise((r) => setTimeout(r, 30));

    const session = tunnelHub.getSession('u1', 'm1')!;
    const mockRes = new EventEmitter() as http.ServerResponse & {
      destroyed: boolean;
      writableEnded: boolean;
      headersSent: boolean;
      writeHead: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
    };
    mockRes.destroyed = false;
    mockRes.writableEnded = false;
    mockRes.headersSent = false;
    mockRes.writeHead = vi.fn();
    mockRes.end = vi.fn();
    const rewriteResponse = vi.fn((_s, headers, body) => ({ headers, body }));

    const proxyPromise = tunnelHub.proxyHttp(session, {
      method: 'GET',
      path: '/slow-html',
      headers: {},
      streamTo: mockRes,
      rewriteResponse,
    });
    setTimeout(() => {
      mockRes.destroyed = true;
      mockRes.emit('close');
    }, 30);
    await proxyPromise;
    expect(rewriteResponse).not.toHaveBeenCalled();
    expect(mockRes.writeHead).not.toHaveBeenCalled();
    expect(mockRes.end).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 30));
    expect(aborts.length).toBe(1);
    expect(session.pendingHttp.size).toBe(0);

    // 3b. AgyTailcatForwarder.resolve timeout kills proc and evicts entry
    const tmp = makeTempDir('w44-tc-timeout-');
    const modeFile = path.join(tmp, 'mode.txt');
    fs.writeFileSync(modeFile, 'stall');
    const fakeBin = path.join(tmp, 'fake-tailcat.mjs');
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', () => {
  if (mode === 'ready') {
    process.stdout.write(JSON.stringify({ ready: true, status: { localURL: 'http://127.0.0.1:49888' } }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );

    const fwd = new AgyTailcatForwarder({ stateDir: tmp, binaryPath: fakeBin });
    cleanups.push(() => fwd.closeAll());
    const link = `tailcat://connect/tc${'z'.repeat(40)}?port=8000`;

    const resolvePromise = fwd.resolve(link, 250);
    await new Promise((r) => setTimeout(r, 40));
    const entriesMap = (
      fwd as unknown as {
        entries: Map<string, { proc: { pid?: number; killed: boolean; exitCode: number | null } }>;
      }
    ).entries;
    const spawnedEntry = entriesMap.get(link);
    expect(spawnedEntry).toBeDefined();

    const timedOut = await resolvePromise;
    expect(timedOut).toBeNull();
    expect(fwd.size).toBe(0);
    expect(spawnedEntry!.proc.killed || spawnedEntry!.proc.exitCode !== null).toBe(true);

    if (spawnedEntry!.proc.pid) {
      await new Promise((r) => setTimeout(r, 100));
      let stillAlive = true;
      try {
        process.kill(spawnedEntry!.proc.pid, 0);
      } catch {
        stillAlive = false;
      }
      expect(stillAlive).toBe(false);
    }

    // Subsequent resolve spawns fresh process and succeeds
    fs.writeFileSync(modeFile, 'ready');
    const recovered = await fwd.resolve(link, 2_000);
    expect(recovered).toBe('http://127.0.0.1:49888');
    expect(fwd.size).toBe(1);
  });

  it('4. voice-session sendEvent catches sync ws.send errors, drops audio deltas at soft ceiling, and closes stalled ws at hard ceiling', async () => {
    const dbDir = makeTempDir('w44-voice-db-');
    const db = new HostDatabase(dbDir);
    cleanups.push(() => db.close());

    let capturedSendEvent!: (type: string, payload?: Record<string, unknown>) => void;
    const ws = new MockVoiceWs();
    const session: PendingVoiceSession = {
      callId: 'call-w44',
      agentId: 'main',
      userId: 'u1',
      deviceId: 'd1',
      origin: 'http://127.0.0.1',
      audioProcessing: 'native-aec-v1',
      voice: { voiceId: 'nova', speed: 1 },
      createdAtMs: Date.now(),
    };
    const activeCall: ActiveAgentCall = {
      callId: 'call-w44',
      agentId: 'main',
      userId: 'u1',
      deviceId: 'd1',
      deviceKey: 'dk-1',
      ws: ws as unknown as WebSocket,
      voice: { voiceId: 'nova', speed: 1 },
      startedAt: Date.now(),
    };

    startVoiceSession(session, activeCall, {
      db,
      kernel: {} as never,
      processVoiceTurn: vi.fn() as never,
      speakSystemNotice: ((_s, _c, sendEvent) => {
        capturedSendEvent = sendEvent;
        return Promise.resolve(null);
      }) as never,
      transfer: vi.fn(),
      onClose: vi.fn(),
    });

    // Trigger speakSystemNotice indirectly via activeCall.onMainThreadNotice to capture sendEvent
    activeCall.onMainThreadNotice?.({ kind: 'task-done', summary: 'hi' });
    await new Promise((r) => setTimeout(r, 20));
    expect(capturedSendEvent).toBeTypeOf('function');

    // Sync ws.send error does not throw
    ws.throwOnSend = true;
    expect(() => capturedSendEvent('response.created', { ok: true })).not.toThrow();
    ws.throwOnSend = false;

    // Soft backpressure ceiling drops audio deltas but preserves control events
    ws.sent.length = 0;
    ws.bufferedAmount = VOICE_WS_AUDIO_DROP_BUFFERED_BYTES;
    capturedSendEvent('response.audio.delta', { delta: 'AAAA' });
    capturedSendEvent('response.audio.mp3', { delta: 'BBBB' });
    capturedSendEvent('response.done', { response: { id: 'r1', status: 'completed' } });
    expect(ws.sent.map((e) => e.type)).toEqual(['response.done']);

    // Hard backpressure ceiling closes stalled socket with 1013
    ws.bufferedAmount = VOICE_WS_MAX_BUFFERED_BYTES;
    capturedSendEvent('response.created', { ok: true });
    expect(ws.closeCalls.some((c) => c.code === 1013)).toBe(true);
    expect(ws.readyState).toBe(3);
  });

  it('5. AudioStreamTicketStore partitions by userId and device-routes rate-limits /local/voice/replay*', async () => {
    const dir = makeTempDir('w44-tickets-dir-');
    const store = new AudioStreamTicketStore({ maxTickets: 12, maxTicketsPerUser: 4 });
    cleanups.push(() => store.closeAll());

    // User B holds 2 live tickets
    const b1 = store.createSpeechStream({ text: 'User B stream 1', dataDir: dir, userId: 'user-b' });
    const b2 = store.createSpeechStream({ text: 'User B stream 2', dataDir: dir, userId: 'user-b' });
    const b1Ticket = decodeURIComponent(b1.streamUrl.split('ticket=')[1]!);
    const b2Ticket = decodeURIComponent(b2.streamUrl.split('ticket=')[1]!);

    // User A creates 20 tickets (> maxTickets=12 and > maxTicketsPerUser=4)
    const aTickets: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const sp = store.createSpeechStream({ text: `User A stream ${i}`, dataDir: dir, userId: 'user-a' });
      aTickets.push(decodeURIComponent(sp.streamUrl.split('ticket=')[1]!));
    }

    // User B's tickets remain intact; User A is bounded to its partition (<= 4)
    expect(store.get(b1Ticket)).not.toBeNull();
    expect(store.get(b2Ticket)).not.toBeNull();
    const aAlive = aTickets.filter((t) => store.get(t) !== null);
    expect(aAlive.length).toBe(4);
    expect(store.get(aTickets[0]!)).toBeNull();
    expect(store.get(aTickets[19]!)).not.toBeNull();

    // Device routes rate limiter covers /local/voice/replay and /local/voice/replay/stream
    const hostDir = makeTempDir('w44-host-rl-');
    const server = createHostServer({ dataDir: hostDir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(() => server.stop());

    const tok = server.auth.login(
      { deviceName: 'Mac', platform: 'macos', username: 'admin', password: 'password123' },
      server.url,
    ).token;

    // 60 requests allowed in window across replay endpoints, 61st gets 429
    for (let i = 0; i < 60; i += 1) {
      const pathName = i % 2 === 0 ? '/local/voice/replay' : '/local/voice/replay/stream';
      const r = await fetch(`${server.url}${pathName}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'main', speaker: 'user', text: 'missing' }),
      });
      expect(r.status).not.toBe(429);
    }
    const limitedReplay = await fetch(`${server.url}/local/voice/replay`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', speaker: 'user', text: 'missing' }),
    });
    expect(limitedReplay.status).toBe(429);

    const limitedStream = await fetch(`${server.url}/local/voice/replay/stream`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', speaker: 'user', text: 'missing' }),
    });
    expect(limitedStream.status).toBe(429);
  });

  it('6. SpanCollector.endSpan redacts Bearer, Basic, query keys, URL userinfo, and token prefixes before storing/exporting', () => {
    const dir = makeTempDir('w44-trace-');
    const exportFile = path.join(dir, 'spans.jsonl');
    const collector = new SpanCollector({ exportFile });

    const span = collector.startSpan('http.request', {
      agentId: 'main',
      authHeader: 'Bearer super-secret-bearer-token-1234',
      basicHeader: 'Basic dXNlcjpwYXNzMTIz',
      urlWithQueryKey: 'https://api.example.com/v1?foo=1&key=AIzaSyDummySecretValue12345&api_key=my_api_key_999',
    });
    collector.endSpan(span, 'ok', {
      urlWithUserinfo: 'https://alice:hunter2secret@proxy.internal:8443/path',
      openaiKey: 'sk-proj-abc1234567890xyz',
      ghToken: 'ghp_1234567890abcdef1234567890',
      slackToken: 'xoxb-1234567890-abcdef',
      safeCount: 42,
      safeFlag: true,
    });

    const stored = collector.getRecentSpans(1, 'main')[0]!;
    const exportedRaw = fs.readFileSync(exportFile, 'utf8');
    for (const leaked of [
      'super-secret-bearer-token-1234',
      'dXNlcjpwYXNzMTIz',
      'AIzaSyDummySecretValue12345',
      'my_api_key_999',
      'hunter2secret',
      'sk-proj-abc1234567890xyz',
      'ghp_1234567890abcdef1234567890',
      'xoxb-1234567890-abcdef',
    ]) {
      expect(JSON.stringify(stored)).not.toContain(leaked);
      expect(exportedRaw).not.toContain(leaked);
    }

    expect(stored.attributes.authHeader).toBe('Bearer [REDACTED]');
    expect(stored.attributes.basicHeader).toBe('Basic [REDACTED]');
    expect(stored.attributes.urlWithQueryKey).toBe('https://api.example.com/v1?foo=1&key=[REDACTED]&api_key=[REDACTED]');
    expect(stored.attributes.urlWithUserinfo).toBe('https://[REDACTED]@proxy.internal:8443/path');
    expect(stored.attributes.safeCount).toBe(42);
    expect(stored.attributes.safeFlag).toBe(true);
    expect(redactTraceAttributeString('token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature123456')).toBe(
      'token=[REDACTED_TOKEN]',
    );
    expect(redactTraceAttributeString('https://example.com/ws?token=secret123&x=1')).toBe(
      'https://example.com/ws?token=[REDACTED]&x=1',
    );
  });
});
