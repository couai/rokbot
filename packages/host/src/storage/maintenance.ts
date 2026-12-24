import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';

export interface SqliteIntegrityResult {
  ok: boolean;
  messages: string[];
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

/**
 * Truncates the WAL file and performs incremental auto-vacuum pages reclamation.
 */
export function runCheckpointAndVacuum(db: Database.Database, maxPages = 256): {
  checkpointed: boolean;
  freelistPagesReclaimed: number;
} {
  let checkpointed = false;
  let reclaimed = 0;
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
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
