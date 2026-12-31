import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentRecord, UserRow } from '../src/storage/db-types.js';
import { HostDatabase } from '../src/storage/db.js';
import { buildUsageOverview, buildUsageReport } from '../src/storage/usage.js';

const tmpDirs: string[] = [];
const openDbs: HostDatabase[] = [];

function makeDb(prefix = 'storage-hotpath-'): HostDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  const db = new HostDatabase(dir);
  openDbs.push(db);
  return db;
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

function makeAgent(db: HostDatabase, ownerUserId: string, id: string, overrides: Partial<AgentRecord> = {}): AgentRecord {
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
    ...overrides,
  };
  db.insertAgent(rec);
  return rec;
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore double close
    }
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe('storage hot-path optimizations', () => {
  it('caches host_settings, owner user, and avatar file reads in toAgentSummary with immediate invalidation', () => {
    const db = makeDb();
    const user = makeUser(db, 'u-cache');
    const avatarDir = path.join(db.agentsDir, 'bot-1');
    fs.mkdirSync(avatarDir, { recursive: true });
    const avatarPath1 = path.join(avatarDir, 'avatar.png');
    fs.writeFileSync(avatarPath1, Buffer.from('png-bytes-v1'));

    const agents: AgentRecord[] = [];
    for (let i = 0; i < 12; i++) {
      agents.push(
        makeAgent(db, user.id, `bot-${i + 1}`, {
          avatarPath: avatarPath1,
          avatarVersion: 1,
        }),
      );
    }
    db.setMainAgentId(user.id, 'bot-1');

    const origPrepare = db.db.prepare.bind(db.db);
    let hostSettingsSelects = 0;
    vi.spyOn(db.db, 'prepare').mockImplementation(((sql: string) => {
      if (/SELECT\s+settings_json\s+FROM\s+host_settings/i.test(sql)) {
        hostSettingsSelects++;
      }
      return origPrepare(sql);
    }) as typeof db.db.prepare);
    const getUserSpy = vi.spyOn(db, 'getUserById');
    const readFileSpy = vi.spyOn(fs, 'readFileSync');

    // Batch summary pass across 12 agents + repeated passes
    const firstSummaries = agents.map((a) => db.toAgentSummary(a, false));
    const secondSummaries = agents.map((a) => db.toAgentSummary(a, false));
    expect(firstSummaries[0]?.isMain).toBe(true);
    expect(firstSummaries[1]?.isMain).toBe(false);
    expect(secondSummaries[0]?.avatarDataUrl).toBe(firstSummaries[0]?.avatarDataUrl);
    expect(secondSummaries[0]?.avatarUrl).toBe(firstSummaries[0]?.avatarUrl);

    // host_settings only queried once (for avatar_ticket_secret; mainAgentId was already primed by setMainAgentId)
    expect(hostSettingsSelects).toBeLessThanOrEqual(2);
    // owner user queried once for all 24 summary calls
    expect(getUserSpy).toHaveBeenCalledTimes(1);
    // avatar file read once across all 24 non-slim summary calls
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // Invalidate via setHostSettings (outside agents-trays.ts) -> immediate update!
    db.setHostSettings(user.id, 'admin', { mainAgentId: 'bot-2' });
    expect(db.getMainAgentId(user.id)).toBe('bot-2');
    expect(db.toAgentSummary(agents[1]!, true).isMain).toBe(true);
    expect(db.toAgentSummary(agents[0]!, true).isMain).toBe(false);

    // Invalidate via direct SQL UPDATE on host_settings -> immediate update!
    origPrepare('UPDATE host_settings SET settings_json = ? WHERE scope = ?').run(
      JSON.stringify({ mainAgentId: 'bot-3' }),
      `user:${user.id}`,
    );
    expect(db.getMainAgentId(user.id)).toBe('bot-3');

    // Invalidate owner user via updateUserProfile -> immediate update!
    db.updateUserProfile(user.id, { displayName: 'Updated Owner' });
    expect(db.toAgentSummary(agents[0]!, true).ownerDisplayName).toBe('Updated Owner');

    // Avatar file update & deletion reflected immediately
    fs.writeFileSync(avatarPath1, Buffer.from('png-bytes-v2-longer'));
    const updatedBot1 = db.updateAgentFields('bot-1', { avatarVersion: 2 })!;
    const updatedSummary = db.toAgentSummary(updatedBot1, false);
    expect(updatedSummary.avatarDataUrl).toBe(
      `data:image/png;base64,${Buffer.from('png-bytes-v2-longer').toString('base64')}`,
    );

    fs.unlinkSync(avatarPath1);
    const unlinkedSummary = db.toAgentSummary(updatedBot1, false);
    expect(unlinkedSummary.avatarDataUrl).toBeNull();
    expect(unlinkedSummary.avatarUrl).toBeNull();
    expect(unlinkedSummary.avatarVersion).toBeNull();
  });

  it('computes getTasksOverview read-only in batch without UPDATE agents writes and matches recomputeActiveProgress', () => {
    const db = makeDb();
    const user = makeUser(db, 'u-tasks');
    const a1 = makeAgent(db, user.id, 'a1', { isRunning: true });
    const a2 = makeAgent(db, user.id, 'a2', {
      isRunning: false,
      activeProgress: { phase: 'working', summary: 'stale', open: 0, blocked: 0, runningWorkers: 1 },
    });
    const a3 = makeAgent(db, user.id, 'a3', { isRunning: false });

    db.mutateAgentTask(a1.id, { op: 'create', title: 'Investigate latency', status: 'in_progress' });
    db.mutateAgentTask(a1.id, { op: 'create', title: 'Review diff', status: 'for_review' });
    db.upsertAgentGoal({
      agentId: a1.id,
      objective: 'Optimize hot paths',
      acceptanceCriteria: 'All tests green',
      status: 'active',
      mode: 'same_session',
      roundsCompleted: 1,
      maxRounds: 8,
      tokensUsed: 50,
      maxTokenBudget: null,
      consecutiveNoProgress: 0,
      consecutiveErrors: 0,
      lastProgressFingerprint: '',
      lastHandoff: '',
      blockCode: null,
      blockReason: null,
      version: 1,
      updatedAtMs: Date.now(),
    });
    db.upsertAgentWorkingState(a1.id, {
      touchedFiles: ['src/a.ts', 'src/b.ts'],
      verifications: [{ command: 'vitest', passed: true, summary: 'ok', atMs: Date.now() }],
      keyDecisions: [],
      activeConstraints: [],
    });
    db.db
      .prepare(
        "INSERT INTO approvals (id, agent_id, entry_id, approval_type, status, created_at_ms) VALUES ('apr-1', ?, 'ent-1', 'approval', 'pending', ?)",
      )
      .run(a1.id, Date.now());

    // Spy on UPDATE agents and updateAgentFields during getTasksOverview
    const updateSpy = vi.spyOn(db, 'updateAgentFields');
    const origPrepare = db.db.prepare.bind(db.db);
    const executedSql: string[] = [];
    vi.spyOn(db.db, 'prepare').mockImplementation(((sql: string) => {
      executedSql.push(sql);
      return origPrepare(sql);
    }) as typeof db.db.prepare);

    const overview = db.getTasksOverview(user.id, 'admin', true);

    expect(updateSpy).not.toHaveBeenCalled();
    expect(executedSql.some((s) => /^\s*UPDATE\s+agents\b/i.test(s))).toBe(false);

    // a2 had stale working progress with no tasks/workers -> self-heals to null in overview & omitted from active items
    // a3 is idle with no tasks -> omitted
    expect(overview.map((it) => it.agentId)).toEqual(['a1']);
    const itemA1 = overview[0]!;
    expect(itemA1.openTaskCount).toBe(2);
    expect(itemA1.blockedTaskCount).toBe(1);

    // Restore spies and verify exact parity with recomputeActiveProgress
    vi.restoreAllMocks();
    const recomputedA1 = db.recomputeActiveProgress(a1.id);
    expect(itemA1.activeProgress).toEqual(recomputedA1);
  });

  it('pages getAgentExchange in descending seq order without scanning full history', () => {
    const db = makeDb();
    const user = makeUser(db, 'u-tx');
    const main = makeAgent(db, user.id, 'main');
    const peer = makeAgent(db, user.id, 'peer-b');
    const baseMs = 1_700_000_000_000;

    db.db.transaction(() => {
      // 1,200 older non-peer messages + 10 older peer messages
      for (let i = 0; i < 1200; i++) {
        db.appendTranscriptEntry(main.id, {
          kind: 'message',
          id: `msg-${i}`,
          role: 'user',
          content: `regular message ${i}`,
          timestampMs: baseMs + i,
        });
        if (i % 120 === 0) {
          db.appendTranscriptEntry(main.id, {
            kind: 'agent-message',
            id: `old-peer-${i}`,
            fromAgent: { id: peer.id, name: peer.name },
            toAgent: { id: main.id, name: main.name },
            content: `old peer ${i}`,
            timestampMs: baseMs + i,
          } as never);
        }
      }
      // 200 tool-calls (should be skipped by SQL kind filter)
      for (let i = 0; i < 200; i++) {
        db.appendTranscriptEntry(main.id, {
          kind: 'tool-call',
          id: `tc-${i}`,
          toolCallId: `call-${i}`,
          toolName: 'box_exec',
          args: {},
          timestampMs: baseMs + 2000 + i,
        });
      }
      // 6 recent peer messages (1 of them branched)
      for (let i = 0; i < 6; i++) {
        db.appendTranscriptEntry(main.id, {
          kind: 'agent-message',
          id: `recent-peer-${i}`,
          branched: i === 4,
          fromAgent: { id: main.id, name: main.name },
          toAgent: { id: peer.id, name: peer.name },
          content: `recent peer ${i}`,
          timestampMs: baseMs + 3000 + i,
        } as never);
      }
    })();

    const parseSpy = vi.spyOn(JSON, 'parse');
    const recent = db.getAgentExchange(main.id, peer.id, 3);
    expect(recent.map((e) => e.id)).toEqual(['recent-peer-2', 'recent-peer-3', 'recent-peer-5']);
    // Must stop on the newest batch without JSON-parsing the 1,200 older messages
    expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(5);

    // Asking for more than the 5 recent entries pages back and returns exact chronological order
    const more = db.getAgentExchange(main.id, peer.id, 8);
    expect(more.map((e) => e.id)).toEqual([
      'old-peer-840',
      'old-peer-960',
      'old-peer-1080',
      'recent-peer-0',
      'recent-peer-1',
      'recent-peer-2',
      'recent-peer-3',
      'recent-peer-5',
    ]);
  });

  it('streams usage rows for range=all and matches totals, buckets, and pagination', () => {
    const db = makeDb();
    const user = makeUser(db, 'u-usage');
    const ag = makeAgent(db, user.id, 'ag-usage');
    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);

    db.db.transaction(() => {
      for (let i = 0; i < 400; i++) {
        const ts = baseMs + i * 3_600_000;
        db.recordUsage({
          id: `ev-${i}`,
          userId: user.id,
          agentId: ag.id,
          providerId: 'prov-1',
          profileId: 'prof-1',
          model: i % 2 === 0 ? 'model-a' : 'model-b',
          kind: i % 5 === 0 ? 'subagent' : 'chat',
          input: i % 2 === 0 ? 120 : 100,
          output: 50,
          cacheRead: 20,
          ttftMs: 40 + (i % 10),
          generationMs: 200,
          latencyMs: 250 + (i % 20),
          costUsd: 0.01,
          createdAtMs: ts,
        });
      }
      // Also insert one ledger-only row
      db.db
        .prepare(
          `INSERT INTO usage_ledger
           (id, user_id, agent_id, provider_id, profile_id, model, kind, status, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, ttft_ms, generation_ms, created_at_ms)
           VALUES ('led-only-1', ?, ?, 'prov-1', 'prof-1', 'model-c', 'chat', 'ok', 1000, 500, 0, 0, 0, 30, 100, ?)`,
        )
        .run(user.id, ag.id, baseMs + 500 * 3_600_000);
    })();

    const origPrepare = db.db.prepare.bind(db.db);
    let usageAllCalled = false;
    let usageIterateCalled = 0;
    vi.spyOn(db.db, 'prepare').mockImplementation(((sql: string) => {
      const stmt = origPrepare(sql);
      if (/FROM\s+(?:token_usage_events|usage_ledger)\b/i.test(sql)) {
        const origAll = stmt.all.bind(stmt);
        const origIter = stmt.iterate.bind(stmt);
        stmt.all = ((...args: unknown[]) => {
          usageAllCalled = true;
          return origAll(...args);
        }) as typeof stmt.all;
        stmt.iterate = ((...args: unknown[]) => {
          usageIterateCalled++;
          return origIter(...args);
        }) as typeof stmt.iterate;
      }
      return stmt;
    }) as typeof db.db.prepare);

    const report = buildUsageReport(db, user.id, 'admin', {
      timeZone: 'UTC',
      range: 'all',
      scope: 'all',
      filters: {},
      offset: 10,
      limit: 5,
      resolvePrice: (m) => (m === 'model-c' ? { input: 2, output: 4 } : { input: 1, output: 2 }),
    });

    expect(usageAllCalled).toBe(false);
    expect(usageIterateCalled).toBe(2);
    expect(report.totals.requests).toBe(401);
    expect(report.totals.input).toBe(200 * 120 + 200 * 100 + 1000);
    expect(report.totals.output).toBe(400 * 50 + 500);
    expect(report.requests.total).toBe(401);
    expect(report.requests.items).toHaveLength(5);
    expect(report.requests.items[0]?.id).toBe('ev-390');
    expect(report.dimensions.model.map((m) => m.key)).toEqual(['model-a', 'model-b', 'model-c']);

    const overview = buildUsageOverview(db, user.id, 'admin', 'UTC', '30d');
    expect(overview.periods.map((p) => p.id)).toEqual(['today', '7d', '30d']);
  });

  it('reconciles stale approval activities in a single batch + transaction without N+1 approval queries', () => {
    const db = makeDb();
    const user = makeUser(db, 'u-inbox');
    const ag = makeAgent(db, user.id, 'ag-inbox');
    const now = Date.now();

    const insertApproval = db.db.prepare(
      `INSERT INTO approvals (id, agent_id, entry_id, approval_type, status, expires_at_ms, created_at_ms)
       VALUES (?, ?, ?, 'auto-review-approval', ?, ?, ?)`,
    );

    db.db.transaction(() => {
      // 30 stale items: 10 missing approval, 10 expired pending, 10 already resolved
      for (let i = 0; i < 10; i++) {
        db.createActivityItem({
          userId: user.id,
          agentId: ag.id,
          kind: 'approval-needed',
          title: `Missing ${i}`,
          payload: { entryId: `missing-${i}` },
        });
        insertApproval.run(`apr-exp-${i}`, ag.id, `exp-${i}`, 'pending', now - 10_000, now - 20_000);
        db.createActivityItem({
          userId: user.id,
          agentId: ag.id,
          kind: 'approval-needed',
          title: `Expired ${i}`,
          payload: { entryId: `exp-${i}` },
        });
        insertApproval.run(`apr-done-${i}`, ag.id, `done-${i}`, 'approved', now + 60_000, now - 5_000);
        db.createActivityItem({
          userId: user.id,
          agentId: ag.id,
          kind: 'approval-needed',
          title: `Approved ${i}`,
          payload: { entryId: `done-${i}`, resolution: 'approved' },
        });
      }
      // 5 live pending approvals (3 future expiry, 2 null expiry)
      for (let i = 0; i < 5; i++) {
        insertApproval.run(
          `apr-live-${i}`,
          ag.id,
          `live-${i}`,
          'pending',
          i < 3 ? now + 60_000 : null,
          now,
        );
        db.createActivityItem({
          userId: user.id,
          agentId: ag.id,
          kind: 'approval-needed',
          title: `Live ${i}`,
          payload: { entryId: `live-${i}` },
        });
      }
    })();

    const origPrepare = db.db.prepare.bind(db.db);
    let selectCount = 0;
    let updatePrepareCount = 0;
    vi.spyOn(db.db, 'prepare').mockImplementation(((sql: string) => {
      if (/^\s*SELECT\b/i.test(sql)) selectCount++;
      if (/^\s*UPDATE\s+activity_inbox\b/i.test(sql)) updatePrepareCount++;
      return origPrepare(sql);
    }) as typeof db.db.prepare);

    const reconciled = db.reconcileStaleApprovalActivities();
    expect(reconciled).toBe(30);
    expect(selectCount).toBe(1);
    expect(updatePrepareCount).toBe(1);

    // Calling again when clean performs 1 SELECT and 0 UPDATEs
    selectCount = 0;
    updatePrepareCount = 0;
    expect(db.reconcileStaleApprovalActivities()).toBe(0);
    expect(selectCount).toBe(1);
    expect(updatePrepareCount).toBe(0);

    vi.restoreAllMocks();
    const unresolved = db.listActivityInbox(user.id, { status: 'unresolved' });
    expect(unresolved).toHaveLength(5);
    const resolved = db.listActivityInbox(user.id, { status: 'resolved' });
    expect(resolved).toHaveLength(30);
    const approvedItem = resolved.find((r) => r.payload.entryId === 'done-0');
    expect(approvedItem?.payload.resolution).toBe('approved');
    const expiredItem = resolved.find((r) => r.payload.entryId === 'exp-0');
    expect(expiredItem?.payload.resolution).toBe('expired');
  });
});
