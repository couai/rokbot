import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { detectOsSandboxBackend, resetOsSandboxBackendCache } from '../src/box/os-sandbox.js';

/**
 * Pins the shell (`box_exec`) confinement behaviour of an explicit per-bot
 * `workspaceDir` (#455 / PR #458), as confirmed by the maintainer:
 *
 * - `workspaceDir` restricts the file tools and the default `cwd`;
 * - shell confinement requires the OS sandbox: `ROKBOT_HOST_SANDBOX=workspace-write`
 *   (bwrap on Linux / Seatbelt on macOS);
 * - without the sandbox `box_exec` can read and write outside `workspaceDir`
 *   (case (b) below is CURRENT behaviour, NOT desired - it exists to pin it
 *   so a future fix flips the expectation);
 * - with `workspace-write` only writes are confined (`--ro-bind / /`): reads of
 *   shared files still work, and `os.tmpdir()` stays writable;
 * - background `box_exec` (`background: true`) is wrapped in `wrapCommandWithOsSandbox`
 *   as well (packages/host/src/kernel/tools.ts), so both foreground and background
 *   `box_exec` honor `ROKBOT_HOST_SANDBOX=workspace-write`; see
 *   `background-box-exec-sandbox.test.ts` for the background coverage.
 *
 * NOTE: the test root must NOT live under `os.tmpdir()`: bwrap always binds
 * tmpdir writable, which would mask the write boundary being tested.
 */
describe('Per-bot workspaceDir: shell (box_exec) confinement', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost(envOverrides: Record<string, string | undefined> = {}) {
    const prevEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(envOverrides)) {
      prevEnv[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetOsSandboxBackendCache();

    const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.tmp-455-shell-'));
    const dataDir = path.join(tmpRoot, 'data');
    const wsDir = path.join(tmpRoot, 'workspace');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'shared-root.txt'), 'root-shared', 'utf8');

    const server: HostServer = createHostServer({
      dataDir,
      port: 0,
      forceDemoLlm: true,
      boxMode: 'host',
      hostBoxWorkspaceDir: wsDir,
      hostBoxAllowedRoots: [],
      hostBoxGuiEnabled: false,
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
    await server.start(false);

    const loginRes = await fetch(`${server.url}/admin/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
    });
    const adminCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

    const createBot = (id: string, name: string) => {
      const base = server.db.getAgentRecord('main')!;
      const now = Date.now();
      server.db.insertAgent({
        ...base,
        id,
        name,
        title: name,
        ownerUserId: admin.id,
        visibility: 'private',
        createdAtMs: now,
        updatedAtMs: now,
      });
      return server.db.getAgentRecord(id)!;
    };

    const adminJson = async (method: string, route: string, body?: unknown) => {
      const res = await fetch(`${server.url}/admin/api${route}`, {
        method,
        headers: {
          Cookie: adminCookie,
          'Content-Type': 'application/json',
          'x-rokbot-csrf': '1',
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return {
        status: res.status,
        json: (await res.json()) as Record<string, unknown>,
      };
    };

    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetOsSandboxBackendCache();
    });

    return { tmpRoot, wsDir, server, admin, createBot, adminJson };
  }

  it('(a) workspace-write: box_exec cannot write the shared root, can write its own workspaceDir', async () => {
    if (detectOsSandboxBackend() === 'none') return; // no OS sandbox available on this runner

    const ctx = await setupHost({ ROKBOT_HOST_SANDBOX: 'workspace-write' });
    const bot = ctx.createBot('bot-sbx', 'Bot Sandbox');
    const scopedDir = path.join(ctx.wsDir, 'scoped-sbx');
    fs.mkdirSync(scopedDir, { recursive: true });

    const put = await ctx.adminJson('PUT', `/bots/${bot.id}/box`, { workspaceDir: scopedDir });
    expect(put.status).toBe(200);

    const leakPath = path.join(ctx.wsDir, 'leak-with-sandbox.txt');
    const ownPath = path.join(scopedDir, 'own.txt');
    const res = await ctx.server.kernel.tools.execute(bot.id, ctx.admin.id, 'box_exec', {
      command: `echo x > ${ownPath} && echo OWN_OK; echo x > ${leakPath} && echo LEAKED || echo BLOCKED`,
    });
    const out = JSON.stringify(res.output);
    expect(out).toContain('OWN_OK');
    expect(fs.existsSync(ownPath)).toBe(true);
    expect(fs.existsSync(leakPath)).toBe(false);
  });

  it('(b) no sandbox: CURRENT behaviour, not desired - box_exec still writes the shared root while file tools are 403', async () => {
    const ctx = await setupHost({ ROKBOT_HOST_SANDBOX: undefined });
    const bot = ctx.createBot('bot-nosbx', 'Bot NoSandbox');
    const scopedDir = path.join(ctx.wsDir, 'scoped-nosbx');
    fs.mkdirSync(scopedDir, { recursive: true });

    const put = await ctx.adminJson('PUT', `/bots/${bot.id}/box`, { workspaceDir: scopedDir });
    expect(put.status).toBe(200);

    // File tools ARE confined to workspaceDir.
    const client = ctx.server.boxManager.getClientForAgent(bot.id, ctx.admin.id)!;
    await expect(client.readFileChunk(path.join(ctx.wsDir, 'shared-root.txt'))).rejects.toMatchObject({ status: 403 });

    // Shell is NOT confined without ROKBOT_HOST_SANDBOX=workspace-write:
    // this currently succeeds - pinning current behaviour, not desired behaviour.
    const leakPath = path.join(ctx.wsDir, 'leak-no-sandbox.txt');
    await ctx.server.kernel.tools.execute(bot.id, ctx.admin.id, 'box_exec', {
      command: `echo x > ${leakPath} && echo LEAKED || echo BLOCKED`,
    });
    expect(fs.existsSync(leakPath)).toBe(true);
  });

  it('(c) workspace-write: box_exec can still write inside os.tmpdir()', async () => {
    if (detectOsSandboxBackend() === 'none') return;

    const ctx = await setupHost({ ROKBOT_HOST_SANDBOX: 'workspace-write' });
    const bot = ctx.createBot('bot-tmp', 'Bot Tmp');
    const scopedDir = path.join(ctx.wsDir, 'scoped-tmp');
    fs.mkdirSync(scopedDir, { recursive: true });

    const put = await ctx.adminJson('PUT', `/bots/${bot.id}/box`, { workspaceDir: scopedDir });
    expect(put.status).toBe(200);

    const tmpFile = path.join(os.tmpdir(), `rokbot-455-tmp-${Date.now()}.txt`);
    cleanups.push(async () => { fs.rmSync(tmpFile, { force: true }); });

    const res = await ctx.server.kernel.tools.execute(bot.id, ctx.admin.id, 'box_exec', {
      command: `echo x > ${tmpFile} && echo TMP_OK || echo TMP_BLOCKED`,
    });
    expect(JSON.stringify(res.output)).toContain('TMP_OK');
    expect(fs.existsSync(tmpFile)).toBe(true);
  });

  it('(d) workspace-write: reading a shared-root file via box_exec still works (only writes are blocked)', async () => {
    if (detectOsSandboxBackend() === 'none') return;

    const ctx = await setupHost({ ROKBOT_HOST_SANDBOX: 'workspace-write' });
    const bot = ctx.createBot('bot-read', 'Bot Read');
    const scopedDir = path.join(ctx.wsDir, 'scoped-read');
    fs.mkdirSync(scopedDir, { recursive: true });

    const put = await ctx.adminJson('PUT', `/bots/${bot.id}/box`, { workspaceDir: scopedDir });
    expect(put.status).toBe(200);

    const res = await ctx.server.kernel.tools.execute(bot.id, ctx.admin.id, 'box_exec', {
      command: `cat ${path.join(ctx.wsDir, 'shared-root.txt')}`,
    });
    expect(JSON.stringify(res.output)).toContain('root-shared');
  });
});
