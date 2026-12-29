export const MODELS_AND_USAGE_SQL = `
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
CREATE INDEX IF NOT EXISTS idx_usage_user_created ON usage_ledger(user_id, created_at_ms);`;
