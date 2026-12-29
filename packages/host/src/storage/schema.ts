import Database from 'better-sqlite3';
import { migrateLegacyToolJournal } from './repos/tool-journal.js';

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
function migrateSendNonces(db: Database.Database): void {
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

export const SCHEMA_SQL = `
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
);

CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  trigger_type TEXT NOT NULL DEFAULT 'cron',
  cron TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  prompt TEXT NOT NULL,
  last_run_at_ms INTEGER,
  next_run_at_ms INTEGER,
  last_status TEXT,
  webhook_id TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  published_by_user_id TEXT,
  published INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS connectors (
  id TEXT PRIMARY KEY,
  catalog_id TEXT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'mcp',
  category TEXT NOT NULL DEFAULT 'custom',
  url TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL DEFAULT '{}',
  auth_json TEXT NOT NULL DEFAULT '{}',
  tools_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'unknown',
  last_checked_at_ms INTEGER,
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS connector_accounts (
  id TEXT PRIMARY KEY,
  connector_id TEXT NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  email TEXT,
  subject TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  scopes_json TEXT NOT NULL DEFAULT '[]',
  credentials_json TEXT NOT NULL DEFAULT '{}',
  expires_at_ms INTEGER,
  connected_at_ms INTEGER NOT NULL,
  last_refreshed_at_ms INTEGER,
  is_default INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_connector_accounts_conn ON connector_accounts(connector_id);

CREATE TABLE IF NOT EXISTS bot_tool_permissions (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  default_level TEXT NOT NULL DEFAULT 'ask',
  tools_json TEXT NOT NULL DEFAULT '{}',
  connectors_json TEXT NOT NULL DEFAULT '{}',
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS token_usage_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  model TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'chat',
  status TEXT NOT NULL DEFAULT 'ok',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER,
  cost_usd REAL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_token_usage_events_created ON token_usage_events(created_at_ms);
CREATE INDEX IF NOT EXISTS idx_token_usage_events_user_created ON token_usage_events(user_id, created_at_ms);

CREATE TABLE IF NOT EXISTS skill_revisions (
  id TEXT PRIMARY KEY,
  skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  author_id TEXT,
  published INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skill_revisions_skill ON skill_revisions(skill_id, version);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL,
  automation_id TEXT,
  request_id TEXT,
  status_code INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 0,
  source_ip TEXT,
  signature_valid INTEGER,
  latency_ms INTEGER,
  error TEXT,
  payload_json TEXT,
  received_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_hook ON webhook_deliveries(webhook_id, received_at_ms);

CREATE TABLE IF NOT EXISTS auto_approve_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  action TEXT NOT NULL DEFAULT 'allow',
  instruction TEXT NOT NULL,
  agent_ids_json TEXT,
  tool_names_json TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auto_approve_audit (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  request_id TEXT,
  rule_id TEXT,
  tool_name TEXT NOT NULL,
  command TEXT,
  decision TEXT NOT NULL,
  reason TEXT,
  decided_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auto_approve_audit_time ON auto_approve_audit(decided_at_ms);

CREATE TABLE IF NOT EXISTS proactive_configs (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'inherit',
  style_override TEXT NOT NULL DEFAULT 'auto',
  proactive_call_mode TEXT NOT NULL DEFAULT 'inherit',
  cooldown_minutes INTEGER NOT NULL DEFAULT 60,
  quiet_hours_mode TEXT NOT NULL DEFAULT 'inherit',
  quiet_hours_start TEXT,
  quiet_hours_end TEXT,
  time_zone TEXT,
  custom_hint TEXT,
  topics_json TEXT NOT NULL DEFAULT '[]',
  max_daily_messages INTEGER NOT NULL DEFAULT 5,
  last_sent_at_ms INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS registered_computers (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  label TEXT NOT NULL,
  hostname TEXT,
  platform TEXT NOT NULL,
  arch TEXT,
  connected INTEGER NOT NULL DEFAULT 1,
  cua_enabled INTEGER NOT NULL DEFAULT 1,
  cua_ready INTEGER NOT NULL DEFAULT 1,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  displays_json TEXT NOT NULL DEFAULT '[]',
  permissions_json TEXT NOT NULL DEFAULT '{}',
  tools_json TEXT NOT NULL DEFAULT '[]',
  app_version TEXT,
  update_channel TEXT,
  update_state TEXT NOT NULL DEFAULT 'idle',
  update_progress INTEGER NOT NULL DEFAULT 0,
  latest_version TEXT,
  update_error TEXT,
  update_updated_at_ms INTEGER,
  last_seen_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS model_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  config_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  reload_status TEXT NOT NULL DEFAULT 'ok',
  reload_error TEXT,
  updated_at_iso TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_oauth_accounts (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  oauth_provider_id TEXT NOT NULL,
  account_label TEXT NOT NULL,
  auth_mode TEXT NOT NULL,
  client_id TEXT,
  client_secret_enc TEXT,
  token_url TEXT NOT NULL,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  access_token_enc TEXT NOT NULL,
  refresh_token_enc TEXT,
  exchange_token_enc TEXT,
  expires_at_ms INTEGER,
  status TEXT NOT NULL DEFAULT 'connected',
  last_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_model_oauth_provider ON model_oauth_accounts(provider_id);
CREATE INDEX IF NOT EXISTS idx_model_oauth_kind ON model_oauth_accounts(oauth_provider_id);

CREATE TABLE IF NOT EXISTS model_oauth_sessions (
  session_id TEXT PRIMARY KEY,
  state TEXT NOT NULL UNIQUE,
  admin_user_id TEXT NOT NULL,
  oauth_provider_id TEXT NOT NULL,
  flow_type TEXT NOT NULL,
  provider_id TEXT,
  provider_name TEXT,
  api_format TEXT NOT NULL,
  base_url TEXT NOT NULL,
  auth_url TEXT,
  token_url TEXT NOT NULL,
  exchange_url TEXT,
  client_id TEXT,
  client_secret_enc TEXT,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  redirect_uri TEXT,
  code_verifier TEXT,
  device_code TEXT,
  user_code TEXT,
  verification_uri TEXT,
  verification_uri_complete TEXT,
  interval_sec INTEGER,
  auto_create_profiles INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending',
  account_id TEXT,
  error TEXT,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_model_oauth_sess_state ON model_oauth_sessions(state);
CREATE INDEX IF NOT EXISTS idx_model_oauth_sess_exp ON model_oauth_sessions(expires_at_ms);

CREATE TABLE IF NOT EXISTS model_oauth_quota_history (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES model_oauth_accounts(id) ON DELETE CASCADE,
  window_name TEXT NOT NULL,
  used_percent REAL NOT NULL,
  resets_at_ms INTEGER,
  span_sec INTEGER,
  recorded_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_quota_hist_acct ON model_oauth_quota_history(account_id, window_name, recorded_at_ms DESC);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  model TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'chat',
  status TEXT NOT NULL DEFAULT 'ok',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_ledger(created_at_ms);
CREATE INDEX IF NOT EXISTS idx_usage_user_created ON usage_ledger(user_id, created_at_ms);

CREATE TABLE IF NOT EXISTS canvases (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  html TEXT NOT NULL DEFAULT '',
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'public')),
  public_token TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS canvas_annotations (
  id TEXT PRIMARY KEY,
  canvas_id TEXT NOT NULL REFERENCES canvases(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  x_pct REAL NOT NULL,
  y_pct REAL NOT NULL,
  selector TEXT NOT NULL DEFAULT '',
  comment TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_canvas_annotations_canvas ON canvas_annotations(canvas_id, created_at_ms ASC);

CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  automation_id TEXT,
  name TEXT NOT NULL,
  target_url TEXT NOT NULL DEFAULT '',
  secret TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_delivery_at_ms INTEGER,
  last_status INTEGER,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  deep_link TEXT NOT NULL,
  created_at_iso TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at_ms);

CREATE TABLE IF NOT EXISTS host_settings (
  scope TEXT PRIMARY KEY,
  settings_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_execution_journal (
  conversation_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('intent', 'deferred', 'completed')),
  result_json TEXT,
  error_json TEXT,
  completed_seq INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, turn_id, tool_call_id)
);
CREATE INDEX IF NOT EXISTS idx_tool_journal_completed ON tool_execution_journal(completed_seq)
  WHERE status = 'completed';
CREATE INDEX IF NOT EXISTS idx_tool_journal_unresolved ON tool_execution_journal(conversation_id, turn_id)
  WHERE status IN ('intent', 'deferred');

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL,
  approval_type TEXT NOT NULL,
  tool_name TEXT,
  action_signature TEXT,
  tool_args_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  decision TEXT,
  expires_at_ms INTEGER,
  resolved_at_ms INTEGER,
  always_allow_until_ms INTEGER,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_approvals_agent ON approvals(agent_id, action_signature, status);

CREATE TABLE IF NOT EXISTS boxes (
  id TEXT PRIMARY KEY,
  agent_id TEXT UNIQUE REFERENCES agents(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  exec_url TEXT NOT NULL DEFAULT '',
  gui_url TEXT NOT NULL DEFAULT '',
  vnc_url TEXT NOT NULL DEFAULT '',
  token TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'stopped',
  fork_id INTEGER,
  fork_port INTEGER,
  vnc_token TEXT,
  handoff_json TEXT,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_tasks (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  task_key TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  notes TEXT NOT NULL DEFAULT '',
  done INTEGER NOT NULL DEFAULT 0,
  read INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'task',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_agent ON agent_tasks(agent_id, updated_at_ms);

CREATE TABLE IF NOT EXISTS voice_calls (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  started_at_ms INTEGER NOT NULL,
  ended_at_ms INTEGER,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('active', 'completed', 'failed')),
  turns_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL DEFAULT '',
  receipt_entry_id TEXT,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_voice_calls_agent ON voice_calls(agent_id, started_at_ms);

CREATE TABLE IF NOT EXISTS library_pins (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('file', 'doc', 'canvas', 'message', 'link')),
  target_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  subtitle TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  pinned_at_ms INTEGER NOT NULL,
  UNIQUE(agent_id, target_kind, target_id)
);
CREATE INDEX IF NOT EXISTS idx_library_pins_agent ON library_pins(agent_id, pinned_at_ms);

CREATE TABLE IF NOT EXISTS library_docs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  format TEXT NOT NULL DEFAULT 'markdown',
  version INTEGER NOT NULL DEFAULT 1,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_library_docs_agent ON library_docs(agent_id, updated_at_ms);

CREATE TABLE IF NOT EXISTS suggestion_habits (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL DEFAULT '',
  normalized_key TEXT NOT NULL,
  text TEXT NOT NULL,
  tap_count INTEGER NOT NULL DEFAULT 0,
  send_count INTEGER NOT NULL DEFAULT 0,
  dismiss_count INTEGER NOT NULL DEFAULT 0,
  last_used_at_ms INTEGER NOT NULL,
  UNIQUE(user_id, agent_id, normalized_key)
);
CREATE INDEX IF NOT EXISTS idx_suggestion_habits_user ON suggestion_habits(user_id, last_used_at_ms);

CREATE TABLE IF NOT EXISTS trays (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  agent_id TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'info',
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plugins (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL DEFAULT 'local',
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'general',
  version TEXT NOT NULL DEFAULT '0.1.0',
  experimental INTEGER NOT NULL DEFAULT 0,
  third_party INTEGER NOT NULL DEFAULT 1,
  removable INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  available INTEGER NOT NULL DEFAULT 1,
  running INTEGER NOT NULL DEFAULT 0,
  has_ui INTEGER NOT NULL DEFAULT 0,
  ui_json TEXT,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  manifest_json TEXT NOT NULL DEFAULT '{}',
  config_json TEXT NOT NULL DEFAULT '{}',
  source TEXT NOT NULL DEFAULT 'marketplace',
  updated_at_ms INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_memory (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_memory (
  user_id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_secrets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'global',
  agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  env_var_name TEXT,
  description TEXT NOT NULL DEFAULT '',
  cipher_text TEXT NOT NULL,
  iv TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_vault_secrets_user ON vault_secrets(user_id, scope, agent_id);

CREATE TABLE IF NOT EXISTS skill_reviews (
  id TEXT PRIMARY KEY,
  skill_id TEXT REFERENCES skills(id) ON DELETE SET NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  skill_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  proposed_content TEXT NOT NULL,
  previous_content TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  author_type TEXT NOT NULL DEFAULT 'agent',
  turn_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at_ms INTEGER NOT NULL,
  resolved_at_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_skill_reviews_agent ON skill_reviews(agent_id, status, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS automation_runs (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL DEFAULT 'cron',
  status TEXT NOT NULL DEFAULT 'running',
  started_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER,
  duration_ms INTEGER,
  error TEXT,
  output_preview TEXT NOT NULL DEFAULT '',
  entry_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_automation_runs_auto ON automation_runs(automation_id, started_at_ms DESC);

CREATE TABLE IF NOT EXISTS library_links (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  hostname TEXT NOT NULL DEFAULT '',
  site_name TEXT NOT NULL DEFAULT '',
  favicon_data_url TEXT,
  image_data_url TEXT,
  source_entry_id TEXT,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_library_links_agent ON library_links(agent_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS library_pages (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  is_public INTEGER NOT NULL DEFAULT 0,
  public_token TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_library_pages_agent ON library_pages(agent_id, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS bot_templates (
  id TEXT PRIMARY KEY,
  share_id TEXT UNIQUE,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL,
  is_public INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bot_templates_user ON bot_templates(user_id, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS security_audit_logs (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  actor_user_id TEXT,
  actor_device_id TEXT,
  remote_ip TEXT,
  target_id TEXT,
  outcome TEXT NOT NULL DEFAULT 'ok',
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sec_audit_created ON security_audit_logs(created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_sec_audit_type ON security_audit_logs(event_type, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS activity_inbox (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'info',
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unread',
  payload_json TEXT NOT NULL DEFAULT '{}',
  read_at_ms INTEGER,
  resolved_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activity_inbox_user ON activity_inbox(user_id, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_activity_inbox_agent ON activity_inbox(agent_id, created_at_ms DESC);
`;

function ensureColumn(db: Database.Database, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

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
  ensureColumn(db, 'agents', 'avatar_style', "TEXT NOT NULL DEFAULT 'orb'");
  ensureColumn(db, 'agents', 'instructions', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'agents', 'execution_mode', "TEXT NOT NULL DEFAULT 'inherit'");
  ensureColumn(db, 'connectors', 'catalog_id', 'TEXT');
  ensureColumn(db, 'connectors', 'category', "TEXT NOT NULL DEFAULT 'custom'");
  ensureColumn(db, 'connectors', 'tools_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'connectors', 'status', "TEXT NOT NULL DEFAULT 'unknown'");
  ensureColumn(db, 'connectors', 'last_checked_at_ms', 'INTEGER');
  ensureColumn(db, 'connectors', 'last_error', 'TEXT');
  ensureColumn(db, 'approvals', 'tool_args_json', 'TEXT');
  ensureColumn(db, 'plugins', 'capabilities_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'plugins', 'manifest_json', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, 'plugins', 'config_json', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, 'plugins', 'source', "TEXT NOT NULL DEFAULT 'marketplace'");
  ensureColumn(db, 'plugins', 'updated_at_ms', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'agent_tasks', 'task_key', 'TEXT');
  ensureColumn(db, 'agent_tasks', 'notes', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'proactive_configs', 'quiet_hours_mode', "TEXT NOT NULL DEFAULT 'inherit'");
  ensureColumn(db, 'proactive_configs', 'proactive_call_mode', "TEXT NOT NULL DEFAULT 'inherit'");
  ensureColumn(db, 'proactive_configs', 'last_sent_at_ms', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'automations', 'trigger_type', "TEXT NOT NULL DEFAULT 'cron'");
  ensureColumn(db, 'automations', 'last_status', 'TEXT');
  ensureColumn(db, 'automations', 'time_zone', 'TEXT');
  ensureColumn(db, 'automations', 'schedule_meta_json', 'TEXT');
  ensureColumn(db, 'automations', 'trigger_presentation', 'TEXT');
  ensureColumn(db, 'automations', 'trigger_description', 'TEXT');
  ensureColumn(db, 'automations', 'event_trigger_json', 'TEXT');
  ensureColumn(db, 'automations', 'delivery_target', 'TEXT');
  ensureColumn(db, 'skills', 'description', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'skills', 'version', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'skills', 'author_type', "TEXT NOT NULL DEFAULT 'user'");
  ensureColumn(db, 'skills', 'turn_id', 'TEXT');
  ensureColumn(db, 'trays', 'category', "TEXT NOT NULL DEFAULT 'system'");
  ensureColumn(db, 'trays', 'severity', "TEXT NOT NULL DEFAULT 'warning'");
  ensureColumn(db, 'trays', 'resource_id', 'TEXT');
  ensureColumn(db, 'trays', 'action_label', 'TEXT');
  ensureColumn(db, 'trays', 'deep_link', 'TEXT');
  ensureColumn(db, 'trays', 'dismissed', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'voice_calls', 'transferred_from_agent_id', 'TEXT');
  ensureColumn(db, 'voice_calls', 'transferred_to_agent_id', 'TEXT');
  ensureColumn(db, 'voice_calls', 'updated_at_ms', 'INTEGER');
  ensureColumn(db, 'canvases', 'version', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'canvases', 'published_at_ms', 'INTEGER');
  ensureColumn(db, 'canvases', 'source_tsx', 'TEXT');
  ensureColumn(db, 'token_usage_events', 'ttft_ms', 'INTEGER');
  ensureColumn(db, 'token_usage_events', 'generation_ms', 'INTEGER');
  ensureColumn(db, 'token_usage_events', 'subagent_id', 'TEXT');
  ensureColumn(db, 'usage_ledger', 'ttft_ms', 'INTEGER');
  ensureColumn(db, 'usage_ledger', 'generation_ms', 'INTEGER');
  ensureColumn(db, 'usage_ledger', 'subagent_id', 'TEXT');
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_token_usage_events_subagent ON token_usage_events(agent_id, subagent_id)');
  } catch {
    // non-fatal
  }
  ensureColumn(db, 'model_oauth_accounts', 'plan_type', 'TEXT');
  ensureColumn(db, 'model_oauth_accounts', 'chatgpt_account_id', 'TEXT');
  ensureColumn(db, 'model_oauth_accounts', 'is_active', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'model_oauth_accounts', 'policy_json', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, 'model_oauth_accounts', 'last_quota_json', 'TEXT');
  ensureColumn(db, 'model_oauth_accounts', 'last_quota_at_ms', 'INTEGER');
  // Multi-tenant isolation columns & user_quotas table
  ensureColumn(db, 'connectors', 'owner_user_id', 'TEXT');
  ensureColumn(db, 'connectors', 'shared_with_members', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'connector_accounts', 'owner_user_id', 'TEXT');
  ensureColumn(db, 'auto_approve_rules', 'owner_user_id', 'TEXT');
  ensureColumn(db, 'webhooks', 'owner_user_id', 'TEXT');
  ensureColumn(db, 'webhooks', 'headers_json', "TEXT NOT NULL DEFAULT '{}'");
  try {
    db.exec(
      `UPDATE webhooks
         SET owner_user_id = (SELECT owner_user_id FROM agents WHERE agents.id = webhooks.agent_id)
       WHERE owner_user_id IS NULL AND agent_id IS NOT NULL`,
    );
  } catch {
    // ignore if legacy table shape differs
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS canvas_annotations (
      id TEXT PRIMARY KEY,
      canvas_id TEXT NOT NULL REFERENCES canvases(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      x_pct REAL NOT NULL,
      y_pct REAL NOT NULL,
      selector TEXT NOT NULL DEFAULT '',
      comment TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
      created_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_canvas_annotations_canvas ON canvas_annotations(canvas_id, created_at_ms ASC);
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_quotas (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL DEFAULT 1,
      allowed_profile_ids_json TEXT,
      allowed_provider_ids_json TEXT,
      daily_spend_limit_usd REAL,
      monthly_spend_limit_usd REAL,
      daily_token_limit INTEGER,
      concurrency_limit INTEGER,
      media_rpm_limit INTEGER,
      updated_at_ms INTEGER NOT NULL
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_baselines (
      cache_key TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      static_digest TEXT NOT NULL,
      pinned_system_prompt TEXT NOT NULL,
      initial_runtime_digest TEXT NOT NULL,
      last_runtime_sections_json TEXT NOT NULL,
      last_runtime_digest TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_baselines_agent ON prompt_baselines(agent_id);
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS subagent_sessions (
      id TEXT PRIMARY KEY,
      parent_agent_id TEXT NOT NULL,
      conversation_agent_id TEXT NOT NULL,
      subagent_type TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      model TEXT,
      messages_json TEXT NOT NULL DEFAULT '[]',
      result TEXT,
      error TEXT,
      steps_completed INTEGER NOT NULL DEFAULT 0,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      worktree_path TEXT,
      worktree_branch TEXT,
      base_commit TEXT,
      background INTEGER NOT NULL DEFAULT 0,
      started_at_ms INTEGER NOT NULL,
      ended_at_ms INTEGER,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_subagent_sessions_parent ON subagent_sessions(parent_agent_id, started_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_subagent_sessions_conv ON subagent_sessions(conversation_agent_id, started_at_ms DESC);

    CREATE TABLE IF NOT EXISTS team_tasks (
      id TEXT PRIMARY KEY,
      conversation_agent_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claimed', 'done', 'blocked')),
      owner_id TEXT,
      depends_on_json TEXT NOT NULL DEFAULT '[]',
      result TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_team_tasks_conv ON team_tasks(conversation_agent_id, created_at_ms ASC);

    CREATE TABLE IF NOT EXISTS agent_plans (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'inactive' CHECK (status IN ('inactive', 'planning', 'awaiting_approval', 'approved', 'rejected')),
      title TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      feedback TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 1,
      updated_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_working_states (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      state_json TEXT NOT NULL DEFAULT '{}',
      updated_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_goals (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      objective TEXT NOT NULL,
      acceptance_criteria TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed', 'blocked')),
      mode TEXT NOT NULL DEFAULT 'same_session' CHECK (mode IN ('same_session', 'ralph_fresh')),
      rounds_completed INTEGER NOT NULL DEFAULT 0,
      max_rounds INTEGER NOT NULL DEFAULT 64,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      max_token_budget INTEGER,
      consecutive_no_progress INTEGER NOT NULL DEFAULT 0,
      consecutive_errors INTEGER NOT NULL DEFAULT 0,
      last_progress_fingerprint TEXT NOT NULL DEFAULT '',
      last_handoff TEXT NOT NULL DEFAULT '',
      block_code TEXT,
      block_reason TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memory_items (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL CHECK (scope IN ('agent', 'user')),
      owner_id TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'fact',
      status TEXT NOT NULL DEFAULT 'active',
      title TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      importance REAL NOT NULL DEFAULT 1.0,
      confidence REAL NOT NULL DEFAULT 1.0,
      pinned INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'manual',
      evidence_count INTEGER NOT NULL DEFAULT 1,
      superseded_by TEXT,
      valid_at_ms INTEGER,
      invalid_at_ms INTEGER,
      source_entry_ids_json TEXT NOT NULL DEFAULT '[]',
      content_hash TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      UNIQUE (scope, owner_id, content_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_memory_items_owner ON memory_items(scope, owner_id, updated_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_items_dedup ON memory_items(scope, owner_id, content_hash);

    CREATE TABLE IF NOT EXISTS memory_extraction_cursors (
      agent_id TEXT PRIMARY KEY,
      last_extracted_seq INTEGER NOT NULL DEFAULT 0,
      last_extracted_at_ms INTEGER NOT NULL DEFAULT 0,
      last_dream_at_ms INTEGER NOT NULL DEFAULT 0,
      items_since_dream INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      updated_at_ms INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS turn_file_snapshots (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      existed INTEGER NOT NULL,
      workspace_only INTEGER NOT NULL DEFAULT 0,
      before_content_b64 TEXT,
      before_sha256 TEXT,
      after_sha256 TEXT,
      created_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_turn_file_snapshots_agent_req ON turn_file_snapshots(agent_id, request_id, created_at_ms);

    CREATE TABLE IF NOT EXISTS mcp_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      client_kind TEXT NOT NULL DEFAULT 'generic',
      token_prefix TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      scopes_json TEXT NOT NULL DEFAULT '["read","handoff","memory","library","notify","write","tasks"]',
      allowed_agent_ids_json TEXT,
      last_used_at_ms INTEGER,
      expires_at_ms INTEGER,
      revoked_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_tokens_user ON mcp_tokens(user_id, created_at_ms DESC);

    CREATE TABLE IF NOT EXISTS mcp_handoffs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      agent_name TEXT NOT NULL DEFAULT '',
      entry_id TEXT,
      target_tool TEXT NOT NULL DEFAULT 'any',
      title TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      prompt TEXT NOT NULL,
      context_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','completed','cancelled')),
      claimed_by TEXT,
      external_session_id TEXT,
      result_summary TEXT,
      result_json TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_handoffs_user ON mcp_handoffs(user_id, created_at_ms DESC);

    CREATE TABLE IF NOT EXISTS mcp_user_questions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      agent_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      handoff_id TEXT,
      client_name TEXT NOT NULL DEFAULT '',
      question TEXT NOT NULL,
      options_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','answered','dismissed','expired')),
      answer_json TEXT,
      created_at_ms INTEGER NOT NULL,
      answered_at_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_user_questions_entry ON mcp_user_questions(entry_id);
    CREATE INDEX IF NOT EXISTS idx_mcp_user_questions_user ON mcp_user_questions(user_id, created_at_ms DESC);
  `);
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_items_fts USING fts5(
        item_id UNINDEXED,
        scope UNINDEXED,
        owner_id UNINDEXED,
        title,
        content,
        tags
      );
    `);
  } catch {
    // FTS5 unavailable in this SQLite build; HybridMemoryEngine falls back to bigram+substring scoring.
  }
  ensureColumn(db, 'turn_file_snapshots', 'workspace_only', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'memory_items', 'category', "TEXT NOT NULL DEFAULT 'fact'");
  ensureColumn(db, 'memory_items', 'status', "TEXT NOT NULL DEFAULT 'active'");
  ensureColumn(db, 'memory_items', 'confidence', 'REAL NOT NULL DEFAULT 1.0');
  ensureColumn(db, 'memory_items', 'evidence_count', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'memory_items', 'superseded_by', 'TEXT');
  ensureColumn(db, 'memory_items', 'valid_at_ms', 'INTEGER');
  ensureColumn(db, 'memory_items', 'invalid_at_ms', 'INTEGER');
  ensureColumn(db, 'memory_items', 'source_entry_ids_json', "TEXT NOT NULL DEFAULT '[]'");
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_memory_items_status ON memory_items(scope, owner_id, status, updated_at_ms DESC)');
  } catch {
    // non-fatal
  }
  return db;
}
