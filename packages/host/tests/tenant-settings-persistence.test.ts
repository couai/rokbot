import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Admin /admin/api/tenant-settings persistence across global defaults & suggestions scope', () => {
  it('persists userTimeZone, global notifications default, and suggestions scope for all users', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-tenant-settings-'));
    tmpDirs.push(dataDir);
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    servers.push(server);
    await server.start(false);
    const setupRes = await fetch(`${server.url}/admin/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', displayName: 'Admin', password: 'password123' }),
    });
    expect(setupRes.status).toBe(201);
    const cookie = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    const admin = server.db.getUserByUsername('admin')!;
    const member = server.auth.createUser({
      username: 'alice',
      displayName: 'Alice',
      password: 'password123',
      role: 'member',
    });

    const headers = { Cookie: cookie, 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' };

    // 1. Initial GET returns userTimeZone (Asia/Shanghai default, never hardcoded UTC) and timeZone alias
    const get1 = await fetch(`${server.url}/admin/api/tenant-settings`, { headers });
    expect(get1.status).toBe(200);
    const body1 = (await get1.json()) as Record<string, any>;
    expect(body1.userTimeZone).toBe('Asia/Shanghai');
    expect(body1.timeZone).toBe('Asia/Shanghai');
    expect(body1.suggestions?.enabled).toBe(true);

    // 2. PUT updates global userTimeZone, localToolPermission, global notifications, and suggestions scope
    const putRes = await fetch(`${server.url}/admin/api/tenant-settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        timeZone: 'Asia/Tokyo',
        localToolPermission: 'always',
        notifications: { isEnabled: false, frequency: 'action-needed' },
        suggestions: { enabled: false, aiEnabled: false },
      }),
    });
    expect(putRes.status).toBe(200);
    const saved = (await putRes.json()) as Record<string, any>;
    expect(saved.userTimeZone).toBe('Asia/Tokyo');
    expect(saved.timeZone).toBe('Asia/Tokyo');
    expect(saved.localToolPermission).toBe('always');
    expect(saved.notifications).toMatchObject({ isEnabled: false, frequency: 'action-needed' });
    expect(saved.suggestions).toMatchObject({ enabled: false, aiEnabled: false });

    // 3. Both admin AND member inherit the updated global defaults (NOT stuck in user:<admin> scope!)
    const adminSettings = server.db.getHostSettings(admin.id) as Record<string, any>;
    const memberSettings = server.db.getHostSettings(member.id) as Record<string, any>;
    expect(adminSettings.userTimeZone).toBe('Asia/Tokyo');
    expect(memberSettings.userTimeZone).toBe('Asia/Tokyo');
    expect(memberSettings.localToolPermission).toBe('always');
    expect(memberSettings.notifications).toMatchObject({ isEnabled: false, frequency: 'action-needed' });

    // 4. Suggestions scope in host_settings was updated directly (what /local/suggestions reads)
    const sugScope = server.db.getJsonScope<Record<string, any>>('suggestions', {});
    expect(sugScope.enabled).toBe(false);
    expect(sugScope.aiEnabled).toBe(false);

    // 5. No dead `timeZone` key left inside global scope
    const globalRaw = server.db.getJsonScope<Record<string, any>>('global', {});
    expect(globalRaw.userTimeZone).toBe('Asia/Tokyo');
    expect(globalRaw.timeZone).toBeUndefined();
    expect(globalRaw.suggestions).toBeUndefined();
  });
});
