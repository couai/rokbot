import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { createReplyBuffer } from '../src/kernel/turn-reply-buffer.js';
import type { AgentRecord, UserRow } from '../src/storage/db-types.js';
import { HostDatabase } from '../src/storage/db.js';
import type { TurnDelivery } from '../src/kernel/turn-delivery.js';

const tmpDirs: string[] = [];
const openDbs: HostDatabase[] = [];

function makeDir(prefix = 'sqlite-hotpath-caches-'): string {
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

describe('SQLite hot-path caches & updateAgentFields parity', () => {
  it('caches getModelConfigRow per connection, clones on return, and invalidates on triggers, mutators, and data_version', () => {
    const { dir, db } = makeDb();
    const origPrepare = db.db.prepare.bind(db.db);
    let modelSelects = 0;
    vi.spyOn(db.db, 'prepare').mockImplementation(((sql: string) => {
      if (/FROM\s+model_config\b/i.test(sql) && /^\s*SELECT\b/i.test(sql)) {
        modelSelects++;
      }
      return origPrepare(sql);
    }) as typeof db.db.prepare);

    const row1 = db.getModelConfigRow();
    const row2 = db.getModelConfigRow();
    const row3 = db.getModelConfigRow();
    expect(modelSelects).toBe(1);
    expect(row2).toEqual(row1);
    expect(row3).toEqual(row1);

    // Mutating returned config must not corrupt cached state
    row2.config.providers.push({
      id: 'mutated-in-memory',
      name: 'Mutated',
      apiFormat: 'openai',
      baseUrl: 'https://example.invalid',
      apiKey: 'secret',
      enabled: true,
      models: [],
    } as never);
    expect(db.getModelConfigRow().config.providers.some((p) => p.id === 'mutated-in-memory')).toBe(false);
    expect(modelSelects).toBe(1);

    // mutateModelConfig invalidates cache immediately
    const mutated = db.mutateModelConfig((cfg) => ({
      config: {
        ...cfg,
        providers: [
          ...cfg.providers,
          {
            id: 'prov-1',
            name: 'Provider 1',
            apiFormat: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-1',
            enabled: true,
            models: [],
          } as never,
        ],
      },
    }));
    const afterMutate = db.getModelConfigRow();
    expect(afterMutate.revision).toBe(mutated.revision);
    expect(afterMutate.config.providers.some((p) => p.id === 'prov-1')).toBe(true);
    const selectsAfterMutate = modelSelects;
    expect(db.getModelConfigRow().revision).toBe(mutated.revision);
    expect(modelSelects).toBe(selectsAfterMutate);

    // saveModelConfig invalidates cache immediately
    const saved = db.saveModelConfig(
      {
        ...afterMutate.config,
        providers: [
          {
            id: 'prov-2',
            name: 'Provider 2',
            apiFormat: 'anthropic',
            baseUrl: 'https://api.anthropic.com',
            apiKey: 'sk-2',
            enabled: true,
            models: [],
          } as never,
        ],
      },
      'degraded',
      'rate limited',
    );
    const afterSave = db.getModelConfigRow();
    expect(afterSave.revision).toBe(saved.revision);
    expect(afterSave.status).toBe('degraded');
    expect(afterSave.error).toBe('rate limited');
    expect(afterSave.config.providers.map((p) => p.id)).toEqual(['prov-2']);

    // Direct SQL UPDATE triggers TEMP TRIGGER invalidation immediately
    origPrepare('UPDATE model_config SET reload_status = ?, reload_error = ?, revision = revision + 1 WHERE id = 1').run(
      'direct-sql',
      'manual edit',
    );
    const afterDirectSql = db.getModelConfigRow();
    expect(afterDirectSql.status).toBe('direct-sql');
    expect(afterDirectSql.error).toBe('manual edit');
    expect(afterDirectSql.revision).toBe(saved.revision + 1);

    // Rolled-back transaction must NOT poison cache
    expect(() => {
      db.db.transaction(() => {
        origPrepare('UPDATE model_config SET reload_status = ? WHERE id = 1').run('uncommitted-tx');
        expect(db.getModelConfigRow().status).toBe('uncommitted-tx');
        throw new Error('force rollback');
      })();
    }).toThrow('force rollback');
    expect(db.getModelConfigRow().status).toBe('direct-sql');

    // Multi-connection PRAGMA data_version invalidation
    const db2 = openDb(dir);
    db2.mutateModelConfig((cfg) => ({
      config: { ...cfg },
      status: 'from-db2',
      error: null,
    }));
    const fromDb1 = db.getModelConfigRow();
    expect(fromDb1.status).toBe('from-db2');
    expect(fromDb1.revision).toBe(afterDirectSql.revision + 1);
  });

  it('caches getHostSettings per user, isolates mutations, and invalidates across host_settings, users, registered_computers, and data_version', () => {
    const { dir, db } = makeDb();
    const admin = makeUser(db, 'u-admin', 'admin');
    const member = makeUser(db, 'u-member', 'member');
    const otherMember = makeUser(db, 'u-other', 'member');

    db.setHostSettings(admin.id, 'admin', {
      localToolPermissionByMachineId: {
        'comp-1': 'always',
        'comp-2': 'ask',
      },
    });
    db.db
      .prepare(
        `INSERT INTO registered_computers (id, user_id, label, platform, last_seen_at_ms, created_at_ms)
         VALUES ('comp-1', ?, 'Mac 1', 'darwin', 100, 100), ('comp-2', ?, 'Mac 2', 'darwin', 100, 100)`,
      )
      .run(member.id, otherMember.id);

    const origPrepare = db.db.prepare.bind(db.db);
    let settingsSelects = 0;
    vi.spyOn(db.db, 'prepare').mockImplementation(((sql: string) => {
      if (/FROM\s+(?:host_settings|users|registered_computers)\b/i.test(sql) && /^\s*SELECT\b/i.test(sql)) {
        settingsSelects++;
      }
      return origPrepare(sql);
    }) as typeof db.db.prepare);

    const m1 = db.getHostSettings(member.id);
    const m2 = db.getHostSettings(member.id);
    const o1 = db.getHostSettings(otherMember.id);
    expect(m1.localToolPermissionByMachineId).toEqual({ 'comp-1': 'always' });
    expect(m2).toEqual(m1);
    expect(o1.localToolPermissionByMachineId).toEqual({ 'comp-2': 'ask' });
    const primedSelects = settingsSelects;

    // Repeated calls hit cache with zero SQL queries
    expect(db.getHostSettings(member.id)).toEqual(m1);
    expect(db.getHostSettings(otherMember.id)).toEqual(o1);
    expect(settingsSelects).toBe(primedSelects);

    // Mutating returned object does not poison cache
    m2.pinnedAgentIds.push('hacked');
    m2.autoReviewInstructions.allowInstructions.push('rm -rf');
    if (m2.localToolPermissionByMachineId) m2.localToolPermissionByMachineId['comp-1'] = 'never';
    const m3 = db.getHostSettings(member.id);
    expect(m3.pinnedAgentIds).toEqual([]);
    expect(m3.autoReviewInstructions.allowInstructions).toEqual([]);
    expect(m3.localToolPermissionByMachineId).toEqual({ 'comp-1': 'always' });
    expect(settingsSelects).toBe(primedSelects);

    // User-scoped setHostSettings invalidates only that user
    db.setHostSettings(member.id, 'member', { pinnedAgentIds: ['bot-a'] });
    expect(db.getHostSettings(member.id).pinnedAgentIds).toEqual(['bot-a']);
    const selectsBeforeOther = settingsSelects;
    expect(db.getHostSettings(otherMember.id).pinnedAgentIds).toEqual([]);
    expect(settingsSelects).toBe(selectsBeforeOther);

    // setJsonScope on global invalidates all cached users
    db.setJsonScope('global', { ...db.getJsonScope('global', {}), localToolPermission: 'never' });
    expect(db.getHostSettings(member.id).localToolPermission).toBe('never');
    expect(db.getHostSettings(otherMember.id).localToolPermission).toBe('never');

    // Direct SQL write to host_settings invalidates immediately
    origPrepare('UPDATE host_settings SET settings_json = ? WHERE scope = ?').run(
      JSON.stringify({ pinnedAgentIds: ['bot-sql'] }),
      `user:${member.id}`,
    );
    expect(db.getHostSettings(member.id).pinnedAgentIds).toEqual(['bot-sql']);

    // Direct SQL UPDATE on registered_computers ownership invalidates affected users immediately
    origPrepare('UPDATE registered_computers SET user_id = ? WHERE id = ?').run(member.id, 'comp-2');
    expect(db.getHostSettings(member.id).localToolPermissionByMachineId).toEqual({
      'comp-1': 'always',
      'comp-2': 'ask',
    });
    expect(db.getHostSettings(otherMember.id).localToolPermissionByMachineId).toEqual({});

    // Direct SQL UPDATE on users.role invalidates that user immediately
    origPrepare('UPDATE users SET role = ? WHERE id = ?').run('admin', otherMember.id);
    expect(db.getHostSettings(otherMember.id).localToolPermissionByMachineId).toEqual({
      'comp-1': 'always',
      'comp-2': 'ask',
    });

    // Multi-connection PRAGMA data_version invalidation
    const db2 = openDb(dir);
    db2.setHostSettings(member.id, 'member', { streamingReplies: true });
    expect(db.getHostSettings(member.id).streamingReplies).toBe(true);
  });

  it('caches transcript summary slice in toAgentSummary with trigger, data_version, and pendingAction TTL invalidation', () => {
    const { dir, db } = makeDb();
    const user = makeUser(db, 'u-summary', 'admin');
    const a1 = makeAgent(db, user.id, 'bot-a1');
    const a2 = makeAgent(db, user.id, 'bot-a2');
    const t0 = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

    db.appendTranscriptEntry(a1.id, {
      kind: 'message',
      id: 'm1',
      role: 'user',
      content: 'Hello bot',
      timestampMs: t0 - 5000,
    });
    db.appendTranscriptEntry(a1.id, {
      kind: 'send-message',
      id: 'sm1',
      author: { id: a1.id, name: a1.name },
      message: { type: 'text', content: 'First reply' },
      timestampMs: t0 - 4000,
    });
    db.appendTranscriptEntry(a1.id, {
      kind: 'tool-call',
      id: 'tc1',
      toolCallId: 'call-1',
      toolName: 'box_exec',
      args: {},
      timestampMs: t0 - 3000,
    } as never);
    db.appendTranscriptEntry(a1.id, {
      kind: 'send-message',
      id: 'sm2',
      author: { id: a1.id, name: a1.name },
      message: { type: 'text', content: 'Second reply' },
      timestampMs: t0 - 2000,
    });
    const beforeApproval = db.toAgentSummary(a1, true);
    expect(beforeApproval.lastMessagePreview).toBe('Second reply');
    expect(beforeApproval.pushMessageContent?.predecessorMessageId).toBe('sm1');

    db.appendTranscriptEntry(a1.id, {
      kind: 'send-message',
      id: 'apr-1',
      message: {
        type: 'auto-review-approval',
        title: 'Approve command',
        approval: {
          requestId: 'req-1',
          toolName: 'box_exec',
          status: 'pending',
          expiresAtMs: t0 + 5000,
        },
      },
      timestampMs: t0 - 1000,
    } as never);

    db.appendTranscriptEntry(a2.id, {
      kind: 'message',
      id: 'a2-m1',
      role: 'user',
      content: 'Bot A2 message',
      timestampMs: t0 - 1000,
    });

    const tailSpy = vi.spyOn(db, 'getTranscriptTail');
    const s1 = db.toAgentSummary(a1, true);
    const s2 = db.toAgentSummary(a1, true);
    const a2Summary = db.toAgentSummary(a2, true);
    expect(tailSpy).toHaveBeenCalledTimes(2); // once for a1, once for a2

    // Repeated calls hit cache
    const s3 = db.toAgentSummary(a1, true);
    expect(tailSpy).toHaveBeenCalledTimes(2);
    expect({ ...s3, snapshotSeq: s1.snapshotSeq }).toEqual(s1);
    expect(s1.lastMessagePreview).toBe('Approve command');
    expect(s1.pushMessageContent?.predecessorMessageId).toBe('sm2');
    expect(s1.newestEntryId).toBe('apr-1');
    expect(s1.pendingAction).toEqual({ kind: 'approval', since: t0 - 1000, entryId: 'apr-1' });

    // Mutating returned summary objects must not corrupt cache
    if (s2.lastEntry && s2.lastEntry.kind === 'text') s2.lastEntry.text = 'CORRUPTED';
    if (s2.pushMessageContent) s2.pushMessageContent.predecessorMessageId = 'CORRUPTED';
    if (s2.pendingAction) s2.pendingAction.entryId = 'CORRUPTED';
    const s4 = db.toAgentSummary(a1, true);
    expect(s4.lastEntry).toEqual({ kind: 'text', text: 'Approve command' });
    expect(s4.pushMessageContent?.predecessorMessageId).toBe('sm2');
    expect(s4.pendingAction).toEqual({ kind: 'approval', since: t0 - 1000, entryId: 'apr-1' });
    expect(tailSpy).toHaveBeenCalledTimes(2);

    // Before expiry: still cached
    nowSpy.mockReturnValue(t0 + 4999);
    expect(db.toAgentSummary(a1, true).pendingAction).toEqual({ kind: 'approval', since: t0 - 1000, entryId: 'apr-1' });
    expect(tailSpy).toHaveBeenCalledTimes(2);

    // At expiry (now >= expiresAtMs): cache invalidates and recomputes pendingAction -> null!
    nowSpy.mockReturnValue(t0 + 5000);
    const expiredSummary = db.toAgentSummary(a1, true);
    expect(tailSpy).toHaveBeenCalledTimes(3);
    expect(expiredSummary.pendingAction).toBeNull();
    // Subsequent call stays cached with null pendingAction
    expect(db.toAgentSummary(a1, true).pendingAction).toBeNull();
    expect(tailSpy).toHaveBeenCalledTimes(3);

    // Direct SQL INSERT on transcript_entries for a1 invalidates ONLY a1 (a2 stays cached)
    const seqRow = db.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM transcript_entries WHERE agent_id = ?')
      .get(a1.id) as { m: number };
    const newEntry = {
      kind: 'send-message',
      id: 'sm3',
      seq: seqRow.m + 1,
      author: { id: a1.id, name: a1.name },
      message: { type: 'text', content: 'Direct SQL reply' },
      timestampMs: t0 + 6000,
    };
    db.db
      .prepare(
        `INSERT INTO transcript_entries
         (id, agent_id, seq, kind, timestamp_ms, branched, payload_json)
         VALUES (?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(newEntry.id, a1.id, newEntry.seq, newEntry.kind, newEntry.timestampMs, JSON.stringify(newEntry));

    // a2 still hits cache
    expect(db.toAgentSummary(a2, true).lastMessagePreview).toBe(a2Summary.lastMessagePreview);
    expect(tailSpy).toHaveBeenCalledTimes(3);

    // a1 recomputes and reflects direct SQL write
    const afterDirectInsert = db.toAgentSummary(a1, true);
    expect(tailSpy).toHaveBeenCalledTimes(4);
    expect(afterDirectInsert.lastMessagePreview).toBe('Direct SQL reply');
    expect(afterDirectInsert.newestEntryId).toBe('sm3');

    // Direct SQL DELETE invalidates a1
    db.db.prepare('DELETE FROM transcript_entries WHERE agent_id = ? AND id = ?').run(a1.id, 'sm3');
    expect(db.toAgentSummary(a1, true).lastMessagePreview).toBe('Approve command');
    expect(tailSpy).toHaveBeenCalledTimes(5);

    // Multi-connection PRAGMA data_version invalidation
    const db2 = openDb(dir);
    db2.appendTranscriptEntry(a1.id, {
      kind: 'send-message',
      id: 'sm-db2',
      author: { id: a1.id, name: a1.name },
      message: { type: 'text', content: 'From connection 2' },
      timestampMs: t0 + 7000,
    });
    const afterDb2 = db.toAgentSummary(a1, true);
    expect(afterDb2.lastMessagePreview).toBe('From connection 2');
    expect(afterDb2.newestEntryId).toBe('sm-db2');

    // Parity check against a fresh unspied read on db2
    const db2Summary = db2.toAgentSummary(db2.getAgentRecord(a1.id)!, true);
    expect({ ...afterDb2, snapshotEpoch: 0, snapshotSeq: 0 }).toEqual({
      ...db2Summary,
      snapshotEpoch: 0,
      snapshotSeq: 0,
    });
  });

  it('builds updateAgentFields return record directly without trailing getAgentRecord query and matches DB state', () => {
    const { db } = makeDb();
    const user = makeUser(db, 'u-upd', 'admin');
    const agent = makeAgent(db, user.id, 'bot-upd', {
      instructions: 'initial',
      avatarPath: '/tmp/a.png',
      avatarVersion: 2,
      avatarStyle: 'orb',
    });

    const origPrepare = db.db.prepare.bind(db.db);
    let agentSelects = 0;
    let agentUpdates = 0;
    vi.spyOn(db.db, 'prepare').mockImplementation(((sql: string) => {
      if (/FROM\s+agents\b/i.test(sql) && /^\s*SELECT\b/i.test(sql)) agentSelects++;
      if (/^\s*UPDATE\s+agents\b/i.test(sql)) agentUpdates++;
      return origPrepare(sql);
    }) as typeof db.db.prepare);
    const getRecordSpy = vi.spyOn(db, 'getAgentRecord');

    const updated = db.updateAgentFields(agent.id, {
      name: 'Renamed Bot',
      title: 'Title X',
      description: 'Desc Y',
      instructions: undefined,
      avatarPath: null,
      avatarVersion: 3,
      avatarStyle: 'invalid-style' as never,
      isActive: true,
      isRunning: true,
      isComposingMessage: true,
      hasUnread: true,
      unreadCount: 7,
      lastViewedAtMs: 1111,
      lastActivityAtMs: 2222,
      awaitingUserResponse: { kind: 'approval', entryId: 'e1', transient: undefined } as never,
      activeProgress: { phase: 'working', open: 2, empty: undefined } as never,
      notificationsEnabled: false,
      notifyOnUpdatesEnabled: false,
      isHiddenFromSidebar: true,
      voice: { voiceId: 'v-1', ignored: undefined } as never,
      // Columns NOT updated by UPDATE agents SET ... must preserve cur values:
      ownerUserId: 'spoofed-owner',
      origin: 'spoofed-origin',
      isGroup: true,
      createdAtMs: 999,
      updatedAtMs: 3333,
    });

    // Only 1 initial getAgentRecord(id) + 1 UPDATE; zero trailing getAgentRecord(id)
    expect(getRecordSpy).toHaveBeenCalledTimes(1);
    expect(agentSelects).toBe(1);
    expect(agentUpdates).toBe(1);
    expect(updated).not.toBeNull();

    vi.restoreAllMocks();
    const persisted = db.getAgentRecord(agent.id);
    expect(updated).toEqual(persisted);
    expect(updated?.ownerUserId).toBe(user.id);
    expect(updated?.origin).toBe('user');
    expect(updated?.isGroup).toBe(false);
    expect(updated?.createdAtMs).toBe(agent.createdAtMs);
    expect(updated?.instructions).toBe('');
    expect(updated?.avatarStyle).toBe('orb');

    expect(db.updateAgentFields('does-not-exist', { name: 'Nope' })).toBeNull();
  });

  it('reuses updateAgentFields return value in turn-reply-buffer setComposing without an extra getAgentRecord query', () => {
    const { db } = makeDb();
    const user = makeUser(db, 'u-buf', 'admin');
    const agent = makeAgent(db, user.id, 'bot-buf');
    const bus = new EventBus();
    const published: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const origPublish = bus.publish.bind(bus);
    vi.spyOn(bus, 'publish').mockImplementation(((event: string, payload: unknown, audience?: unknown) => {
      published.push({ event, payload: payload as Record<string, unknown> });
      return origPublish(event as never, payload as never, audience as never);
    }) as typeof bus.publish);

    const getRecordSpy = vi.spyOn(db, 'getAgentRecord');
    const updateSpy = vi.spyOn(db, 'updateAgentFields');

    const buffer = createReplyBuffer(
      { db, bus },
      {
        conversation: agent,
        requestId: 'req-buf-1',
        streamingRepliesEnabled: false,
        isSilenceAllowedTurn: false,
        delivery: {
          explicitDeliveries: 0,
          toolDeliveries: 0,
          workAfterDelivery: false,
          recordVisibleReply: () => {},
          alreadyDelivered: () => false,
        } as unknown as TurnDelivery,
        verifyingReply: false,
      } as never,
      new AbortController().signal,
      () => {},
    );

    buffer.append('Hello world');

    expect(updateSpy).toHaveBeenCalledTimes(1);
    // Only 1 call inside updateAgentFields, zero extra calls from setComposing
    expect(getRecordSpy).toHaveBeenCalledTimes(1);
    const upserted = published.find((p) => p.event === 'agent-upserted');
    expect(upserted).toBeDefined();
    expect((upserted!.payload.agent as { isComposingMessage: boolean }).isComposingMessage).toBe(true);
  });
});
