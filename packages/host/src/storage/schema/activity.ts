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
  WHERE kind = 'approval-needed' AND status != 'resolved';`;
