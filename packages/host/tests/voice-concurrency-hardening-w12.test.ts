import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { HostDatabase } from '../src/storage/db.js';
import { VoiceGateway } from '../src/server/voice.js';
import { AudioStreamTicketStore, LIVE_TICKET_TTL_MS } from '../src/server/voice/stream-tickets.js';
import { createVoiceSession } from '../src/server/voice/sessions.js';
import { IncomingVoiceCalls } from '../src/server/voice/incoming-calls.js';
import { createVoiceTurnProcessor, MAX_IN_MEMORY_CALL_TURNS, appendCallTurns } from '../src/server/voice-turn.js';
import { SAMPLE_RATE } from '../src/server/voice-synthesis.js';
import { VAD_FRAME_BYTES } from '../src/server/voice-vad.js';
import type { ActiveAgentCall, PendingVoiceSession, VoiceCallTurnRecord } from '../src/server/voice-call-types.js';

class FakeWs extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];

  send(raw: string) {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }

  close() {
    this.readyState = 3;
    this.emit('close');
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
  return { userId, agentId };
}

function connectMockWs(gateway: VoiceGateway, clientSecret: string, deviceKey: string): FakeWs {
  const pending = (gateway as unknown as { pending: Map<string, unknown> }).pending;
  const session = pending.get(clientSecret);
  if (!session) throw new Error('missing pending session');
  pending.delete(clientSecret);
  const ws = new FakeWs();
  (gateway as unknown as {
    onConnected: (ws: unknown, session: unknown, deviceKey: string, proto: string) => void;
  }).onConnected(ws, session, deviceKey, 'rokbot-voice-v1');
  return ws;
}

function makePcmFrames(frameCount: number, amplitudeInt16: number): Buffer {
  const frame = Buffer.alloc(VAD_FRAME_BYTES);
  for (let i = 0; i < VAD_FRAME_BYTES / 2; i += 1) {
    frame.writeInt16LE(amplitudeInt16, i * 2);
  }
  return Buffer.concat(Array.from({ length: frameCount }, () => frame));
}

describe('Voice concurrency hardening (w12)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('evicts touched live stream tickets deterministically when LIVE_TICKET_TTL_MS expires and clears timers on delete/close', () => {
    vi.useFakeTimers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w12-tickets-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const store = new AudioStreamTicketStore();
    const speech = store.createSpeechStream({
      text: 'Hello bounded ticket buffer',
      dataDir: dir,
    });
    const ticket = decodeURIComponent(speech.streamUrl.split('ticket=')[1]!);

    // Touching the ticket clears idleTimer, so advancing past idle (20s) must keep it alive
    const entry = store.get(ticket);
    expect(entry).not.toBeNull();
    expect(entry?.kind).toBe('live');
    if (entry?.kind !== 'live') throw new Error('expected live entry');
    expect(entry.touched).toBe(true);
    expect(entry.idleTimer).toBeUndefined();
    expect(entry.ttlTimer).toBeDefined();

    vi.advanceTimersByTime(25_000);
    expect(store.get(ticket)).toBe(entry);
    expect(entry.buffer.abortController.signal.aborted).toBe(false);

    // Advancing to LIVE_TICKET_TTL_MS must abort buffer and delete entry even without another get()
    vi.advanceTimersByTime(LIVE_TICKET_TTL_MS - 25_000);
    expect(entry.buffer.abortController.signal.aborted).toBe(true);
    expect(store.get(ticket)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    // Untouched ticket cleared at idle timeout must also clear its ttlTimer
    const speech2 = store.createSpeechStream({
      text: 'Untouched ticket',
      dataDir: dir,
    });
    const ticket2 = decodeURIComponent(speech2.streamUrl.split('ticket=')[1]!);
    vi.advanceTimersByTime(20_000);
    expect(store.get(ticket2)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    // closeAll() clears remaining ttlTimer & idleTimer immediately
    store.createSpeechStream({ text: 'Closed early', dataDir: dir });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    store.closeAll();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('evicts abandoned pending voice sessions and aborts pregenOpening at expiry without needing another createVoiceSession, and clears timer on consume/delete', () => {
    vi.useFakeTimers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w12-pending-'));
    const db = new HostDatabase(dir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const { userId, agentId } = seedUserAndAgent(db, 'u-pend', 'a-pend', 'PendBot');

    const pending = new Map<string, PendingVoiceSession>();
    const activeCalls = new Map<string, ActiveAgentCall>();
    const incomingCalls = new IncomingVoiceCalls(db, activeCalls, () => ({ ok: true, callId: 'c1', entryId: 'e1', deduplicated: false }));
    const pregenAbort = new AbortController();
    const fakePregen = {
      text: 'Hello caller',
      voiceId: 'nova',
      speed: 1,
      abortController: pregenAbort,
      audioPromise: Promise.resolve({ buffer: Buffer.alloc(1024), contentType: 'audio/mpeg', isFallback: false }),
    };

    const acceptSpy = vi.spyOn(incomingCalls, 'acceptForSession').mockReturnValue({
      callId: 'inc-call-1',
      agentId,
      userId,
      openingLine: 'Hello caller',
      reason: 'checkin',
    } as never);
    const takeSpy = vi.spyOn(incomingCalls, 'takeOpeningPregen').mockReturnValue(fakePregen);

    const created = createVoiceSession(
      {
        agentId,
        userId,
        deviceId: 'dev-1',
        origin: 'http://127.0.0.1:18990',
        incomingCallId: 'inc-call-1',
        voice: { voiceId: 'nova', speed: 1 },
      },
      db,
      pending,
      incomingCalls,
    );
    expect(pending.size).toBe(1);
    expect(pregenAbort.signal.aborted).toBe(false);

    // Advance full 60s TTL without calling createVoiceSession again
    vi.advanceTimersByTime(60_000);
    expect(pending.size).toBe(0);
    expect(pregenAbort.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    // Consuming/deleting from pending must clear its expiry timer immediately
    acceptSpy.mockRestore();
    takeSpy.mockRestore();
    const pregenAbort2 = new AbortController();
    vi.spyOn(incomingCalls, 'acceptForSession').mockReturnValue({
      callId: 'inc-call-2',
      agentId,
      userId,
      openingLine: 'Hi again',
    } as never);
    vi.spyOn(incomingCalls, 'takeOpeningPregen').mockReturnValue({
      text: 'Hi again',
      voiceId: 'nova',
      speed: 1,
      abortController: pregenAbort2,
      audioPromise: Promise.resolve(null),
    });

    const created2 = createVoiceSession(
      {
        agentId,
        userId,
        deviceId: 'dev-1',
        origin: 'http://127.0.0.1:18990',
        incomingCallId: 'inc-call-2',
        voice: { voiceId: 'nova', speed: 1 },
      },
      db,
      pending,
      incomingCalls,
    );
    expect(pending.has(created2.clientSecret)).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    pending.delete(created2.clientSecret);
    expect(vi.getTimerCount()).toBe(0);

    // Even after 60s, the deleted session's pregenAbort2 was not triggered by a stale timer
    vi.advanceTimersByTime(60_000);
    expect(pregenAbort2.signal.aborted).toBe(false);
    expect(created.callId).toBe('inc-call-1');
  });

  it('passes cancelQueued=true on input_audio_buffer.commit so stale queued responses are skipped before newly committed speech', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w12-commit-'));
    const db = new HostDatabase(dir);
    const bus = new EventBus(db);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const { userId, agentId } = seedUserAndAgent(db, 'u-cq', 'a-cq', 'QueueBot');

    let releaseFirst!: () => void;
    const firstTurnGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const seenPrompts: string[] = [];

    const streamVoiceTurn = vi.fn(
      async (
        _agentId: string,
        _userId: string,
        text: string,
        onDelta: (d: string) => void,
        signal?: AbortSignal,
      ) => {
        seenPrompts.push(text);
        if (text === 'first-turn') {
          await firstTurnGate;
          if (signal?.aborted) return { ok: false, text: '' };
        }
        onDelta(`reply:${text}`);
        return { ok: true, text: `reply:${text}` };
      },
    );

    const voice = new VoiceGateway(db, bus, {
      isDemoLlmMode: () => false,
      streamVoiceTurn,
    } as never);
    cleanups.push(() => voice.closeAll());

    const mint = voice.createSession({ agentId, userId, deviceId: 'dev-cq', origin: 'http://127.0.0.1' });
    const ws = connectMockWs(voice, mint.clientSecret, 'dev-cq');
    const send = (msg: Record<string, unknown>) => ws.emit('message', Buffer.from(JSON.stringify(msg)));

    send({ type: 'session.update', session: { vadEnabled: false } });
    send({ type: 'conversation.item.create', item: { id: 't1', role: 'user', content: [{ type: 'input_text', text: 'first-turn' }] } });
    await vi.waitFor(() => expect(seenPrompts).toEqual(['first-turn']));

    // Queue a second response while first-turn is active in flight
    send({ type: 'conversation.item.create', item: { id: 't2', role: 'user', content: [{ type: 'input_text', text: 'stale-queued' }] } });

    // User manually commits new audio + text -> must cancel first-turn AND stale-queued
    send({ type: 'input_audio_buffer.append', audio: makePcmFrames(2, 3000).toString('base64') });
    send({ type: 'input_audio_buffer.commit', item_id: 't3', text: 'fresh-commit' });

    releaseFirst();
    await vi.waitFor(() => expect(seenPrompts).toEqual(['first-turn', 'fresh-commit']));
    await new Promise((r) => setTimeout(r, 30));
    expect(seenPrompts).toEqual(['first-turn', 'fresh-commit']);
    ws.close();
  });

  it('captures turnAgentId at the start of processVoiceTurn and speakSystemNotice so mid-turn voice.transfer cannot attribute/persist to target agent', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w12-transfer-'));
    const db = new HostDatabase(dir);
    const bus = new EventBus(db);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const { userId } = seedUserAndAgent(db, 'u-tr', 'agent-a', 'AgentA');
    seedUserAndAgent(db, 'u-tr', 'agent-b', 'AgentB');

    const cacheTurnAudio = vi.fn(() => true);
    const cacheTurnWav = vi.fn(() => true);
    const updateSpy = vi.spyOn(db, 'updateAgentFields');
    const busSpy = vi.spyOn(bus, 'publish');

    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((r) => {
      releaseTurn = r;
    });
    const streamVoiceTurn = vi.fn(
      async (_agentId: string, _userId: string, _text: string, onDelta: (d: string) => void) => {
        await turnGate;
        onDelta('Finished on AgentA');
        return { ok: true, text: 'Finished on AgentA' };
      },
    );

    const processor = createVoiceTurnProcessor({
      db,
      bus,
      kernel: {
        isDemoLlmMode: () => false,
        streamVoiceTurn,
      } as never,
      cacheTurnAudio,
      cacheTurnWav,
    });

    const session: PendingVoiceSession = {
      secret: 'sec-tr',
      callId: 'call-tr-1',
      agentId: 'agent-a',
      userId,
      deviceId: 'dev-tr',
      audioProcessing: 'native-aec-v1',
      voice: { voiceId: 'nova', speed: 1 },
      expiresAtMs: Date.now() + 60_000,
    };
    const ws = new FakeWs();
    const activeCall: ActiveAgentCall = {
      callId: 'call-tr-1',
      agentId: 'agent-a',
      userId,
      startedAt: Date.now(),
      ws: ws as never,
      voice: { voiceId: 'nova', speed: 1 },
    };
    const callTurns: VoiceCallTurnRecord[] = [];
    const sendEvent = (type: string, payload: Record<string, unknown> = {}) => {
      ws.sent.push({ type, ...payload });
    };

    const turnPromise = processor.processVoiceTurn(
      session,
      activeCall,
      sendEvent,
      'item-tr-1',
      'hello a',
      makePcmFrames(2, 2000),
      callTurns,
    );

    await vi.waitFor(() => expect(streamVoiceTurn).toHaveBeenCalledTimes(1));
    expect(streamVoiceTurn.mock.calls[0]?.[0]).toBe('agent-a');

    // Mutate session.agentId mid-turn (simulating voice.transfer to agent-b)
    session.agentId = 'agent-b';
    activeCall.agentId = 'agent-b';
    releaseTurn();
    await turnPromise;

    // All persistence, caching, and event publishing for that turn must stay pinned to agent-a
    expect(cacheTurnWav.mock.calls.every((c) => c[0] === 'agent-a')).toBe(true);
    expect(cacheTurnAudio.mock.calls.every((c) => c[0] === 'agent-a')).toBe(true);
    expect(updateSpy.mock.calls.some((c) => c[0] === 'agent-a')).toBe(true);
    expect(updateSpy.mock.calls.some((c) => c[0] === 'agent-b')).toBe(false);
    expect(busSpy.mock.calls.some((c) => c[0] === 'agent-upserted' && c[2]?.agentId === 'agent-a')).toBe(true);
    expect(busSpy.mock.calls.some((c) => c[0] === 'agent-upserted' && c[2]?.agentId === 'agent-b')).toBe(false);

    // Also verify speakSystemNotice captures turnAgentId before async pregen awaits
    session.agentId = 'agent-a';
    cacheTurnAudio.mockClear();
    let resolvePregen!: (v: { buffer: Buffer; contentType: string; isFallback: boolean }) => void;
    const pregenPromise = new Promise<{ buffer: Buffer; contentType: string; isFallback: boolean }>((r) => {
      resolvePregen = r;
    });
    const noticePromise = processor.speakSystemNotice(
      session,
      activeCall,
      sendEvent,
      'Opening notice',
      callTurns,
      undefined,
      undefined,
      {
        text: 'Opening notice',
        voiceId: 'nova',
        speed: 1,
        abortController: new AbortController(),
        audioPromise: pregenPromise,
      },
    );
    session.agentId = 'agent-b';
    resolvePregen({
      buffer: Buffer.from([0x49, 0x44, 0x33, 0x03, 0, 0, 0, 0, 0, 1]),
      contentType: 'audio/mpeg',
      isFallback: false,
    });
    await noticePromise;
    expect(cacheTurnAudio).toHaveBeenCalledTimes(1);
    expect(cacheTurnAudio.mock.calls[0]?.[0]).toBe('agent-a');
  });

  it('guards conversation.item.truncate so drained or already-cancelled items do not trigger barge-in capture or suppress playback.done', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w12-truncate-'));
    const db = new HostDatabase(dir);
    const bus = new EventBus(db);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const { userId, agentId } = seedUserAndAgent(db, 'u-trunc', 'a-trunc', 'TruncBot');

    const sttCapturedLengths: number[] = [];
    fs.writeFileSync(
      path.join(dir, 'speech.json'),
      JSON.stringify({ enabled: true, provider: 'openai', model: 'whisper-1', endpoint: 'http://127.0.0.1/audio/transcriptions' }),
    );
    fs.writeFileSync(
      path.join(dir, 'voice.json'),
      JSON.stringify({ version: 1, enabled: true, tts: { provider: 'openai', endpoint: 'http://127.0.0.1/audio/speech', model: 'tts-1' } }),
    );

    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('transcriptions')) {
        const fd = init?.body as FormData;
        const file = fd.get('file') as Blob;
        const ab = await file.arrayBuffer();
        sttCapturedLengths.push(ab.byteLength - 44);
        return Response.json({ text: 'transcribed' });
      }
      return new Response(new Uint8Array(4800), { headers: { 'Content-Type': 'audio/pcm' } });
    });

    const voice = new VoiceGateway(
      db,
      bus,
      {
        isDemoLlmMode: () => false,
        streamVoiceTurn: async (_a: string, _u: string, _t: string, onDelta: (d: string) => void) => {
          onDelta('Done speaking.');
          return { ok: true, text: 'Done speaking.' };
        },
      } as never,
      mockFetch as never,
    );
    cleanups.push(() => voice.closeAll());

    // Use legacy audioProcessing so postPlaybackCooldownUntilMs (350ms) drops frames unless cleared by beginBargeInAudioCapture
    const mint = voice.createSession({
      agentId,
      userId,
      deviceId: 'dev-trunc',
      audioProcessing: 'legacy',
      origin: 'http://127.0.0.1',
    });
    const ws = connectMockWs(voice, mint.clientSecret, 'dev-trunc');
    const send = (msg: Record<string, unknown>) => ws.emit('message', Buffer.from(JSON.stringify(msg)));

    // Turn 1 completes and drains normally via response.playback.done
    send({ type: 'conversation.item.create', item: { id: 'tr-1', role: 'user', content: [{ type: 'input_text', text: 'turn 1' }] } });
    await vi.waitFor(() => expect(ws.sent.some((e) => e.type === 'response.done')).toBe(true));
    const item1 = String(ws.sent.find((e) => e.type === 'response.output_item.added')?.item && (ws.sent.find((e) => e.type === 'response.output_item.added')?.item as Record<string, unknown>).id);
    send({ type: 'response.playback.done', item_id: item1 });

    // Late truncate on ALREADY DRAINED item must NOT clear postPlaybackCooldownUntilMs or start bargeInCaptureActive
    send({ type: 'conversation.item.truncate', item_id: item1, content_index: 0, audio_end_ms: 100 });
    send({ type: 'input_audio_buffer.append', audio: makePcmFrames(3, 1500).toString('base64') });
    // Commit without text and without speech threshold -> under legacy cooldown, nothing should be captured for STT
    send({ type: 'input_audio_buffer.commit' });
    await new Promise((r) => setTimeout(r, 30));
    expect(sttCapturedLengths).toEqual([]);

    // Turn 2: cancel while VAD disabled (bargeInCaptureActive stays false), then re-enable VAD,
    // then send truncate on ALREADY CANCELLED item2 -> must NOT start bargeInCaptureActive!
    ws.sent.length = 0;
    sttCapturedLengths.length = 0;
    send({ type: 'session.update', session: { vadEnabled: false } });
    send({ type: 'conversation.item.create', item: { id: 'tr-2', role: 'user', content: [{ type: 'input_text', text: 'turn 2' }] } });
    await vi.waitFor(() => expect(ws.sent.some((e) => e.type === 'response.done')).toBe(true));
    const item2 = String((ws.sent.find((e) => e.type === 'response.output_item.added')?.item as Record<string, unknown>).id);
    send({ type: 'response.cancel' });
    send({ type: 'session.update', session: { vadEnabled: true } });
    send({ type: 'conversation.item.truncate', item_id: item2, content_index: 0, audio_end_ms: 10 });
    // Send 30 frames (28,800 bytes) below VAD speech threshold:
    // if bargeInCaptureActive had wrongly started, all 30 frames (28,800B) would be captured;
    // with the guard, only PRE_ROLL_FRAMES (18 * 960 = 17,280B) is retained.
    send({ type: 'input_audio_buffer.append', audio: makePcmFrames(30, 200).toString('base64') });
    send({ type: 'input_audio_buffer.commit' });
    await vi.waitFor(() => expect(sttCapturedLengths).toHaveLength(1));
    expect(sttCapturedLengths[0]).toBe(18 * VAD_FRAME_BYTES);
    ws.close();
  });

  it('caps bargeInCaptureBytes to BARGE_IN_CAPTURE_MAX_MS (<= 192 KiB), passes shallow callTurns snapshots to streamVoiceTurn, and caps in-memory callTurns', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w12-caps-'));
    const db = new HostDatabase(dir);
    const bus = new EventBus(db);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const { userId, agentId } = seedUserAndAgent(db, 'u-cap', 'a-cap', 'CapBot');

    fs.writeFileSync(
      path.join(dir, 'speech.json'),
      JSON.stringify({ enabled: true, provider: 'openai', model: 'whisper-1', endpoint: 'http://127.0.0.1/audio/transcriptions' }),
    );
    fs.writeFileSync(
      path.join(dir, 'voice.json'),
      JSON.stringify({ version: 1, enabled: true, tts: { provider: 'openai', endpoint: 'http://127.0.0.1/audio/speech', model: 'tts-1' } }),
    );

    const sttPcmBytes: number[] = [];
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('transcriptions')) {
        const fd = init?.body as FormData;
        const file = fd.get('file') as Blob;
        const ab = await file.arrayBuffer();
        sttPcmBytes.push(ab.byteLength - 44);
        return Response.json({ text: 'barge in speech' });
      }
      return new Response(new Uint8Array(4800), { headers: { 'Content-Type': 'audio/pcm' } });
    });

    const observedPriorTurnArrays: Array<{ ref: unknown; len: number }> = [];
    const voice = new VoiceGateway(
      db,
      bus,
      {
        isDemoLlmMode: () => false,
        streamVoiceTurn: async (
          _a: string,
          _u: string,
          _t: string,
          onDelta: (d: string) => void,
          _sig: AbortSignal,
          priorCallTurns?: unknown[],
        ) => {
          observedPriorTurnArrays.push({ ref: priorCallTurns, len: priorCallTurns?.length ?? 0 });
          onDelta('Acknowledged.');
          return { ok: true, text: 'Acknowledged.' };
        },
      } as never,
      mockFetch as never,
    );
    cleanups.push(() => voice.closeAll());

    const mint = voice.createSession({ agentId, userId, deviceId: 'dev-cap', origin: 'http://127.0.0.1' });
    const ws = connectMockWs(voice, mint.clientSecret, 'dev-cap');
    const send = (msg: Record<string, unknown>) => ws.emit('message', Buffer.from(JSON.stringify(msg)));

    // Trigger turn 1 so we have an active/latest response to barge-in against
    send({ type: 'conversation.item.create', item: { id: 'c1', role: 'user', content: [{ type: 'input_text', text: 'first' }] } });
    await vi.waitFor(() => expect(ws.sent.some((e) => e.type === 'response.done')).toBe(true));

    // Cancel to enter bargeInCaptureActive, then burst 260 frames (249,600 bytes > 192,000 byte 4s cap)
    // with amplitude 120 (< default VAD speech threshold 0.015 ≈ 491, > trim floor 0.005 ≈ 164? let's use 200 so trailing trim keeps frames)
    send({ type: 'response.cancel' });
    const burst = makePcmFrames(260, 200); // 260 * 960 = 249,600 bytes
    send({ type: 'input_audio_buffer.append', audio: burst.toString('base64') });
    send({ type: 'input_audio_buffer.commit' });

    await vi.waitFor(() => expect(sttPcmBytes).toHaveLength(1));
    const maxExpectedBytes = (4_000 * SAMPLE_RATE * 2) / 1000; // 192,000 bytes <= 192 KiB
    expect(maxExpectedBytes).toBeLessThanOrEqual(192 * 1024);
    expect(sttPcmBytes[0]!).toBeGreaterThan(0);
    expect(sttPcmBytes[0]!).toBeLessThanOrEqual(maxExpectedBytes);

    // Verify streamVoiceTurn received a shallow snapshot (not the live activeCall.liveTurns reference)
    const activeCall = (voice as unknown as { activeCallsByAgent: Map<string, ActiveAgentCall> }).activeCallsByAgent.get(agentId)!;
    expect(observedPriorTurnArrays.length).toBeGreaterThanOrEqual(2);
    for (const obs of observedPriorTurnArrays) {
      expect(obs.ref).not.toBe(activeCall.liveTurns);
    }

    // Verify appendCallTurns caps in-memory callTurns to MAX_IN_MEMORY_CALL_TURNS (200)
    const turns: VoiceCallTurnRecord[] = [];
    for (let i = 0; i < MAX_IN_MEMORY_CALL_TURNS + 35; i += 1) {
      appendCallTurns(turns, {
        speaker: i % 2 === 0 ? 'user' : 'assistant',
        text: `turn-${i}`,
        timestampMs: i,
        hasCachedAudio: false,
      });
    }
    expect(turns).toHaveLength(MAX_IN_MEMORY_CALL_TURNS);
    expect(turns[0]?.text).toBe('turn-35');
    expect(turns.at(-1)?.text).toBe(`turn-${MAX_IN_MEMORY_CALL_TURNS + 34}`);

    ws.close();
  });
});
