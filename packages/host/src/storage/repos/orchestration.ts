import { uuid } from '../../util/ids.js';
import type { SubagentSessionRow, TeamTaskRow, TurnFileSnapshotRow } from '../db-types.js';
import { safeJsonParse } from '../db-helpers.js';
import type { BoundOperation, SqliteStore } from './context.js';

interface OrchestrationStore extends SqliteStore {
  getSubagentSession: BoundOperation<typeof getSubagentSession>;
}

function mapSubagentSessionRow(self: OrchestrationStore, r: Record<string, unknown>): SubagentSessionRow {
  return {
    id: String(r.id),
    parentAgentId: String(r.parent_agent_id),
    conversationAgentId: String(r.conversation_agent_id),
    subagentType: String(r.subagent_type),
    prompt: String(r.prompt),
    status: String(r.status),
    ...(r.model ? { model: String(r.model) } : {}),
    messagesJson: String(r.messages_json ?? '[]'),
    ...(r.result !== null && r.result !== undefined ? { result: String(r.result) } : {}),
    ...(r.error !== null && r.error !== undefined ? { error: String(r.error) } : {}),
    stepsCompleted: Number(r.steps_completed ?? 0),
    tokensUsed: Number(r.tokens_used ?? 0),
    ...(r.worktree_path ? { worktreePath: String(r.worktree_path) } : {}),
    ...(r.worktree_branch ? { worktreeBranch: String(r.worktree_branch) } : {}),
    ...(r.base_commit ? { baseCommit: String(r.base_commit) } : {}),
    background: Boolean(r.background),
    startedAtMs: Number(r.started_at_ms ?? 0),
    ...(r.ended_at_ms !== null && r.ended_at_ms !== undefined ? { endedAtMs: Number(r.ended_at_ms) } : {}),
    updatedAtMs: Number(r.updated_at_ms ?? 0),
  };
}

export function upsertSubagentSession(
  self: OrchestrationStore,
  row: Omit<SubagentSessionRow, 'updatedAtMs'> & { updatedAtMs?: number; clearWorktree?: boolean },
): SubagentSessionRow {
  const now = row.updatedAtMs ?? Date.now();
  const clearWorktree = row.clearWorktree === true ? 1 : 0;
  self.db
    .prepare(
      `INSERT INTO subagent_sessions (
        id, parent_agent_id, conversation_agent_id, subagent_type, prompt, status, model,
        messages_json, result, error, steps_completed, tokens_used,
        worktree_path, worktree_branch, base_commit, background,
        started_at_ms, ended_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        model = COALESCE(excluded.model, subagent_sessions.model),
        messages_json = excluded.messages_json,
        result = excluded.result,
        error = excluded.error,
        steps_completed = excluded.steps_completed,
        tokens_used = excluded.tokens_used,
        worktree_path = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(excluded.worktree_path, subagent_sessions.worktree_path) END,
        worktree_branch = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(excluded.worktree_branch, subagent_sessions.worktree_branch) END,
        base_commit = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(excluded.base_commit, subagent_sessions.base_commit) END,
        ended_at_ms = excluded.ended_at_ms,
        updated_at_ms = excluded.updated_at_ms`,
    )
    .run(
      row.id,
      row.parentAgentId,
      row.conversationAgentId,
      row.subagentType,
      row.prompt,
      row.status,
      row.model ?? null,
      row.messagesJson ?? '[]',
      row.result ?? null,
      row.error ?? null,
      row.stepsCompleted,
      row.tokensUsed,
      row.worktreePath ?? null,
      row.worktreeBranch ?? null,
      row.baseCommit ?? null,
      row.background ? 1 : 0,
      row.startedAtMs,
      row.endedAtMs ?? null,
      now,
      clearWorktree,
      clearWorktree,
      clearWorktree,
    );
  return self.getSubagentSession(row.id)!;
}

export function getSubagentSession(self: OrchestrationStore, id: string): SubagentSessionRow | null {
  const r = self.db.prepare('SELECT * FROM subagent_sessions WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return r ? mapSubagentSessionRow(self, r) : null;
}

export function listSubagentSessionsForParent(self: OrchestrationStore, parentAgentId: string, limit = 50): SubagentSessionRow[] {
  const rows = self.db
    .prepare('SELECT * FROM subagent_sessions WHERE parent_agent_id = ? ORDER BY started_at_ms DESC LIMIT ?')
    .all(parentAgentId, Math.max(1, Math.min(200, limit))) as Record<string, unknown>[];
  return rows.map((r) => mapSubagentSessionRow(self, r));
}

export function listSubagentSessionsForConversation(self: OrchestrationStore, conversationAgentId: string, limit = 50): SubagentSessionRow[] {
  const rows = self.db
    .prepare('SELECT * FROM subagent_sessions WHERE conversation_agent_id = ? ORDER BY started_at_ms DESC LIMIT ?')
    .all(conversationAgentId, Math.max(1, Math.min(200, limit))) as Record<string, unknown>[];
  return rows.map((r) => mapSubagentSessionRow(self, r));
}

export function deleteSubagentSession(self: OrchestrationStore, id: string): boolean {
  const res = self.db.prepare('DELETE FROM subagent_sessions WHERE id = ?').run(id);
  return res.changes > 0;
}

export interface PrunedSubagentWorktree {
  worktreePath: string;
  worktreeBranch?: string;
}

export function listSubagentWorktreesForAgents(
  self: OrchestrationStore,
  agentIds: string[],
): Array<PrunedSubagentWorktree & { parentAgentId: string; conversationAgentId: string }> {
  const unique = [...new Set(agentIds.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) return [];
  const placeholders = unique.map(() => '?').join(', ');
  const rows = self.db
    .prepare(
      `SELECT parent_agent_id, conversation_agent_id, worktree_path, worktree_branch
       FROM subagent_sessions
       WHERE (parent_agent_id IN (${placeholders}) OR conversation_agent_id IN (${placeholders}))
         AND worktree_path IS NOT NULL`,
    )
    .all(...unique, ...unique) as Array<{
    parent_agent_id: string;
    conversation_agent_id: string;
    worktree_path: string;
    worktree_branch: string | null;
  }>;
  return rows.map((r) => ({
    parentAgentId: r.parent_agent_id,
    conversationAgentId: r.conversation_agent_id,
    worktreePath: r.worktree_path,
    ...(r.worktree_branch ? { worktreeBranch: r.worktree_branch } : {}),
  }));
}

export function pruneOldSubagentSessionsWithWorktrees(
  self: OrchestrationStore,
  parentAgentId: string,
  keep = 50,
): { deleted: number; worktrees: PrunedSubagentWorktree[] } {
  return self.db.transaction(() => {
    const rows = self.db
      .prepare(
        `SELECT id, worktree_path, worktree_branch FROM subagent_sessions
         WHERE parent_agent_id = ? AND status != 'running'
         ORDER BY COALESCE(ended_at_ms, updated_at_ms) DESC
         LIMIT -1 OFFSET ?`,
      )
      .all(parentAgentId, Math.max(5, keep)) as Array<{
      id: string;
      worktree_path: string | null;
      worktree_branch: string | null;
    }>;
    if (rows.length === 0) return { deleted: 0, worktrees: [] };
    const worktrees: PrunedSubagentWorktree[] = [];
    const del = self.db.prepare('DELETE FROM subagent_sessions WHERE id = ?');
    for (const r of rows) {
      if (r.worktree_path) {
        worktrees.push({
          worktreePath: r.worktree_path,
          ...(r.worktree_branch ? { worktreeBranch: r.worktree_branch } : {}),
        });
      }
      del.run(r.id);
    }
    return { deleted: rows.length, worktrees };
  })();
}

export function pruneOldSubagentSessions(self: OrchestrationStore, parentAgentId: string, keep = 50): number {
  return pruneOldSubagentSessionsWithWorktrees(self, parentAgentId, keep).deleted;
}

function mapTeamTaskRow(self: OrchestrationStore, r: Record<string, unknown>): TeamTaskRow {
  return {
    id: String(r.id),
    conversationAgentId: String(r.conversation_agent_id),
    title: String(r.title),
    description: String(r.description ?? ''),
    status: String(r.status) as TeamTaskRow['status'],
    ownerId: r.owner_id ? String(r.owner_id) : null,
    dependsOn: safeJsonParse<string[]>(String(r.depends_on_json ?? '[]'), []),
    result: r.result !== null && r.result !== undefined ? String(r.result) : null,
    version: Number(r.version ?? 1),
    createdAtMs: Number(r.created_at_ms ?? 0),
    updatedAtMs: Number(r.updated_at_ms ?? 0),
  };
}

export function createTeamTask(self: OrchestrationStore, params: {
    conversationAgentId: string;
    title: string;
    description?: string;
    dependsOn?: string[];
  }): TeamTaskRow {
  const id = `tt-${uuid().slice(0, 8)}`;
  const now = Date.now();
  self.db
    .prepare(
      `INSERT INTO team_tasks (
        id, conversation_agent_id, title, description, status, owner_id, depends_on_json, result, version, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, 'open', NULL, ?, NULL, 1, ?, ?)`,
    )
    .run(
      id,
      params.conversationAgentId,
      params.title.trim(),
      (params.description ?? '').trim(),
      JSON.stringify(params.dependsOn ?? []),
      now,
      now,
    );
  const row = self.db.prepare('SELECT * FROM team_tasks WHERE id = ?').get(id) as Record<string, unknown>;
  return mapTeamTaskRow(self, row);
}

export function listTeamTasks(self: OrchestrationStore, conversationAgentId: string): TeamTaskRow[] {
  const rows = self.db
    .prepare('SELECT * FROM team_tasks WHERE conversation_agent_id = ? ORDER BY created_at_ms ASC')
    .all(conversationAgentId) as Record<string, unknown>[];
  return rows.map((r) => mapTeamTaskRow(self, r));
}

export function claimTeamTask(
  self: OrchestrationStore,
  conversationAgentId: string,
  taskId: string,
  ownerId: string,
  expectedVersion?: number,
): { ok: boolean; task?: TeamTaskRow; error?: string } {
  return self.db.transaction(() => {
    const existing = self.db
      .prepare('SELECT * FROM team_tasks WHERE id = ? AND conversation_agent_id = ?')
      .get(taskId, conversationAgentId) as Record<string, unknown> | undefined;
    if (!existing) return { ok: false, error: `Team task not found: ${taskId}` };

    const rawDeps = safeJsonParse<string[]>(String(existing.depends_on_json ?? '[]'), []);
    const deps = [...new Set(rawDeps.map((d) => String(d ?? '').trim()).filter(Boolean))];
    if (deps.length > 0) {
      const statusById = new Map<string, string>();
      const chunkSize = 500;
      for (let i = 0; i < deps.length; i += chunkSize) {
        const chunk = deps.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        const depRows = self.db
          .prepare(
            `SELECT id, status FROM team_tasks WHERE conversation_agent_id = ? AND id IN (${placeholders})`,
          )
          .all(conversationAgentId, ...chunk) as Array<{ id: string; status: string }>;
        for (const r of depRows) {
          statusById.set(r.id, r.status);
        }
      }
      const unmet = deps.filter((depId) => statusById.get(depId) !== 'done');
      if (unmet.length > 0) {
        return {
          ok: false,
          error: `Cannot claim task ${taskId}: unmet dependencies (${unmet.join(', ')})`,
          task: mapTeamTaskRow(self, existing),
        };
      }
    }

    const now = Date.now();
    const res =
      expectedVersion !== undefined
        ? self.db
            .prepare(
              `UPDATE team_tasks SET status = 'claimed', owner_id = ?, version = version + 1, updated_at_ms = ?
               WHERE id = ? AND conversation_agent_id = ? AND status = 'open' AND version = ?`,
            )
            .run(ownerId, now, taskId, conversationAgentId, expectedVersion)
        : self.db
            .prepare(
              `UPDATE team_tasks SET status = 'claimed', owner_id = ?, version = version + 1, updated_at_ms = ?
               WHERE id = ? AND conversation_agent_id = ? AND status = 'open'`,
            )
            .run(ownerId, now, taskId, conversationAgentId);
    const row = self.db
      .prepare('SELECT * FROM team_tasks WHERE id = ? AND conversation_agent_id = ?')
      .get(taskId, conversationAgentId) as Record<string, unknown> | undefined;
    if (!row) return { ok: false, error: `Team task not found: ${taskId}` };
    if (res.changes === 0) {
      return { ok: false, error: 'Task is not open or version conflict', task: mapTeamTaskRow(self, row) };
    }
    return { ok: true, task: mapTeamTaskRow(self, row) };
  })();
}

function transitionTeamTask(
  self: OrchestrationStore,
  conversationAgentId: string,
  taskId: string,
  nextStatus: 'done' | 'blocked',
  result?: string,
  opts?: { ownerId?: string; expectedVersion?: number },
): { ok: boolean; task?: TeamTaskRow; error?: string } {
  const now = Date.now();
  const clauses = ["id = ?", "conversation_agent_id = ?", "status IN ('open', 'claimed')"];
  const params: unknown[] = [nextStatus, result ?? null, now, taskId, conversationAgentId];
  if (opts?.ownerId !== undefined) {
    clauses.push('owner_id = ?');
    params.push(opts.ownerId);
  }
  if (opts?.expectedVersion !== undefined) {
    clauses.push('version = ?');
    params.push(opts.expectedVersion);
  }
  const res = self.db
    .prepare(
      `UPDATE team_tasks SET status = ?, result = ?, version = version + 1, updated_at_ms = ?
       WHERE ${clauses.join(' AND ')}`,
    )
    .run(...params);
  const row = self.db
    .prepare('SELECT * FROM team_tasks WHERE id = ? AND conversation_agent_id = ?')
    .get(taskId, conversationAgentId) as Record<string, unknown> | undefined;
  if (!row) return { ok: false, error: `Team task not found: ${taskId}` };
  if (res.changes === 0) {
    const verb = nextStatus === 'done' ? 'completed' : 'blocked';
    return {
      ok: false,
      error: `Task cannot be ${verb} in current state, owner mismatch, or version conflict`,
      task: mapTeamTaskRow(self, row),
    };
  }
  return { ok: true, task: mapTeamTaskRow(self, row) };
}

export function completeTeamTask(
  self: OrchestrationStore,
  conversationAgentId: string,
  taskId: string,
  result?: string,
  opts?: { ownerId?: string; expectedVersion?: number },
): { ok: boolean; task?: TeamTaskRow; error?: string } {
  return transitionTeamTask(self, conversationAgentId, taskId, 'done', result, opts);
}

export function blockTeamTask(
  self: OrchestrationStore,
  conversationAgentId: string,
  taskId: string,
  reason?: string,
  opts?: { ownerId?: string; expectedVersion?: number },
): { ok: boolean; task?: TeamTaskRow; error?: string } {
  return transitionTeamTask(self, conversationAgentId, taskId, 'blocked', reason, opts);
}

export function getAgentPlan(self: OrchestrationStore, agentId: string): {
    agentId: string;
    status: 'inactive' | 'planning' | 'awaiting_approval' | 'approved' | 'rejected';
    title: string;
    content: string;
    feedback: string;
    version: number;
    updatedAtMs: number;
  } | null {
  const r = self.db.prepare('SELECT * FROM agent_plans WHERE agent_id = ?').get(agentId) as
    | Record<string, unknown>
    | undefined;
  if (!r) return null;
  return {
    agentId: String(r.agent_id),
    status: String(r.status) as 'inactive' | 'planning' | 'awaiting_approval' | 'approved' | 'rejected',
    title: String(r.title ?? ''),
    content: String(r.content ?? ''),
    feedback: String(r.feedback ?? ''),
    version: Number(r.version ?? 1),
    updatedAtMs: Number(r.updated_at_ms ?? 0),
  };
}

export function upsertAgentPlan(self: OrchestrationStore, plan: {
    agentId: string;
    status: 'inactive' | 'planning' | 'awaiting_approval' | 'approved' | 'rejected';
    title: string;
    content: string;
    feedback: string;
    version: number;
    updatedAtMs: number;
  }) {
  self.db
    .prepare(
      `INSERT INTO agent_plans (agent_id, status, title, content, feedback, version, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         status = excluded.status,
         title = excluded.title,
         content = excluded.content,
         feedback = excluded.feedback,
         version = excluded.version,
         updated_at_ms = excluded.updated_at_ms`,
    )
    .run(plan.agentId, plan.status, plan.title, plan.content, plan.feedback, plan.version, plan.updatedAtMs);
  return plan;
}

export function getAgentWorkingState(self: OrchestrationStore, agentId: string): {
    touchedFiles: string[];
    verifications: Array<{ command: string; passed: boolean; summary: string; atMs: number }>;
    keyDecisions: string[];
    activeConstraints: string[];
    updatedAtMs?: number;
  } | null {
  const r = self.db
    .prepare('SELECT state_json, updated_at_ms FROM agent_working_states WHERE agent_id = ?')
    .get(agentId) as { state_json?: string; updated_at_ms?: number } | undefined;
  if (!r?.state_json) return null;
  const parsed = safeJsonParse<{
    touchedFiles: string[];
    verifications: Array<{ command: string; passed: boolean; summary: string; atMs: number }>;
    keyDecisions: string[];
    activeConstraints: string[];
  } | null>(r.state_json, null);
  if (!parsed) return null;
  return {
    ...parsed,
    ...(typeof r.updated_at_ms === 'number' ? { updatedAtMs: r.updated_at_ms } : {}),
  };
}

export function upsertAgentWorkingState(self: OrchestrationStore, agentId: string, state: {
      touchedFiles: string[];
      verifications: Array<{ command: string; passed: boolean; summary: string; atMs: number }>;
      keyDecisions: string[];
      activeConstraints: string[];
    }): void {
  self.db
    .prepare(
      `INSERT INTO agent_working_states (agent_id, state_json, updated_at_ms)
       VALUES (?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         state_json = excluded.state_json,
         updated_at_ms = excluded.updated_at_ms`,
    )
    .run(agentId, JSON.stringify(state), Date.now());
}

export function getAgentGoal(self: OrchestrationStore, agentId: string): {
    agentId: string;
    objective: string;
    acceptanceCriteria: string;
    status: 'active' | 'paused' | 'completed' | 'blocked';
    mode: 'same_session' | 'ralph_fresh';
    roundsCompleted: number;
    maxRounds: number;
    tokensUsed: number;
    maxTokenBudget: number | null;
    consecutiveNoProgress: number;
    consecutiveErrors: number;
    lastProgressFingerprint: string;
    lastHandoff: string;
    blockCode: string | null;
    blockReason: string | null;
    version: number;
    updatedAtMs: number;
  } | null {
  const r = self.db.prepare('SELECT * FROM agent_goals WHERE agent_id = ?').get(agentId) as
    | Record<string, unknown>
    | undefined;
  if (!r) return null;
  return {
    agentId: String(r.agent_id),
    objective: String(r.objective),
    acceptanceCriteria: String(r.acceptance_criteria ?? ''),
    status: String(r.status) as 'active' | 'paused' | 'completed' | 'blocked',
    mode: String(r.mode) as 'same_session' | 'ralph_fresh',
    roundsCompleted: Number(r.rounds_completed ?? 0),
    maxRounds: Number(r.max_rounds ?? 64),
    tokensUsed: Number(r.tokens_used ?? 0),
    maxTokenBudget:
      r.max_token_budget !== null && r.max_token_budget !== undefined ? Number(r.max_token_budget) : null,
    consecutiveNoProgress: Number(r.consecutive_no_progress ?? 0),
    consecutiveErrors: Number(r.consecutive_errors ?? 0),
    lastProgressFingerprint: String(r.last_progress_fingerprint ?? ''),
    lastHandoff: String(r.last_handoff ?? ''),
    blockCode: r.block_code ? String(r.block_code) : null,
    blockReason: r.block_reason ? String(r.block_reason) : null,
    version: Number(r.version ?? 1),
    updatedAtMs: Number(r.updated_at_ms ?? 0),
  };
}

export type AgentGoalRecordInput = {
  agentId: string;
  objective: string;
  acceptanceCriteria: string;
  status: 'active' | 'paused' | 'completed' | 'blocked';
  mode: 'same_session' | 'ralph_fresh';
  roundsCompleted: number;
  maxRounds: number;
  tokensUsed: number;
  maxTokenBudget: number | null;
  consecutiveNoProgress: number;
  consecutiveErrors: number;
  lastProgressFingerprint: string;
  lastHandoff: string;
  blockCode: string | null;
  blockReason: string | null;
  version: number;
  updatedAtMs: number;
};

export function upsertAgentGoal(
  self: OrchestrationStore,
  goal: AgentGoalRecordInput & { expectedVersion: number },
): AgentGoalRecordInput | null;
export function upsertAgentGoal(
  self: OrchestrationStore,
  goal: AgentGoalRecordInput & { expectedVersion?: undefined },
): AgentGoalRecordInput;
export function upsertAgentGoal(
  self: OrchestrationStore,
  goal: AgentGoalRecordInput & { expectedVersion?: number },
): AgentGoalRecordInput | null;
export function upsertAgentGoal(
  self: OrchestrationStore,
  goal: AgentGoalRecordInput & { expectedVersion?: number },
): AgentGoalRecordInput | null {
  const { expectedVersion, ...cleanGoal } = goal;
  if (expectedVersion !== undefined) {
    if (expectedVersion === 0) {
      const res = self.db
        .prepare(
          `INSERT OR IGNORE INTO agent_goals (
            agent_id, objective, acceptance_criteria, status, mode, rounds_completed, max_rounds,
            tokens_used, max_token_budget, consecutive_no_progress, consecutive_errors,
            last_progress_fingerprint, last_handoff, block_code, block_reason, version, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          cleanGoal.agentId,
          cleanGoal.objective,
          cleanGoal.acceptanceCriteria,
          cleanGoal.status,
          cleanGoal.mode,
          cleanGoal.roundsCompleted,
          cleanGoal.maxRounds,
          cleanGoal.tokensUsed,
          cleanGoal.maxTokenBudget,
          cleanGoal.consecutiveNoProgress,
          cleanGoal.consecutiveErrors,
          cleanGoal.lastProgressFingerprint,
          cleanGoal.lastHandoff,
          cleanGoal.blockCode,
          cleanGoal.blockReason,
          cleanGoal.version,
          cleanGoal.updatedAtMs,
        );
      return res.changes > 0 ? cleanGoal : null;
    }
    const res = self.db
      .prepare(
        `UPDATE agent_goals SET
          objective = ?,
          acceptance_criteria = ?,
          status = ?,
          mode = ?,
          rounds_completed = ?,
          max_rounds = ?,
          tokens_used = ?,
          max_token_budget = ?,
          consecutive_no_progress = ?,
          consecutive_errors = ?,
          last_progress_fingerprint = ?,
          last_handoff = ?,
          block_code = ?,
          block_reason = ?,
          version = ?,
          updated_at_ms = ?
        WHERE agent_id = ? AND agent_goals.version = ?`,
      )
      .run(
        cleanGoal.objective,
        cleanGoal.acceptanceCriteria,
        cleanGoal.status,
        cleanGoal.mode,
        cleanGoal.roundsCompleted,
        cleanGoal.maxRounds,
        cleanGoal.tokensUsed,
        cleanGoal.maxTokenBudget,
        cleanGoal.consecutiveNoProgress,
        cleanGoal.consecutiveErrors,
        cleanGoal.lastProgressFingerprint,
        cleanGoal.lastHandoff,
        cleanGoal.blockCode,
        cleanGoal.blockReason,
        cleanGoal.version,
        cleanGoal.updatedAtMs,
        cleanGoal.agentId,
        expectedVersion,
      );
    return res.changes > 0 ? cleanGoal : null;
  }

  self.db
    .prepare(
      `INSERT INTO agent_goals (
        agent_id, objective, acceptance_criteria, status, mode, rounds_completed, max_rounds,
        tokens_used, max_token_budget, consecutive_no_progress, consecutive_errors,
        last_progress_fingerprint, last_handoff, block_code, block_reason, version, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET
        objective = excluded.objective,
        acceptance_criteria = excluded.acceptance_criteria,
        status = excluded.status,
        mode = excluded.mode,
        rounds_completed = excluded.rounds_completed,
        max_rounds = excluded.max_rounds,
        tokens_used = excluded.tokens_used,
        max_token_budget = excluded.max_token_budget,
        consecutive_no_progress = excluded.consecutive_no_progress,
        consecutive_errors = excluded.consecutive_errors,
        last_progress_fingerprint = excluded.last_progress_fingerprint,
        last_handoff = excluded.last_handoff,
        block_code = excluded.block_code,
        block_reason = excluded.block_reason,
        version = excluded.version,
        updated_at_ms = excluded.updated_at_ms`,
    )
    .run(
      cleanGoal.agentId,
      cleanGoal.objective,
      cleanGoal.acceptanceCriteria,
      cleanGoal.status,
      cleanGoal.mode,
      cleanGoal.roundsCompleted,
      cleanGoal.maxRounds,
      cleanGoal.tokensUsed,
      cleanGoal.maxTokenBudget,
      cleanGoal.consecutiveNoProgress,
      cleanGoal.consecutiveErrors,
      cleanGoal.lastProgressFingerprint,
      cleanGoal.lastHandoff,
      cleanGoal.blockCode,
      cleanGoal.blockReason,
      cleanGoal.version,
      cleanGoal.updatedAtMs,
    );
  return cleanGoal;
}

export function clearAgentGoal(self: OrchestrationStore, agentId: string): void {
  self.db.prepare('DELETE FROM agent_goals WHERE agent_id = ?').run(agentId);
}

export function recordTurnFileSnapshot(self: OrchestrationStore, row: TurnFileSnapshotRow): void {
  self.db
    .prepare(
      `INSERT OR REPLACE INTO turn_file_snapshots
         (id, agent_id, request_id, file_path, existed, workspace_only, before_content_b64, before_sha256, after_sha256, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.agentId,
      row.requestId,
      row.filePath,
      row.existed ? 1 : 0,
      row.workspaceOnly ? 1 : 0,
      row.beforeContentB64 ?? null,
      row.beforeSha256 ?? null,
      row.afterSha256 ?? null,
      row.createdAtMs,
    );
}

export function listTurnFileSnapshots(self: OrchestrationStore, agentId: string, limit = 100): TurnFileSnapshotRow[] {
  const rows = self.db
    .prepare(
      `SELECT id, agent_id, request_id, file_path, existed, workspace_only, before_content_b64, before_sha256, after_sha256, created_at_ms
       FROM turn_file_snapshots
       WHERE agent_id = ?
       ORDER BY created_at_ms DESC
       LIMIT ?`,
    )
    .all(agentId, Math.max(1, Math.min(500, Math.floor(limit)))) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    agentId: String(r.agent_id),
    requestId: String(r.request_id),
    filePath: String(r.file_path),
    existed: Number(r.existed ?? 0) === 1,
    workspaceOnly: r.workspace_only === 1,
    beforeContentB64: r.before_content_b64 == null ? null : String(r.before_content_b64),
    beforeSha256: r.before_sha256 == null ? null : String(r.before_sha256),
    afterSha256: r.after_sha256 == null ? null : String(r.after_sha256),
    createdAtMs: Number(r.created_at_ms ?? 0),
  }));
}

const SNAPSHOT_IN_CHUNK_SIZE = 400;

export function listTurnFileSnapshotsForRequests(self: OrchestrationStore, agentId: string, requestIds: readonly string[]): TurnFileSnapshotRow[] {
  const unique = [...new Set(requestIds.map((x) => String(x).trim()).filter(Boolean))];
  if (unique.length === 0) return [];
  const allRows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < unique.length; i += SNAPSHOT_IN_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + SNAPSHOT_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = self.db
      .prepare(
        `SELECT id, agent_id, request_id, file_path, existed, workspace_only, before_content_b64, before_sha256, after_sha256, created_at_ms
         FROM turn_file_snapshots
         WHERE agent_id = ? AND request_id IN (${placeholders})
         ORDER BY created_at_ms ASC`,
      )
      .all(agentId, ...chunk) as Array<Record<string, unknown>>;
    allRows.push(...rows);
  }
  const mapped: TurnFileSnapshotRow[] = allRows.map((r) => ({
    id: String(r.id),
    agentId: String(r.agent_id),
    requestId: String(r.request_id),
    filePath: String(r.file_path),
    existed: Number(r.existed ?? 0) === 1,
    workspaceOnly: r.workspace_only === 1,
    beforeContentB64: r.before_content_b64 == null ? null : String(r.before_content_b64),
    beforeSha256: r.before_sha256 == null ? null : String(r.before_sha256),
    afterSha256: r.after_sha256 == null ? null : String(r.after_sha256),
    createdAtMs: Number(r.created_at_ms ?? 0),
  }));
  if (unique.length > SNAPSHOT_IN_CHUNK_SIZE) {
    mapped.sort((a, b) => a.createdAtMs - b.createdAtMs);
  }
  return mapped;
}

export function deleteTurnFileSnapshots(self: OrchestrationStore, agentId: string, ids?: readonly string[]): number {
  if (!ids) {
    const res = self.db.prepare('DELETE FROM turn_file_snapshots WHERE agent_id = ?').run(agentId);
    return res.changes;
  }
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return 0;
  return self.db.transaction(() => {
    let deleted = 0;
    for (let i = 0; i < unique.length; i += SNAPSHOT_IN_CHUNK_SIZE) {
      const chunk = unique.slice(i, i + SNAPSHOT_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const res = self.db
        .prepare(`DELETE FROM turn_file_snapshots WHERE agent_id = ? AND id IN (${placeholders})`)
        .run(agentId, ...chunk);
      deleted += res.changes;
    }
    return deleted;
  })();
}
