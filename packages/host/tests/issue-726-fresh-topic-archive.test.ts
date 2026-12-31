import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '../src/kernel/providers/types.js';
import { loadModelVisibleActiveTranscript } from '../src/kernel/transcript-filter.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('Issue #726: soft-archive new topic with topic_epoch, carrySummary, search & explicit hard delete', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setupHost() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue726-'));
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    server.db.setHostSettings(admin.id, 'admin', { userTimeZone: 'Asia/Shanghai' });
    await server.start(false);
    const { token } = server.auth.pair(
      {
        deviceName: 'TestClient',
        platform: 'desktop',
        clientDeviceId: 'test-726',
        password: 'password123',
      },
      server.url,
    );
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const speaker = server.db.getAgentRecord('main')!;
    const buildHistory = (
      server.kernel as unknown as {
        buildChatHistory: (
          id: string,
          ag: typeof speaker,
          opts?: Record<string, unknown>,
        ) => ChatMessage[];
      }
    ).buildChatHistory.bind(server.kernel);

    const rpc = async <T = unknown>(method: string, args: Record<string, unknown>): Promise<{ status: number; body: T }> => {
      const res = await fetch(`${server.url}/api/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(args),
      });
      const body = (await res.json()) as T;
      return { status: res.status, body };
    };

    return { server, speaker, adminUserId: admin.id, buildHistory, rpc };
  }

  it('migrates legacy SQLite DBs without topic_epoch/conversation_topics while preserving entries and searchability', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue726-mig-'));
    const dbPath = path.join(tmpDir, 'host.db');
    const legacy = new Database(dbPath);
    const now = Date.now();
    legacy.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
        password_hash TEXT NOT NULL,
        avatar_data_url TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE agents (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        instructions TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT 'assistant',
        avatar_path TEXT,
        avatar_version INTEGER NOT NULL DEFAULT 1,
        avatar_shape TEXT NOT NULL DEFAULT 'circle',
        avatar_color TEXT NOT NULL DEFAULT 'blue',
        avatar_style TEXT NOT NULL DEFAULT 'orb',
        is_active INTEGER NOT NULL DEFAULT 0,
        is_running INTEGER NOT NULL DEFAULT 0,
        is_composing_message INTEGER NOT NULL DEFAULT 0,
        has_unread INTEGER NOT NULL DEFAULT 0,
        unread_count INTEGER NOT NULL DEFAULT 0,
        last_viewed_at_ms INTEGER NOT NULL DEFAULT 0,
        last_activity_at_ms INTEGER NOT NULL DEFAULT 0,
        awaiting_user_response_json TEXT,
        active_progress_json TEXT,
        notifications_enabled INTEGER NOT NULL DEFAULT 1,
        notify_on_updates_enabled INTEGER NOT NULL DEFAULT 1,
        is_hidden_from_sidebar INTEGER NOT NULL DEFAULT 0,
        origin TEXT NOT NULL DEFAULT 'user',
        is_group INTEGER NOT NULL DEFAULT 0,
        execution_mode TEXT NOT NULL DEFAULT 'inherit',
        voice_json TEXT NOT NULL DEFAULT '{}',
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE transcript_entries (
        id TEXT NOT NULL,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        branched INTEGER NOT NULL DEFAULT 0,
        client_nonce TEXT,
        batch_id TEXT,
        request_id TEXT,
        reply_to TEXT,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (agent_id, id),
        UNIQUE (agent_id, seq)
      );
      CREATE TABLE search_messages (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        clean_text TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        UNIQUE(agent_id, entry_id)
      );
    `);
    legacy
      .prepare('INSERT INTO users (id, username, display_name, role, password_hash, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('u-1', 'admin', 'Admin', 'admin', 'scrypt:salt:hash', now, now);
    legacy
      .prepare('INSERT INTO agents (id, owner_user_id, name, is_active, created_at_ms, updated_at_ms) VALUES (?, ?, ?, 1, ?, ?)')
      .run('main', 'u-1', 'Main', now, now);
    legacy
      .prepare('INSERT INTO transcript_entries (id, agent_id, seq, kind, timestamp_ms, branched, payload_json) VALUES (?, ?, ?, ?, ?, 0, ?)')
      .run('leg-1', 'main', 1, 'message', now, JSON.stringify({ id: 'leg-1', seq: 1, kind: 'message', role: 'user', content: 'LEGACY_MIGRATION_TOKEN_1', timestampMs: now }));
    legacy
      .prepare('INSERT INTO search_messages (agent_id, entry_id, seq, role, clean_text, timestamp_ms, content_hash) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('main', 'leg-1', 1, 'user', 'LEGACY_MIGRATION_TOKEN_1', now, 'hash-1');
    legacy.close();

    const server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    expect(server.db.getCurrentTopicEpoch('main')).toBe(0);
    expect(server.db.getTranscriptTail('main', undefined, 50).entries.map((e) => e.id)).toEqual(['leg-1']);

    const searchPre = await server.kernel.tools.execute('main', 'u-1', 'search_transcripts', {
      query: 'LEGACY_MIGRATION_TOKEN_1',
    });
    expect(String(searchPre.output)).toContain('LEGACY_MIGRATION_TOKEN_1');

    // Soft-archiving migrated data starts epoch 1 cleanly without losing leg-1.
    server.db.archiveTranscriptTopic('main');
    expect(server.db.getCurrentTopicEpoch('main')).toBe(1);
    const tailAfter = server.db.getTranscriptTail('main', undefined, 50).entries;
    expect(tailAfter.map((e) => e.id)).toContain('leg-1');
    expect(tailAfter.some((e) => e.kind === 'topic-divider')).toBe(true);
    expect(server.db.getActiveTranscriptAfterSeq('main', 0)).toEqual([]);
  });

  it('soft-archives topic without deleting transcript, excludes old epoch from context, and preserves memory cursor & working state', async () => {
    const { server, speaker, adminUserId, buildHistory, rpc } = await setupHost();
    const baseTs = Date.parse('2026-12-20T10:00:00+08:00');

    const u1 = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'ep0-u1',
      role: 'user',
      content: 'EPOCH0_DECORATION_BUDGET is 50000.',
      timestampMs: baseTs,
    });
    const a1 = server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'ep0-a1',
      message: { type: 'text', content: 'Noted EPOCH0_DECORATION_BUDGET.' },
      timestampMs: baseTs + 1000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'ep0-cmp',
      isSummary: true,
      summary: 'EPOCH0_COMPACTION_SUMMARY_TOKEN',
      compactedThroughSeq: u1.seq,
      timestampMs: baseTs + 2000,
    });
    const u2 = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'ep0-u2',
      role: 'user',
      content: 'EPOCH0_TAX_NUMBER 998877.',
      timestampMs: baseTs + 3000,
    });

    // Simulate memory extraction cursor and active working state + plan from ongoing work.
    server.db.upsertMemoryExtractionCursor('main', { lastExtractedSeq: u2.seq! });
    server.kernel.workingState.recordTouchedFile('main', 'src/tax.ts');
    server.kernel.workingState.recordDecision('main', 'Preserve modular pipeline');
    server.kernel.planMode.enter('main', { title: 'Active Plan', content: 'Step 1' });
    server.kernel.planMode.approve('main');

    const freshRes = await rpc<{ ok: boolean; archived: boolean; topicEpoch: number }>('startFreshConversation', {
      id: 'main',
    });
    expect(freshRes.status).toBe(200);
    expect(freshRes.body.ok).toBe(true);
    expect(freshRes.body.archived).toBe(true);
    expect(freshRes.body.topicEpoch).toBe(1);

    // 1. Timeline retains all old entries + topic-divider.
    const fullTail = server.db.getTranscriptTail('main', undefined, 50).entries;
    expect(fullTail.map((e) => e.id)).toEqual(
      expect.arrayContaining([u1.id, a1.id, 'ep0-cmp', u2.id]),
    );
    const divider = fullTail.find((e) => e.kind === 'topic-divider');
    expect(divider).toBeDefined();

    const displayWin = server.db.getTranscriptWindowForDisplay('main', undefined, 80).entries;
    expect(displayWin.some((e) => e.id === u1.id)).toBe(true);
    expect(displayWin.some((e) => e.kind === 'topic-divider')).toBe(true);

    // 2. Topic metadata recorded properly.
    const topics = server.db.listConversationTopics('main');
    expect(topics).toHaveLength(2);
    expect(topics[0]).toMatchObject({ epoch: 0, carrySummary: false });
    expect(topics[0]!.archivedAtMs).toBeTypeOf('number');
    expect(topics[1]).toMatchObject({ epoch: 1, archivedAtMs: null, carrySummary: false });

    // 3. Old epoch and old compaction do NOT enter model context.
    expect(server.db.getLatestActiveCompaction('main')).toBeNull();
    expect(server.db.getActiveTranscriptAfterSeq('main', 0)).toEqual([]);
    expect(loadModelVisibleActiveTranscript(server.db, 'main', 0, 200)).toEqual([]);

    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'ep1-u1',
      role: 'user',
      content: 'EPOCH1_HELLO_WORLD',
      timestampMs: baseTs + 10_000,
    });
    const history = buildHistory('main', speaker, {
      role: 'parent',
      userId: adminUserId,
      includeUserTimestamps: true,
    });
    const serialized = JSON.stringify(history);
    expect(serialized).toContain('EPOCH1_HELLO_WORLD');
    expect(serialized).not.toContain('EPOCH0_DECORATION_BUDGET');
    expect(serialized).not.toContain('EPOCH0_COMPACTION_SUMMARY_TOKEN');
    expect(serialized).not.toContain('EPOCH0_TAX_NUMBER');

    // 4. Memory extraction cursor is NOT reset, and working state / plan remain intact.
    expect(server.db.getMemoryExtractionCursor('main').lastExtractedSeq).toBe(u2.seq);
    expect(server.kernel.workingState.get('main').touchedFiles).toContain('src/tax.ts');
    expect(server.kernel.workingState.get('main').keyDecisions).toContain('Preserve modular pipeline');
    expect(server.kernel.planMode.get('main').status).toBe('approved');

    // 5. Calling startFreshConversation on empty epoch 2? First archive epoch 1, then a second call is a no-op.
    const secondFresh = await rpc<{ archived: boolean; topicEpoch: number }>('startFreshConversation', { id: 'main' });
    expect(secondFresh.body).toMatchObject({ archived: true, topicEpoch: 2 });
    const redundantFresh = await rpc<{ archived: boolean; topicEpoch: number }>('startFreshConversation', { id: 'main' });
    expect(redundantFresh.body).toMatchObject({ archived: false, topicEpoch: 2 });

    // 6. Rollback & edit reject archived epoch entries.
    const rbRes = await rpc('rollBackConversation', { id: 'main', toEntryId: u1.id, rollbackFiles: false });
    expect(rbRes.status).toBe(400);
    const edRes = await rpc('editMessage', { id: 'main', entryId: u1.id, content: 'hacked' });
    expect(edRes.status).toBe(400);
  });

  it('excludes archived epochs from default search while search_transcripts(includeArchived=true) recalls and paginates them', async () => {
    const { server, adminUserId, rpc } = await setupHost();
    const baseTs = Date.parse('2026-12-21T09:00:00+08:00');

    const e1 = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'tax-1',
      role: 'user',
      content: 'TAX_ARCHIVED_KEYWORD step 1: collect W2.',
      timestampMs: baseTs,
    });
    const e2 = server.db.appendTranscriptEntry('main', {
      kind: 'send-message',
      id: 'tax-2',
      message: { type: 'text', content: 'TAX_ARCHIVED_KEYWORD step 2: compute deduction.' },
      timestampMs: baseTs + 1000,
    });
    const e3 = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'tax-3',
      role: 'user',
      content: 'TAX_ARCHIVED_KEYWORD step 3: submit return.',
      timestampMs: baseTs + 2000,
    });

    await rpc('startFreshConversation', { id: 'main' });

    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'cur-1',
      role: 'user',
      content: 'CURRENT_TOPIC_KEYWORD planning release.',
      timestampMs: baseTs + 5000,
    });

    // Default UI searchMessages excludes archived epoch.
    const defaultSearch = await rpc<{ matches: Array<{ entryId: string }> }>('searchMessages', {
      query: 'TAX_ARCHIVED_KEYWORD',
      agentId: 'main',
    });
    expect(defaultSearch.status).toBe(200);
    expect(defaultSearch.body.matches).toHaveLength(0);

    const activeSearch = await rpc<{ matches: Array<{ entryId: string }> }>('searchMessages', {
      query: 'CURRENT_TOPIC_KEYWORD',
      agentId: 'main',
    });
    expect(activeSearch.body.matches.map((m) => m.entryId)).toEqual(['cur-1']);

    // Default search_transcripts excludes archived epoch and hints includeArchived=true.
    const toolDefault = await server.kernel.tools.execute('main', adminUserId, 'search_transcripts', {
      query: 'TAX_ARCHIVED_KEYWORD',
    });
    expect(toolDefault.isError).toBeFalsy();
    expect(String(toolDefault.output)).toContain('No matching transcripts');
    expect(String(toolDefault.output)).toContain('includeArchived=true');

    // Explicit includeArchived=true returns archived matches and supports beforeSeq pagination.
    const page1 = await server.kernel.tools.execute('main', adminUserId, 'search_transcripts', {
      query: 'TAX_ARCHIVED_KEYWORD',
      includeArchived: true,
      limit: 2,
    });
    const page1Text = String(page1.output);
    expect(page1Text).toContain(`seq=${e3.seq}`);
    expect(page1Text).toContain(`seq=${e2.seq}`);
    expect(page1Text).toContain(', archived]');
    expect(page1Text).toContain(`beforeSeq=${e2.seq}`);

    const page2 = await server.kernel.tools.execute('main', adminUserId, 'search_transcripts', {
      query: 'TAX_ARCHIVED_KEYWORD',
      includeArchived: true,
      limit: 2,
      beforeSeq: e2.seq,
    });
    const page2Text = String(page2.output);
    expect(page2Text).toContain(`seq=${e1.seq}`);
    expect(page2Text).not.toContain(`seq=${e2.seq}`);
    expect(page2Text).not.toContain('More earlier matches available');
  });

  it('seeds new epoch with carrySummary=true in both 1:1 and group conversations without showing raw runtime-context in UI tail', async () => {
    const { server, speaker, adminUserId, buildHistory, rpc } = await setupHost();
    const baseTs = Date.parse('2026-12-22T12:00:00+08:00');

    const m1 = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'carry-u1',
      role: 'user',
      content: 'Earlier turn before compaction.',
      timestampMs: baseTs,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'context-compaction',
      id: 'carry-cmp',
      isSummary: true,
      summary: 'CARRIED_COMPACTION_CORE: RokBot review Phase 2 approved.',
      compactedThroughSeq: m1.seq,
      timestampMs: baseTs + 1000,
    });
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'carry-u2',
      role: 'user',
      content: 'CARRIED_RECENT_TURN: Focus next on issue #726.',
      timestampMs: baseTs + 2000,
    });

    const freshRes = await rpc<{ ok: boolean; carrySummary: boolean; seedEntryId?: string }>('startFreshConversation', {
      id: 'main',
      carrySummary: true,
    });
    expect(freshRes.status).toBe(200);
    expect(freshRes.body.carrySummary).toBe(true);
    expect(freshRes.body.seedEntryId).toBeTruthy();

    // Seed entry is hidden from UI tail/window but present in active model context.
    const uiTail = server.db.getTranscriptTail('main', undefined, 50).entries;
    expect(uiTail.some((e) => e.id === freshRes.body.seedEntryId)).toBe(false);
    const divider = uiTail.find((e) => e.kind === 'topic-divider') as { carrySummary?: boolean } | undefined;
    expect(divider?.carrySummary).toBe(true);

    const history = buildHistory('main', speaker, {
      role: 'parent',
      userId: adminUserId,
      includeUserTimestamps: true,
    });
    const historyStr = JSON.stringify(history);
    expect(historyStr).toContain('CARRIED_COMPACTION_CORE');
    expect(historyStr).toContain('CARRIED_RECENT_TURN');
    expect(historyStr).toContain('从旧话题带来的上下文');

    // Group room carrySummary also reaches group model context.
    const roomRes = await server.kernel.tools.execute('main', adminUserId, 'CreateGroupChat', {
      name: 'TopicRoom',
      memberAgentIds: ['main'],
    });
    const roomId = (roomRes.output as { group: { id: string } }).group.id;
    server.db.appendTranscriptEntry(roomId, {
      kind: 'message',
      id: 'grp-u1',
      role: 'user',
      content: 'GROUP_CARRY_TOKEN_ABC',
      timestampMs: baseTs + 3000,
    });
    const grpFresh = await rpc<{ carrySummary: boolean }>('startFreshConversation', {
      id: roomId,
      carrySummary: true,
    });
    expect(grpFresh.body.carrySummary).toBe(true);
    const roomRec = server.db.getAgentRecord(roomId)!;
    const grpHistory = buildHistory(roomId, speaker, {
      role: 'parent',
      userId: adminUserId,
      isGroup: true,
    });
    expect(roomRec.isGroup).toBe(true);
    expect(JSON.stringify(grpHistory)).toContain('GROUP_CARRY_TOKEN_ABC');
  });

  it('supports explicit hard delete via hardDelete=true and clearConversationHistory, purging transcript + FTS + topics + cursor', async () => {
    const { server, adminUserId, rpc } = await setupHost();
    const baseTs = Date.parse('2026-12-23T08:00:00+08:00');

    const msg = server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'purge-1',
      role: 'user',
      content: 'HARD_DELETE_SECRET_TOKEN',
      timestampMs: baseTs,
    });
    server.db.upsertMemoryExtractionCursor('main', { lastExtractedSeq: msg.seq! });

    await rpc('startFreshConversation', { id: 'main' });
    expect(server.db.countTranscriptEntries('main')).toBeGreaterThan(1);

    const purgeRes = await rpc<{ ok: boolean; hardDeleted: boolean; topicEpoch: number }>('startFreshConversation', {
      id: 'main',
      hardDelete: true,
    });
    expect(purgeRes.status).toBe(200);
    expect(purgeRes.body).toMatchObject({ ok: true, hardDeleted: true, topicEpoch: 0 });
    expect(server.db.countTranscriptEntries('main')).toBe(0);
    expect(server.db.getCurrentTopicEpoch('main')).toBe(0);
    expect(server.db.listConversationTopics('main')).toEqual([]);
    expect(server.db.getMemoryExtractionCursor('main').lastExtractedSeq).toBe(0);

    const searchAfterPurge = await server.kernel.tools.execute('main', adminUserId, 'search_transcripts', {
      query: 'HARD_DELETE_SECRET_TOKEN',
      includeArchived: true,
    });
    expect(String(searchAfterPurge.output)).toContain('No matching transcripts');

    // Also test dedicated clearConversationHistory RPC.
    server.db.appendTranscriptEntry('main', {
      kind: 'message',
      id: 'purge-2',
      role: 'user',
      content: 'SECOND_HARD_DELETE_TOKEN',
      timestampMs: baseTs + 1000,
    });
    const clearRes = await rpc<{ ok: boolean; hardDeleted: boolean }>('clearConversationHistory', { id: 'main' });
    expect(clearRes.status).toBe(200);
    expect(clearRes.body).toMatchObject({ ok: true, hardDeleted: true });
    expect(server.db.countTranscriptEntries('main')).toBe(0);
  });
});
