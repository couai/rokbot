import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { HostDatabase } from '../src/storage/db.js';
import { EventBus } from '../src/events/bus.js';
import { VoiceGateway } from '../src/server/voice.js';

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

describe('Batch 1: Voice live screen vision & task cancellation', () => {
  it('accepts input_image.update frames, triggers multimodal streamVoiceTurn, and handles voice.cancel_task', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-vision-'));
    try {
      const db = new HostDatabase(dir);
      const bus = new EventBus(db);
      const { userId, agentId } = seedUserAndAgent(db, 'u-1', 'a-nova', 'Nova');

      const streamVoiceTurn = vi.fn(async (
        _agentId: string,
        _userId: string,
        _text: string,
        onDelta: (d: string) => void,
      ) => {
        onDelta('I can see your screen.');
        return { text: 'I can see your screen.', ok: true };
      });
      const interruptAgentRun = vi.fn(() => ({ accepted: true as const }));

      const voice = new VoiceGateway(db, bus, {
        isDemoLlmMode: () => false,
        streamVoiceTurn,
        interruptAgentRun,
      } as never);

      const mint = voice.createSession({
        agentId,
        userId,
        deviceId: 'dev-1',
        origin: 'http://127.0.0.1:18990',
      });
      const ws = connectMockWs(voice, mint.clientSecret, 'dev-1');

      const sessionCreated = ws.sent.find((m) => m.type === 'session.created') as {
        session?: { capabilities?: Record<string, boolean> };
      };
      expect(sessionCreated?.session?.capabilities).toEqual({
        offerTransfer: true,
        offerCancelTask: true,
        offerEndCall: true,
        liveScreenVision: true,
      });

      const fakeJpeg = `data:image/jpeg;base64,${Buffer.from('fakejpegdata').toString('base64')}`;
      ws.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'input_image.update',
            image: fakeJpeg,
            note: 'app: "Safari"\nwindow: "Docs"',
            triggerTurn: true,
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 80));

      expect(ws.sent.some((m) => m.type === 'input_image.accepted')).toBe(true);
      expect(streamVoiceTurn).toHaveBeenCalledTimes(1);
      const visionArg = streamVoiceTurn.mock.calls[0]?.[6] as {
        images?: Array<{ mimeType: string; base64: string }>;
        note?: string;
      };
      expect(visionArg?.images).toHaveLength(1);
      expect(visionArg?.images?.[0]?.mimeType).toBe('image/jpeg');
      expect(visionArg?.note).toContain('Safari');

      ws.emit('message', Buffer.from(JSON.stringify({ type: 'voice.cancel_task', reason: 'stop' })));
      expect(interruptAgentRun).toHaveBeenCalledWith(agentId);
      const cancelEvt = ws.sent.find((m) => m.type === 'voice.task_cancelled');
      expect(cancelEvt).toBeTruthy();

      ws.close();
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects malformed input_image.update payloads safely', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-badimg-'));
    try {
      const db = new HostDatabase(dir);
      const bus = new EventBus(db);
      const { userId, agentId } = seedUserAndAgent(db, 'u-2', 'a-atlas', 'Atlas');
      const voice = new VoiceGateway(db, bus);
      const mint = voice.createSession({
        agentId,
        userId,
        deviceId: 'dev-2',
        origin: 'http://127.0.0.1:18990',
      });
      const ws = connectMockWs(voice, mint.clientSecret, 'dev-2');
      ws.emit('message', Buffer.from(JSON.stringify({ type: 'input_image.update', image: 'javascript:alert(1)' })));
      const errEvt = ws.sent.find((m) => m.type === 'error') as { error?: { code?: string } };
      expect(errEvt?.error?.code).toBe('invalid_image');
      ws.close();
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('replaces vision snapshot atomically, clears on input_image.clear, and pulls fresh frame on demand', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-atomic-'));
    try {
      const db = new HostDatabase(dir);
      const bus = new EventBus(db);
      const { userId, agentId } = seedUserAndAgent(db, 'u-3', 'a-echo', 'Echo');

      const seenSnapshots: Array<{ images: string[]; note?: string; seq?: number }> = [];
      const streamVoiceTurn = vi.fn(async (
        _agentId: string,
        _userId: string,
        _text: string,
        onDelta: (d: string) => void,
        _signal?: AbortSignal,
        _priorTurns?: unknown,
        visionCtx?: {
          images?: Array<{ mimeType: string; base64: string }>;
          note?: string;
          seq?: number;
          requestFreshFrame?: (reason: string) => Promise<{
            images?: Array<{ mimeType: string; base64: string }>;
            note?: string;
            seq?: number;
          } | undefined>;
        },
      ) => {
        if (visionCtx?.requestFreshFrame) {
          const fresh = await visionCtx.requestFreshFrame('FRESH_SCREEN_QA');
          if (fresh) {
            seenSnapshots.push({
              images: (fresh.images ?? []).map((i) => i.base64),
              note: fresh.note,
              seq: fresh.seq,
            });
          }
        } else {
          seenSnapshots.push({
            images: (visionCtx?.images ?? []).map((i) => i.base64),
            note: visionCtx?.note,
            seq: visionCtx?.seq,
          });
        }
        onDelta('Updated screen.');
        return { text: 'Updated screen.', ok: true };
      });

      const voice = new VoiceGateway(db, bus, {
        isDemoLlmMode: () => false,
        streamVoiceTurn,
      } as never);

      const mint = voice.createSession({
        agentId,
        userId,
        deviceId: 'dev-3',
        origin: 'http://127.0.0.1:18990',
      });
      const ws = connectMockWs(voice, mint.clientSecret, 'dev-3');

      const imgA = Buffer.from('frame-app-A').toString('base64');
      const imgB = Buffer.from('frame-app-B').toString('base64');
      const imgC = Buffer.from('frame-app-C').toString('base64');

      // Enable screen vision + pull support
      ws.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'session.update',
            session: { screenVisionEnabled: true, screenFramePull: true },
          }),
        ),
      );

      // Frame A with note A
      ws.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'input_image.update',
            image: `data:image/jpeg;base64,${imgA}`,
            note: 'app: "AppA"',
          }),
        ),
      );
      // Frame B WITHOUT note -> must atomically drop Frame A and AppA note
      ws.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'input_image.update',
            image: `data:image/jpeg;base64,${imgB}`,
          }),
        ),
      );

      const accepted = ws.sent.filter((m) => m.type === 'input_image.accepted');
      expect(accepted[accepted.length - 1]?.bufferedCount).toBe(1);
      expect(accepted[accepted.length - 1]?.hasNote).toBe(false);

      // Force Frame B to appear stale so requestFreshFrame triggers voice.request_screen_frame
      vi.useFakeTimers();
      vi.advanceTimersByTime(2_000);

      // Respond to server pull automatically with Frame C
      const origSend = ws.send.bind(ws);
      ws.send = (raw: string) => {
        origSend(raw);
        const parsed = JSON.parse(raw) as { type?: string; requestId?: string };
        if (parsed.type === 'voice.request_screen_frame' && parsed.requestId) {
          queueMicrotask(() => {
            ws.emit(
              'message',
              Buffer.from(
                JSON.stringify({
                  type: 'input_image.update',
                  requestId: parsed.requestId,
                  image: `data:image/jpeg;base64,${imgC}`,
                  note: 'app: "AppC"',
                }),
              ),
            );
          });
        }
      };

      ws.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'conversation.item.create',
            item: { id: 'txt-1', role: 'user', content: [{ type: 'input_text', text: '现在屏幕是什么' }] },
          }),
        ),
      );

      await vi.waitFor(() => {
        expect(streamVoiceTurn).toHaveBeenCalledTimes(1);
      });
      vi.useRealTimers();

      expect(ws.sent.some((m) => m.type === 'voice.request_screen_frame')).toBe(true);
      expect(seenSnapshots).toHaveLength(1);
      expect(seenSnapshots[0]?.images).toEqual([imgC]);
      expect(seenSnapshots[0]?.note).toBe('app: "AppC"');

      // input_image.clear resets buffered snapshot completely
      ws.emit('message', Buffer.from(JSON.stringify({ type: 'input_image.clear' })));
      expect(ws.sent.some((m) => m.type === 'input_image.cleared')).toBe(true);

      // session.update({ screenVisionEnabled: false }) also clears buffered snapshot
      ws.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'input_image.update',
            image: `data:image/jpeg;base64,${imgA}`,
            note: 'app: "AppA"',
          }),
        ),
      );
      ws.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'session.update',
            session: { screenVisionEnabled: false },
          }),
        ),
      );
      ws.emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'conversation.item.create',
            item: { id: 'txt-2', role: 'user', content: [{ type: 'input_text', text: '晚安' }] },
          }),
        ),
      );
      await new Promise((r) => setTimeout(r, 40));
      expect(streamVoiceTurn).toHaveBeenCalledTimes(2);
      expect(streamVoiceTurn.mock.calls[1]?.[6]).toBeUndefined();

      ws.close();
      db.close();
    } finally {
      vi.useRealTimers();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('realtime voice generation fencing', () => {
  it('rejects a late STT result, a cancelled model delta and an obsolete playback event', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-voice-generation-'));
    const db = new HostDatabase(dir);
    const { userId, agentId } = seedUserAndAgent(db, 'u-stt', 'a-stt', 'Nova');
    fs.writeFileSync(path.join(dir, 'speech.json'), JSON.stringify({
      enabled: true, provider: 'openai', model: 'whisper-1', endpoint: 'http://127.0.0.1/audio/transcriptions',
    }));
    fs.writeFileSync(path.join(dir, 'voice.json'), JSON.stringify({
      version: 1, enabled: true, tts: { provider: 'openai', endpoint: 'http://127.0.0.1/audio/speech', model: 'tts-1' },
    }));
    let sttSignal: AbortSignal | undefined;
    let finishStt!: (response: Response) => void;
    const stt = new Promise<Response>((resolve) => { finishStt = resolve; });
    const received: string[] = [];
    let releaseModel!: () => void;
    const hold = new Promise<void>((resolve) => { releaseModel = resolve; });
    const modelSignals: AbortSignal[] = [];
    const voice = new VoiceGateway(db, new EventBus(db), {
      isDemoLlmMode: () => false,
      streamVoiceTurn: async (_agent: string, _owner: string, text: string, delta: (s: string) => void, signal: AbortSignal) => {
        received.push(text);
        modelSignals.push(signal);
        if (text === 'interrupt') {
          await hold;
          delta('late delta');
          return { ok: true, text: 'late delta' };
        }
        delta('next reply');
        return { ok: true, text: 'next reply' };
      },
    } as never, async (url, init) => {
      if (url.includes('transcriptions')) {
        sttSignal = init.signal ?? undefined;
        return stt;
      }
      return new Response(new Uint8Array(4800), { headers: { 'Content-Type': 'audio/pcm' } });
    });
    const mint = voice.createSession({ agentId, userId, deviceId: 'device', origin: 'http://127.0.0.1' });
    const ws = connectMockWs(voice, mint.clientSecret, 'device');
    const send = (msg: Record<string, unknown>) => ws.emit('message', Buffer.from(JSON.stringify(msg)));
    try {
      send({ type: 'session.update', session: { vadEnabled: false } });
      send({ type: 'input_audio_buffer.append', audio: Buffer.alloc(960).toString('base64') });
      send({ type: 'input_audio_buffer.commit' });
      await vi.waitFor(() => expect(sttSignal).toBeDefined());
      send({ type: 'response.cancel' });
      expect(sttSignal!.aborted).toBe(true);
      const sttId = ws.sent.find((evt) => evt.type === 'response.cancelled')!.response_id;
      send({ type: 'input_audio_buffer.commit', text: 'interrupt' });
      await vi.waitFor(() => expect(received).toEqual(['interrupt']));
      const id = ws.sent.find((evt) => evt.type === 'response.output_item.added')!.response_id;
      expect(id).not.toBe(sttId);
      send({ type: 'response.cancel', response_id: sttId });
      send({ type: 'conversation.item.truncate', item_id: 'out-' + sttId, audio_end_ms: 0 });
      send({ type: 'response.playback.done', item_id: 'out-' + sttId });
      expect(modelSignals[0]!.aborted).toBe(false);
      send({ type: 'response.cancel', response_id: id });
      expect(modelSignals[0]!.aborted).toBe(true);
      // Neither old provider cooperates with cancellation until the next response has finished.
      send({ type: 'input_audio_buffer.commit', text: 'next' });
      await vi.waitFor(() => expect(ws.sent.filter((evt) => evt.type === 'response.done')).toHaveLength(1));
      finishStt(Response.json({ text: 'late transcription' }));
      releaseModel();
      await new Promise((resolve) => setImmediate(resolve));
      expect(received).toEqual(['interrupt', 'next']);
      expect(JSON.stringify(ws.sent)).not.toMatch(/late delta|late transcription/);
      const transcript = ws.sent.find((evt) => evt.transcript === 'next')!;
      const audio = ws.sent.find((evt) => evt.type === 'response.audio.delta')!;
      expect(audio.response_id).toEqual(transcript.response_id);
      expect(audio.item_id).toBe('out-' + transcript.response_id);
      expect(audio.response_id).not.toBe(id);
      send({ type: 'response.cancel' });
      send({ type: 'conversation.item.truncate', item_id: audio.item_id, content_index: 0, audio_end_ms: 50 });
      ws.close();
      const receipt = voice.getLatestCallRecord(agentId)!;
      expect(receipt.turns.map((t) => t.text)).toEqual(['interrupt', '[interrupted]', 'next', 'next reply']);
      expect(receipt.turns.at(-1)?.modelFacingText).toBe('next [interrupted]');
    } finally {
      if (ws.readyState === 1) ws.close();
      voice.closeAll();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
