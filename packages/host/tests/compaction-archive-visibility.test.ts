import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { AutoCompactionController } from '../src/kernel/compaction.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function makeTempDb(agentId: string): { db: HostDatabase; bus: EventBus } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-compaction-archive-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  db.db
    .prepare(
      "INSERT INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms) VALUES ('u1', 'u1', 'User 1', 'hash', 'admin', ?, ?)",
    )
    .run(now, now);
  db.db
    .prepare("INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES (?, ?, 'u1', 0, ?, ?)")
    .run(agentId, agentId, now, now);
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, bus: new EventBus() };
}

/** Odd numbers are user turns, even numbers assistant turns; `quuxNN` makes each entry findable. */
function appendChat(db: HostDatabase, agentId: string, from: number, to: number): void {
  for (let i = from; i <= to; i++) {
    db.appendTranscriptEntry(agentId, {
      kind: 'message',
      id: `m-${i}`,
      role: i % 2 === 1 ? 'user' : 'assistant',
      content: `message ${i} quux${String(i).padStart(2, '0')}`,
      timestampMs: 1_700_000_000_000 + i * 1000,
    });
  }
}

const chatIds = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, k) => `m-${from + k}`);

/** Chat history as the clients load it: the newest window, then older pages through `beforeSeq`. */
function visibleChatIds(db: HostDatabase, agentId: string, pageSize: number): string[] {
  const ids: string[] = [];
  let beforeSeq: number | undefined;
  for (let guard = 0; guard < 100; guard++) {
    const page = db.getTranscriptWindowForDisplay(agentId, beforeSeq, pageSize);
    ids.unshift(...page.entries.filter((e) => e.id.startsWith('m-')).map((e) => e.id));
    if (page.nextBeforeSeq === undefined) break;
    beforeSeq = page.nextBeforeSeq;
  }
  return ids;
}

function searchIds(db: HostDatabase, agentId: string, query: string): string[] {
  return db.search
    .searchMessages({ agentNamesById: new Map([[agentId, 'Bot']]), query, limit: 20, cursorOffset: 0 })
    .matches.map((hit) => hit.entryId);
}

/**
 * Writes what an auto-compaction checkpoint wrote before archiving stopped flagging entries
 * `branched`: every live entry up to the boundary flagged in the column and in the payload and
 * dropped from the search index, then the checkpoint entry. Returns the boundary.
 */
function legacyCompact(db: HostDatabase, agentId: string, keepRecent: number): number {
  const live = db
    .getTranscriptTail(agentId, undefined, 2000)
    .entries.filter((e) => !(e as { branched?: boolean }).branched);
  const toArchive = live.slice(0, Math.max(0, live.length - keepRecent));
  if (toArchive.length === 0) throw new Error('legacyCompact: nothing to archive');
  const boundary = Math.max(...toArchive.map((e) => Number(e.seq)));
  const select = db.db.prepare('SELECT payload_json FROM transcript_entries WHERE agent_id = ? AND id = ?');
  const flag = db.db.prepare('UPDATE transcript_entries SET branched = 1, payload_json = ? WHERE agent_id = ? AND id = ?');
  const drop = db.db.prepare('DELETE FROM search_messages WHERE agent_id = ? AND entry_id = ?');
  db.db.transaction(() => {
    for (const e of toArchive) {
      const row = select.get(agentId, e.id) as { payload_json: string };
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      payload.branched = true;
      flag.run(JSON.stringify(payload), agentId, e.id);
      drop.run(agentId, e.id);
    }
    db.appendTranscriptEntry(agentId, {
      id: `cmp-legacy-${boundary}`,
      kind: 'context-compaction',
      summary: '[Auto-compacted]',
      isSummary: true,
      compactedCount: toArchive.length,
      compactedThroughSeq: boundary,
      timestampMs: Date.now(),
    });
  })();
  return boundary;
}

async function setupHost() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-compaction-archive-host-'));
  const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
  await server.start(false);
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const rpcCtx = {
    user: server.db.getUserById(admin.id)!,
    hasAdminStepUp: true,
    tokenId: 'test',
    deviceId: 'test',
    scopes: [] as string[],
    expiresAtMs: Date.now() + 60_000,
  };
  const dispatch = (method: string, args: Record<string, unknown>) =>
    server.rpc.dispatch(method, args, rpcCtx, { headers: {} } as never) as Promise<Record<string, unknown>>;
  const createBot = async (name: string) => ((await dispatch('createAgent', { name, kickstart: false })).agent as { id: string }).id;
  return { server, admin, rpcCtx, dispatch, createBot };
}

type Checkpoint = { id: string; compactedCount?: number; compactedThroughSeq?: number; summary?: string };

/** The newest active checkpoint entry, with the fields `getLatestActiveCompaction` leaves out. */
function latestCheckpoint(db: HostDatabase, agentId: string): Checkpoint {
  const latest = db.getLatestActiveCompaction(agentId);
  expect(latest).not.toBeNull();
  return { ...latest!, ...(db.getTranscriptEntry(agentId, latest!.id) as Record<string, unknown>) } as Checkpoint;
}

const isBranched = (db: HostDatabase, agentId: string, entryId: string) =>
  Boolean((db.getTranscriptEntry(agentId, entryId) as { branched?: boolean } | null)?.branched);

describe('auto-compaction keeps archived entries in chat history', () => {
  it('leaves archived entries visible and searchable while the model context starts after the boundary', () => {
    const agentId = 'keep-visible';
    const { db, bus } = makeTempDb(agentId);
    appendChat(db, agentId, 1, 40);

    const res = new AutoCompactionController(db, bus).compactIfNeeded({
      agentId,
      ownerUserId: 'u1',
      estimatedTokens: 200_000,
      summaryThresholdTokens: 100_000,
    });
    expect(res.compacted).toBe(true);

    const checkpoint = latestCheckpoint(db, agentId);
    expect(checkpoint.compactedCount).toBe(24);
    expect(typeof checkpoint.compactedThroughSeq).toBe('number');

    // Nothing is flagged as superseded, and all 40 turns stay reachable, also when paging.
    for (const e of db.getTranscriptTail(agentId, undefined, 100).entries) {
      expect((e as { branched?: boolean }).branched).toBeUndefined();
    }
    expect(visibleChatIds(db, agentId, 80)).toEqual(chatIds(1, 40));
    expect(visibleChatIds(db, agentId, 12)).toEqual(chatIds(1, 40));
    expect(searchIds(db, agentId, 'quux03')).toEqual(['m-3']);

    // The model still sees the summary plus the newest turns only.
    expect(db.getActiveTranscriptAfterSeq(agentId, checkpoint.compactedThroughSeq!, 200).map((e) => e.id)).toEqual(
      chatIds(25, 40),
    );
  });

  it('summarizes only what came after the previous boundary at the next checkpoint', () => {
    const agentId = 'next-checkpoint';
    const { db, bus } = makeTempDb(agentId);
    appendChat(db, agentId, 1, 40);
    const first = new AutoCompactionController(db, bus).compactIfNeeded({
      agentId,
      ownerUserId: 'u1',
      estimatedTokens: 200_000,
      summaryThresholdTokens: 100_000,
    });
    const firstId = first.summaryEntryId!;

    appendChat(db, agentId, 41, 60);
    // A fresh controller: the per-agent cooldown is all that would hold the second run back.
    const second = new AutoCompactionController(db, bus).compactIfNeeded({
      agentId,
      ownerUserId: 'u1',
      estimatedTokens: 200_000,
      summaryThresholdTokens: 100_000,
    });
    expect(second.compacted).toBe(true);

    // 36 live turns (16 kept + 20 new) leave 20 to archive; the first 24 are not summarized again.
    const checkpoint = latestCheckpoint(db, agentId);
    expect(checkpoint.id).toBe(second.summaryEntryId);
    expect(checkpoint.compactedCount).toBe(20);
    expect(db.getActiveTranscriptAfterSeq(agentId, checkpoint.compactedThroughSeq!, 200).map((e) => e.id)).toEqual(
      chatIds(45, 60),
    );
    expect((db.getTranscriptEntry(agentId, firstId) as { branched?: boolean }).branched).toBeUndefined();
    expect(visibleChatIds(db, agentId, 80)).toEqual(chatIds(1, 60));
  });

  it('lets an archived message be edited, and a rerun rewinds the conversation to it', async () => {
    const { server, admin, dispatch, createBot } = await setupHost();
    const agentId = await createBot('RewindBot');
    appendChat(server.db, agentId, 1, 40);
    const res = await server.kernel.compactor.compactIfNeededAsync({
      agentId,
      ownerUserId: admin.id,
      estimatedTokens: 200_000,
      summaryThresholdTokens: 100_000,
      useLlm: false,
    });
    expect(res.compacted).toBe(true);
    expect(visibleChatIds(server.db, agentId, 80)).toEqual(chatIds(1, 40));

    const edited = await dispatch('editMessage', { agentId, entryId: 'm-5', content: 'edited question', rerun: false });
    expect(edited.ok).toBe(true);

    // Like editing any older message: the turns after it, the checkpoint included, are superseded
    // and the turns before it are live context again.
    const rerun = await dispatch('editMessage', { agentId, entryId: 'm-9', content: 'edited again', rerun: true });
    expect(rerun.ok).toBe(true);
    const superseded = rerun.branchedIds as string[];
    expect(superseded).toContain('m-10');
    expect(superseded).toContain(res.summaryEntryId!);
    expect(superseded).not.toContain('m-9');
    await server.kernel.drainAgent(agentId);
    expect(server.db.getLatestActiveCompaction(agentId)).toBeNull();
    expect(visibleChatIds(server.db, agentId, 80)).toEqual(chatIds(1, 9));
    expect(
      server.db
        .getTranscriptWindowForDisplay(agentId, undefined, 80)
        .entries.some((e) => e.kind === 'send-message'),
    ).toBe(true);
  });
});

describe('restoreCompactionArchivedEntries', () => {
  it('restores entries an old checkpoint hid, indexes them for search again, and is idempotent', () => {
    const agentId = 'legacy-plain';
    const { db } = makeTempDb(agentId);
    appendChat(db, agentId, 1, 40);
    const boundary = legacyCompact(db, agentId, 16);
    expect(visibleChatIds(db, agentId, 80)).toEqual(chatIds(25, 40));
    expect(searchIds(db, agentId, 'quux03')).toEqual([]);

    const report = db.restoreCompactionArchivedEntries();
    expect(report).toEqual({ examinedAgents: 1, restoredEntries: 24, keptSupersededEntries: 0, ambiguousAgents: [] });
    expect(visibleChatIds(db, agentId, 80)).toEqual(chatIds(1, 40));
    expect(visibleChatIds(db, agentId, 12)).toEqual(chatIds(1, 40));
    expect(searchIds(db, agentId, 'quux03')).toEqual(['m-3']);
    expect(isBranched(db, agentId, 'm-3')).toBe(false);

    // The restore is about history only: the model context is untouched.
    expect(db.getActiveTranscriptAfterSeq(agentId, boundary, 200).map((e) => e.id)).toEqual(chatIds(25, 40));
    // Nothing is hidden any more, so a second run has nothing to do.
    expect(db.restoreCompactionArchivedEntries()).toEqual({
      examinedAgents: 0,
      restoredEntries: 0,
      keptSupersededEntries: 0,
      ambiguousAgents: [],
    });
  });

  it('runs when the server starts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-compaction-archive-start-'));
    const server = createHostServer({ dataDir: dir, port: 0, forceDemoLlm: true });
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    const agentId = 'legacy-bot';
    const now = Date.now();
    server.db.db
      .prepare("INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES (?, ?, ?, 0, ?, ?)")
      .run(agentId, 'LegacyBot', admin.id, now, now);
    appendChat(server.db, agentId, 1, 40);
    legacyCompact(server.db, agentId, 16);
    expect(visibleChatIds(server.db, agentId, 80)).toEqual(chatIds(25, 40));

    await server.start(false);

    expect(visibleChatIds(server.db, agentId, 80)).toEqual(chatIds(1, 40));
  });

  it('keeps hidden the answers that an edit with rerun replaced', async () => {
    const { server, dispatch, createBot } = await setupHost();
    const agentId = await createBot('EditBot');
    appendChat(server.db, agentId, 1, 30);
    const rerun = await dispatch('editMessage', { agentId, entryId: 'm-3', content: 'edited question', rerun: true });
    expect(rerun.ok).toBe(true);
    await server.kernel.drainAgent(agentId);
    // The conversation goes on, so the old checkpoint's boundary lies beyond the replaced answers.
    appendChat(server.db, agentId, 31, 60);

    legacyCompact(server.db, agentId, 8);
    const report = server.db.restoreCompactionArchivedEntries();

    expect(report.ambiguousAgents).toEqual([]);
    // 3 kept turns, the rerun turn and the newer turns up to the boundary; the 26 replaced stay hidden.
    expect(report.restoredEntries).toBeGreaterThanOrEqual(28);
    for (let i = 4; i <= 30; i++) expect(isBranched(server.db, agentId, `m-${i}`)).toBe(true);
    expect(visibleChatIds(server.db, agentId, 80)).toEqual([...chatIds(1, 3), ...chatIds(31, 60)]);
    expect(searchIds(server.db, agentId, 'quux04')).toEqual([]);
    expect(searchIds(server.db, agentId, 'quux01')).toEqual(['m-1']);
    const window = server.db.getTranscriptWindowForDisplay(agentId, undefined, 80).entries;
    expect(window.filter((e) => e.kind === 'send-message')).toHaveLength(1);
  });

  it('keeps hidden the answers that a regeneration replaced', async () => {
    const { server, dispatch, createBot } = await setupHost();
    const agentId = await createBot('RegenBot');
    appendChat(server.db, agentId, 1, 30);
    const regenerated = await dispatch('regenerateMessage', { agentId, entryId: 'm-3' });
    expect(regenerated.ok).toBe(true);
    await server.kernel.drainAgent(agentId);
    appendChat(server.db, agentId, 31, 60);

    legacyCompact(server.db, agentId, 8);
    const report = server.db.restoreCompactionArchivedEntries();

    expect(report.ambiguousAgents).toEqual([]);
    // 3 kept turns, the rerun turn and the newer turns up to the boundary; the 26 replaced stay hidden.
    expect(report.restoredEntries).toBeGreaterThanOrEqual(28);
    for (let i = 4; i <= 30; i++) expect(isBranched(server.db, agentId, `m-${i}`)).toBe(true);
    expect(visibleChatIds(server.db, agentId, 80)).toEqual([...chatIds(1, 3), ...chatIds(31, 60)]);
    // The replacement answer itself is live history.
    const replacement = server.db
      .getTranscriptTail(agentId, undefined, 50)
      .entries.find((e) => (e as { regeneratedFromEntryId?: string }).regeneratedFromEntryId === 'm-4');
    expect(replacement).toBeDefined();
    expect((replacement as { branched?: boolean }).branched).toBeUndefined();
  });

  it('restores everything after an edit without rerun', async () => {
    const { server, dispatch, createBot } = await setupHost();
    const agentId = await createBot('EditNoRerunBot');
    appendChat(server.db, agentId, 1, 30);
    const edited = await dispatch('editMessage', { agentId, entryId: 'm-3', content: 'edited question', rerun: false });
    expect(edited.ok).toBe(true);
    appendChat(server.db, agentId, 31, 60);

    legacyCompact(server.db, agentId, 8);
    const report = server.db.restoreCompactionArchivedEntries();

    expect(report.ambiguousAgents).toEqual([]);
    expect(report.restoredEntries).toBe(52);
    expect(visibleChatIds(server.db, agentId, 80)).toEqual(chatIds(1, 60));
  });

  it('leaves a conversation untouched when a rollback cannot be told apart, and reports it', async () => {
    const { server, dispatch, createBot } = await setupHost();
    const agentId = await createBot('RollbackBot');
    appendChat(server.db, agentId, 1, 30);
    const rolledBack = await dispatch('rollBackConversation', { id: agentId, toEntryId: 'm-10' });
    expect(rolledBack.ok).toBe(true);
    appendChat(server.db, agentId, 31, 60);

    legacyCompact(server.db, agentId, 8);
    const report = server.db.restoreCompactionArchivedEntries();

    expect(report.restoredEntries).toBe(0);
    expect(report.ambiguousAgents).toEqual([agentId]);
    expect(visibleChatIds(server.db, agentId, 80)).toEqual(chatIds(53, 60));
    expect(isBranched(server.db, agentId, 'm-1')).toBe(true);
  });

  it('ignores the checkpoints of a manual compaction, which never hid anything', () => {
    const agentId = 'legacy-manual';
    const { db } = makeTempDb(agentId);
    appendChat(db, agentId, 1, 40);
    legacyCompact(db, agentId, 16);
    db.appendTranscriptEntry(agentId, {
      id: 'cmp-manual',
      kind: 'context-compaction',
      summary: 'Manual summary',
      isSummary: true,
      compactedEntriesCount: 41,
      timestampMs: Date.now(),
    });

    const report = db.restoreCompactionArchivedEntries();

    expect(report).toEqual({ examinedAgents: 0, restoredEntries: 0, keptSupersededEntries: 0, ambiguousAgents: [] });
    expect(visibleChatIds(db, agentId, 80)).toEqual(chatIds(25, 40));
  });

  it('excludes branched compaction checkpoints when checking for unexplained hidden entries', () => {
    const agentId = 'legacy-branched-cmp';
    const { db } = makeTempDb(agentId);
    appendChat(db, agentId, 1, 20);
    // Simulate an earlier rollback that left 10 entries hidden with no marker
    db.db
      .prepare('UPDATE transcript_entries SET branched = 1 WHERE agent_id = ? AND seq <= 10')
      .run(agentId);
    // Add a superseded (branched = 1) compaction checkpoint whose compactedCount would mask the rollback
    db.appendTranscriptEntry(agentId, {
      id: 'cmp-old-superseded',
      kind: 'context-compaction',
      summary: 'Old superseded checkpoint',
      isSummary: true,
      compactedCount: 10,
      compactedThroughSeq: 10,
      timestampMs: Date.now(),
    });
    db.db
      .prepare('UPDATE transcript_entries SET branched = 1 WHERE agent_id = ? AND id = ?')
      .run(agentId, 'cmp-old-superseded');
    // Add an active checkpoint that legitimately archived 0 entries up to seq 15
    db.appendTranscriptEntry(agentId, {
      id: 'cmp-active',
      kind: 'context-compaction',
      summary: 'Active checkpoint',
      isSummary: true,
      compactedCount: 0,
      compactedThroughSeq: 15,
      timestampMs: Date.now(),
    });

    const report = db.restoreCompactionArchivedEntries();
    expect(report.restoredEntries).toBe(0);
    expect(report.ambiguousAgents).toEqual([agentId]);
  });

  it('skips malformed payload_json rows without aborting restoration of valid entries or other agents', () => {
    const { db } = makeTempDb('agent-bad');
    const now = Date.now();
    db.db
      .prepare("INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES (?, ?, 'u1', 0, ?, ?)")
      .run('agent-good', 'agent-good', now, now);
    appendChat(db, 'agent-bad', 1, 24);
    legacyCompact(db, 'agent-bad', 8);
    db.db
      .prepare('UPDATE transcript_entries SET payload_json = ? WHERE agent_id = ? AND id = ?')
      .run('{invalid-json', 'agent-bad', 'm-1');

    appendChat(db, 'agent-good', 1, 24);
    legacyCompact(db, 'agent-good', 8);

    const report = db.restoreCompactionArchivedEntries();
    expect(report.ambiguousAgents).toEqual([]);
    // 15 valid entries restored for agent-bad (m-1 skipped) + 16 for agent-good
    expect(report.restoredEntries).toBe(31);
    expect(visibleChatIds(db, 'agent-good', 40)).toEqual(chatIds(1, 24));
    expect(isBranched(db, 'agent-bad', 'm-2')).toBe(false);
    const badRow = db.db
      .prepare('SELECT branched FROM transcript_entries WHERE agent_id = ? AND id = ?')
      .get('agent-bad', 'm-1') as { branched: number };
    expect(badRow.branched).toBe(1);
  });
});
