import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';

/**
 * `CreateAgent` / `UpdateAgent` accept an optional `workspaceDir` (issue #455):
 * an admin-owned orchestrator can bind a working folder to the teammate bot it
 * creates — same validation as `PUT /admin/api/bots/:id/box`, plus the guardrails
 * requested by the maintainer (admin-only, caller-scope containment, approval
 * gate in checkAutoReview, atomicity on invalid paths).
 */
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function setupHost() {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.tmp-wsdir-param-'));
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

  const insertBot = (id: string, ownerUserId: string) => {
    const base = server.db.getAgentRecord('main')!;
    const now = Date.now();
    server.db.insertAgent({
      ...base, id, name: id, title: id, ownerUserId,
      visibility: 'private', createdAtMs: now, updatedAtMs: now,
    });
    return server.db.getAgentRecord(id)!;
  };

  return { server, admin, wsDir, insertBot };
}

describe('CreateAgent/UpdateAgent workspaceDir param (#455)', () => {
  it('CreateAgent assigns a valid workspaceDir and returns it in the tool output', async () => {
    const { server, admin, wsDir } = await setupHost();
    const target = path.join(wsDir, 'scoped-bot');
    fs.mkdirSync(target, { recursive: true });

    const res = await server.kernel.tools.execute('main', admin.id, 'CreateAgent', {
      name: 'Scoped Bot',
      workspaceDir: target,
    });
    expect(res.isError).toBeFalsy();
    const out = res.output as { ok: boolean; id: string; workspaceDir?: string | null };
    expect(out.ok).toBe(true);
    expect(out.workspaceDir).toBe(target);
    expect(server.boxManager.getBotWorkspaceDir(out.id)).toBe(target);
  });

  it('CreateAgent rejects an out-of-root workspaceDir and leaves no orphan agent', async () => {
    const { server, admin } = await setupHost();
    const before = server.db.listOwnedAgentRecords(admin.id).length;
    const res = await server.kernel.tools.execute('main', admin.id, 'CreateAgent', {
      name: 'Orphan Bot',
      workspaceDir: '/etc/definitely-outside',
    });
    expect(res.isError).toBe(true);
    expect(String((res.output as { error?: string }).error)).toContain('workspaceDir');
    expect(server.db.listOwnedAgentRecords(admin.id).length).toBe(before);
  });

  it('CreateAgent rejects workspaceDir for a non-admin owner', async () => {
    const { server, admin, wsDir, insertBot } = await setupHost();
    const member = server.auth.createUser({ username: 'member1', password: 'member-password-1', role: 'member' });
    insertBot('bot-member-owned', member.id);
    const target = path.join(wsDir, 'x');
    fs.mkdirSync(target, { recursive: true });

    // member bot calls CreateAgent with workspaceDir
    const res = await server.kernel.tools.execute('bot-member-owned', member.id, 'CreateAgent', {
      name: 'Nope',
      workspaceDir: target,
    });
    expect(res.isError).toBe(true);
    expect(String((res.output as { error?: string }).error)).toContain('admin');
  });

  it('UpdateAgent can clear workspaceDir with null', async () => {
    const { server, admin, wsDir, insertBot } = await setupHost();
    const bot = insertBot('bot-clear-1', admin.id);
    const dir = path.join(wsDir, 'clear-me');
    fs.mkdirSync(dir, { recursive: true });
    server.boxManager.setBotWorkspaceDir(bot.id, dir);
    expect(server.boxManager.getBotWorkspaceDir(bot.id)).toBe(dir);

    const res = await server.kernel.tools.execute('main', admin.id, 'UpdateAgent', {
      agentId: bot.id,
      workspaceDir: null,
    });
    expect(res.isError).toBeFalsy();
    expect(server.boxManager.getBotWorkspaceDir(bot.id)).toBeNull();
  });

  it('a confined caller bot cannot change its own workspaceDir nor create a teammate outside its root', async () => {
    const { server, admin, wsDir } = await setupHost();
    const root = path.join(wsDir, 'confined');
    const inside = path.join(root, 'inside');
    const outside = path.join(wsDir, 'elsewhere');
    fs.mkdirSync(inside, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const confined = (await server.kernel.tools.execute('main', admin.id, 'CreateAgent', {
      name: 'Confined',
      workspaceDir: root,
    })).output as { id: string };

    // Clearing its own workspaceDir must be refused
    const selfClear = await server.kernel.tools.execute(confined.id, admin.id, 'UpdateAgent', {
      agentId: confined.id,
      workspaceDir: null,
    });
    expect(selfClear.isError).toBe(true);

    // Creating a teammate outside the caller's root must be refused
    const outsideChild = await server.kernel.tools.execute(confined.id, admin.id, 'CreateAgent', {
      name: 'Escapee',
      workspaceDir: outside,
    });
    expect(outsideChild.isError).toBe(true);

    // Inside its own root is fine
    const insideChild = await server.kernel.tools.execute(confined.id, admin.id, 'CreateAgent', {
      name: 'Nested',
      workspaceDir: inside,
    });
    expect(insideChild.isError).toBeFalsy();
  });

  it('checkAutoReview requires approval whenever workspaceDir is passed', async () => {
    const { server, admin } = await setupHost();
    const check = server.kernel.tools.checkAutoReview('main', admin.id, 'CreateAgent', {
      name: 'Gate',
      workspaceDir: '/tmp/x',
    });
    expect(check.required).toBe(true);
    expect(check.approvalType).toBe('local-tool-permission');

    const noArg = server.kernel.tools.checkAutoReview('main', admin.id, 'CreateAgent', { name: 'NoArg' });
    expect(noArg.required).toBe(false);
  });

  it('UpdateProfile never accepts workspaceDir', async () => {
    const { server, admin, wsDir, insertBot } = await setupHost();
    const bot = insertBot('bot-profile-1', admin.id);
    const dir = path.join(wsDir, 'profile-dir');
    fs.mkdirSync(dir, { recursive: true });
    await server.kernel.tools.execute(bot.id, admin.id, 'UpdateProfile', { workspaceDir: dir });
    expect(server.boxManager.getBotWorkspaceDir(bot.id)).toBeNull();
  });

  it('confined caller cannot clear its nested teammate workspaceDir (widening via null)', async () => {
    const { server, admin, wsDir } = await setupHost();
    const root = path.join(wsDir, 'confined');
    const inside = path.join(root, 'inside');
    fs.mkdirSync(inside, { recursive: true });

    const confined = (await server.kernel.tools.execute('main', admin.id, 'CreateAgent', {
      name: 'Confined', workspaceDir: root,
    })).output as { id: string; ok: boolean };
    expect(confined.ok).toBe(true);

    const teammate = (await server.kernel.tools.execute(confined.id, admin.id, 'CreateAgent', {
      name: 'Teammate', workspaceDir: inside,
    })).output as { id: string; ok: boolean };
    expect(teammate.ok).toBe(true);
    expect(server.boxManager.getBotWorkspaceDir(teammate.id)).toBe(inside);

    // Clearing the teammate's override would widen it to the shared host workspace.
    const clear = await server.kernel.tools.execute(confined.id, admin.id, 'UpdateAgent', {
      agentId: teammate.id, workspaceDir: null,
    });
    expect(clear.isError).toBe(true);
    expect(server.boxManager.getBotWorkspaceDir(teammate.id)).toBe(inside);
  });

  it('confined caller cannot escape its root through a symlink', async () => {
    const { server, admin, wsDir } = await setupHost();
    const root = path.join(wsDir, 'confined');
    const outside = path.join(wsDir, 'sibling');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const link = path.join(root, 'escape');
    fs.symlinkSync(outside, link);

    const confined = (await server.kernel.tools.execute('main', admin.id, 'CreateAgent', {
      name: 'Confined', workspaceDir: root,
    })).output as { id: string; ok: boolean };
    expect(confined.ok).toBe(true);

    const res = await server.kernel.tools.execute(confined.id, admin.id, 'CreateAgent', {
      name: 'Escaped', workspaceDir: link,
    });
    expect(res.isError).toBe(true);
    expect(String((res.output as { error?: string }).error)).toContain('workspace root');
  });

  it('confined caller in a group chat (conversationAgentId !== agentId) is still contained', async () => {
    const { server, admin, wsDir } = await setupHost();
    const root = path.join(wsDir, 'confined');
    const outside = path.join(wsDir, 'outside-group');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const confined = (await server.kernel.tools.execute('main', admin.id, 'CreateAgent', {
      name: 'Confined', workspaceDir: root,
    })).output as { id: string; ok: boolean };
    expect(confined.ok).toBe(true);

    // A group agent record that is NOT workspace-confined (as in a real group chat).
    const group = await server.kernel.tools.execute('main', admin.id, 'CreateGroupChat', {
      name: 'Room', memberAgentIds: [confined.id],
    });
    const groupId = String(((group.output as { id?: string; group?: { id?: string } }).id ??
      (group.output as { group?: { id?: string } }).group?.id) ?? '');
    expect(groupId).toBeTruthy();

    const res = await server.kernel.tools.execute(confined.id, admin.id, 'CreateAgent', {
      name: 'EscapedInGroup', workspaceDir: outside,
    }, { conversationAgentId: groupId });
    expect(res.isError).toBe(true);
    expect(String((res.output as { error?: string }).error)).toContain('workspace root');
  });

  it('explicit per-tool deny blocks checkAutoReview even with workspaceDir, and non-string workspaceDir is rejected', async () => {
    const { server, admin, wsDir } = await setupHost();
    server.connectors.setBotToolPermissions('main', { tools: { CreateAgent: 'deny' } });

    const check = server.kernel.tools.checkAutoReview('main', admin.id, 'CreateAgent', {
      name: 'Denied', workspaceDir: path.join(wsDir, 'x'),
    });
    expect(check.blocked).toBe(true);

    const badArg = await server.kernel.tools.execute('main', admin.id, 'UpdateAgent', {
      agentId: 'main', workspaceDir: 123 as unknown as string,
    });
    expect(badArg.isError).toBe(true);
    expect(String((badArg.output as { error?: string }).error)).toContain('workspaceDir must be a string or null');
  });
});
