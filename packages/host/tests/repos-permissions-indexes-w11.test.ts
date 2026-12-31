import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectorsManager } from '../src/connectors/manager.js';
import { AcpAgentConnection } from '../src/kernel/acp/client.js';
import { AcpAgentRegistry } from '../src/kernel/acp/registry.js';
import { backfillMissingNextRuns, insertAutomation, updateAutomation } from '../src/kernel/scheduler/automations.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import type { AgentRecord, TurnFileSnapshotRow, UserRow } from '../src/storage/db-types.js';
import { HostDatabase } from '../src/storage/db.js';

const tmpDirs: string[] = [];
const openDbs: HostDatabase[] = [];
const servers: HostServer[] = [];

function makeDir(prefix = 'rokbot-w11-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function openDb(dir: string): HostDatabase {
  const db = new HostDatabase(dir);
  openDbs.push(db);
  return db;
}

function makeDb(): { dir: string; db: HostDatabase } {
  const dir = makeDir();
  return { dir, db: openDb(dir) };
}

function makeUser(db: HostDatabase, id = 'u-1', role: 'admin' | 'member' = 'admin'): UserRow {
  const now = Date.now();
  const user: UserRow = {
    id,
    username: `user_${id}`,
    displayName: `Display ${id}`,
    role,
    passwordHash: 'hash',
    avatarDataUrl: null,
    createdAtMs: now,
    updatedAtMs: now,
  };
  db.insertUser(user);
  return user;
}

function makeAgent(db: HostDatabase, ownerUserId: string, id: string): AgentRecord {
  const now = Date.now();
  const rec: AgentRecord = {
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
    avatarColor: '#3B82F6',
    avatarStyle: 'orb',
    isActive: false,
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
  };
  db.insertAgent(rec);
  return rec;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (servers.length > 0) {
    try {
      await servers.pop()!.stop();
    } catch {
      // ignore
    }
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('SQLite indexes (w11)', () => {
  it('creates all required indexes and SQLite query planner uses them', () => {
    const { db } = makeDb();
    const indexRows = db.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all() as Array<{ name: string }>;
    const indexNames = new Set(indexRows.map((r) => r.name));

    const expectedIndexes = [
      'idx_automations_enabled_next_run',
      'idx_automations_agent_created',
      'idx_token_usage_events_provider_created',
      'idx_auto_approve_audit_agent_time',
      'idx_skills_agent_updated',
      'idx_skills_published',
      'idx_skill_reviews_skill_status',
      'idx_agents_owner',
      'idx_devices_user',
      'idx_admin_sessions_user',
      'idx_canvases_agent_updated',
      'idx_canvases_user_updated',
      'idx_canvases_public_token',
      'idx_webhooks_automation',
      'idx_activity_inbox_user_status_created',
      'idx_activity_inbox_user_agent_kind_status',
    ];
    for (const name of expectedIndexes) {
      expect(indexNames.has(name), `missing index ${name}`).toBe(true);
    }

    const planText = (sql: string) =>
      (db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
        .map((r) => r.detail)
        .join(' | ');

    expect(
      planText("SELECT * FROM automations WHERE enabled = 1 AND next_run_at_ms <= 1000"),
    ).toContain('idx_automations_enabled_next_run');
    expect(
      planText("SELECT * FROM automations WHERE agent_id = 'a1' ORDER BY created_at_ms"),
    ).toContain('idx_automations_agent_created');
    expect(
      planText("SELECT * FROM token_usage_events WHERE provider_id = 'p1' AND created_at_ms >= 10"),
    ).toContain('idx_token_usage_events_provider_created');
    expect(
      planText("SELECT * FROM auto_approve_audit WHERE agent_id = 'a1' ORDER BY decided_at_ms DESC LIMIT 10"),
    ).toContain('idx_auto_approve_audit_agent_time');
    expect(
      planText("SELECT * FROM skills WHERE agent_id = 'a1' ORDER BY updated_at_ms DESC"),
    ).toContain('idx_skills_agent_updated');
    expect(
      planText("SELECT * FROM skills WHERE published = 1"),
    ).toContain('idx_skills_published');
    expect(
      planText("SELECT COUNT(*) FROM skill_reviews WHERE skill_id = 's1' AND status = 'pending'"),
    ).toContain('idx_skill_reviews_skill_status');
    expect(planText("SELECT * FROM agents WHERE owner_user_id = 'u1'")).toContain('idx_agents_owner');
    expect(planText("SELECT * FROM devices WHERE user_id = 'u1'")).toContain('idx_devices_user');
    expect(planText("SELECT * FROM admin_sessions WHERE user_id = 'u1'")).toContain('idx_admin_sessions_user');
    expect(
      planText("SELECT * FROM canvases WHERE agent_id = 'a1' ORDER BY updated_at_ms DESC"),
    ).toContain('idx_canvases_agent_updated');
    expect(
      planText("SELECT * FROM canvases WHERE user_id = 'u1' ORDER BY updated_at_ms DESC"),
    ).toContain('idx_canvases_user_updated');
    expect(planText("SELECT * FROM canvases WHERE public_token = 'tok'")).toContain('idx_canvases_public_token');
    expect(planText("SELECT * FROM webhooks WHERE automation_id = 'auto-1'")).toContain('idx_webhooks_automation');
    expect(
      planText("SELECT * FROM activity_inbox WHERE user_id = 'u1' AND status = 'unread' ORDER BY created_at_ms DESC"),
    ).toContain('idx_activity_inbox_user_status_created');
    expect(
      planText("SELECT * FROM activity_inbox WHERE user_id = 'u1' AND agent_id = 'a1' AND kind = 'k' AND status = 'unread'"),
    ).toContain('idx_activity_inbox_user_agent_kind_status');
  });
});

describe('ConnectorsManager.listEnabledToolCatalog caching', () => {
  it('caches per caller, returns cloned views, and invalidates on mutations, TEMP TRIGGER, rollback, and data_version', () => {
    const { dir, db } = makeDb();
    const admin = makeUser(db, 'u-admin', 'admin');
    const mgr = new ConnectorsManager(db);

    mgr.installConnector({
      id: 'custom-conn',
      name: 'Custom Conn',
      kind: 'http-api',
      url: 'https://api.example.com',
      enabled: true,
      tools: [
        {
          name: 'fetch_items',
          connectorId: 'custom-conn',
          description: 'Fetch items',
          enabled: true,
          inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        },
      ],
    });

    const origPrepare = db.db.prepare.bind(db.db);
    let connectorSelects = 0;
    vi.spyOn(db.db, 'prepare').mockImplementation(((sql: string) => {
      if (/FROM\s+connectors\b/i.test(sql) && /^\s*SELECT\b/i.test(sql)) {
        connectorSelects++;
      }
      return origPrepare(sql);
    }) as typeof db.db.prepare);

    const first = mgr.listEnabledToolCatalog({ userId: admin.id, role: 'admin' });
    expect(first.map((x) => x.tool.name)).toEqual(['fetch_items']);
    expect(connectorSelects).toBe(1);

    // Cache hit -> 0 extra SQL queries
    const second = mgr.listEnabledToolCatalog({ userId: admin.id, role: 'admin' });
    expect(second).toEqual(first);
    expect(connectorSelects).toBe(1);

    // Mutating returned array & nested objects must NOT corrupt cache
    second[0]!.tool.name = 'tampered';
    second[0]!.connector.disabledTools.push('fetch_items');
    second.pop();
    const third = mgr.listEnabledToolCatalog({ userId: admin.id, role: 'admin' });
    expect(third.map((x) => x.tool.name)).toEqual(['fetch_items']);
    expect(third[0]!.connector.disabledTools).toEqual([]);
    expect(connectorSelects).toBe(1);

    // Mutation via updateConnector invalidates cache
    mgr.updateConnector('custom-conn', { disabledTools: ['fetch_items'] });
    expect(mgr.listEnabledToolCatalog({ userId: admin.id, role: 'admin' })).toEqual([]);
    const selectsAfterUpdate = connectorSelects;

    // Direct SQL write triggers TEMP TRIGGER invalidation
    origPrepare('UPDATE connectors SET config_json = ? WHERE id = ?').run('{}', 'custom-conn');
    const afterSql = mgr.listEnabledToolCatalog({ userId: admin.id, role: 'admin' });
    expect(afterSql.map((x) => x.tool.name)).toEqual(['fetch_items']);
    expect(connectorSelects).toBeGreaterThan(selectsAfterUpdate);

    // Rolled-back transaction must NOT poison cache
    expect(() => {
      db.db.transaction(() => {
        origPrepare('UPDATE connectors SET enabled = 0 WHERE id = ?').run('custom-conn');
        expect(mgr.listEnabledToolCatalog({ userId: admin.id, role: 'admin' })).toEqual([]);
        throw new Error('force rollback');
      })();
    }).toThrow('force rollback');
    expect(mgr.listEnabledToolCatalog({ userId: admin.id, role: 'admin' }).map((x) => x.tool.name)).toEqual([
      'fetch_items',
    ]);

    // Cross-connection PRAGMA data_version invalidation
    const db2 = openDb(dir);
    const mgr2 = new ConnectorsManager(db2);
    mgr2.updateConnector('custom-conn', {
      tools: [
        {
          name: 'fetch_items',
          connectorId: 'custom-conn',
          description: 'Fetch items',
          enabled: true,
          inputSchema: { type: 'object', properties: {} },
        },
        {
          name: 'create_item',
          connectorId: 'custom-conn',
          description: 'Create item',
          enabled: true,
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    });
    const afterDb2 = mgr.listEnabledToolCatalog({ userId: admin.id, role: 'admin' });
    expect(afterDb2.map((x) => x.tool.name)).toEqual(['create_item', 'fetch_items']);
  });
});

describe('ConnectorPermissions caching and resolveToolPermission query reduction', () => {
  it('eliminates duplicate bot_tool_permissions and host_settings global reads and caches auto_approve_rules', () => {
    const { dir, db } = makeDb();
    const admin = makeUser(db, 'u-perm-admin', 'admin');
    const agent = makeAgent(db, admin.id, 'bot-perm');
    const mgr = new ConnectorsManager(db);

    mgr.setBotToolPermissions(agent.id, { defaultLevel: 'ask' });
    mgr.createAutoApproveRule({
      name: 'Allow ls',
      action: 'allow',
      instruction: 'ls -la',
      toolNames: ['box_exec'],
      enabled: true,
      ownerUserId: admin.id,
    });

    const origPrepare = db.db.prepare.bind(db.db);
    let botPermSelects = 0;
    let hostSettingsSelects = 0;
    let rulesSelects = 0;
    vi.spyOn(db.db, 'prepare').mockImplementation(((sql: string) => {
      if (/^\s*SELECT\b/i.test(sql)) {
        if (/FROM\s+bot_tool_permissions\b/i.test(sql)) botPermSelects++;
        if (/FROM\s+host_settings\b/i.test(sql)) hostSettingsSelects++;
        if (/FROM\s+auto_approve_rules\b/i.test(sql)) rulesSelects++;
      }
      return origPrepare(sql);
    }) as typeof db.db.prepare);

    // First resolveToolPermission call:
    // - bot_tool_permissions already warmed by setBotToolPermissions -> 0 queries
    // - host_settings queried via getHostSettings once (2 rows: global + user, never a duplicate global read)
    // - auto_approve_rules already warmed by createAutoApproveRule -> 0 queries
    const r1 = mgr.resolveToolPermission({
      agentId: agent.id,
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'ls -la' },
    });
    expect(r1.decision).toBe('allow');
    expect(botPermSelects).toBe(0);
    expect(hostSettingsSelects).toBe(2);
    expect(rulesSelects).toBe(0);

    // Warm call: host_settings = +0, auto_approve_rules = +0, bot_tool_permissions = +0 (cached)
    const r2 = mgr.resolveToolPermission({
      agentId: agent.id,
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'pwd' },
    });
    expect(r2.decision).toBe('ask');
    expect(botPermSelects).toBe(0);
    expect(hostSettingsSelects).toBe(2);
    expect(rulesSelects).toBe(0);

    // Mutating returned rules from listAutoApproveRules must not poison cache
    const listed = mgr.listAutoApproveRules({ userId: admin.id, role: 'admin' });
    listed[0]!.toolNames?.push('mutated_tool');
    expect(mgr.listAutoApproveRules({ userId: admin.id, role: 'admin' })[0]!.toolNames).toEqual(['box_exec']);
    expect(rulesSelects).toBe(0);

    // Direct SQL mutation on bot_tool_permissions invalidates cache via TEMP TRIGGER
    origPrepare("UPDATE bot_tool_permissions SET default_level = 'allow' WHERE agent_id = ?").run(agent.id);
    const r3c = mgr.resolveToolPermission({
      agentId: agent.id,
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'pwd' },
    });
    expect(r3c.decision).toBe('allow');
    expect(botPermSelects).toBe(1);

    // Direct SQL mutation on auto_approve_rules invalidates cache via TEMP TRIGGER
    origPrepare("UPDATE auto_approve_rules SET action = 'block'").run();
    const r3 = mgr.resolveToolPermission({
      agentId: agent.id,
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'ls -la' },
    });
    expect(r3.decision).toBe('deny');
    expect(rulesSelects).toBe(1);

    // Subsequent call hits the refreshed cache
    const r3b = mgr.resolveToolPermission({
      agentId: agent.id,
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'ls -la' },
    });
    expect(r3b.decision).toBe('deny');
    expect(rulesSelects).toBe(1);

    // Cross-connection PRAGMA data_version invalidation
    const db2 = openDb(dir);
    const mgr2 = new ConnectorsManager(db2);
    mgr2.createAutoApproveRule({
      name: 'Allow cat',
      action: 'allow',
      instruction: 'cat /tmp/ok',
      toolNames: ['box_exec'],
      enabled: true,
      ownerUserId: admin.id,
    });
    const r4 = mgr.resolveToolPermission({
      agentId: agent.id,
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'cat /tmp/ok' },
    });
    expect(r4.decision).toBe('allow');
    expect(rulesSelects).toBe(2);

    // Global autoReviewInstructions.blockInstructions still takes precedence before per-bot allow
    mgr.setBotToolPermissions(agent.id, { tools: { box_exec: 'allow' } });
    db.setHostSettings(admin.id, 'admin', {
      autoReviewInstructions: { isEnabled: true, allowInstructions: [], blockInstructions: ['rm -rf'] },
    });
    const r5 = mgr.resolveToolPermission({
      agentId: agent.id,
      userId: admin.id,
      toolName: 'box_exec',
      args: { command: 'rm -rf /' },
    });
    expect(r5.decision).toBe('deny');
    expect(r5.reason).toContain('global autoReviewInstructions');
  });
});

describe('Transactions and chunked IN (...) operations', () => {
  it('rolls back recordUsage, upsertAutomationFailureActivity, resolveApprovalActivityItems, pruneOldSubagentSessions, backfillMissingNextRuns, and updateAutomation atomically on error', () => {
    const { db } = makeDb();
    const user = makeUser(db, 'u-tx', 'admin');
    const agent = makeAgent(db, user.id, 'bot-tx');

    // 1. recordUsage rolls back usage_ledger if token_usage_events fails
    db.db.exec(`
      CREATE TEMP TRIGGER fail_token_usage AFTER INSERT ON token_usage_events
      BEGIN SELECT RAISE(ABORT, 'boom_usage'); END;
    `);
    expect(() =>
      db.recordUsage({
        id: 'use-1',
        userId: user.id,
        agentId: agent.id,
        providerId: 'prov',
        profileId: 'prof',
        model: 'm1',
        input: 10,
        output: 5,
      }),
    ).toThrow('boom_usage');
    expect((db.db.prepare('SELECT COUNT(*) AS c FROM usage_ledger').get() as { c: number }).c).toBe(0);
    db.db.exec('DROP TRIGGER temp.fail_token_usage');

    // 2. upsertAutomationFailureActivity rolls back primary update if duplicate cleanup fails
    const act1 = db.createActivityItem({
      userId: user.id,
      agentId: agent.id,
      kind: 'automation-failed',
      title: 'Old 1',
      payload: { automationId: 'auto-x', failureCount: 1 },
    });
    db.createActivityItem({
      userId: user.id,
      agentId: agent.id,
      kind: 'automation-failed',
      title: 'Old 2',
      payload: { automationId: 'auto-x', failureCount: 1 },
    });
    db.db.exec(`
      CREATE TEMP TRIGGER fail_dup_read AFTER UPDATE OF status ON activity_inbox
      WHEN NEW.status = 'read'
      BEGIN SELECT RAISE(ABORT, 'boom_act'); END;
    `);
    expect(() =>
      db.upsertAutomationFailureActivity({
        userId: user.id,
        agentId: agent.id,
        automationId: 'auto-x',
        runId: 'run-2',
        trigger: 'cron',
        title: 'New Title',
        body: 'New Body',
      }),
    ).toThrow('boom_act');
    const actRow = db.db.prepare('SELECT title FROM activity_inbox WHERE id = ?').get(act1.id) as { title: string };
    expect(actRow.title).toBe('Old 1');
    db.db.exec('DROP TRIGGER temp.fail_dup_read');

    // 3. resolveApprovalActivityItems rolls back on mid-loop failure
    db.createActivityItem({
      userId: user.id,
      agentId: agent.id,
      kind: 'approval-needed',
      title: 'Apr 1',
      payload: { entryId: 'e1' },
    });
    db.createActivityItem({
      userId: user.id,
      agentId: agent.id,
      kind: 'approval-needed',
      title: 'Apr 2',
      payload: { entryId: 'e2' },
    });
    let updCount = 0;
    db.db.function('__test_fail_second', () => {
      updCount++;
      if (updCount >= 2) throw new Error('boom_resolve');
      return 0;
    });
    db.db.exec(`
      CREATE TEMP TRIGGER fail_second_resolve AFTER UPDATE ON activity_inbox
      WHEN NEW.kind = 'approval-needed'
      BEGIN SELECT __test_fail_second(); END;
    `);
    expect(() => db.resolveApprovalActivityItems(user.id, agent.id, undefined, 'approved')).toThrow('boom_resolve');
    const unresolvedCount = (
      db.db
        .prepare("SELECT COUNT(*) AS c FROM activity_inbox WHERE kind = 'approval-needed' AND status != 'resolved'")
        .get() as { c: number }
    ).c;
    expect(unresolvedCount).toBe(2);
    db.db.exec('DROP TRIGGER temp.fail_second_resolve');

    // 4. pruneOldSubagentSessions runs atomically
    for (let i = 0; i < 8; i++) {
      db.upsertSubagentSession({
        id: `sub-${i}`,
        parentAgentId: agent.id,
        conversationAgentId: agent.id,
        subagentType: 'research',
        prompt: 'p',
        status: 'completed',
        messagesJson: '[]',
        stepsCompleted: 1,
        tokensUsed: 10,
        background: false,
        startedAtMs: 1000 + i,
        endedAtMs: 2000 + i,
      });
    }
    expect(db.pruneOldSubagentSessions(agent.id, 5)).toBe(3);
    expect((db.db.prepare('SELECT COUNT(*) AS c FROM subagent_sessions WHERE parent_agent_id = ?').get(agent.id) as { c: number }).c).toBe(5);

    // 5. backfillMissingNextRuns & updateAutomation atomicity
    const autoId = insertAutomation(db, agent.id, {
      name: 'Cron Job',
      triggerType: 'cron',
      cron: '*/5 * * * *',
      prompt: 'Ping',
      enabled: true,
    });
    db.db.prepare('UPDATE automations SET next_run_at_ms = NULL WHERE id = ?').run(autoId);
    backfillMissingNextRuns(db);
    const backfilled = db.db.prepare('SELECT next_run_at_ms FROM automations WHERE id = ?').get(autoId) as {
      next_run_at_ms: number | null;
    };
    expect(typeof backfilled.next_run_at_ms).toBe('number');

    db.db.exec(`
      CREATE TEMP TRIGGER fail_auto_update AFTER UPDATE ON automations
      BEGIN SELECT RAISE(ABORT, 'boom_auto'); END;
    `);
    const curAuto = {
      id: autoId,
      agentId: agent.id,
      name: 'Cron Job',
      triggerType: 'cron' as const,
      schedule: { kind: 'cron' as const, cron: '*/5 * * * *' },
      cron: '*/5 * * * *',
      unattendedPolicy: 'ask' as const,
      enabled: true,
      prompt: 'Ping',
      lastStatus: null,
      nextRunAtMs: backfilled.next_run_at_ms,
      lastRunAtMs: null,
    };
    expect(() =>
      updateAutomation(db, agent.id, autoId, curAuto, { triggerType: 'webhook' }, () => {
        db.db
          .prepare(
            "INSERT INTO webhooks (id, agent_id, automation_id, name, direction, target_url, secret, enabled, created_at_ms) VALUES ('wh-fail', ?, ?, 'wh', 'inbound', '', 'sec', 1, 1)",
          )
          .run(agent.id, autoId);
      }),
    ).toThrow('boom_auto');
    // Webhook insert inside updateAutomation must have been rolled back!
    expect(db.db.prepare("SELECT * FROM webhooks WHERE id = 'wh-fail'").get()).toBeUndefined();
    db.db.exec('DROP TRIGGER temp.fail_auto_update');
  });

  it('chunks listTurnFileSnapshotsForRequests and deleteTurnFileSnapshots for >999 IDs', () => {
    const { db } = makeDb();
    const user = makeUser(db, 'u-snap', 'admin');
    const agent = makeAgent(db, user.id, 'bot-snap');

    const total = 1250;
    const requestIds: string[] = [];
    const snapshotIds: string[] = [];
    const insertAll = db.db.transaction(() => {
      for (let i = 0; i < total; i++) {
        const id = `snap-${i}`;
        const requestId = `req-${i}`;
        const row: TurnFileSnapshotRow = {
          id,
          agentId: agent.id,
          requestId,
          filePath: `/tmp/file-${i}.txt`,
          existed: true,
          workspaceOnly: true,
          beforeContentB64: null,
          beforeSha256: null,
          afterSha256: null,
          createdAtMs: 1_000_000 + (total - i), // reverse insert order to verify combined sort
        };
        db.recordTurnFileSnapshot(row);
        requestIds.push(requestId);
        snapshotIds.push(id);
      }
    });
    insertAll();

    const found = db.listTurnFileSnapshotsForRequests(agent.id, [...requestIds, requestIds[0]!, '  ']);
    expect(found).toHaveLength(total);
    expect(found[0]!.createdAtMs).toBe(1_000_001);
    expect(found[total - 1]!.createdAtMs).toBe(1_000_000 + total);

    const deleted = db.deleteTurnFileSnapshots(agent.id, [...snapshotIds, snapshotIds[10]!]);
    expect(deleted).toBe(total);
    expect(db.listTurnFileSnapshots(agent.id, 50)).toHaveLength(0);
  });
});

describe('GET /local/skills N+1 fix and atomic skill transactions', () => {
  it('fetches pending skill_reviews counts in a single GROUP BY query and rolls back failed skill writes', async () => {
    const tmpDir = makeDir('rokbot-skills-w11-');
    const server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    servers.push(server);
    await server.start(false);

    server.auth.setupFirstRun({
      username: 'admin',
      displayName: 'Admin',
      password: 'admin-password-123',
    });
    const login = server.auth.login({
      username: 'admin',
      password: 'admin-password-123',
      deviceName: 'Test',
    });

    const now = Date.now();
    for (let i = 0; i < 12; i++) {
      server.db.db
        .prepare(
          `INSERT INTO skills (id, agent_id, name, description, content, published, version, created_at_ms, updated_at_ms)
           VALUES (?, 'main', ?, '', 'body', 0, 1, ?, ?)`,
        )
        .run(`skill-${i}`, `Skill ${i}`, now + i, now + i);
      if (i % 2 === 0) {
        server.db.db
          .prepare(
            `INSERT INTO skill_reviews (id, skill_id, agent_id, skill_name, proposed_content, status, created_at_ms)
             VALUES (?, ?, 'main', ?, 'next', 'pending', ?)`,
          )
          .run(`rev-p1-${i}`, `skill-${i}`, `Skill ${i}`, now);
        server.db.db
          .prepare(
            `INSERT INTO skill_reviews (id, skill_id, agent_id, skill_name, proposed_content, status, created_at_ms)
             VALUES (?, ?, 'main', ?, 'next2', 'pending', ?)`,
          )
          .run(`rev-p2-${i}`, `skill-${i}`, `Skill ${i}`, now);
      }
      server.db.db
        .prepare(
          `INSERT INTO skill_reviews (id, skill_id, agent_id, skill_name, proposed_content, status, created_at_ms)
           VALUES (?, ?, 'main', ?, 'done', 'approved', ?)`,
        )
        .run(`rev-a-${i}`, `skill-${i}`, `Skill ${i}`, now);
    }

    const origPrepare = server.db.db.prepare.bind(server.db.db);
    let skillReviewSelects = 0;
    const spy = vi.spyOn(server.db.db, 'prepare').mockImplementation(((sql: string) => {
      if (/FROM\s+skill_reviews\b/i.test(sql) && /^\s*SELECT\b/i.test(sql)) {
        skillReviewSelects++;
      }
      return origPrepare(sql);
    }) as typeof server.db.db.prepare);

    const res = await fetch(`${server.url}/local/skills?agentId=main`, {
      headers: { Authorization: `Bearer ${login.token}` },
    });
    spy.mockRestore();

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      skills: Array<{ id: string; pendingReviewCount: number }>;
    };
    expect(json.ok).toBe(true);
    expect(json.skills).toHaveLength(12);
    expect(skillReviewSelects).toBe(1);
    for (let i = 0; i < 12; i++) {
      const s = json.skills.find((x) => x.id === `skill-${i}`)!;
      expect(s.pendingReviewCount).toBe(i % 2 === 0 ? 2 : 0);
    }

    // Atomic POST /local/skills rollback when skill_revisions insert fails
    server.db.db.exec(`
      CREATE TEMP TRIGGER fail_skill_rev AFTER INSERT ON skill_revisions
      BEGIN SELECT RAISE(ABORT, 'boom_skill_rev'); END;
    `);
    const postRes = await fetch(`${server.url}/local/skills`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'main', name: 'Atomic Fail Skill', content: 'abc' }),
    });
    expect(postRes.status).toBeGreaterThanOrEqual(400);
    expect(server.db.db.prepare("SELECT * FROM skills WHERE name = 'Atomic Fail Skill'").get()).toBeUndefined();

    // Atomic PATCH /local/skills/:id rollback when skill_revisions insert fails
    const patchRes = await fetch(`${server.url}/local/skills/skill-0`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'should-rollback' }),
    });
    expect(patchRes.status).toBeGreaterThanOrEqual(400);
    const afterFailedPatch = server.db.db.prepare('SELECT content, version FROM skills WHERE id = ?').get('skill-0') as {
      content: string;
      version: number;
    };
    expect(afterFailedPatch.content).toBe('body');
    expect(afterFailedPatch.version).toBe(1);
  });
});

describe('AcpAgentRegistry probe timeout clamping', () => {
  it('guards timeoutMs with Number.isFinite and clamps to 1_000..120_000 in probeSpec and probeAgent', async () => {
    const { db } = makeDb();
    const registry = new AcpAgentRegistry(db);
    registry.upsertProfile('node-test', {
      name: 'Node Test',
      command: process.execPath,
      args: ['-v'],
      sandbox: 'read-only',
      enabled: true,
    });

    vi.spyOn(AcpAgentConnection.prototype, 'start').mockResolvedValue({
      protocolVersion: 1,
      agentCapabilities: {},
    });
    vi.spyOn(AcpAgentConnection.prototype, 'close').mockImplementation(() => {});

    const capturedDelays: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, delay?: number, ...rest: unknown[]) => {
      if (typeof delay === 'number' || Number.isNaN(delay)) {
        capturedDelays.push(delay as number);
      }
      return origSetTimeout(fn, 50, ...rest);
    }) as typeof setTimeout);

    const cases: Array<[number | undefined, number]> = [
      [undefined, 15_000],
      [Number.NaN, 15_000],
      [Number.POSITIVE_INFINITY, 15_000],
      [Number.NEGATIVE_INFINITY, 15_000],
      [0, 1_000],
      [-500, 1_000],
      [250, 1_000],
      [999_999, 120_000],
      [5_432.9, 5_432],
    ];

    for (const [input, expected] of cases) {
      capturedDelays.length = 0;
      const specRes = await registry.probeSpec({ command: process.execPath }, { timeoutMs: input });
      expect(specRes.ok).toBe(true);
      expect(capturedDelays).toContain(expected);

      capturedDelays.length = 0;
      const agentRes = await registry.probeAgent('node-test', { timeoutMs: input });
      expect(agentRes.ok).toBe(true);
      expect(capturedDelays).toContain(expected);
    }
  });
});
