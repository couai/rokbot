import type Database from 'better-sqlite3';

export function createSupplementalTables(db: Database.Database): void {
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
      initial_runtime_sections_json TEXT,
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

    CREATE TABLE IF NOT EXISTS acp_runs (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      conversation_agent_id TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      session_id TEXT,
      cwd TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      mode TEXT,
      model TEXT,
      stop_reason TEXT,
      result_text TEXT,
      thought_text TEXT,
      plan_json TEXT,
      tool_calls_json TEXT NOT NULL DEFAULT '[]',
      usage_json TEXT,
      error TEXT,
      started_at_ms INTEGER NOT NULL,
      ended_at_ms INTEGER,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_acp_runs_agent ON acp_runs(agent_id, started_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_acp_runs_conv ON acp_runs(conversation_agent_id, started_at_ms DESC);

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

    CREATE TABLE IF NOT EXISTS memory_pending_forgets (
      dedup_key TEXT PRIMARY KEY,
      provider_key TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('agent', 'user')),
      agent_id TEXT NOT NULL DEFAULT '',
      user_id TEXT NOT NULL DEFAULT '',
      item_id TEXT,
      content TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 8,
      next_attempt_at_ms INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_pending_forgets_due
      ON memory_pending_forgets(provider_key, next_attempt_at_ms ASC, created_at_ms ASC);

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
}
