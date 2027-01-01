import type { AgentSummary } from '@rokbot/protocol';
import type { UserRole, AgentDirectoryEntry, AgentRecord } from '../db-types.js';
import type { HarmonyRunOutcome } from '../harmony-runs.js';
import * as agentsTrays from '../repos/agents-trays.js';
import type { RepositoryContext } from './repository-context.js';

export const agentsTraysMethods = {
  getAgentRecord(id: string): AgentRecord | null {
    return agentsTrays.getAgentRecord(this, id);
  },

  signAvatarUrl(agentId: string, version: number | string): string {
    return agentsTrays.signAvatarUrl(this, agentId, version);
  },

  verifyAvatarSig(agentId: string, version: number | string | null | undefined, sig: string | null | undefined): boolean {
    return agentsTrays.verifyAvatarSig(this, agentId, version, sig);
  },

  listOwnedAgentRecords(userId: string): AgentRecord[] {
    return agentsTrays.listOwnedAgentRecords(this, userId);
  },

  listAllAgentRecords(filter?: { ownerUserId?: string }): AgentRecord[] {
    return agentsTrays.listAllAgentRecords(this, filter);
  },

  listAgentDirectoryEntries(ownerUserId: string): AgentDirectoryEntry[] {
    return agentsTrays.listAgentDirectoryEntries(this, ownerUserId);
  },

  listAgentRecordsForUser(userId: string, _role: UserRole): AgentRecord[] {
    return agentsTrays.listAgentRecordsForUser(this, userId, _role);
  },

  canUserAccessAgent(userId: string, _role: UserRole, agentId: string): AgentRecord | null {
    return agentsTrays.canUserAccessAgent(this, userId, _role, agentId);
  },

  insertAgent(rec: AgentRecord, memberIds: string[] = []): void {
    agentsTrays.insertAgent(this, rec, memberIds);
  },

  updateAgentFields(id: string, patch: Partial<AgentRecord>, runOutcome?: HarmonyRunOutcome): AgentRecord | null {
    return agentsTrays.updateAgentFields(this, id, patch, runOutcome);
  },

  setActiveAgent(id: string): void {
    agentsTrays.setActiveAgent(this, id);
  },

  deleteAgents(ids: string[]): string[] {
    return agentsTrays.deleteAgents(this, ids);
  },

  getGroupMemberIds(groupId: string): string[] {
    return agentsTrays.getGroupMemberIds(this, groupId);
  },

  setGroupMembers(groupId: string, memberIds: string[]): void {
    agentsTrays.setGroupMembers(this, groupId, memberIds);
  },

  toAgentSummary(rec: AgentRecord, slimAvatar = false): AgentSummary {
    return agentsTrays.toAgentSummary(this, rec, slimAvatar);
  },

  toAgentSummaryAsync(rec: AgentRecord, slimAvatar = false): Promise<AgentSummary> {
    return agentsTrays.toAgentSummaryAsync(this, rec, slimAvatar);
  },

  toAgentSummariesAsync(recs: AgentRecord[], slimAvatar = false): Promise<AgentSummary[]> {
    return agentsTrays.toAgentSummariesAsync(this, recs, slimAvatar);
  },

  getMainAgentId(userId: string): string | null {
    return agentsTrays.getMainAgentId(this, userId);
  },

  setMainAgentId(userId: string, agentId: string | null): void {
    agentsTrays.setMainAgentId(this, userId, agentId);
  },

  listTrays(userId: string) {
    return agentsTrays.listTrays(this, userId);
  },

  addTray(params: {
    userId: string;
    agentId?: string | null;
    category: string;
    severity?: 'info' | 'warning' | 'error';
    title: string;
    body: string;
    resourceId?: string | null;
    actionLabel?: string | null;
    deepLink?: string | null;
  }): string {
    return agentsTrays.addTray(this, params);
  },

  dismissTray(userId: string, trayId: string): void {
    agentsTrays.dismissTray(this, userId, trayId);
  },

  clearTrays(userId: string): void {
    agentsTrays.clearTrays(this, userId);
  },
} satisfies ThisType<RepositoryContext>;
