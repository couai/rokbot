import * as usageInbox from '../repos/usage-inbox.js';
import type { RepositoryContext } from './repository-context.js';

export const usageInboxMethods = {
  recordUsage(entry: {
    id?: string;
    createdAtMs?: number;
    userId: string;
    agentId: string;
    subagentId?: string;
    providerId: string;
    profileId: string;
    model: string;
    kind?: string;
    scenario?: string | null;
    status?: string;
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
    latencyMs?: number;
    ttftMs?: number;
    generationMs?: number;
    costUsd?: number;
  }): void {
    usageInbox.recordUsage(this, entry);
  },

  getSubagentUsageTotals(agentId: string): Map<
    string,
    {
      totalTokens: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens: number;
      costUsd: number;
      requests: number;
    }
  > {
    return usageInbox.getSubagentUsageTotals(this, agentId);
  },

  createActivityItem(params: {
    userId: string;
    agentId?: string | null;
    kind: string;
    title: string;
    body?: string;
    payload?: Record<string, unknown>;
  }) {
    return usageInbox.createActivityItem(this, params);
  },

  upsertAutomationFailureActivity(params: {
    userId: string;
    agentId: string;
    automationId: string;
    runId: string;
    trigger: string;
    title: string;
    body: string;
  }): { id: string; action: 'created' | 'updated' } {
    return usageInbox.upsertAutomationFailureActivity(this, params);
  },

  listActivityInbox(userId: string, opts: { status?: string; unreadOnly?: boolean; agentId?: string; limit?: number } = {}) {
    return usageInbox.listActivityInbox(this, userId, opts);
  },

  markActivityRead(userId: string, itemId?: string): number {
    return usageInbox.markActivityRead(this, userId, itemId);
  },

  resolveActivityItem(userId: string, itemId: string, resolution?: string): boolean {
    return usageInbox.resolveActivityItem(this, userId, itemId, resolution);
  },

  updateActivityPayload(userId: string, itemId: string, patch: Record<string, unknown>): boolean {
    return usageInbox.updateActivityPayload(this, userId, itemId, patch);
  },

  markAgentActivityRead(userId: string, agentId: string, opts?: { includeApprovals?: boolean }): number {
    return usageInbox.markAgentActivityRead(this, userId, agentId, opts);
  },

  resolveApprovalActivityItems(userId: string, agentId: string, entryId?: string, resolution?: string): number {
    return usageInbox.resolveApprovalActivityItems(this, userId, agentId, entryId, resolution);
  },

  reconcileStaleApprovalActivities(): number {
    return usageInbox.reconcileStaleApprovalActivities(this);
  },

  setActivityItemState(userId: string, itemId: string, state: 'unread' | 'read' | 'resolved', resolution?: string) {
    return usageInbox.setActivityItemState(this, userId, itemId, state, resolution);
  },

  recordSecurityAudit(entry: {
    eventType: string;
    actorUserId?: string | null;
    actorDeviceId?: string | null;
    remoteIp?: string | null;
    targetId?: string | null;
    outcome?: string;
    detail?: Record<string, unknown>;
  }): void {
    usageInbox.recordSecurityAudit(this, entry);
  },

  listSecurityAuditLogs(limit = 100, eventType?: string): Array<{
    id: string;
    eventType: string;
    actorUserId: string | null;
    actorDeviceId: string | null;
    remoteIp: string | null;
    targetId: string | null;
    outcome: string;
    detail: Record<string, unknown>;
    createdAtMs: number;
  }> {
    return usageInbox.listSecurityAuditLogs(this, limit, eventType);
  },
} satisfies ThisType<RepositoryContext>;
