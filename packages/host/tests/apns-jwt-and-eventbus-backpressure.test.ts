import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { LiveActivityThrottler } from '../src/notifications/live-activity.js';
import { PushDispatcher } from '../src/notifications/push.js';
import { HostDatabase } from '../src/storage/db.js';
import type { FetchLike } from '../src/kernel/providers/types.js';

function createFakeSseResponse(opts?: { writableLength?: number; throwOnWrite?: boolean }) {
  const emitter = new EventEmitter();
  const chunks: string[] = [];

  const res = Object.assign(emitter, {
    writableEnded: false,
    destroyed: false,
    writableLength: opts?.writableLength ?? 0,
    setWritableLength(n: number) {
      res.writableLength = n;
    },
    setTimeout() {},
    writeHead() {},
    write(chunk: string) {
      if (opts?.throwOnWrite) throw new Error('EPIPE');
      chunks.push(String(chunk));
      return true;
    },
    destroy() {
      res.destroyed = true;
      return res;
    },
    end() {
      res.writableEnded = true;
      return res;
    },
    chunks,
  });

  return res as unknown as ServerResponse & {
    chunks: string[];
    setWritableLength: (n: number) => void;
  };
}

describe('APNs JWT caching/headers, LiveActivityThrottler bounds, and EventBus SSE backpressure/replay', () => {
  const dirs: string[] = [];
  const dbs: HostDatabase[] = [];
  const buses: EventBus[] = [];

  afterEach(() => {
    for (const b of buses.splice(0)) b.closeAll();
    for (const d of dbs.splice(0)) d.close();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-p1-l-'));
    dirs.push(dir);
    const db = new HostDatabase(dir);
    dbs.push(db);
    return db;
  }

  it('caches APNs JWT for 45 minutes across alert & Live Activity pushes, sends apns-push-type: alert, and unifies default topic to dev.rokbot.app', async () => {
    const db = makeDb();
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    let nowMs = 1_700_000_000_000;
    const capturedHeaders: Array<Record<string, string>> = [];
    const fetchMock: FetchLike = async (_url, init) => {
      capturedHeaders.push({ ...(init?.headers as Record<string, string>) });
      return new Response('{}', { status: 200 });
    };

    const prevBundle = process.env.ROKBOT_APNS_BUNDLE_ID;
    delete process.env.ROKBOT_APNS_BUNDLE_ID;
    try {
      const dispatcher = new PushDispatcher(db, fetchMock, undefined, () => nowMs);
      const alertCfg = {
        provider: 'apns',
        deviceToken: 'tok-alert-1',
        keyId: 'KEY1234567',
        teamId: 'TEAM123456',
        privateKey: pem,
      };

      const r1 = await dispatcher.dispatchToDeviceConfig(alertCfg, { title: 'Hi', body: 'Msg 1' });
      expect(r1.delivered).toBe(true);

      // 5 minutes later: must reuse identical cached JWT (preventing Apple 429 TooManyProviderTokenUpdates)
      nowMs += 5 * 60_000;
      const r2 = await dispatcher.dispatchApnsLiveActivity(
        { token: 'tok-la-1', keyId: 'KEY1234567', teamId: 'TEAM123456', privateKey: pem },
        {
          event: 'update',
          snapshot: {
            activityId: 'act-1',
            agentId: 'main',
            botName: 'Bot',
            phase: 'running',
            summary: 'Working',
            updatedAtMs: nowMs,
          },
        },
      );
      expect(r2.delivered).toBe(true);

      // 50 minutes after initial issue: must refresh JWT with a new iat
      nowMs += 45 * 60_000;
      const r3 = await dispatcher.dispatchToDeviceConfig(alertCfg, {
        title: 'Hi 2',
        body: 'Msg 2',
        priority: 'normal',
      });
      expect(r3.delivered).toBe(true);

      expect(capturedHeaders).toHaveLength(3);
      expect(capturedHeaders[0]!['apns-push-type']).toBe('alert');
      expect(capturedHeaders[0]!['apns-topic']).toBe('dev.rokbot.app');
      expect(capturedHeaders[0]!['apns-priority']).toBe('10');
      expect(capturedHeaders[1]!['apns-push-type']).toBe('liveactivity');
      expect(capturedHeaders[1]!['apns-topic']).toBe('dev.rokbot.app.push-type.liveactivity');
      expect(capturedHeaders[0]!.authorization).toBe(capturedHeaders[1]!.authorization);
      expect(capturedHeaders[2]!.authorization).not.toBe(capturedHeaders[0]!.authorization);
      expect(capturedHeaders[2]!['apns-priority']).toBe('5');
    } finally {
      if (prevBundle !== undefined) process.env.ROKBOT_APNS_BUNDLE_ID = prevBundle;
    }
  });

  it('evicts stale and excess entries in LiveActivityThrottler', () => {
    const throttler = new LiveActivityThrottler(2500, 3, 10_000);
    const makeSnap = (id: string, ts: number) => ({
      activityId: id,
      agentId: 'main',
      botName: 'Bot',
      phase: 'running' as const,
      summary: 'Working',
      updatedAtMs: ts,
    });

    throttler.shouldSend(makeSnap('a1', 1000), 1000);
    throttler.shouldSend(makeSnap('a2', 2000), 2000);
    throttler.shouldSend(makeSnap('a3', 3000), 3000);
    throttler.shouldSend(makeSnap('a4', 4000), 4000);
    expect(throttler.size).toBe(3);

    // Advance beyond TTL: stale entries are pruned
    throttler.shouldSend(makeSnap('a5', 20_000), 20_000);
    expect(throttler.size).toBe(1);
  });

  it('enforces SSE backpressure and cleans up timers/sockets on failed notification, plugin, and settings streams', () => {
    const db = makeDb();
    const bus = new EventBus(db, { keepaliveMs: 60_000 });
    buses.push(bus);

    const stalledNotif = createFakeSseResponse({ writableLength: 5 * 1024 * 1024 });
    bus.subscribeNotifications({
      res: stalledNotif,
      userId: 'u1',
      deviceId: 'd1',
      foreground: true,
    });
    bus.publishNotification('u1', {
      id: 'n1',
      type: 'reply',
      agentId: 'main',
      title: 'T',
      body: 'B',
      createdAt: new Date().toISOString(),
      deepLink: '/chat/main',
    });
    expect(stalledNotif.destroyed).toBe(true);
    expect(stalledNotif.chunks).toHaveLength(0);

    const failingPlugin = createFakeSseResponse({ throwOnWrite: true });
    bus.subscribeSimpleStream('plugins', failingPlugin, 'u1');
    expect(failingPlugin.destroyed).toBe(true);

    const stalledPlugin = createFakeSseResponse({ writableLength: 0 });
    bus.subscribeSimpleStream('plugins', stalledPlugin, 'u1');
    stalledPlugin.setWritableLength(5 * 1024 * 1024);
    bus.publishPluginEvent({ type: 'changed' });
    expect(stalledPlugin.destroyed).toBe(true);

    const stalledSettings = createFakeSseResponse({ writableLength: 0 });
    bus.subscribeSimpleStream('notification-settings', stalledSettings, 'u1');
    stalledSettings.setWritableLength(5 * 1024 * 1024);
    bus.publishNotificationSettingsEvent('u1', { sound: 'none' });
    expect(stalledSettings.destroyed).toBe(true);
  });

  it('replays same-millisecond notifications without dropping entries on Last-Event-ID reconnect', () => {
    const db = makeDb();
    const bus = new EventBus(db, { keepaliveMs: 60_000 });
    buses.push(bus);

    const sameTs = 1_700_000_123_456;
    const iso = new Date(sameTs).toISOString();
    const stmt = db.db.prepare(
      `INSERT INTO notifications (id, user_id, type, agent_id, title, body, created_at_ms, created_at_iso, deep_link)
       VALUES (?, ?, 'reply', 'main', ?, ?, ?, ?, '/chat/main')`,
    );
    stmt.run('notif-1', 'u1', 'First', 'Body 1', sameTs, iso);
    stmt.run('notif-2', 'u1', 'Second', 'Body 2', sameTs, iso);
    stmt.run('notif-3', 'u1', 'Third', 'Body 3', sameTs + 1, iso);

    const res = createFakeSseResponse();
    bus.subscribeNotifications({
      res,
      userId: 'u1',
      deviceId: 'd1',
      foreground: true,
      lastEventId: 'notif-1',
    });

    const combined = res.chunks.join('');
    expect(combined).not.toContain('id: notif-1\n');
    expect(combined).toContain('id: notif-2\n');
    expect(combined).toContain('id: notif-3\n');
  });
});
