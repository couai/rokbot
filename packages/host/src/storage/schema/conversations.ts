import type Database from 'better-sqlite3';

const SEND_NONCES_SQL = `
CREATE TABLE IF NOT EXISTS send_nonces (
  client_nonce TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  payload_fingerprint TEXT,
  response_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (user_id, client_nonce, agent_id)
);`;

// The old global nonce primary key cannot be fixed with ADD COLUMN. Preserve all
// acknowledgements and reconstruct legacy fingerprints lazily on the first retry.
export function migrateSendNonces(db: Database.Database): void {
  const migrated = () => db.prepare("SELECT 1 FROM pragma_table_info('send_nonces') WHERE name = 'payload_fingerprint'").get();
  if (migrated()) return;
  db.transaction(() => {
    if (migrated()) return;
    db.exec(`
      ALTER TABLE send_nonces RENAME TO send_nonces_legacy;
      ${SEND_NONCES_SQL}
      INSERT INTO send_nonces (client_nonce, agent_id, user_id, response_json, created_at_ms)
        SELECT client_nonce, agent_id, user_id, response_json, created_at_ms FROM send_nonces_legacy;
      DROP TABLE send_nonces_legacy;
    `);
  }).immediate();
}

export const ACCOUNTS_AND_CONVERSATIONS_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  password_hash TEXT NOT NULL,
  avatar_data_url TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_name TEXT NOT NULL,
  platform TEXT NOT NULL,
  client_kind TEXT NOT NULL,
  client_device_id TEXT NOT NULL,
  bundle_id TEXT NOT NULL DEFAULT '',
  app_version TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  admin_trusted INTEGER NOT NULL DEFAULT 0,
  push_capable INTEGER NOT NULL DEFAULT 0,
  push_config_json TEXT NOT NULL DEFAULT '{"provider":"none"}',
  revoked_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  last_seen_at_ms INTEGER NOT NULL,
  UNIQUE (platform, client_device_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_devices_active_harmony_owner ON devices(user_id)
  WHERE revoked_at_ms IS NULL AND (platform = 'harmonyos' OR client_kind = 'harmonyos');

CREATE TABLE IF NOT EXISTS pairing_keys (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_by_user_id TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  used_at_ms INTEGER,
  used_by_device_id TEXT,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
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
  current_topic_epoch INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  member_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, member_agent_id)
);

CREATE TABLE IF NOT EXISTS transcript_entries (
  id TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  timestamp_ms INTEGER NOT NULL,
  branched INTEGER NOT NULL DEFAULT 0,
  topic_epoch INTEGER NOT NULL DEFAULT 0,
  client_nonce TEXT,
  batch_id TEXT,
  request_id TEXT,
  reply_to TEXT,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (agent_id, id),
  UNIQUE (agent_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_transcript_agent_seq ON transcript_entries(agent_id, seq);
CREATE INDEX IF NOT EXISTS idx_transcript_nonce ON transcript_entries(agent_id, client_nonce);
CREATE INDEX IF NOT EXISTS idx_transcript_agent_branched_kind_seq ON transcript_entries(agent_id, branched, kind, seq DESC);
CREATE INDEX IF NOT EXISTS idx_transcript_context_compaction_agent ON transcript_entries(agent_id)
  WHERE kind = 'context-compaction';
CREATE INDEX IF NOT EXISTS idx_transcript_agent_reply_to ON transcript_entries(agent_id, reply_to)
  WHERE reply_to IS NOT NULL AND reply_to != '';

CREATE TABLE IF NOT EXISTS conversation_topics (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  epoch INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  started_at_ms INTEGER NOT NULL,
  archived_at_ms INTEGER,
  summary_entry_id TEXT,
  carry_summary INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, epoch)
);
CREATE INDEX IF NOT EXISTS idx_conversation_topics_agent_epoch ON conversation_topics(agent_id, epoch DESC);

${SEND_NONCES_SQL}

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS library_files (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  etag TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (agent_id, name)
);`;
