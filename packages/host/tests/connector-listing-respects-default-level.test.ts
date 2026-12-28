import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

/**
 * Issue #489: a bot with `default_level: deny` must not get tools advertised in
 * its tool list that `resolveToolPermission` would refuse at call time.
 *
 * Scope (per maintainer): only box-policy kernel tools
 * (BOX_MUTATING_TOOLS / BOX_READ_ONLY_TOOLS / BOX_POLICY_EXTRA_TOOLS / box_gui_action)
 * follow the full box permission chain. Other kernel tools (SendToUser,
 * ListAgents, ...) are unaffected by defaultLevel.
 */
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function setupHost() {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.tmp-listing-dl-'));
  cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const dataDir = path.join(tmpRoot, 'data');
  const wsDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });

  const server: HostServer = createHostServer({
    dataDir,
    port: 0,
    forceDemoLlm: true,
    boxMode: 'host',
    hostBoxWorkspaceDir: wsDir,
    hostBoxAllowedRoots: [],
    hostBoxGuiEnabled: false,
  });
  cleanups.push(async () => { await server.stop(); });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
  await server.start(false);

  const now = Date.now();
  const base = server.db.getAgentRecord('main')!;
  server.db.insertAgent({
    ...base, id: 'bot-listing-1', name: 'Lister', title: 'Lister',
    ownerUserId: admin.id, visibility: 'private', createdAtMs: now, updatedAtMs: now,
  });
  return { server, admin, wsDir };
}

describe('tool listing respects bot default_level (#489)', () => {
  it('hides box-policy kernel tools when default_level is deny, keeps them when allow', async () => {
    const { server, admin } = await setupHost();
    const botId = 'bot-listing-1';

    server.connectors.setBotToolPermissions(botId, { defaultLevel: 'deny' });
    const denied = server.kernel.tools.getToolsForAgent(botId).map((t) => t.name);
    for (const name of ['box_read_file', 'box_exec', 'box_write_file', 'box_grep', 'box_list_files']) {
      expect(denied).not.toContain(name);
    }
    // non-box kernel tools stay
    expect(denied).toContain('SendToUser');
    expect(denied).toContain('ListAgents');

    const blocked = server.kernel.tools.checkAutoReview(botId, admin.id, 'box_read_file', { path: 'x' });
    expect(blocked.blocked).toBe(true);

    server.connectors.setBotToolPermissions(botId, { defaultLevel: 'allow' });
    const allowed = server.kernel.tools.getToolsForAgent(botId).map((t) => t.name);
    expect(allowed).toContain('box_read_file');
  });

  it('an explicit per-tool allow overrides default_level deny; connectors["box"] allow too', async () => {
    const { server, admin } = await setupHost();
    const botId = 'bot-listing-1';

    server.connectors.setBotToolPermissions(botId, {
      defaultLevel: 'deny',
      tools: { box_read_file: 'allow' },
    });
    const listed = server.kernel.tools.getToolsForAgent(botId).map((t) => t.name);
    expect(listed).toContain('box_read_file');
    expect(listed).not.toContain('box_exec');

    server.connectors.setBotToolPermissions(botId, {
      defaultLevel: 'deny',
      tools: { box_read_file: null },
      connectors: { box: 'allow' },
    });
    const listed2 = server.kernel.tools.getToolsForAgent(botId).map((t) => t.name);
    expect(listed2).toContain('box_exec');
    expect(listed2).toContain('box_read_file');

    // 'ask' still keeps the tool in the list
    server.connectors.setBotToolPermissions(botId, {
      defaultLevel: 'deny',
      connectors: { box: null },
    });
    server.connectors.setBotToolPermissions(botId, { defaultLevel: 'ask' });
    const listed3 = server.kernel.tools.getToolsForAgent(botId).map((t) => t.name);
    expect(listed3).toContain('box_read_file');
  });

  it('connector tools also respect default_level deny (fixed in #488)', async () => {
    const { server } = await setupHost();
    const botId = 'bot-listing-1';
    server.connectors.installConnector({
      id: 'conn-mcp-a', name: 'MCP A', kind: 'mcp-http', category: 'other',
      url: 'http://127.0.0.1:9/mcp', enabled: true,
      tools: [{ name: 'a_tool', description: 'A', inputSchema: { type: 'object', properties: {} }, enabled: true }],
    });
    server.connectors.setBotToolPermissions(botId, { defaultLevel: 'deny' });
    const listed = server.kernel.tools.getToolsForAgent(botId).map((t) => t.name);
    expect(listed).not.toContain('a_tool');
  });
});
