import type Database from 'better-sqlite3';

// Reuse the statements, never the authorization result. A primed listing needs
// only the caller's role and, for implicit callers, the bot owner's ID.
export function prepareToolCallerLookup(db: Database.Database) {
  const owner = db.prepare<[string], string>('SELECT owner_user_id FROM agents WHERE id = ?').pluck();
  const role = db.prepare<[string], string>('SELECT role FROM users WHERE id = ?').pluck();
  return (agentId: string, userId?: string) => {
    const targetUserId = userId ?? owner.get(agentId);
    const targetRole = targetUserId && role.get(targetUserId) === 'admin' ? 'admin' : 'member';
    return { targetUserId, targetRole } as const;
  };
}

const policyRevisionObservers = new WeakMap<Database.Database, () => string>();

const RUNTIME_HOST_SETTINGS_SCOPES_SQL = (col: string) =>
  `${col} NOT IN ('pending_work_ledger', 'box_fork_origins') AND ${col} NOT LIKE 'harmony:runs:%' AND ${col} NOT LIKE 'draft:%'`;

// Track the actual rows that drive tool visibility. This includes direct SQL
// writers (e.g. an MCP 401), without flushing every time a message is appended.
// TEMP objects are per connection, roll back with their writes and never change
// the on-disk schema. data_version covers commits from other connections.
export function observeToolPolicyRevision(db: Database.Database): () => string {
  const cached = policyRevisionObservers.get(db);
  if (cached) return cached;

  const policyTables = [
    'users', 'agents', 'group_members', 'proactive_configs', 'host_settings',
    'bot_tool_permissions', 'diagnostic_grants', 'model_config', 'model_oauth_accounts', 'skills',
    'skill_revisions', 'connectors', 'connector_accounts', 'plugins', 'boxes',
    'agent_goals', 'agent_plans',
  ];
  // updateAgentFields writes the entire record, even for progress heartbeats.
  const agentFields = [
    'id', 'owner_user_id', 'is_group', 'role', 'name', 'title', 'description',
    'instructions', 'voice_json',
  ];
  // Periodic health checks update last_checked_at_ms/last_error/updated_at_ms;
  // only policy/listing-relevant columns should bust ToolLookupCache.
  const connectorFields = [
    'id', 'catalog_id', 'name', 'kind', 'category', 'enabled', 'config_json',
    'tools_json', 'status', 'owner_user_id', 'shared_with_members',
  ];
  const ddl = [
    'CREATE TEMP TABLE IF NOT EXISTS tool_policy_revision (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);',
    'INSERT OR IGNORE INTO tool_policy_revision VALUES (1, 0);',
  ];
  for (const table of policyTables) {
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      let when = '';
      if (op === 'UPDATE') {
        if (table === 'agents') {
          when = 'WHEN ' + agentFields.map((field) => `OLD.${field} IS NOT NEW.${field}`).join(' OR ');
        } else if (table === 'connectors') {
          when = 'WHEN ' + connectorFields.map((field) => `OLD.${field} IS NOT NEW.${field}`).join(' OR ');
        } else if (table === 'host_settings') {
          when = `WHEN (${RUNTIME_HOST_SETTINGS_SCOPES_SQL('NEW.scope')}) OR (${RUNTIME_HOST_SETTINGS_SCOPES_SQL('OLD.scope')})`;
        }
      } else if (table === 'host_settings') {
        const col = op === 'DELETE' ? 'OLD.scope' : 'NEW.scope';
        when = `WHEN ${RUNTIME_HOST_SETTINGS_SCOPES_SQL(col)}`;
      }
      ddl.push(
        `CREATE TEMP TRIGGER IF NOT EXISTS tool_policy_${table}_${op}` +
          ` AFTER ${op} ON main.${table} ${when}` +
          ` BEGIN UPDATE tool_policy_revision SET revision = revision + 1; END;`,
      );
    }
  }
  db.exec(ddl.join('\n'));
  const version = db.prepare('SELECT revision, data_version FROM temp.tool_policy_revision, pragma_data_version').raw();
  const reader = () => (version.get() as number[]).join(':');
  policyRevisionObservers.set(db, reader);
  return reader;
}
