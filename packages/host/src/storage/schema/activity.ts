export const WEBHOOKS_AND_NOTIFICATIONS_SQL = `
CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  automation_id TEXT,
  name TEXT NOT NULL,
  target_url TEXT NOT NULL DEFAULT '',
  secret TEXT NOT NULL,
  inbound_token_header TEXT,
  inbound_signature_header TEXT,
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
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at_ms);`;

export const SUGGESTIONS_AND_TRAYS_SQL = `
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
  category TEXT NOT NULL DEFAULT 'system',
  severity TEXT NOT NULL DEFAULT 'warning',
  resource_id TEXT,
  action_label TEXT,
  deep_link TEXT,
  dismissed INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);`;

export const AUDIT_AND_INBOX_SQL = `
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
CREATE INDEX IF NOT EXISTS idx_activity_inbox_unresolved_approvals ON activity_inbox(agent_id, created_at_ms)
  WHERE kind = 'approval-needed' AND status != 'resolved';

CREATE TABLE IF NOT EXISTS diagnostic_grants (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL,
  preset TEXT NOT NULL DEFAULT 'usage_readonly',
  scopes_json TEXT NOT NULL DEFAULT '[]',
  allowed_scenarios_json TEXT,
  allow_cross_scenario INTEGER NOT NULL DEFAULT 0,
  granted_by_user_id TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  expires_at_ms INTEGER,
  revoked_at_ms INTEGER,
  revoked_by_user_id TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_diagnostic_grants_agent ON diagnostic_grants(agent_id, revoked_at_ms, expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_diagnostic_grants_updated ON diagnostic_grants(updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS turn_diagnostics (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  scenario TEXT,
  step_index INTEGER NOT NULL DEFAULT 0,
  provider_id TEXT,
  profile_id TEXT,
  model TEXT,
  api_format TEXT,
  status TEXT NOT NULL DEFAULT 'ok',
  error_category TEXT,
  prompt_assembly_ms INTEGER,
  first_event_ms INTEGER,
  first_event_kind TEXT,
  first_visible_text_ms INTEGER,
  ttft_ms INTEGER,
  reasoning_ms INTEGER,
  generation_ms INTEGER,
  tool_execution_ms INTEGER,
  total_duration_ms INTEGER,
  retry_count INTEGER NOT NULL DEFAULT 0,
  failover_count INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER,
  output_tokens INTEGER,
  reasoning_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  cache_reported INTEGER,
  cache_read_reported INTEGER,
  cache_write_reported INTEGER,
  cache_hit_rate REAL,
  prefix_status TEXT,
  block_fingerprints_json TEXT NOT NULL DEFAULT '{}',
  changed_blocks_json TEXT NOT NULL DEFAULT '[]',
  attribution_facts_json TEXT NOT NULL DEFAULT '{}',
  attribution_hypotheses_json TEXT NOT NULL DEFAULT '[]',
  host_version TEXT,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_turn_diag_agent_user_created ON turn_diagnostics(agent_id, user_id, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_turn_diag_agent_scenario_created ON turn_diagnostics(agent_id, scenario, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_turn_diag_turn ON turn_diagnostics(turn_id, step_index);

CREATE TABLE IF NOT EXISTS diagnostic_bench_runs (
  id TEXT PRIMARY KEY,
  suite TEXT NOT NULL DEFAULT 'production',
  scenario TEXT NOT NULL,
  context_tier TEXT NOT NULL,
  context_tokens INTEGER NOT NULL DEFAULT 0,
  model TEXT NOT NULL,
  provider_id TEXT NOT NULL DEFAULT '',
  host_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok',
  sample_count INTEGER NOT NULL DEFAULT 0,
  first_event_p50_ms INTEGER,
  first_event_p95_ms INTEGER,
  first_visible_p50_ms INTEGER,
  first_visible_p95_ms INTEGER,
  ttft_p50_ms INTEGER,
  ttft_p95_ms INTEGER,
  total_p50_ms INTEGER,
  total_p95_ms INTEGER,
  cache_hit_rate REAL,
  cache_reporting_coverage REAL,
  stages_json TEXT NOT NULL DEFAULT '{}',
  waterfall_json TEXT NOT NULL DEFAULT '[]',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_diag_bench_scenario_created ON diagnostic_bench_runs(scenario, context_tier, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS diagnostic_error_events (
  id TEXT PRIMARY KEY,
  agent_id TEXT,
  user_id TEXT,
  scenario TEXT,
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  layer TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warning',
  code TEXT,
  retryable INTEGER NOT NULL DEFAULT 0,
  signature TEXT NOT NULL DEFAULT '',
  latency_ms INTEGER,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_diag_err_source_created ON diagnostic_error_events(source, source_id, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_diag_err_user_agent ON diagnostic_error_events(user_id, agent_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS diagnostic_plugin_stats (
  source_key TEXT PRIMARY KEY,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  total_calls INTEGER NOT NULL DEFAULT 0,
  success_calls INTEGER NOT NULL DEFAULT 0,
  error_calls INTEGER NOT NULL DEFAULT 0,
  timeout_calls INTEGER NOT NULL DEFAULT 0,
  auth_error_calls INTEGER NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_latency_ms INTEGER,
  avg_latency_ms INTEGER,
  last_success_at_ms INTEGER,
  last_error_at_ms INTEGER,
  last_error_layer TEXT,
  last_error_summary TEXT,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS diagnostic_alerts (
  id TEXT PRIMARY KEY,
  dedup_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'firing',
  severity TEXT NOT NULL DEFAULT 'warning',
  agent_id TEXT,
  user_id TEXT,
  scenario TEXT,
  source_id TEXT,
  layer TEXT,
  sample_count INTEGER NOT NULL DEFAULT 0,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  latest_value REAL,
  threshold_value REAL,
  cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  recovery_reason TEXT,
  first_triggered_at_ms INTEGER NOT NULL,
  last_observed_at_ms INTEGER NOT NULL,
  resolved_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_diag_alerts_dedup ON diagnostic_alerts(dedup_key, status, last_observed_at_ms DESC);

CREATE TABLE IF NOT EXISTS diagnostic_reports (
  id TEXT PRIMARY KEY,
  report_type TEXT NOT NULL,
  period_key TEXT NOT NULL,
  host_version TEXT NOT NULL,
  baseline_version TEXT,
  agent_id TEXT,
  user_id TEXT,
  scenario TEXT,
  summary_json TEXT NOT NULL DEFAULT '{}',
  report_md TEXT NOT NULL DEFAULT '',
  outbound_policy TEXT NOT NULL DEFAULT 'disabled_by_default',
  outbound_dispatched INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_diag_reports_created ON diagnostic_reports(created_at_ms DESC);`;
