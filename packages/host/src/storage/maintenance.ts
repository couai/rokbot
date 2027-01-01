import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';

export const RETENTION_TURN_FILE_SNAPSHOTS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const RETENTION_TURN_FILE_SNAPSHOTS_KEEP_TURNS_PER_AGENT = 20;
export const RETENTION_SEND_NONCES_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const RETENTION_APPROVALS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const RETENTION_LOG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const RETENTION_AUTOMATION_RUNS_MAX_ROWS = 5_000;
export const RETENTION_WEBHOOK_DELIVERIES_MAX_ROWS = 5_000;
export const RETENTION_AUTO_APPROVE_AUDIT_MAX_ROWS = 10_000;
export const RETENTION_ACP_RUNS_MAX_ROWS = 2_000;
export const RETENTION_SUBAGENT_SESSIONS_MAX_ROWS = 2_000;
export const RETENTION_TRAYS_DISMISSED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const RETENTION_TRAYS_DISMISSED_MAX_ROWS = 1_000;
export const RETENTION_SECURITY_AUDIT_LOGS_MAX_ROWS = 10_000;
export const RETENTION_BATCH_SIZE = 500;
export const RETENTION_MAX_BATCHES_PER_TABLE = 20;

export interface SqliteIntegrityResult {
  ok: boolean;
  messages: string[];
}

export interface RetentionPruneResult {
  deleted: {
    turnFileSnapshots: number;
    sendNonces: number;
    adminSessions: number;
    approvals: number;
    automationRuns: number;
    webhookDeliveries: number;
    autoApproveAudit: number;
    acpRuns: number;
    subagentSessions: number;
    trays: number;
    securityAuditLogs: number;
  };
  totalDeleted: number;
}

function emptyRetentionPruneResult(): RetentionPruneResult {
  return {
    deleted: {
      turnFileSnapshots: 0,
      sendNonces: 0,
      adminSessions: 0,
      approvals: 0,
      automationRuns: 0,
      webhookDeliveries: 0,
      autoApproveAudit: 0,
      acpRuns: 0,
      subagentSessions: 0,
      trays: 0,
      securityAuditLogs: 0,
    },
    totalDeleted: 0,
  };
}

/**
 * Runs a fast SQLite quick_check(1) verifying structural consistency without scanning all leaf pages.
 */
export function runIntegrityCheck(db: Database.Database): SqliteIntegrityResult {
  try {
    const rows = db.pragma('quick_check(1)') as Array<{ quick_check?: string }>;
    const messages = rows.map((r) => String(r.quick_check ?? Object.values(r)[0] ?? 'ok'));
    const ok = messages.length === 1 && messages[0]?.toLowerCase() === 'ok';
    return { ok, messages };
  } catch (err) {
    return { ok: false, messages: [err instanceof Error ? err.message : String(err)] };
  }
}

function* iterDeleteBatches(
  db: Database.Database,
  table: string,
  rowidSelectSql: string,
  buildParams: (limit: number, deletedSoFar: number) => unknown[],
  maxBatches = RETENTION_MAX_BATCHES_PER_TABLE,
  batchSize = RETENTION_BATCH_SIZE,
  maxTotalDeletes = Number.POSITIVE_INFINITY,
): Generator<number, number, void> {
  let deleted = 0;
  try {
    const stmt = db.prepare(`DELETE FROM ${table} WHERE rowid IN (${rowidSelectSql})`);
    const runBatch = db.transaction((limit: number, soFar: number) => stmt.run(...buildParams(limit, soFar)).changes);
    for (let batch = 0; batch < maxBatches && deleted < maxTotalDeletes; batch += 1) {
      const take = Math.min(batchSize, maxTotalDeletes - deleted);
      if (take <= 0) break;
      const changes = runBatch(take, deleted);
      deleted += changes;
      yield changes;
      if (changes < take) break;
    }
  } catch {
    // ignore if table/column is unavailable in partial or legacy schemas
  }
  return deleted;
}

function* iterPruneTurnFileSnapshots(db: Database.Database, nowMs: number): Generator<number, number, void> {
  const cutoffMs = nowMs - RETENTION_TURN_FILE_SNAPSHOTS_MAX_AGE_MS;
  const maxDeletes = RETENTION_BATCH_SIZE * RETENTION_MAX_BATCHES_PER_TABLE;
  let totalDeleted = 0;
  try {
    const agentRows = db
      .prepare('SELECT DISTINCT agent_id FROM turn_file_snapshots WHERE created_at_ms < ?')
      .all(cutoffMs) as Array<{ agent_id: string }>;
    const topTurnsStmt = db.prepare(
      `SELECT request_id
       FROM turn_file_snapshots
       WHERE agent_id = ?
       GROUP BY request_id
       ORDER BY MAX(created_at_ms) DESC
       LIMIT ?`,
    );

    for (const row of agentRows) {
      if (totalDeleted >= maxDeletes) break;
      const agentId = String(row.agent_id);
      const keepTurns = (
        topTurnsStmt.all(agentId, RETENTION_TURN_FILE_SNAPSHOTS_KEEP_TURNS_PER_AGENT) as Array<{ request_id: string }>
      ).map((r) => String(r.request_id));

      const notInClause = keepTurns.length > 0 ? ` AND request_id NOT IN (${keepTurns.map(() => '?').join(', ')})` : '';
      const remainingBudget = maxDeletes - totalDeleted;
      const maxBatchesForAgent = Math.max(1, Math.ceil(remainingBudget / RETENTION_BATCH_SIZE));
      const deleted = yield* iterDeleteBatches(
        db,
        'turn_file_snapshots',
        `SELECT rowid FROM turn_file_snapshots WHERE agent_id = ? AND created_at_ms < ?${notInClause} LIMIT ?`,
        (limit, deletedSoFar) => [agentId, cutoffMs, ...keepTurns, Math.min(limit, remainingBudget - deletedSoFar)],
        maxBatchesForAgent,
        RETENTION_BATCH_SIZE,
        remainingBudget,
      );
      totalDeleted += deleted;
    }
  } catch {
    // ignore if table/column is unavailable
  }
  return totalDeleted;
}

function* iterPruneAgeAndCountCapped(
  db: Database.Database,
  nowMs: number,
  opts: {
    table: string;
    timeCol: string;
    maxAgeMs: number;
    maxRows: number;
    extraWhere?: string;
  },
): Generator<number, number, void> {
  const { table, timeCol, maxAgeMs, maxRows, extraWhere } = opts;
  const cutoffMs = nowMs - maxAgeMs;
  const wherePrefix = extraWhere ? `${extraWhere} AND ` : '';
  let deleted = yield* iterDeleteBatches(
    db,
    table,
    `SELECT rowid FROM ${table} WHERE ${wherePrefix}${timeCol} < ? LIMIT ?`,
    (limit) => [cutoffMs, limit],
  );

  try {
    const probeSql = `SELECT ${timeCol} AS cutoff_ts, rowid AS cutoff_rowid
      FROM ${table}${extraWhere ? ` WHERE ${extraWhere}` : ''}
      ORDER BY ${timeCol} DESC, rowid DESC
      LIMIT 1 OFFSET ?`;
    const cutoffRow = db.prepare(probeSql).get(maxRows) as { cutoff_ts?: number; cutoff_rowid?: number } | undefined;
    if (cutoffRow && cutoffRow.cutoff_ts !== undefined && cutoffRow.cutoff_rowid !== undefined) {
      const cutoffTs = Number(cutoffRow.cutoff_ts);
      const cutoffRowid = Number(cutoffRow.cutoff_rowid);
      deleted += yield* iterDeleteBatches(
        db,
        table,
        `SELECT rowid FROM ${table}
         WHERE ${wherePrefix}${timeCol} <= ? AND (${timeCol} < ? OR rowid <= ?)
         ORDER BY ${timeCol} ASC, rowid ASC
         LIMIT ?`,
        (limit) => [cutoffTs, cutoffTs, cutoffRowid, limit],
      );
    }
  } catch {
    // ignore if table/column is unavailable
  }
  return deleted;
}

function* iterPruneRetentionData(db: Database.Database, nowMs: number): Generator<number, RetentionPruneResult, void> {
  const turnFileSnapshots = yield* iterPruneTurnFileSnapshots(db, nowMs);
  const sendNonces = yield* iterDeleteBatches(
    db,
    'send_nonces',
    'SELECT rowid FROM send_nonces WHERE created_at_ms < ? LIMIT ?',
    (limit) => [nowMs - RETENTION_SEND_NONCES_MAX_AGE_MS, limit],
  );
  const adminSessions = yield* iterDeleteBatches(
    db,
    'admin_sessions',
    'SELECT rowid FROM admin_sessions WHERE expires_at_ms <= ? LIMIT ?',
    (limit) => [nowMs, limit],
  );
  const approvals = yield* iterDeleteBatches(
    db,
    'approvals',
    `SELECT rowid FROM approvals
     WHERE status != 'pending'
       AND (always_allow_until_ms IS NULL OR always_allow_until_ms <= ?)
       AND COALESCE(resolved_at_ms, expires_at_ms, created_at_ms) < ?
     LIMIT ?`,
    (limit) => [nowMs, nowMs - RETENTION_APPROVALS_MAX_AGE_MS, limit],
  );
  const automationRuns = yield* iterPruneAgeAndCountCapped(db, nowMs, {
    table: 'automation_runs',
    timeCol: 'started_at_ms',
    maxAgeMs: RETENTION_LOG_MAX_AGE_MS,
    maxRows: RETENTION_AUTOMATION_RUNS_MAX_ROWS,
    extraWhere: "status != 'running'",
  });
  const webhookDeliveries = yield* iterPruneAgeAndCountCapped(db, nowMs, {
    table: 'webhook_deliveries',
    timeCol: 'received_at_ms',
    maxAgeMs: RETENTION_LOG_MAX_AGE_MS,
    maxRows: RETENTION_WEBHOOK_DELIVERIES_MAX_ROWS,
  });
  const autoApproveAudit = yield* iterPruneAgeAndCountCapped(db, nowMs, {
    table: 'auto_approve_audit',
    timeCol: 'decided_at_ms',
    maxAgeMs: RETENTION_LOG_MAX_AGE_MS,
    maxRows: RETENTION_AUTO_APPROVE_AUDIT_MAX_ROWS,
  });
  const acpRuns = yield* iterPruneAgeAndCountCapped(db, nowMs, {
    table: 'acp_runs',
    timeCol: 'started_at_ms',
    maxAgeMs: RETENTION_LOG_MAX_AGE_MS,
    maxRows: RETENTION_ACP_RUNS_MAX_ROWS,
    extraWhere: "status NOT IN ('running', 'pending', 'starting')",
  });
  const subagentSessions = yield* iterPruneAgeAndCountCapped(db, nowMs, {
    table: 'subagent_sessions',
    timeCol: 'started_at_ms',
    maxAgeMs: RETENTION_LOG_MAX_AGE_MS,
    maxRows: RETENTION_SUBAGENT_SESSIONS_MAX_ROWS,
    extraWhere: "status != 'running'",
  });
  const trays = yield* iterPruneAgeAndCountCapped(db, nowMs, {
    table: 'trays',
    timeCol: 'created_at_ms',
    maxAgeMs: RETENTION_TRAYS_DISMISSED_MAX_AGE_MS,
    maxRows: RETENTION_TRAYS_DISMISSED_MAX_ROWS,
    extraWhere: 'dismissed = 1',
  });
  const securityAuditLogs = yield* iterPruneAgeAndCountCapped(db, nowMs, {
    table: 'security_audit_logs',
    timeCol: 'created_at_ms',
    maxAgeMs: RETENTION_LOG_MAX_AGE_MS,
    maxRows: RETENTION_SECURITY_AUDIT_LOGS_MAX_ROWS,
  });

  const deleted = {
    turnFileSnapshots,
    sendNonces,
    adminSessions,
    approvals,
    automationRuns,
    webhookDeliveries,
    autoApproveAudit,
    acpRuns,
    subagentSessions,
    trays,
    securityAuditLogs,
  };
  const totalDeleted = Object.values(deleted).reduce((sum, n) => sum + n, 0);
  return { deleted, totalDeleted };
}

/**
 * Prunes expired sessions, nonces, old snapshots, resolved approvals, and age/count-capped log tables
 * in bounded batches so host.db cannot grow unboundedly.
 */
export function pruneRetentionData(db: Database.Database, nowMs = Date.now()): RetentionPruneResult {
  const gen = iterPruneRetentionData(db, nowMs);
  while (true) {
    const step = gen.next();
    if (step.done) return step.value;
  }
}

/**
 * Async variant of `pruneRetentionData` for periodic background maintenance, yielding to the
 * event loop via `setImmediate` between bounded delete batches.
 */
export async function pruneRetentionDataAsync(
  db: Database.Database,
  nowMs = Date.now(),
): Promise<RetentionPruneResult> {
  const gen = iterPruneRetentionData(db, nowMs);
  while (true) {
    if (!db.open) {
      const empty = emptyRetentionPruneResult();
      gen.return?.(empty);
      return empty;
    }
    const step = gen.next();
    if (step.done) return step.value;
    if (step.value > 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

/**
 * Checkpoints the WAL file and performs incremental auto-vacuum pages reclamation.
 */
export function runCheckpointAndVacuum(
  db: Database.Database,
  maxPages = 256,
  checkpointMode: 'PASSIVE' | 'TRUNCATE' = 'TRUNCATE',
): {
  checkpointed: boolean;
  freelistPagesReclaimed: number;
} {
  let checkpointed = false;
  let reclaimed = 0;
  try {
    const mode = checkpointMode === 'PASSIVE' ? 'PASSIVE' : 'TRUNCATE';
    db.pragma(`wal_checkpoint(${mode})`);
    checkpointed = true;
  } catch {
    // ignore busy contention during active background write
  }
  try {
    const rows = db.pragma(`incremental_vacuum(${Math.max(1, Math.trunc(maxPages))})`) as unknown[];
    reclaimed = rows.length;
  } catch {
    // ignore if auto_vacuum != INCREMENTAL on legacy DB file
  }
  return { checkpointed, freelistPagesReclaimed: reclaimed };
}

/**
 * Produces a consistent, compacted hot SQLite snapshot via `VACUUM INTO`.
 */
export function createHotSnapshot(db: Database.Database, destPath: string): { path: string; sizeBytes: number } {
  const absDest = path.resolve(destPath);
  fs.mkdirSync(path.dirname(absDest), { recursive: true });
  if (fs.existsSync(absDest)) {
    fs.unlinkSync(absDest);
  }
  const escaped = absDest.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
  const stat = fs.statSync(absDest);
  return { path: absDest, sizeBytes: stat.size };
}
