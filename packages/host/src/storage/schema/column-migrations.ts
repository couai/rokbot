import type Database from 'better-sqlite3';

function ensureColumn(db: Database.Database, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

export function migrateLegacyColumns(db: Database.Database): void {
  ensureColumn(db, 'agents', 'avatar_style', "TEXT NOT NULL DEFAULT 'orb'");
  ensureColumn(db, 'agents', 'instructions', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'agents', 'execution_mode', "TEXT NOT NULL DEFAULT 'inherit'");
  ensureColumn(db, 'agents', 'current_topic_epoch', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'transcript_entries', 'topic_epoch', 'INTEGER NOT NULL DEFAULT 0');
  try {
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_transcript_agent_epoch_branched_seq ON transcript_entries(agent_id, topic_epoch, branched, seq DESC)',
    );
  } catch {
    // non-fatal
  }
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
  ensureColumn(db, 'automations', 'unattended_policy', "TEXT NOT NULL DEFAULT 'ask'");
  ensureColumn(db, 'automations', 'extra_allowed_tools_json', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'automations', 'plugin_id', 'TEXT');
  ensureColumn(db, 'automations', 'plugin_payload_json', 'TEXT');
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_automations_plugin ON automations(plugin_id)');
  } catch {
    // non-fatal
  }
  ensureColumn(db, 'skills', 'description', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'skills', 'version', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'skills', 'author_type', "TEXT NOT NULL DEFAULT 'user'");
  ensureColumn(db, 'skills', 'turn_id', 'TEXT');
  ensureColumn(db, 'skills', 'status', "TEXT NOT NULL DEFAULT 'active'");
  ensureColumn(db, 'skills', 'eval_json', 'TEXT');
  ensureColumn(db, 'trays', 'category', "TEXT NOT NULL DEFAULT 'system'");
  ensureColumn(db, 'trays', 'severity', "TEXT NOT NULL DEFAULT 'warning'");
  ensureColumn(db, 'trays', 'resource_id', 'TEXT');
  ensureColumn(db, 'trays', 'action_label', 'TEXT');
  ensureColumn(db, 'trays', 'deep_link', 'TEXT');
  ensureColumn(db, 'trays', 'dismissed', 'INTEGER NOT NULL DEFAULT 0');
  try {
    const idxCols = db.prepare('PRAGMA index_info(idx_trays_user_active)').all() as { name?: string }[];
    if (idxCols.length > 0 && !idxCols.some((c) => c.name === 'dismissed')) {
      db.exec('DROP INDEX IF EXISTS idx_trays_user_active');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_trays_user_active ON trays(user_id, dismissed, created_at_ms DESC)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_trays_resource ON trays(user_id, category, resource_id)');
  } catch {
    // non-fatal
  }
  ensureColumn(db, 'voice_calls', 'transferred_from_agent_id', 'TEXT');
  ensureColumn(db, 'voice_calls', 'transferred_to_agent_id', 'TEXT');
  ensureColumn(db, 'voice_calls', 'updated_at_ms', 'INTEGER');
  ensureColumn(db, 'canvases', 'version', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'canvases', 'published_at_ms', 'INTEGER');
  ensureColumn(db, 'canvases', 'source_tsx', 'TEXT');
  ensureColumn(db, 'token_usage_events', 'ttft_ms', 'INTEGER');
  ensureColumn(db, 'token_usage_events', 'generation_ms', 'INTEGER');
  ensureColumn(db, 'token_usage_events', 'subagent_id', 'TEXT');
  ensureColumn(db, 'token_usage_events', 'scenario', 'TEXT');
  ensureColumn(db, 'usage_ledger', 'ttft_ms', 'INTEGER');
  ensureColumn(db, 'usage_ledger', 'generation_ms', 'INTEGER');
  ensureColumn(db, 'usage_ledger', 'subagent_id', 'TEXT');
  ensureColumn(db, 'usage_ledger', 'scenario', 'TEXT');
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_token_usage_events_subagent ON token_usage_events(agent_id, subagent_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_token_usage_events_agent_user_scenario ON token_usage_events(agent_id, user_id, scenario, created_at_ms DESC)');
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
  ensureColumn(db, 'webhooks', 'inbound_token_header', 'TEXT');
  ensureColumn(db, 'webhooks', 'inbound_signature_header', 'TEXT');
  ensureColumn(db, 'webhooks', 'plugin_id', 'TEXT');
  ensureColumn(db, 'webhooks', 'plugin_event', 'TEXT');
  ensureColumn(db, 'registered_computers', 'plugin_tools_json', "TEXT NOT NULL DEFAULT '[]'");
  try {
    ensureColumn(db, 'turn_diagnostics', 'cache_read_reported', 'INTEGER');
    ensureColumn(db, 'turn_diagnostics', 'cache_write_reported', 'INTEGER');
  } catch {
    // non-fatal if turn_diagnostics not yet created
  }
  try {
    db.exec(
      `UPDATE webhooks
         SET owner_user_id = (SELECT owner_user_id FROM agents WHERE agents.id = webhooks.agent_id)
       WHERE owner_user_id IS NULL AND agent_id IS NOT NULL`,
    );
  } catch {
    // ignore if legacy table shape differs
  }
}

export function migrateSnapshotAndMemoryColumns(db: Database.Database): void {
  ensureColumn(db, 'prompt_baselines', 'initial_runtime_sections_json', 'TEXT');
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
    db.exec('DROP INDEX IF EXISTS idx_memory_items_status');
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_memory_items_status_pinned ON memory_items(scope, owner_id, status, pinned DESC, updated_at_ms DESC)',
    );
  } catch {
    // non-fatal
  }
}
