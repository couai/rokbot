import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createHostServer, type HostServer } from '../src/server/app.js';
import {
  MAX_TTS_AUDIO_BYTES,
  streamRawAudioResponse,
  streamTtsResponseToChunks,
} from '../src/server/external-services/tts-audio.js';
import { handleAdminUsersDevicesRoutes } from '../src/server/routes/admin/users-devices.js';
import { handleLocalDevicesAudioVoiceRoutes } from '../src/server/routes/local/devices-audio-voice.js';
import { handleLocalProfileUsageComputersRoutes } from '../src/server/routes/local/profile-usage-computers.js';
import type { ActiveAgentCall, PendingVoiceSession, VoiceCallTurnRecord } from '../src/server/voice-call-types.js';
import { normalizeVoicePreference } from '../src/server/voice-synthesis.js';
import { createVoiceTurnProcessor, MAX_TURN_REPLAY_AUDIO_BYTES } from '../src/server/voice-turn.js';
import { VoiceSockets } from '../src/server/voice/websocket.js';
import { HostDatabase } from '../src/storage/db.js';

class MockSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];

  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }

  ping(): void {}

  terminate(): void {
    this.close(1006, 'terminated');
  }
}

function buildValidMp3FrameChunk(byteLength = 417): Buffer {
  const frame = Buffer.alloc(417, 0x2a);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x00;
  if (byteLength <= 417) return frame;
  const repeats = Math.ceil(byteLength / 417);
  return Buffer.concat(Array.from({ length: repeats }, () => frame));
}

function buildWavHeader(pcmBytes: number, sampleRate = 24_000): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcmBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcmBytes, 40);
  return header;
}

describe('Wave 43C: Host Voice Revocation, CSV Formula Injection, TTS/Turn Audio Bounds & Backup Export/Restore', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function startServer(forceDemoLlm = true) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w43-'));
    const server = createHostServer({ dataDir: dir, port: 0, host: '127.0.0.1', forceDemoLlm });
    const admin = server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const loginRes = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'password123' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    return { dir, server, admin, cookie };
  }

  async function connectVoiceWs(websocketUrl: string, clientSecret: string): Promise<{
    ws: WebSocket;
    closedPromise: Promise<{ code: number; reason: string }>;
  }> {
    const ws = new WebSocket(websocketUrl, ['realtime', `xai-client-secret.${clientSecret}`]);
    const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return { ws, closedPromise };
  }

  async function expectWsUpgradeRejected(websocketUrl: string, clientSecret: string): Promise<number> {
    return await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(websocketUrl, ['realtime', `xai-client-secret.${clientSecret}`]);
      let settled = false;
      ws.once('open', () => {
        if (settled) return;
        settled = true;
        ws.close();
        reject(new Error('Expected WebSocket upgrade to be rejected'));
      });
      ws.once('unexpected-response', (_req, res) => {
        if (settled) return;
        settled = true;
        resolve(res.statusCode ?? 0);
      });
      ws.once('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
    });
  }

  describe('1. Revoked devices/users purge voice tickets & close active voice WebSockets', () => {
    it('VoiceSockets.disconnectDevice and disconnectUser purge pending tickets (aborting pregenOpening) and close active sockets', () => {
      const pending = new Map<string, PendingVoiceSession>();
      const activeByAgent = new Map<string, ActiveAgentCall>();
      const sockets = new VoiceSockets(pending, activeByAgent);
      cleanups.push(() => sockets.closeAll());

      const abortDev1 = new AbortController();
      const abortUser2 = new AbortController();
      pending.set('sec-dev1', {
        secret: 'sec-dev1',
        callId: 'c-pend-1',
        agentId: 'a1',
        userId: 'u1',
        deviceId: 'dev-1',
        audioProcessing: 'native-aec-v1',
        voice: normalizeVoicePreference(undefined),
        expiresAtMs: Date.now() + 60_000,
        pregenOpening: {
          text: 'hi',
          voiceId: 'nova',
          speed: 1,
          abortController: abortDev1,
          audioPromise: Promise.resolve(null),
        },
      });
      pending.set('sec-dev2', {
        secret: 'sec-dev2',
        callId: 'c-pend-2',
        agentId: 'a2',
        userId: 'u1',
        deviceId: 'dev-2',
        audioProcessing: 'native-aec-v1',
        voice: normalizeVoicePreference(undefined),
        expiresAtMs: Date.now() + 60_000,
      });
      pending.set('sec-u2', {
        secret: 'sec-u2',
        callId: 'c-pend-3',
        agentId: 'a3',
        userId: 'u2',
        deviceId: 'dev-3',
        audioProcessing: 'native-aec-v1',
        voice: normalizeVoicePreference(undefined),
        expiresAtMs: Date.now() + 60_000,
        pregenOpening: {
          text: 'hello',
          voiceId: 'nova',
          speed: 1,
          abortController: abortUser2,
          audioPromise: Promise.resolve(null),
        },
      });

      const wsDev1 = new MockSocket();
      const callDev1 = sockets.register(
        wsDev1 as unknown as WebSocket,
        {
          secret: 'sec-active-1',
          callId: 'c-act-1',
          agentId: 'a1',
          userId: 'u1',
          deviceId: 'dev-1',
          audioProcessing: 'native-aec-v1',
          voice: normalizeVoicePreference(undefined),
          expiresAtMs: Date.now() + 60_000,
        },
        'dev-1',
      );
      const displacedDev1 = vi.fn();
      callDev1.onDisplaced = displacedDev1;

      const wsDev2 = new MockSocket();
      sockets.register(
        wsDev2 as unknown as WebSocket,
        {
          secret: 'sec-active-2',
          callId: 'c-act-2',
          agentId: 'a2',
          userId: 'u1',
          deviceId: 'dev-2',
          audioProcessing: 'native-aec-v1',
          voice: normalizeVoicePreference(undefined),
          expiresAtMs: Date.now() + 60_000,
        },
        'dev-2',
      );

      const wsUser2 = new MockSocket();
      sockets.register(
        wsUser2 as unknown as WebSocket,
        {
          secret: 'sec-active-3',
          callId: 'c-act-3',
          agentId: 'a3',
          userId: 'u2',
          deviceId: 'dev-3',
          audioProcessing: 'native-aec-v1',
          voice: normalizeVoicePreference(undefined),
          expiresAtMs: Date.now() + 60_000,
        },
        'dev-3',
      );

      // Disconnect dev-1 only
      sockets.disconnectDevice('dev-1');
      expect(abortDev1.signal.aborted).toBe(true);
      expect(pending.has('sec-dev1')).toBe(false);
      expect(pending.has('sec-dev2')).toBe(true);
      expect(displacedDev1).toHaveBeenCalledTimes(1);
      expect(wsDev1.closeCalls).toEqual([{ code: 4001, reason: 'device revoked' }]);
      expect(wsDev2.closeCalls).toEqual([]);
      expect(activeByAgent.has('a1')).toBe(false);
      expect(activeByAgent.has('a2')).toBe(true);

      // Disconnect user u1 -> closes dev-2 and purges sec-dev2, leaves u2 untouched
      sockets.disconnectUser('u1');
      expect(pending.has('sec-dev2')).toBe(false);
      expect(wsDev2.closeCalls).toEqual([{ code: 1008, reason: 'user revoked' }]);
      expect(pending.has('sec-u2')).toBe(true);
      expect(abortUser2.signal.aborted).toBe(false);
      expect(wsUser2.closeCalls).toEqual([]);
    });

    it('rejects WebSocket upgrade with 401 when session.deviceId is revoked in DB, and allows non-revoked devices', async () => {
      const { server, admin } = await startServer();
      const devRes = server.auth.login(
        { deviceName: 'Revoked Phone', platform: 'ios', clientDeviceId: 'rev-up-1', username: 'admin', password: 'password123' },
        server.url,
      );

      const sess = server.voice.createSession({
        agentId: 'main',
        userId: admin.id,
        deviceId: devRes.deviceId,
        origin: server.url,
      });

      // Revoke directly in DB without calling disconnectDevice so handleUpgrade DB check is exercised
      server.db.revokeDevice(devRes.deviceId);
      const status = await expectWsUpgradeRejected(sess.websocketUrl, sess.clientSecret);
      expect(status).toBe(401);

      // Active device upgrades cleanly
      const activeDev = server.auth.login(
        { deviceName: 'Active Mac', platform: 'desktop', clientDeviceId: 'act-up-1', username: 'admin', password: 'password123' },
        server.url,
      );
      const okSess = server.voice.createSession({
        agentId: 'main',
        userId: admin.id,
        deviceId: activeDev.deviceId,
        origin: server.url,
      });
      const { ws } = await connectVoiceWs(okSess.websocketUrl, okSess.clientSecret);
      expect(ws.readyState).toBe(WebSocket.OPEN);
      ws.close();
    });

    it('disconnects active voice WS and purges tickets on /local/device/revoke, /local/devices/:id/revoke, /local/account/password, and admin password reset', async () => {
      const { server, admin, cookie } = await startServer();

      // 1. /local/device/revoke (self device revoke)
      const devSelf = server.auth.login(
        { deviceName: 'Self Dev', platform: 'desktop', clientDeviceId: 'self-rev-1', username: 'admin', password: 'password123' },
        server.url,
      );
      const selfActive = server.voice.createSession({
        agentId: 'main',
        userId: admin.id,
        deviceId: devSelf.deviceId,
        origin: server.url,
      });
      const selfPending = server.voice.createSession({
        agentId: 'main',
        userId: admin.id,
        deviceId: devSelf.deviceId,
        origin: server.url,
      });
      const selfConn = await connectVoiceWs(selfActive.websocketUrl, selfActive.clientSecret);

      const revSelfRes = await fetch(`${server.url}/local/device/revoke`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${devSelf.token}` },
      });
      expect(revSelfRes.status).toBe(200);
      expect((await selfConn.closedPromise).code).toBe(4001);
      expect(await expectWsUpgradeRejected(selfPending.websocketUrl, selfPending.clientSecret)).toBe(401);

      // 2. /local/devices/:id/revoke
      const devPrimary = server.auth.login(
        { deviceName: 'Primary Dev', platform: 'desktop', clientDeviceId: 'prim-1', username: 'admin', password: 'password123' },
        server.url,
      );
      const devTarget = server.auth.login(
        { deviceName: 'Target Dev', platform: 'android', clientDeviceId: 'targ-1', username: 'admin', password: 'password123' },
        server.url,
      );
      const targetActive = server.voice.createSession({
        agentId: 'main',
        userId: admin.id,
        deviceId: devTarget.deviceId,
        origin: server.url,
      });
      const targetConn = await connectVoiceWs(targetActive.websocketUrl, targetActive.clientSecret);

      const revTargetRes = await fetch(`${server.url}/local/devices/${encodeURIComponent(devTarget.deviceId)}/revoke`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${devPrimary.token}` },
      });
      expect(revTargetRes.status).toBe(200);
      expect((await targetConn.closedPromise).code).toBe(4001);

      // 3. /local/account/password with revokeOtherDevices=true
      const member = server.auth.createUser({
        username: 'alice',
        displayName: 'Alice',
        password: 'password123',
        role: 'member',
      });
      server.db.insertAgent({
        id: 'alice-bot',
        ownerUserId: member.id,
        name: 'Alice Bot',
        title: '',
        description: '',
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
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      });
      const aliceDevKeep = server.auth.login(
        { deviceName: 'Alice Keep', platform: 'desktop', clientDeviceId: 'alice-keep', username: 'alice', password: 'password123' },
        server.url,
      );
      const aliceDevOther = server.auth.login(
        { deviceName: 'Alice Other', platform: 'ios', clientDeviceId: 'alice-other', username: 'alice', password: 'password123' },
        server.url,
      );
      const otherActive = server.voice.createSession({
        agentId: 'alice-bot',
        userId: member.id,
        deviceId: aliceDevOther.deviceId,
        origin: server.url,
      });
      const otherPending = server.voice.createSession({
        agentId: 'alice-bot',
        userId: member.id,
        deviceId: aliceDevOther.deviceId,
        origin: server.url,
      });
      const otherConn = await connectVoiceWs(otherActive.websocketUrl, otherActive.clientSecret);

      const pwRes = await fetch(`${server.url}/local/account/password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${aliceDevKeep.token}`,
        },
        body: JSON.stringify({
          currentPassword: 'password123',
          newPassword: 'newpassword123',
          revokeOtherDevices: true,
        }),
      });
      expect(pwRes.status).toBe(200);
      expect((await otherConn.closedPromise).code).toBe(4001);
      expect(await expectWsUpgradeRejected(otherPending.websocketUrl, otherPending.clientSecret)).toBe(401);

      // 4. Admin /users/:id/password (revokeUserSessionsAndDevices) closes remaining active WS on aliceDevKeep
      const keepActive = server.voice.createSession({
        agentId: 'alice-bot',
        userId: member.id,
        deviceId: aliceDevKeep.deviceId,
        origin: server.url,
      });
      const keepPending = server.voice.createSession({
        agentId: 'alice-bot',
        userId: member.id,
        deviceId: aliceDevKeep.deviceId,
        origin: server.url,
      });
      const keepConn = await connectVoiceWs(keepActive.websocketUrl, keepActive.clientSecret);

      const adminPwRes = await fetch(`${server.url}/admin/api/users/${encodeURIComponent(member.id)}/password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-rokbot-csrf': '1',
          Cookie: cookie,
        },
        body: JSON.stringify({ password: 'adminreset123', revokeSessions: true, revokeDevices: true }),
      });
      expect(adminPwRes.status).toBe(200);
      const keepClose = await keepConn.closedPromise;
      expect([4001, 1008]).toContain(keepClose.code);
      expect(await expectWsUpgradeRejected(keepPending.websocketUrl, keepPending.clientSecret)).toBe(401);
    });

    it('route handlers tolerate optional deps.voice in unit helper invocations', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w43-opt-voice-'));
      const db = new HostDatabase(dir);
      cleanups.push(() => {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      });
      const now = Date.now();
      db.insertUser({
        id: 'u-opt',
        username: 'uopt',
        displayName: 'U Opt',
        role: 'admin',
        passwordHash: 'hash',
        avatarDataUrl: null,
        createdAtMs: now,
        updatedAtMs: now,
      });
      const user = db.getUserById('u-opt')!;
      db.upsertDevice({
        id: 'dev-opt',
        userId: user.id,
        deviceName: 'Opt',
        platform: 'desktop',
        clientKind: 'web',
        clientDeviceId: 'c-opt',
        bundleId: '',
        appVersion: '1.0.0',
        tokenHash: 'th-opt',
        pushCapable: false,
        pushConfig: { provider: 'none' },
        adminTrusted: true,
        revokedAtMs: null,
        createdAtMs: now,
        lastSeenAtMs: now,
      });
      const device = db.getDeviceById('dev-opt')!;
      const makeRes = () => {
        const res = {
          writeHead: vi.fn(),
          end: vi.fn(),
          setHeader: vi.fn(),
        };
        return res as unknown as import('node:http').ServerResponse;
      };
      const baseDeps = {
        db,
        bus: { disconnectDevice: vi.fn(), disconnectUser: vi.fn(), disconnectOtherUserDevices: vi.fn() },
        boxManager: { revokeTicketsForDevice: vi.fn(), revokeTicketsForUser: vi.fn() },
      };

      const handled1 = await handleLocalDevicesAudioVoiceRoutes({
        req: { socket: {} } as never,
        res: makeRes(),
        url: new URL('http://127.0.0.1/local/device/revoke'),
        pathname: '/local/device/revoke',
        method: 'POST',
        auth: { user, device, via: 'bearer', hasAdminStepUp: false } as never,
        deps: baseDeps as never,
        origin: 'http://127.0.0.1',
      });
      expect(handled1).toBe(true);

      db.upsertDevice({
        ...device,
        id: 'dev-opt-2',
        clientDeviceId: 'c-opt-2',
        tokenHash: 'th-opt-2',
        revokedAtMs: null,
      });
      const handled2 = await handleLocalProfileUsageComputersRoutes({
        req: { socket: {} } as never,
        res: makeRes(),
        url: new URL('http://127.0.0.1/local/devices/dev-opt-2/revoke'),
        pathname: '/local/devices/dev-opt-2/revoke',
        method: 'POST',
        auth: { user, device, via: 'bearer', hasAdminStepUp: false } as never,
        deps: baseDeps as never,
        origin: 'http://127.0.0.1',
      });
      expect(handled2).toBe(true);

      const handled3 = await handleAdminUsersDevicesRoutes({
        req: { socket: {}, headers: {} } as never,
        res: makeRes(),
        url: new URL('http://127.0.0.1/admin/api/devices/dev-opt-2/revoke'),
        method: 'POST',
        sub: '/devices/dev-opt-2/revoke',
        auth: { user, device: null, via: 'admin-session', hasAdminStepUp: true } as never,
        deps: baseDeps as never,
        isLocalRequest: true,
      });
      expect(handled3).toBe(true);
    });
  });

  describe('2. CSV formula injection sanitization in /local/usage/report?export=csv', () => {
    it('prefixes formula-triggering string cells with single quote before RFC-4180 quoting while keeping safe/numeric cells intact', async () => {
      const { server, admin } = await startServer();
      const token = server.auth.login(
        { deviceName: 'CSV Mac', platform: 'desktop', clientDeviceId: 'csv-1', username: 'admin', password: 'password123' },
        server.url,
      ).token;

      server.db.recordUsage({
        userId: admin.id,
        agentId: '=CMD("calc")',
        providerId: '+1+1',
        profileId: '-2+3',
        model: '@SUM(1,2)',
        status: '\t=HYPERLINK("http://evil")',
        input: 42,
        output: 10,
      });
      server.db.recordUsage({
        userId: admin.id,
        agentId: '  =1+1',
        providerId: '\r=2+2',
        profileId: 'safe-prof',
        model: 'gpt-4o-mini',
        status: 'ok',
        input: 7,
        output: 3,
      });

      const res = await fetch(`${server.url}/local/usage/report?export=csv&range=30d`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'text/csv' },
      });
      expect(res.status).toBe(200);
      const csv = await res.text();
      expect(csv).toContain(`"'=CMD(""calc"")"`);
      expect(csv).toContain(`'+1+1`);
      expect(csv).toContain(`'-2+3`);
      expect(csv).toContain(`"'@SUM(1,2)"`);
      expect(csv).toContain(`"'\t=HYPERLINK(""http://evil"")"`);
      expect(csv).toContain(`'  =1+1`);
      expect(csv).toContain(`"'\r=2+2"`);
      expect(csv).toContain(',42,10,');
      expect(csv).toContain(',safe-prof,gpt-4o-mini,');
    });
  });

  describe('3. Bounded audio buffering in tts-audio.ts and voice-turn.ts', () => {
    it('enforces MAX_TTS_AUDIO_BYTES in streamRawAudioResponse and WAV/PCM & MP3 frame-chunker branches of streamTtsResponseToChunks', async () => {
      // 3a. streamRawAudioResponse
      const mp3Chunk = buildValidMp3FrameChunk(1024 * 1024);
      let rawSent = 0;
      let rawCancelled = false;
      const hugeRaw = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(mp3Chunk);
          rawSent += mp3Chunk.length;
          if (rawSent > MAX_TTS_AUDIO_BYTES + 2 * 1024 * 1024) controller.close();
        },
        cancel() {
          rawCancelled = true;
        },
      });
      await expect(async () => {
        for await (const _c of streamRawAudioResponse(
          new Response(hugeRaw, { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
        )) {
          // drain
        }
      }).rejects.toThrow(/exceeds maximum size/i);
      expect(rawCancelled).toBe(true);

      // 3b. streamTtsResponseToChunks MP3 frame-chunker branch (transcodeCompressedToPcm: false)
      let mp3Sent = 0;
      const hugeMp3 = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(mp3Chunk);
          mp3Sent += mp3Chunk.length;
          if (mp3Sent > MAX_TTS_AUDIO_BYTES + 2 * 1024 * 1024) controller.close();
        },
      });
      await expect(async () => {
        for await (const _c of streamTtsResponseToChunks(
          new Response(hugeMp3, { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
          { transcodeCompressedToPcm: false },
        )) {
          // drain
        }
      }).rejects.toThrow(/exceeds maximum size/i);

      // 3c. streamTtsResponseToChunks WAV/PCM branch
      const wavHeader = buildWavHeader(MAX_TTS_AUDIO_BYTES + 2 * 1024 * 1024, 24_000);
      const pcmBlock = Buffer.alloc(1024 * 1024, 0x01);
      let pcmSent = 0;
      const hugeWav = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pcmSent === 0) {
            controller.enqueue(wavHeader);
            pcmSent += wavHeader.length;
            return;
          }
          controller.enqueue(pcmBlock);
          pcmSent += pcmBlock.length;
          if (pcmSent > MAX_TTS_AUDIO_BYTES + 2 * 1024 * 1024) controller.close();
        },
      });
      await expect(async () => {
        for await (const _c of streamTtsResponseToChunks(
          new Response(hugeWav, { status: 200, headers: { 'content-type': 'audio/wav' } }),
        )) {
          // drain
        }
      }).rejects.toThrow(/exceeds maximum size/i);
    });

    it('voice-turn.ts stops buffering replay chunks once > MAX_TURN_REPLAY_AUDIO_BYTES while letting streaming playback complete cleanly', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w43-vturn-'));
      const db = new HostDatabase(dir);
      cleanups.push(() => {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      });

      const now = Date.now();
      db.insertUser({
        id: 'u-vt',
        username: 'uvt',
        displayName: 'UVT',
        role: 'admin',
        passwordHash: 'hash',
        avatarDataUrl: null,
        createdAtMs: now,
        updatedAtMs: now,
      });
      db.insertAgent({
        id: 'a-vt',
        ownerUserId: 'u-vt',
        name: 'VT Bot',
        title: '',
        description: '',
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

      // Configure local TTS endpoint intercepted by fetchImpl (returns 17 MiB WAV per request -> > 16 MiB turn replay ceiling, < 32 MiB MAX_TTS_AUDIO_BYTES)
      fs.writeFileSync(
        path.join(dir, 'voice.json'),
        JSON.stringify({
          enabled: true,
          tts: {
            enabled: true,
            provider: 'openai',
            endpoint: 'http://127.0.0.1:9999/v1/audio/speech',
            apiKey: 'k',
            model: 'tts-1',
          },
        }),
      );

      const largePcmSize = MAX_TURN_REPLAY_AUDIO_BYTES + 1024 * 1024; // 17 MiB
      const wavHeader = buildWavHeader(largePcmSize, 24_000);
      const pcmChunk = new Uint8Array(1024 * 1024);
      const fakeFetch = (async () => {
        let sent = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent === 0) {
              controller.enqueue(wavHeader);
              sent += wavHeader.length;
              return;
            }
            const rem = largePcmSize - (sent - wavHeader.length);
            if (rem <= 0) {
              controller.close();
              return;
            }
            const slice = rem >= pcmChunk.length ? pcmChunk : new Uint8Array(rem);
            controller.enqueue(slice);
            sent += slice.length;
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'audio/wav' } });
      }) as typeof fetch;

      const cacheTurnAudio = vi.fn(() => true);
      const cacheTurnWav = vi.fn(() => true);
      const processor = createVoiceTurnProcessor({
        db,
        fetchImpl: fakeFetch,
        cacheTurnAudio,
        cacheTurnWav,
      });

      const session: PendingVoiceSession = {
        secret: 'sec-vt',
        callId: 'call-vt',
        agentId: 'a-vt',
        userId: 'u-vt',
        deviceId: 'dev-vt',
        audioProcessing: 'native-aec-v1',
        voice: normalizeVoicePreference(undefined),
        expiresAtMs: Date.now() + 60_000,
      };
      const activeCall: ActiveAgentCall = {
        callId: 'call-vt',
        agentId: 'a-vt',
        userId: 'u-vt',
        startedAt: Date.now(),
        ws: new MockSocket() as unknown as WebSocket,
        voice: session.voice,
      };

      // 3d. processVoiceTurn streams all audio deltas & completes without caching oversized replay
      const turnEvents: Array<{ type: string; payload?: Record<string, unknown> }> = [];
      const turnRecords: VoiceCallTurnRecord[] = [];
      await processor.processVoiceTurn(
        session,
        activeCall,
        (type, payload) => turnEvents.push({ type, payload }),
        'item-vt-1',
        'Hello there',
        null,
        turnRecords,
      );
      expect(turnEvents.some((e) => e.type === 'response.audio.delta')).toBe(true);
      expect(turnEvents.some((e) => e.type === 'response.done' && (e.payload?.response as { status?: string })?.status === 'completed')).toBe(true);
      expect(cacheTurnWav).not.toHaveBeenCalled();
      expect(cacheTurnAudio).not.toHaveBeenCalled();
      expect(turnRecords.at(-1)?.hasCachedAudio).toBe(false);

      // 3e. speakSystemNotice also completes streaming cleanly without caching oversized replay
      const noticeEvents: Array<{ type: string; payload?: Record<string, unknown> }> = [];
      const noticeRecords: VoiceCallTurnRecord[] = [];
      const noticeRes = await processor.speakSystemNotice(
        session,
        activeCall,
        (type, payload) => noticeEvents.push({ type, payload }),
        'System notice test',
        noticeRecords,
      );
      expect(noticeRes?.emittedAudio).toBe(true);
      expect(noticeEvents.some((e) => e.type === 'response.audio.delta')).toBe(true);
      expect(noticeEvents.some((e) => e.type === 'response.done' && (e.payload?.response as { status?: string })?.status === 'completed')).toBe(true);
      expect(cacheTurnWav).not.toHaveBeenCalled();
      expect(cacheTurnAudio).not.toHaveBeenCalled();
      expect(noticeRecords.at(-1)?.hasCachedAudio).toBe(false);

      // 3f. Small turn <= 16 MiB DOES cache replay audio normally
      const smallWavHeader = buildWavHeader(4800, 24_000);
      const smallPcm = Buffer.alloc(4800, 0x02);
      const smallFetch = (async () =>
        new Response(Buffer.concat([smallWavHeader, smallPcm]), {
          status: 200,
          headers: { 'content-type': 'audio/wav' },
        })) as typeof fetch;
      const smallProcessor = createVoiceTurnProcessor({
        db,
        fetchImpl: smallFetch,
        cacheTurnAudio,
        cacheTurnWav,
      });
      const smallRecords: VoiceCallTurnRecord[] = [];
      await smallProcessor.processVoiceTurn(
        session,
        activeCall,
        () => {},
        'item-vt-small',
        'Short',
        null,
        smallRecords,
      );
      expect(cacheTurnWav).toHaveBeenCalledTimes(1);
      expect(smallRecords.at(-1)?.hasCachedAudio).toBe(true);
    });
  });

  describe('4. Admin backup export redacts settings & backup restore sets webhook owner_user_id', () => {
    it('redacts credential fields inside settings when includeCredentials=false and populates owner_user_id on webhook restore', async () => {
      const { server, admin, cookie } = await startServer();

      // Store host settings containing credentials alongside normal preferences
      server.db.setHostSettings(admin.id, 'admin', {
        theme: 'dark',
        apiKey: 'sk-settings-secret-123',
        relayToken: 'tok-settings-secret-456',
        nestedService: {
          endpoint: 'https://api.example.com',
          clientSecret: 'nested-secret-789',
          headers: {
            Authorization: 'Bearer hdr-secret-000',
            'X-Custom': 'public-header',
          },
        },
      });

      // Export with includeCredentials=0
      const redactedRes = await fetch(`${server.url}/admin/api/backup/export?includeCredentials=0`, {
        headers: { Cookie: cookie },
      });
      expect(redactedRes.status).toBe(200);
      const redactedText = await redactedRes.text();
      expect(redactedText).not.toContain('sk-settings-secret-123');
      expect(redactedText).not.toContain('tok-settings-secret-456');
      expect(redactedText).not.toContain('nested-secret-789');
      expect(redactedText).not.toContain('hdr-secret-000');

      const redactedJson = JSON.parse(redactedText) as {
        sections: { settings: Record<string, unknown> };
      };
      expect(redactedJson.sections.settings.theme).toBe('dark');
      const nested = redactedJson.sections.settings.nestedService as Record<string, unknown>;
      expect(nested.endpoint).toBe('https://api.example.com');
      expect((nested.headers as Record<string, unknown>)['X-Custom']).toBe('public-header');

      // Export with includeCredentials=1 still includes settings credentials
      const fullRes = await fetch(`${server.url}/admin/api/backup/export?includeCredentials=1`, {
        headers: { Cookie: cookie },
      });
      expect(fullRes.status).toBe(200);
      const fullJson = (await fullRes.json()) as {
        sections: { settings: Record<string, unknown> };
      };
      expect(fullJson.sections.settings.apiKey).toBe('sk-settings-secret-123');

      // Restore webhook via /admin/api/backup/restore and verify owner_user_id = admin.id
      const restoreRes = await fetch(`${server.url}/admin/api/backup/restore`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-rokbot-csrf': '1',
          Cookie: cookie,
        },
        body: JSON.stringify({
          sections: {
            webhooks: [
              {
                id: 'wh-restored-owner-check',
                name: 'Restored Hook',
                targetUrl: 'https://hooks.example.com/notify',
                enabled: true,
              },
            ],
          },
        }),
      });
      expect(restoreRes.status).toBe(200);
      const restoreBody = (await restoreRes.json()) as { ok: boolean; restored: { webhooks: number } };
      expect(restoreBody.ok).toBe(true);
      expect(restoreBody.restored.webhooks).toBe(1);

      const whRow = server.db.db
        .prepare('SELECT id, owner_user_id, name FROM webhooks WHERE id = ?')
        .get('wh-restored-owner-check') as { id: string; owner_user_id: string | null; name: string } | undefined;
      expect(whRow).toBeDefined();
      expect(whRow?.owner_user_id).toBe(admin.id);
      expect(whRow?.name).toBe('Restored Hook');
    });
  });
});
