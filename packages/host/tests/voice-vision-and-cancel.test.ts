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
});
