import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostDatabase } from '../src/storage/db.js';
import {
  MAX_EXCHANGE_SCAN_ROWS,
} from '../src/storage/repos/transcript.js';
import {
  STALE_APPROVAL_RECONCILE_BATCH_SIZE,
  STALE_APPROVAL_RECONCILE_MAX_PER_SWEEP,
} from '../src/storage/repos/usage-inbox.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function makeTempDb(agentId = 'bot-1'): { db: HostDatabase; userId: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w32-storage-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  const userId = 'u-w32';
  db.db
    .prepare(
      "INSERT INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms) VALUES (?, ?, 'User W32', 'hash', 'admin', ?, ?)",
    )
    .run(userId, userId, now, now);
  db.db
    .prepare(
      'INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES (?, ?, ?, 0, ?, ?)',
    )
    .run(agentId, agentId, userId, now, now);
  cleanups.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, userId };
}

describe('Wave 32 storage partial indexes and scan/memory bounds', () => {
  it('uses partial indexes in EXPLAIN QUERY PLAN and ensures bootstrap restores dropped indexes', () => {
    const { db } = makeTempDb('bot-idx');

    const explainApproval = db.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT ai.id, ai.payload_json
         FROM activity_inbox ai
         WHERE ai.kind = 'approval-needed'
           AND ai.status != 'resolved'
           AND NOT (
             ai.agent_id IS NOT NULL
             AND json_valid(ai.payload_json)
             AND json_type(ai.payload_json) = 'object'
             AND json_type(ai.payload_json, '$.entryId') = 'text'
             AND json_extract(ai.payload_json, '$.entryId') != ''
             AND EXISTS (
               SELECT 1 FROM approvals a
               WHERE a.agent_id = ai.agent_id
                 AND a.entry_id = json_extract(ai.payload_json, '$.entryId')
                 AND a.status = 'pending'
                 AND (a.expires_at_ms IS NULL OR a.expires_at_ms > ?)
             )
           )
         ORDER BY ai.created_at_ms ASC
         LIMIT ?`,
      )
      .all(Date.now(), STALE_APPROVAL_RECONCILE_BATCH_SIZE) as Array<{ detail: string }>;

    const approvalPlanText = explainApproval.map((r) => r.detail).join('\n');
    expect(approvalPlanText).toContain('idx_activity_inbox_unresolved_approvals');

    const explainCompaction = db.db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT DISTINCT agent_id FROM transcript_entries WHERE kind = 'context-compaction'",
      )
      .all() as Array<{ detail: string }>;

    const compactionPlanText = explainCompaction.map((r) => r.detail).join('\n');
    expect(compactionPlanText).toContain('idx_transcript_context_compaction_agent');

    // Simulate legacy DB missing the two partial indexes, then re-open HostDatabase so bootstrap recreates them.
    db.db.exec('DROP INDEX IF EXISTS idx_activity_inbox_unresolved_approvals');
    db.db.exec('DROP INDEX IF EXISTS idx_transcript_context_compaction_agent');
    const dir = db.dataDir;
    db.close();
    const reopened = new HostDatabase(dir);
    cleanups.push(() => reopened.close());

    const indexRows = reopened.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_activity_inbox_unresolved_approvals', 'idx_transcript_context_compaction_agent')",
      )
      .all() as Array<{ name: string }>;
    expect(indexRows.map((r) => r.name).sort()).toEqual([
      'idx_activity_inbox_unresolved_approvals',
      'idx_transcript_context_compaction_agent',
    ]);
  });

  it('reconciles stale approval activities in bounded batches while capping per-sweep work', () => {
    const { db, userId } = makeTempDb('bot-appr');
    const now = Date.now();

    // Seed a live pending approval that must NOT be reconciled, plus a non-approval item.
    db.db
      .prepare(
        "INSERT INTO approvals (id, agent_id, entry_id, approval_type, tool_name, status, expires_at_ms, created_at_ms) VALUES ('appr-live', 'bot-appr', 'entry-live', 'auto-review-approval', 'box_exec', 'pending', ?, ?)",
      )
      .run(now + 120_000, now);
    db.createActivityItem({
      userId,
      agentId: 'bot-appr',
      kind: 'approval-needed',
      title: 'Live approval',
      payload: { entryId: 'entry-live' },
    });
    db.createActivityItem({
      userId,
      agentId: 'bot-appr',
      kind: 'subagent-completed',
      title: 'Subagent done',
      payload: {},
    });

    // Seed > STALE_APPROVAL_RECONCILE_MAX_PER_SWEEP stale approval-needed rows in one transaction.
    const staleTotal = STALE_APPROVAL_RECONCILE_MAX_PER_SWEEP + 75;
    const insertStale = db.db.prepare(
      "INSERT INTO activity_inbox (id, user_id, agent_id, kind, title, body, status, payload_json, created_at_ms, updated_at_ms) VALUES (?, ?, 'bot-appr', 'approval-needed', 'Stale', '', 'unread', ?, ?, ?)",
    );
    db.db.transaction(() => {
      for (let i = 0; i < staleTotal; i += 1) {
        insertStale.run(
          `stale-${i}`,
          userId,
          JSON.stringify({ entryId: `missing-${i}` }),
          now + i,
          now + i,
        );
      }
    })();

    // First sweep resolves up to the per-sweep ceiling in bounded batches.
    const firstSweep = db.reconcileStaleApprovalActivities();
    expect(firstSweep).toBe(STALE_APPROVAL_RECONCILE_MAX_PER_SWEEP);

    // Second sweep finishes the remaining stale rows cleanly.
    const secondSweep = db.reconcileStaleApprovalActivities();
    expect(secondSweep).toBe(75);

    // Third sweep has no stale work left.
    expect(db.reconcileStaleApprovalActivities()).toBe(0);

    // Live approval and subagent-completed items stay unread.
    const remainingUnread = db.listActivityInbox(userId, { status: 'unread' });
    expect(remainingUnread).toHaveLength(2);
    expect(remainingUnread.map((r) => r.kind).sort()).toEqual(['approval-needed', 'subagent-completed']);
  });

  it('streams transcript rows via .iterate() in supersededTranscriptSeqRanges without altering restoration semantics', () => {
    const { db } = makeTempDb('bot-stream');

    // Empty agent with no entries -> returns cleanly.
    expect(db.restoreCompactionArchivedEntries()).toEqual({
      examinedAgents: 0,
      restoredEntries: 0,
      keptSupersededEntries: 0,
      ambiguousAgents: [],
    });

    // Build transcript with:
    // - batched user messages (shared batchId) followed by edit+rerun
    // - superseded assistant response + later messages
    // - regeneration with turn-started marker
    // - malformed JSON row
    // - legacy compaction checkpoint archiving older entries
    const baseTs = 1_700_000_000_000;
    const insertRaw = db.db.prepare(
      'INSERT INTO transcript_entries (id, agent_id, seq, kind, timestamp_ms, branched, client_nonce, batch_id, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const entries: Array<{ seq: number; branched: number; payload: Record<string, unknown> }> = [
      // User batch 1 (u-1a + u-1b sharing batchId 'b-1'), edited with rerun at baseTs + 10_000
      {
        seq: 1,
        branched: 1,
        payload: {
          id: 'u-1a',
          kind: 'message',
          role: 'user',
          content: 'edited batch part 1',
          batchId: 'b-1',
          editedAtMs: baseTs + 10_000,
          timestampMs: baseTs + 100,
        },
      },
      {
        seq: 2,
        branched: 1,
        payload: {
          id: 'u-1b',
          kind: 'user-attachment',
          batchId: 'b-1',
          timestampMs: baseTs + 200,
        },
      },
      // Superseded assistant turn (seqs 3..4) before edit+rerun's turn-started at seq 5
      {
        seq: 3,
        branched: 1,
        payload: {
          id: 'ts-old',
          kind: 'turn-started',
          timestampMs: baseTs + 300,
        },
      },
      {
        seq: 4,
        branched: 1,
        payload: {
          id: 'a-old',
          kind: 'message',
          role: 'assistant',
          content: 'old answer',
          timestampMs: baseTs + 400,
        },
      },
      // Rerun turn-started within 10s of editedAtMs (seq 5) and new answer (seq 6)
      {
        seq: 5,
        branched: 1,
        payload: {
          id: 'ts-rerun',
          kind: 'turn-started',
          timestampMs: baseTs + 10_050,
        },
      },
      {
        seq: 6,
        branched: 1,
        payload: {
          id: 'a-rerun',
          kind: 'message',
          role: 'assistant',
          content: 'rerun answer',
          timestampMs: baseTs + 10_100,
        },
      },
      // User turn 2 (u-2), regenerated answer (a-2-old superseded by a-2-new after ts-regen)
      {
        seq: 7,
        branched: 1,
        payload: {
          id: 'u-2',
          kind: 'message',
          role: 'user',
          content: 'second question',
          clientNonce: 'n-2',
          timestampMs: baseTs + 20_000,
        },
      },
      {
        seq: 8,
        branched: 1,
        payload: {
          id: 'a-2-old',
          kind: 'message',
          role: 'assistant',
          content: 'first try',
          timestampMs: baseTs + 20_100,
        },
      },
      {
        seq: 9,
        branched: 1,
        payload: {
          id: 'ts-regen',
          kind: 'turn-started',
          timestampMs: baseTs + 25_000,
        },
      },
      {
        seq: 10,
        branched: 1,
        payload: {
          id: 'a-2-new',
          kind: 'message',
          role: 'assistant',
          content: 'regenerated try',
          regeneratedFromEntryId: 'a-2-old',
          timestampMs: baseTs + 25_100,
        },
      },
      // Legacy compaction checkpoint archiving 7 non-superseded entries (1,2,5,6,7,9,10)
      {
        seq: 11,
        branched: 0,
        payload: {
          id: 'cmp-1',
          kind: 'context-compaction',
          summary: '[Auto-compacted]',
          isSummary: true,
          compactedCount: 7,
          compactedThroughSeq: 10,
          timestampMs: baseTs + 30_000,
        },
      },
      // Live recent message after checkpoint
      {
        seq: 12,
        branched: 0,
        payload: {
          id: 'u-3',
          kind: 'message',
          role: 'user',
          content: 'recent message',
          timestampMs: baseTs + 35_000,
        },
      },
    ];

    db.db.transaction(() => {
      for (const e of entries) {
        const p = e.branched ? { ...e.payload, branched: true } : e.payload;
        insertRaw.run(
          String(p.id),
          'bot-stream',
          e.seq,
          String(p.kind),
          Number(p.timestampMs),
          e.branched,
          typeof p.clientNonce === 'string' ? p.clientNonce : null,
          typeof p.batchId === 'string' ? p.batchId : null,
          JSON.stringify(p),
        );
      }
      // Also insert a tiny/empty-payload invalid row after seq 12 to verify malformed JSON handling.
      insertRaw.run('bad-json', 'bot-stream', 13, 'message', baseTs + 36_000, 0, null, null, '');
    })();

    // Wrap db.prepare to assert the supersededTranscriptSeqRanges query uses .iterate(), not .all().
    let usedIterateForSupersededScan = false;
    let usedAllForSupersededScan = false;
    const origPrepare = db.db.prepare.bind(db.db);
    const iterateSpy = vi.spyOn(db.db, 'prepare');
    iterateSpy.mockImplementation(((sql: string) => {
      const stmt = origPrepare(sql);
      if (sql.includes('SELECT seq, payload_json FROM transcript_entries WHERE agent_id = ? ORDER BY seq ASC')) {
        const origIterate = stmt.iterate.bind(stmt);
        const origAll = stmt.all.bind(stmt);
        stmt.iterate = ((...args: unknown[]) => {
          usedIterateForSupersededScan = true;
          return origIterate(...args);
        }) as typeof stmt.iterate;
        stmt.all = ((...args: unknown[]) => {
          usedAllForSupersededScan = true;
          return origAll(...args);
        }) as typeof stmt.all;
      }
      return stmt;
    }) as typeof db.db.prepare);

    const report = db.restoreCompactionArchivedEntries();
    expect(usedIterateForSupersededScan).toBe(true);
    expect(usedAllForSupersededScan).toBe(false);
    expect(report).toEqual({
      examinedAgents: 1,
      restoredEntries: 7,
      keptSupersededEntries: 3, // ts-old (3), a-old (4), a-2-old (8)
      ambiguousAgents: [],
    });

    // Superseded entries stay branched; archived entries are restored.
    for (const id of ['ts-old', 'a-old', 'a-2-old']) {
      expect((db.getTranscriptEntry('bot-stream', id) as { branched?: boolean }).branched).toBe(true);
    }
    for (const id of ['u-1a', 'u-1b', 'ts-rerun', 'a-rerun', 'u-2', 'ts-regen', 'a-2-new']) {
      expect((db.getTranscriptEntry('bot-stream', id) as { branched?: boolean }).branched).toBeUndefined();
    }
  });

  it('bounds getAgentExchange scan at MAX_EXCHANGE_SCAN_ROWS on huge sparse transcripts', () => {
    const { db } = makeTempDb('bot-exchange');
    const peerId = 'peer-bot';
    const baseTs = 1_700_000_000_000;
    const insertRaw = db.db.prepare(
      'INSERT INTO transcript_entries (id, agent_id, seq, kind, timestamp_ms, branched, payload_json) VALUES (?, ?, ?, ?, ?, 0, ?)',
    );

    // Total rows = MAX_EXCHANGE_SCAN_ROWS + 100:
    // - seq 1: old peer match OUTSIDE the newest MAX_EXCHANGE_SCAN_ROWS scan window
    // - seq 2..MAX_EXCHANGE_SCAN_ROWS+99: non-matching messages (with one match near the top and one near the bottom of the window)
    const totalRows = MAX_EXCHANGE_SCAN_ROWS + 100;
    const windowBottomMatchSeq = 105; // within newest MAX_EXCHANGE_SCAN_ROWS rows
    const windowTopMatchSeq = totalRows - 5;

    db.db.transaction(() => {
      for (let seq = 1; seq <= totalRows; seq += 1) {
        const isPeerMatch = seq === 1 || seq === windowBottomMatchSeq || seq === windowTopMatchSeq;
        const payload = isPeerMatch
          ? {
              id: `msg-${seq}`,
              kind: 'message',
              role: 'assistant',
              content: `peer msg ${seq}`,
              fromAgent: { id: peerId, name: 'Peer' },
              timestampMs: baseTs + seq,
            }
          : {
              id: `msg-${seq}`,
              kind: 'message',
              role: 'user',
              content: `noise ${seq}`,
              timestampMs: baseTs + seq,
            };
        insertRaw.run(`msg-${seq}`, 'bot-exchange', seq, 'message', baseTs + seq, JSON.stringify(payload));
      }
    })();

    const exchange = db.getAgentExchange('bot-exchange', peerId, 10);
    // Finds both matches inside the newest MAX_EXCHANGE_SCAN_ROWS window in chronological order,
    // and stops cleanly at MAX_EXCHANGE_SCAN_ROWS without reaching seq 1.
    expect(exchange.map((e) => e.id)).toEqual([`msg-${windowBottomMatchSeq}`, `msg-${windowTopMatchSeq}`]);
  });
});
