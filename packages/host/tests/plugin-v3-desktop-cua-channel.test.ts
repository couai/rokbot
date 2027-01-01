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

async function setupServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-desk-plg-'));
  tmpDirs.push(dataDir);
  const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
  servers.push(server);
  await server.start(false);
  server.auth.setupFirstRun({ username: 'admin', displayName: 'Admin', password: 'password123' });
  const adminToken = server.auth.login(
    { deviceName: 'Admin Desktop', platform: 'desktop', clientDeviceId: 'adm-desk', username: 'admin', password: 'password123' },
    server.url,
  ).token;
  const alice = server.auth.createUser({
    username: 'alice',
    displayName: 'Alice',
    password: 'password123',
    role: 'member',
  });
  const aliceToken = server.auth.login(
    { deviceName: 'Alice Desktop', platform: 'desktop', clientDeviceId: 'ali-desk', username: 'alice', password: 'password123' },
    server.url,
  ).token;
  const adminUser = server.db.getUserByUsername('admin')!;
  const mainBot = server.db.getAgentRecord('main')!;
  server.db.insertAgent({
    ...mainBot,
    id: 'alice-bot',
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
    adminUser,
    alice,
    adminHeaders: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    aliceHeaders: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
  };
}

describe('Plugin Platform v3: Host <-> Desktop CuaRelay plugin channel', () => {
  it('registers desktop pluginTools, enforces owner isolation and approval defaults, and dispatches full pending->result round-trip', async () => {
    const { server, adminUser, alice, aliceHeaders } = await setupServer();

    // Alice registers her desktop computer with 1 readOnly + 1 mutating plugin tool (CUA disabled!)
    const regRes = await fetch(`${server.url}/local/computers/register`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({
        id: 'desk-alice',
        label: 'Alice Mac',
        platform: 'darwin',
        cuaEnabled: false,
        cuaReady: false,
        pluginTools: [
          {
            pluginId: 'local-clip',
            pluginName: 'Local Clip',
            name: 'read_clip',
            namespacedName: 'plg_local_clip_read_clip',
            description: 'Read clipboard text',
            inputSchema: { type: 'object', properties: {} },
            readOnlyHint: true,
          },
          {
            pluginId: 'local-clip',
            pluginName: 'Local Clip',
            name: 'write_clip',
            namespacedName: 'plg_local_clip_write_clip',
            description: 'Write clipboard text',
            inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
            readOnlyHint: false,
          },
        ],
      }),
    });
    expect(regRes.status).toBe(201);

    // Alice's bot sees her desktop plugin tools; admin's main bot does NOT (strict owner isolation)
    const aliceTools = server.kernel.tools.getToolsForAgent('alice-bot', { userId: alice.id }).map((t) => t.name);
    expect(aliceTools).toContain('plg_local_clip_read_clip');
    expect(aliceTools).toContain('plg_local_clip_write_clip');

    const adminTools = server.kernel.tools.getToolsForAgent('main', { userId: adminUser.id }).map((t) => t.name);
    expect(adminTools).not.toContain('plg_local_clip_read_clip');

    // Fail-closed desktop plugin defaults: untrusted readOnlyHint is stripped and approval is required unless granted
    expect(server.kernel.tools.isReadOnlyTool('alice-bot', 'plg_local_clip_read_clip', {}, { userId: alice.id })).toBe(false);
    expect(server.kernel.tools.isReadOnlyTool('alice-bot', 'plg_local_clip_write_clip', {}, { userId: alice.id })).toBe(false);
    expect(
      server.kernel.tools.checkAutoReview('alice-bot', alice.id, 'plg_local_clip_read_clip', {}).required,
    ).toBe(true);
    expect(
      server.kernel.tools.checkAutoReview('alice-bot', alice.id, 'plg_local_clip_write_clip', { text: 'hi' }).required,
    ).toBe(true);

    // Full tool call round-trip even while cuaEnabled === false
    const execPromise = server.kernel.tools.execute('alice-bot', alice.id, 'plg_local_clip_read_clip', {});
    let polledCmd: { requestId: string; action: string; args: Record<string, unknown> } | null = null;
    for (let i = 0; i < 30; i++) {
      const pRes = (await (
        await fetch(`${server.url}/local/computers/desk-alice/cua/pending`, { headers: aliceHeaders })
      ).json()) as { commands: Array<{ requestId: string; action: string; args: Record<string, unknown> }> };
      if (pRes.commands.length > 0) {
        polledCmd = pRes.commands[0]!;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(polledCmd).toBeTruthy();
    expect(polledCmd?.action).toBe('plugin_command');
    expect(polledCmd?.args.pluginId).toBe('local-clip');
    expect(polledCmd?.args.tool).toBe('read_clip');

    const submitRes = await fetch(`${server.url}/local/computers/desk-alice/cua/result`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({
        requestId: polledCmd!.requestId,
        ok: true,
        action: 'plugin_command',
        result: { data: { text: 'copied-from-mac' } },
      }),
    });
    expect(submitRes.status).toBe(200);

    const execOut = await execPromise;
    expect(execOut.isError).toBeFalsy();
    expect(execOut.output).toEqual({ text: 'copied-from-mac' });

    // Offline computer returns clear error instead of hanging
    server.db.db.prepare('UPDATE registered_computers SET connected = 0 WHERE id = ?').run('desk-alice');
    const offlineOut = await server.cuaRelay.dispatchPluginCommand(
      'desk-alice',
      { pluginId: 'local-clip', command: 'tool', tool: 'read_clip', input: {} },
      5_000,
      { userId: alice.id, role: 'member' },
    );
    expect(offlineOut.ok).toBe(false);
    expect(offlineOut.error).toMatch(/offline/i);
  });
});
