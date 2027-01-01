import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { VoiceReply } from '../src/kernel/voice-bridge/reply.js';
import { VoiceResponse } from '../src/server/voice-playback.js';
import { createVoiceTurnProcessor } from '../src/server/voice-turn.js';
import { VoiceGateway } from '../src/server/voice.js';
import { VAD_FRAME_BYTES } from '../src/server/voice-vad.js';
import type { ActiveAgentCall, PendingVoiceSession, VoiceCallTurnRecord } from '../src/server/voice-call-types.js';
import { HostDatabase } from '../src/storage/db.js';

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

function makePcmFrames(frameCount: number, amplitudeInt16 = 2000): Buffer {
  const frame = Buffer.alloc(VAD_FRAME_BYTES);
  for (let i = 0; i < VAD_FRAME_BYTES / 2; i += 1) {
    frame.writeInt16LE(amplitudeInt16, i * 2);
  }
  return Buffer.concat(Array.from({ length: frameCount }, () => frame));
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

describe('voice call bugfixes (Bugs 1 & 3)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('Bug 1: ignores empty STT transcript silently without stt_unavailable, while preserving stt_unavailable for real failures and unconfigured STT', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-bug1-'));
    const db = new HostDatabase(dir);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const { userId, agentId } = seedUserAndAgent(db, 'u-b1', 'a-b1', 'Nova');

    const streamVoiceTurn = vi.fn(async () => ({ ok: true, text: 'should not be called' }));
    let sttResponseFactory: () => Promise<Response> = async () => Response.json({ text: '' });

    const processor = createVoiceTurnProcessor({
      db,
      kernel: {
        isDemoLlmMode: () => false,
        streamVoiceTurn,
      } as never,
      fetchImpl: (async () => sttResponseFactory()) as never,
      cacheTurnAudio: () => true,
      cacheTurnWav: () => true,
    });

    const session: PendingVoiceSession = {
      secret: 'sec-b1',
      callId: 'call-b1',
      agentId,
      userId,
      deviceId: 'dev-b1',
      audioProcessing: 'native-aec-v1',
      voice: { voiceId: 'nova', speed: 1 },
      expiresAtMs: Date.now() + 60_000,
    };
    const activeCall: ActiveAgentCall = {
      callId: 'call-b1',
      agentId,
      userId,
      startedAt: Date.now(),
      ws: new FakeWs() as never,
      voice: { voiceId: 'nova', speed: 1 },
    };

    // Case A: STT unconfigured (no speech.json) -> stt_unavailable saying "STT provider is unconfigured"
    const eventsUnconf: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const respUnconf = new VoiceResponse();
    let activeUnconf: VoiceResponse | null | undefined;
    await processor.processVoiceTurn(
      session,
      activeCall,
      (type, payload = {}) => eventsUnconf.push({ type, payload }),
      'item-unconf',
      '',
      makePcmFrames(2),
      [],
      (r) => { activeUnconf = r; },
      undefined,
      respUnconf,
    );
    expect(eventsUnconf.some((e) => e.type === 'error' && e.payload.code === 'stt_unavailable')).toBe(true);
    expect(eventsUnconf.find((e) => e.type === 'error')?.payload.message).toBe('STT provider is unconfigured');
    expect(respUnconf.completed).toBe(true);
    expect(respUnconf.drained).toBe(true);
    expect(activeUnconf).toBeNull();

    // Configure STT endpoint
    fs.writeFileSync(
      path.join(dir, 'speech.json'),
      JSON.stringify({
        enabled: true,
        provider: 'openai',
        model: 'whisper-1',
        endpoint: 'http://127.0.0.1/v1/audio/transcriptions',
        apiKey: 'sk-test',
      }),
    );

    // Case B: STT returns 200 { text: '' } (40ms silence/noise) -> NO stt_unavailable error, NO LLM turn
    sttResponseFactory = async () => Response.json({ text: '   ' });
    const eventsEmpty: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const turnsEmpty: VoiceCallTurnRecord[] = [];
    const respEmpty = new VoiceResponse();
    let activeEmpty: VoiceResponse | null | undefined;
    await processor.processVoiceTurn(
      session,
      activeCall,
      (type, payload = {}) => eventsEmpty.push({ type, payload }),
      'item-empty',
      '',
      makePcmFrames(2),
      turnsEmpty,
      (r) => { activeEmpty = r; },
      undefined,
      respEmpty,
    );
    expect(eventsEmpty.some((e) => e.type === 'error')).toBe(false);
    expect(eventsEmpty.some((e) => e.type === 'response.cancelled')).toBe(true);
    expect(streamVoiceTurn).not.toHaveBeenCalled();
    expect(turnsEmpty).toHaveLength(0);
    expect(respEmpty.completed).toBe(true);
    expect(respEmpty.drained).toBe(true);
    expect(activeEmpty).toBeNull();

    // Case C: Real STT provider HTTP 502 error -> emits stt_unavailable with real error detail (NOT "provider is unconfigured")
    sttResponseFactory = async () => new Response('Bad Gateway', { status: 502 });
    const eventsFail: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const respFail = new VoiceResponse();
    await processor.processVoiceTurn(
      session,
      activeCall,
      (type, payload = {}) => eventsFail.push({ type, payload }),
      'item-fail',
      '',
      makePcmFrames(2),
      [],
      undefined,
      undefined,
      respFail,
    );
    const errEvt = eventsFail.find((e) => e.type === 'error');
    expect(errEvt?.payload.code).toBe('stt_unavailable');
    expect(String(errEvt?.payload.message)).toContain('Speech transcription failed:');
    expect(String(errEvt?.payload.message)).not.toContain('unconfigured');
    expect(streamVoiceTurn).not.toHaveBeenCalled();
  });

  it('Bug 3: interrupted turn text and late deltas never leak into the next turn, and VoiceReply.finish aborts cleanly', async () => {
    // 1. VoiceReply.finish must never return ok: true when signal is aborted
    const reply = new VoiceReply();
    reply.textAccum = '已达到本轮步数上限，先汇报目前的确认结果';
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const finishedAborted = reply.finish({
      agentId: 'a-b3',
      userId: 'u-b3',
      userText: 'hi',
      onTextDelta: () => {},
      signal: abortCtrl.signal,
    });
    expect(finishedAborted).toEqual({ text: '', ok: false, errorCode: 'aborted' });

    // 2. Multi-turn WS cancellation fencing: turn 1 interrupted mid-stream + late deltas -> turn 2 stays clean
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-bug3-'));
    const db = new HostDatabase(dir);
    const bus = new EventBus(db);
    cleanups.push(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const { userId, agentId } = seedUserAndAgent(db, 'u-b3', 'a-b3', 'Nova');

    let releaseTurn1LateDelta!: () => void;
    const turn1Gate = new Promise<void>((r) => {
      releaseTurn1LateDelta = r;
    });
    const streamVoiceTurn = vi.fn(
      async (
        _agentId: string,
        _userId: string,
        userText: string,
        onDelta: (d: string) => void,
        signal?: AbortSignal,
      ) => {
        if (userText === 'turn-one') {
          onDelta('已达到本轮步数上限，先汇报目前的确认结果。');
          await turn1Gate;
          // Simulate misbehaving provider emitting another delta after abort
          onDelta('残留尾巴文本');
          return { ok: !signal?.aborted, text: '已达到本轮步数上限，先汇报目前的确认结果。残留尾巴文本' };
        }
        onDelta('新一轮完整回答。');
        return { ok: true, text: '新一轮完整回答。' };
      },
    );

    const voice = new VoiceGateway(db, bus, {
      isDemoLlmMode: () => false,
      streamVoiceTurn,
    } as never);
    cleanups.push(() => voice.closeAll());

    const mint = voice.createSession({ agentId, userId, deviceId: 'dev-b3', origin: 'http://127.0.0.1' });
    const ws = connectMockWs(voice, mint.clientSecret, 'dev-b3');
    const send = (msg: Record<string, unknown>) => ws.emit('message', Buffer.from(JSON.stringify(msg)));

    send({ type: 'session.update', session: { vadEnabled: false } });
    send({
      type: 'conversation.item.create',
      item: { id: 't-1', role: 'user', content: [{ type: 'input_text', text: 'turn-one' }] },
    });

    await vi.waitFor(() =>
      expect(
        ws.sent.some((e) => e.type === 'response.audio_transcript.delta' && e.delta === '已达到本轮步数上限，先汇报目前的确认结果。'),
      ).toBe(true),
    );

    // Interrupt turn 1 and immediately send turn 2
    send({ type: 'response.cancel' });
    send({
      type: 'conversation.item.create',
      item: { id: 't-2', role: 'user', content: [{ type: 'input_text', text: 'turn-two' }] },
    });

    await vi.waitFor(() =>
      expect(
        ws.sent.some((e) => e.type === 'response.audio_transcript.done' && e.transcript === '新一轮完整回答。'),
      ).toBe(true),
    );

    // Unblock late turn-1 delta after turn-2 finished
    releaseTurn1LateDelta();
    await new Promise((r) => setTimeout(r, 40));

    const doneTranscripts = ws.sent
      .filter((e) => e.type === 'response.audio_transcript.done')
      .map((e) => String(e.transcript));
    expect(doneTranscripts).toEqual(['新一轮完整回答。']);
    expect(JSON.stringify(ws.sent)).not.toContain('残留尾巴文本');

    ws.close();
    const record = voice.getLatestCallRecord(agentId)!;
    const assistantTexts = record.turns.filter((t) => t.speaker === 'assistant').map((t) => t.text);
    expect(assistantTexts).toEqual([
      '已达到本轮步数上限，先汇报目前的确认结果。 [interrupted]',
      '新一轮完整回答。',
    ]);
    expect(assistantTexts[1]).not.toContain('已达到本轮步数上限');
  });
});
