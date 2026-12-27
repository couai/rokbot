import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { buildRunLiveActivitySnapshot } from '@rokbot/protocol';
import {
  buildApnsLiveActivityPayload,
  LiveActivityThrottler,
} from '../src/notifications/live-activity.js';
import { PushDispatcher } from '../src/notifications/push.js';
import type { HostDatabase } from '../src/storage/db.js';

describe('host live-activity APNs contract & throttler', () => {
  it('builds start, update, and end APNs liveactivity payloads within 4KB', () => {
    const snapshot = buildRunLiveActivitySnapshot({
      agentId: 'atlas',
      agentName: 'Atlas',
      summary: '执行命令: pnpm test',
      phase: 'tool',
      done: 3,
      total: 5,
      isRunning: true,
      startedAtMs: 1700000000000,
      updatedAtMs: 1700000005000,
    });

    const start = buildApnsLiveActivityPayload({ event: 'start', snapshot, nowSec: 1700000005 });
    expect(start.aps.event).toBe('start');
    expect(start.aps['attributes-type']).toBe('RokBotActivityAttributes');
    expect(start.aps['content-state']).toMatchObject({ shortText: '3/5', phase: 'tool' });

    const end = buildApnsLiveActivityPayload({
      event: 'end',
      snapshot: { ...snapshot, phase: 'done', shortText: '已完成', dismissAfterSec: 60 },
      nowSec: 1700000060,
    });
    expect(end.aps.event).toBe('end');
    expect(end.aps['dismissal-date']).toBe(1700000120);
    expect(Buffer.byteLength(JSON.stringify(end), 'utf8')).toBeLessThan(4096);
  });

  it('throttles routine updates while letting phase changes and approvals pass immediately', () => {
    const throttler = new LiveActivityThrottler(2500);
    const base = buildRunLiveActivitySnapshot({
      agentId: 'atlas',
      agentName: 'Atlas',
      phase: 'tool',
      done: 1,
      total: 5,
      isRunning: true,
      startedAtMs: 1000,
    });

    expect(throttler.shouldSend(base, 1000)).toBe(true);
    expect(throttler.shouldSend({ ...base, progress: { done: 2, total: 5, percent: 40 }, shortText: '2/5' }, 1800)).toBe(false);
    expect(throttler.shouldSend({ ...base, progress: { done: 2, total: 5, percent: 40 }, shortText: '2/5' }, 3600)).toBe(true);
    expect(throttler.shouldSend({ ...base, phase: 'waiting_approval', shortText: '待审批' }, 3700)).toBe(true);
    expect(throttler.shouldSend({ ...base, phase: 'done', shortText: '已完成' }, 3800)).toBe(true);
  });

  it('dispatches APNs liveactivity headers with .push-type.liveactivity topic', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    const dispatcher = new PushDispatcher({} as HostDatabase, fetchMock as never);

    const snapshot = buildRunLiveActivitySnapshot({
      agentId: 'atlas',
      agentName: 'Atlas',
      phase: 'tool',
      done: 2,
      total: 4,
      isRunning: true,
      startedAtMs: 1700000000000,
    });

    const result = await dispatcher.dispatchApnsLiveActivity(
      {
        token: 'deadbeef01',
        topic: 'dev.rokbot.app',
        keyId: 'KEY1234567',
        teamId: '33R6USA42W',
        privateKey: pem,
        sandbox: true,
      },
      { event: 'update', snapshot, nowSec: 1700000010 },
    );

    expect(result).toMatchObject({ provider: 'apns', delivered: true, configured: true, statusCode: 200 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.sandbox.push.apple.com/3/device/deadbeef01');
    const headers = init.headers as Record<string, string>;
    expect(headers['apns-push-type']).toBe('liveactivity');
    expect(headers['apns-topic']).toBe('dev.rokbot.app.push-type.liveactivity');
    expect(headers['apns-priority']).toBe('5');
  });
});
