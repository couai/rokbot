import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { detectOsSandboxBackend, resetOsSandboxBackendCache } from '../src/box/os-sandbox.js';

// Scoped workspaces default to OS-enforced read and write boundaries. Only an
// explicit operator opt-out or full-host mode grants access to shared files.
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

  it('(b) default mode confines shell writes and direct reads without an environment flag', async () => {
    const ctx = await setupHost({ ROKBOT_HOST_SANDBOX: undefined });
    const bot = ctx.createBot('bot-nosbx', 'Bot NoSandbox');
    const scopedDir = path.join(ctx.wsDir, 'scoped-nosbx');
    fs.mkdirSync(scopedDir, { recursive: true });

    const put = await ctx.adminJson('PUT', `/bots/${bot.id}/box`, { workspaceDir: scopedDir });
    expect(put.status).toBe(200);

    // File tools ARE confined to workspaceDir.
    const client = ctx.server.boxManager.getClientForAgent(bot.id, ctx.admin.id)!;
    await expect(client.readFileChunk(path.join(ctx.wsDir, 'shared-root.txt'))).rejects.toMatchObject({ status: 403 });

    const leakPath = path.join(ctx.wsDir, 'leak-no-sandbox.txt');
    const res = await ctx.server.kernel.tools.execute(bot.id, ctx.admin.id, 'box_exec', {
      command: `echo x > "${leakPath}" && echo LEAKED || echo BLOCKED`,
    });
    expect(fs.existsSync(leakPath)).toBe(false);
    expect(JSON.stringify(res.output)).toMatch(/BLOCKED|denied/i);
  });

  it('(c) workspace-write: scratch space is local to the bot and Host temporary paths are denied', async () => {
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
      command: `echo x > "${tmpFile}" || echo TMP_BLOCKED; echo x > "$TMPDIR/private.txt" && echo TMP_OK`,
    });
    expect(JSON.stringify(res.output)).toContain('TMP_OK');
    expect(JSON.stringify(res.output)).toContain('TMP_BLOCKED');
    expect(fs.existsSync(tmpFile)).toBe(false);
    expect(fs.readFileSync(path.join(ctx.tmpRoot, 'data', 'agents', bot.id, 'host-home', 'private.txt'), 'utf8')).toBe('x\n');
  });

  it('(d) workspace-write denies shared-root reads in foreground and streaming execution', async () => {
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
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.output)).not.toContain('root-shared');
    const client = ctx.server.boxManager.getClientForAgent(bot.id, ctx.admin.id)!;
    const events = [];
    for await (const e of client.execStream({ cmd: ['/bin/cat', '../shared-root.txt'], sandbox: 'off' })) {
      events.push(e);
    }
    expect(events.some((e) => e.type === 'exit' && e.exitCode !== 0)).toBe(true);
    expect(events.some((e) => e.type === 'stdout')).toBe(false);
  });

  it.each(['opt-out', 'full-fs'])('preserves trusted shell access via %s', async (mode) => {
    const ctx = await setupHost({ ROKBOT_HOST_SANDBOX: mode === 'opt-out' ? '0' : undefined });
    const scoped = path.join(ctx.wsDir, 'scoped');
    fs.mkdirSync(scoped);
    if (mode === 'full-fs') expect((await ctx.adminJson('PUT', '/box/config', { hostFullFs: true })).status).toBe(200);
    expect((await ctx.adminJson('PUT', '/bots/main/box', { workspaceDir: scoped })).status).toBe(200);
    const client = ctx.server.boxManager.getClientForAgent('main', ctx.admin.id)!;
    const trusted = await client.exec({ cmd: 'cat ../shared-root.txt && echo OK > ../trusted.txt' });
    expect(trusted.stdout).toBe('root-shared');
    expect(fs.readFileSync(path.join(ctx.wsDir, 'trusted.txt'), 'utf8')).toBe('OK\n');
  });

  it('contains auto-promoted jobs for their whole lifetime, including Node reads and symlinks', async () => {
    if (detectOsSandboxBackend() === 'none') return;
    const ctx = await setupHost({ ROKBOT_HOST_SANDBOX: undefined, ROKBOT_AUTO_BG_PROMOTE_MS: '50' });
    const bot = ctx.createBot('bot-promote', 'Promote');
    const scoped = path.join(ctx.wsDir, 'scoped');
    fs.mkdirSync(scoped);
    expect((await ctx.adminJson('PUT', `/bots/${bot.id}/box`, { workspaceDir: scoped })).status).toBe(200);
    fs.symlinkSync('../shared-root.txt', path.join(scoped, 'link'));
    fs.writeFileSync(path.join(scoped, 'check.cjs'), [
      "const fs = require('node:fs');",
      "setTimeout(() => {",
      "  try { console.log(fs.readFileSync('link', 'utf8')); } catch { console.log('DENIED'); }",
      "  fs.writeFileSync('own.txt', 'OK');",
      "}, 160);",
    ].join('\n'));
    const result = await ctx.server.kernel.tools.execute(bot.id, ctx.admin.id, 'box_exec', {
      command: 'node check.cjs',
    });
    const out = result.output as { promotedToBackground?: boolean; job?: { jobId: string } };
    expect(out.promotedToBackground).toBe(true);
    const read = () => ctx.server.kernel.backgroundJobs.readJob(bot.id, out.job!.jobId);
    const until = Date.now() + 5_000;
    while (read().job?.status === 'running' && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    expect(read().job?.status).toBe('completed');
    expect(read().output).toContain('DENIED');
    expect(read().output).not.toContain('root-shared');
    expect(fs.readFileSync(path.join(scoped, 'own.txt'), 'utf8')).toBe('OK');
  });
});
