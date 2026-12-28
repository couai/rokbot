import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostHttpClient } from '@rokbot/protocol';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import { uuid } from '../src/util/ids.js';

describe('Schema Migration, Admin Analytics, Skills/Automations/Proactive & Android Java API Parity', () => {
  let tmpDir: string;
  let server: HostServer;
  let token: string;
  let adminCookie: string;
  let client: HostHttpClient;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-parity-'));
    server = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
      fetchImpl: async (url) => {
        if (String(url).endsWith('/android.json')) {
          return new Response(
            JSON.stringify({
              ok: true,
              schema: 'rokbot-android-native-update/v1',
              packageName: 'dev.rokbot.app',
              versionName: '0.1.34',
              versionCode: 34,
              apkSha256: 'a'.repeat(64),
              apkSize: 1234,
              apkUrl: 'https://updates.rokbot.cosfoc.com/latest/RokBot-android-latest.apk',
              deltas: [],
              publishedAt: new Date().toISOString(),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('not mocked', { status: 404 });
      },
    });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    const loginRes = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'password123' }),
    });
    adminCookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
    const paired = server.auth.pair(
      { deviceName: 'Android', platform: 'android', clientDeviceId: 'and-1', password: 'password123' },
      server.url,
    );
    token = paired.token;
    client = new HostHttpClient({ baseUrl: server.url, token });
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('safely migrates legacy SQLite DB missing avatar_style and connector columns', () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-legacy-db-'));
    try {
      const legacyDb = new Database(path.join(legacyDir, 'host.db'));
      legacyDb.exec(`
        CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, role TEXT NOT NULL, password_hash TEXT NOT NULL, avatar_data_url TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
        CREATE TABLE agents (id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, name TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'assistant', avatar_path TEXT, avatar_version INTEGER NOT NULL DEFAULT 1, avatar_shape TEXT NOT NULL DEFAULT 'circle', avatar_color TEXT NOT NULL DEFAULT 'blue', is_active INTEGER NOT NULL DEFAULT 0, is_running INTEGER NOT NULL DEFAULT 0, is_composing_message INTEGER NOT NULL DEFAULT 0, has_unread INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, last_viewed_at_ms INTEGER NOT NULL DEFAULT 0, last_activity_at_ms INTEGER NOT NULL DEFAULT 0, awaiting_user_response_json TEXT, active_progress_json TEXT, notifications_enabled INTEGER NOT NULL DEFAULT 1, notify_on_updates_enabled INTEGER NOT NULL DEFAULT 1, is_hidden_from_sidebar INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL DEFAULT 'user', is_group INTEGER NOT NULL DEFAULT 0, voice_json TEXT NOT NULL DEFAULT '{}', created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
        CREATE TABLE connectors (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'mcp', url TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, config_json TEXT NOT NULL DEFAULT '{}', auth_json TEXT NOT NULL DEFAULT '{}', created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
        CREATE TABLE plugins (id TEXT PRIMARY KEY, machine_id TEXT NOT NULL DEFAULT 'local', name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', icon TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT 'general', version TEXT NOT NULL DEFAULT '0.1.0', experimental INTEGER NOT NULL DEFAULT 0, third_party INTEGER NOT NULL DEFAULT 1, removable INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 1, available INTEGER NOT NULL DEFAULT 1, running INTEGER NOT NULL DEFAULT 0, has_ui INTEGER NOT NULL DEFAULT 0, ui_json TEXT, created_at_ms INTEGER NOT NULL);
        INSERT INTO users VALUES ('u1','admin','Admin','admin','hash',NULL,1,1);
        INSERT INTO agents (id, owner_user_id, name, created_at_ms, updated_at_ms) VALUES ('main','u1','RokBot',1,1);
      `);
      legacyDb.close();

      const migrated = new HostDatabase(legacyDir);
      const ag = migrated.getAgentRecord('main')!;
      expect(ag.avatarStyle).toBe('orb');

      const connCols = (migrated.db.prepare('PRAGMA table_info(connectors)').all() as { name: string }[]).map((c) => c.name);
      expect(connCols).toContain('catalog_id');
      expect(connCols).toContain('tools_json');
      expect(connCols).toContain('status');

      const ccScope = migrated.getJsonScope<{ enabled?: boolean }>('computer_control', {});
      expect(ccScope.enabled).toBe(true);
      const legacyCua = migrated.db.prepare('SELECT id FROM plugins WHERE id = ?').get('cua-driver');
      expect(legacyCua).toBeUndefined();
      migrated.close();
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it('defaults new agents to orb avatarStyle and supports PATCH /local/agents/:id and RPC agents.setAvatarStyle', async () => {
    const created = await client.createAgent({ name: 'StyleBot' });
    expect((created.agent as { avatarStyle?: string }).avatarStyle).toBe('orb');

    const patchRes = await fetch(`${server.url}/local/agents/${created.agent.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatarStyle: 'visor', title: 'Cyber Helper' }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { ok: boolean; agent: { avatarStyle: string; title: string } };
    expect(patchJson.agent.avatarStyle).toBe('visor');
    expect(patchJson.agent.title).toBe('Cyber Helper');

    const rpcRes = (await client.request('POST', '/api/agents.setAvatarStyle', {
      body: { id: created.agent.id, avatarStyle: 'antenna' },
    })) as { avatarStyle: string };
    expect(rpcRes.avatarStyle).toBe('antenna');

    const patchOfficialRes = await fetch(`${server.url}/local/agents/${created.agent.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatarStyle: 'official' }),
    });
    expect(patchOfficialRes.status).toBe(200);
    const patchOfficialJson = (await patchOfficialRes.json()) as { ok: boolean; agent: { avatarStyle: string } };
    expect(patchOfficialJson.agent.avatarStyle).toBe('official');

    const rpcOfficialRes = (await client.request('POST', '/api/agents.setAvatarStyle', {
      body: { id: created.agent.id, avatarStyle: 'official' },
    })) as { avatarStyle: string };
    expect(rpcOfficialRes.avatarStyle).toBe('official');

    const updateOfficialRes = await client.updateAgent({
      id: created.agent.id,
      profile: { avatarStyle: 'official' },
      avatarStyle: 'official',
    });
    expect(updateOfficialRes.avatarStyle).toBe('official');

    const settingsUpdated = (await client.request('POST', '/api/setHostSettings', {
      body: { defaultBotAvatarStyle: 'official' },
    })) as { defaultBotAvatarStyle?: string };
    expect(settingsUpdated.defaultBotAvatarStyle).toBe('official');

    const inherited = await client.createAgent({ name: 'InheritedOfficialBot' });
    expect((inherited.agent as { avatarStyle?: string }).avatarStyle).toBe('official');

    // Verify member user can also persist user-scoped defaultBotAvatarStyle
    const memberCreate = await fetch(`${server.url}/admin/api/users`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'style-member', password: 'MemberPassword!123', role: 'member' }),
    });
    expect([200, 201]).toContain(memberCreate.status);
    const memberPaired = server.auth.pair(
      {
        username: 'style-member',
        password: 'MemberPassword!123',
        deviceName: 'Member Test',
        platform: 'web',
        clientDeviceId: 'web-member-1',
      },
      server.url,
    );
    const memberToken = memberPaired.token;
    const memberSettingsRes = await fetch(`${server.url}/api/setHostSettings`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultBotAvatarStyle: 'official' }),
    });
    expect(memberSettingsRes.status).toBe(200);
    const memberSettingsJson = (await memberSettingsRes.json()) as { defaultBotAvatarStyle?: string };
    expect(memberSettingsJson.defaultBotAvatarStyle).toBe('official');
  });

  it('supports admin overview, auto-approve rules/audit, media-config, backup export/import, users/:id, and webhooks/:id/logs|test', async () => {
    // Generate a demo turn to populate token_usage_events
    await client.sendPrompt({ agentId: 'main', clientNonce: uuid(), prompt: 'hello analytics' });
    await server.kernel.drainAgent('main');

    const ovRes = await fetch(`${server.url}/admin/api/overview`, { headers: { Cookie: adminCookie } });
    expect(ovRes.status).toBe(200);
    const ov = (await ovRes.json()) as {
      ok: boolean;
      devicesCount: number;
      connectedDesktopsCount: number;
      activeBotsCount: number;
      tokenUsage: {
        today: { total: number; totalTokens: number };
        d7: { total: number };
        d30: { total: number };
        hourlyBuckets: unknown[];
        dailyBuckets: unknown[];
        byModel: unknown[];
      };
    };
    expect(ov.ok).toBe(true);
    expect(ov.devicesCount).toBeGreaterThanOrEqual(1);
    expect(typeof ov.connectedDesktopsCount).toBe('number');
    expect(typeof ov.activeBotsCount).toBe('number');
    expect(ov.tokenUsage.today.total).toBeGreaterThan(0);
    expect(ov.tokenUsage.today.totalTokens).toBe(ov.tokenUsage.today.total);
    expect(ov.tokenUsage.d7.total).toBeGreaterThan(0);
    expect(ov.tokenUsage.d30.total).toBeGreaterThan(0);
    expect(ov.tokenUsage.hourlyBuckets.length).toBe(24);
    expect(ov.tokenUsage.dailyBuckets.length).toBe(30);
    expect(ov.tokenUsage.byModel.length).toBeGreaterThan(0);

    // Auto-approve rules CRUD
    const ruleRes = await fetch(`${server.url}/admin/api/auto-approve/rules`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Allow git status', action: 'allow', instruction: 'git_status' }),
    });
    expect(ruleRes.status).toBe(201);
    const ruleId = ((await ruleRes.json()) as { rule: { id: string } }).rule.id;

    const aaGet = await fetch(`${server.url}/admin/api/auto-approve`, { headers: { Cookie: adminCookie } });
    expect(((await aaGet.json()) as { rules: { id: string }[] }).rules.some((r) => r.id === ruleId)).toBe(true);

    // Media config
    const mediaPut = await fetch(`${server.url}/admin/api/media-config`, {
      method: 'PUT',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ stt: { provider: 'openai', model: 'whisper-1' } }),
    });
    expect(mediaPut.status).toBe(200);
    const mediaGet = await fetch(`${server.url}/admin/api/media-config`, { headers: { Cookie: adminCookie } });
    expect(((await mediaGet.json()) as { config: { stt: { provider: string } } }).config.stt.provider).toBe('openai');

    // Users CRUD
    const uCreate = await fetch(`${server.url}/admin/api/users`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bob', displayName: 'Bob', password: 'password123', role: 'member' }),
    });
    const bobId = ((await uCreate.json()) as { user: { id: string } }).user.id;
    const uPatch = await fetch(`${server.url}/admin/api/users/${bobId}`, {
      method: 'PATCH',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'Bobby', role: 'admin' }),
    });
    expect(((await uPatch.json()) as { user: { displayName: string; role: string } }).user.displayName).toBe('Bobby');
    const uDel = await fetch(`${server.url}/admin/api/users/${bobId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1' },
    });
    expect(uDel.status).toBe(200);

    // Webhooks logs & test
    const whCreate = await fetch(`${server.url}/admin/api/webhooks`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Test Hook', targetUrl: '', agentId: 'main' }),
    });
    const whId = ((await whCreate.json()) as { id: string }).id;
    const whTest = await fetch(`${server.url}/admin/api/webhooks/${whId}/test`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(whTest.status).toBe(200);
    const whLogs = await fetch(`${server.url}/admin/api/webhooks/${whId}/logs`, { headers: { Cookie: adminCookie } });
    expect(((await whLogs.json()) as { logs: unknown[] }).logs.length).toBeGreaterThanOrEqual(1);

    // Backup export + import
    const bExp = await fetch(`${server.url}/admin/api/backup/export`, { headers: { Cookie: adminCookie } });
    const bundle = (await bExp.json()) as { version: number; checksumSha256: string };
    expect(bundle.version).toBe(1);
    expect(bundle.checksumSha256).toHaveLength(64);
    const bImp = await fetch(`${server.url}/admin/api/backup/import`, {
      method: 'POST',
      headers: { Cookie: adminCookie, 'x-rokbot-csrf': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(bundle),
    });
    expect(bImp.status).toBe(200);
  });

  it('supports skills revisions/restore, automations CRUD+run, proactive per-bot, and all Android Java parity endpoints', async () => {
    // 1. Skills revisions & restore
    const sCreate = await fetch(`${server.url}/local/skills`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', name: 'Deploy Skill', content: 'v1 content' }),
    });
    expect(sCreate.status).toBe(201);
    const skillId = ((await sCreate.json()) as { skill: { id: string } }).skill.id;

    await fetch(`${server.url}/local/skills/${skillId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'v2 content' }),
    });
    const revsRes = await fetch(`${server.url}/local/skills/${skillId}/revisions`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const revs = ((await revsRes.json()) as { revisions: { id: string; version: number }[] }).revisions;
    expect(revs.length).toBe(2);
    const v1Rev = revs.find((r) => r.version === 1)!;

    const restRes = await fetch(`${server.url}/local/skills/${skillId}/restore`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ revisionId: v1Rev.id }),
    });
    expect(((await restRes.json()) as { content: string; version: number }).content).toBe('v1 content');

    // 2. Automations CRUD + run
    const aCreate = await fetch(`${server.url}/local/automations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', name: 'Morning Brief', cron: '0 9 * * *', prompt: 'morning status' }),
    });
    expect(aCreate.status).toBe(201);
    const autoId = ((await aCreate.json()) as { automation: { id: string } }).automation.id;
    const aRun = await fetch(`${server.url}/local/automations/${autoId}/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(aRun.status).toBe(200);
    await server.kernel.drainAgent('main');
    const aDel = await fetch(`${server.url}/local/automations/${autoId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(aDel.status).toBe(200);

    // 3. Proactive per-bot & Android TaskProgressModel bundle
    const pBotPut = await fetch(`${server.url}/local/agents/main/proactive`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, mode: 'active', maxDailyMessages: 8 }),
    });
    expect(pBotPut.status).toBe(200);
    const pBotTest = await fetch(`${server.url}/local/agents/main/proactive/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hint: 'Check status' }),
    });
    expect(((await pBotTest.json()) as { decision: string }).decision).toBe('sent');
    await server.kernel.drainAgent('main');

    const proSettingsRes = await fetch(`${server.url}/local/proactive/settings`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(proSettingsRes.status).toBe(200);
    const proSettings = (await proSettingsRes.json()) as {
      settings: { defaults: { maxDailyPerBot: number } };
      bots: { agentId: string; persona: { archetype: string } }[];
    };
    expect(proSettings.settings.defaults.maxDailyPerBot).toBeGreaterThan(0);
    expect(proSettings.bots.some((b) => b.agentId === 'main')).toBe(true);

    // 4. Usage & UsageReport matching Android UsageModel.java & UsageReport.java
    const uRes = await fetch(`${server.url}/local/usage?timeZone=Asia/Shanghai`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(uRes.status).toBe(200);
    const uJson = (await uRes.json()) as { periods: { id: string; buckets: unknown[] }[] };
    expect(uJson.periods.map((p) => p.id)).toEqual(['today', '7d', '30d']);
    expect(uJson.periods[0]!.buckets.length).toBe(24);

    const repRes = await fetch(`${server.url}/local/usage/report?timeZone=Asia/Shanghai&range=7d`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(repRes.status).toBe(200);
    const repJson = (await repRes.json()) as {
      version: number;
      range: { id: string };
      totals: { requests: number };
      dimensions: { model: unknown[] };
      requests: { items: unknown[] };
    };
    expect(repJson.version).toBe(2);
    expect(repJson.range.id).toBe('7d');
    expect(repJson.totals.requests).toBeGreaterThan(0);
    expect(repJson.dimensions.model.length).toBeGreaterThan(0);
    expect(repJson.requests.items.length).toBeGreaterThan(0);

    // 5. Migrate & Android Updates & Suggestions & Plugins Marketplace
    const migRes = await fetch(`${server.url}/local/migrate`, { headers: { Authorization: `Bearer ${token}` } });
    expect(migRes.status).toBe(200);
    const tokRes = await fetch(`${server.url}/local/migrate/tokens`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Phone', scope: 'single' }),
    });
    expect(tokRes.status).toBe(201);

    const updRes = await fetch(`${server.url}/local/updates/android.json`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(updRes.status).toBe(200);
    const updJson = (await updRes.json()) as { schema: string; packageName: string; apkSha256: string };
    expect(updJson.schema).toBe('rokbot-android-native-update/v1');
    expect(updJson.packageName).toBe('dev.rokbot.app');
    expect(updJson.apkSha256).toHaveLength(64);

    const sugRes = await fetch(`${server.url}/local/suggestions/settings`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(sugRes.status).toBe(200);

    const mktRes = await fetch(`${server.url}/local/plugins/marketplace`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(mktRes.status).toBe(200);
    expect(((await mktRes.json()) as { items: { id: string }[] }).items.some((i) => i.id === 'cua-driver')).toBe(false);

    // 6. POST /local/agents/:id/tool-permissions & cleanroom SetRokBotMcpToolPermissions
    const postPermRes = await fetch(`${server.url}/local/agents/main/tool-permissions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultLevel: 'ask', tools: { fs_list_dir: 'allow' } }),
    });
    expect(postPermRes.status).toBe(200);
    expect(((await postPermRes.json()) as { tools: Record<string, string> }).tools.fs_list_dir).toBe('allow');

    const rpcPermRes = await fetch(`${server.url}/local/mobile-rpc/SetRokBotMcpToolPermissions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', tools: { git_status: 'allow' } }),
    });
    expect(rpcPermRes.status).toBe(200);
    expect(((await rpcPermRes.json()) as { ok: boolean; permissions: { tools: Record<string, string> } }).permissions.tools.git_status).toBe('allow');
  });
});
