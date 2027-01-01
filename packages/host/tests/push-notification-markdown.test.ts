import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PushDispatcher } from '../src/notifications/push.js';
import type { HostDatabase } from '../src/storage/db.js';

describe('PushDispatcher notification Markdown stripping', () => {
  it('strips Markdown for APNs and FCM while preserving Markdown for UnifiedPush (Android client renders spans)', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const sentBodies: Array<{ url: string; body: string }> = [];

    const mockFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      sentBodies.push({ url: String(url), body: String(init?.body ?? '') });
      return new Response('{}', { status: 200 });
    });

    const dispatcher = new PushDispatcher({} as HostDatabase, mockFetch as never, async () => [
      { address: '93.184.216.34', family: 4 },
    ]);

    const markdownBody = '### **构建完成**\n- 状态：`OK`\n- [详情](https://example.com/123';

    await dispatcher.dispatchToDeviceConfig(
      { provider: 'apns', deviceToken: 'apns-tok-1', keyId: 'K1', teamId: 'T1', privateKey: pem },
      { title: 'Build Bot', body: markdownBody },
    );
    await dispatcher.dispatchToDeviceConfig(
      { provider: 'fcm', deviceToken: 'fcm-tok-1', projectId: 'proj-1', accessToken: 'tok-1' },
      { title: 'Build Bot', body: markdownBody },
    );
    await dispatcher.dispatchToDeviceConfig(
      { provider: 'unifiedpush', endpoint: 'https://example.com/up' },
      { title: 'Build Bot', body: markdownBody, agentId: 'bot-1', notificationId: 'n-1' },
    );

    expect(sentBodies).toHaveLength(3);
    const apnsPayload = JSON.parse(sentBodies[0]!.body) as { aps: { alert: { body: string } } };
    expect(apnsPayload.aps.alert.body).toBe('构建完成 状态：OK 详情');

    const fcmPayload = JSON.parse(sentBodies[1]!.body) as { message: { notification: { body: string } } };
    expect(fcmPayload.message.notification.body).toBe('构建完成 状态：OK 详情');

    const upPayload = JSON.parse(sentBodies[2]!.body) as { body: string };
    expect(upPayload.body).toBe(markdownBody);
  });
});
