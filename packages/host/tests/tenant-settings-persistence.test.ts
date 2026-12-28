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
    expect(body1.dualBrainFrontdesk).toBe(false);
    expect(body1.executionMode).toBe('adaptive');
    expect(server.kernel.isDualBrainFrontdeskEnabled(admin.id)).toBe(false);
    expect(server.kernel.isDualBrainFrontdeskEnabled(member.id)).toBe(false);

    // 2. Legacy dualBrainFrontdesk: true is safely retired -> adaptive (dualBrainFrontdesk stays false)
    const putLegacyOn = await fetch(`${server.url}/admin/api/tenant-settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ dualBrainFrontdesk: true }),
    });
    expect(putLegacyOn.status).toBe(200);
    const legacyOnBody = (await putLegacyOn.json()) as Record<string, any>;
    expect(legacyOnBody.dualBrainFrontdesk).toBe(false);
    expect(legacyOnBody.executionMode).toBe('adaptive');
    expect(server.kernel.isDualBrainFrontdeskEnabled(admin.id)).toBe(false);
    expect(server.kernel.isDualBrainFrontdeskEnabled(member.id)).toBe(false);

    // Switching executionMode to single & back to adaptive works for all users
    const putSingleRes = await fetch(`${server.url}/admin/api/tenant-settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ executionMode: 'single' }),
    });
    expect(putSingleRes.status).toBe(200);
    expect(((await putSingleRes.json()) as Record<string, any>).executionMode).toBe('single');
    expect(server.kernel.resolveAgentExecutionMode(member.id)).toBe('single');

    const putRes = await fetch(`${server.url}/admin/api/tenant-settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        timeZone: 'Asia/Tokyo',
        localToolPermission: 'always',
        executionMode: 'adaptive',
        notifications: { isEnabled: false, frequency: 'action-needed' },
        suggestions: { enabled: false, aiEnabled: false },
      }),
    });
    expect(putRes.status).toBe(200);
    const saved = (await putRes.json()) as Record<string, any>;
    expect(saved.userTimeZone).toBe('Asia/Tokyo');
    expect(saved.timeZone).toBe('Asia/Tokyo');
    expect(saved.localToolPermission).toBe('always');
    expect(saved.executionMode).toBe('adaptive');
    expect(saved.dualBrainFrontdesk).toBe(false);
    expect(saved.notifications).toMatchObject({ isEnabled: false, frequency: 'action-needed' });
    expect(saved.suggestions).toMatchObject({ enabled: false, aiEnabled: false });

    // 3. Both admin AND member inherit the updated global defaults (NOT stuck in user:<admin> scope!)
    const adminSettings = server.db.getHostSettings(admin.id) as Record<string, any>;
    const memberSettings = server.db.getHostSettings(member.id) as Record<string, any>;
    expect(adminSettings.userTimeZone).toBe('Asia/Tokyo');
    expect(memberSettings.userTimeZone).toBe('Asia/Tokyo');
    expect(memberSettings.localToolPermission).toBe('always');
    expect(memberSettings.notifications).toMatchObject({ isEnabled: false, frequency: 'action-needed' });
    expect(server.kernel.resolveAgentExecutionMode(admin.id)).toBe('adaptive');
    expect(server.kernel.resolveAgentExecutionMode(member.id)).toBe('adaptive');
    expect(server.kernel.isDualBrainFrontdeskEnabled(admin.id)).toBe(false);

    // 4. Non-boolean dualBrainFrontdesk is rejected with 400
    const badRes = await fetch(`${server.url}/admin/api/tenant-settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ dualBrainFrontdesk: 'yes' }),
    });
    expect(badRes.status).toBe(400);

    // 5. Suggestions scope in host_settings was updated directly (what /local/suggestions reads)
    const sugScope = server.db.getJsonScope<Record<string, any>>('suggestions', {});
    expect(sugScope.enabled).toBe(false);
    expect(sugScope.aiEnabled).toBe(false);

    // 6. No dead `timeZone` key left inside global scope; executionMode stored globally
    const globalRaw = server.db.getJsonScope<Record<string, any>>('global', {});
    expect(globalRaw.userTimeZone).toBe('Asia/Tokyo');
    expect(globalRaw.executionMode).toBe('adaptive');
    expect(globalRaw.dualBrainFrontdesk).toBe(false);
    expect(globalRaw.timeZone).toBeUndefined();
    expect(globalRaw.suggestions).toBeUndefined();

    // 7. Admin UI HTML exposes only adaptive/single executionMode selector (no frontdesk or tsDualBrainFrontdesk)
    const adminHtml = await (await fetch(`${server.url}/admin/`)).text();
    expect(adminHtml).toContain('dualBrainFrontdeskCard');
    expect(adminHtml).toContain('executionModeSelect');
    expect(adminHtml).toContain('tsExecutionMode');
    expect(adminHtml).not.toContain('tsDualBrainFrontdesk');
    expect(adminHtml).not.toContain('value="frontdesk"');
    expect(adminHtml).toContain('adaptiveRoutingCard');
  });
});
