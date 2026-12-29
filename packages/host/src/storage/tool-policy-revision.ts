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

// Track the actual rows that drive tool visibility. This includes direct SQL
// writers (e.g. an MCP 401), without flushing every time a message is appended.
// TEMP objects are per connection, roll back with their writes and never change
// the on-disk schema. data_version covers commits from other connections.
export function observeToolPolicyRevision(db: Database.Database): () => string {
  const policyTables = [
    'users', 'agents', 'group_members', 'proactive_configs', 'host_settings',
    'bot_tool_permissions', 'model_config', 'model_oauth_accounts', 'skills',
    'skill_revisions', 'connectors', 'connector_accounts', 'plugins', 'boxes',
  ];
  // updateAgentFields writes the entire record, even for progress heartbeats.
  const agentFields = [
    'id', 'owner_user_id', 'is_group', 'role', 'name', 'title', 'description',
    'instructions', 'execution_mode', 'voice_json',
  ];
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS tool_policy_revision (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO tool_policy_revision VALUES (1, 0);
  `);
  for (const table of policyTables) {
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      const when = table === 'agents' && op === 'UPDATE'
        ? 'WHEN ' + agentFields.map((field) => `OLD.${field} IS NOT NEW.${field}`).join(' OR ')
        : '';
      db.exec(`
        CREATE TEMP TRIGGER IF NOT EXISTS tool_policy_${table}_${op}
        AFTER ${op} ON main.${table} ${when}
        BEGIN UPDATE tool_policy_revision SET revision = revision + 1; END;
      `);
    }
  }
  const version = db.prepare('SELECT revision, data_version FROM temp.tool_policy_revision, pragma_data_version').raw();
  return () => (version.get() as number[]).join(':');
}
