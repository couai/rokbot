import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeSseResponse() {
  const chunks: string[] = [];
  const listeners = new Map<string, Array<() => void>>();
  const res = {
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    socket: {
      setTimeout: vi.fn(),
      setNoDelay: vi.fn(),
      setKeepAlive: vi.fn(),
    },
    setTimeout: vi.fn(),
    writeHead: vi.fn(),
    write(chunk: string) {
      chunks.push(String(chunk));
      return true;
    },
    on(event: string, fn: () => void) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return res;
    },
    end() {
      res.writableEnded = true;
      for (const fn of listeners.get('close') ?? []) fn();
    },
    destroy() {
      res.destroyed = true;
      for (const fn of listeners.get('close') ?? []) fn();
    },
  };
  return { res: res as unknown as ServerResponse, chunks };
}

async function waitForAgentIdle(server: HostServer, agentId: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rec = server.db.getAgentRecord(agentId);
    if (rec && !rec.isRunning) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for agent ${agentId} to finish turn`);
}

async function setupServerWithUser() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-android-bg-notif-'));
  tmpDirs.push(tmpDir);
  const server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
  servers.push(server);
  const user = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'password123',
  });
  await server.start(false);
  const androidPair = server.auth.pair(
    {
      deviceName: 'Pixel Phone',
      platform: 'desktop',
      clientKind: 'android',
      clientDeviceId: 'android-bg-test-1',
      password: 'password123',
    },
    server.url,
  );
  const agent = server.db.listAgentRecordsForUser(user.id, 'admin')[0]!;
  server.db.updateAgentFields(agent.id, { isActive: true, notifyOnUpdatesEnabled: true });
  return { server, user, androidPair, agent };
}

describe('Android background notification delivery and Host foreground tracking', () => {
  it('updates bus.isDeviceForeground via PUT /local/device for Android devices (not only HarmonyOS)', async () => {
    const { server, user, androidPair } = await setupServerWithUser();
    const fakeSub = createFakeSseResponse();
    server.bus.subscribeNotifications({
      res: fakeSub.res,
      userId: user.id,
      deviceId: androidPair.deviceId,
      foreground: true,
    });
    expect(server.bus.isDeviceForeground(androidPair.deviceId)).toBe(true);

    const putFalse = await fetch(`${server.url}/local/device`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${androidPair.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ foreground: false }),
    });
    expect(putFalse.status).toBe(200);
    expect(server.bus.isDeviceForeground(androidPair.deviceId)).toBe(false);

    const putTrue = await fetch(`${server.url}/local/device`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${androidPair.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ foreground: true }),
    });
    expect(putTrue.status).toBe(200);
    expect(server.bus.isDeviceForeground(androidPair.deviceId)).toBe(true);
    fakeSub.res.end();
  });

  it('supersedes lingering foreground subscriber for the same deviceId on background reconnect', async () => {
    const { server, user, androidPair } = await setupServerWithUser();
    const staleFg = createFakeSseResponse();
    const freshBg = createFakeSseResponse();

    server.bus.subscribeNotifications({
      res: staleFg.res,
      userId: user.id,
      deviceId: androidPair.deviceId,
      foreground: true,
    });
    expect(server.bus.hasForegroundClient(user.id)).toBe(true);
    expect(server.bus.isDeviceForeground(androidPair.deviceId)).toBe(true);

    server.bus.subscribeNotifications({
      res: freshBg.res,
      userId: user.id,
      deviceId: androidPair.deviceId,
      foreground: false,
    });
    expect(server.bus.isDeviceForeground(androidPair.deviceId)).toBe(false);
    expect(server.bus.hasForegroundClient(user.id)).toBe(false);
    expect(server.bus.hasBackgroundNotificationClient(user.id)).toBe(true);

    staleFg.res.end();
    freshBg.res.end();
  });

  it('delivers reply notification to background subscriber only when another foreground client is connected', async () => {
    const { server, user, androidPair, agent } = await setupServerWithUser();
    const desktopFg = createFakeSseResponse();
    const androidBg = createFakeSseResponse();

    server.bus.subscribeNotifications({
      res: desktopFg.res,
      userId: user.id,
      deviceId: 'desktop-fg-dev',
      foreground: true,
    });
    server.bus.subscribeNotifications({
      res: androidBg.res,
      userId: user.id,
      deviceId: androidPair.deviceId,
      foreground: false,
    });

    const pushSpy = vi.spyOn(server.push, 'dispatchToUserDevices').mockResolvedValue([]);

    server.kernel.sendPrompt({
      agentId: agent.id,
      userId: user.id,
      prompt: 'ping while desktop is open and phone is in background',
      clientNonce: 'nonce-multi-bg-1',
    });
    await waitForAgentIdle(server, agent.id);

    const fgCombined = desktopFg.chunks.join('');
    const bgCombined = androidBg.chunks.join('');
    expect(fgCombined).not.toContain('event: notification');
    expect(bgCombined).toContain('event: notification');
    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(pushSpy).toHaveBeenCalledWith(
      user.id,
      expect.objectContaining({ agentId: agent.id, type: 'reply' }),
      { skipForegroundDevices: true },
    );

    // Foreground-only (no background subscriber) should remain suppressed.
    androidBg.res.end();
    desktopFg.chunks.length = 0;
    pushSpy.mockClear();
    const countBeforeFgOnly = (
      server.db.db.prepare('SELECT COUNT(*) as c FROM notifications WHERE user_id = ?').get(user.id) as { c: number }
    ).c;

    server.kernel.sendPrompt({
      agentId: agent.id,
      userId: user.id,
      prompt: 'ping with only foreground client',
      clientNonce: 'nonce-fg-only-2',
    });
    await waitForAgentIdle(server, agent.id);

    const countAfterFgOnly = (
      server.db.db.prepare('SELECT COUNT(*) as c FROM notifications WHERE user_id = ?').get(user.id) as { c: number }
    ).c;
    expect(countAfterFgOnly).toBe(countBeforeFgOnly);
    expect(desktopFg.chunks.join('')).not.toContain('event: notification');
    expect(pushSpy).not.toHaveBeenCalled();

    desktopFg.res.end();
  });

  it('replays notifications created after DELETE /notifications when reconnecting with a stale Last-Event-ID', async () => {
    const { server, user, androidPair, agent } = await setupServerWithUser();

    const oldTs = Date.now() - 10_000;
    server.db.db
      .prepare(
        `INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms)
         VALUES (?, ?, ?, 'reply', 'Old', 'Old body', ?, ?, ?)`,
      )
      .run('old-cleared-id', user.id, agent.id, `rokbot-local://agent/${agent.id}`, new Date(oldTs).toISOString(), oldTs);

    const delRes = await fetch(`${server.url}/notifications`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${androidPair.token}` },
    });
    expect(delRes.status).toBe(200);

    const newTs = Date.now() + 5;
    server.db.db
      .prepare(
        `INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms)
         VALUES (?, ?, ?, 'reply', 'New', 'After clear', ?, ?, ?)`,
      )
      .run('post-clear-id', user.id, agent.id, `rokbot-local://agent/${agent.id}`, new Date(newTs).toISOString(), newTs);

    const bus = server.bus as EventBus;
    const reconnect = createFakeSseResponse();
    bus.subscribeNotifications({
      res: reconnect.res,
      userId: user.id,
      deviceId: androidPair.deviceId,
      foreground: false,
      lastEventId: 'old-cleared-id',
    });

    const replayed = reconnect.chunks.join('');
    expect(replayed).not.toContain('old-cleared-id');
    expect(replayed).toContain('id: post-clear-id\n');
    expect(replayed).toContain('After clear');

    reconnect.res.end();
  });
});
