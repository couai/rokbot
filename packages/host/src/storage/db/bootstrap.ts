import type { ModelRoutingConfig } from '@rokbot/protocol';
import { DEFAULT_HOST_SETTINGS } from '../db-helpers.js';
import type { JsonScopes, SqliteStore } from '../repos/context.js';

export function ensureR14SchemaAndIndexes(store: SqliteStore): void {
  try {
    const cols = store.db.prepare('PRAGMA table_info(webhooks)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'direction')) {
      store.db.exec("ALTER TABLE webhooks ADD COLUMN direction TEXT NOT NULL DEFAULT 'both'");
    }
    if (!cols.some((c) => c.name === 'events_json')) {
      store.db.exec('ALTER TABLE webhooks ADD COLUMN events_json TEXT NOT NULL DEFAULT \'["*"]\'');
    }
  } catch {
    // ignore for schema compatibility
  }

  try {
    const compCols = store.db.prepare('PRAGMA table_info(registered_computers)').all() as { name: string }[];
    const compColNames = new Set(compCols.map((c) => c.name));
    const compAdditions: Array<[string, string]> = [
      ['app_version', 'ALTER TABLE registered_computers ADD COLUMN app_version TEXT'],
      ['update_channel', 'ALTER TABLE registered_computers ADD COLUMN update_channel TEXT'],
      ['update_state', "ALTER TABLE registered_computers ADD COLUMN update_state TEXT NOT NULL DEFAULT 'idle'"],
      ['update_progress', 'ALTER TABLE registered_computers ADD COLUMN update_progress INTEGER NOT NULL DEFAULT 0'],
      ['latest_version', 'ALTER TABLE registered_computers ADD COLUMN latest_version TEXT'],
      ['update_error', 'ALTER TABLE registered_computers ADD COLUMN update_error TEXT'],
      ['update_updated_at_ms', 'ALTER TABLE registered_computers ADD COLUMN update_updated_at_ms INTEGER'],
    ];
    for (const [col, ddl] of compAdditions) {
      if (!compColNames.has(col)) store.db.exec(ddl);
    }
  } catch {
    // ignore for schema compatibility
  }

  try {
    store.db.exec('UPDATE trays SET dismissed = 0 WHERE dismissed IS NULL');
  } catch {
    // ignore if table/column unavailable
  }

  try {
    const idxCols = store.db.prepare('PRAGMA index_info(idx_trays_user_active)').all() as { name?: string }[];
    if (idxCols.length > 0 && !idxCols.some((c) => c.name === 'dismissed')) {
      store.db.exec('DROP INDEX IF EXISTS idx_trays_user_active');
    }
  } catch {
    // ignore for schema compatibility
  }

  const indexStatements = [
    'CREATE INDEX IF NOT EXISTS idx_webhooks_agent_enabled ON webhooks(agent_id, enabled)',
    'CREATE INDEX IF NOT EXISTS idx_webhooks_automation ON webhooks(automation_id)',
    'CREATE INDEX IF NOT EXISTS idx_plugins_enabled ON plugins(enabled)',
    'CREATE INDEX IF NOT EXISTS idx_transcript_agent_ts ON transcript_entries(agent_id, timestamp_ms)',
    'CREATE INDEX IF NOT EXISTS idx_transcript_agent_branched_kind_seq ON transcript_entries(agent_id, branched, kind, seq DESC)',
    "CREATE INDEX IF NOT EXISTS idx_transcript_context_compaction_agent ON transcript_entries(agent_id) WHERE kind = 'context-compaction'",
    "CREATE INDEX IF NOT EXISTS idx_transcript_agent_reply_to ON transcript_entries(agent_id, reply_to) WHERE reply_to IS NOT NULL AND reply_to != ''",
    'CREATE INDEX IF NOT EXISTS idx_agents_owner ON agents(owner_user_id)',
    'CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id)',
    'CREATE INDEX IF NOT EXISTS idx_admin_sessions_user ON admin_sessions(user_id)',
    'CREATE INDEX IF NOT EXISTS idx_activity_inbox_user_status_created ON activity_inbox(user_id, status, created_at_ms DESC)',
    'CREATE INDEX IF NOT EXISTS idx_activity_inbox_user_agent_kind_status ON activity_inbox(user_id, agent_id, kind, status)',
    "CREATE INDEX IF NOT EXISTS idx_activity_inbox_unresolved_approvals ON activity_inbox(agent_id, created_at_ms) WHERE kind = 'approval-needed' AND status != 'resolved'",
    'CREATE INDEX IF NOT EXISTS idx_trays_user_active ON trays(user_id, dismissed, created_at_ms DESC)',
    'CREATE INDEX IF NOT EXISTS idx_trays_resource ON trays(user_id, category, resource_id)',
    'CREATE INDEX IF NOT EXISTS idx_attachments_agent_created ON attachments(agent_id, created_at_ms DESC)',
    "CREATE INDEX IF NOT EXISTS idx_automation_runs_running ON automation_runs(started_at_ms) WHERE status = 'running'",
    "CREATE INDEX IF NOT EXISTS idx_approvals_pending_agent ON approvals(agent_id, expires_at_ms) WHERE status = 'pending'",
    "CREATE INDEX IF NOT EXISTS idx_approvals_pending_created ON approvals(created_at_ms ASC) WHERE status = 'pending'",
    'CREATE INDEX IF NOT EXISTS idx_approvals_agent_status ON approvals(agent_id, status, created_at_ms DESC)',
    'CREATE INDEX IF NOT EXISTS idx_approvals_agent_entry ON approvals(agent_id, entry_id)',
    'CREATE INDEX IF NOT EXISTS idx_send_nonces_created ON send_nonces(created_at_ms)',
    'CREATE INDEX IF NOT EXISTS idx_admin_sessions_exp ON admin_sessions(expires_at_ms)',
    'CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_received ON webhook_deliveries(received_at_ms)',
    'CREATE INDEX IF NOT EXISTS idx_acp_runs_started ON acp_runs(started_at_ms)',
    "CREATE INDEX IF NOT EXISTS idx_automation_runs_done_started ON automation_runs(started_at_ms) WHERE status != 'running'",
    "CREATE INDEX IF NOT EXISTS idx_approvals_resolved ON approvals(COALESCE(resolved_at_ms, expires_at_ms, created_at_ms)) WHERE status != 'pending'",
    'CREATE INDEX IF NOT EXISTS idx_turn_file_snapshots_created ON turn_file_snapshots(created_at_ms)',
  ];
  for (const ddl of indexStatements) {
    try {
      store.db.exec(ddl);
    } catch {
      // table/column may not exist in older or partial schemas
    }
  }
}

export function seedDefaults(store: SqliteStore & JsonScopes): void {
  const now = Date.now();
  const existingSettings = store.db.prepare('SELECT scope FROM host_settings WHERE scope = ?').get('global');
  if (!existingSettings) {
    store.db
      .prepare('INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?)')
      .run('global', JSON.stringify(DEFAULT_HOST_SETTINGS), now);
  }

  const existingModel = store.db.prepare('SELECT id FROM model_config WHERE id = 1').get();
  if (!existingModel) {
    const defaultModelCfg: ModelRoutingConfig = {
      version: 1,
      providers: [
        {
          id: 'prov-demo',
          name: 'Built-in Demo Provider',
          apiFormat: 'openai',
          baseUrl: 'demo://local',
        },
      ],
      profiles: [
        {
          id: 'prof-demo',
          name: 'Demo Model',
          providerId: 'prov-demo',
          model: 'rokbot-demo-1',
          efforts: ['default', 'low', 'medium', 'high'],
          contextWindowTokens: 128_000,
          summaryThresholdTokens: 96_000,
        },
      ],
      defaultRoute: {
        profileId: 'prof-demo',
        effort: 'default',
        fallbacks: [],
      },
      botRoutes: {},
      botVoiceRoutes: {},
      scenarioRoutes: {},
    };
    store.db
      .prepare(
        'INSERT INTO model_config (id, config_json, revision, reload_status, updated_at_iso) VALUES (1, ?, 1, ?, ?)',
      )
      .run(JSON.stringify(defaultModelCfg), 'ok', new Date(now).toISOString());
  }

  const existingSuggestions = store.db.prepare('SELECT scope FROM host_settings WHERE scope = ?').get('suggestions');
  if (!existingSuggestions) {
    store.db
      .prepare('INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?)')
      .run(
        'suggestions',
        JSON.stringify({
          enabled: true,
          aiEnabled: true,
          completionEnabled: true,
          learningEnabled: true,
          localCompletionEnabled: true,
          quickPhrases: [
            { id: 'qp-1', text: 'Summarize our status' },
            { id: 'qp-2', text: 'Run checks and report' },
          ],
          updatedAt: new Date(now).toISOString(),
        }),
        now,
      );
  }

  const existingComputerControl = store.getJsonScope<{ enabled?: boolean }>('computer_control', {});
  if (typeof existingComputerControl?.enabled !== 'boolean') {
    const legacyCua = store.db.prepare('SELECT enabled FROM plugins WHERE id = ?').get('cua-driver') as
      | { enabled: number }
      | undefined;
    store.setJsonScope('computer_control', {
      enabled: legacyCua ? Boolean(legacyCua.enabled) : true,
    });
  }
}
