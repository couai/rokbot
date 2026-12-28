import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { detectOsSandboxBackend, resetOsSandboxBackendCache } from '../src/box/os-sandbox.js';

/**
 * Background `box_exec` (`background: true`) must be wrapped with the same OS
 * sandbox as the foreground path (fixed in `eda6850`): under
 * `ROKBOT_HOST_SANDBOX=workspace-write` a background job of a workspaceDir-scoped
 * bot cannot write into the shared host workspace root.
 */
describe('background box_exec vs OS sandbox', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  it('background job is wrapped with the OS sandbox under ROKBOT_HOST_SANDBOX=workspace-write', async () => {
    if (detectOsSandboxBackend() === 'none') return;

    const prevSandboxEnv = process.env.ROKBOT_HOST_SANDBOX;
    process.env.ROKBOT_HOST_SANDBOX = 'workspace-write';
    resetOsSandboxBackendCache();
    cleanups.push(() => {
      if (prevSandboxEnv === undefined) delete process.env.ROKBOT_HOST_SANDBOX;
      else process.env.ROKBOT_HOST_SANDBOX = prevSandboxEnv;
      resetOsSandboxBackendCache();
    });

    const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.tmp-bg-sbx-'));
    cleanups.push(async () => { fs.rmSync(tmpRoot, { recursive: true, force: true }); });

    const dataDir = path.join(tmpRoot, 'data');
    const wsDir = path.join(tmpRoot, 'workspace');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    const server: HostServer = createHostServer({
      dataDir, port: 0, forceDemoLlm: true, boxMode: 'host',
      hostBoxWorkspaceDir: wsDir, hostBoxAllowedRoots: [], hostBoxGuiEnabled: false,
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
    await server.start(false);
    cleanups.push(async () => { await server.stop(); });

    const base = server.db.getAgentRecord('main')!;
    const now = Date.now();
    server.db.insertAgent({
      ...base, id: 'bot-bg', name: 'BG', title: 'BG', ownerUserId: admin.id,
      visibility: 'private', createdAtMs: now, updatedAtMs: now,
    });
    const scoped = path.join(wsDir, 'scoped');
    fs.mkdirSync(scoped, { recursive: true });
    const reg = server.db.getJsonScope<any>('box_registry', {}) ?? {};
    server.db.setJsonScope('box_registry', {
      ...reg,
      botWorkspaceDirs: { ...(reg.botWorkspaceDirs ?? {}), 'bot-bg': scoped },
    });

    const botHome = path.join(dataDir, 'agents', 'bot-bg', 'host-home');
    const leak = path.join(wsDir, 'bg-leak.txt');
    const own = path.join(scoped, 'bg-own.txt');
    const homeFile = path.join(botHome, 'bg-home.txt');
    await server.kernel.tools.execute('bot-bg', admin.id, 'box_exec', {
      command: `echo x > "${leak}" && echo LEAKED || echo BLOCKED; echo x > "${homeFile}" && echo HOME_OK; echo x > "${own}" && echo OWN_OK`,
      background: true,
    });

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !fs.existsSync(own)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    // Give a (wrongly) unsandboxed child the same chance to leak after `own` exists.
    await new Promise((r) => setTimeout(r, 300));

    expect(fs.existsSync(leak)).toBe(false);
    expect(fs.existsSync(homeFile)).toBe(true);
    expect(fs.existsSync(own)).toBe(true);
  });
});
