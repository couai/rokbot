import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { VncProxy } from '../src/server/vnc.js';

function runVncUpgrade(
  proxy: VncProxy,
  rawUrl: string,
  headers: Record<string, string> = {},
): Promise<string> {
  return new Promise((resolve) => {
    const socket = new PassThrough();
    let out = '';
    socket.on('data', (chunk) => {
      out += chunk.toString('utf8');
    });
    socket.on('close', () => resolve(out));
    socket.on('finish', () => {
      if (!socket.destroyed) socket.destroy();
    });
    const req = {
      method: 'GET',
      url: rawUrl,
      headers: { host: '127.0.0.1:8787', ...headers },
    } as unknown as IncomingMessage;
    proxy.handleUpgrade(req, socket, Buffer.alloc(0), new URL(rawUrl, 'http://127.0.0.1:8787'));
  });
}

describe('HarmonyOS NEXT device auth & security boundaries (PR 1)', () => {
  let tmpDir: string;
  let host: HostServer;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-harmony-auth-'));
    host = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    await host.start(false);
  });

  afterEach(async () => {
    await host.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('resolves harmonyos platform, migrates legacy desktop rows via upsertDevice, and creates partial index', async () => {
    const admin = host.auth.setupFirstRun({ username: 'admin', password: 'harmony-test-password' });
    const indexRow = host.db.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_devices_active_harmony_owner'")
      .get() as { name: string } | undefined;
    expect(indexRow?.name).toBe('idx_devices_active_harmony_owner');

    const call = (endpoint: string, init?: RequestInit) => fetch(host.url + endpoint, init);
    const install = {
      platform: 'desktop',
      clientKind: 'harmonyos',
      deviceName: 'Mate 60',
      clientDeviceId: 'harmony-install-1',
    };
    const credentials = { username: 'admin', password: 'harmony-test-password' };

    const first = await call('/connect/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ ...install, ...credentials }),
    });
    expect(first.status).toBe(201);
    const legacy = (await first.json()) as { token: string; deviceId: string };
    expect(host.db.getDeviceById(legacy.deviceId)?.platform).toBe('harmonyos');

    // Simulate a legacy row stored with platform='desktop' and untrusted admin flag
    host.db.db
      .prepare("UPDATE devices SET platform = 'desktop', admin_trusted = 0 WHERE id = ?")
      .run(legacy.deviceId);

    // Bearer and web-cookie auth must reject untrusted admin HarmonyOS devices
    expect(
      (await call('/connect/status', { headers: { Authorization: `Bearer ${legacy.token}` } })).status,
    ).toBe(401);
    expect(
      (await call('/connect/status', { headers: { Cookie: `rokbot_web=${legacy.token}` } })).status,
    ).toBe(401);

    // Password re-login migrates platform to 'harmonyos' in place and restores adminTrusted
    const migrated = await call('/connect/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ ...install, ...credentials }),
    });
    expect(migrated.status).toBe(201);
    const paired = (await migrated.json()) as { token: string; deviceId: string };
    expect(paired.deviceId).toBe(legacy.deviceId);
    expect(host.db.getDeviceById(paired.deviceId)).toMatchObject({
      userId: admin.id,
      platform: 'harmonyos',
      clientKind: 'harmonyos',
      adminTrusted: true,
    });
    expect(
      await (await call('/connect/status', { headers: { Authorization: `Bearer ${paired.token}` } })).json(),
    ).toMatchObject({ platform: 'harmonyos', connected: true });
  });

  it('blocks /local/exec/* and treats HarmonyOS devices as mobile for transcript window caps', async () => {
    const admin = host.auth.setupFirstRun({ username: 'admin', password: 'harmony-test-password' });
    const [bot] = host.db.listOwnedAgentRecords(admin.id);
    expect(bot).toBeDefined();
    for (let i = 0; i < 95; i += 1) {
      host.db.appendTranscriptEntry(bot!.id, {
        id: `m-${i}`,
        kind: 'message',
        role: 'user',
        content: `msg ${i}`,
        timestampMs: Date.now() + i,
      } as any);
    }

    const harmony = host.auth.login(
      {
        platform: 'harmonyos',
        clientKind: 'harmonyos',
        deviceName: 'Harmony Phone',
        clientDeviceId: 'harmony-exec-1',
        username: 'admin',
        password: 'harmony-test-password',
      },
      host.url,
    );
    const desktop = host.auth.login(
      {
        platform: 'desktop',
        clientKind: 'desktop',
        deviceName: 'MacBook',
        clientDeviceId: 'desktop-exec-1',
        username: 'admin',
        password: 'harmony-test-password',
      },
      host.url,
    );

    const harmonyHeaders = { Authorization: `Bearer ${harmony.token}`, 'Content-Type': 'application/json' };
    const desktopHeaders = { Authorization: `Bearer ${desktop.token}`, 'Content-Type': 'application/json' };

    expect((await fetch(`${host.url}/local/exec/nodes`, { headers: harmonyHeaders })).status).toBe(403);
    expect((await fetch(`${host.url}/local/exec/nodes`, { headers: desktopHeaders })).status).toBe(200);

    // Simulate legacy desktop platform row with clientKind='harmonyos'
    host.db.db.prepare("UPDATE devices SET platform = 'desktop' WHERE id = ?").run(harmony.deviceId);
    expect((await fetch(`${host.url}/local/exec/nodes`, { headers: harmonyHeaders })).status).toBe(403);

    const harmonyWindow = (await (
      await fetch(`${host.url}/api/getAgentTranscriptWindow`, {
        method: 'POST',
        headers: harmonyHeaders,
        body: JSON.stringify({ id: bot!.id, limit: 120 }),
      })
    ).json()) as { entries: unknown[] };
    const desktopWindow = (await (
      await fetch(`${host.url}/api/getAgentTranscriptWindow`, {
        method: 'POST',
        headers: desktopHeaders,
        body: JSON.stringify({ id: bot!.id, limit: 120 }),
      })
    ).json()) as { entries: unknown[] };
    expect(harmonyWindow.entries).toHaveLength(80);
    expect(desktopWindow.entries).toHaveLength(95);
  });

  it('strictly scopes VNC Origin: null upgrades to active HarmonyOS devices with query tickets', async () => {
    const admin = host.auth.setupFirstRun({ username: 'admin', password: 'harmony-test-password' });
    const other = host.auth.createUser({ username: 'member', password: 'member-password', role: 'member' });
    const [bot] = host.db.listOwnedAgentRecords(admin.id);

    const harmony = host.auth.login(
      {
        platform: 'harmonyos',
        clientKind: 'harmonyos',
        deviceName: 'Harmony Tablet',
        clientDeviceId: 'harmony-vnc-1',
        username: 'admin',
        password: 'harmony-test-password',
      },
      host.url,
    );
    const desktop = host.auth.login(
      {
        platform: 'desktop',
        clientKind: 'desktop',
        deviceName: 'MacBook',
        clientDeviceId: 'desktop-vnc-1',
        username: 'admin',
        password: 'harmony-test-password',
      },
      host.url,
    );

    expect(host.boxManager.isHarmonyVncDevice(harmony.deviceId, admin.id)).toBe(true);
    expect(host.boxManager.isHarmonyVncDevice(harmony.deviceId, other.id)).toBe(false);
    expect(host.boxManager.isHarmonyVncDevice(desktop.deviceId, admin.id)).toBe(false);
    expect(host.boxManager.isHarmonyVncDevice(undefined, undefined)).toBe(false);

    const proxy = new VncProxy(host.boxManager, host.db);
    const harmonyTicket = host.boxManager.issueVncTicket(bot!.id, 'desktop', '1', {
      deviceId: harmony.deviceId,
      userId: admin.id,
    });
    const wrongUserTicket = host.boxManager.issueVncTicket(bot!.id, 'desktop', '1', {
      deviceId: harmony.deviceId,
      userId: other.id,
    });
    const desktopTicket = host.boxManager.issueVncTicket(bot!.id, 'desktop', '1', {
      deviceId: desktop.deviceId,
      userId: admin.id,
    });

    // Valid HarmonyOS device + query ticket + Origin: null passes origin guard (503 because no box is configured)
    const okRes = await runVncUpgrade(proxy, `/vnc/desktop/websockify?ticket=${harmonyTicket}`, {
      origin: 'null',
    });
    expect(okRes).toContain('503 Service Unavailable');

    // Cookie-only ticket (missing ?ticket=) must be rejected with 403
    const cookieOnlyRes = await runVncUpgrade(proxy, '/vnc/desktop/websockify', {
      origin: 'null',
      cookie: `rokbot_vnc_desktop=${harmonyTicket}`,
    });
    expect(cookieOnlyRes).toContain('403 Forbidden');

    // Missing ticket altogether must be rejected
    const missingTicketRes = await runVncUpgrade(proxy, '/vnc/desktop/websockify', {
      origin: 'null',
    });
    expect(missingTicketRes).toMatch(/403 Forbidden|503 Service Unavailable/);
    if (missingTicketRes.includes('503')) {
      expect(host.boxManager.isBoxDisabled()).toBe(true);
    }

    // Wrong user binding must be rejected with 403
    const wrongUserRes = await runVncUpgrade(proxy, `/vnc/desktop/websockify?ticket=${wrongUserTicket}`, {
      origin: 'null',
    });
    expect(wrongUserRes).toContain('403 Forbidden');

    // Non-HarmonyOS desktop device with Origin: null must be rejected with 403
    const desktopRes = await runVncUpgrade(proxy, `/vnc/desktop/websockify?ticket=${desktopTicket}`, {
      origin: 'null',
    });
    expect(desktopRes).toContain('403 Forbidden');

    // Disallowed non-null Origin must be rejected with 403 even for HarmonyOS device
    const evilOriginRes = await runVncUpgrade(proxy, `/vnc/desktop/websockify?ticket=${harmonyTicket}`, {
      origin: 'https://evil.example',
    });
    expect(evilOriginRes).toContain('403 Forbidden');

    // Revoked HarmonyOS device must be rejected with 403
    host.db.revokeDevice(harmony.deviceId);
    expect(host.boxManager.isHarmonyVncDevice(harmony.deviceId, admin.id)).toBe(false);
    const revokedRes = await runVncUpgrade(proxy, `/vnc/desktop/websockify?ticket=${harmonyTicket}`, {
      origin: 'null',
    });
    expect(revokedRes).toContain('403 Forbidden');
  });
});
