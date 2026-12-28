import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('Per-bot host workspace isolation (#455)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost(
    opts: {
      hostBoxWorkspaceIsolation?: 'shared' | 'isolated';
      hostBoxFullFs?: boolean;
      envOverrides?: Record<string, string | undefined>;
    } = {},
  ) {
    const prevEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(opts.envOverrides ?? {})) {
      prevEnv[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue455-'));
    const dataDir = path.join(tmpRoot, 'data');
    const wsDir = path.join(tmpRoot, 'workspace');
    const extraRoot = path.join(tmpRoot, 'extra-root');
    const outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(extraRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const server: HostServer = createHostServer({
      dataDir,
      port: 0,
      forceDemoLlm: true,
      boxMode: 'host',
      hostBoxWorkspaceDir: wsDir,
      hostBoxAllowedRoots: [extraRoot],
      hostBoxGuiEnabled: false,
      ...(opts.hostBoxWorkspaceIsolation ? { hostBoxWorkspaceIsolation: opts.hostBoxWorkspaceIsolation } : {}),
      ...(opts.hostBoxFullFs !== undefined ? { hostBoxFullFs: opts.hostBoxFullFs } : {}),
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
    });

    return { tmpRoot, dataDir, wsDir, extraRoot, outsideDir, server, admin, createBot, adminJson };
  }

  it('keeps shared workspace behavior by default for backward compatibility', async () => {
    const ctx = await setupHost({
      envOverrides: { ROKBOT_HOST_PER_AGENT_WORKSPACE: undefined },
    });
    const botA = ctx.createBot('bot-a', 'Bot A');

    expect(ctx.server.boxManager.getConfig().hostWorkspaceIsolation).toBe('shared');

    const capsMain = ctx.server.boxManager.resolveExecutionCapabilitiesForAgent('main', ctx.admin.id);
    const capsA = ctx.server.boxManager.resolveExecutionCapabilitiesForAgent(botA.id, ctx.admin.id);
    expect(capsMain.workspaceRoot).toBe(path.resolve(ctx.wsDir));
    expect(capsA.workspaceRoot).toBe(path.resolve(ctx.wsDir));
    expect(capsA.hostAllowedRoots).toEqual([ctx.extraRoot]);

    const boxStatusA = await ctx.server.boxManager.ensureBox(botA.id, { userId: ctx.admin.id });
    expect(boxStatusA.workspaceRoot).toBe(path.resolve(ctx.wsDir));

    const writeA = await ctx.server.kernel.tools.execute(botA.id, ctx.admin.id, 'box_write_file', {
      path: '/workspace/shared-note.txt',
      content: 'hello-shared',
    });
    expect(writeA.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(ctx.wsDir, 'shared-note.txt'), 'utf8')).toBe('hello-shared');

    const readMain = await ctx.server.kernel.tools.execute('main', ctx.admin.id, 'box_read_file', {
      path: '/workspace/shared-note.txt',
    });
    expect((readMain.output as { content: string }).content).toBe('hello-shared');

    // Global hostAllowedRoots remains accessible in shared mode
    fs.writeFileSync(path.join(ctx.extraRoot, 'shared-extra.txt'), 'extra-ok', 'utf8');
    const readExtra = await ctx.server.kernel.tools.execute(botA.id, ctx.admin.id, 'box_read_file', {
      path: path.join(ctx.extraRoot, 'shared-extra.txt'),
    });
    expect((readExtra.output as { content: string }).content).toBe('extra-ok');
  });

  it('activates per-bot isolated workspaces via ROKBOT_HOST_PER_AGENT_WORKSPACE=1 and aligns client, capabilities, ensureBox, and prompts', async () => {
    const ctx = await setupHost({
      envOverrides: { ROKBOT_HOST_PER_AGENT_WORKSPACE: '1' },
    });
    const botA = ctx.createBot('bot-a', 'Bot A');
    const botB = ctx.createBot('bot-b', 'Bot B');

    expect(ctx.server.boxManager.getConfig().hostWorkspaceIsolation).toBe('isolated');

    const expectedRootA = path.join(path.resolve(ctx.wsDir), 'bot-a');
    const expectedRootB = path.join(path.resolve(ctx.wsDir), 'bot-b');

    const capsA = ctx.server.boxManager.resolveExecutionCapabilitiesForAgent(botA.id, ctx.admin.id);
    const capsB = ctx.server.boxManager.resolveExecutionCapabilitiesForAgent(botB.id, ctx.admin.id);
    expect(capsA.workspaceRoot).toBe(expectedRootA);
    expect(capsB.workspaceRoot).toBe(expectedRootB);
    expect(capsA.hostAllowedRoots).toEqual([]);
    expect(capsB.hostAllowedRoots).toEqual([]);

    const ensuredA = await ctx.server.boxManager.ensureBox(botA.id, { userId: ctx.admin.id });
    const ensuredB = await ctx.server.boxManager.ensureBox(botB.id, { userId: ctx.admin.id });
    expect(ensuredA.workspaceRoot).toBe(expectedRootA);
    expect(ensuredB.workspaceRoot).toBe(expectedRootB);

    // Tool descriptions and assembled system prompt reflect the bot's isolated root
    const toolsA = ctx.server.kernel.tools.getToolsForAgent(botA.id, { userId: ctx.admin.id });
    const execSpecA = toolsA.find((t) => t.name === 'box_exec')!;
    expect(execSpecA.description).toContain(expectedRootA);
    expect(execSpecA.description).not.toContain(expectedRootB);

    const assembledA = ctx.server.kernel.prompts.assemble({
      role: 'parent',
      speaker: botA,
      conversation: botA,
      userId: ctx.admin.id,
      boxMode: capsA.boxMode,
      boxAvailable: capsA.boxAvailable,
      boxWorkspaceRoot: capsA.workspaceRoot,
      boxGuiAvailable: capsA.hasGui,
      boxVncAvailable: capsA.hasVnc,
      boxHostname: capsA.hostname,
      boxPlatform: capsA.platform,
      boxArch: capsA.arch,
      hostFullFs: capsA.hostFullFs,
      hostAllowedRoots: capsA.hostAllowedRoots,
      oasisAvailable: false,
    });
    expect(assembledA.prompt).toContain(`Workspace root: \`${expectedRootA}\``);
    expect(assembledA.prompt).toContain(`Filesystem access: scoped to workspace \`${expectedRootA}\`.`);
    expect(assembledA.prompt).not.toContain(ctx.extraRoot);

    // /workspace/x maps to <ws>/<agentId>/x for each bot
    await ctx.server.kernel.tools.execute(botA.id, ctx.admin.id, 'box_write_file', {
      path: '/workspace/x.txt',
      content: 'from-bot-a',
    });
    await ctx.server.kernel.tools.execute(botB.id, ctx.admin.id, 'box_write_file', {
      path: '/workspace/x.txt',
      content: 'from-bot-b',
    });
    expect(fs.readFileSync(path.join(expectedRootA, 'x.txt'), 'utf8')).toBe('from-bot-a');
    expect(fs.readFileSync(path.join(expectedRootB, 'x.txt'), 'utf8')).toBe('from-bot-b');

    // Health fsRoots excludes global hostAllowedRoots
    const clientA = ctx.server.boxManager.getClientForAgent(botA.id, ctx.admin.id)!;
    const healthA = await clientA.health();
    const fsRootsA = healthA.fsRoots as string[];
    expect(fsRootsA.some((r) => r.endsWith(path.join('workspace', 'bot-a')))).toBe(true);
    expect(fsRootsA.some((r) => r.endsWith('extra-root'))).toBe(false);
  });

  it('blocks cross-bot workspace access, .. traversal, symlinks, other agent host-home, and global hostAllowedRoots in isolated mode', async () => {
    const ctx = await setupHost({ hostBoxWorkspaceIsolation: 'isolated' });
    const botA = ctx.createBot('bot-a', 'Bot A');
    const botB = ctx.createBot('bot-b', 'Bot B');

    const rootA = path.join(path.resolve(ctx.wsDir), 'bot-a');
    const rootB = path.join(path.resolve(ctx.wsDir), 'bot-b');
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });
    fs.writeFileSync(path.join(rootB, 'secret.txt'), 'bot-b-secret', 'utf8');
    fs.writeFileSync(path.join(ctx.extraRoot, 'global-secret.txt'), 'global-secret', 'utf8');
    fs.writeFileSync(path.join(ctx.outsideDir, 'outside.txt'), 'outside-secret', 'utf8');

    const homeB = path.join(ctx.dataDir, 'agents', 'bot-b', 'host-home');
    fs.mkdirSync(homeB, { recursive: true });
    fs.writeFileSync(path.join(homeB, 'b-private.txt'), 'home-b-secret', 'utf8');

    // Symlink inside bot-a pointing to bot-b
    fs.symlinkSync(rootB, path.join(rootA, 'link-to-b'));

    const clientA = ctx.server.boxManager.getClientForAgent(botA.id, ctx.admin.id)!;

    // Cross-bot direct path
    await expect(clientA.readFileChunk(path.join(rootB, 'secret.txt'))).rejects.toMatchObject({ status: 403 });
    // .. traversal out of /workspace
    await expect(clientA.readFileChunk('/workspace/../bot-b/secret.txt')).rejects.toMatchObject({ status: 403 });
    // Listing parent shared workspace root
    await expect(clientA.listFiles('/workspace/..')).rejects.toMatchObject({ status: 403 });
    // Symlink escape into bot-b
    await expect(clientA.readFileChunk('/workspace/link-to-b/secret.txt')).rejects.toMatchObject({ status: 403 });
    // Global hostAllowedRoots no longer allowed in isolated mode
    await expect(clientA.readFileChunk(path.join(ctx.extraRoot, 'global-secret.txt'))).rejects.toMatchObject({ status: 403 });
    // Arbitrary outside dir (outside workspaceRoot, agentHomeDir, and os.tmpdir())
    const repoPkg = path.resolve(process.cwd(), 'package.json');
    await expect(clientA.readFileChunk(repoPkg)).rejects.toMatchObject({ status: 403 });
    // Global scratch files are not an implicit grant in isolated mode
    const tmpScratch = path.join(os.tmpdir(), `rokbot-iso-tmp-${Date.now()}.txt`);
    fs.writeFileSync(tmpScratch, 'tmp-ok', 'utf8');
    try {
      await expect(clientA.readFileChunk(tmpScratch)).rejects.toMatchObject({ status: 403 });
      await expect(clientA.writeFileChunk({ path: tmpScratch, data: 'YQ==', offset: 0 })).rejects.toMatchObject({ status: 403 });
      expect(fs.readFileSync(tmpScratch, 'utf8')).toBe('tmp-ok');
      const dangling = path.join(rootA, 'dangling');
      const outside = path.join(ctx.outsideDir, 'created-via-link');
      fs.symlinkSync(outside, dangling);
      await expect(clientA.writeFileChunk({ path: dangling, data: 'YQ==', offset: 0 })).rejects.toMatchObject({ status: 403 });
      await expect(clientA.mkdir(path.join(dangling, 'nested'))).rejects.toMatchObject({ status: 403 });
      await expect(clientA.listFiles(path.join(rootA, 'link-to-b'))).rejects.toMatchObject({ status: 403 });
      expect(fs.existsSync(outside)).toBe(false);
    } finally {
      fs.rmSync(tmpScratch, { force: true });
    }
    // Other bot's host-home
    await expect(clientA.readFileChunk(path.join(homeB, 'b-private.txt'))).rejects.toMatchObject({ status: 403 });

    // Background box_exec also rejects escaping cwd
    const bgRes = await ctx.server.kernel.tools.execute(botA.id, ctx.admin.id, 'box_exec', {
      command: 'pwd',
      cwd: '/workspace/../bot-b',
      background: true,
    });
    expect(bgRes.isError).toBe(true);

    // Own /home/box remains accessible
    const writeHome = await ctx.server.kernel.tools.execute(botA.id, ctx.admin.id, 'box_write_file', {
      path: '/home/box/mine.txt',
      content: 'own-home-ok',
    });
    expect(writeHome.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(ctx.dataDir, 'agents', 'bot-a', 'host-home', 'mine.txt'), 'utf8')).toBe('own-home-ok');

    // Keep botB referenced so unused var warning doesn't arise
    expect(botB.id).toBe('bot-b');
  });

  it('supports switching between shared and isolated via PUT /admin/api/box/config and preserves hostFullFs semantics', async () => {
    const ctx = await setupHost({ hostBoxFullFs: false });
    const botA = ctx.createBot('bot-a', 'Bot A');

    expect(ctx.server.boxManager.resolveExecutionCapabilitiesForAgent(botA.id).workspaceRoot).toBe(path.resolve(ctx.wsDir));

    const badSwitch = await ctx.adminJson('PUT', '/box/config', { hostWorkspaceIsolation: 'bogus' });
    expect(badSwitch.status).toBe(400);

    const switchIsolated = await ctx.adminJson('PUT', '/box/config', { hostWorkspaceIsolation: 'isolated' });
    expect(switchIsolated.status).toBe(200);
    expect((switchIsolated.json.config as { hostWorkspaceIsolation: string }).hostWorkspaceIsolation).toBe('isolated');

    const isolatedRootA = path.join(path.resolve(ctx.wsDir), 'bot-a');
    expect(ctx.server.boxManager.resolveExecutionCapabilitiesForAgent(botA.id).workspaceRoot).toBe(isolatedRootA);

    // Enabling hostFullFs keeps isolated workspaceRoot as /workspace root while allowing host FS outside workspace & os.tmpdir()
    const repoPkg = path.resolve(process.cwd(), 'package.json');
    const blockedBefore = await ctx.server.kernel.tools.execute(botA.id, ctx.admin.id, 'box_read_file', {
      path: repoPkg,
    });
    expect(blockedBefore.isError).toBe(true);

    const enableFullFs = await ctx.adminJson('PUT', '/box/config', { hostFullFs: true });
    expect(enableFullFs.status).toBe(200);
    expect(ctx.server.boxManager.resolveExecutionCapabilitiesForAgent(botA.id).workspaceRoot).toBe(isolatedRootA);

    const readOutside = await ctx.server.kernel.tools.execute(botA.id, ctx.admin.id, 'box_read_file', {
      path: repoPkg,
    });
    expect(readOutside.isError).toBeFalsy();
    expect((readOutside.output as { content: string }).content).toContain('"name"');
    // Protected Host DB still blocked even with hostFullFs=true
    const clientA = ctx.server.boxManager.getClientForAgent(botA.id, ctx.admin.id)!;
    await expect(clientA.readFileChunk(path.join(ctx.dataDir, 'host.sqlite'))).rejects.toMatchObject({ status: 403 });
  });

  it('supports explicit per-bot workspaceDir override via GET/PUT /admin/api/bots/:id/box and preserves backward compatibility', async () => {
    const ctx = await setupHost({ hostBoxWorkspaceIsolation: 'isolated' });
    const botA = ctx.createBot('bot-a', 'Bot A');
    ctx.createBot('bot-b', 'Bot B');

    const customInExtra = path.join(ctx.extraRoot, 'project-a');
    fs.mkdirSync(customInExtra, { recursive: true });
    fs.writeFileSync(path.join(ctx.extraRoot, 'sibling-secret.txt'), 'sibling-secret', 'utf8');

    // Initial GET
    const get0 = await ctx.adminJson('GET', `/bots/${botA.id}/box`);
    expect(get0.status).toBe(200);
    expect(get0.json.executionBoxId).toBeNull();
    expect(get0.json.workspaceDir).toBeNull();
    expect(get0.json.effectiveWorkspaceRoot).toBe(path.join(path.resolve(ctx.wsDir), 'bot-a'));

    // Set workspaceDir only (within hostAllowedRoots)
    const putWs = await ctx.adminJson('PUT', `/bots/${botA.id}/box`, { workspaceDir: customInExtra });
    expect(putWs.status).toBe(200);
    expect(putWs.json.workspaceDir).toBe(path.resolve(customInExtra));
    expect(putWs.json.effectiveWorkspaceRoot).toBe(path.resolve(customInExtra));
    expect(ctx.server.boxManager.resolveExecutionCapabilitiesForAgent(botA.id).workspaceRoot).toBe(path.resolve(customInExtra));

    // Legacy PUT with executionBoxId only MUST preserve workspaceDir
    const putLegacy = await ctx.adminJson('PUT', `/bots/${botA.id}/box`, { executionBoxId: 'host' });
    expect(putLegacy.status).toBe(200);
    expect(putLegacy.json.executionBoxId).toBe('host');
    expect(putLegacy.json.workspaceDir).toBe(path.resolve(customInExtra));

    // Writes to /workspace land in customInExtra, while sibling files in extraRoot remain blocked in isolated mode
    await ctx.server.kernel.tools.execute(botA.id, ctx.admin.id, 'box_write_file', {
      path: '/workspace/custom.txt',
      content: 'custom-ok',
    });
    expect(fs.readFileSync(path.join(customInExtra, 'custom.txt'), 'utf8')).toBe('custom-ok');

    const clientA = ctx.server.boxManager.getClientForAgent(botA.id, ctx.admin.id)!;
    await expect(clientA.readFileChunk(path.join(ctx.extraRoot, 'sibling-secret.txt'))).rejects.toMatchObject({ status: 403 });

    // Clear workspaceDir with null -> keeps executionBoxId: 'host', reverts root to <ws>/bot-a
    const clearWs = await ctx.adminJson('PUT', `/bots/${botA.id}/box`, { workspaceDir: null });
    expect(clearWs.status).toBe(200);
    expect(clearWs.json.executionBoxId).toBe('host');
    expect(clearWs.json.workspaceDir).toBeNull();
    expect(clearWs.json.effectiveWorkspaceRoot).toBe(path.join(path.resolve(ctx.wsDir), 'bot-a'));

    // DELETE clears both executionBoxId and workspaceDir
    await ctx.adminJson('PUT', `/bots/${botA.id}/box`, { workspaceDir: customInExtra });
    const delRes = await ctx.adminJson('DELETE', `/bots/${botA.id}/box`);
    expect(delRes.status).toBe(200);
    expect(delRes.json.executionBoxId).toBeNull();
    expect(delRes.json.workspaceDir).toBeNull();
  });

  it('rejects invalid per-bot workspaceDir overrides with HTTP 400 without mutating existing config', async () => {
    const ctx = await setupHost({ hostBoxWorkspaceIsolation: 'isolated' });
    const botA = ctx.createBot('bot-a', 'Bot A');
    ctx.createBot('bot-b', 'Bot B');

    const validCustom = path.join(ctx.wsDir, 'custom-a');
    await ctx.adminJson('PUT', `/bots/${botA.id}/box`, {
      executionBoxId: 'host',
      workspaceDir: validCustom,
    });

    // Symlink inside wsDir escaping to outsideDir
    const escapeSymlink = path.join(ctx.wsDir, 'escape-link');
    fs.symlinkSync(ctx.outsideDir, escapeSymlink);

    const invalidCases: unknown[] = [
      'relative/path',
      path.join(ctx.wsDir, 'bad\0path'),
      `${ctx.wsDir}/bot-a/../custom-x`,
      ctx.outsideDir,
      escapeSymlink,
      path.join(ctx.wsDir, 'bot-b'),
      path.join(ctx.wsDir, 'bot-b', 'nested'),
      path.join(ctx.wsDir, 'main'),
      ctx.wsDir,
      path.join(ctx.dataDir, 'agents', 'bot-b', 'host-home'),
      12345,
    ];

    for (const bad of invalidCases) {
      const res = await ctx.adminJson('PUT', `/bots/${botA.id}/box`, { workspaceDir: bad });
      expect(res.status).toBe(400);
    }

    // Existing valid config remained untouched
    const getAfter = await ctx.adminJson('GET', `/bots/${botA.id}/box`);
    expect(getAfter.status).toBe(200);
    expect(getAfter.json.executionBoxId).toBe('host');
    expect(getAfter.json.workspaceDir).toBe(path.resolve(validCustom));
  });

  it('scopes explicit per-bot workspaceDir overrides even when global mode is shared, while preserving un-overridden bots', async () => {
    const ctx = await setupHost({ hostBoxWorkspaceIsolation: 'shared' });
    const botA = ctx.createBot('bot-a', 'Bot A');
    const botB = ctx.createBot('bot-b', 'Bot B');

    const scopedA = path.join(ctx.extraRoot, 'scoped-a');
    fs.mkdirSync(scopedA, { recursive: true });
    fs.writeFileSync(path.join(ctx.extraRoot, 'shared-extra.txt'), 'extra-shared', 'utf8');
    fs.writeFileSync(path.join(ctx.wsDir, 'shared-root.txt'), 'root-shared', 'utf8');
    fs.writeFileSync(path.join(scopedA, 'mine.txt'), 'scoped-ok', 'utf8');

    // Setting shared hostWorkspaceDir itself as explicit override is rejected with 400 in shared mode too
    const badSharedRoot = await ctx.adminJson('PUT', `/bots/${botA.id}/box`, { workspaceDir: ctx.wsDir });
    expect(badSharedRoot.status).toBe(400);

    // Override bot-a into extraRoot/scoped-a and bind executionBoxId='host'
    const putA = await ctx.adminJson('PUT', `/bots/${botA.id}/box`, {
      executionBoxId: 'host',
      workspaceDir: scopedA,
    });
    expect(putA.status).toBe(200);
    expect(putA.json.workspaceDir).toBe(path.resolve(scopedA));
    expect(putA.json.effectiveWorkspaceRoot).toBe(path.resolve(scopedA));

    // bot-a is now scoped even though global isolation mode is shared
    const capsA = ctx.server.boxManager.resolveExecutionCapabilitiesForAgent(botA.id, ctx.admin.id);
    expect(capsA.workspaceRoot).toBe(path.resolve(scopedA));
    expect(capsA.hostAllowedRoots).toEqual([]);

    const clientA = ctx.server.boxManager.getClientForAgent(botA.id, ctx.admin.id)!;
    const readMine = await clientA.readFileChunk('/workspace/mine.txt');
    expect(Buffer.from(readMine.data, 'base64').toString('utf8')).toBe('scoped-ok');
    await expect(clientA.readFileChunk(path.join(ctx.extraRoot, 'shared-extra.txt'))).rejects.toMatchObject({ status: 403 });
    await expect(clientA.readFileChunk(path.join(ctx.wsDir, 'shared-root.txt'))).rejects.toMatchObject({ status: 403 });

    // main and bot-b (no override) retain full shared workspace and hostAllowedRoots access
    const capsB = ctx.server.boxManager.resolveExecutionCapabilitiesForAgent(botB.id, ctx.admin.id);
    expect(capsB.workspaceRoot).toBe(path.resolve(ctx.wsDir));
    expect(capsB.hostAllowedRoots).toEqual([ctx.extraRoot]);

    const readBExtra = await ctx.server.kernel.tools.execute(botB.id, ctx.admin.id, 'box_read_file', {
      path: path.join(ctx.extraRoot, 'shared-extra.txt'),
    });
    expect(readBExtra.isError).toBeFalsy();
    expect((readBExtra.output as { content: string }).content).toBe('extra-shared');

    const readMainRoot = await ctx.server.kernel.tools.execute('main', ctx.admin.id, 'box_read_file', {
      path: path.join(ctx.wsDir, 'shared-root.txt'),
    });
    expect(readMainRoot.isError).toBeFalsy();
    expect((readMainRoot.output as { content: string }).content).toBe('root-shared');

    // Resetting executionBoxId to 'default' via PUT preserves bot-a's workspaceDir override
    const resetBoxOnly = await ctx.adminJson('PUT', `/bots/${botA.id}/box`, { executionBoxId: 'default' });
    expect(resetBoxOnly.status).toBe(200);
    expect(resetBoxOnly.json.executionBoxId).toBeNull();
    expect(resetBoxOnly.json.workspaceDir).toBe(path.resolve(scopedA));
    expect(resetBoxOnly.json.effectiveWorkspaceRoot).toBe(path.resolve(scopedA));
  });

  it('prevents background box_exec from bypassing executionBoxId=none or creating arbitrary nonexistent cwd directories', async () => {
    const ctx = await setupHost({ hostBoxWorkspaceIsolation: 'isolated' });
    const botNone = ctx.createBot('bot-none', 'Bot None');
    const botHost = ctx.createBot('bot-host', 'Bot Host');

    const bindNone = await ctx.adminJson('PUT', `/bots/${botNone.id}/box`, { executionBoxId: 'none' });
    expect(bindNone.status).toBe(200);

    const forbiddenNoneDir = path.join(ctx.outsideDir, 'should-not-exist-none');
    const noneBgRes = await ctx.server.kernel.tools.execute(botNone.id, ctx.admin.id, 'box_exec', {
      command: 'echo should-not-run',
      cwd: forbiddenNoneDir,
      background: true,
    });
    expect(noneBgRes.isError).toBe(true);
    expect(fs.existsSync(forbiddenNoneDir)).toBe(false);

    const hostRoot = path.join(path.resolve(ctx.wsDir), botHost.id);
    const missingSubdir = path.join(hostRoot, 'does-not-exist-yet');
    const hostBgRes = await ctx.server.kernel.tools.execute(botHost.id, ctx.admin.id, 'box_exec', {
      command: 'pwd',
      cwd: missingSubdir,
      background: true,
    });
    expect(hostBgRes.isError).toBeFalsy();
    expect(fs.existsSync(missingSubdir)).toBe(false);
    const jobId = String((hostBgRes.output as { job?: { jobId?: string } }).job?.jobId ?? '');
    expect(jobId).toBeTruthy();
    // Wait briefly for spawn error finalization so cleanup doesn't race the failing spawn
    await new Promise((r) => setTimeout(r, 150));
    const finished = ctx.server.kernel.backgroundJobs.listJobs(botHost.id).find((j) => j.jobId === jobId);
    expect(finished?.status).toBe('failed');
  });

  it('defensively falls back to <sharedRoot>/<agentId> in isolated mode if legacy storage holds workspaceDir=sharedRoot', async () => {
    const ctx = await setupHost({ hostBoxWorkspaceIsolation: 'shared' });
    const botA = ctx.createBot('bot-a', 'Bot A');
    const botB = ctx.createBot('bot-b', 'Bot B');

    const rootB = path.join(path.resolve(ctx.wsDir), botB.id);
    fs.mkdirSync(rootB, { recursive: true });
    fs.writeFileSync(path.join(rootB, 'b-secret.txt'), 'secret-b', 'utf8');

    // Simulate legacy box_registry entry pointing bot-a at shared hostWorkspaceDir
    const reg = ctx.server.db.getJsonScope<Record<string, unknown>>('box_registry', {}) ?? {};
    ctx.server.db.setJsonScope('box_registry', {
      ...reg,
      botWorkspaceDirs: {
        ...((reg.botWorkspaceDirs as Record<string, string> | undefined) ?? {}),
        [botA.id]: path.resolve(ctx.wsDir),
      },
    });

    const sw = await ctx.adminJson('PUT', '/box/config', { hostWorkspaceIsolation: 'isolated' });
    expect(sw.status).toBe(200);

    const expectedRootA = path.join(path.resolve(ctx.wsDir), botA.id);
    const resolvedWs = ctx.server.boxManager.resolveHostWorkspaceForAgent(botA.id);
    expect(resolvedWs.workspaceRoot).toBe(expectedRootA);
    expect(resolvedWs.explicitOverride).toBeNull();

    const clientA = ctx.server.boxManager.getClientForAgent(botA.id, ctx.admin.id)!;
    await expect(clientA.readFileChunk(path.join(rootB, 'b-secret.txt'))).rejects.toMatchObject({ status: 403 });
  });

  it('enforces fail-closed admin-owner authorization for workspaceDir overrides', async () => {
    const ctx = await setupHost({ hostBoxWorkspaceIsolation: 'isolated' });
    const member = ctx.server.auth.createUser({
      username: 'member1',
      password: 'member-password-123',
      role: 'member',
    });
    const base = ctx.server.db.getAgentRecord('main')!;
    const now = Date.now();
    const memberBot = {
      ...base,
      id: 'member-bot',
      name: 'Member Bot',
      title: 'Member Bot',
      ownerUserId: member.id,
      visibility: 'private' as const,
      createdAtMs: now,
      updatedAtMs: now,
    };
    ctx.server.db.insertAgent(memberBot);

    const orphanBot = {
      ...base,
      id: 'orphan-bot',
      name: 'Orphan Bot',
      title: 'Orphan Bot',
      ownerUserId: 'missing-user-id',
      visibility: 'private' as const,
      createdAtMs: now,
      updatedAtMs: now,
    };
    ctx.server.db.db.pragma('foreign_keys = OFF');
    try {
      ctx.server.db.insertAgent(orphanBot);
    } finally {
      ctx.server.db.db.pragma('foreign_keys = ON');
    }

    // Bypass assertAgentAccess ownership filter so we directly test the handler's ownerRole fail-closed guard
    const origAccess = ctx.server.db.canUserAccessAgent.bind(ctx.server.db);
    const accessSpy = vi.spyOn(ctx.server.db, 'canUserAccessAgent').mockImplementation((uid, role, agentId) => {
      if (agentId === 'member-bot') return memberBot;
      if (agentId === 'orphan-bot') return orphanBot;
      return origAccess(uid, role, agentId);
    });
    try {
      const memberDir = path.join(ctx.wsDir, 'custom-member');
      const memberRes = await ctx.adminJson('PUT', '/bots/member-bot/box', { workspaceDir: memberDir });
      expect(memberRes.status).toBe(403);
      expect(ctx.server.boxManager.getBotWorkspaceDir('member-bot')).toBeNull();

      const orphanDir = path.join(ctx.wsDir, 'custom-orphan');
      const orphanRes = await ctx.adminJson('PUT', '/bots/orphan-bot/box', { workspaceDir: orphanDir });
      expect(orphanRes.status).toBe(403);
      expect(ctx.server.boxManager.getBotWorkspaceDir('orphan-bot')).toBeNull();
    } finally {
      accessSpy.mockRestore();
    }
  });
});
