import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getPluginEngine } from '../src/plugins/engine.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

const servers: HostServer[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(servers.splice(0).map((s) => s.stop()));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function setupServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-plugin-1c-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
  servers.push(server);
  await server.start(false);
  server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const adminToken = server.auth.login(
    { deviceName: 'Admin Mac', platform: 'desktop', clientDeviceId: 'adm-1c', username: 'admin', password: 'password123' },
    server.url,
  ).token;
  const alice = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'password123',
    role: 'member',
  });
  const aliceToken = server.auth.login(
    { deviceName: 'Alice Phone', platform: 'ios', clientDeviceId: 'ali-1c', username: 'alice', password: 'password123' },
    server.url,
  ).token;
  const adminUser = server.db.getUserByUsername('admin')!;
  const mainBot = server.db.getAgentRecord('main')!;
  const aliceBot = { id: 'alice-bot-1' };
  server.db.insertAgent({
    ...mainBot,
    id: aliceBot.id,
    ownerUserId: alice.id,
    name: 'AliceBot',
    title: 'Alice Bot',
    description: '',
    isActive: true,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  });
  return {
    server,
    dataDir,
    adminUser,
    adminToken,
    alice,
    aliceToken,
    aliceBot,
    adminHeaders: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    aliceHeaders: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
  };
}

describe('Plugin Platform v3 Phase 1C: plugin_state, declarative state.* primitives, and zero-code agent-notes', () => {
  it('enforces state CRUD, quotas, cross-plugin/cross-user/cross-agent isolation, permissions, and uninstall cascade', async () => {
    const { server, adminUser, adminHeaders, alice, aliceHeaders, aliceBot } = await setupServer();
    const engine = getPluginEngine(server.db, { bus: server.bus });

    // Plugin with state:read + state:write
    engine.createCustomPlugin({
      manifest: {
        id: 'kv-alpha',
        apiVersion: 3,
        name: { zh: 'Alpha', en: 'Alpha' },
        description: { zh: 'Alpha', en: 'Alpha' },
        version: '1.0.0',
        author: 'Test',
        category: 'productivity',
        icon: 'puzzle',
        permissions: ['state:read', 'state:write'],
      },
    });
    // Plugin with NO state permissions -> fail-closed
    engine.createCustomPlugin({
      manifest: {
        id: 'kv-noperm',
        apiVersion: 3,
        name: { zh: 'NoPerm', en: 'NoPerm' },
        description: { zh: 'NoPerm', en: 'NoPerm' },
        version: '1.0.0',
        author: 'Test',
        category: 'productivity',
        icon: 'puzzle',
        permissions: [],
      },
    });
    // Separate plugin with state permissions -> isolated namespace
    engine.createCustomPlugin({
      manifest: {
        id: 'kv-beta',
        apiVersion: 3,
        name: { zh: 'Beta', en: 'Beta' },
        description: { zh: 'Beta', en: 'Beta' },
        version: '1.0.0',
        author: 'Test',
        category: 'productivity',
        icon: 'puzzle',
        permissions: { state: 'write' },
      },
    });

    // Permission check fail-closed
    expect(
      (await fetch(`${server.url}/local/plugins/kv-noperm/state`, { headers: adminHeaders })).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${server.url}/local/plugins/kv-noperm/state/foo`, {
          method: 'PUT',
          headers: adminHeaders,
          body: JSON.stringify({ value: 'bar' }),
        })
      ).status,
    ).toBe(403);

    // scope=agent without agentId -> 400 (never defaults to 'main')
    expect(
      (await fetch(`${server.url}/local/plugins/kv-alpha/state?scope=agent`, { headers: adminHeaders })).status,
    ).toBe(400);

    // User writes state in kv-alpha
    const put1 = await fetch(`${server.url}/local/plugins/kv-alpha/state/theme`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ value: { mode: 'dark' } }),
    });
    expect(put1.status).toBe(200);

    // Alice cannot see admin's user-scoped state
    const aliceGet = (await (
      await fetch(`${server.url}/local/plugins/kv-alpha/state/theme`, { headers: aliceHeaders })
    ).json()) as Record<string, any>;
    expect(aliceGet.found).toBe(false);

    // Alice cannot access admin's 'main' agent-scoped state (anti-enumeration 404)
    expect(
      (
        await fetch(`${server.url}/local/plugins/kv-alpha/state/memo?scope=agent&agentId=main`, {
          headers: aliceHeaders,
        })
      ).status,
    ).toBe(404);

    // Alice CAN write/read her own bot's state
    expect(
      (
        await fetch(`${server.url}/local/plugins/kv-alpha/state/memo`, {
          method: 'PUT',
          headers: aliceHeaders,
          body: JSON.stringify({ scope: 'agent', agentId: aliceBot.id, value: 'Alice private memo' }),
        })
      ).status,
    ).toBe(200);
    const aliceBotRead = (await (
      await fetch(`${server.url}/local/plugins/kv-alpha/state/memo?scope=agent&agentId=${aliceBot.id}`, {
        headers: aliceHeaders,
      })
    ).json()) as Record<string, any>;
    expect(aliceBotRead.value).toBe('Alice private memo');

    // Cross-plugin isolation: kv-beta cannot see kv-alpha's key
    const betaGet = (await (
      await fetch(`${server.url}/local/plugins/kv-beta/state/theme`, { headers: adminHeaders })
    ).json()) as Record<string, any>;
    expect(betaGet.found).toBe(false);

    // 64 KiB value limit enforced
    const oversized = await fetch(`${server.url}/local/plugins/kv-alpha/state/big`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ value: 'a'.repeat(70 * 1024) }),
    });
    expect(oversized.status).toBe(413);

    // Prototype pollution key rejected
    const protoKey = await fetch(`${server.url}/local/plugins/kv-alpha/state/__proto__`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ value: 1 }),
    });
    expect(protoKey.status).toBe(400);

    // List + prefix filter + delete
    await engine.stateStore.set({
      pluginId: 'kv-alpha',
      ownerUserId: adminUser.id,
      key: 'note/1',
      value: 'hello',
    });
    const listRes = (await (
      await fetch(`${server.url}/local/plugins/kv-alpha/state?prefix=note/`, { headers: adminHeaders })
    ).json()) as { entries: Array<{ key: string }> };
    expect(listRes.entries.map((e) => e.key)).toEqual(['note/1']);

    const delRes = await fetch(`${server.url}/local/plugins/kv-alpha/state/theme`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    expect(delRes.status).toBe(200);
    expect(((await delRes.json()) as { deleted: boolean }).deleted).toBe(true);

    // Uninstall cascades plugin_state rows
    expect(engine.stateStore.list({ pluginId: 'kv-alpha', ownerUserId: alice.id, scope: 'agent', agentId: aliceBot.id })).toHaveLength(1);
    engine.uninstallPlugin('kv-alpha');
    const remaining = server.db.db.prepare('SELECT COUNT(*) AS cnt FROM plugin_state WHERE plugin_id = ?').get('kv-alpha') as { cnt: number };
    expect(remaining.cnt).toBe(0);
  });

  it('runs the zero-code plugins/agent-notes/ manifest end-to-end with readOnly/ask approvals and disabled-UI 404 guard', async () => {
    const { server, dataDir, adminUser, adminHeaders } = await setupServer();
    const engine = getPluginEngine(server.db, { bus: server.bus });

    const exampleDir = path.resolve(process.cwd(), '../../plugins/agent-notes');
    const manifestJson = JSON.parse(fs.readFileSync(path.join(exampleDir, 'rokbot-plugin.json'), 'utf8')) as Record<string, unknown>;
    const installed = engine.createCustomPlugin({ manifest: manifestJson, allowBuiltinOverride: true });
    expect(installed.id).toBe('agent-notes');
    expect(installed.hasUi).toBe(true);

    // Copy manifest + static UI files to <dataDir>/plugins/agent-notes/
    const targetPluginDir = path.join(dataDir, 'plugins', 'agent-notes');
    const targetUiDir = path.join(targetPluginDir, 'ui');
    fs.mkdirSync(targetUiDir, { recursive: true });
    fs.copyFileSync(path.join(exampleDir, 'rokbot-plugin.json'), path.join(targetPluginDir, 'rokbot-plugin.json'));
    for (const file of ['index.html', 'app.js', 'app.css']) {
      fs.copyFileSync(path.join(exampleDir, 'ui', file), path.join(targetUiDir, file));
    }

    // Verify approval defaults: notes_list is readOnly (allow), notes_add is mutating (ask for third-party)
    const listTool = engine.findEnabledTool('agent_notes_list')!;
    const addTool = engine.findEnabledTool('agent_notes_add')!;
    expect(listTool.tool.readOnlyHint).toBe(true);
    expect(addTool.tool.readOnlyHint).toBe(false);
    const addReview = server.kernel.tools.checkAutoReview('main', adminUser.id, 'agent_notes_add', { text: 'Ship Phase 1C' });
    expect(addReview.required).toBe(true);
    expect(addReview.blocked).toBeFalsy();
    const listReview = server.kernel.tools.checkAutoReview('main', adminUser.id, 'agent_notes_list', {});
    expect(listReview.required).toBe(false);
    expect(listReview.blocked).toBeFalsy();

    // Full declarative tool round-trip: add -> list -> remove -> list
    const addRes = await engine.executeTool('main', adminUser.id, 'agent_notes_add', { text: 'Ship Phase 1C', tag: 'v3' });
    expect(addRes.isError).toBeFalsy();
    const addedItem = (addRes.output as { item: { id: string; text: string } }).item;
    expect(addedItem.text).toBe('Ship Phase 1C');

    const listRes = await engine.executeTool('main', adminUser.id, 'agent_notes_list', {});
    expect(listRes.isError).toBeFalsy();
    expect((listRes.output as { value: Array<{ id: string }> }).value).toHaveLength(1);

    const remRes = await engine.executeTool('main', adminUser.id, 'agent_notes_remove', { id: addedItem.id });
    expect(remRes.isError).toBeFalsy();
    expect((remRes.output as { removed: boolean; count: number }).removed).toBe(true);
    expect((remRes.output as { removed: boolean; count: number }).count).toBe(0);

    // Action open-notes returns openPanelUrl
    const actRes = await engine.executeAction('agent-notes', { actionId: 'open-notes', userId: adminUser.id, agentId: 'main' });
    expect(actRes.ok).toBe(true);
    expect(actRes.openPanelUrl).toBe('/plugin-ui/agent-notes/');

    // Static UI loads with sandbox CSP while enabled
    const uiEnabled = await fetch(`${server.url}/plugin-ui/agent-notes/`, { headers: adminHeaders });
    expect(uiEnabled.status).toBe(200);
    expect(uiEnabled.headers.get('content-security-policy')).toContain('sandbox allow-scripts allow-forms');

    // Disabling the plugin blocks disk UI assets with 404
    engine.togglePlugin('agent-notes', false);
    const uiDisabled = await fetch(`${server.url}/plugin-ui/agent-notes/`, { headers: adminHeaders });
    expect(uiDisabled.status).toBe(404);
    const assetDisabled = await fetch(`${server.url}/plugin-ui/agent-notes/ui/app.js`, { headers: adminHeaders });
    expect(assetDisabled.status).toBe(404);
  });
});
