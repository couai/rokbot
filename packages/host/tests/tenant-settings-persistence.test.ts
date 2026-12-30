import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentSummarySchema, HostSettingsSchema } from '@rokbot/protocol';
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
    expect(body1.dualBrainFrontdesk).toBeUndefined();
    expect(body1.dualBrainFrontdeskEnvForced).toBeUndefined();
    expect(body1.executionMode).toBeUndefined();

    // 2. Stale executionMode / dualBrainFrontdesk keys in PUT or setHostSettings are harmlessly ignored
    const putLegacyOn = await fetch(`${server.url}/admin/api/tenant-settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ dualBrainFrontdesk: true, executionMode: 'single' }),
    });
    expect(putLegacyOn.status).toBe(200);
    const legacyOnBody = (await putLegacyOn.json()) as Record<string, any>;
    expect(legacyOnBody.dualBrainFrontdesk).toBeUndefined();
    expect(legacyOnBody.executionMode).toBeUndefined();

    const putLegacyBadType = await fetch(`${server.url}/admin/api/tenant-settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ dualBrainFrontdesk: 'yes', executionMode: 'invalid-mode' }),
    });
    expect(putLegacyBadType.status).toBe(200);

    const directPatchResult = server.db.setHostSettings(admin.id, 'admin', {
      executionMode: 'single',
      dualBrainFrontdesk: true,
    });
    expect(directPatchResult.fields).toEqual([]);
    expect((directPatchResult.settings as Record<string, unknown>).executionMode).toBeUndefined();
    expect((directPatchResult.settings as Record<string, unknown>).dualBrainFrontdesk).toBeUndefined();

    // Legacy DB rows containing stale executionMode / dualBrainFrontdesk remain readable without leaking them
    const prevGlobal = server.db.getJsonScope<Record<string, unknown>>('global', {});
    server.db.setJsonScope('global', { ...prevGlobal, executionMode: 'single', dualBrainFrontdesk: true });
    const afterLegacyDbRead = server.db.getHostSettings(admin.id) as Record<string, unknown>;
    expect(afterLegacyDbRead.executionMode).toBeUndefined();
    expect(afterLegacyDbRead.dualBrainFrontdesk).toBeUndefined();
    server.db.setJsonScope('global', prevGlobal);

    // Protocol schemas retain .passthrough() compatibility for stale payloads
    expect(HostSettingsSchema.safeParse({ executionMode: 'single', dualBrainFrontdesk: true }).success).toBe(true);
    expect(
      AgentSummarySchema.safeParse({ id: 'a1', name: 'Bot', executionMode: 'single' }).success,
    ).toBe(true);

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
    expect(saved.executionMode).toBeUndefined();
    expect(saved.dualBrainFrontdesk).toBeUndefined();
    expect(saved.notifications).toMatchObject({ isEnabled: false, frequency: 'action-needed' });
    expect(saved.suggestions).toMatchObject({ enabled: false, aiEnabled: false });

    // 3. Both admin AND member inherit the updated global defaults (NOT stuck in user:<admin> scope!)
    const adminSettings = server.db.getHostSettings(admin.id) as Record<string, any>;
    const memberSettings = server.db.getHostSettings(member.id) as Record<string, any>;
    expect(adminSettings.userTimeZone).toBe('Asia/Tokyo');
    expect(memberSettings.userTimeZone).toBe('Asia/Tokyo');
    expect(memberSettings.localToolPermission).toBe('always');
    expect(memberSettings.notifications).toMatchObject({ isEnabled: false, frequency: 'action-needed' });
    expect(adminSettings.executionMode).toBeUndefined();
    expect(memberSettings.executionMode).toBeUndefined();

    // 4. Suggestions scope in host_settings was updated directly (what /local/suggestions reads)
    const sugScope = server.db.getJsonScope<Record<string, any>>('suggestions', {});
    expect(sugScope.enabled).toBe(false);
    expect(sugScope.aiEnabled).toBe(false);

    // 5. No dead `timeZone`, `executionMode`, or `dualBrainFrontdesk` keys left inside global scope
    const globalRaw = server.db.getJsonScope<Record<string, any>>('global', {});
    expect(globalRaw.userTimeZone).toBe('Asia/Tokyo');
    expect(globalRaw.executionMode).toBeUndefined();
    expect(globalRaw.dualBrainFrontdesk).toBeUndefined();
    expect(globalRaw.timeZone).toBeUndefined();
    expect(globalRaw.suggestions).toBeUndefined();

    // 6. Admin UI HTML no longer exposes dualBrainFrontdeskCard / executionModeSelect / tsExecutionMode
    const adminHtml = await (await fetch(`${server.url}/admin/`)).text();
    expect(adminHtml).not.toContain('dualBrainFrontdeskCard');
    expect(adminHtml).not.toContain('executionModeSelect');
    expect(adminHtml).not.toContain('tsExecutionMode');
    expect(adminHtml).not.toContain('tsDualBrainFrontdesk');
    expect(adminHtml).not.toContain('value="frontdesk"');
    expect(adminHtml).toContain('adaptiveRoutingCard');
  });
});
