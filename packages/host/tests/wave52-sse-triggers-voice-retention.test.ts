import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectorsManager } from '../src/connectors/manager.js';
import { EventBus } from '../src/events/bus.js';
import { AgyRemoteEventBridge } from '../src/plugins/agy-remote/event-bridge.js';
import { createAgyRuntimeContext } from '../src/plugins/agy-remote.js';
import { PluginTriggerEngine } from '../src/plugins/triggers.js';
import { createHostServer } from '../src/server/app.js';
import { setAgentAvatarBytes } from '../src/server/rpc/agents.js';
import { handleShareRoutes } from '../src/server/sharing.js';
import { LiveAudioBuffer, pipeLiveAudioBufferToResponse } from '../src/server/voice/live-audio-stream.js';
import { VoiceReplay } from '../src/server/voice/replay.js';
import { AudioStreamTicketStore } from '../src/server/voice/stream-tickets.js';
import { encodePcm16ToWav } from '../src/server/voice-synthesis.js';
import { HostDatabase } from '../src/storage/db.js';
import {
  RETENTION_ACP_RUNS_MAX_ROWS,
  RETENTION_BATCH_SIZE,
  RETENTION_MAX_BATCHES_PER_TABLE,
  RETENTION_TURN_FILE_SNAPSHOTS_MAX_AGE_MS,
  pruneRetentionData,
  pruneRetentionDataAsync,
  runCheckpointAndVacuum,
} from '../src/storage/maintenance.js';
import { buildUsageReport } from '../src/storage/usage.js';
import { buildZipBuffer } from '../src/util/zip.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function buildMp3Buffer(frameCount = 4): Buffer {
  const frame = Buffer.alloc(417, 0x2a);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x00;
  return Buffer.concat(Array.from({ length: frameCount }, () => frame));
}

function createFakeSseResponse() {
  const emitter = new EventEmitter();
  const chunks: string[] = [];
  let statusCode = 200;
  const res = Object.assign(emitter, {
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    setTimeout() {},
    writeHead(code: number) {
      statusCode = code;
    },
    write(chunk: string) {
      chunks.push(String(chunk));
      return true;
    },
    destroy() {
      res.destroyed = true;
      emitter.emit('close');
      return res;
    },
    end() {
      res.writableEnded = true;
      emitter.emit('close');
      return res;
    },
    get statusCode() {
      return statusCode;
    },
    chunks,
  });
  return res as unknown as http.ServerResponse & { chunks: string[]; statusCode: number };
}

async function startTestHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(err instanceof Error ? err.message : String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind server');
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

describe('Wave 52-H2: SSE connector isolation, notification persistence, voice stream/replay, retention, sharing, avatar, usage', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  function createTempDb(prefix = 'rokbot-w52-'): HostDatabase {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const db = new HostDatabase(dir);
    cleanups.push(() => {
      try {
        db.close();
      } catch {
        // ignore double close
      }
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return db;
  }

  function seedUser(db: HostDatabase, id: string, role: 'admin' | 'member') {
    const now = Date.now();
    db.insertUser({
      id,
      username: id,
      displayName: id,
      role,
      passwordHash: 'hash',
      avatarDataUrl: null,
      createdAtMs: now,
      updatedAtMs: now,
    });
  }

  function seedAgent(db: HostDatabase, id: string, ownerUserId: string, name = id) {
    const now = Date.now();
    db.insertAgent({
      id,
      ownerUserId,
      name,
      title: name,
      description: '',
      instructions: '',
      role: 'assistant',
      avatarPath: null,
      avatarVersion: 1,
      avatarShape: 'circle',
      avatarColor: 'blue',
      avatarStyle: 'orb',
      isActive: true,
      isRunning: false,
      isComposingMessage: false,
      hasUnread: false,
      unreadCount: 0,
      lastViewedAtMs: 0,
      lastActivityAtMs: 0,
      awaitingUserResponse: null,
      activeProgress: null,
      notificationsEnabled: true,
      notifyOnUpdatesEnabled: true,
      isHiddenFromSidebar: false,
      origin: 'user',
      isGroup: false,
      voice: {},
      createdAtMs: now,
      updatedAtMs: now,
    });
  }

  it('P0-1: isolates private connector/account SSE events on /events and /local/connectors/events across users and roles', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w52-sse-'));
    const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'admin-password-123',
    });
    const alice = server.auth.createUser({
      username: 'alice',
      displayName: 'Alice',
      password: 'alice-password-123',
      role: 'member',
    });
    const bob = server.auth.createUser({
      username: 'bob',
      displayName: 'Bob',
      password: 'bob-password-123',
      role: 'member',
    });

    const adminToken = server.auth.pair(
      { deviceName: 'Adm', platform: 'desktop', clientDeviceId: 'd-adm', username: 'admin', password: 'admin-password-123' },
      server.url,
    ).token;
    const aliceToken = server.auth.pair(
      { deviceName: 'Ali', platform: 'ios', clientDeviceId: 'd-ali', username: 'alice', password: 'alice-password-123' },
      server.url,
    ).token;
    const bobToken = server.auth.pair(
      { deviceName: 'Bob', platform: 'ios', clientDeviceId: 'd-bob', username: 'bob', password: 'bob-password-123' },
      server.url,
    ).token;

    const openSse = async (pathname: string, token: string) => {
      const ac = new AbortController();
      const frames: string[] = [];
      const resp = await fetch(`${server.url}${pathname}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: ac.signal,
      });
      expect(resp.status).toBe(200);
      const reader = resp.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const pump = (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const parts = buf.split('\n\n');
            buf = parts.pop() ?? '';
            for (const p of parts) {
              if (p.trim() && !p.startsWith(':') && !p.startsWith('retry:')) {
                frames.push(p);
              }
            }
          }
        } catch {
          // closed via abort
        }
      })();
      return {
        frames,
        close: async () => {
          ac.abort();
          await pump;
        },
      };
    };

    const admMain = await openSse('/events?channels=connectors', adminToken);
    const aliMain = await openSse('/events?channels=connectors', aliceToken);
    const bobMain = await openSse('/events?channels=connectors', bobToken);
    const admConn = await openSse('/local/connectors/events', adminToken);
    const aliConn = await openSse('/local/connectors/events', aliceToken);
    const bobConn = await openSse('/local/connectors/events', bobToken);
    cleanups.push(async () => {
      await Promise.all([
        admMain.close(),
        aliMain.close(),
        bobMain.close(),
        admConn.close(),
        aliConn.close(),
        bobConn.close(),
      ]);
    });

    // 1. Alice installs a private connector -> ONLY Alice sees it (not Bob, not Admin)
    const aliInstall = await fetch(`${server.url}/local/connectors`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'alice-secret-mcp', name: 'Alice Secret MCP', kind: 'mcp-http', url: 'https://alice.example/mcp' }),
    });
    expect(aliInstall.status).toBe(201);

    await vi.waitFor(() => {
      expect(aliMain.frames.some((f) => f.includes('alice-secret-mcp'))).toBe(true);
      expect(aliConn.frames.some((f) => f.includes('alice-secret-mcp'))).toBe(true);
    });
    expect(bobMain.frames.some((f) => f.includes('alice-secret-mcp'))).toBe(false);
    expect(bobConn.frames.some((f) => f.includes('alice-secret-mcp'))).toBe(false);
    expect(admMain.frames.some((f) => f.includes('alice-secret-mcp'))).toBe(false);
    expect(admConn.frames.some((f) => f.includes('alice-secret-mcp'))).toBe(false);

    // 2. Admin installs an admin-only private connector -> ONLY Admin sees it
    const admInstall = await fetch(`${server.url}/local/connectors`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'admin-internal-mcp',
        name: 'Admin Internal MCP',
        kind: 'mcp-http',
        url: 'https://internal.example/mcp',
        sharedWithMembers: false,
      }),
    });
    expect(admInstall.status).toBe(201);

    await vi.waitFor(() => {
      expect(admMain.frames.some((f) => f.includes('admin-internal-mcp'))).toBe(true);
      expect(admConn.frames.some((f) => f.includes('admin-internal-mcp'))).toBe(true);
    });
    expect(aliMain.frames.some((f) => f.includes('admin-internal-mcp'))).toBe(false);
    expect(aliConn.frames.some((f) => f.includes('admin-internal-mcp'))).toBe(false);

    // 3. Shared connector installed by Admin -> public to all; Alice's personal account on it -> ONLY Alice!
    const sharedInstall = await fetch(`${server.url}/local/connectors`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'shared-github',
        catalogId: 'github',
        sharedWithMembers: true,
      }),
    });
    expect(sharedInstall.status).toBe(201);
    await vi.waitFor(() => {
      expect(admConn.frames.some((f) => f.includes('shared-github'))).toBe(true);
      expect(aliConn.frames.some((f) => f.includes('shared-github'))).toBe(true);
      expect(bobConn.frames.some((f) => f.includes('shared-github'))).toBe(true);
    });

    const addAcct = await fetch(`${server.url}/local/connectors/shared-github/accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Alice Secret GitHub', apiKey: 'ghp_secret_alice_123' }),
    });
    expect(addAcct.status).toBe(201);
    const { account } = (await addAcct.json()) as { account: { id: string } };

    await vi.waitFor(() => {
      expect(aliMain.frames.some((f) => f.includes(account.id))).toBe(true);
      expect(aliConn.frames.some((f) => f.includes(account.id))).toBe(true);
    });
    expect(bobMain.frames.some((f) => f.includes(account.id))).toBe(false);
    expect(bobConn.frames.some((f) => f.includes(account.id))).toBe(false);
    expect(admMain.frames.some((f) => f.includes(account.id))).toBe(false);
    expect(admConn.frames.some((f) => f.includes(account.id))).toBe(false);

    // Deleting Alice's account also stays scoped to Alice
    const delAcct = await fetch(`${server.url}/local/connectors/shared-github/accounts/${account.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(delAcct.status).toBe(200);
    await vi.waitFor(() => {
      expect(aliConn.frames.some((f) => f.includes('account-disconnected') && f.includes(account.id))).toBe(true);
    });
    expect(bobConn.frames.some((f) => f.includes('account-disconnected') && f.includes(account.id))).toBe(false);
    expect(admConn.frames.some((f) => f.includes('account-disconnected') && f.includes(account.id))).toBe(false);

    // 4. Deleting Alice's private connector stays scoped to Alice
    const delConn = await fetch(`${server.url}/local/connectors/alice-secret-mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(delConn.status).toBe(200);
    await vi.waitFor(() => {
      expect(aliConn.frames.some((f) => f.includes('"deleted"') && f.includes('alice-secret-mcp'))).toBe(true);
    });
    expect(bobConn.frames.some((f) => f.includes('"deleted"') && f.includes('alice-secret-mcp'))).toBe(false);
    expect(admConn.frames.some((f) => f.includes('"deleted"') && f.includes('alice-secret-mcp'))).toBe(false);

    // 5. Global non-scoped plugin events & plugins-reloaded still reach everyone, while unscoped 'connectors' fails closed
    server.bus.publishPluginEvent({ type: 'plugin-state-changed', pluginId: 'demo-plg' });
    server.bus.publish('connectors', { type: 'leaked-unscoped', connectorId: 'secret' });
    server.connectors.reloadPlugins();
    await vi.waitFor(() => {
      expect(aliConn.frames.some((f) => f.includes('plugin-state-changed'))).toBe(true);
      expect(bobConn.frames.some((f) => f.includes('plugin-state-changed'))).toBe(true);
      expect(aliConn.frames.some((f) => f.includes('plugins-reloaded'))).toBe(true);
      expect(bobConn.frames.some((f) => f.includes('plugins-reloaded'))).toBe(true);
    });
    expect(aliMain.frames.some((f) => f.includes('leaked-unscoped'))).toBe(false);
    expect(admMain.frames.some((f) => f.includes('leaked-unscoped'))).toBe(false);

    expect(admin.id).toBeTruthy();
    expect(alice.id).toBeTruthy();
    expect(bob.id).toBeTruthy();
  });

  it('P0-3: persists notifications with created_at_iso in PluginTriggerEngine & AgyRemoteEventBridge and replays on Last-Event-ID', async () => {
    const db = createTempDb('rokbot-w52-notif-');
    seedUser(db, 'u-adm', 'admin');
    seedUser(db, 'u-mem', 'member');
    seedAgent(db, 'bot-mem', 'u-mem', 'Mem Bot');

    const bus = new EventBus(db, { keepaliveMs: 60_000 });
    cleanups.push(() => bus.closeAll());

    // 1. PluginTriggerEngine notify action
    const engine = new PluginTriggerEngine(db, { bus });
    engine.registerPluginMeta('plg-notif', {
      id: 'plg-notif',
      builtin: true,
      permissions: { botWake: true, notifications: true },
    });
    engine.createTrigger(
      {
        pluginId: 'plg-notif',
        events: ['build_done'],
        action: 'notify',
        agentId: 'bot-mem',
        titleTemplate: 'Build finished',
        cooldownMs: 0,
      },
      { userId: 'u-mem', role: 'member' },
    );

    await engine.handleEvent({
      pluginId: 'plg-notif',
      event: 'build_done',
      ownerUserId: 'u-mem',
      data: { project: 'rokbot', summary: 'Project rokbot passed' },
    });

    const trgRows = db.db
      .prepare('SELECT id, user_id, agent_id, title, body, deep_link, created_at_iso, created_at_ms FROM notifications WHERE user_id = ?')
      .all('u-mem') as Array<Record<string, unknown>>;
    expect(trgRows).toHaveLength(1);
    expect(trgRows[0]?.title).toBe('Build finished');
    expect(trgRows[0]?.body).toBe('Project rokbot passed');
    expect(typeof trgRows[0]?.created_at_iso).toBe('string');
    expect(Number.isNaN(Date.parse(String(trgRows[0]?.created_at_iso)))).toBe(false);

    // 2. AgyRemoteEventBridge broadcastTaskDone
    const runtime = createAgyRuntimeContext(db, bus);
    const bridge = new AgyRemoteEventBridge(db, bus, { runtime });
    (bridge as unknown as {
      broadcastTaskDone: (info: { id?: string; title?: string; elapsedSec?: number }, machineId?: string, ownerUserId?: string) => void;
    }).broadcastTaskDone({ id: 'conv-42', title: 'Deploy fix', elapsedSec: 12 }, 'm-1', 'u-mem');

    const allMemRows = db.db
      .prepare('SELECT id, agent_id, title, body, deep_link, created_at_iso, created_at_ms FROM notifications WHERE user_id = ? ORDER BY created_at_ms ASC, rowid ASC')
      .all('u-mem') as Array<Record<string, unknown>>;
    expect(allMemRows).toHaveLength(2);
    expect(allMemRows[1]?.agent_id).toBe('agy-remote');
    expect(String(allMemRows[1]?.body)).toContain('Deploy fix (12s)');
    expect(String(allMemRows[1]?.deep_link)).toContain('c=conv-42');
    expect(typeof allMemRows[1]?.created_at_iso).toBe('string');

    // 3. Replay on EventBus.subscribeNotifications with Last-Event-ID returns the persisted agy-remote notification
    const sseRes = createFakeSseResponse();
    bus.subscribeNotifications({
      res: sseRes,
      userId: 'u-mem',
      deviceId: 'dev-mem',
      foreground: true,
      lastEventId: String(allMemRows[0]!.id),
    });
    const combined = sseRes.chunks.join('');
    expect(combined).not.toContain(String(allMemRows[0]!.id));
    expect(combined).toContain(String(allMemRows[1]!.id));
    expect(combined).toContain('Deploy fix (12s)');
  });

  it('P1-7: preserves active reader on ticket TTL/eviction, propagates multi-segment errors, separates voice cache keys, and prunes old .tmp files', async () => {
    // 1. Active reader survives ticket eviction/TTL expiration while idle ticket is aborted
    const store = new AudioStreamTicketStore({ maxTickets: 2, maxTicketsPerUser: 2 });
    cleanups.push(() => store.closeAll());

    const activeBuf = new LiveAudioBuffer();
    activeBuf.setContentType('audio/mpeg');
    const regActive = (store as unknown as {
      registerLiveTicket: (b: LiveAudioBuffer, u?: string) => { ticket: string; expiresAtMs: number };
    }).registerLiveTicket(activeBuf, 'u1');

    const srv = await startTestHttpServer(async (req, res) => {
      const ticket = new URL(req.url!, 'http://127.0.0.1').searchParams.get('ticket')!;
      const entry = store.get(ticket);
      if (!entry || entry.kind !== 'live') {
        res.writeHead(404);
        res.end();
        return;
      }
      await pipeLiveAudioBufferToResponse(req, res, entry.buffer, { fileName: 'stream.mp3' });
    });
    cleanups.push(() => srv.close());

    const firstChunk = buildMp3Buffer(1);
    const secondChunk = buildMp3Buffer(1);
    activeBuf.push(firstChunk);

    const streamResp = await fetch(`${srv.url}/stream?ticket=${encodeURIComponent(regActive.ticket)}`);
    expect(streamResp.status).toBe(200);
    const reader = streamResp.body!.getReader();
    const read1 = await reader.read();
    expect(Buffer.from(read1.value!)).toEqual(firstChunk);
    expect(activeBuf.activeReaders).toBe(1);

    // Register 2 more tickets to force capacity eviction of regActive's ticket entry
    const idleBuf = new LiveAudioBuffer();
    const idleReg = (store as unknown as {
      registerLiveTicket: (b: LiveAudioBuffer, u?: string) => { ticket: string; expiresAtMs: number };
    }).registerLiveTicket(idleBuf, 'u1');
    const thirdBuf = new LiveAudioBuffer();
    (store as unknown as {
      registerLiveTicket: (b: LiveAudioBuffer, u?: string) => { ticket: string; expiresAtMs: number };
    }).registerLiveTicket(thirdBuf, 'u1');

    // Eviction removed regActive from tickets map, WITHOUT aborting activeBuf!
    expect(store.get(regActive.ticket)).toBeNull();
    expect(activeBuf.abortController.signal.aborted).toBe(false);

    // Evicting idleBuf (another user forces eviction of idleReg with activeReaders === 0) DOES abort idleBuf
    const fourthBuf = new LiveAudioBuffer();
    (store as unknown as {
      registerLiveTicket: (b: LiveAudioBuffer, u?: string) => { ticket: string; expiresAtMs: number };
    }).registerLiveTicket(fourthBuf, 'u2');
    expect(store.get(idleReg.ticket)).toBeNull();
    expect(idleBuf.abortController.signal.aborted).toBe(true);

    // Active reader continues and finishes cleanly
    activeBuf.push(secondChunk);
    activeBuf.finish();
    const remaining: Buffer[] = [];
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      remaining.push(Buffer.from(next.value!));
    }
    expect(Buffer.concat(remaining)).toEqual(secondChunk);
    await vi.waitFor(() => {
      expect(activeBuf.activeReaders).toBe(0);
    });

    // 2. Multi-segment createSpeechStream propagates segment 2 error to buffer.fail() after partial bytes
    const ttsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w52-tts-'));
    cleanups.push(() => fs.rmSync(ttsDir, { recursive: true, force: true }));
    fs.writeFileSync(
      path.join(ttsDir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: {
          enabled: true,
          provider: 'openai',
          endpoint: 'https://tts.example.test/v1/audio/speech',
          apiKey: 'k',
          model: 'tts-1',
        },
      }),
    );

    let callNum = 0;
    const partialFailFetch = vi.fn(async () => {
      callNum += 1;
      if (callNum === 1) {
        return new Response(buildMp3Buffer(2), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
      }
      return new Response('segment 2 failed', { status: 503 });
    });

    // Long text (> 180 chars with multiple sentences) forces VoiceSentenceChunker + createVoiceSynthesisPipeline
    const longText =
      'First sentence is clearly long enough to trigger the voice sentence chunker properly for synthesis. ' +
      'Second sentence is also long enough to form a second pipeline segment and trigger the upstream failure. ' +
      'Third sentence ensures multi-segment execution runs.';
    const speechRes = store.createSpeechStream({
      text: longText,
      userId: 'u-tts',
      dataDir: ttsDir,
      fetchImpl: partialFailFetch as unknown as typeof fetch,
    });
    const speechTicket = decodeURIComponent(speechRes.streamUrl.split('ticket=')[1]!);
    const speechEntry = store.get(speechTicket);
    expect(speechEntry?.kind).toBe('live');
    if (speechEntry?.kind === 'live') {
      await vi.waitFor(() => {
        expect(speechEntry.buffer.done).toBe(true);
      });
      expect(speechEntry.buffer.totalBytes).toBeGreaterThan(0);
      expect(speechEntry.buffer.error).toBeTruthy();
    }

    // 3. VoiceReplay separates assistant cache paths by normalized voiceId and speed, and prunes old .tmp files
    const db = createTempDb('rokbot-w52-replay-');
    seedUser(db, 'u-r', 'admin');
    seedAgent(db, 'bot-r', 'u-r', 'Voice Bot');
    const replay = new VoiceReplay(db);

    const wavA = encodePcm16ToWav(Buffer.alloc(2400, 0x01), 24_000, 1);
    const wavB = encodePcm16ToWav(Buffer.alloc(2400, 0x02), 24_000, 1);
    const wavC = encodePcm16ToWav(Buffer.alloc(2400, 0x03), 24_000, 1);

    expect(replay.cacheTurnWav('bot-r', 'assistant', 'Same text', wavA, { voiceId: 'nova', speed: 1.0 })).toBe(true);
    expect(replay.cacheTurnWav('bot-r', 'assistant', 'Same text', wavB, { voiceId: 'alloy', speed: 1.0 })).toBe(true);
    expect(replay.cacheTurnWav('bot-r', 'assistant', 'Same text', wavC, { voiceId: 'nova', speed: 1.5 })).toBe(true);

    expect(replay.readCachedTurnWav('bot-r', 'assistant', 'Same text', { voiceId: 'nova', speed: 1.0 })).toEqual(wavA);
    expect(replay.readCachedTurnWav('bot-r', 'assistant', 'Same text', { voiceId: 'alloy', speed: 1.0 })).toEqual(wavB);
    expect(replay.readCachedTurnWav('bot-r', 'assistant', 'Same text', { voiceId: 'nova', speed: 1.5 })).toEqual(wavC);

    const cacheSubDir = path.join(db.voiceCacheDir, 'bot-r');
    fs.mkdirSync(cacheSubDir, { recursive: true });
    const oldTmp = path.join(cacheSubDir, 'orphan.wav.123.tmp');
    const freshTmp = path.join(cacheSubDir, 'active.wav.456.tmp');
    fs.writeFileSync(oldTmp, Buffer.from('old'));
    fs.writeFileSync(freshTmp, Buffer.from('fresh'));
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(oldTmp, twoHoursAgo, twoHoursAgo);

    await (replay as unknown as { pruneCacheDirAsync: () => Promise<void> }).pruneCacheDirAsync();
    expect(fs.existsSync(oldTmp)).toBe(false);
    expect(fs.existsSync(freshTmp)).toBe(true);
  });

  it('P1-8: adds retention indexes, uses LIMIT 1 OFFSET cutoff without COUNT(*), enforces snapshot budget, and yields async + PASSIVE checkpoint', async () => {
    const db = createTempDb('rokbot-w52-ret-');
    const nowMs = 1_750_000_000_000;
    seedUser(db, 'u-ret', 'admin');
    seedAgent(db, 'bot-a', 'u-ret', 'Bot A');
    seedAgent(db, 'bot-b', 'u-ret', 'Bot B');

    // 1. All 6 retention indexes exist & recreate on reopen
    const expectedIndexes = [
      'idx_send_nonces_created',
      'idx_admin_sessions_exp',
      'idx_webhook_deliveries_received',
      'idx_acp_runs_started',
      'idx_automation_runs_done_started',
      'idx_approvals_resolved',
    ];
    for (const idx of expectedIndexes) {
      db.db.exec(`DROP INDEX IF EXISTS ${idx}`);
    }
    const dir = db.dataDir;
    db.close();
    const reopened = new HostDatabase(dir);
    cleanups.push(() => reopened.close());
    const idxRows = reopened.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (${expectedIndexes.map(() => '?').join(', ')})`)
      .all(...expectedIndexes) as Array<{ name: string }>;
    expect(idxRows.map((r) => r.name).sort()).toEqual([...expectedIndexes].sort());

    // 2. pruneTurnFileSnapshots budget test across 2 agents when total exceeds maxDeletes
    const maxDeletes = RETENTION_BATCH_SIZE * RETENTION_MAX_BATCHES_PER_TABLE; // 10_000
    const oldSnapTs = nowMs - RETENTION_TURN_FILE_SNAPSHOTS_MAX_AGE_MS - 10_000;
    const insertSnap = reopened.db.prepare(
      `INSERT INTO turn_file_snapshots
       (id, agent_id, request_id, file_path, existed, workspace_only, before_content_b64, before_sha256, after_sha256, created_at_ms)
       VALUES (?, ?, ?, '/tmp/f', 1, 1, 'YQ==', 's1', 's2', ?)`,
    );
    reopened.db.transaction(() => {
      // Agent A: 20 keep turns + 9,700 old turns
      for (let i = 0; i < 20; i++) {
        insertSnap.run(`a-keep-${i}`, 'bot-a', `a-req-keep-${i}`, nowMs - 1000 + i);
      }
      for (let i = 0; i < 9_700; i++) {
        insertSnap.run(`a-old-${i}`, 'bot-a', `a-req-old-${i}`, oldSnapTs + i);
      }
      // Agent B: 20 keep turns + 1,000 old turns
      for (let i = 0; i < 20; i++) {
        insertSnap.run(`b-keep-${i}`, 'bot-b', `b-req-keep-${i}`, nowMs - 1000 + i);
      }
      for (let i = 0; i < 1_000; i++) {
        insertSnap.run(`b-old-${i}`, 'bot-b', `b-req-old-${i}`, oldSnapTs + i);
      }
    })();

    // 3. acp_runs with tied timestamps > RETENTION_ACP_RUNS_MAX_ROWS and verify no SELECT COUNT(*)
    const insertAcp = reopened.db.prepare(
      `INSERT INTO acp_runs (id, agent_id, conversation_agent_id, owner_user_id, profile_id, cwd, prompt, status, started_at_ms, updated_at_ms)
       VALUES (?, 'bot-a', 'bot-a', 'u-ret', 'codex', '/tmp', 'p', 'completed', ?, ?)`,
    );
    reopened.db.transaction(() => {
      for (let i = 0; i < RETENTION_ACP_RUNS_MAX_ROWS + 30; i++) {
        insertAcp.run(`acp-tie-${i}`, nowMs - 10_000, nowMs);
      }
    })();

    const countQueries: string[] = [];
    const origPrepare = reopened.db.prepare.bind(reopened.db);
    vi.spyOn(reopened.db, 'prepare').mockImplementation(((sql: string) => {
      if (/SELECT\s+COUNT\s*\(\*\)/i.test(sql)) {
        countQueries.push(sql);
      }
      return origPrepare(sql);
    }) as typeof reopened.db.prepare);

    const syncRes = pruneRetentionData(reopened.db, nowMs);
    expect(countQueries).toHaveLength(0);
    // Exact budget respected (was 9,700 + 500 = 10,200 before fix!)
    expect(syncRes.deleted.turnFileSnapshots).toBe(maxDeletes);
    expect(syncRes.deleted.acpRuns).toBe(30);
    const remainingAcp = (reopened.db.prepare('SELECT COUNT(*) AS c FROM acp_runs').get() as { c: number }).c;
    expect(remainingAcp).toBe(RETENTION_ACP_RUNS_MAX_ROWS);

    // 4. Async variant yields via setImmediate between batches and PASSIVE checkpoint works
    for (let i = 0; i < 600; i++) {
      reopened.db
        .prepare('INSERT INTO send_nonces (client_nonce, agent_id, user_id, payload_fingerprint, response_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)')
        .run(`n-${i}`, 'bot-a', 'u-ret', 'fp', '{}', nowMs - 48 * 3600_000);
    }
    const setImmediateSpy = vi.spyOn(globalThis, 'setImmediate');
    const asyncRes = await pruneRetentionDataAsync(reopened.db, nowMs);
    expect(asyncRes.deleted.sendNonces).toBe(600);
    expect(setImmediateSpy).toHaveBeenCalled();

    const pragmaSpy = vi.spyOn(reopened.db, 'pragma');
    runCheckpointAndVacuum(reopened.db, 64, 'PASSIVE');
    expect(pragmaSpy).toHaveBeenCalledWith('wal_checkpoint(PASSIVE)');
  });

  it('P1-9b & P1-10: clamps sharing import fields, emits agent-upserted, sanitizes export Content-Disposition, and rejects avatar symlinks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w52-share-'));
    const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'admin-password-123',
    });
    const token = server.auth.pair(
      { deviceName: 'Desk', platform: 'desktop', clientDeviceId: 'd-share', username: 'admin', password: 'admin-password-123' },
      server.url,
    ).token;

    // 1. Export sanitizes Content-Disposition filename (unit check for dirty IDs + HTTP ZIP export)
    const dirtyId = 'bot-"evil\r\n;x=1';
    seedAgent(server.db, dirtyId, admin.id, 'Dirty Bot');
    let exportedHeaders: Record<string, unknown> = {};
    const mockReq = Object.assign(new EventEmitter(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/zip' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ agentId: dirtyId }));
      },
    }) as unknown as http.IncomingMessage;
    const mockRes = {
      writeHead(_code: number, headers: Record<string, unknown>) {
        exportedHeaders = headers;
      },
      end() {},
    } as unknown as http.ServerResponse;
    await handleShareRoutes(
      mockReq,
      mockRes,
      new URL('http://127.0.0.1/local/share/export?format=zip'),
      { user: admin, device: null, via: 'bearer', hasAdminStepUp: false } as never,
      server.db,
      { assertAgentAccess: (_a: unknown, id: string) => server.db.getAgentRecord(id)! } as never,
      server.bus,
    );
    const cd = String(exportedHeaders['Content-Disposition'] ?? '');
    expect(cd).toMatch(/^attachment; filename="[A-Za-z0-9._-]+-bundle\.zip"$/);
    expect(cd).not.toContain('\r');
    expect(cd).not.toContain('\n');

    seedAgent(server.db, 'bot-export-1', admin.id, 'Export Bot');
    const expRes = await fetch(`${server.url}/local/share/export?format=zip`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'bot-export-1' }),
    });
    expect(expRes.status).toBe(200);
    expect(expRes.headers.get('content-disposition')).toBe('attachment; filename="bot-export-1-bundle.zip"');

    // 2. Import clamps name/title/description/instructions and emits agent-upserted on EventBus
    const sseRes = createFakeSseResponse();
    server.bus.subscribeEvents({
      res: sseRes,
      userId: admin.id,
      deviceId: 'd-sse',
      role: 'admin',
      channelsQuery: 'agent-upserted',
      slimAvatars: false,
    });

    const bigZip = buildZipBuffer([
      {
        name: 'bot.json',
        data: JSON.stringify({
          name: 'N'.repeat(250),
          title: 'T'.repeat(350),
          description: 'D'.repeat(1500),
          instructions: 'I'.repeat(40_000),
        }),
      },
    ]);
    const impRes = await fetch(`${server.url}/local/share/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/zip' },
      body: new Uint8Array(bigZip),
    });
    expect(impRes.status).toBe(201);
    const impJson = (await impRes.json()) as { agentId: string };
    const imported = server.db.getAgentRecord(impJson.agentId)!;
    expect(imported.name.length).toBe(120);
    expect(imported.title.length).toBe(200);
    expect(imported.description.length).toBe(1000);
    expect(imported.instructions!.length).toBe(32_000);
    expect(sseRes.chunks.join('')).toContain('agent-upserted');
    expect(sseRes.chunks.join('')).toContain(impJson.agentId);

    // 3. setAgentAvatarBytes rejects symlink avatar.png (both O_NOFOLLOW and O_NOFOLLOW===0 fallback)
    const outsideFile = path.join(dir, 'outside-secret.png');
    fs.writeFileSync(outsideFile, Buffer.from('ORIGINAL'));
    const botDir = path.join(server.db.agentsDir, 'main');
    fs.mkdirSync(botDir, { recursive: true });
    const symlinkAvatar = path.join(botDir, 'avatar.png');
    fs.symlinkSync(outsideFile, symlinkAvatar);

    const deps = { db: server.db, auth: server.auth, bus: server.bus } as never;
    const authCtx = { user: admin, device: null, via: 'bearer', hasAdminStepUp: false } as never;

    await expect(
      setAgentAvatarBytes({
        deps,
        method: 'setAgentAvatarBytes',
        args: { id: 'main', pngBase64: PNG_1X1.toString('base64') },
        auth: authCtx,
        req: {} as never,
        slim: false,
      }),
    ).rejects.toThrow(/symlink|escapes/i);
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('ORIGINAL');

    // Valid avatar write opens with O_NOFOLLOW and updates file
    fs.unlinkSync(symlinkAvatar);
    const openSpy = vi.spyOn(fs.promises, 'open');
    await setAgentAvatarBytes({
      deps,
      method: 'setAgentAvatarBytes',
      args: { id: 'main', pngBase64: PNG_1X1.toString('base64') },
      auth: authCtx,
      req: {} as never,
      slim: false,
    });
    const avatarOpenCall = openSpy.mock.calls.find(([p]) => String(p).endsWith('avatar.png'));
    expect(avatarOpenCall).toBeTruthy();
    if (fs.constants.O_NOFOLLOW) {
      expect((Number(avatarOpenCall![1]) & fs.constants.O_NOFOLLOW) !== 0).toBe(true);
    }
  });

  it('Perf-12: skips db.listUsers() on scope=self and omits redundant percentile arrays on buckets/dimensions while keeping totals percentiles', () => {
    const db = createTempDb('rokbot-w52-usage-');
    seedUser(db, 'u1', 'admin');
    seedUser(db, 'u2', 'member');
    seedAgent(db, 'a1', 'u1', 'Bot 1');

    const now = Date.now();
    const insertEv = db.db.prepare(
      `INSERT INTO token_usage_events
       (id, user_id, agent_id, provider_id, profile_id, model, kind, status, input_tokens, output_tokens,
        cached_tokens, reasoning_tokens, latency_ms, ttft_ms, generation_ms, cost_usd, created_at_ms)
       VALUES (?, ?, 'a1', 'p1', 'pr1', ?, 'chat', 'ok', 100, 50, 10, 0, ?, ?, ?, 0.01, ?)`,
    );
    insertEv.run('e1', 'u1', 'gpt-5', 100, 20, 80, now - 1000);
    insertEv.run('e2', 'u1', 'gpt-5', 300, 40, 260, now - 2000);
    insertEv.run('e3', 'u1', 'claude-4', 500, 60, 440, now - 3000);

    const listUsersSpy = vi.spyOn(db, 'listUsers');

    const selfReport = buildUsageReport(db, 'u1', 'admin', {
      timeZone: 'UTC',
      range: '7d',
      scope: 'self',
      filters: {},
      offset: 0,
      limit: 50,
    });
    expect(listUsersSpy).not.toHaveBeenCalled();
    expect(selfReport.totals.avgDurationMs).toBe(300);
    expect(selfReport.totals.p50DurationMs).toBe(300);
    expect(selfReport.totals.p95DurationMs).toBe(500);
    expect(selfReport.totals.p50TtftMs).toBe(40);
    expect(selfReport.items[0]?.user).toBe('u1');

    // Dimensions/buckets preserve exact fields while skipping redundant percentile array sorting
    const modelDim = selfReport.dimensions.model.find((d) => d.key === 'gpt-5')!;
    expect(modelDim.avgDurationMs).toBe(200);
    expect(modelDim.avgTtftMs).toBe(30);
    expect(modelDim.p50DurationMs).toBeNull();
    expect(modelDim.p95DurationMs).toBeNull();
    expect(modelDim.p50TtftMs).toBeNull();

    const allReport = buildUsageReport(db, 'u1', 'admin', {
      timeZone: 'UTC',
      range: '7d',
      scope: 'all',
      filters: {},
      offset: 0,
      limit: 50,
    });
    expect(listUsersSpy).toHaveBeenCalledTimes(1);
    expect(allReport.multiUser).toBe(true);
  });
});
