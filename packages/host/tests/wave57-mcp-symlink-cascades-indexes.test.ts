import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  executeLocalMcpTool,
  resolveJailedPath,
  resolveJailedPathAsync,
} from '../src/connectors/local-mcp.js';
import { SubagentRuntime } from '../src/kernel/engine/subagent-runtime.js';
import { handleAdminUsersDevicesRoutes } from '../src/server/routes/admin/users-devices.js';
import { HostDatabase, type AgentRecord } from '../src/storage/db.js';
import { harmonyRunScope } from '../src/storage/harmony-runs.js';
import {
  pruneRetentionData,
  RETENTION_LOG_MAX_AGE_MS,
  RETENTION_SUBAGENT_SESSIONS_MAX_ROWS,
  RETENTION_TRAYS_DISMISSED_MAX_AGE_MS,
  RETENTION_TRAYS_DISMISSED_MAX_ROWS,
} from '../src/storage/maintenance.js';
import { SCHEMA_SQL } from '../src/storage/schema.js';
import { migrateLegacyColumns } from '../src/storage/schema/column-migrations.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDir(prefix = 'rokbot-w57-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createTempHostDb(prefix = 'rokbot-w57-db-') {
  const dir = makeTempDir(prefix);
  const db = new HostDatabase(dir);
  cleanups.push(() => db.close());
  return { dir, db };
}

function seedUser(
  db: HostDatabase,
  id: string,
  role: 'admin' | 'member' = 'member',
  now = 1_760_000_000_000,
) {
  db.insertUser({
    id,
    username: `user_${id}`,
    displayName: `User ${id}`,
    role,
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  });
}

function seedAgent(
  db: HostDatabase,
  ownerUserId: string,
  id: string,
  now = 1_760_000_000_000,
): AgentRecord {
  db.insertAgent({
    id,
    ownerUserId,
    name: `Bot ${id}`,
    title: '',
    description: '',
    instructions: '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: 'blue',
    avatarStyle: 'orb',
    isActive: true,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAtMs: now,
    lastActivityAtMs: now,
    awaitingUserResponse: null,
    activeProgress: null,
    notificationsEnabled: true,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    voice: {},
    createdAtMs: now,
    updatedAtMs: now,
  });
  return db.getAgentRecord(id)!;
}

function seedAgentAssociatedData(
  db: HostDatabase,
  userId: string,
  agentId: string,
  now = 1_760_000_000_000,
) {
  db.appendTranscriptEntry(agentId, {
    id: `msg-${agentId}`,
    kind: 'message',
    role: 'user',
    content: `UniqueSearchToken_${agentId}`,
    timestampMs: now,
  });
  db.upsertPromptBaseline({
    cacheKey: `${agentId}:parent:chat`,
    agentId,
    staticDigest: 'sd',
    pinnedSystemPrompt: 'sys',
    initialRuntimeDigest: 'rd',
    lastRuntimeSectionsJson: '[]',
    lastRuntimeDigest: 'rd',
    updatedAtMs: now,
  });
  db.upsertSubagentSession({
    id: `sub-parent-${agentId}`,
    parentAgentId: agentId,
    conversationAgentId: `other-${agentId}`,
    subagentType: 'general',
    prompt: 'do work',
    status: 'done',
    messagesJson: '[]',
    stepsCompleted: 1,
    tokensUsed: 10,
    background: false,
    startedAtMs: now,
  });
  db.upsertSubagentSession({
    id: `sub-conv-${agentId}`,
    parentAgentId: `other-${agentId}`,
    conversationAgentId: agentId,
    subagentType: 'general',
    prompt: 'do work',
    status: 'done',
    messagesJson: '[]',
    stepsCompleted: 1,
    tokensUsed: 10,
    background: false,
    startedAtMs: now,
  });
  db.db
    .prepare(
      `INSERT INTO acp_runs (id, agent_id, conversation_agent_id, owner_user_id, profile_id, cwd, prompt, status, started_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, 'codex', '/tmp', 'hi', 'completed', ?, ?)`,
    )
    .run(`acp-${agentId}`, agentId, agentId, userId, now, now);
  db.createTeamTask({ conversationAgentId: agentId, title: `Task ${agentId}` });
  db.db
    .prepare(
      `INSERT INTO tool_execution_journal (conversation_id, turn_id, tool_call_id, tool_name, fingerprint, status, created_at_ms, updated_at_ms)
       VALUES (?, 'turn-1', 'tc-1', 'box_exec', 'fp', 'completed', ?, ?)`,
    )
    .run(agentId, now, now);
  db.db
    .prepare(
      `INSERT INTO notifications (id, user_id, agent_id, type, title, body, deep_link, created_at_iso, created_at_ms)
       VALUES (?, ?, ?, 'reply', 'T', 'B', '/', '2026-01-01T00:00:00Z', ?)`,
    )
    .run(`notif-${agentId}`, userId, agentId, now);
  db.addTray({ userId, agentId, category: 'system', title: `Tray ${agentId}`, body: 'b' });
  db.db
    .prepare(
      `INSERT INTO suggestion_habits (id, user_id, agent_id, normalized_key, text, last_used_at_ms)
       VALUES (?, ?, ?, ?, 'Hello', ?)`,
    )
    .run(`hab-${agentId}`, userId, agentId, `k-${agentId}`, now);
  db.db
    .prepare(
      `INSERT OR IGNORE INTO plugins (id, name, created_at_ms) VALUES ('plug-w57', 'Plug', ?)`,
    )
    .run(now);
  db.db
    .prepare(
      `INSERT INTO plugin_state (plugin_id, owner_user_id, scope, agent_id, state_key, value_json, byte_size, updated_at_ms)
       VALUES ('plug-w57', ?, 'agent', ?, 'k1', '{}', 2, ?)`,
    )
    .run(userId, agentId, now);
  db.setJsonScope(harmonyRunScope(agentId), [{ runId: 'r1' }]);
  db.upsertMemoryItem({
    scope: 'agent',
    ownerId: agentId,
    title: `Mem ${agentId}`,
    content: `Agent memory ${agentId}`,
    tags: [],
    importance: 1,
    pinned: false,
    source: 'manual',
    contentHash: `hash-${agentId}`,
  });
}

describe('Wave 57-H: MCP symlink jail hardening, cascades, indexes & pruning, memory cache', () => {
  it('P1: rejects dangling symlinks, intermediate symlinks escaping jail, and symlink swaps via O_NOFOLLOW in fs_write_file', async () => {
    const base = makeTempDir('rokbot-w57-mcp-');
    const jailDir = path.join(base, 'jail');
    const outsideDir = path.join(base, 'outside');
    fs.mkdirSync(jailDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // 1. Direct dangling symlink inside jail pointing outside
    const outsideTarget = path.join(outsideDir, 'pwned.txt');
    fs.symlinkSync(outsideTarget, path.join(jailDir, 'dangling.txt'));

    expect(() => resolveJailedPath(jailDir, 'dangling.txt', true)).toThrow(/Symlink escape rejected/);
    await expect(resolveJailedPathAsync(jailDir, 'dangling.txt', true)).rejects.toThrow(/Symlink escape rejected/);

    await expect(
      executeLocalMcpTool({
        presetId: 'mcp-filesystem',
        toolName: 'fs_write_file',
        args: { path: 'dangling.txt', content: 'escaped!' },
        config: { rootDir: jailDir },
        defaultWorkspaceDir: jailDir,
      }),
    ).rejects.toThrow(/Symlink escape rejected/);
    expect(fs.existsSync(outsideTarget)).toBe(false);

    // 2. Intermediate dangling symlink directory
    const outsideMissingDir = path.join(outsideDir, 'nonexistent-dir');
    fs.symlinkSync(outsideMissingDir, path.join(jailDir, 'dangling-dir'));
    expect(() => resolveJailedPath(jailDir, 'dangling-dir/sub/file.txt', true)).toThrow(/Symlink escape rejected/);
    await expect(
      executeLocalMcpTool({
        presetId: 'mcp-filesystem',
        toolName: 'fs_write_file',
        args: { path: 'dangling-dir/sub/file.txt', content: 'escaped!' },
        config: { rootDir: jailDir },
        defaultWorkspaceDir: jailDir,
      }),
    ).rejects.toThrow(/Symlink escape rejected/);
    expect(fs.existsSync(outsideMissingDir)).toBe(false);

    // 3. Intermediate symlink pointing to existing directory outside jail
    const outsideExistingSub = path.join(outsideDir, 'existing');
    fs.mkdirSync(outsideExistingSub, { recursive: true });
    fs.symlinkSync(outsideExistingSub, path.join(jailDir, 'escape-dir'));
    expect(() => resolveJailedPath(jailDir, 'escape-dir/new.txt', true)).toThrow(/Symlink parent escape/);
    await expect(
      executeLocalMcpTool({
        presetId: 'mcp-filesystem',
        toolName: 'fs_write_file',
        args: { path: 'escape-dir/new.txt', content: 'escaped!' },
        config: { rootDir: jailDir },
        defaultWorkspaceDir: jailDir,
      }),
    ).rejects.toThrow(/Symlink parent escape/);
    expect(fs.existsSync(path.join(outsideExistingSub, 'new.txt'))).toBe(false);

    // 4. Symlink swap between resolution and fs.promises.open is blocked by O_NOFOLLOW (ELOOP)
    const swapPath = path.join(jailDir, 'swap-target.txt');
    const swappedOutside = path.join(outsideDir, 'swapped.txt');
    const origOpen = fs.promises.open.bind(fs.promises);
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation((async (
      filePath: fs.PathLike,
      flags?: fs.OpenMode,
      mode?: fs.Mode,
    ) => {
      if (String(filePath) === fs.realpathSync(jailDir) + path.sep + 'swap-target.txt') {
        expect(Number(flags) & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW);
        fs.symlinkSync(swappedOutside, swapPath);
      }
      return origOpen(filePath, flags, mode);
    }) as typeof fs.promises.open);

    await expect(
      executeLocalMcpTool({
        presetId: 'mcp-filesystem',
        toolName: 'fs_write_file',
        args: { path: 'swap-target.txt', content: 'race' },
        config: { rootDir: jailDir },
        defaultWorkspaceDir: jailDir,
      }),
    ).rejects.toThrow();
    expect(openSpy).toHaveBeenCalled();
    expect(fs.existsSync(swappedOutside)).toBe(false);
    openSpy.mockRestore();

    // 5. Valid in-jail write + append + in-jail symlink still works
    const w1 = await executeLocalMcpTool({
      presetId: 'mcp-filesystem',
      toolName: 'fs_write_file',
      args: { path: 'sub/ok.txt', content: 'Hello' },
      config: { rootDir: jailDir },
      defaultWorkspaceDir: jailDir,
    });
    expect(w1.output).toEqual({ ok: true, path: 'sub/ok.txt', bytesWritten: 5 });

    const w2 = await executeLocalMcpTool({
      presetId: 'mcp-filesystem',
      toolName: 'fs_write_file',
      args: { path: 'sub/ok.txt', content: ' World', append: true },
      config: { rootDir: jailDir },
      defaultWorkspaceDir: jailDir,
    });
    expect(w2.output).toEqual({ ok: true, path: 'sub/ok.txt', bytesWritten: 6 });
    expect(fs.readFileSync(path.join(jailDir, 'sub', 'ok.txt'), 'utf8')).toBe('Hello World');

    fs.symlinkSync(path.join(jailDir, 'sub'), path.join(jailDir, 'in-jail-dir-link'));
    const w3 = await executeLocalMcpTool({
      presetId: 'mcp-filesystem',
      toolName: 'fs_write_file',
      args: { path: 'in-jail-dir-link/linked.txt', content: 'Inside' },
      config: { rootDir: jailDir },
      defaultWorkspaceDir: jailDir,
    });
    expect(w3.output).toEqual({ ok: true, path: 'in-jail-dir-link/linked.txt', bytesWritten: 6 });
    expect(fs.readFileSync(path.join(jailDir, 'sub', 'linked.txt'), 'utf8')).toBe('Inside');
  });

  it('P2: deleteAgents and deleteUser / DELETE /admin/users/:id purge search_messages, subagent_sessions, and all non-FK tables', async () => {
    const { db } = createTempHostDb('rokbot-w57-cascade-');
    const now = 1_760_000_000_000;
    seedUser(db, 'adm-1', 'admin', now);
    seedUser(db, 'usr-a', 'member', now);
    seedUser(db, 'usr-b', 'member', now);

    seedAgent(db, 'usr-a', 'ag-a1', now);
    seedAgent(db, 'usr-a', 'ag-a2', now);
    seedAgent(db, 'usr-b', 'ag-b1', now);

    seedAgentAssociatedData(db, 'usr-a', 'ag-a1', now);
    seedAgentAssociatedData(db, 'usr-a', 'ag-a2', now);
    seedAgentAssociatedData(db, 'usr-b', 'ag-b1', now);

    // Extra user-scoped rows for usr-a and usr-b
    for (const u of ['usr-a', 'usr-b']) {
      db.db
        .prepare(
          `INSERT INTO bot_templates (id, user_id, name, payload_json, created_at_ms, updated_at_ms)
           VALUES (?, ?, 'tpl', '{}', ?, ?)`,
        )
        .run(`tpl-${u}`, u, now, now);
      db.db
        .prepare(
          `INSERT INTO plugin_state (plugin_id, owner_user_id, scope, agent_id, state_key, value_json, byte_size, updated_at_ms)
           VALUES ('plug-w57', ?, 'user', '', 'ukey', '{}', 2, ?)`,
        )
        .run(u, now);
      db.db
        .prepare(
          `INSERT INTO trays (id, user_id, agent_id, title, body, kind, category, dismissed, created_at_ms)
           VALUES (?, ?, NULL, 'User Tray', 'b', 'system', 'system', 0, ?)`,
        )
        .run(`utray-${u}`, u, now);
    }

    // 1. deleteAgents(['ag-a1']) removes all associated rows for ag-a1 while keeping ag-a2 and ag-b1
    expect(db.deleteAgents(['ag-a1'])).toEqual(['ag-a1']);
    const count = (sql: string, ...args: unknown[]) =>
      (db.db.prepare(sql).get(...args) as { c: number }).c;

    expect(count('SELECT COUNT(*) AS c FROM search_messages WHERE agent_id = ?', 'ag-a1')).toBe(0);
    expect(count(`SELECT COUNT(*) AS c FROM messages_fts WHERE messages_fts MATCH '"UniqueSearchToken_ag-a1"'`)).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM prompt_baselines WHERE agent_id = ?', 'ag-a1')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM subagent_sessions WHERE parent_agent_id = ? OR conversation_agent_id = ?', 'ag-a1', 'ag-a1')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM acp_runs WHERE agent_id = ? OR conversation_agent_id = ?', 'ag-a1', 'ag-a1')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM team_tasks WHERE conversation_agent_id = ?', 'ag-a1')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM tool_execution_journal WHERE conversation_id = ?', 'ag-a1')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM notifications WHERE agent_id = ?', 'ag-a1')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM trays WHERE agent_id = ?', 'ag-a1')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM suggestion_habits WHERE agent_id = ?', 'ag-a1')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM plugin_state WHERE agent_id = ?', 'ag-a1')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM host_settings WHERE scope = ?', harmonyRunScope('ag-a1'))).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM memory_items WHERE scope = 'agent' AND owner_id = ?", 'ag-a1')).toBe(0);

    // ag-a2 and ag-b1 are untouched
    expect(count('SELECT COUNT(*) AS c FROM search_messages WHERE agent_id = ?', 'ag-a2')).toBe(1);
    expect(count('SELECT COUNT(*) AS c FROM prompt_baselines WHERE agent_id = ?', 'ag-a2')).toBe(1);

    // 2. DELETE /admin/users/:id WITHOUT deps.kernel cleans up ag-a2 + all usr-a rows unconditionally
    const mockRes = {
      statusCode: 200,
      writeHead: vi.fn(),
      setHeader: vi.fn(),
      end: vi.fn(),
    };
    const handled = await handleAdminUsersDevicesRoutes({
      req: { socket: { remoteAddress: '127.0.0.1' }, headers: {} } as never,
      res: mockRes as never,
      url: new URL('http://127.0.0.1/admin/api/users/usr-a'),
      method: 'DELETE',
      sub: '/users/usr-a',
      auth: { user: db.getUserById('adm-1')!, device: null, via: 'cookie', hasAdminStepUp: true } as never,
      deps: {
        db,
        bus: { disconnectUser: vi.fn(), getOnlineDeviceIds: () => new Set() },
        boxManager: { revokeTicketsForUser: vi.fn(), clearUserBoxConfig: vi.fn(), releaseHostClient: vi.fn() },
        // intentionally omit kernel!
      } as never,
    });
    expect(handled).toBe(true);
    expect(mockRes.writeHead).toHaveBeenCalledWith(200, expect.any(Object));

    expect(db.getUserById('usr-a')).toBeNull();
    expect(count('SELECT COUNT(*) AS c FROM search_messages WHERE agent_id = ?', 'ag-a2')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM prompt_baselines WHERE agent_id = ?', 'ag-a2')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM subagent_sessions WHERE parent_agent_id = ? OR conversation_agent_id = ?', 'ag-a2', 'ag-a2')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM acp_runs WHERE owner_user_id = ?', 'usr-a')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM team_tasks WHERE conversation_agent_id = ?', 'ag-a2')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM tool_execution_journal WHERE conversation_id = ?', 'ag-a2')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ?', 'usr-a')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM trays WHERE user_id = ?', 'usr-a')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM suggestion_habits WHERE user_id = ?', 'usr-a')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM plugin_state WHERE owner_user_id = ?', 'usr-a')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM bot_templates WHERE user_id = ?', 'usr-a')).toBe(0);

    // 3. Direct db.deleteUser('usr-b') also cleans up ag-b1 + usr-b rows
    expect(db.deleteUser('usr-b')).toBe(true);
    expect(count('SELECT COUNT(*) AS c FROM search_messages WHERE agent_id = ?', 'ag-b1')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM prompt_baselines WHERE agent_id = ?', 'ag-b1')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM subagent_sessions WHERE parent_agent_id = ? OR conversation_agent_id = ?', 'ag-b1', 'ag-b1')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM acp_runs WHERE owner_user_id = ?', 'usr-b')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ?', 'usr-b')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM trays WHERE user_id = ?', 'usr-b')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM suggestion_habits WHERE user_id = ?', 'usr-b')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM plugin_state WHERE owner_user_id = ?', 'usr-b')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM bot_templates WHERE user_id = ?', 'usr-b')).toBe(0);
  });

  it('P2: SubagentRuntime.purgeAgent deletes persisted subagent_sessions and maintenance prunes subagent_sessions & dismissed trays', () => {
    const { db } = createTempHostDb('rokbot-w57-sub-prune-');
    const nowMs = 1_760_000_000_000;
    seedUser(db, 'u-1', 'admin', nowMs);
    seedAgent(db, 'u-1', 'ag-1', nowMs);
    seedAgent(db, 'u-1', 'ag-2', nowMs);

    db.upsertSubagentSession({
      id: 'ss-1',
      parentAgentId: 'ag-1',
      conversationAgentId: 'ag-1',
      subagentType: 'research',
      prompt: 'p1',
      status: 'done',
      messagesJson: '[]',
      stepsCompleted: 1,
      tokensUsed: 1,
      background: false,
      startedAtMs: nowMs,
    });
    db.upsertSubagentSession({
      id: 'ss-2',
      parentAgentId: 'ag-2',
      conversationAgentId: 'ag-2',
      subagentType: 'research',
      prompt: 'p2',
      status: 'done',
      messagesJson: '[]',
      stepsCompleted: 1,
      tokensUsed: 1,
      background: false,
      startedAtMs: nowMs,
    });

    const runtime = new SubagentRuntime({ db });
    runtime.purgeAgent('ag-1');
    expect(db.getSubagentSession('ss-1')).toBeNull();
    expect(db.getSubagentSession('ss-2')).not.toBeNull();

    // Seed old/excess subagent_sessions + running subagent_session
    const oldTs = nowMs - RETENTION_LOG_MAX_AGE_MS - 10_000;
    db.db.transaction(() => {
      db.upsertSubagentSession({
        id: 'ss-old-running',
        parentAgentId: 'ag-2',
        conversationAgentId: 'ag-2',
        subagentType: 'research',
        prompt: 'keep running',
        status: 'running',
        messagesJson: '[]',
        stepsCompleted: 0,
        tokensUsed: 0,
        background: true,
        startedAtMs: oldTs,
      });
      db.upsertSubagentSession({
        id: 'ss-old-done',
        parentAgentId: 'ag-2',
        conversationAgentId: 'ag-2',
        subagentType: 'research',
        prompt: 'prune old',
        status: 'done',
        messagesJson: '[]',
        stepsCompleted: 1,
        tokensUsed: 5,
        background: false,
        startedAtMs: oldTs,
      });
      const ins = db.db.prepare(
        `INSERT INTO subagent_sessions (id, parent_agent_id, conversation_agent_id, subagent_type, prompt, status, messages_json, steps_completed, tokens_used, background, started_at_ms, updated_at_ms)
         VALUES (?, 'ag-2', 'ag-2', 'research', 'p', 'done', '[]', 1, 1, 0, ?, ?)`,
      );
      for (let i = 0; i < RETENTION_SUBAGENT_SESSIONS_MAX_ROWS + 15; i += 1) {
        ins.run(`ss-cap-${i}`, nowMs - 20_000 + i, nowMs);
      }
    })();

    // Seed old/excess dismissed trays + active tray (must keep)
    const oldTrayTs = nowMs - RETENTION_TRAYS_DISMISSED_MAX_AGE_MS - 10_000;
    db.db.transaction(() => {
      const insTray = db.db.prepare(
        `INSERT INTO trays (id, user_id, agent_id, title, body, kind, category, dismissed, created_at_ms)
         VALUES (?, 'u-1', 'ag-2', 'T', 'B', 'system', 'system', ?, ?)`,
      );
      insTray.run('tray-old-active', 0, oldTrayTs);
      insTray.run('tray-old-dismissed', 1, oldTrayTs);
      for (let i = 0; i < RETENTION_TRAYS_DISMISSED_MAX_ROWS + 20; i += 1) {
        insTray.run(`tray-dis-${i}`, 1, nowMs - 20_000 + i);
      }
    })();

    const res = pruneRetentionData(db.db, nowMs);
    expect(res.deleted.subagentSessions).toBe(17);
    expect(db.getSubagentSession('ss-old-running')).not.toBeNull();
    expect(db.getSubagentSession('ss-old-done')).toBeNull();
    expect(
      (db.db.prepare("SELECT COUNT(*) AS c FROM subagent_sessions WHERE status != 'running'").get() as { c: number }).c,
    ).toBe(RETENTION_SUBAGENT_SESSIONS_MAX_ROWS);

    expect(res.deleted.trays).toBe(21);
    expect(db.db.prepare('SELECT id FROM trays WHERE dismissed = 0').all()).toEqual([{ id: 'tray-old-active' }]);
    expect(
      (db.db.prepare('SELECT COUNT(*) AS c FROM trays WHERE dismissed = 1').get() as { c: number }).c,
    ).toBe(RETENTION_TRAYS_DISMISSED_MAX_ROWS);
  });

  it('P2: creates and upgrades trays & approvals indexes and uses them without temp B-tree sorts', () => {
    const { dir, db } = createTempHostDb('rokbot-w57-idx-');

    const expected = [
      'idx_trays_user_active',
      'idx_trays_resource',
      'idx_approvals_agent_status',
      'idx_approvals_agent_entry',
    ];
    const indexNames = (targetDb: Database.Database) =>
      (
        targetDb
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (${expected.map(() => '?').join(', ')})`)
          .all(...expected) as Array<{ name: string }>
      ).map((r) => r.name).sort();

    expect(indexNames(db.db)).toEqual([...expected].sort());

    const planText = (sql: string) =>
      (db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
        .map((r) => r.detail)
        .join(' | ');

    const traysListPlan = planText(
      "SELECT * FROM trays WHERE user_id = 'u1' AND dismissed = 0 ORDER BY created_at_ms DESC",
    );
    expect(traysListPlan).toContain('idx_trays_user_active');
    expect(traysListPlan).not.toContain('TEMP B-TREE');

    const traysResPlan = planText(
      "SELECT id FROM trays WHERE user_id = 'u1' AND category = 'box' AND resource_id = 'r1' AND dismissed = 0",
    );
    expect(traysResPlan).toContain('idx_trays_resource');

    const apprStatusPlan = planText(
      "SELECT entry_id FROM approvals WHERE agent_id = 'a1' AND status = 'pending' ORDER BY created_at_ms DESC LIMIT 1",
    );
    expect(apprStatusPlan).toContain('idx_approvals_agent_status');
    expect(apprStatusPlan).not.toContain('TEMP B-TREE');

    const apprEntryPlan = planText(
      "SELECT status, expires_at_ms FROM approvals WHERE agent_id = 'a1' AND entry_id = 'e1'",
    );
    expect(apprEntryPlan).toContain('idx_approvals_agent_entry');

    // Simulate legacy idx_trays_user_active without `dismissed`, reopen DB, verify upgrade
    db.db.exec('DROP INDEX idx_trays_user_active');
    db.db.exec('CREATE INDEX idx_trays_user_active ON trays(user_id, created_at_ms DESC)');
    db.close();

    const reopened = new HostDatabase(dir);
    cleanups.push(() => reopened.close());
    const idxCols = reopened.db
      .prepare('PRAGMA index_info(idx_trays_user_active)')
      .all() as Array<{ name: string }>;
    expect(idxCols.map((c) => c.name)).toEqual(['user_id', 'dismissed', 'created_at_ms']);

    // Also verify fresh SCHEMA_SQL + migrateLegacyColumns creates all 4 indexes
    const rawMemDb = new Database(':memory:');
    cleanups.push(() => rawMemDb.close());
    rawMemDb.exec(SCHEMA_SQL);
    migrateLegacyColumns(rawMemDb);
    expect(indexNames(rawMemDb)).toEqual([...expected].sort());
  });

  it('P2: caches legacy disk memory reads & empty misses and invalidates cleanly on writes and async reads', async () => {
    const { db } = createTempHostDb('rokbot-w57-mem-');
    const now = 1_760_000_000_000;
    seedUser(db, 'adm', 'admin', now);
    seedUser(db, 'mem', 'member', now);
    seedAgent(db, 'adm', 'ag-mem', now);

    // Seed disk-only agent memory + legacy admin user profile.md
    const agentMemPath = db.getAgentMemoryPath('ag-mem');
    fs.mkdirSync(path.dirname(agentMemPath), { recursive: true });
    fs.writeFileSync(agentMemPath, 'Disk agent note', 'utf8');

    const legacyAdminPath = path.join(db.userMemoryDir, 'profile.md');
    fs.writeFileSync(legacyAdminPath, 'Legacy admin profile', 'utf8');

    // First sync read hits disk once, then subsequent calls within TTL perform zero sync fs calls
    expect(db.getAgentMemory('ag-mem').content).toBe('Disk agent note');
    expect(db.getUserMemory('adm').content).toBe('Legacy admin profile');
    expect(db.getUserMemory('mem').content).toBe('');

    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    const statSyncSpy = vi.spyOn(fs, 'statSync');
    const existsSyncSpy = vi.spyOn(fs, 'existsSync');

    expect(db.getAgentMemory('ag-mem').content).toBe('Disk agent note');
    expect(db.getUserMemory('adm').content).toBe('Legacy admin profile');
    expect(db.getUserMemory('mem').content).toBe('');
    expect(readFileSyncSpy).not.toHaveBeenCalled();
    expect(statSyncSpy).not.toHaveBeenCalled();
    expect(existsSyncSpy).not.toHaveBeenCalled();

    // Async reads refresh disk cache even if file changed on disk directly
    fs.writeFileSync(agentMemPath, 'Refreshed async agent note', 'utf8');
    expect((await db.getAgentMemoryAsync('ag-mem')).content).toBe('Refreshed async agent note');
    expect(db.getAgentMemory('ag-mem').content).toBe('Refreshed async agent note');

    // setAgentMemory / setUserMemory write SQLite & invalidate disk fallback cache
    db.setAgentMemory('ag-mem', 'DB agent memory');
    db.setUserMemory('adm', 'DB admin memory');
    expect(db.getAgentMemory('ag-mem').content).toBe('DB agent memory');
    expect(db.getUserMemory('adm').content).toBe('DB admin memory');
  });
});
