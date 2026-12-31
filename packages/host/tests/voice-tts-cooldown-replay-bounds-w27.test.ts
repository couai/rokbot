import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import {
  clearTtsStreamFormatCache,
  synthesizeSpeechRawStreamFromConfig,
  synthesizeSpeechStreamFromConfig,
} from '../src/server/external-services/tts.js';
import type { ActiveAgentCall, PendingVoiceSession } from '../src/server/voice-call-types.js';
import { MAX_QUEUED_VOICE_TURNS, startVoiceSession } from '../src/server/voice-session.js';
import { normalizeVoicePreference } from '../src/server/voice-synthesis.js';
import { pipeLiveAudioBufferToResponse } from '../src/server/voice/live-audio-stream.js';
import { VoiceReplay } from '../src/server/voice/replay.js';
import { AudioStreamTicketStore } from '../src/server/voice/stream-tickets.js';
import { VoiceSockets } from '../src/server/voice/websocket.js';
import { HostDatabase } from '../src/storage/db.js';

function buildMp3Buffer(frameCount = 4): Buffer {
  const frame = Buffer.alloc(417, 0x2a);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x00;
  return Buffer.concat(Array.from({ length: frameCount }, () => frame));
}

async function startHttpServer(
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

class MockSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];

  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }

  ping(): void {}

  terminate(): void {
    this.close();
  }
}

describe('Wave 27B: Streaming TTS cooldown/timeout cap, replay stream 0-byte guard, and voice WS queue bounds', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    clearTtsStreamFormatCache();
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('synthesizeSpeechRawStreamFromConfig caps primary timeout at 10s when fallback exists, cools failed primary before first byte, and routes next sentence directly to fallback', async () => {
    clearTtsStreamFormatCache();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w27-raw-tts-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    let primaryHits = 0;
    let fallbackHits = 0;
    const mp3 = buildMp3Buffer(6);
    const hungResponses: http.ServerResponse[] = [];

    const srv = await startHttpServer((req, res) => {
      if (req.url === '/primary-stall') {
        primaryHits += 1;
        hungResponses.push(res);
        // Intentionally never respond so AbortSignal.timeout(10_000) fires
        return;
      }
      if (req.url === '/primary-after-byte') {
        primaryHits += 1;
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        res.write(mp3.subarray(0, 417));
        // Destroy socket mid-stream after first byte
        setTimeout(() => res.destroy(new Error('mid-stream reset')), 15);
        return;
      }
      fallbackHits += 1;
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(mp3);
    });
    cleanups.push(async () => {
      for (const r of hungResponses) r.destroy();
      await srv.close();
    });

    fs.writeFileSync(
      path.join(dataDir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: {
          enabled: true,
          provider: 'openai',
          endpoint: `${srv.url}/primary-stall`,
          apiKey: 'k',
          model: 'tts-1',
          timeoutMs: 60_000,
        },
        ttsFallbacks: [
          {
            enabled: true,
            provider: 'openai',
            endpoint: `${srv.url}/fallback`,
            apiKey: 'k',
            model: 'tts-1',
            timeoutMs: 60_000,
          },
        ],
      }),
    );

    const seenTimeoutArgs: number[] = [];
    const origTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      seenTimeoutArgs.push(ms);
      // Speed up the capped 10s primary timeout to 80ms while keeping assertion on exact 10_000 arg
      return origTimeout(ms === 10_000 ? 80 : ms);
    });

    const chunks1: Buffer[] = [];
    for await (const ch of synthesizeSpeechRawStreamFromConfig(dataDir, { text: 'Sentence one' })) {
      chunks1.push(ch.data);
    }
    expect(Buffer.concat(chunks1)).toEqual(mp3);
    expect(primaryHits).toBe(1);
    expect(fallbackHits).toBe(1);
    // Primary capped at 10_000ms, last healthy fallback kept at configured 60_000ms
    expect(seenTimeoutArgs).toEqual([10_000, 60_000]);

    // Second sentence: primary is in cooldown, so it routes directly to fallback without hitting primary
    seenTimeoutArgs.length = 0;
    const chunks2: Buffer[] = [];
    for await (const ch of synthesizeSpeechRawStreamFromConfig(dataDir, { text: 'Sentence two' })) {
      chunks2.push(ch.data);
    }
    expect(Buffer.concat(chunks2)).toEqual(mp3);
    expect(primaryHits).toBe(1);
    expect(fallbackHits).toBe(2);
    // Promoted fallback is the sole healthy candidate so its 60_000ms timeout is NOT shortened
    expect(seenTimeoutArgs).toEqual([60_000]);

    // Mid-stream failure AFTER first byte must NOT cool down primary
    clearTtsStreamFormatCache();
    primaryHits = 0;
    fallbackHits = 0;
    fs.writeFileSync(
      path.join(dataDir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: {
          enabled: true,
          provider: 'openai',
          endpoint: `${srv.url}/primary-after-byte`,
          apiKey: 'k',
          model: 'tts-1',
          timeoutMs: 60_000,
        },
        ttsFallbacks: [
          {
            enabled: true,
            provider: 'openai',
            endpoint: `${srv.url}/fallback`,
            apiKey: 'k',
            model: 'tts-1',
            timeoutMs: 60_000,
          },
        ],
      }),
    );

    const onMidErr = vi.fn();
    let midThrew = false;
    try {
      for await (const _ch of synthesizeSpeechRawStreamFromConfig(dataDir, {
        text: 'Mid stream fail',
        onError: onMidErr,
      })) {
        // consume first chunk
      }
    } catch {
      midThrew = true;
    }
    expect(midThrew).toBe(true);
    expect(onMidErr).toHaveBeenCalled();
    expect(fallbackHits).toBe(0);

    // Primary should NOT be in cooldown after post-first-byte failure
    try {
      for await (const _ch of synthesizeSpeechRawStreamFromConfig(dataDir, { text: 'Retry primary' })) {
        // consume
      }
    } catch {
      // expected mid-stream error again
    }
    expect(primaryHits).toBe(2);
  });

  it('synthesizeSpeechStreamFromConfig caps primary timeout at 10s, cools 503 primary, skips on next sentence, and keeps cooled primary as last-resort fallback', async () => {
    clearTtsStreamFormatCache();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w27-stream-tts-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    let primaryHits = 0;
    let fallbackHits = 0;
    let failFallback = false;
    let primaryHealthy = false;
    const mp3 = buildMp3Buffer(6);

    const srv = await startHttpServer((req, res) => {
      if (req.url === '/primary') {
        primaryHits += 1;
        if (!primaryHealthy) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end('{"error":"upstream overloaded"}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        res.end(mp3);
        return;
      }
      fallbackHits += 1;
      if (failFallback) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end('{"error":"fallback down"}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(mp3);
    });
    cleanups.push(() => srv.close());

    fs.writeFileSync(
      path.join(dataDir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: {
          enabled: true,
          provider: 'openai',
          endpoint: `${srv.url}/primary`,
          apiKey: 'k',
          model: 'tts-1',
          timeoutMs: 60_000,
        },
        ttsFallbacks: [
          {
            enabled: true,
            provider: 'openai',
            endpoint: `${srv.url}/fallback`,
            apiKey: 'k',
            model: 'tts-1',
            timeoutMs: 60_000,
          },
        ],
      }),
    );

    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');

    // Sentence 1: primary 503 -> capped at 10_000 -> fails over to fallback (60_000) and cools primary
    const s1Chunks: Buffer[] = [];
    for await (const ch of synthesizeSpeechStreamFromConfig(dataDir, { text: 'First streaming sentence' })) {
      s1Chunks.push(ch.data);
    }
    expect(s1Chunks.length).toBeGreaterThan(0);
    expect(primaryHits).toBe(1);
    expect(fallbackHits).toBe(1);
    expect(timeoutSpy.mock.calls.map((c) => c[0])).toEqual([10_000, 60_000]);

    // Sentence 2: primary is cooled -> goes directly to fallback (uncapped 60_000)
    timeoutSpy.mockClear();
    const s2Chunks: Buffer[] = [];
    for await (const ch of synthesizeSpeechStreamFromConfig(dataDir, { text: 'Second streaming sentence' })) {
      s2Chunks.push(ch.data);
    }
    expect(s2Chunks.length).toBeGreaterThan(0);
    expect(primaryHits).toBe(1);
    expect(fallbackHits).toBe(2);
    expect(timeoutSpy.mock.calls.map((c) => c[0])).toEqual([60_000]);

    // Sentence 3: fallback starts failing while primary has recovered -> cooled primary still serves as last-resort fallback (not bricked!)
    failFallback = true;
    primaryHealthy = true;
    timeoutSpy.mockClear();
    const s3Chunks: Buffer[] = [];
    for await (const ch of synthesizeSpeechStreamFromConfig(dataDir, { text: 'Last resort recovery' })) {
      s3Chunks.push(ch.data);
    }
    expect(s3Chunks.length).toBeGreaterThan(0);
    expect(primaryHits).toBe(2);
    // Fallback tried first (60_000 since it was sole healthy), then cooled primary retried with 10_000 cap
    expect(timeoutSpy.mock.calls.map((c) => c[0])).toEqual([60_000, 10_000]);
  });

  it('AudioStreamTicketStore.createReplayStream never completes with 0-byte 200 OK when configured TTS fails before first byte', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w27-replay-zero-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());
    const replay = new VoiceReplay(db);
    const store = new AudioStreamTicketStore();
    cleanups.push(() => store.closeAll());

    fs.writeFileSync(
      path.join(dir, 'voice.json'),
      JSON.stringify({
        enabled: true,
        tts: {
          enabled: true,
          provider: 'openai',
          endpoint: 'https://tts-broken.example.test/v1/audio/speech',
          apiKey: 'k',
          model: 'tts-1',
        },
      }),
    );

    const failingFetch = vi.fn(async () => new Response('upstream error', { status: 503 }));
    const ticketRes = store.createReplayStream({
      agentId: 'main',
      speaker: 'assistant',
      text: 'Replay failure should not return 0-byte 200',
      replay,
      db,
      fetchImpl: failingFetch as unknown as typeof fetch,
    });

    const ticket = decodeURIComponent(ticketRes.streamUrl.split('ticket=')[1]!);
    const srv = await startHttpServer(async (req, res) => {
      const entry = store.get(ticket);
      if (!entry || entry.kind !== 'live') {
        res.writeHead(404);
        res.end();
        return;
      }
      await pipeLiveAudioBufferToResponse(req, res, entry.buffer, { fileName: 'replay.mp3' });
    });
    cleanups.push(() => srv.close());

    const httpRes = await fetch(`${srv.url}${ticketRes.streamUrl}`);
    expect(httpRes.status).toBe(502);
    expect(httpRes.headers.get('cache-control')).toBe('no-store');
    const body = (await httpRes.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain('503');
    // Must not cache any empty audio entry
    expect(replay.resolveCachedTurnAudioFile('main', 'assistant', 'Replay failure should not return 0-byte 200')).toBeNull();

    // Unconfigured demo fallback still yields non-empty audio (200 OK WAV)
    const dirUnconf = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w27-replay-demo-'));
    cleanups.push(() => fs.rmSync(dirUnconf, { recursive: true, force: true }));
    const dbUnconf = new HostDatabase(dirUnconf);
    cleanups.push(() => dbUnconf.close());
    const replayUnconf = new VoiceReplay(dbUnconf);
    const demoTicketRes = store.createReplayStream({
      agentId: 'main',
      speaker: 'assistant',
      text: 'Demo fallback check',
      replay: replayUnconf,
      db: dbUnconf,
    });
    const demoTicket = decodeURIComponent(demoTicketRes.streamUrl.split('ticket=')[1]!);
    const demoEntry = store.get(demoTicket);
    expect(demoEntry?.kind).toBe('live');
    if (demoEntry?.kind === 'live') {
      await vi.waitFor(() => {
        expect(demoEntry.buffer.done).toBe(true);
      });
      expect(demoEntry.buffer.error).toBeNull();
      expect(demoEntry.buffer.totalBytes).toBeGreaterThan(44);
    }
  });

  it('voice-session.ts rejects queued turns with queue_full once pendingQueuedResponses reaches MAX_QUEUED_VOICE_TURNS', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w27-ws-queue-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());

    const now = Date.now();
    db.insertUser({
      id: 'u1',
      username: 'u1',
      displayName: 'User 1',
      role: 'admin',
      passwordHash: 'hash',
      avatarDataUrl: null,
      createdAtMs: now,
      updatedAtMs: now,
    });
    db.insertAgent({
      id: 'a1',
      ownerUserId: 'u1',
      name: 'Agent 1',
      title: 'Agent 1',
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

    const pending = new Map<string, PendingVoiceSession>();
    const activeByAgent = new Map<string, ActiveAgentCall>();
    const sockets = new VoiceSockets(pending, activeByAgent);
    cleanups.push(() => sockets.closeAll());

    const session: PendingVoiceSession = {
      secret: 'sec-queue',
      callId: 'call-queue-1',
      agentId: 'a1',
      userId: 'u1',
      deviceId: 'dev-q',
      audioProcessing: 'native-aec-v1',
      voice: normalizeVoicePreference(undefined),
      expiresAtMs: Date.now() + 60_000,
    };

    const ws = new MockSocket();
    const activeCall = sockets.register(ws as unknown as WebSocket, session, 'dev-q');

    let releaseFirstTurn!: () => void;
    const firstTurnGate = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve;
    });
    let processedTurns = 0;

    startVoiceSession(session, activeCall, {
      db,
      kernel: {
        isDemoLlmMode: () => true,
        interruptAgentRun: vi.fn(() => ({ accepted: true as const })),
        createVoiceScreenTimeline: () => ({
          ingestFrame: vi.fn(),
          clear: vi.fn(),
          hasHistory: () => false,
          dispose: vi.fn(),
        }),
      } as never,
      processVoiceTurn: vi.fn(async () => {
        processedTurns += 1;
        if (processedTurns === 1) {
          await firstTurnGate;
        }
      }),
      speakSystemNotice: vi.fn(async () => null),
      transfer: vi.fn(),
      onClose: () => {
        sockets.unregister('dev-q', session.agentId, session.callId, ws as unknown as WebSocket);
      },
    });

    // Turn 1 starts executing and blocks on firstTurnGate
    ws.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'conversation.item.create', item: { id: 'turn-active', role: 'user', text: 'turn 1' } })),
    );
    await vi.waitFor(() => {
      expect(processedTurns).toBe(1);
    });

    // Enqueue MAX_QUEUED_VOICE_TURNS (8) turns while turn 1 is blocked
    for (let i = 1; i <= MAX_QUEUED_VOICE_TURNS; i += 1) {
      ws.emit(
        'message',
        Buffer.from(JSON.stringify({ type: 'conversation.item.create', item: { id: `q-${i}`, role: 'user', text: `queued ${i}` } })),
      );
    }
    expect(ws.sent.filter((e) => e.type === 'error')).toHaveLength(0);

    // 9th queued turn (conversation.item.create) must be rejected with queue_full
    ws.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'conversation.item.create', item: { id: 'q-overflow-1', role: 'user', text: 'overflow' } })),
    );
    // Subsequent input_audio_buffer.commit while queue is still full must also reject with queue_full
    ws.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'input_audio_buffer.commit', item_id: 'q-overflow-2', text: 'commit overflow' })),
    );

    const queueErrors = ws.sent.filter(
      (e) => e.type === 'error' && (e.error as { code?: string } | undefined)?.code === 'queue_full',
    );
    expect(queueErrors).toHaveLength(2);

    // Release active turn and let queue drain -> new turns are accepted again
    releaseFirstTurn();
    await vi.waitFor(() => {
      expect(processedTurns).toBe(1 + MAX_QUEUED_VOICE_TURNS);
    });

    ws.emit(
      'message',
      Buffer.from(JSON.stringify({ type: 'conversation.item.create', item: { id: 'post-drain', role: 'user', text: 'after drain' } })),
    );
    await vi.waitFor(() => {
      expect(processedTurns).toBe(2 + MAX_QUEUED_VOICE_TURNS);
    });
    expect(
      ws.sent.filter((e) => e.type === 'error' && (e.error as { code?: string } | undefined)?.code === 'queue_full'),
    ).toHaveLength(2);
  });
});
