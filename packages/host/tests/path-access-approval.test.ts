import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxManager } from '../src/box/client.js';
import { pathAccessApprovalReview } from '../src/kernel/path-access-approval.js';
import type { ToolCall } from '../src/kernel/providers/types.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

/**
 * Path-access approval (Claude-Code-style): when a host-mode bot's file tool
 * targets a folder outside its allowed roots, the bot gets an approval card
 * instead of a hard 403. These tests pin the grant validation, the probe
 * semantics (what is allowed / promptable / never promptable) and cleanup.
 */
describe('Host mode path access approval', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  function setupHost() {
    const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-path-access-')));
    const dataDir = path.join(tmpRoot, 'data');
    const wsDir = path.join(tmpRoot, 'workspace');
    const extraRoot = path.join(tmpRoot, 'extra-root');
    const otherRoot = path.join(tmpRoot, 'other-outside');
    const siblingDir = path.join(wsDir, 'sibling-project');
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(extraRoot, { recursive: true });
    fs.mkdirSync(otherRoot, { recursive: true });

    const server: HostServer = createHostServer({
      dataDir,
      port: 0,
      forceDemoLlm: true,
      boxMode: 'host',
      hostBoxWorkspaceDir: wsDir,
      hostBoxAllowedRoots: [extraRoot],
      hostBoxGuiEnabled: false,
      hostBoxFullFs: false,
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });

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

    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    return { tmpRoot, dataDir, wsDir, siblingDir, extraRoot, otherRoot, server, admin, createBot };
  }

  function streamCalls(server: HostServer, calls: ToolCall[]) {
    const candidate = server.router.resolveCandidates('main')[0]!;
    let first = true;
    vi.spyOn(server.router, 'streamWithFallback').mockImplementation(async function* () {
      if (first) {
        first = false;
        for (const call of calls) yield { candidate, event: { type: 'tool-call', call } } as const;
        yield { candidate, event: { type: 'done', stopReason: 'tool_calls' } } as const;
      } else {
        yield { candidate, event: { type: 'text', delta: 'Done.' } } as const;
        yield { candidate, event: { type: 'done', stopReason: 'stop' } } as const;
      }
    });
  }

  function pendingCard(server: HostServer, agentId: string) {
    const row = server.db.db.prepare(
      "SELECT entry_id, action_signature FROM approvals WHERE agent_id = ? AND status = 'pending'",
    ).get(agentId) as { entry_id: string; action_signature: string } | undefined;
    expect(row).toBeDefined();
    return row!;
  }

  it('allows its own workspace and agent home without prompting (scoped bot)', () => {
    const ctx = setupHost();
    const bot = ctx.createBot('bot-a', 'Bot A');
    ctx.server.boxManager.setBotWorkspaceDir(bot.id, ctx.extraRoot);

    const own = ctx.server.boxManager.checkHostPathAccess(bot.id, '/workspace/note.txt');
    expect(own.allowed).toBe(true);
    expect(own.promptable).toBe(false);

    const inWorkspaceRoot = path.join(ctx.extraRoot, 'x.txt');
    expect(ctx.server.boxManager.checkHostPathAccess(bot.id, inWorkspaceRoot).allowed).toBe(true);

    const home = ctx.server.boxManager.checkHostPathAccess(bot.id, '/home/box/note.txt');
    expect(home).toMatchObject({ allowed: true, promptable: false });
    expect(ctx.server.boxManager.resolveExecutionCapabilitiesForAgent(bot.id).workspaceRoot).toBe(ctx.extraRoot);
  });

  it('does not implicitly grant os.tmpdir() to a scoped bot (isolated policy)', () => {
    const ctx = setupHost();
    const bot = ctx.createBot('bot-a', 'Bot A');
    ctx.server.boxManager.setBotWorkspaceDir(bot.id, ctx.extraRoot);

    const inTmp = path.join(os.tmpdir(), 'some-file.txt');
    const probe = ctx.server.boxManager.checkHostPathAccess(bot.id, inTmp);
    expect(probe.allowed).toBe(false);
    // tmp is outside hostWorkspaceDir / hostAllowedRoots, so it is not offerable either
    expect(probe.promptable).toBe(false);
  });

  it('offers the folder for approval when a path is outside, but never the filesystem root', () => {
    const ctx = setupHost();
    const bot = ctx.createBot('bot-a', 'Bot A');
    ctx.server.boxManager.setBotWorkspaceDir(bot.id, ctx.extraRoot);

    const outsideFile = path.join(ctx.siblingDir, 'other.txt');
    const probe = ctx.server.boxManager.checkHostPathAccess(bot.id, outsideFile);
    expect(probe.allowed).toBe(false);
    expect(probe.promptable).toBe(true);
    expect(probe.folder).toBe(path.resolve(ctx.siblingDir));

    // A non-existent top-level path must not collapse into a grant for '/'
    const topLevel = ctx.server.boxManager.checkHostPathAccess(bot.id, '/no-such-top-level-dir-xyz/file.txt');
    expect(topLevel.promptable).toBe(false);

    // Protected host files are never promptable
    const dbProbe = ctx.server.boxManager.checkHostPathAccess(bot.id, path.join(ctx.dataDir, 'host.db'));
    expect(dbProbe.promptable).toBe(false);
    expect(dbProbe.allowed).toBe(false);

    // Paths outside the grantable base roots (hostWorkspaceDir + hostAllowedRoots) are not promptable
    const unrelated = ctx.server.boxManager.checkHostPathAccess(bot.id, path.join(ctx.otherRoot, 'x.txt'));
    expect(unrelated.promptable).toBe(false);
  });

  it('grantBotPathAccess validates the folder, persists or keeps it for the session', () => {
    const ctx = setupHost();
    const bot = ctx.createBot('bot-a', 'Bot A');
    ctx.server.boxManager.setBotWorkspaceDir(bot.id, ctx.extraRoot);

    expect(() => ctx.server.boxManager.grantBotPathAccess(bot.id, '/', true)).toThrow();
    expect(() => ctx.server.boxManager.grantBotPathAccess(bot.id, ctx.dataDir, true)).toThrow();
    expect(() => ctx.server.boxManager.grantBotPathAccess(bot.id, path.join(ctx.otherRoot), true)).toThrow();

    // The shared root itself must never be granted (that would lift isolation).
    expect(() => ctx.server.boxManager.grantBotPathAccess(bot.id, ctx.wsDir, true)).toThrow();

    // allow once: session only, and cleared when allowedRoots is cleared
    ctx.server.boxManager.grantBotPathAccess(bot.id, ctx.siblingDir, false);
    expect(ctx.server.boxManager.getBotAllowedRoots(bot.id)).toEqual([]);
    expect(ctx.server.boxManager.checkHostPathAccess(bot.id, path.join(ctx.siblingDir, 'other.txt')).allowed).toBe(true);
    ctx.server.boxManager.setBotAllowedRoots(bot.id, []);
    expect(ctx.server.boxManager.checkHostPathAccess(bot.id, path.join(ctx.siblingDir, 'other.txt')).allowed).toBe(false);

    // allow always: persisted
    ctx.server.boxManager.grantBotPathAccess(bot.id, ctx.siblingDir, true);
    expect(ctx.server.boxManager.getBotAllowedRoots(bot.id)).toContain(path.resolve(ctx.siblingDir));
  });

  it('clearBotBinding drops session grants too', () => {
    const ctx = setupHost();
    const bot = ctx.createBot('bot-a', 'Bot A');
    ctx.server.boxManager.setBotWorkspaceDir(bot.id, ctx.extraRoot);
    ctx.server.boxManager.grantBotPathAccess(bot.id, ctx.siblingDir, false);
    expect(ctx.server.boxManager.checkHostPathAccess(bot.id, path.join(ctx.siblingDir, 'other.txt')).allowed).toBe(true);

    ctx.server.boxManager.clearBotBinding(bot.id);
    // Re-create the same scoped setup to verify the session grant is really gone.
    ctx.server.boxManager.setBotWorkspaceDir(bot.id, ctx.extraRoot);
    const after = ctx.server.boxManager.checkHostPathAccess(bot.id, path.join(ctx.siblingDir, 'other.txt'));
    expect(after.allowed).toBe(false);
    expect(after.promptable).toBe(true);
  });

  it('rejects cross-bot paths, escaping links and stale registry entries', () => {
    const { server, wsDir, siblingDir, otherRoot } = setupHost();
    const boxes = server.boxManager;
    boxes.updateConfig({ hostWorkspaceIsolation: 'isolated' });
    const peer = path.join(wsDir, 'peer');
    server.db.insertAgent({ ...server.db.getAgentRecord('main')!, id: 'peer', name: 'Peer' });
    fs.mkdirSync(peer);
    fs.symlinkSync(peer, path.join(siblingDir, 'link'));
    fs.symlinkSync(path.join(otherRoot, 'missing'), path.join(siblingDir, 'dangling'));
    server.db.setJsonScope('box_registry', { botAllowedRoots: { main: [peer, wsDir, otherRoot, 'relative'] } });
    for (const target of [peer, path.join(siblingDir, 'link'), path.join(siblingDir, 'dangling')]) {
      expect(boxes.checkHostPathAccess('main', target)).toMatchObject({ allowed: false, promptable: false });
      expect(() => boxes.grantBotPathAccess('main', target, true)).toThrow();
    }
    expect(boxes.resolveHostWorkspaceForAgent('main').allowedRoots).toEqual([]);
  });

  it('revalidates both kinds of grant when the global roots are cleared', () => {
    const { server, extraRoot } = setupHost();
    const boxes = server.boxManager;
    boxes.updateConfig({ hostWorkspaceIsolation: 'isolated' });
    const once = path.join(extraRoot, 'once');
    const always = path.join(extraRoot, 'always');
    boxes.grantBotPathAccess('main', once, false);
    boxes.setBotAllowedRoots('main', [always, always]);
    expect(boxes.listBotAllowedRoots()).toEqual({ main: [always] });
    expect(() => boxes.updateBotBoxConfig('main', { executionBoxId: 'none', allowedRoots: ['relative'] })).toThrow();
    expect(boxes.getBotBinding('main')).toBeNull();
    for (const root of [once, always]) expect(boxes.checkHostPathAccess('main', root).allowed).toBe(true);
    boxes.updateConfig({ hostAllowedRoots: [] });
    for (const root of [once, always]) {
      expect(boxes.checkHostPathAccess('main', root)).toMatchObject({ allowed: false, promptable: false });
    }
  });

  it('requires a Host box, an admin caller and an admin-owned bot for folder prompts', () => {
    const { server, siblingDir, extraRoot, admin } = setupHost();
    const member = server.auth.createUser({ username: 'member', role: 'member', password: 'member-password' });
    server.db.insertAgent({ ...server.db.getAgentRecord('main')!, id: 'peer', name: 'Peer', ownerUserId: member.id });
    server.boxManager.setBotWorkspaceDir('main', extraRoot);
    server.boxManager.setBotWorkspaceDir('peer', extraRoot);
    const review = (id: string, user: string) =>
      pathAccessApprovalReview(server, id, user, 'box_exec', { command: 'pwd', cwd: siblingDir });
    expect(review('main', admin.id)?.actionSignature).toBe(`path-access:${siblingDir}`);
    expect(review('main', member.id)).toBeNull();
    expect(review('peer', admin.id)).toBeNull();
    server.boxManager.setBotBinding('main', 'none');
    expect(review('main', admin.id)).toBeNull();
  });

  it.each(['allow', 'allow-once', 'always', 'deny', 'expired'] as const)('settles a real folder card with %s', async decision => {
    const { server, admin, extraRoot, siblingDir } = setupHost();
    const { db, kernel, boxManager } = server;
    boxManager.setBotWorkspaceDir('main', extraRoot);
    const file = path.join(siblingDir, 'outside.txt');
    fs.writeFileSync(file, 'approved content');
    server.connectors.setBotToolPermissions('main', { tools: { box_read_file: 'allow' } });
    streamCalls(server, [{ id: 'read', name: 'box_read_file', arguments: { path: file } }]);
    const execute = vi.spyOn(kernel.tools, 'execute');
    kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Read the file.', clientNonce: 'read' });
    await kernel.drainAgent('main');
    const card = pendingCard(server, 'main');
    expect(card.action_signature).toBe(`path-access:${siblingDir}`);
    expect(execute).not.toHaveBeenCalled();
    if (decision === 'expired') {
      const entry = db.getTranscriptEntry('main', card.entry_id)!;
      const message = entry.message as { ask: Record<string, unknown> };
      db.updateTranscriptEntry('main', { ...entry, message: { ...message, ask: { ...message.ask, expiresAtMs: 1 } } });
    }
    await kernel.resolveApproval({ agentId: 'main', entryId: card.entry_id, decision: decision === 'expired' ? 'always' : decision });
    await kernel.drainAgent('main');
    const allowed = decision === 'allow' || decision === 'allow-once' || decision === 'always';
    expect(execute).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (allowed) expect(db.getTranscriptTail('main').entries).toContainEqual(expect.objectContaining({
      kind: 'tool-result', toolCallId: 'read', output: expect.objectContaining({ content: 'approved content' }),
    }));
    // One-shot approvals (allow / allow-once) are revoked immediately after the single call settles.
    expect(boxManager.checkHostPathAccess('main', file).allowed).toBe(decision === 'always');
    const restarted = new BoxManager(db, { ...boxManager.getConfig(), boxMode: 'host' });
    expect(restarted.checkHostPathAccess('main', file).allowed).toBe(decision === 'always');
    restarted.releaseAllHostClients();
  });

  it('routes group approvals to the speaker and asks separately for a parked read in a different folder', async () => {
    const { server, admin, siblingDir, extraRoot, createBot } = setupHost();
    const { db, kernel, boxManager } = server;
    boxManager.updateConfig({ hostWorkspaceIsolation: 'isolated' });
    const speaker = createBot('author', 'Author');
    db.insertAgent({ ...speaker, id: 'room', name: 'Room', isGroup: true }, ['main', speaker.id]);
    server.connectors.setBotToolPermissions(speaker.id, { tools: { box_read_file: 'allow' } });
    const calls = [siblingDir, extraRoot].map((root, i) => {
      const file = path.join(root, 'test.txt');
      fs.writeFileSync(file, `content-${i}`);
      return { id: `read-${i}`, name: 'box_read_file', arguments: { path: file } };
    });
    streamCalls(server, calls);
    await kernel.runHiddenTurn('room', admin.id, 'Read both files.', { groupSpeakerIds: [speaker.id] });
    await kernel.drainAgent('room');
    const first = pendingCard(server, speaker.id);
    expect(first.action_signature).toBe(`path-access:${siblingDir}`);
    await kernel.resolveApproval({ agentId: speaker.id, entryId: first.entry_id, decision: 'always' });
    const second = pendingCard(server, speaker.id);
    expect(second.action_signature).toBe(`path-access:${extraRoot}`);
    await kernel.resolveApproval({ agentId: speaker.id, entryId: second.entry_id, decision: 'deny' });
    await kernel.drainAgent('room');
    expect(boxManager.listBotAllowedRoots()).toEqual({ author: [siblingDir] });
    expect(boxManager.checkHostPathAccess('room', siblingDir).allowed).toBe(false);
    expect(boxManager.checkHostPathAccess('main', siblingDir).allowed).toBe(false);
    expect(boxManager.checkHostPathAccess(speaker.id, extraRoot).allowed).toBe(false);
    expect(db.getTranscriptTail(speaker.id).entries).toContainEqual(expect.objectContaining({
      kind: 'tool-result', toolCallId: 'read-0', output: expect.objectContaining({ content: 'content-0' }),
    }));
    expect(JSON.stringify(db.getTranscriptTail('room'))).not.toContain('content-0');
  });

  it('does not grant a folder based only on a matching request_approval signature', async () => {
    const { server, admin, extraRoot, siblingDir } = setupHost();
    const { kernel, boxManager } = server;
    boxManager.setBotWorkspaceDir('main', extraRoot);
    streamCalls(server, [{
      id: 'request', name: 'request_approval',
      arguments: { approvalType: 'local-tool-permission', toolName: 'path-access', action: siblingDir },
    }]);
    kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Ask me.', clientNonce: 'ask' });
    await kernel.drainAgent('main');
    const card = pendingCard(server, 'main');
    expect(card.action_signature).toBe(`path-access:${siblingDir}`);
    await kernel.resolveApproval({ agentId: 'main', entryId: card.entry_id, decision: 'always' });
    await kernel.drainAgent('main');
    expect(boxManager.checkHostPathAccess('main', siblingDir).allowed).toBe(false);
    expect(boxManager.getBotAllowedRoots('main')).toEqual([]);
  });

  it.each([false, true])('keeps high-risk shell approval ahead of a cwd grant (parked=%s)', async parked => {
    const { server, admin, siblingDir, extraRoot } = setupHost();
    const { kernel, boxManager } = server;
    boxManager.setBotWorkspaceDir('main', extraRoot);
    server.connectors.setBotToolPermissions('main', { tools: { box_exec: 'allow', box_read_file: 'allow' } });
    const first = path.join(siblingDir, 'first', 'file.txt');
    fs.mkdirSync(path.dirname(first));
    fs.writeFileSync(first, 'hello');
    streamCalls(server, [
      ...(parked ? [{ id: 'read', name: 'box_read_file', arguments: { path: first } }] : []),
      { id: 'shell', name: 'box_exec', arguments: { command: 'echo sudo', cwd: siblingDir } },
    ]);
    kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Check the project.', clientNonce: 'check' });
    await kernel.drainAgent('main');
    if (parked) {
      const read = pendingCard(server, 'main');
      expect(read.action_signature).toBe(`path-access:${path.dirname(first)}`);
      await kernel.resolveApproval({ agentId: 'main', entryId: read.entry_id, decision: 'allow-once' });
    }
    const card = pendingCard(server, 'main');
    expect(card.action_signature).toBe('box_exec:echo');
    expect(server.db.getTranscriptEntry('main', card.entry_id)).toMatchObject({
      message: { type: 'auto-review-approval', approval: { reason: expect.stringContaining('High-risk') } },
    });
    expect(boxManager.checkHostPathAccess('main', siblingDir).allowed).toBe(false);

    // Resolving the high-risk shell card must pause on a folder approval card rather than hitting a 403.
    await kernel.resolveApproval({ agentId: 'main', entryId: card.entry_id, decision: 'allow-once' });
    await kernel.drainAgent('main');
    const folderCard = pendingCard(server, 'main');
    expect(folderCard.action_signature).toBe(`path-access:${siblingDir}`);
    await kernel.resolveApproval({ agentId: 'main', entryId: folderCard.entry_id, decision: 'allow-once' });
    await kernel.drainAgent('main');
    expect(server.db.getTranscriptTail('main').entries).toContainEqual(expect.objectContaining({
      kind: 'tool-result', toolCallId: 'shell', isError: false,
    }));
    expect(boxManager.checkHostPathAccess('main', siblingDir).allowed).toBe(false);
  });

  it('does not let allow-once leak to a parked sibling in the same folder', async () => {
    const { server, admin, extraRoot, siblingDir } = setupHost();
    const { db, kernel, boxManager } = server;
    boxManager.setBotWorkspaceDir('main', extraRoot);
    server.connectors.setBotToolPermissions('main', { tools: { box_read_file: 'allow' } });
    const fileA = path.join(siblingDir, 'a.txt');
    const fileB = path.join(siblingDir, 'b.txt');
    fs.writeFileSync(fileA, 'alpha');
    fs.writeFileSync(fileB, 'beta');
    streamCalls(server, [
      { id: 'read-a', name: 'box_read_file', arguments: { path: fileA } },
      { id: 'read-b', name: 'box_read_file', arguments: { path: fileB } },
    ]);
    kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Read both.', clientNonce: 'both' });
    await kernel.drainAgent('main');
    const cardA = pendingCard(server, 'main');
    expect(cardA.action_signature).toBe(`path-access:${siblingDir}`);
    await kernel.resolveApproval({ agentId: 'main', entryId: cardA.entry_id, decision: 'allow-once' });
    await kernel.drainAgent('main');
    expect(db.getTranscriptTail('main').entries).toContainEqual(expect.objectContaining({
      kind: 'tool-result', toolCallId: 'read-a', output: expect.objectContaining({ content: 'alpha' }),
    }));
    // Sibling B must ask again because allow-once was revoked after read-a settled.
    const cardB = pendingCard(server, 'main');
    expect(cardB.action_signature).toBe(`path-access:${siblingDir}`);
    await kernel.resolveApproval({ agentId: 'main', entryId: cardB.entry_id, decision: 'deny' });
    await kernel.drainAgent('main');
    expect(boxManager.checkHostPathAccess('main', fileB).allowed).toBe(false);
  });

  it('pins folder approvals to canonical real paths so symlink retargeting cannot transfer consent', async () => {
    const { server, admin, wsDir, extraRoot } = setupHost();
    const { kernel, boxManager } = server;
    boxManager.setBotWorkspaceDir('main', extraRoot);
    server.connectors.setBotToolPermissions('main', { tools: { box_read_file: 'allow' } });
    const projectA = path.join(wsDir, 'project-a');
    const projectB = path.join(wsDir, 'project-b');
    fs.mkdirSync(projectA);
    fs.mkdirSync(projectB);
    fs.writeFileSync(path.join(projectA, 'secret.txt'), 'from-a');
    fs.writeFileSync(path.join(projectB, 'secret.txt'), 'from-b');
    const link = path.join(wsDir, 'active-project');
    fs.symlinkSync(projectA, link);

    // 1) Retargeting BEFORE approval must refuse to grant project-b and re-prompt for project-b.
    streamCalls(server, [{ id: 'read-link', name: 'box_read_file', arguments: { path: path.join(link, 'secret.txt') } }]);
    kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Read link.', clientNonce: 'link-1' });
    await kernel.drainAgent('main');
    const cardA = pendingCard(server, 'main');
    expect(cardA.action_signature).toBe(`path-access:${projectA}`);

    fs.rmSync(link);
    fs.symlinkSync(projectB, link);
    await kernel.resolveApproval({ agentId: 'main', entryId: cardA.entry_id, decision: 'always' });
    await kernel.drainAgent('main');
    expect(boxManager.getBotAllowedRoots('main')).toEqual([]);
    expect(boxManager.checkHostPathAccess('main', projectA).allowed).toBe(false);
    expect(boxManager.checkHostPathAccess('main', projectB).allowed).toBe(false);
    const cardB = pendingCard(server, 'main');
    expect(cardB.action_signature).toBe(`path-access:${projectB}`);
    await kernel.resolveApproval({ agentId: 'main', entryId: cardB.entry_id, decision: 'deny' });
    await kernel.drainAgent('main');

    // 2) Granting via symlink stores only the real target; retargeting afterwards never grants project-a.
    boxManager.grantBotPathAccess('main', link, true);
    expect(boxManager.getBotAllowedRoots('main')).toEqual([projectB]);
    fs.rmSync(link);
    fs.symlinkSync(projectA, link);
    boxManager.releaseAllHostClients();
    expect(boxManager.checkHostPathAccess('main', path.join(projectA, 'secret.txt')).allowed).toBe(false);
    expect(boxManager.checkHostPathAccess('main', path.join(projectB, 'secret.txt')).allowed).toBe(true);
  });

  it('classifies risk for parked box_apply_edits and mutating box_gui_action siblings', async () => {
    const { server, admin, extraRoot, siblingDir } = setupHost();
    const { kernel, boxManager } = server;
    boxManager.setBotWorkspaceDir('main', extraRoot);
    server.connectors.setBotToolPermissions('main', {
      tools: {
        box_read_file: 'allow',
        box_write_file: 'allow',
        box_edit_file: 'allow',
        box_apply_edits: 'allow',
        box_gui_action: 'allow',
      },
    });
    server.connectors.createAutoApproveRule({
      name: 'Ask on edits and GUI',
      action: 'ask',
      instruction: 'Confirm mutations',
      enabled: true,
      toolNames: ['box_apply_edits'],
      ownerUserId: admin.id,
    });
    server.connectors.createAutoApproveRule({
      name: 'Ask on mutating GUI',
      action: 'ask',
      instruction: 'Confirm GUI mutations',
      enabled: true,
      toolNames: ['box_gui_action'],
      ownerUserId: admin.id,
    });
    const first = path.join(siblingDir, 'note.txt');
    fs.writeFileSync(first, 'hello');
    streamCalls(server, [
      { id: 'read', name: 'box_read_file', arguments: { path: first } },
      { id: 'edits', name: 'box_apply_edits', arguments: { edits: [{ path: path.join(extraRoot, 'out.txt'), content: 'x' }] } },
      { id: 'gui', name: 'box_gui_action', arguments: { action: 'click', x: 10, y: 10 } },
    ]);
    kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Read then mutate.', clientNonce: 'parked-mut' });
    await kernel.drainAgent('main');
    const readCard = pendingCard(server, 'main');
    expect(readCard.action_signature).toBe(`path-access:${siblingDir}`);
    await kernel.resolveApproval({ agentId: 'main', entryId: readCard.entry_id, decision: 'allow-once' });
    await kernel.drainAgent('main');

    const editsCard = pendingCard(server, 'main');
    expect(editsCard.action_signature).toContain('box_apply_edits');
    expect(server.db.getTranscriptEntry('main', editsCard.entry_id)).toMatchObject({
      message: { type: 'auto-review-approval' },
    });
    await kernel.resolveApproval({ agentId: 'main', entryId: editsCard.entry_id, decision: 'deny' });
    await kernel.drainAgent('main');

    // Also test a parked mutating box_gui_action directly after a path-access read.
    streamCalls(server, [
      { id: 'read-2', name: 'box_read_file', arguments: { path: first } },
      { id: 'gui-2', name: 'box_gui_action', arguments: { action: 'click', x: 10, y: 10 } },
    ]);
    kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Read then click.', clientNonce: 'parked-gui' });
    await kernel.drainAgent('main');
    const readCard2 = pendingCard(server, 'main');
    await kernel.resolveApproval({ agentId: 'main', entryId: readCard2.entry_id, decision: 'allow-once' });
    await kernel.drainAgent('main');
    const guiCard = pendingCard(server, 'main');
    expect(guiCard.action_signature).toContain('box_gui_action');
    expect(server.db.getTranscriptEntry('main', guiCard.entry_id)).toMatchObject({
      message: { type: 'auto-review-approval' },
    });
  });

  it('uses speaker box identity during ordinary group turns after an Always grant', async () => {
    const { server, admin, siblingDir, createBot } = setupHost();
    const { db, kernel, boxManager } = server;
    boxManager.updateConfig({ hostWorkspaceIsolation: 'isolated' });
    const speaker = createBot('author', 'Author');
    db.insertAgent({ ...speaker, id: 'room', name: 'Room', isGroup: true }, ['main', speaker.id]);
    // Room has no grant for siblingDir (only speaker receives the Always grant).
    server.connectors.setBotToolPermissions(speaker.id, { tools: { box_read_file: 'allow' } });
    const file = path.join(siblingDir, 'shared-report.txt');
    fs.writeFileSync(file, 'speaker-only-content');

    streamCalls(server, [{ id: 'g-read-1', name: 'box_read_file', arguments: { path: file } }]);
    await kernel.runHiddenTurn('room', admin.id, 'Read the report.', { groupSpeakerIds: [speaker.id] });
    await kernel.drainAgent('room');
    const card = pendingCard(server, speaker.id);
    expect(card.action_signature).toBe(`path-access:${siblingDir}`);
    await kernel.resolveApproval({ agentId: speaker.id, entryId: card.entry_id, decision: 'always' });
    await kernel.drainAgent('room');

    // Subsequent ordinary group turn runs tools.execute(speaker.id, ..., { conversationAgentId: 'room' })
    // and must execute against speaker.id's granted host box, never room's ungranted box.
    const res = await kernel.tools.execute(speaker.id, admin.id, 'box_read_file', { path: file }, {
      conversationAgentId: 'room',
    });
    expect(res.isError).toBeFalsy();
    expect((res.output as { content: string }).content).toBe('speaker-only-content');
    expect(boxManager.checkHostPathAccess('room', siblingDir).allowed).toBe(false);
    expect(boxManager.checkHostPathAccess('main', siblingDir).allowed).toBe(false);
  });

  it('pauses with a folder approval card after a tool approval instead of failing with 403', async () => {
    const { server, admin, extraRoot, siblingDir } = setupHost();
    const { kernel, boxManager } = server;
    boxManager.setBotWorkspaceDir('main', extraRoot);
    server.connectors.setBotToolPermissions('main', { tools: { box_write_file: 'ask' } });
    const target = path.join(siblingDir, 'created.txt');
    streamCalls(server, [{ id: 'write', name: 'box_write_file', arguments: { path: target, content: 'after-two-cards', force: true } }]);
    kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Write outside.', clientNonce: 'write-outside' });
    await kernel.drainAgent('main');

    const toolCard = pendingCard(server, 'main');
    expect(toolCard.action_signature.startsWith('path-access:')).toBe(false);
    await kernel.resolveApproval({ agentId: 'main', entryId: toolCard.entry_id, decision: 'allow-once' });
    await kernel.drainAgent('main');
    expect(fs.existsSync(target)).toBe(false);

    const folderCard = pendingCard(server, 'main');
    expect(folderCard.action_signature).toBe(`path-access:${siblingDir}`);
    await kernel.resolveApproval({ agentId: 'main', entryId: folderCard.entry_id, decision: 'allow-once' });
    await kernel.drainAgent('main');
    expect(fs.readFileSync(target, 'utf8')).toBe('after-two-cards');
    expect(boxManager.checkHostPathAccess('main', target).allowed).toBe(false);
  });

  it('never prompts or grants another bot explicit workspaceDir or an ancestor of own workspace', () => {
    const { server, wsDir, createBot } = setupHost();
    const boxes = server.boxManager;
    const botA = createBot('bot-a', 'Bot A');
    const botB = createBot('bot-b', 'Bot B');
    const wsA = path.join(wsDir, 'private-a');
    const wsB = path.join(wsDir, 'private-b');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    boxes.setBotWorkspaceDir(botA.id, wsA);
    boxes.setBotWorkspaceDir(botB.id, wsB);

    // Cross-bot explicit custom workspaceDir must never be promptable or grantable.
    const foreign = path.join(wsB, 'canary.txt');
    expect(boxes.checkHostPathAccess(botA.id, foreign)).toMatchObject({ allowed: false, promptable: false });
    expect(() => boxes.grantBotPathAccess(botA.id, wsB, true)).toThrow();
    expect(() => boxes.grantBotPathAccess(botA.id, path.join(wsB, 'nested'), true)).toThrow();

    // Strict ancestor of own workspace must never be promptable or grantable.
    const parentGroup = path.join(wsDir, 'team');
    const nestedWs = path.join(parentGroup, 'my-ws');
    fs.mkdirSync(nestedWs, { recursive: true });
    const botC = createBot('bot-c', 'Bot C');
    boxes.setBotWorkspaceDir(botC.id, nestedWs);
    expect(boxes.checkHostPathAccess(botC.id, path.join(parentGroup, 'outside-secret.txt'))).toMatchObject({
      allowed: false,
      promptable: false,
    });
    expect(() => boxes.grantBotPathAccess(botC.id, parentGroup, true)).toThrow();
    expect(pathAccessApprovalReview(server, botC.id, botC.ownerUserId, 'box_read_file', {
      path: path.join(nestedWs, '..', 'outside-secret.txt'),
    })).toBeNull();
  });

  it('runs the path-access review after auto-review so blocked commands stay blocked', () => {
    const src = fs.readFileSync(new URL('../src/kernel/turn-tool-batch.ts', import.meta.url), 'utf8');
    const classifyIdx = src.indexOf('classifyAutoReviewAction({');
    const pathIdx = src.indexOf('pathAccessApprovalReview(deps, speaker.id, userId, tc.name, tc.arguments)');
    expect(classifyIdx).toBeGreaterThan(0);
    expect(pathIdx).toBeGreaterThan(classifyIdx);
    // Guarded by !review.required && !review.blocked right before it
    expect(src.slice(pathIdx - 300, pathIdx)).toContain('!review.required && !review.blocked');
  });

  it('isolates allow-once grants from concurrent requests for the same speaker', async () => {
    const { server, admin, extraRoot, siblingDir } = setupHost();
    const { db, kernel, boxManager } = server;
    boxManager.setBotWorkspaceDir('main', extraRoot);
    server.connectors.setBotToolPermissions('main', { tools: { box_read_file: 'allow' } });
    const file = path.join(siblingDir, 'once-secret.txt');
    fs.writeFileSync(file, 'approved-once-only');

    // Warm the bot-wide cached client before the one-shot approval runs.
    expect(boxManager.checkHostPathAccess('main', file).allowed).toBe(false);
    const cachedClient = boxManager.getClientForAgent('main', admin.id);

    streamCalls(server, [{ id: 'read-once', name: 'box_read_file', arguments: { path: file } }]);
    kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Read once.', clientNonce: 'once-iso' });
    await kernel.drainAgent('main');
    const card = pendingCard(server, 'main');
    expect(card.action_signature).toBe(`path-access:${siblingDir}`);

    const origExecute = kernel.tools.execute.bind(kernel.tools);
    let insideStarted!: () => void;
    let releaseInside!: () => void;
    const insideStartedPromise = new Promise<void>((r) => { insideStarted = r; });
    const releaseInsidePromise = new Promise<void>((r) => { releaseInside = r; });
    let capturedOneShotClient: unknown = null;
    const spy = vi.spyOn(kernel.tools, 'execute').mockImplementation(async (agentId, userId, toolName, args, opts) => {
      if (toolName === 'box_read_file' && opts?.hostApproved) {
        capturedOneShotClient = boxManager.getClientForAgent(agentId, userId);
        insideStarted();
        await releaseInsidePromise;
      }
      return origExecute(agentId, userId, toolName, args, opts);
    });

    const resolvePromise = kernel.resolveApproval({ agentId: 'main', entryId: card.entry_id, decision: 'allow-once' });
    await insideStartedPromise;

    // Concurrent request outside the allow-once AsyncLocalStorage context must NOT see the grant.
    expect(capturedOneShotClient).not.toBe(cachedClient);
    expect(boxManager.getClientForAgent('main', admin.id)).toBe(cachedClient);
    expect(boxManager.resolveHostWorkspaceForAgent('main').allowedRoots).not.toContain(siblingDir);
    expect(boxManager.checkHostPathAccess('main', file).allowed).toBe(false);
    const concurrentRes = await origExecute('main', admin.id, 'box_read_file', { path: file });
    expect(concurrentRes.isError).toBe(true);

    releaseInside();
    await resolvePromise;
    await kernel.drainAgent('main');
    spy.mockRestore();

    expect(db.getTranscriptTail('main').entries).toContainEqual(expect.objectContaining({
      kind: 'tool-result', toolCallId: 'read-once', output: expect.objectContaining({ content: 'approved-once-only' }),
    }));
    expect(boxManager.checkHostPathAccess('main', file).allowed).toBe(false);
  });

  it('releases other cached host clients when reassigning workspaceDir or allowedRoots', async () => {
    const { server, admin, wsDir, createBot } = setupHost();
    const boxes = server.boxManager;
    const botA = createBot('bot-a', 'Bot A');
    const botB = createBot('bot-b', 'Bot B');
    const wsA = path.join(wsDir, 'ws-a');
    const targetDir = path.join(wsDir, 'reassigned');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    const secretFile = path.join(targetDir, 'canary.txt');
    fs.writeFileSync(secretFile, 'belongs-to-b');

    boxes.setBotWorkspaceDir(botA.id, wsA);
    boxes.grantBotPathAccess(botA.id, targetDir, true);
    // Populate botA's cached client with access to targetDir.
    expect(boxes.checkHostPathAccess(botA.id, secretFile).allowed).toBe(true);
    const botAClientBefore = boxes.getClientForAgent(botA.id, admin.id);

    // Reassigning botB's workspaceDir to targetDir must evict botA's cached client immediately.
    boxes.setBotWorkspaceDir(botB.id, targetDir);
    expect(boxes.getClientForAgent(botA.id, admin.id)).not.toBe(botAClientBefore);
    expect(boxes.checkHostPathAccess(botA.id, secretFile).allowed).toBe(false);
    const readAttempt = await server.kernel.tools.execute(botA.id, admin.id, 'box_read_file', { path: secretFile });
    expect(readAttempt.isError).toBe(true);

    // Updating allowedRoots must also release other cached host clients.
    const botBClientBefore = boxes.getClientForAgent(botB.id, admin.id);
    boxes.setBotAllowedRoots(botA.id, []);
    expect(boxes.getClientForAgent(botB.id, admin.id)).not.toBe(botBClientBefore);
  });

  it('rejects stored persistent grants when the approved path or an ancestor becomes a symlink', () => {
    const { server, wsDir, extraRoot } = setupHost();
    const { db, boxManager } = server;
    boxManager.setBotWorkspaceDir('main', extraRoot);
    const projectA = path.join(wsDir, 'real-a');
    const projectB = path.join(wsDir, 'real-b');
    const teamA = path.join(wsDir, 'team-a');
    const teamB = path.join(wsDir, 'team-b');
    const nestedA = path.join(teamA, 'sub');
    const nestedB = path.join(teamB, 'sub');
    fs.mkdirSync(projectA);
    fs.mkdirSync(projectB);
    fs.mkdirSync(nestedA, { recursive: true });
    fs.mkdirSync(nestedB, { recursive: true });
    fs.writeFileSync(path.join(projectB, 'secret.txt'), 'b-secret');
    fs.writeFileSync(path.join(nestedB, 'secret.txt'), 'nested-b-secret');

    boxManager.grantBotPathAccess('main', projectA, true);
    boxManager.grantBotPathAccess('main', nestedA, true);
    expect(boxManager.checkHostPathAccess('main', path.join(projectA, 'x.txt')).allowed).toBe(true);
    expect(boxManager.checkHostPathAccess('main', path.join(nestedA, 'x.txt')).allowed).toBe(true);

    // Replace the approved canonical directory itself with a symlink to another grantable directory.
    fs.rmSync(projectA, { recursive: true, force: true });
    fs.symlinkSync(projectB, projectA);
    // Replace an ancestor directory segment with a symlink to another grantable tree.
    fs.rmSync(teamA, { recursive: true, force: true });
    fs.symlinkSync(teamB, teamA);

    boxManager.releaseAllHostClients();
    expect(boxManager.resolveHostWorkspaceForAgent('main').botAllowedRoots).toEqual([]);
    expect(boxManager.checkHostPathAccess('main', path.join(projectA, 'secret.txt')).allowed).toBe(false);
    expect(boxManager.checkHostPathAccess('main', path.join(projectB, 'secret.txt')).allowed).toBe(false);
    expect(boxManager.checkHostPathAccess('main', path.join(nestedA, 'secret.txt')).allowed).toBe(false);
    expect(boxManager.checkHostPathAccess('main', path.join(nestedB, 'secret.txt')).allowed).toBe(false);

    // Also verify after a simulated Host restart.
    const restarted = new BoxManager(db, { ...boxManager.getConfig(), boxMode: 'host' });
    expect(restarted.resolveHostWorkspaceForAgent('main').botAllowedRoots).toEqual([]);
    expect(restarted.checkHostPathAccess('main', path.join(projectB, 'secret.txt')).allowed).toBe(false);
    expect(restarted.checkHostPathAccess('main', path.join(nestedB, 'secret.txt')).allowed).toBe(false);
    restarted.releaseAllHostClients();
  });

  it('classifies risk for parked box_apply_patch siblings', async () => {
    const { server, admin, extraRoot, siblingDir } = setupHost();
    const { kernel, boxManager } = server;
    boxManager.setBotWorkspaceDir('main', extraRoot);
    server.connectors.setBotToolPermissions('main', {
      tools: {
        box_read_file: 'allow',
        box_apply_patch: 'allow',
      },
    });
    server.connectors.createAutoApproveRule({
      name: 'Ask on patch',
      action: 'ask',
      instruction: 'Confirm patches',
      enabled: true,
      toolNames: ['box_apply_patch'],
      ownerUserId: admin.id,
    });
    const first = path.join(siblingDir, 'note.txt');
    fs.writeFileSync(first, 'hello');
    streamCalls(server, [
      { id: 'read', name: 'box_read_file', arguments: { path: first } },
      { id: 'patch', name: 'box_apply_patch', arguments: { edits: [{ path: path.join(extraRoot, 'out.txt'), content: 'patched' }] } },
    ]);
    kernel.sendPrompt({ agentId: 'main', userId: admin.id, prompt: 'Read then patch.', clientNonce: 'parked-patch' });
    await kernel.drainAgent('main');
    const readCard = pendingCard(server, 'main');
    expect(readCard.action_signature).toBe(`path-access:${siblingDir}`);
    await kernel.resolveApproval({ agentId: 'main', entryId: readCard.entry_id, decision: 'allow-once' });
    await kernel.drainAgent('main');

    const patchCard = pendingCard(server, 'main');
    expect(patchCard.action_signature).toContain('box_apply_patch');
    expect(server.db.getTranscriptEntry('main', patchCard.entry_id)).toMatchObject({
      message: { type: 'auto-review-approval' },
    });
  });
});
