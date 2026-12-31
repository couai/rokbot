import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { AgentMessages } from '../src/kernel/agent-messages.js';
import { GroupOrchestrator } from '../src/kernel/group-orchestrator.js';
import { GroupTurns } from '../src/kernel/group-turns.js';
import type { TurnGeneration } from '../src/kernel/turn-lifecycle.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase, type AgentRecord } from '../src/storage/db.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function makeTempDir(prefix = 'rokbot-w12-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeAgent(id: string, ownerUserId: string, name = id, extra: Partial<AgentRecord> = {}): AgentRecord {
  const now = Date.now();
  return {
    id,
    ownerUserId,
    name,
    title: name,
    description: '',
    instructions: '',
    role: 'assistant',
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: 'circle',
    avatarColor: 'blue',
    avatarStyle: 'orb',
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAtMs: 0,
    lastActivityAtMs: 0,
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
    ...extra,
  };
}

async function bootAdminHost() {
  const dir = makeTempDir('rokbot-w12-host-');
  const server: HostServer = createHostServer({ dataDir: dir, port: 0, host: '127.0.0.1', forceDemoLlm: true });
  await server.start(false);
  cleanups.push(() => server.stop());

  const admin = server.auth.setupFirstRun({
    username: 'admin',
    displayName: 'Admin',
    password: 'admin-password-123',
  });
  const otherUser = server.auth.createUser({
    username: 'bob',
    displayName: 'Bob',
    password: 'bob-password-123',
    role: 'member',
  });

  const loginRes = await fetch(`${server.url}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Origin: server.url },
    body: JSON.stringify({ username: 'admin', password: 'admin-password-123' }),
  });
  expect(loginRes.status).toBe(200);
  const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
  const headers = {
    Cookie: cookie,
    Origin: server.url,
    'x-rokbot-csrf': '1',
    'Content-Type': 'application/json',
  };
  return { server, admin, otherUser, cookie, headers };
}

describe('W12 Admin Skills, Proactive Batching & Transactions', () => {
  it('pushes owner/agent filtering and LIMIT into SQL on GET /admin/api/skills', async () => {
    const { server, otherUser, cookie } = await bootAdminHost();
    const bobAgent = server.db.listAgentRecordsForUser(otherUser.id, 'member')[0]!;
    const now = Date.now();

    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published, version, created_at_ms, updated_at_ms)
         VALUES (?, NULL, 'Global Skill', '', 'g', 1, 1, ?, ?)`,
      )
      .run('sk-global', now + 3, now + 3);
    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published, version, created_at_ms, updated_at_ms)
         VALUES (?, 'main', 'Admin Skill 1', '', 'a1', 0, 1, ?, ?)`,
      )
      .run('sk-admin-1', now + 2, now + 2);
    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published, version, created_at_ms, updated_at_ms)
         VALUES (?, 'main', 'Admin Skill 2', '', 'a2', 0, 1, ?, ?)`,
      )
      .run('sk-admin-2', now + 1, now + 1);
    server.db.db
      .prepare(
        `INSERT INTO skills (id, agent_id, name, description, content, published, version, created_at_ms, updated_at_ms)
         VALUES (?, ?, 'Bob Private Skill', '', 'b', 0, 1, ?, ?)`,
      )
      .run('sk-bob', bobAgent.id, now + 10, now + 10);

    const listOwnedSpy = vi.spyOn(server.db, 'listOwnedAgentRecords');
    const prepareSpy = vi.spyOn(server.db.db, 'prepare');

    const resAll = await fetch(`${server.url}/admin/api/skills`, { headers: { Cookie: cookie } });
    expect(resAll.status).toBe(200);
    const jsonAll = (await resAll.json()) as { skills: Array<{ id: string }> };
    expect(jsonAll.skills.map((s) => s.id)).toEqual(['sk-global', 'sk-admin-1', 'sk-admin-2']);
    expect(listOwnedSpy).not.toHaveBeenCalled();

    const skillsSql = prepareSpy.mock.calls.map(([sql]) => String(sql)).find((s) => s.includes('FROM skills'));
    expect(skillsSql).toContain('LEFT JOIN agents');
    expect(skillsSql).toContain('owner_user_id');
    expect(skillsSql).toContain('LIMIT ?');

    const resLimited = await fetch(`${server.url}/admin/api/skills?limit=2`, { headers: { Cookie: cookie } });
    expect(resLimited.status).toBe(200);
    const jsonLimited = (await resLimited.json()) as { skills: Array<{ id: string }> };
    expect(jsonLimited.skills.map((s) => s.id)).toEqual(['sk-global', 'sk-admin-1']);

    const resAgent = await fetch(`${server.url}/admin/api/skills?agentId=main&limit=1`, {
      headers: { Cookie: cookie },
    });
    expect(resAgent.status).toBe(200);
    const jsonAgent = (await resAgent.json()) as { skills: Array<{ id: string }> };
    expect(jsonAgent.skills.map((s) => s.id)).toEqual(['sk-global']);
  });

  it('wraps POST /skills and PATCH|PUT /skills/:id in atomic transactions with version conflict detection', async () => {
    const { server, headers } = await bootAdminHost();

    // Seed an initial skill
    const createRes = await fetch(`${server.url}/admin/api/skills`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'main', name: 'Ops Skill', content: 'v1' }),
    });
    expect(createRes.status).toBe(201);
    const { skill } = (await createRes.json()) as { skill: { id: string; version: number } };
    expect(skill.version).toBe(1);

    // Version conflict returns 409 inside transaction without modifying DB
    const conflictRes = await fetch(`${server.url}/admin/api/skills/${skill.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ content: 'stale-write', expectedVersion: 99 }),
    });
    expect(conflictRes.status).toBe(409);
    const rowAfterConflict = server.db.db.prepare('SELECT content, version FROM skills WHERE id = ?').get(skill.id) as {
      content: string;
      version: number;
    };
    expect(rowAfterConflict).toEqual({ content: 'v1', version: 1 });

    // Trigger failure on skill_revisions rolls back both POST /skills and PATCH /skills/:id
    server.db.db.exec(`
      CREATE TEMP TRIGGER w12_fail_skill_rev AFTER INSERT ON skill_revisions
      BEGIN SELECT RAISE(ABORT, 'boom_rev'); END;
    `);
    const postFail = await fetch(`${server.url}/admin/api/skills`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ agentId: 'main', name: 'Should Rollback', content: 'abc' }),
    });
    expect(postFail.status).toBeGreaterThanOrEqual(400);
    expect(server.db.db.prepare("SELECT * FROM skills WHERE name = 'Should Rollback'").get()).toBeUndefined();

    const patchFail = await fetch(`${server.url}/admin/api/skills/${skill.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ content: 'v2-rollback', expectedVersion: 1 }),
    });
    expect(patchFail.status).toBeGreaterThanOrEqual(400);
    const rowAfterRollback = server.db.db.prepare('SELECT content, version FROM skills WHERE id = ?').get(skill.id) as {
      content: string;
      version: number;
    };
    expect(rowAfterRollback).toEqual({ content: 'v1', version: 1 });
  });

  it('batches open task counts and user interaction lookups on GET /tasks/overview & GET /proactive/settings, and wraps PUT /proactive/settings in a transaction', async () => {
    const { server, admin, headers, cookie } = await bootAdminHost();
    const now = Date.now();
    const botIds: string[] = [];

    for (let i = 0; i < 4; i++) {
      const botId = `pro-w12-${i}`;
      botIds.push(botId);
      server.db.insertAgent(makeAgent(botId, admin.id, `Pro ${i}`, { createdAtMs: now - 20 * 86_400_000 }));
      server.db.db
        .prepare(
          `INSERT INTO proactive_configs (agent_id, enabled, cooldown_minutes, max_daily_messages, quiet_hours_mode, updated_at_ms)
           VALUES (?, 1, 60, 5, 'off', ?)`,
        )
        .run(botId, now - 20 * 86_400_000);
      server.db.appendTranscriptEntry(botId, {
        kind: 'message',
        id: `u-${i}`,
        role: 'user',
        content: 'hello',
        timestampMs: now - 10_000,
      });
    }

    // bot 0 has an in_progress task; bot 1 has no open tasks
    server.db.db
      .prepare(
        `INSERT INTO agent_tasks (id, agent_id, title, status, done, created_at_ms, updated_at_ms)
         VALUES ('t-open-0', 'pro-w12-0', 'Open Task', 'in_progress', 0, ?, ?)`,
      )
      .run(now, now);
    server.db.setJsonScope(
      `proactive_history:${admin.id}`,
      botIds.flatMap((id) => [{ agentId: id, decision: 'sent', atMs: now - 1_000 }]),
    );

    const prepareSpy = vi.spyOn(server.db.db, 'prepare');
    const proGet = await fetch(`${server.url}/admin/api/proactive/settings`, { headers: { Cookie: cookie } });
    expect(proGet.status).toBe(200);
    const proJson = (await proGet.json()) as {
      bots: Record<string, { degradation?: { unansweredCount: number } }>;
    };
    for (const id of botIds) {
      expect(proJson.bots[id]?.degradation?.unansweredCount).toBe(1);
    }

    const sqls = prepareSpy.mock.calls.map(([s]) => String(s));
    expect(sqls.filter((s) => s.includes('FROM agent_tasks') && s.includes('GROUP BY'))).toHaveLength(1);
    expect(sqls.filter((s) => s.includes('SELECT * FROM agent_tasks WHERE agent_id = ?'))).toHaveLength(0);
    expect(sqls.filter((s) => s.includes('FROM transcript_entries') && s.includes('ROW_NUMBER()'))).toHaveLength(0);
    expect(sqls.filter((s) => s.includes('FROM transcript_entries') && s.includes('LIMIT 1'))).toHaveLength(3);

    prepareSpy.mockClear();
    const overviewRes = await fetch(`${server.url}/admin/api/tasks/overview`, { headers: { Cookie: cookie } });
    expect(overviewRes.status).toBe(200);
    const overviewSqls = prepareSpy.mock.calls.map(([s]) => String(s));
    expect(overviewSqls.filter((s) => s.includes('SELECT * FROM agent_tasks WHERE agent_id = ?'))).toHaveLength(0);
    expect(overviewSqls.filter((s) => s.includes('FROM transcript_entries') && s.includes('ROW_NUMBER()'))).toHaveLength(0);
    expect(overviewSqls.filter((s) => s.includes('FROM transcript_entries') && s.includes('LIMIT 1'))).toHaveLength(3);

    // PUT /proactive/settings wraps multi-bot upserts in a single transaction and rolls back all on failure
    server.db.db.exec(`
      CREATE TEMP TRIGGER w12_fail_second_proactive BEFORE UPDATE ON proactive_configs
      WHEN NEW.agent_id = 'pro-w12-1'
      BEGIN SELECT RAISE(ABORT, 'boom_proactive_tx'); END;
    `);
    const putFail = await fetch(`${server.url}/admin/api/proactive/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        bots: {
          'pro-w12-0': { cooldownMinutes: 15 },
          'pro-w12-1': { cooldownMinutes: 25 },
        },
      }),
    });
    expect(putFail.status).toBeGreaterThanOrEqual(400);
    const bot0After = server.db.db
      .prepare('SELECT cooldown_minutes FROM proactive_configs WHERE agent_id = ?')
      .get('pro-w12-0') as { cooldown_minutes: number };
    expect(bot0After.cooldown_minutes).toBe(60);
  });
});

describe('W12 Memory Config & Auto-Approve Finite Number Validation', () => {
  it('rejects non-finite numbers on PUT|PATCH /admin/api/memory/config and guards saveMemoryConfig against NaN', async () => {
    const { server, headers } = await bootAdminHost();

    const badPayloads = [
      '{"minNewTurns": 1e309}',
      '{"idleSeconds": null}',
      '{"dreamIdleMinutes": "NaN"}',
      '{"dreamIntervalHours": -1e309}',
      '{"dreamMinNewItems": null}',
      '{"agentBudgetChars": 1e309}',
      '{"userBudgetChars": "bad"}',
      '{"promptBudgetChars": 1e309}',
      '{"externalProvider": {"timeoutMs": 1e309}}',
      '{"externalProvider": {"prefetchTimeoutMs": null}}',
    ];

    for (const method of ['PUT', 'PATCH'] as const) {
      for (const rawBody of badPayloads) {
        const res = await fetch(`${server.url}/admin/api/memory/config`, {
          method,
          headers,
          body: rawBody,
        });
        expect(res.status, `${method} ${rawBody}`).toBe(400);
      }
    }

    // Direct saveMemoryConfig guard: NaN / Infinity must never corrupt JSON to null
    server.db.saveMemoryConfig({
      minNewTurns: 5,
      idleSeconds: 120,
      dreamIdleMinutes: 90,
      dreamIntervalHours: 12,
      dreamMinNewItems: 10,
      agentBudgetChars: 4000,
      userBudgetChars: 2500,
      promptBudgetChars: 3500,
      externalProvider: { timeoutMs: 8000, prefetchTimeoutMs: 900 },
    });
    server.db.saveMemoryConfig({
      minNewTurns: Number.NaN,
      idleSeconds: Number.POSITIVE_INFINITY,
      dreamIdleMinutes: Number.NEGATIVE_INFINITY,
      dreamIntervalHours: Number.NaN,
      dreamMinNewItems: Number.NaN,
      agentBudgetChars: Number.NaN,
      userBudgetChars: Number.POSITIVE_INFINITY,
      promptBudgetChars: Number.NaN,
      externalProvider: { timeoutMs: Number.NaN, prefetchTimeoutMs: Number.POSITIVE_INFINITY },
    });

    const rawRow = server.db.db
      .prepare("SELECT settings_json FROM host_settings WHERE scope = 'memory_config'")
      .get() as { settings_json: string };
    const persisted = JSON.parse(rawRow.settings_json) as Record<string, unknown>;
    expect(persisted.minNewTurns).toBe(5);
    expect(persisted.idleSeconds).toBe(120);
    expect(persisted.dreamIdleMinutes).toBe(90);
    expect(persisted.dreamIntervalHours).toBe(12);
    expect(persisted.dreamMinNewItems).toBe(10);
    expect(persisted.agentBudgetChars).toBe(4000);
    expect(persisted.userBudgetChars).toBe(2500);
    expect(persisted.promptBudgetChars).toBe(3500);
    const persistedExt = persisted.externalProvider as Record<string, unknown>;
    expect(persistedExt.timeoutMs).toBe(8000);
    expect(persistedExt.prefetchTimeoutMs).toBe(900);
  });

  it('rejects non-finite priority in POST /admin/api/auto-approve/rules', async () => {
    const { server, headers } = await bootAdminHost();

    for (const rawBody of [
      '{"name":"Bad1","action":"allow","instruction":"test","priority":1e309}',
      '{"name":"Bad2","action":"allow","instruction":"test","priority":null}',
      '{"name":"Bad3","action":"allow","instruction":"test","priority":"high"}',
    ]) {
      const res = await fetch(`${server.url}/admin/api/auto-approve/rules`, {
        method: 'POST',
        headers,
        body: rawBody,
      });
      expect(res.status, rawBody).toBe(400);
    }

    const okRes = await fetch(`${server.url}/admin/api/auto-approve/rules`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Good', action: 'allow', instruction: 'git status', priority: 10 }),
    });
    expect(okRes.status).toBe(201);
  });
});

describe('W12 AgentMessages Transactions, Bounded Caches & Tail Reply Correlation', () => {
  function setupDbAndMessages() {
    const dir = makeTempDir('rokbot-w12-am-');
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());
    const now = Date.now();
    db.insertUser({
      id: 'u1',
      username: 'user1',
      displayName: 'User 1',
      role: 'admin',
      passwordHash: 'hash',
      avatarDataUrl: null,
      createdAtMs: now,
      updatedAtMs: now,
    });
    db.insertAgent(makeAgent('sender', 'u1', 'Sender'));
    db.insertAgent(makeAgent('target', 'u1', 'Target'));

    const published: Array<{ channel: string; payload: Record<string, unknown> }> = [];
    const bus = {
      publish(channel: string, payload: Record<string, unknown>) {
        published.push({ channel, payload });
      },
      hasForegroundClient() {
        return false;
      },
    };
    const am = new AgentMessages({
      db,
      bus,
      turns: { current: () => undefined },
      runHiddenTurn: async () => {},
      runFollowUpTurn: () => {},
      executeSubagentLoop: (() => ({
        record: { id: 'sub-1', status: 'running' },
        promise: new Promise(() => {}),
      })) as unknown as NonNullable<ConstructorParameters<typeof AgentMessages>[0]['executeSubagentLoop']>,
      subagents: {
        getSubagent: () => undefined,
        listRunningSubagents: () => [],
        hasRunningInConversation: () => false,
      },
    });
    return { db, am, published };
  }

  it('commits sendAgentMessage atomically, updates unread_count in SQL without losing concurrent increments, and publishes bus events post-commit', () => {
    const { db, am, published } = setupDbAndMessages();

    // Simulate a concurrent increment landing on target between initial getAgentRecord and the SQL UPDATE
    const origGetAgent = db.getAgentRecord.bind(db);
    let injected = false;
    vi.spyOn(db, 'getAgentRecord').mockImplementation((id: string) => {
      const rec = origGetAgent(id);
      if (id === 'target' && rec && !injected) {
        injected = true;
        db.db.prepare('UPDATE agents SET unread_count = unread_count + 3, has_unread = 1 WHERE id = ?').run('target');
      }
      return rec;
    });

    const okRes = am.sendAgentMessage({
      fromAgentId: 'sender',
      toAgentId: 'target',
      userId: 'u1',
      message: 'Hello target',
      dispatchTurn: false,
    });
    expect(okRes.ok).toBe(true);

    // Must reflect 3 + 1 = 4, NOT stale 0 + 1 = 1
    const targetAfter = origGetAgent('target')!;
    expect(targetAfter.unreadCount).toBe(4);
    expect(targetAfter.hasUnread).toBe(true);

    const targetUpsertEvent = published.find(
      (e) => e.channel === 'agent-upserted' && (e.payload.agent as { id: string }).id === 'target',
    );
    expect((targetUpsertEvent?.payload.agent as { unreadCount: number }).unreadCount).toBe(4);

    // If recipient transcript insert fails inside the transaction, sender entry and bus events must NOT exist
    published.length = 0;
    db.db.exec(`
      CREATE TEMP TRIGGER w12_fail_target_tx AFTER INSERT ON transcript_entries
      WHEN NEW.agent_id = 'target'
      BEGIN SELECT RAISE(ABORT, 'boom_target_transcript'); END;
    `);
    expect(() =>
      am.sendAgentMessage({
        fromAgentId: 'sender',
        toAgentId: 'target',
        userId: 'u1',
        message: 'Should rollback completely',
        dispatchTurn: false,
      }),
    ).toThrow(/boom_target_transcript/);

    expect(published).toHaveLength(0);
    const senderEntries = db.getTranscriptTail('sender', undefined, 50).entries;
    expect(senderEntries.map((e) => (e as { content?: string }).content)).toEqual(['Hello target']);
    expect(origGetAgent('target')!.unreadCount).toBe(4);
  });

  it('keys recentInternalDispatches by SHA-256, caps at 1024 entries, and prunes resetGenerations on delete/bound', async () => {
    const { db, am } = setupDbAndMessages();
    const hugeSecret = 'X'.repeat(2048);

    const r1 = await am.dispatchInternalPeerTask({
      fromAgentId: 'sender',
      toAgentId: 'target',
      userId: 'u1',
      message: hugeSecret,
      awaitResult: false,
    });
    expect(r1.ok).toBe(true);

    const dispatches = (am as unknown as { recentInternalDispatches: Map<string, { ts: number }> }).recentInternalDispatches;
    expect(dispatches.size).toBe(1);
    const [storedKey] = [...dispatches.keys()];
    expect(storedKey).toMatch(/^[a-f0-9]{64}$/);
    expect(storedKey).not.toContain('sender');
    expect(storedKey).not.toContain(hugeSecret);

    // Duplicate suppression still works within 10s
    const rDup = await am.dispatchInternalPeerTask({
      fromAgentId: 'sender',
      toAgentId: 'target',
      userId: 'u1',
      message: hugeSecret,
      awaitResult: false,
    });
    expect(rDup.ok).toBe(false);

    // Cap at 1024 entries
    const recFn = (am as unknown as { recordInternalDispatch: (s: string, t: string, m: string, n: number) => void })
      .recordInternalDispatch.bind(am);
    const now = Date.now();
    for (let i = 0; i < 1100; i++) {
      recFn('sender', 'target', `msg-${i}`, now);
    }
    expect(dispatches.size).toBe(1024);

    // resetGenerations prunes on agent delete and bounds at 1024
    const gens = (am as unknown as { resetGenerations: Map<string, number> }).resetGenerations;
    am.invalidateAgent('target');
    expect(gens.get('target')).toBe(1);

    db.deleteAgents(['target']);
    am.invalidateAgent('target');
    expect(gens.has('target')).toBe(false);
    expect(dispatches.size).toBe(0);

    // Explicit deleted flag also prunes even if getAgentRecord returns non-null
    am.invalidateAgent('sender');
    expect(gens.get('sender')).toBe(1);
    am.invalidateAgent('sender', { deleted: true });
    expect(gens.has('sender')).toBe(false);

    // Bound resetGenerations at 1024 for existing agents
    vi.spyOn(db, 'getAgentRecord').mockImplementation((id: string) => makeAgent(id, 'u1', id));
    for (let i = 0; i < 1100; i++) {
      am.invalidateAgent(`agent-cap-${i}`);
    }
    expect(gens.size).toBe(1024);
  });

  it('stops extractCorrelatedVisibleReply at subsequent peer messages when startIdx < 0', () => {
    const { db, am } = setupDbAndMessages();
    const t0 = 1_000_000;
    const recipientEntryId = 'msg-req-1';

    // Simulate >50 entries (mock tail returns only the last 50, pushing recipientEntryId out so startIdx === -1)
    const tail50 = [
      { kind: 'message', id: 'old-peer', role: 'assistant', fromAgent: { id: 'other', name: 'Other', kind: 'agent' }, content: 'old req', timestampMs: t0 - 500 },
      { kind: 'message', id: 'our-reply', role: 'assistant', content: 'Answer to req 1', timestampMs: t0 + 100 },
      { kind: 'message', id: 'next-peer', role: 'assistant', fromAgent: { id: 'sender', name: 'Sender', kind: 'agent' }, content: 'req 2', timestampMs: t0 + 200 },
      { kind: 'message', id: 'next-reply', role: 'assistant', content: 'Answer to req 2', timestampMs: t0 + 300 },
    ];
    vi.spyOn(db, 'getTranscriptTail').mockImplementation((agentId: string) => {
      if (agentId === 'sender') return { entries: [] };
      return { entries: tail50 as never };
    });

    const extract = (
      am as unknown as {
        extractCorrelatedVisibleReply: (
          targetId: string,
          senderId: string,
          recipientEntryId: string | undefined,
          senderBeforeIds: Set<string>,
          startedAtMs: number,
        ) => { text: string | null; errorText: string | null; fromExplicitPeerReply: boolean };
      }
    ).extractCorrelatedVisibleReply.bind(am);

    const result = extract('target', 'sender', recipientEntryId, new Set(), t0);
    expect(result.text).toBe('Answer to req 1');
  });
});

describe('W12 GroupTurns per-wave error propagation', () => {
  it('throws wave >= 2 complete failures instead of swallowing them when totalPosts > 0 from wave 1', async () => {
    const dir = makeTempDir('rokbot-w12-gt-');
    const db = new HostDatabase(dir);
    cleanups.push(() => db.close());

    const now = Date.now();
    db.insertUser({
      id: 'u1',
      username: 'u1',
      displayName: 'U1',
      role: 'admin',
      passwordHash: 'h',
      avatarDataUrl: null,
      createdAtMs: now,
      updatedAtMs: now,
    });
    const alpha = makeAgent('alpha', 'u1', 'Alpha');
    const beta = makeAgent('beta', 'u1', 'Beta');
    const group = makeAgent('grp', 'u1', 'Room', { isGroup: true });
    db.insertAgent(alpha);
    db.insertAgent(beta);
    db.insertAgent(group, ['alpha', 'beta']);

    const gt = new GroupTurns({
      db,
      router: {
        resolveDecisionProvider: async () => null,
        recordDecisionLog: () => {},
      },
      groupOrchestrator: new GroupOrchestrator(db),
      turns: { queued: () => 0 },
      pendingWorkLedger: {
        beginTurn: () => 'pw-1',
        setTurnSpeakers: () => {},
      },
      isDemoLlmMode: () => true,
      runBotLoop: async (_conv, speaker) => {
        if (speaker.id === 'alpha') {
          db.appendTranscriptEntry(group.id, {
            kind: 'send-message',
            id: 'post-alpha-1',
            streaming: false,
            author: { id: 'alpha', name: 'Alpha', kind: 'agent' },
            message: { type: 'text', content: '@Beta please handle step 2' },
            timestampMs: Date.now(),
          });
          return { input: 10, output: 5, cacheRead: 0, reasoning: 0 };
        }
        throw new Error('Wave 2 LLM failure');
      },
      executeTurn: async () => {},
    });

    const controller = new AbortController();
    const turn: TurnGeneration = {
      id: 'turn-1',
      signal: controller.signal,
      assertLive: () => {},
      isLive: () => true,
      abort: () => controller.abort(),
    } as unknown as TurnGeneration;

    await expect(gt.runGroupSpeakers(group, 'u1', '@Alpha start', 'req-1', turn)).rejects.toThrow('Wave 2 LLM failure');
  });
});
