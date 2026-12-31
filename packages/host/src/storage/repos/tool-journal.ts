import type Database from 'better-sqlite3';

export type ToolJournalEntryState = 'intent' | 'deferred' | 'completed';

export interface ToolJournalRecord<T = unknown> {
  version: 1;
  conversationId: string;
  turnId: string;
  toolCallId: string;
  toolName: string;
  fingerprint: string;
  state: ToolJournalEntryState;
  startedAtMs: number;
  completedAtMs?: number;
  result?: T;
}

export const MAX_COMPLETED_CALLS = 1000;
const LEGACY_SCOPE = 'tool_execution_journal';

// Only the bounded partial index of completed entries is scanned. A pending
// approval or a lost response must survive arbitrary churn in unrelated turns.
const PRUNE = `DELETE FROM tool_execution_journal WHERE rowid IN (
  SELECT rowid FROM tool_execution_journal WHERE status = 'completed'
  ORDER BY completed_seq DESC LIMIT -1 OFFSET ${MAX_COMPLETED_CALLS}
)`;

// Wall clocks can move backwards, and a resumed approval can have a much
// older rowid than recent completions. Allocate order under the writer lock.
const NEXT_COMPLETION = `CASE WHEN @state = 'completed' THEN
  (SELECT coalesce(max(completed_seq), 0) + 1 FROM tool_execution_journal WHERE status = 'completed') END`;

const INSERT = `INSERT INTO tool_execution_journal
  (conversation_id, turn_id, tool_call_id, tool_name, fingerprint, status,
   created_at_ms, updated_at_ms, result_json, completed_seq)
  VALUES (@conversationId, @turnId, @toolCallId, @toolName, @fingerprint, @state,
    @startedAtMs, @updatedAtMs, @resultJson, ${NEXT_COMPLETION})`;

function insertValues(record: ToolJournalRecord) {
  return {
    ...record, updatedAtMs: record.completedAtMs ?? record.startedAtMs,
    resultJson: record.state === 'completed' ? JSON.stringify(record.result) ?? null : null,
  };
}

/** Consume the old blob atomically. A failed migration must leave the old guard in place. */
export function migrateLegacyToolJournal(db: Database.Database): void {
  if (!db.prepare('SELECT 1 FROM host_settings WHERE scope = ?').get(LEGACY_SCOPE)) return;
  db.transaction(() => {
    const raw = db.prepare('SELECT settings_json FROM host_settings WHERE scope = ?').pluck().get(LEGACY_SCOPE);
    if (raw === undefined) return; // another connection migrated it first
    const saved = JSON.parse(String(raw)) as Record<string, ToolJournalRecord>;
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      throw new Error('Invalid legacy tool execution journal');
    }
    const insert = db.prepare(`${INSERT} ON CONFLICT(conversation_id, turn_id, tool_call_id) DO NOTHING`);
    const present = db.prepare(`SELECT 1 FROM tool_execution_journal
      WHERE conversation_id = ? AND turn_id = ? AND tool_call_id = ?`);
    const records = Object.values(saved).sort((a, b) => (a?.completedAtMs ?? 0) - (b?.completedAtMs ?? 0));
    for (const record of records) {
      if (record?.version !== 1 || !record.fingerprint || !Number.isFinite(record.startedAtMs) ||
          ![record.conversationId, record.turnId, record.toolCallId, record.toolName].every((v) => typeof v === 'string')) {
        throw new Error('Invalid legacy tool execution journal entry');
      }
      if (!insert.run(insertValues(record)).changes &&
          !present.get(record.conversationId, record.turnId, record.toolCallId)) {
        throw new Error('Failed to migrate tool execution journal entry');
      }
    }
    db.prepare(PRUNE).run();
    db.prepare('DELETE FROM host_settings WHERE scope = ?').run(LEGACY_SCOPE);
  }).immediate();
}

/** Journal turns are either request IDs or request IDs followed by a step suffix. */
export function hasUnresolvedToolIntent(db: Database.Database, conversationId: string, requestId?: string): boolean {
  const query = `SELECT 1 FROM tool_execution_journal WHERE conversation_id = ?
    AND status IN ('intent', 'deferred')`;
  if (requestId === undefined) return !!db.prepare(query + ' LIMIT 1').get(conversationId);
  return !!db.prepare(query + ` AND (turn_id = ? OR instr(turn_id, ? || ':step-') = 1) LIMIT 1`)
    .get(conversationId, requestId, requestId);
}

type Row = {
  tool_name: string; fingerprint: string; status: ToolJournalEntryState;
  created_at_ms: number; updated_at_ms: number; result_json: string | null;
};

export function openToolJournal(db: Database.Database) {
  // Also handle a legacy scope imported into an already open HostDatabase.
  migrateLegacyToolJournal(db);
  const select = db.prepare(`SELECT tool_name, fingerprint, status, created_at_ms, updated_at_ms, result_json
    FROM tool_execution_journal WHERE conversation_id = ? AND turn_id = ? AND tool_call_id = ?`);
  // One autocommitted compare-and-set, including competing approval resumes.
  const claim = db.prepare(`${INSERT}
    ON CONFLICT(conversation_id, turn_id, tool_call_id) DO UPDATE
    SET status = 'intent', updated_at_ms = excluded.updated_at_ms, error_json = NULL
    WHERE status = 'deferred' AND fingerprint = excluded.fingerprint`);
  const update = db.prepare(`UPDATE tool_execution_journal
    SET status = @state, updated_at_ms = @updatedAtMs, result_json = @resultJson, error_json = @errorJson,
        completed_seq = ${NEXT_COMPLETION}
    WHERE conversation_id = @conversationId AND turn_id = @turnId AND tool_call_id = @toolCallId
      AND fingerprint = @fingerprint AND status = 'intent'`);
  const prune = db.prepare(PRUNE);
  const clear = db.prepare("DELETE FROM tool_execution_journal WHERE conversation_id = ? AND status = 'completed'");

  function parseResultJson(
    conversationId: string,
    turnId: string,
    toolCallId: string,
    raw: string | null,
  ): unknown {
    if (raw === null) return undefined;
    try {
      return JSON.parse(raw);
    } catch (cause) {
      throw new Error(
        `Invalid tool journal result_json for ${conversationId}/${turnId}/${toolCallId}`,
        { cause },
      );
    }
  }

  function get(conversationId: string, turnId: string, toolCallId: string): ToolJournalRecord | undefined {
    const row = select.get(conversationId, turnId, toolCallId) as Row | undefined;
    if (!row) return undefined;
    return {
      version: 1, conversationId, turnId, toolCallId, toolName: row.tool_name,
      fingerprint: row.fingerprint, state: row.status, startedAtMs: row.created_at_ms,
      ...(row.status === 'completed' ? {
        completedAtMs: row.updated_at_ms,
        result: parseResultJson(conversationId, turnId, toolCallId, row.result_json),
      } : {}),
    };
  }

  const settle = db.transaction((record: ToolJournalRecord, result: string | null) => {
    const { state } = record;
    const changed = update.run({
      ...record, updatedAtMs: record.completedAtMs ?? Date.now(), resultJson: result,
      errorJson: state === 'completed' ? null : JSON.stringify({ kind: state === 'deferred' ? 'deferred' : 'unknown' }),
    });
    if (changed.changes !== 1) throw new Error('Tool intent is missing or no longer pending');
    if (state === 'completed') prune.run();
  });

  return {
    get,
    claim(record: ToolJournalRecord) {
      // A savepoint in an outer transaction has not committed the intent.
      if (db.inTransaction) throw new Error('Tool intent requires a committed transaction');
      const { conversationId, turnId, toolCallId } = record;
      const current = get(conversationId, turnId, toolCallId);
      if (current && (current.state !== 'deferred' || current.fingerprint !== record.fingerprint)) return current;
      if (claim.run(insertValues(record)).changes === 1) return undefined;
      const winner = get(conversationId, turnId, toolCallId);
      if (!winner) throw new Error('Tool intent was not recorded');
      return winner;
    },
    settle(record: ToolJournalRecord) {
      if (db.inTransaction) throw new Error('Tool completion requires a committed transaction');
      const json = record.state === 'completed' ? JSON.stringify(record.result) ?? null : null;
      settle.immediate(record, json);
    },
    clear(conversationId: string) {
      return clear.run(conversationId).changes;
    },
  };
}
