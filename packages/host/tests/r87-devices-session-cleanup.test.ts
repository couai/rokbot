import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('r87: real-time online device tracking, re-login dedup & session cleanup', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r87-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
    await server.start(false);

    const loginRes = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
    });
    const adminCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

    const adminJson = async (method: string, route: string, body?: unknown) => {
      const res = await fetch(`${server.url}/admin/api${route}`, {
        method,
        headers: {
          Cookie: adminCookie,
          'x-rokbot-csrf': '1',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    const connectLogin = async (payload: Record<string, unknown>, extraCookie?: string) => {
      const res = await fetch(`${server.url}/connect/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(extraCookie ? { Cookie: extraCookie } : {}),
        },
        body: JSON.stringify({
          username: 'admin',
          password: 'admin-password-123',
          ...payload,
        }),
      });
      const setCookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      return { status: res.status, cookie: setCookie, json: (await res.json()) as { deviceId: string; token: string } };
    };

    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    return { server, adminCookie, adminJson, connectLogin };
  }

  it('tracks live SSE online state, sorts online -> lastSeenAtMs DESC, and reports accurate summary', async () => {
    const ctx = await setupHost();
    const dOnline = await ctx.connectLogin({ deviceName: 'Live Desktop', platform: 'desktop', clientKind: 'mac', clientDeviceId: 'desk-1' });
    const dRecent = await ctx.connectLogin({ deviceName: 'Recent Phone', platform: 'android', clientKind: 'android', clientDeviceId: 'phone-1' });
    const dIdle = await ctx.connectLogin({ deviceName: 'Old Web', platform: 'web', clientKind: 'web', clientDeviceId: 'web-old' });
    const dRevoked = await ctx.connectLogin({ deviceName: 'Revoked Web', platform: 'web', clientKind: 'web', clientDeviceId: 'web-rev' });

    const threeDaysAgo = Date.now() - 3 * 24 * 3600_000;
    const oneHourAgo = Date.now() - 3600_000;
    ctx.server.db.db.prepare('UPDATE devices SET last_seen_at_ms = ? WHERE id = ?').run(threeDaysAgo, dIdle.json.deviceId);
    ctx.server.db.db.prepare('UPDATE devices SET last_seen_at_ms = ? WHERE id = ?').run(oneHourAgo, dRecent.json.deviceId);
    ctx.server.db.revokeDevice(dRevoked.json.deviceId);

    const sseAc = new AbortController();
    const sseRes = await fetch(`${ctx.server.url}/events?channels=agents`, {
      headers: { Authorization: `Bearer ${dOnline.json.token}` },
      signal: sseAc.signal,
    });
    expect(sseRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 80));

    try {
      const list = await ctx.adminJson('GET', '/devices');
      expect(list.status).toBe(200);
      const devices = list.json.devices as Array<{ id: string; online: boolean; sessionState: string }>;
      expect(devices[0]!.id).toBe(dOnline.json.deviceId);
      expect(devices[0]!.online).toBe(true);
      expect(devices[0]!.sessionState).toBe('online');
      expect(devices.find((d) => d.id === dRecent.json.deviceId)?.sessionState).toBe('recent');
      expect(devices.find((d) => d.id === dIdle.json.deviceId)?.sessionState).toBe('idle');
      expect(devices.find((d) => d.id === dRevoked.json.deviceId)?.sessionState).toBe('revoked');

      const summary = list.json.summary as Record<string, number>;
      expect(summary).toEqual({
        online: 1,
        recent: 1,
        idle: 1,
        revoked: 1,
        active: 3,
        duplicates: 0,
        total: 4,
      });

      const ov = await ctx.adminJson('GET', '/overview');
      expect(ov.json.onlineDevicesCount).toBe(1);
      expect(ov.json.recentDevicesCount).toBe(2);
    } finally {
      sseAc.abort();
    }
    await new Promise((r) => setTimeout(r, 80));
    expect(ctx.server.bus.getOnlineDeviceIds().has(dOnline.json.deviceId)).toBe(false);
  });

  it('reuses existing web device row when logging in again with an existing rokbot_web cookie', async () => {
    const ctx = await setupHost();
    const first = await ctx.connectLogin({
      deviceName: 'RokBot Web (Win32)',
      platform: 'web',
      clientKind: 'web',
      clientDeviceId: 'web-acct-first',
    });
    const second = await ctx.connectLogin(
      {
        deviceName: 'RokBot Web (Win32)',
        platform: 'web',
        clientKind: 'web',
        clientDeviceId: 'web-acct-second-random',
      },
      first.cookie,
    );
    expect(second.json.deviceId).toBe(first.json.deviceId);
    expect(ctx.server.db.listDevices().length).toBe(1);
  });

  it('supports deduplicate, cleanup (stale / revoked), and DELETE /devices/:id', async () => {
    const ctx = await setupHost();
    const d1 = await ctx.connectLogin({ deviceName: 'RokBot Web (MacIntel)', platform: 'web', clientKind: 'web', clientDeviceId: 'w1' });
    const d2 = await ctx.connectLogin({ deviceName: 'RokBot Web (MacIntel)', platform: 'web', clientKind: 'web', clientDeviceId: 'w2' });
    const d3 = await ctx.connectLogin({ deviceName: 'RokBot Web (MacIntel)', platform: 'web', clientKind: 'web', clientDeviceId: 'w3' });
    const dOld = await ctx.connectLogin({ deviceName: 'Gate1R6', platform: 'desktop', clientKind: 'desktop', clientDeviceId: 'g1' });

    const now = Date.now();
    ctx.server.db.db.prepare('UPDATE devices SET last_seen_at_ms = ? WHERE id = ?').run(now - 5000, d1.json.deviceId);
    ctx.server.db.db.prepare('UPDATE devices SET last_seen_at_ms = ? WHERE id = ?').run(now - 60_000, d2.json.deviceId);
    ctx.server.db.db.prepare('UPDATE devices SET last_seen_at_ms = ? WHERE id = ?').run(now - 48 * 3600_000, d3.json.deviceId);
    ctx.server.db.db.prepare('UPDATE devices SET last_seen_at_ms = ? WHERE id = ?').run(now - 96 * 3600_000, dOld.json.deviceId);

    const before = await ctx.adminJson('GET', '/devices');
    expect((before.json.summary as Record<string, number>).duplicates).toBe(2);

    const dedup = await ctx.adminJson('POST', '/devices/deduplicate');
    expect(dedup.status).toBe(200);
    expect(dedup.json.removed).toBe(2);
    expect(ctx.server.db.getDeviceById(d1.json.deviceId)).not.toBeNull();
    expect(ctx.server.db.getDeviceById(d2.json.deviceId)).toBeNull();
    expect(ctx.server.db.getDeviceById(d3.json.deviceId)).toBeNull();

    // Clean stale (>24h) removes Gate1R6 while keeping recent d1
    const cleaned = await ctx.adminJson('POST', '/devices/cleanup', { mode: 'stale', olderThanHours: 24 });
    expect(cleaned.status).toBe(200);
    expect(cleaned.json.removed).toBe(1);
    expect(ctx.server.db.getDeviceById(d1.json.deviceId)).not.toBeNull();
    expect(ctx.server.db.getDeviceById(dOld.json.deviceId)).toBeNull();

    // Revoke + delete single record
    await ctx.adminJson('POST', `/devices/${d1.json.deviceId}/revoke`);
    const del = await ctx.adminJson('DELETE', `/devices/${d1.json.deviceId}`);
    expect(del.status).toBe(200);
    expect(ctx.server.db.listDevices().length).toBe(0);

    // Admin HTML check: new filter tabs & cleanup controls present, every <script> parses cleanly
    const html = await (await fetch(`${ctx.server.url}/admin/`)).text();
    expect(html).toContain('当前在线 / 近期活跃');
    expect(html).toContain('清理 24h+ 离线会话');
    expect(html).toContain('dedupDevicesBtn');
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const m of scripts) {
      const code = m[1] ?? '';
      if (!code.trim()) continue;
      expect(() => new Function(code)).not.toThrow();
    }
  });
});
