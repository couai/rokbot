import Database from 'better-sqlite3';
import { migrateLegacyToolJournal } from './repos/tool-journal.js';
import { ACCOUNTS_AND_CONVERSATIONS_SQL, migrateSendNonces } from './schema/conversations.js';
import { AUTOMATION_AND_CONNECTORS_SQL, REVIEWS_AND_RUNS_SQL } from './schema/automation.js';
import { COMPUTERS_SQL, HOST_EXECUTION_SQL, PLUGINS_MEMORY_AND_VAULT_SQL } from './schema/host-runtime.js';
import { MODELS_AND_USAGE_SQL } from './schema/models.js';
import { CANVASES_SQL, PINS_AND_DOCS_SQL, LINKS_PAGES_AND_TEMPLATES_SQL } from './schema/library.js';
import { WEBHOOKS_AND_NOTIFICATIONS_SQL, SUGGESTIONS_AND_TRAYS_SQL, AUDIT_AND_INBOX_SQL } from './schema/activity.js';
import { migrateLegacyColumns, migrateSnapshotAndMemoryColumns } from './schema/column-migrations.js';
import { createSupplementalTables } from './schema/supplemental-tables.js';

// Each fragment starts with a newline. Keep the tables and indexes in one ordered batch.
export const SCHEMA_SQL = `${ACCOUNTS_AND_CONVERSATIONS_SQL}
${AUTOMATION_AND_CONNECTORS_SQL}
${COMPUTERS_SQL}
${MODELS_AND_USAGE_SQL}
${CANVASES_SQL}
${WEBHOOKS_AND_NOTIFICATIONS_SQL}
${HOST_EXECUTION_SQL}
${PINS_AND_DOCS_SQL}
${SUGGESTIONS_AND_TRAYS_SQL}
${PLUGINS_MEMORY_AND_VAULT_SQL}
${REVIEWS_AND_RUNS_SQL}
${LINKS_PAGES_AND_TEMPLATES_SQL}
${AUDIT_AND_INBOX_SQL}
`;

export function openSqlite(dbPath: string): Database.Database {
  const db = new Database(dbPath);
  db.pragma('busy_timeout = 5000');
  try {
    const tableCountRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table'")
      .get() as { cnt: number };
    if ((tableCountRow?.cnt ?? 0) === 0) {
      db.pragma('auto_vacuum = INCREMENTAL');
    }
  } catch {
    // ignore on pre-existing files
  }
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA_SQL);
  migrateLegacyToolJournal(db);
  migrateSendNonces(db);
  migrateLegacyColumns(db);
  createSupplementalTables(db);
  migrateSnapshotAndMemoryColumns(db);
  return db;
}
