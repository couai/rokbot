import type { SubagentSessionRow, TeamTaskRow, TurnFileSnapshotRow } from '../db-types.js';
import * as orchestration from '../repos/orchestration.js';
import type { RepositoryContext } from './repository-context.js';

export const orchestrationMethods = {
  upsertSubagentSession(row: Omit<SubagentSessionRow, 'updatedAtMs'> & { updatedAtMs?: number; clearWorktree?: boolean }): SubagentSessionRow {
    return orchestration.upsertSubagentSession(this, row);
  },

  getSubagentSession(id: string): SubagentSessionRow | null {
    return orchestration.getSubagentSession(this, id);
  },

  listSubagentSessionsForParent(parentAgentId: string, limit = 50): SubagentSessionRow[] {
    return orchestration.listSubagentSessionsForParent(this, parentAgentId, limit);
  },

  listSubagentSessionsForConversation(conversationAgentId: string, limit = 50): SubagentSessionRow[] {
    return orchestration.listSubagentSessionsForConversation(this, conversationAgentId, limit);
  },

  deleteSubagentSession(id: string): boolean {
    return orchestration.deleteSubagentSession(this, id);
  },

  listSubagentWorktreesForAgents(agentIds: string[]) {
    return orchestration.listSubagentWorktreesForAgents(this, agentIds);
  },

  pruneOldSubagentSessionsWithWorktrees(parentAgentId: string, keep = 50) {
    return orchestration.pruneOldSubagentSessionsWithWorktrees(this, parentAgentId, keep);
  },

  pruneOldSubagentSessions(parentAgentId: string, keep = 50): number {
    return orchestration.pruneOldSubagentSessions(this, parentAgentId, keep);
  },

  createTeamTask(params: {
    conversationAgentId: string;
    title: string;
    description?: string;
    dependsOn?: string[];
  }): TeamTaskRow {
    return orchestration.createTeamTask(this, params);
  },

  listTeamTasks(conversationAgentId: string): TeamTaskRow[] {
    return orchestration.listTeamTasks(this, conversationAgentId);
  },

  claimTeamTask(conversationAgentId: string, taskId: string, ownerId: string, expectedVersion?: number): { ok: boolean; task?: TeamTaskRow; error?: string } {
    return orchestration.claimTeamTask(this, conversationAgentId, taskId, ownerId, expectedVersion);
  },

  completeTeamTask(
    conversationAgentId: string,
    taskId: string,
    result?: string,
    opts?: { ownerId?: string; expectedVersion?: number },
  ): { ok: boolean; task?: TeamTaskRow; error?: string } {
    return orchestration.completeTeamTask(this, conversationAgentId, taskId, result, opts);
  },

  blockTeamTask(
    conversationAgentId: string,
    taskId: string,
    reason?: string,
    opts?: { ownerId?: string; expectedVersion?: number },
  ): { ok: boolean; task?: TeamTaskRow; error?: string } {
    return orchestration.blockTeamTask(this, conversationAgentId, taskId, reason, opts);
  },

  getAgentPlan(agentId: string): {
    agentId: string;
    status: 'inactive' | 'planning' | 'awaiting_approval' | 'approved' | 'rejected';
    title: string;
    content: string;
    feedback: string;
    version: number;
    updatedAtMs: number;
  } | null {
    return orchestration.getAgentPlan(this, agentId);
  },

  upsertAgentPlan(plan: {
    agentId: string;
    status: 'inactive' | 'planning' | 'awaiting_approval' | 'approved' | 'rejected';
    title: string;
    content: string;
    feedback: string;
    version: number;
    updatedAtMs: number;
  }) {
    return orchestration.upsertAgentPlan(this, plan);
  },

  getAgentWorkingState(agentId: string): {
    touchedFiles: string[];
    verifications: Array<{ command: string; passed: boolean; summary: string; atMs: number }>;
    keyDecisions: string[];
    activeConstraints: string[];
    updatedAtMs?: number;
  } | null {
    return orchestration.getAgentWorkingState(this, agentId);
  },

  upsertAgentWorkingState(agentId: string, state: {
      touchedFiles: string[];
      verifications: Array<{ command: string; passed: boolean; summary: string; atMs: number }>;
      keyDecisions: string[];
      activeConstraints: string[];
    }): void {
    orchestration.upsertAgentWorkingState(this, agentId, state);
  },

  getAgentGoal(agentId: string): {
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
    return orchestration.getAgentGoal(this, agentId);
  },

  upsertAgentGoal: (function upsertAgentGoal(
    this: RepositoryContext,
    goal: orchestration.AgentGoalRecordInput & { expectedVersion?: number },
  ) {
    return orchestration.upsertAgentGoal(this, goal);
  }) as {
    (
      this: RepositoryContext,
      goal: orchestration.AgentGoalRecordInput & { expectedVersion: number },
    ): orchestration.AgentGoalRecordInput | null;
    (
      this: RepositoryContext,
      goal: orchestration.AgentGoalRecordInput & { expectedVersion?: undefined },
    ): orchestration.AgentGoalRecordInput;
    (
      this: RepositoryContext,
      goal: orchestration.AgentGoalRecordInput & { expectedVersion?: number },
    ): orchestration.AgentGoalRecordInput | null;
  },

  clearAgentGoal(agentId: string): void {
    orchestration.clearAgentGoal(this, agentId);
  },

  recordTurnFileSnapshot(row: TurnFileSnapshotRow): void {
    orchestration.recordTurnFileSnapshot(this, row);
  },

  listTurnFileSnapshots(agentId: string, limit = 100): TurnFileSnapshotRow[] {
    return orchestration.listTurnFileSnapshots(this, agentId, limit);
  },

  listTurnFileSnapshotsForRequests(agentId: string, requestIds: readonly string[]): TurnFileSnapshotRow[] {
    return orchestration.listTurnFileSnapshotsForRequests(this, agentId, requestIds);
  },

  deleteTurnFileSnapshots(agentId: string, ids?: readonly string[]): number {
    return orchestration.deleteTurnFileSnapshots(this, agentId, ids);
  },
} satisfies ThisType<RepositoryContext>;
