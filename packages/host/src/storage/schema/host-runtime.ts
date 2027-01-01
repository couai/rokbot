export const COMPUTERS_SQL = `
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
);`;

export const HOST_EXECUTION_SQL = `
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
CREATE INDEX IF NOT EXISTS idx_approvals_pending_created ON approvals(created_at_ms ASC)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_approvals_agent_status ON approvals(agent_id, status, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_approvals_agent_entry ON approvals(agent_id, entry_id);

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
CREATE INDEX IF NOT EXISTS idx_voice_calls_agent ON voice_calls(agent_id, started_at_ms);`;

export const PLUGINS_MEMORY_AND_VAULT_SQL = `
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

CREATE TABLE IF NOT EXISTS plugin_state (
  plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'user',
  agent_id TEXT NOT NULL DEFAULT '',
  state_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  byte_size INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, owner_user_id, scope, agent_id, state_key)
);

CREATE INDEX IF NOT EXISTS idx_plugin_state_lookup
  ON plugin_state(plugin_id, owner_user_id, scope, agent_id, updated_at_ms DESC);`;
