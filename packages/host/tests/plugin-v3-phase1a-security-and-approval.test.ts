import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getPluginEngine } from '../src/plugins/engine.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function bootTestHost() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-plg-p1a-'));
  const server: HostServer = createHostServer({
    dataDir: tmpDir,
    port: 0,
    host: '127.0.0.1',
    boxMode: 'none',
    forceDemoLlm: false,
  });
  const adminUser = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'admin-password-123',
  });
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const adminLogin = server.auth.login(
    { username: 'admin', password: 'admin-password-123', deviceName: 'admin-dev', platform: 'web' },
    server.url,
  );
  const adminSessionRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
  });
  const adminCookie = (adminSessionRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  const memberUser = server.auth.createUser({
    username: 'member1',
    password: 'member-password-123',
    displayName: 'Member 1',
    role: 'member',
  });
  const memberLogin = server.auth.login(
    { username: 'member1', password: 'member-password-123', deviceName: 'member-dev', platform: 'web' },
    server.url,
  );
  return {
    server,
    tmpDir,
    adminUser,
    adminToken: adminLogin.token,
    adminCookie,
    memberUser,
    memberToken: memberLogin.token,
  };
}

describe('Plugin Platform v3 Phase 1A: security, approvals, and honest error handling', () => {
  it('prevents omitted agentId from defaulting to main on /action and /command and rejects unknown/disabled plugins', async () => {
    const { server, adminToken, memberToken, memberUser } = await bootTestHost();
    const engine = getPluginEngine(server.db, { bus: server.bus });

    engine.createCustomPlugin({
      manifest: {
        id: 'acme-echo-check',
        name: { zh: 'Acme 测试', en: 'Acme Check' },
        description: { zh: '测试', en: 'Test' },
        version: '1.0.0',
        category: 'productivity',
        icon: 'puzzle',
        permissions: ['ui:slots', 'tools:register'],
        tools: [
          {
            name: 'plugin_acme_write',
            description: 'Write something',
            parameters: { type: 'object', properties: { note: { type: 'string' } } },
          },
        ],
        ui: {
          slots: [
            {
              id: 'btn-run',
              slot: 'chat.header.actions',
              title: { zh: '运行', en: 'Run' },
              kind: 'button',
              actionId: 'do-something',
            },
          ],
        },
      },
    });

    // Clear auto-provisioned member bot to verify member with NO bot does NOT fall back to 'main'
    const autoMemberBots = server.db.listAgentRecordsForUser(memberUser.id, 'member');
    expect(autoMemberBots.length).toBeGreaterThan(0);
    const savedMemberBot = autoMemberBots[0]!;
    for (const b of autoMemberBots) {
      server.db.db.prepare('DELETE FROM agents WHERE id = ?').run(b.id);
    }

    const actionRes = await fetch(`${server.url}/local/plugins/acme-echo-check/action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ actionId: 'do-something' }),
    });
    expect(actionRes.status).toBe(200);
    const actionJson = (await actionRes.json()) as {
      ok: boolean;
      code?: string;
      data: { agentId: string };
    };
    expect(actionJson.ok).toBe(false);
    expect(actionJson.code).toBe('PLUGIN_ACTION_UNHANDLED');
    expect(actionJson.data.agentId).toBe('');

    // Member explicitly targeting admin's 'main' gets 404 (anti-enumeration via assertAgentAccess)
    const forbiddenRes = await fetch(`${server.url}/local/plugins/acme-echo-check/action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ actionId: 'do-something', agentId: 'main' }),
    });
    expect(forbiddenRes.status).toBe(404);

    // /command returns 404 for unknown plugin and 403 for disabled plugin
    const missingCmd = await fetch(`${server.url}/local/plugins/local/no-such-plugin/command`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'ping' }),
    });
    expect(missingCmd.status).toBe(404);

    engine.togglePlugin('acme-echo-check', false);
    const disabledCmd = await fetch(`${server.url}/local/plugins/local/acme-echo-check/command`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'do-something' }),
    });
    expect(disabledCmd.status).toBe(403);

    // Re-enable and verify member omitting agentId resolves to member's OWN first bot, never 'main'
    server.db.insertAgent(savedMemberBot);
    const memberBot = savedMemberBot;
    engine.togglePlugin('acme-echo-check', true);
    const ownCmd = await fetch(`${server.url}/local/plugins/local/acme-echo-check/command`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'do-something' }),
    });
    expect(ownCmd.status).toBe(200);
    const ownJson = (await ownCmd.json()) as {
      ok: boolean;
      data: { result: { ok: boolean; code?: string; data: { agentId: string } } };
    };
    expect(ownJson.ok).toBe(false);
    expect(ownJson.data.result.code).toBe('PLUGIN_ACTION_UNHANDLED');
    expect(ownJson.data.result.data.agentId).toBe(memberBot.id);
    expect(ownJson.data.result.data.agentId).not.toBe('main');

    // Unimplemented plugin tool returns explicit isError: true outside demo mode
    const toolRes = await engine.executeTool('main', memberUser.id, 'plugin_acme_write', { note: 'hello' });
    expect(toolRes.isError).toBe(true);
    expect(toolRes.output).toMatchObject({
      ok: false,
      code: 'PLUGIN_TOOL_UNIMPLEMENTED',
      pluginId: 'acme-echo-check',
      toolName: 'plugin_acme_write',
    });
  });

  it('routes plugin tools through resolveToolPermission for default ask, plugin-level deny, and global block', async () => {
    const { server, adminUser } = await bootTestHost();
    const engine = getPluginEngine(server.db, { bus: server.bus });

    engine.createCustomPlugin({
      manifest: {
        id: 'acme-approval',
        name: { zh: '审批插件', en: 'Approval Plugin' },
        description: { zh: '测试审批', en: 'Approval test' },
        version: '1.0.0',
        category: 'productivity',
        icon: 'shield',
        permissions: ['tools:register'],
        tools: [
          {
            name: 'plugin_acme_mutate',
            description: 'Mutating action',
            parameters: { type: 'object', properties: { target: { type: 'string' } } },
          },
        ],
      },
    });

    // 1. Third-party non-read-only tool requires approval by default when Bot default is ask
    const defaultCheck = server.kernel.tools.checkAutoReview(
      'main',
      adminUser.id,
      'plugin_acme_mutate',
      { target: 'doc-1' },
      'req-1',
    );
    expect(defaultCheck.blocked).toBeFalsy();
    expect(defaultCheck.required).toBe(true);
    expect(defaultCheck.approvalType).toBe('auto-review-approval');

    // 2. Explicit tool-level allow bypasses ask
    server.connectors.setBotToolPermissions('main', { tools: { plugin_acme_mutate: 'allow' } });
    const allowCheck = server.kernel.tools.checkAutoReview(
      'main',
      adminUser.id,
      'plugin_acme_mutate',
      { target: 'doc-1' },
      'req-2',
    );
    expect(allowCheck.required).toBe(false);
    expect(allowCheck.blocked).toBeFalsy();

    // 3. Plugin-level deny hides tool from getToolsForAgent and blocks auto-review
    server.connectors.setBotToolPermissions('main', {
      tools: { plugin_acme_mutate: 'inherit' },
      connectors: { 'plugin:acme-approval': 'deny' },
    });
    expect(server.kernel.tools.getToolsForAgent('main').some((t) => t.name === 'plugin_acme_mutate')).toBe(false);
    const denyCheck = server.kernel.tools.checkAutoReview(
      'main',
      adminUser.id,
      'plugin_acme_mutate',
      { target: 'doc-1' },
      'req-3',
    );
    expect(denyCheck.blocked).toBe(true);

    // 4. Host-global admin block rule overrides even explicit tool allow
    server.connectors.setBotToolPermissions('main', {
      tools: { plugin_acme_mutate: 'allow' },
      connectors: { 'plugin:acme-approval': 'inherit' },
    });
    const rule = server.connectors.createAutoApproveRule({
      name: 'Block dangerous target',
      instruction: 'forbidden-target',
      action: 'block',
      ownerUserId: null,
      toolNames: ['plugin_acme_mutate'],
    });
    const globalBlockCheck = server.kernel.tools.checkAutoReview(
      'main',
      adminUser.id,
      'plugin_acme_mutate',
      { target: 'forbidden-target' },
      'req-4',
    );
    expect(globalBlockCheck.blocked).toBe(true);
    expect(globalBlockCheck.reason).toContain(rule.name);
  });

  it('funnels /admin/api/plugins/custom, /toggle, and /uninstall through PluginEngine', async () => {
    const { server, adminCookie, tmpDir } = await bootTestHost();
    const engine = getPluginEngine(server.db, { bus: server.bus });

    // Invalid manifest rejected by PluginEngine validation
    const invalidRes = await fetch(`${server.url}/admin/api/plugins/custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: adminCookie },
      body: JSON.stringify({
        manifest: {
          id: 'INVALID ID!',
          name: 'Bad',
        },
      }),
    });
    expect(invalidRes.status).toBe(400);

    // Valid custom plugin installed via admin route
    const createRes = await fetch(`${server.url}/admin/api/plugins/custom`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: adminCookie },
      body: JSON.stringify({
        manifest: {
          id: 'admin-routed-plg',
          name: { zh: '管理插件', en: 'Admin Routed' },
          version: '1.0.0',
          category: 'ui',
        },
      }),
    });
    expect(createRes.status).toBe(200);
    const pluginDir = path.join(tmpDir, 'plugins', 'admin-routed-plg');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'marker.txt'), 'ok', 'utf8');

    // Toggle off also sets running = false via PluginEngine
    const toggleRes = await fetch(`${server.url}/admin/api/plugins/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: adminCookie },
      body: JSON.stringify({ pluginId: 'admin-routed-plg', enabled: false }),
    });
    expect(toggleRes.status).toBe(200);
    const toggled = engine.getInstalled('admin-routed-plg');
    expect(toggled?.enabled).toBe(false);
    expect(toggled?.running).toBe(false);

    // Uninstall removes both DB row and disk directory via PluginEngine
    const uninstallRes = await fetch(`${server.url}/admin/api/plugins/uninstall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: adminCookie },
      body: JSON.stringify({ pluginId: 'admin-routed-plg' }),
    });
    expect(uninstallRes.status).toBe(200);
    expect(engine.getInstalled('admin-routed-plg')).toBeNull();
    // Disk cleanup is fire-and-forget async inside PluginEngine.uninstallPlugin; allow brief flush
    await new Promise((r) => setTimeout(r, 50));
    expect(fs.existsSync(pluginDir)).toBe(false);
  });
});
