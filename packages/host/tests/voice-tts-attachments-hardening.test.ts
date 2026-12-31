import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { HostHttpClient } from '@rokbot/protocol';
import { EventBus } from '../src/events/bus.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { serveRangeFile } from '../src/server/attachments.js';
import { streamRawAudioResponse, streamTtsResponseToChunks } from '../src/server/external-services/tts-audio.js';
import { VoiceGateway } from '../src/server/voice.js';
import type { ActiveAgentCall, PendingVoiceSession } from '../src/server/voice-call-types.js';
import { startVoiceSession } from '../src/server/voice-session.js';
import { extractSpeechRoutingText, normalizeVoicePreference, stripMarkdownForSpeech } from '../src/server/voice-synthesis.js';
import { VoiceSockets } from '../src/server/voice/websocket.js';
import { HostDatabase } from '../src/storage/db.js';

class MockSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  autoEmitCloseOnClose = true;

  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState === 3) return;
    this.readyState = 3;
    if (this.autoEmitCloseOnClose) {
      this.emit('close');
    }
  }

  ping(): void {
    // no-op
  }

  terminate(): void {
    this.close(1006, 'terminated');
  }
}

function seedUserAndAgent(db: HostDatabase, userId: string, agentId: string, name: string) {
  const now = Date.now();
  if (!db.getUserById(userId)) {
    db.insertUser({
      id: userId,
      username: `user-${userId}`,
      displayName: `User ${userId}`,
      role: 'admin',
      passwordHash: 'hash',
      avatarDataUrl: null,
      createdAtMs: now,
      updatedAtMs: now,
    });
  }
  if (!db.getAgentRecord(agentId)) {
    db.insertAgent({
      id: agentId,
      ownerUserId: userId,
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
}

function createTwoStageStream(
  firstChunk: Buffer,
  secondChunk: Buffer,
): { stream: ReadableStream<Uint8Array>; releaseSecond: () => void } {
  let releaseSecond!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(firstChunk));
      void gate.then(() => {
        try {
          controller.enqueue(new Uint8Array(secondChunk));
          controller.close();
        } catch {
          // ignore if canceled
        }
      });
    },
  });
  return { stream, releaseSecond };
}

describe('Voice, TTS streaming, and CJK attachment hardening', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  describe('1. Voice WebSocket displacement & session lifecycle', () => {
    it('displaces both existingDeviceCall and existingAgentCall, deduped by ws instance, even when device slot lost agent slot', () => {
      const pending = new Map<string, PendingVoiceSession>();
      const activeByAgent = new Map<string, ActiveAgentCall>();
      const sockets = new VoiceSockets(pending, activeByAgent);

      const mkSession = (callId: string, agentId: string, deviceId: string): PendingVoiceSession => ({
        secret: `sec-${callId}`,
        callId,
        agentId,
        userId: 'u1',
        deviceId,
        audioProcessing: 'native-aec-v1',
        voice: normalizeVoicePreference(undefined),
        expiresAtMs: Date.now() + 60_000,
      });

      // Case A: Same ws occupies both deviceKey and agentId -> deduped (1 onDisplaced, 1 close)
      const wsSame = new MockSocket();
      const callSame = sockets.register(wsSame as unknown as WebSocket, mkSession('c-same', 'a1', 'dev1'), 'dev1');
      const sameDisplaced = vi.fn();
      callSame.onDisplaced = sameDisplaced;

      const wsReplacement = new MockSocket();
      sockets.register(wsReplacement as unknown as WebSocket, mkSession('c-next', 'a1', 'dev1'), 'dev1');
      expect(sameDisplaced).toHaveBeenCalledTimes(1);
      expect(wsSame.closeCalls).toHaveLength(1);
      expect(wsSame.closeCalls[0]?.code).toBe(1012);

      // Case B: Distinct sockets in deviceKey (dev2 -> a1) vs agentId (dev4 -> a2), plus stale agent slot
      const wsDevOld = new MockSocket();
      wsDevOld.autoEmitCloseOnClose = false;
      const callDevOld = sockets.register(wsDevOld as unknown as WebSocket, mkSession('c-dev-old', 'a1', 'dev2'), 'dev2');
      const devOldDisplaced = vi.fn();
      callDevOld.onDisplaced = devOldDisplaced;

      const wsAgentOld = new MockSocket();
      wsAgentOld.autoEmitCloseOnClose = false;
      const callAgentOld = sockets.register(wsAgentOld as unknown as WebSocket, mkSession('c-ag-old', 'a2', 'dev4'), 'dev4');
      const agentOldDisplaced = vi.fn();
      callAgentOld.onDisplaced = agentOldDisplaced;

      // Simulate activeCallsByAgent no longer referencing wsDevOld before dev2 reconnects to a2
      activeByAgent.delete('a1');

      // Now dev2 reconnects to a2 -> must displace BOTH wsDevOld (deviceKey=dev2) AND wsAgentOld (agentId=a2)
      const wsNew = new MockSocket();
      sockets.register(wsNew as unknown as WebSocket, mkSession('c-final', 'a2', 'dev2'), 'dev2');

      expect(devOldDisplaced).toHaveBeenCalledTimes(1);
      expect(wsDevOld.closeCalls).toHaveLength(1);
      expect(wsDevOld.closeCalls[0]?.code).toBe(1012);

      expect(agentOldDisplaced).toHaveBeenCalledTimes(1);
      expect(wsAgentOld.closeCalls).toHaveLength(1);
      expect(wsAgentOld.closeCalls[0]?.code).toBe(1000);

      sockets.closeAll();
    });

    it('keeps haltActiveSession vs onClose idempotent across same-callId reconnect so timeline archive is not double-disposed, and drops late control frames', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-halt-'));
      cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

      const db = new HostDatabase(dir);
      cleanups.push(() => db.close());
      seedUserAndAgent(db, 'u1', 'a1', 'Alpha');
      seedUserAndAgent(db, 'u1', 'a2', 'Beta');

      const archiveDir = path.join(dir, 'timeline-archive-same-call');
      let timelineInstances = 0;
      const disposeSpy = vi.fn(() => {
        fs.rmSync(archiveDir, { recursive: true, force: true });
      });

      const fakeKernel = {
        isDemoLlmMode: () => true,
        interruptAgentRun: vi.fn(() => ({ accepted: true as const })),
        createVoiceScreenTimeline: () => {
          timelineInstances += 1;
          fs.mkdirSync(archiveDir, { recursive: true });
          fs.writeFileSync(path.join(archiveDir, `frame-${timelineInstances}.jpg`), 'img');
          return {
            ingestFrame: vi.fn(),
            clear: vi.fn(),
            hasHistory: () => true,
            dispose: disposeSpy,
          };
        },
      };

      const pending = new Map<string, PendingVoiceSession>();
      const activeByAgent = new Map<string, ActiveAgentCall>();
      const sockets = new VoiceSockets(pending, activeByAgent);
      cleanups.push(() => sockets.closeAll());

      const sharedCallId = 'vcall-shared-id';
      const mkSession = (): PendingVoiceSession => ({
        secret: `sec-${Math.random()}`,
        callId: sharedCallId,
        agentId: 'a1',
        userId: 'u1',
        deviceId: 'dev-1',
        audioProcessing: 'native-aec-v1',
        voice: normalizeVoicePreference(undefined),
        expiresAtMs: Date.now() + 60_000,
      });

      const ws1 = new MockSocket();
      ws1.autoEmitCloseOnClose = false; // Simulate delayed async close on old socket
      const s1 = mkSession();
      const c1 = sockets.register(ws1 as unknown as WebSocket, s1, 'dev-1');
      const onClose1 = vi.fn(() => {
        sockets.unregister('dev-1', s1.agentId, sharedCallId, ws1 as unknown as WebSocket);
      });
      const transfer1 = vi.fn();
      startVoiceSession(s1, c1, {
        db,
        kernel: fakeKernel as never,
        processVoiceTurn: vi.fn(async () => undefined),
        speakSystemNotice: vi.fn(async () => null),
        transfer: transfer1,
        onClose: onClose1,
      });

      expect(disposeSpy).toHaveBeenCalledTimes(0);
      expect(fs.existsSync(path.join(archiveDir, 'frame-1.jpg'))).toBe(true);

      // Reconnect with SAME callId on ws2 (displaces ws1 synchronously, before ws1 emits close)
      const ws2 = new MockSocket();
      const s2 = mkSession();
      const c2 = sockets.register(ws2 as unknown as WebSocket, s2, 'dev-1');
      const onClose2 = vi.fn(() => {
        sockets.unregister('dev-1', s2.agentId, sharedCallId, ws2 as unknown as WebSocket);
      });
      startVoiceSession(s2, c2, {
        db,
        kernel: fakeKernel as never,
        processVoiceTurn: vi.fn(async () => undefined),
        speakSystemNotice: vi.fn(async () => null),
        transfer: vi.fn(),
        onClose: onClose2,
      });

      // ws1's dispose ran once during displacement (before ws2 created frame-2.jpg); ws2's frame-2.jpg exists!
      expect(disposeSpy).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(path.join(archiveDir, 'frame-2.jpg'))).toBe(true);

      // Late control frames on displaced ws1 MUST be dropped
      const sentBeforeLate = ws1.sent.length;
      ws1.emit('message', Buffer.from(JSON.stringify({ type: 'voice.cancel_task', reason: 'late' })));
      ws1.emit('message', Buffer.from(JSON.stringify({ type: 'input_image.clear' })));
      ws1.emit('message', Buffer.from(JSON.stringify({ type: 'voice.transfer', toAgentId: 'a2' })));
      ws1.emit('message', Buffer.from(JSON.stringify({ type: 'session.update', session: { voice: 'nova' } })));
      expect(fakeKernel.interruptAgentRun).not.toHaveBeenCalled();
      expect(transfer1).not.toHaveBeenCalled();
      expect(ws1.sent.length).toBe(sentBeforeLate);

      // Now ws1's delayed 'close' event finally fires -> must NOT double-dispose archiveDir (ws2's frame-2.jpg intact!)
      ws1.emit('close');
      expect(onClose1).toHaveBeenCalledTimes(1);
      expect(disposeSpy).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(path.join(archiveDir, 'frame-2.jpg'))).toBe(true);
      expect(activeByAgent.get('a1')?.ws).toBe(ws2);
      expect(sockets.unregister('dev-1', 'a1', sharedCallId, ws1 as unknown as WebSocket)).toBe(false);

      // Also verify VoiceGateway end-to-end does not write duplicate receipts when delayed close fires after transfer
      const bus = new EventBus(db);
      const gw = new VoiceGateway(db, bus, fakeKernel as never);
      cleanups.push(() => gw.closeAll());
      const mint1 = gw.createSession({ agentId: 'a1', userId: 'u1', deviceId: 'dev-gw', origin: 'http://127.0.0.1' });
      const pendingGw = (gw as unknown as { pending: Map<string, PendingVoiceSession> }).pending;
      const onConn = (gw as unknown as {
        onConnected: (ws: unknown, s: PendingVoiceSession, dk: string, p: string) => void;
      }).onConnected.bind(gw);

      const ps1 = pendingGw.get(mint1.clientSecret)!;
      pendingGw.delete(mint1.clientSecret);
      const gws1 = new MockSocket();
      gws1.autoEmitCloseOnClose = false;
      onConn(gws1, ps1, 'dev-gw', 'xai');

      // Reconnect with same callId via pending session clone
      const ps2: PendingVoiceSession = { ...ps1, secret: 'sec-2' };
      const gws2 = new MockSocket();
      onConn(gws2, ps2, 'dev-gw', 'xai');
      gw.transferActiveCall({
        callId: ps1.callId,
        userId: 'u1',
        fromAgentId: 'a1',
        toAgentId: 'a2',
      });

      // Delayed close of gws1 must NOT write a duplicate receipt or close active transferred call
      gws1.emit('close');
      expect(gw.getCallForAgent('a2').active).toBe(true);
      expect(gw.getLatestCallRecord('a1')).toBeNull();
    });
  });

  describe('2. Voice speech normalization', () => {
    it('handles smart-quotes and em-dashes before @mentions without breaking valid URLs or handles', () => {
      expect(extractSpeechRoutingText('请看‘https://example.com’然后联系@Beta。')).toBe('请看‘’然后联系@Beta。');
      expect(extractSpeechRoutingText('请看‘https://example.com’then @Beta')).toBe('请看‘’then @Beta');
      expect(extractSpeechRoutingText('请看‘https://example.com/a’then @Beta')).toBe('请看‘’then @Beta');
      expect(extractSpeechRoutingText('详情 https://example.com—@Beta 请确认')).toBe('详情 —@Beta 请确认');
      expect(extractSpeechRoutingText('详情 https://example.com/doc—@Beta 请确认')).toBe('详情 —@Beta 请确认');
      expect(extractSpeechRoutingText('详情 https://example.com/doc—联系@Beta 请确认')).toBe('详情 —联系@Beta 请确认');
      expect(extractSpeechRoutingText('详情 https://example.com—__@Beta__ 请确认')).toBe('详情 —@Beta 请确认');

      // Valid URLs & handles remain intact
      expect(extractSpeechRoutingText('See https://host/项目—发布/@Beta done')).toBe('See done');
      expect(extractSpeechRoutingText("https://example.com/O'Reilly/@QABot,__@QA_ 请复核__")).toBe(',@QA_ 请复核');
      expect(extractSpeechRoutingText('https://x.test/O’Reilly/@Beta')).toBe('');
    });

    it('validates extensionless markdown link destination + optional title and preserves prose links', () => {
      expect(stripMarkdownForSpeech('[Step 1](install dependencies first) then reboot')).toBe(
        '[Step 1](install dependencies first) then reboot',
      );
      expect(stripMarkdownForSpeech('[Step 1](click "here") now')).toBe('[Step 1](click "here") now');
      expect(stripMarkdownForSpeech('[Step 1](install (a) (b)) now')).toBe('[Step 1](install (a) (b)) now');
      expect(extractSpeechRoutingText('[A](notice @Beta for approval)')).toBe('[A](notice @Beta for approval)');

      // Valid extensionless doc destinations + optional title still strip cleanly
      expect(extractSpeechRoutingText('Check [x](README (cc @Beta)) done')).toBe('Check x done');
      expect(stripMarkdownForSpeech('See [guide](install "setup guide") now')).toBe('See guide now');
      expect(extractSpeechRoutingText('See [r5](<docs> "title) @Beta") now')).toBe('See r5 now');
    });

    it('runs in linear time on pathological unmatched [x](< and trailing paren/quote inputs', () => {
      const inputs = [
        '[x](<'.repeat(10_000),
        '[x](<'.repeat(8_000) + '>' + ' '.repeat(8_000) + 'foo)',
        '[x](<'.repeat(6_000) + ' "q"' + ')'.repeat(6_000),
        '[x](<'.repeat(6_000) + ')'.repeat(6_000),
        '[x](<'.repeat(6_000) + '>)',
      ];
      const t0 = Date.now();
      for (const sample of inputs) {
        expect(stripMarkdownForSpeech(sample).length).toBeGreaterThan(0);
      }
      expect(Date.now() - t0).toBeLessThan(150);
    });
  });

  describe('3. TTS streaming & fatal UTF-8 error decoding', () => {
    it('does not mistake valid literal U+FFFD in JSON errors for binary PCM (even split across chunks)', async () => {
      const jsonBytes = Buffer.from('{"error":"upstream \uFFFD decode note"}', 'utf8');
      const fffdIdx = jsonBytes.indexOf(Buffer.from([0xef, 0xbf, 0xbd]));
      expect(fffdIdx).toBeGreaterThan(12);
      // Split right inside the 3-byte UTF-8 U+FFFD sequence
      const part1 = jsonBytes.subarray(0, fffdIdx + 2);
      const part2 = jsonBytes.subarray(fffdIdx + 2);

      const { stream, releaseSecond } = createTwoStageStream(part1, part2);
      const resp = new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'audio/pcm' },
      });

      const gen = streamTtsResponseToChunks(resp);
      const firstRead = gen.next();
      // Give microtasks a chance; firstRead must stay pending until part2 arrives & fails as JSON error
      await new Promise((r) => setTimeout(r, 20));
      releaseSecond();
      await expect(firstRead).rejects.toThrow(/JSON error payload/i);

      // Same check for streamRawAudioResponse
      const pairRaw = createTwoStageStream(part1, part2);
      const respRaw = new Response(pairRaw.stream, {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
      const rawGen = streamRawAudioResponse(respRaw);
      const rawPromise = rawGen.next();
      pairRaw.releaseSecond();
      await expect(rawPromise).rejects.toThrow(/JSON error payload/i);
    });

    it('yields binary PCM starting with {, [, or < on the first chunk while stream close is delayed', async () => {
      for (const prefixByte of [0x7b /* { */, 0x5b /* [ */, 0x3c /* < */]) {
        // Test both immediate invalid UTF-8 and invalid UTF-8 after >512 ASCII-like bytes
        const variants = [
          Buffer.concat([Buffer.from([prefixByte, 0x20, 0x80, 0xff]), Buffer.alloc(60, 0x21)]),
          Buffer.concat([Buffer.from([prefixByte]), Buffer.alloc(601, 0x41), Buffer.from([0xfe, 0xff, 0x10, 0x00])]),
        ];

        for (const chunk1 of variants) {
          const chunk2 = Buffer.alloc(64, 0x22);
          const { stream, releaseSecond } = createTwoStageStream(chunk1, chunk2);
          cleanups.push(releaseSecond);

          const resp = new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'audio/pcm' },
          });
          const gen = streamTtsResponseToChunks(resp);
          const first = await Promise.race([
            gen.next(),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error(`Timed out waiting for early yield on 0x${prefixByte.toString(16)}`)), 250),
            ),
          ]);
          expect(first.done).toBe(false);
          expect(first.value?.kind).toBe('pcm');
          expect(first.value?.data.length).toBeGreaterThan(0);

          releaseSecond();
          const rest: Buffer[] = [first.value!.data];
          for await (const c of gen) {
            if (c.kind === 'pcm') rest.push(c.data);
          }
          expect(Buffer.concat(rest).length).toBe(chunk1.length + chunk2.length);
        }
      }
    });
  });

  describe('4. CJK & long filename downloads', () => {
    it('preserves long CJK file_name from DB across GET, HEAD, and Range 206/416 and sanitizes header injection', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cjk-dl-'));
      const server: HostServer = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
      cleanups.push(async () => {
        await server.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });
      server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
      await server.start(false);
      const { token } = server.auth.login({ username: 'admin', password: 'password123', deviceName: 'cjk-test' }, server.url);
      const client = new HostHttpClient({ baseUrl: server.url, token });

      // 110 CJK chars (330 UTF-8 bytes > 255 NAME_MAX on disk, preserved in DB)
      const longCjkName = `${'年度财务分析报告'.repeat(13)}测试.txt`;
      expect(Buffer.byteLength(longCjkName, 'utf8')).toBeGreaterThan(300);
      const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', 'utf8');

      const uploaded = await client.uploadAttachment({
        agentId: 'main',
        filename: longCjkName,
        bytesBase64: payload.toString('base64'),
      });
      const baseUrl = `${server.url}/local/attachments/stream?agentId=main&path=${encodeURIComponent(uploaded.path)}&download=1`;

      // HEAD request
      const headRes = await fetch(baseUrl, { method: 'HEAD', headers: { Authorization: `Bearer ${token}` } });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('content-length')).toBe(String(payload.length));
      const headDisp = headRes.headers.get('content-disposition') ?? '';
      expect(headDisp).toContain('attachment;');
      expect(headDisp).toContain(`filename*=UTF-8''${encodeURIComponent(longCjkName)}`);
      expect(headDisp).toMatch(/filename="[^"]+\.txt"/);

      // Full GET request
      const getRes = await fetch(baseUrl, { headers: { Authorization: `Bearer ${token}` } });
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get('content-disposition')).toBe(headDisp);
      expect(Buffer.from(await getRes.arrayBuffer())).toEqual(payload);

      // Range 206 GET request (chunked partial download)
      const rangeRes = await fetch(baseUrl, {
        headers: { Authorization: `Bearer ${token}`, Range: 'bytes=10-25' },
      });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get('content-range')).toBe(`bytes 10-25/${payload.length}`);
      expect(rangeRes.headers.get('content-disposition')).toBe(headDisp);
      expect(await rangeRes.text()).toBe('ABCDEFGHIJKLMNOP');

      // Range 416 unsatisfiable
      const badRangeRes = await fetch(baseUrl, {
        headers: { Authorization: `Bearer ${token}`, Range: 'bytes=9999-' },
      });
      expect(badRangeRes.status).toBe(416);

      // Direct serveRangeFile header-injection & unpaired-surrogate safety
      const tmpFile = path.join(tmpDir, 'inj.txt');
      fs.writeFileSync(tmpFile, 'hello');
      const headersSent: Record<string, string | number> = {};
      const fakeReq = { method: 'HEAD', headers: {} } as never;
      const fakeRes = {
        headersSent: false,
        writeHead: (_status: number, hdrs: Record<string, string | number>) => {
          Object.assign(headersSent, hdrs);
        },
        end: () => undefined,
        once: () => undefined,
        destroy: () => undefined,
      } as never;
      expect(() =>
        serveRangeFile(fakeReq, fakeRes, {
          absPath: tmpFile,
          size: 5,
          contentType: 'text/plain\r\nX-Evil: 1',
          name: 'evil"\r\nX-Inject: true;\uD800报告(1)!.txt',
          disposition: 'attachment',
        }),
      ).not.toThrow();
      expect(String(headersSent['Content-Type'])).toBe('text/plainX-Evil: 1');
      const cd = String(headersSent['Content-Disposition']);
      expect(cd).not.toMatch(/[\r\n]/);
      expect(cd).toContain("filename*=UTF-8''");
      const extParam = cd.split("filename*=UTF-8''")[1] ?? '';
      expect(extParam).not.toContain('(');
      expect(extParam).not.toContain(')');
      expect(extParam).not.toContain('!');
    });
  });
});
