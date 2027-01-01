import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRuntimeSections } from '../src/kernel/prompt/runtime-context.js';
import { PluginTriggerEngine } from '../src/plugins/triggers.js';
import { AttachmentService } from '../src/server/attachments.js';
import { setAgentAvatarBytes } from '../src/server/rpc/agents.js';
import { HostDatabase, type AgentRecord } from '../src/storage/db.js';
import {
  pruneRetentionData,
  RETENTION_ACP_RUNS_MAX_ROWS,
  RETENTION_APPROVALS_MAX_AGE_MS,
  RETENTION_AUTOMATION_RUNS_MAX_ROWS,
  RETENTION_LOG_MAX_AGE_MS,
  RETENTION_SEND_NONCES_MAX_AGE_MS,
  RETENTION_TURN_FILE_SNAPSHOTS_KEEP_TURNS_PER_AGENT,
  RETENTION_TURN_FILE_SNAPSHOTS_MAX_AGE_MS,
} from '../src/storage/maintenance.js';
import * as docExtract from '../src/util/doc-extract.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createTempHostDb(prefix = 'rokbot-w51-h2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = new HostDatabase(dir);
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db };
}

function seedUserAndAgent(
  db: HostDatabase,
  opts: { userId?: string; agentId?: string; name?: string; title?: string; isGroup?: boolean; createdAtMs?: number } = {},
): { userId: string; agent: AgentRecord } {
  const now = opts.createdAtMs ?? 1_750_000_000_000;
  const userId = opts.userId ?? 'u-w51';
  const agentId = opts.agentId ?? 'bot-w51';
  if (!db.getUserById(userId)) {
    db.insertUser({
      id: userId,
      username: `user_${userId}`,
      displayName: `User ${userId}`,
      role: 'admin',
      passwordHash: 'hash',
      avatarDataUrl: null,
      createdAtMs: now,
      updatedAtMs: now,
    });
  }
  if (!db.getAgentRecord(agentId)) {
    db.insertAgent({
      id: agentId,
      ownerUserId: userId,
      name: opts.name ?? `Bot ${agentId}`,
      title: opts.title ?? '',
      description: '',
      instructions: 'Large instructions payload that must not be loaded for directory listing',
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
      isGroup: Boolean(opts.isGroup),
      voice: { voiceId: 'alloy' },
      createdAtMs: now,
      updatedAtMs: now,
    });
  }
  return { userId, agent: db.getAgentRecord(agentId)! };
}

describe('Wave 51-H2: retention pruning, SQLite indexes, handle release, avatar containment, prompt directory & trigger history', () => {
  it('P1-4: pruneRetentionData enforces age and count bounds across snapshots, nonces, sessions, approvals, runs, and audit logs', () => {
    const { db } = createTempHostDb('rokbot-w51-ret-');
    const nowMs = 1_750_000_000_000;
    const { userId, agent } = seedUserAndAgent(db, { userId: 'u-ret', agentId: 'bot-ret', createdAtMs: nowMs });

    // 1. turn_file_snapshots: 25 old turns (>7 days) + 2 recent turns (<=7 days)
    const oldSnapTs = nowMs - RETENTION_TURN_FILE_SNAPSHOTS_MAX_AGE_MS - 10_000;
    const recentSnapTs = nowMs - 60_000;
    const insertSnap = db.db.prepare(
      `INSERT INTO turn_file_snapshots
       (id, agent_id, request_id, file_path, existed, workspace_only, before_content_b64, before_sha256, after_sha256, created_at_ms)
       VALUES (?, ?, ?, '/tmp/f.txt', 1, 1, 'YWJj', 's1', 's2', ?)`,
    );
    db.db.transaction(() => {
      for (let i = 0; i < 25; i += 1) {
        insertSnap.run(`snap-old-${i}`, agent.id, `req-old-${i}`, oldSnapTs + i * 100);
      }
      for (let i = 0; i < 2; i += 1) {
        insertSnap.run(`snap-new-${i}`, agent.id, `req-new-${i}`, recentSnapTs + i * 100);
      }
    })();

    // 2. send_nonces: old (>24h) vs fresh (<=24h)
    db.db
      .prepare(
        'INSERT INTO send_nonces (client_nonce, agent_id, user_id, payload_fingerprint, response_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('nonce-old', agent.id, userId, 'fp1', '{}', nowMs - RETENTION_SEND_NONCES_MAX_AGE_MS - 1_000);
    db.db
      .prepare(
        'INSERT INTO send_nonces (client_nonce, agent_id, user_id, payload_fingerprint, response_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('nonce-fresh', agent.id, userId, 'fp2', '{}', nowMs - 1_000);

    // 3. admin_sessions: expired vs active
    db.db
      .prepare('INSERT INTO admin_sessions (id, user_id, expires_at_ms, created_at_ms) VALUES (?, ?, ?, ?)')
      .run('sess-expired', userId, nowMs - 1, nowMs - 10_000);
    db.db
      .prepare('INSERT INTO admin_sessions (id, user_id, expires_at_ms, created_at_ms) VALUES (?, ?, ?, ?)')
      .run('sess-active', userId, nowMs + 60_000, nowMs - 10_000);

    // 4. approvals: old resolved, old pending (keep), active always-allowed (keep), expired always-allowed old (prune)
    const oldApprTs = nowMs - RETENTION_APPROVALS_MAX_AGE_MS - 5_000;
    const insertAppr = db.db.prepare(
      `INSERT INTO approvals (id, agent_id, entry_id, approval_type, status, decision, expires_at_ms, resolved_at_ms, always_allow_until_ms, created_at_ms)
       VALUES (?, ?, ?, 'exec', ?, ?, ?, ?, ?, ?)`,
    );
    insertAppr.run('appr-old-resolved', agent.id, 'e1', 'approved', 'allow', null, oldApprTs, null, oldApprTs);
    insertAppr.run('appr-old-pending', agent.id, 'e2', 'pending', null, nowMs + 60_000, null, null, oldApprTs);
    insertAppr.run('appr-active-grant', agent.id, 'e3', 'always-allowed', 'always', null, oldApprTs, nowMs + 60_000, oldApprTs);
    insertAppr.run('appr-old-grant', agent.id, 'e4', 'always-allowed', 'always', null, oldApprTs, nowMs - 1_000, oldApprTs);

    // 5. automation_runs: > MAX_ROWS recent finished runs + 1 old running run (must keep) + 1 old finished run
    db.db
      .prepare(
        `INSERT INTO automations (id, agent_id, name, trigger_type, cron, enabled, prompt, created_at_ms, updated_at_ms)
         VALUES ('auto-ret', ?, 'Test Routine', 'cron', '* * * * *', 1, 'ping', ?, ?)`,
      )
      .run(agent.id, nowMs, nowMs);
    const insertRun = db.db.prepare(
      `INSERT INTO automation_runs (id, automation_id, agent_id, trigger, status, started_at_ms)
       VALUES (?, 'auto-ret', ?, 'cron', ?, ?)`,
    );
    db.db.transaction(() => {
      insertRun.run('run-old-running', agent.id, 'running', nowMs - RETENTION_LOG_MAX_AGE_MS - 10_000);
      insertRun.run('run-old-done', agent.id, 'succeeded', nowMs - RETENTION_LOG_MAX_AGE_MS - 10_000);
      for (let i = 0; i < RETENTION_AUTOMATION_RUNS_MAX_ROWS + 50; i += 1) {
        insertRun.run(`run-cap-${i}`, agent.id, 'succeeded', nowMs - 10_000 + i);
      }
    })();

    // 6. webhook_deliveries, auto_approve_audit, acp_runs (plus running acp_run), security_audit_logs
    const oldLogTs = nowMs - RETENTION_LOG_MAX_AGE_MS - 10_000;
    db.db
      .prepare('INSERT INTO webhook_deliveries (id, webhook_id, status_code, ok, received_at_ms) VALUES (?, ?, 200, 1, ?)')
      .run('wd-old', 'wh-1', oldLogTs);
    db.db
      .prepare('INSERT INTO webhook_deliveries (id, webhook_id, status_code, ok, received_at_ms) VALUES (?, ?, 200, 1, ?)')
      .run('wd-new', 'wh-1', nowMs - 1_000);

    db.db
      .prepare(
        `INSERT INTO auto_approve_audit (id, agent_id, tool_name, decision, decided_at_ms)
         VALUES ('aaa-old', ?, 'box_read_file', 'allow', ?), ('aaa-new', ?, 'box_read_file', 'allow', ?)`,
      )
      .run(agent.id, oldLogTs, agent.id, nowMs - 1_000);

    const insertAcp = db.db.prepare(
      `INSERT INTO acp_runs (id, agent_id, conversation_agent_id, owner_user_id, profile_id, cwd, prompt, status, started_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, 'codex', '/tmp', 'hi', ?, ?, ?)`,
    );
    db.db.transaction(() => {
      insertAcp.run('acp-old-running', agent.id, agent.id, userId, 'running', oldLogTs, oldLogTs);
      insertAcp.run('acp-old-done', agent.id, agent.id, userId, 'completed', oldLogTs, oldLogTs);
      for (let i = 0; i < RETENTION_ACP_RUNS_MAX_ROWS + 25; i += 1) {
        insertAcp.run(`acp-cap-${i}`, agent.id, agent.id, userId, 'completed', nowMs - 5_000 + i, nowMs);
      }
    })();

    db.db
      .prepare(
        `INSERT INTO security_audit_logs (id, event_type, outcome, created_at_ms)
         VALUES ('sec-old', 'auth_fail', 'denied', ?), ('sec-new', 'auth_ok', 'ok', ?)`,
      )
      .run(oldLogTs, nowMs - 1_000);

    const result = pruneRetentionData(db.db, nowMs);

    // turn_file_snapshots: 27 total -> keep latest 20 distinct turns (18 old + 2 new), delete 7 oldest turns
    expect(result.deleted.turnFileSnapshots).toBe(25 + 2 - RETENTION_TURN_FILE_SNAPSHOTS_KEEP_TURNS_PER_AGENT);
    const snapCount = (db.db.prepare('SELECT COUNT(*) AS c FROM turn_file_snapshots').get() as { c: number }).c;
    expect(snapCount).toBe(RETENTION_TURN_FILE_SNAPSHOTS_KEEP_TURNS_PER_AGENT);

    // send_nonces & admin_sessions
    expect(result.deleted.sendNonces).toBe(1);
    expect(db.db.prepare('SELECT client_nonce FROM send_nonces').all()).toEqual([{ client_nonce: 'nonce-fresh' }]);
    expect(result.deleted.adminSessions).toBe(1);
    expect(db.db.prepare('SELECT id FROM admin_sessions').all()).toEqual([{ id: 'sess-active' }]);

    // approvals
    expect(result.deleted.approvals).toBe(2);
    const remainingApprIds = (db.db.prepare('SELECT id FROM approvals ORDER BY id ASC').all() as Array<{ id: string }>).map(
      (r) => r.id,
    );
    expect(remainingApprIds).toEqual(['appr-active-grant', 'appr-old-pending']);

    // automation_runs: old finished + 50 excess deleted, running kept
    expect(result.deleted.automationRuns).toBe(51);
    const remainingAutoFinished = (
      db.db.prepare("SELECT COUNT(*) AS c FROM automation_runs WHERE status != 'running'").get() as { c: number }
    ).c;
    expect(remainingAutoFinished).toBe(RETENTION_AUTOMATION_RUNS_MAX_ROWS);
    expect(db.db.prepare("SELECT id FROM automation_runs WHERE status = 'running'").all()).toEqual([
      { id: 'run-old-running' },
    ]);

    // webhook_deliveries, auto_approve_audit, acp_runs, security_audit_logs
    expect(result.deleted.webhookDeliveries).toBe(1);
    expect(db.db.prepare('SELECT id FROM webhook_deliveries').all()).toEqual([{ id: 'wd-new' }]);
    expect(result.deleted.autoApproveAudit).toBe(1);
    expect(db.db.prepare('SELECT id FROM auto_approve_audit').all()).toEqual([{ id: 'aaa-new' }]);
    expect(result.deleted.acpRuns).toBe(26);
    expect(
      (db.db.prepare("SELECT COUNT(*) AS c FROM acp_runs WHERE status = 'completed'").get() as { c: number }).c,
    ).toBe(RETENTION_ACP_RUNS_MAX_ROWS);
    expect(db.db.prepare("SELECT id FROM acp_runs WHERE status = 'running'").all()).toEqual([
      { id: 'acp-old-running' },
    ]);
    expect(result.deleted.securityAuditLogs).toBe(1);
    expect(db.db.prepare('SELECT id FROM security_audit_logs').all()).toEqual([{ id: 'sec-new' }]);
  });

  it('P1-5: creates and uses new trays, attachments, automation_runs, and approvals SQLite indexes', () => {
    const { dir, db } = createTempHostDb('rokbot-w51-idx-');
    const expected = [
      'idx_trays_user_active',
      'idx_attachments_agent_created',
      'idx_automation_runs_running',
      'idx_approvals_pending_agent',
    ];

    const planText = (sql: string) =>
      (db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
        .map((r) => r.detail)
        .join(' | ');

    expect(
      planText("SELECT * FROM trays WHERE user_id = 'u1' AND COALESCE(dismissed, 0) = 0 ORDER BY created_at_ms DESC"),
    ).toContain('idx_trays_user_active');
    expect(
      planText("SELECT * FROM attachments WHERE agent_id = 'a1' ORDER BY created_at_ms DESC"),
    ).toContain('idx_attachments_agent_created');
    expect(
      planText("SELECT id FROM automation_runs WHERE status = 'running' AND started_at_ms < 1000"),
    ).toContain('idx_automation_runs_running');
    expect(
      planText("SELECT id FROM approvals WHERE agent_id = 'a1' AND status = 'pending' AND expires_at_ms > 1000"),
    ).toContain('idx_approvals_pending_agent');

    // Drop and verify bootstrap recreates all four indexes on reopen
    for (const idx of expected) {
      db.db.exec(`DROP INDEX IF EXISTS ${idx}`);
    }
    db.close();
    const reopened = new HostDatabase(dir);
    cleanups.push(() => reopened.close());

    const rows = reopened.db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (${expected.map(() => '?').join(', ')})`,
      )
      .all(...expected) as Array<{ name: string }>;
    expect(rows.map((r) => r.name).sort()).toEqual([...expected].sort());
  });

  it('P1-7: AttachmentService.readTextAsync closes file handle before extractDocumentTextAsync begins', async () => {
    const { db } = createTempHostDb('rokbot-w51-att-');
    const { agent } = seedUserAndAgent(db, { userId: 'u-att', agentId: 'bot-att' });
    const svc = new AttachmentService(db);

    const attDir = path.join(db.agentsDir, agent.id, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const pdfPath = path.join(attDir, 'report.pdf');
    fs.writeFileSync(
      pdfPath,
      Buffer.from('%PDF-1.4\n1 0 obj << /Length 20 >> stream\nBT (HELLO) Tj ET\nendstream\nendobj\n%%EOF\n', 'latin1'),
    );

    let openHandles = 0;
    let closeCount = 0;
    let openHandlesDuringExtract = -1;

    const origOpen = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementation((async (...args: Parameters<typeof fs.promises.open>) => {
      const handle = await origOpen(...args);
      openHandles += 1;
      const origClose = handle.close.bind(handle);
      handle.close = (async () => {
        try {
          return await origClose();
        } finally {
          openHandles -= 1;
          closeCount += 1;
        }
      }) as typeof handle.close;
      return handle;
    }) as typeof fs.promises.open);

    vi.spyOn(docExtract, 'extractDocumentTextAsync').mockImplementation(async () => {
      openHandlesDuringExtract = openHandles;
      return {
        kind: 'text',
        text: 'extracted pdf text',
        truncated: false,
        bytes: 80,
      };
    });

    const res = await svc.readTextAsync(agent.id, pdfPath, 4096);
    expect(res.kind).toBe('text');
    expect(res.text).toBe('extracted pdf text');
    expect(closeCount).toBe(1);
    expect(openHandlesDuringExtract).toBe(0);
    expect(openHandles).toBe(0);
  });

  it('P1-8: setAgentAvatarBytes refuses to unlink avatarPath outside db.agentsDir or via symlink escape', async () => {
    const { db } = createTempHostDb('rokbot-w51-av-');
    const { userId, agent } = seedUserAndAgent(db, { userId: 'u-av', agentId: 'bot-av' });
    const user = db.getUserById(userId)!;

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w51-outside-'));
    cleanups.push(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
    const outsideFile = path.join(outsideDir, 'precious.png');
    fs.writeFileSync(outsideFile, Buffer.from('do-not-delete'));

    const deps = {
      db,
      auth: {
        assertAgentAccess: (_auth: unknown, id: string) => db.getAgentRecord(id)!,
      },
      bus: { publish: vi.fn() },
    } as never;
    const auth = { user, device: null, via: 'bearer', hasAdminStepUp: false } as never;

    // 1. Direct outside path stored in DB
    db.updateAgentFields(agent.id, { avatarPath: outsideFile });
    await setAgentAvatarBytes({
      deps,
      method: 'setAgentAvatarBytes',
      args: { id: agent.id, pngBase64: '' },
      auth,
      req: {} as never,
      slim: false,
    });
    expect(fs.existsSync(outsideFile)).toBe(true);
    expect(db.getAgentRecord(agent.id)?.avatarPath).toBeNull();

    // 2. Symlink inside agentsDir pointing outside
    const agentDir = path.join(db.agentsDir, agent.id);
    fs.mkdirSync(agentDir, { recursive: true });
    const symlinkAvatar = path.join(agentDir, 'avatar.png');
    fs.symlinkSync(outsideFile, symlinkAvatar);
    db.updateAgentFields(agent.id, { avatarPath: symlinkAvatar });
    await setAgentAvatarBytes({
      deps,
      method: 'setAgentAvatarBytes',
      args: { id: agent.id, pngBase64: '' },
      auth,
      req: {} as never,
      slim: false,
    });
    expect(fs.existsSync(outsideFile)).toBe(true);
    expect(fs.lstatSync(symlinkAvatar).isSymbolicLink()).toBe(true);
    expect(db.getAgentRecord(agent.id)?.avatarPath).toBeNull();

    // 3. Legitimate contained file inside agentsDir IS unlinked
    const validAvatar = path.join(agentDir, 'real-avatar.png');
    fs.writeFileSync(validAvatar, Buffer.from('valid'));
    db.updateAgentFields(agent.id, { avatarPath: validAvatar });
    await setAgentAvatarBytes({
      deps,
      method: 'setAgentAvatarBytes',
      args: { id: agent.id, pngBase64: '' },
      auth,
      req: {} as never,
      slim: false,
    });
    expect(fs.existsSync(validAvatar)).toBe(false);
    expect(db.getAgentRecord(agent.id)?.avatarPath).toBeNull();
  });

  it('Perf-10 & Perf-11: buildRuntimeSections uses listAgentDirectoryEntries (zero N+1) and excludes trigger_type = plugin', () => {
    const { db } = createTempHostDb('rokbot-w51-prompt-');
    const now = 1_750_000_000_000;
    const { userId, agent: bot1 } = seedUserAndAgent(db, {
      userId: 'u-prompt',
      agentId: 'bot-1',
      name: 'Alpha',
      title: 'Lead',
      createdAtMs: now,
    });
    const { agent: bot2 } = seedUserAndAgent(db, {
      userId,
      agentId: 'bot-2',
      name: 'Beta',
      title: 'Analyst',
      createdAtMs: now + 100,
    });
    const { agent: groupChat } = seedUserAndAgent(db, {
      userId,
      agentId: 'grp-1',
      name: 'Team Room',
      isGroup: true,
      createdAtMs: now + 200,
    });
    db.setGroupMembers(groupChat.id, [bot1.id, bot2.id]);

    // Insert one regular cron automation and one plugin schedule for bot1
    db.db
      .prepare(
        `INSERT INTO automations (id, agent_id, name, trigger_type, cron, enabled, prompt, created_at_ms, updated_at_ms)
         VALUES
           ('auto-cron-1', ?, 'Morning Standup', 'cron', '0 9 * * *', 1, 'summarize', ?, ?),
           ('ps-plugin-1', ?, 'Plugin Hidden Watch', 'plugin', '*/5 * * * *', 1, 'check plugin', ?, ?)`,
      )
      .run(bot1.id, now, now, bot1.id, now + 1, now + 1);

    const dirSpy = vi.spyOn(db, 'listAgentDirectoryEntries');
    const fullListSpy = vi.spyOn(db, 'listAgentRecordsForUser');
    const getRecordSpy = vi.spyOn(db, 'getAgentRecord');

    const sections = buildRuntimeSections(
      db,
      {
        userId,
        speaker: bot1,
        conversation: groupChat,
        isGroup: true,
        permittedTools: new Set(['message_agent', 'ListAgents']),
      },
      {
        tz: 'UTC',
        memoryMounts: false,
        memPolicy: {
          enabled: false,
          sharedMemoryAccess: 'disabled',
          autoExtract: false,
        } as never,
      },
    );

    expect(dirSpy).toHaveBeenCalledTimes(1);
    expect(dirSpy).toHaveBeenCalledWith(userId);
    expect(fullListSpy).not.toHaveBeenCalled();
    expect(getRecordSpy).not.toHaveBeenCalled();

    const dirSection = sections.find((s) => s.key === 'agent_directory')?.content ?? '';
    expect(dirSection).toContain('Beta (id: `bot-2`) — Analyst');
    expect(dirSection).toContain('Current group chat "Team Room" members: Alpha (`bot-1`), Beta (`bot-2`)');

    const autoSection = sections.find((s) => s.key === 'automations')?.content ?? '';
    expect(autoSection).toContain('[auto-cron-1] Morning Standup');
    expect(autoSection).not.toContain('ps-plugin-1');
    expect(autoSection).not.toContain('Plugin Hidden Watch');

    // Graceful fallback if a mock db omits listAgentDirectoryEntries
    const mockDb = {
      ...db,
      db: db.db,
      getAgentMemory: db.getAgentMemory.bind(db),
      getUserMemory: db.getUserMemory.bind(db),
      getMemoryConfigRaw: db.getMemoryConfigRaw.bind(db),
      listAgentTasks: db.listAgentTasks.bind(db),
      listAgentRecordsForUser: vi.fn(() => [bot1, bot2]),
      getGroupMemberIds: vi.fn(() => [bot1.id, bot2.id]),
      getAgentRecord: vi.fn((id: string) => (id === bot1.id ? bot1 : bot2)),
      listAgentDirectoryEntries: undefined,
    } as unknown as HostDatabase;

    const fallbackSections = buildRuntimeSections(
      mockDb,
      {
        userId,
        speaker: bot1,
        conversation: groupChat,
        isGroup: true,
      },
      {
        tz: 'UTC',
        memoryMounts: false,
        memPolicy: {
          enabled: false,
          sharedMemoryAccess: 'disabled',
          autoExtract: false,
        } as never,
      },
    );
    expect(fallbackSections.find((s) => s.key === 'agent_directory')?.content).toContain('Beta (id: `bot-2`)');
  });

  it('Perf-12: PluginTriggerEngine separates plugin_triggers_history from plugin_triggers and upgrades legacy stores', async () => {
    const { db } = createTempHostDb('rokbot-w51-trg-');
    const { userId, agent } = seedUserAndAgent(db, { userId: 'u-trg', agentId: 'bot-trg' });

    // Seed legacy single-row plugin_triggers store with embedded history
    db.setJsonScope('plugin_triggers', {
      version: 1,
      triggers: [
        {
          id: 'trg-legacy-1',
          name: 'Legacy Trigger',
          ownerUserId: userId,
          pluginId: 'test-plg',
          events: ['done'],
          enabled: true,
          action: 'wake',
          agentId: agent.id,
          agentName: agent.name,
          promptTemplate: '',
          titleTemplate: '',
          projectId: '',
          conversationId: '',
          dataFilter: {},
          oneShot: false,
          cooldownMs: 0,
          createdAt: new Date(1_750_000_000_000).toISOString(),
          updatedAt: new Date(1_750_000_000_000).toISOString(),
          lastFiredAt: null,
          firedCount: 0,
        },
      ],
      history: [
        {
          id: 'h-legacy-1',
          ts: 1_750_000_000_000,
          ownerUserId: userId,
          pluginId: 'test-plg',
          event: 'done',
          triggerId: 'trg-legacy-1',
          ok: true,
        },
      ],
      defaultAgentByPlugin: {},
    });

    const engine = new PluginTriggerEngine(db, {
      wakeBot: async () => ({ ok: true }),
    });
    engine.registerPluginMeta('test-plg', {
      builtin: true,
      permissions: { botWake: true, notifications: true },
    });

    // Legacy history is preserved and migrated to plugin_triggers_history while stripped from plugin_triggers
    const initialHistory = engine.getHistory({ userId });
    expect(initialHistory.map((h) => h.id)).toEqual(['h-legacy-1']);
    const migratedTriggersRaw = db.getJsonScope<Record<string, unknown>>('plugin_triggers', {});
    expect(migratedTriggersRaw).not.toHaveProperty('history');
    const migratedHistoryRaw = db.getJsonScope<{ history?: Array<{ id: string }> }>('plugin_triggers_history', {});
    expect(migratedHistoryRaw.history?.map((h) => h.id)).toEqual(['h-legacy-1']);

    // History-only event (bot.wake / notify) must NOT re-serialize plugin_triggers
    const setScopeSpy = vi.spyOn(db, 'setJsonScope');
    const wakeRes = await engine.handleEvent({
      pluginId: 'test-plg',
      event: 'bot.wake',
      ownerUserId: userId,
      data: { agentId: agent.id, prompt: 'ping' },
    });
    expect(wakeRes.ok).toBe(true);
    expect(setScopeSpy.mock.calls.map(([scope]) => scope)).toEqual(['plugin_triggers_history']);

    // Trigger CRUD must NOT re-serialize plugin_triggers_history
    setScopeSpy.mockClear();
    const created = engine.createTrigger(
      {
        name: 'New Trigger',
        pluginId: 'test-plg',
        events: ['ping'],
        action: 'notify',
        agentId: agent.id,
      },
      { userId, role: 'admin' },
    );
    expect(created.name).toBe('New Trigger');
    expect(setScopeSpy.mock.calls.map(([scope]) => scope)).toEqual(['plugin_triggers']);

    // Firing trigger updates plugin_triggers without embedding history, and appends to plugin_triggers_history
    setScopeSpy.mockClear();
    const firedRes = await engine.handleEvent({
      pluginId: 'test-plg',
      event: 'done',
      ownerUserId: userId,
      data: { message: 'complete' },
    });
    expect(firedRes.fired).toHaveLength(1);
    expect(setScopeSpy.mock.calls.map(([scope]) => scope).sort()).toEqual([
      'plugin_triggers',
      'plugin_triggers_history',
    ]);
    expect(db.getJsonScope<Record<string, unknown>>('plugin_triggers', {})).not.toHaveProperty('history');
    expect(engine.getHistory({ userId }).length).toBe(3);
  });
});
