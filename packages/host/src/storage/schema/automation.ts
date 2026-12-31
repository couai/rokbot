export const AUTOMATION_AND_CONNECTORS_SQL = `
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
  unattended_policy TEXT NOT NULL DEFAULT 'ask',
  extra_allowed_tools_json TEXT NOT NULL DEFAULT '[]',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automations_enabled_next_run ON automations(enabled, next_run_at_ms);
CREATE INDEX IF NOT EXISTS idx_automations_agent_created ON automations(agent_id, created_at_ms);

CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  published_by_user_id TEXT,
  published INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  eval_json TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skills_agent_updated ON skills(agent_id, updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_skills_published ON skills(published);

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
CREATE INDEX IF NOT EXISTS idx_token_usage_events_provider_created ON token_usage_events(provider_id, created_at_ms);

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
CREATE INDEX IF NOT EXISTS idx_auto_approve_audit_agent_time ON auto_approve_audit(agent_id, decided_at_ms DESC);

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
);`;

export const REVIEWS_AND_RUNS_SQL = `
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
CREATE INDEX IF NOT EXISTS idx_skill_reviews_skill_status ON skill_reviews(skill_id, status);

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

CREATE INDEX IF NOT EXISTS idx_automation_runs_auto ON automation_runs(automation_id, started_at_ms DESC);`;
