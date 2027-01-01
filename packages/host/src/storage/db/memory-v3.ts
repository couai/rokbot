import type {
  AgentMemoryPolicy,
  ExternalMemoryCustomEndpoints,
  ExternalMemoryMcpTools,
  ExternalMemoryProviderKind,
  ExternalMemoryProviderMode,
  ExternalMemoryScopePolicy,
  MemoryCategory,
  MemoryExtractionSettings,
  MemoryStatus,
} from '@rokbot/protocol';
import type { MemoryItemRow, MemoryExtractionCursorRow, RawMemoryConfig } from '../db-types.js';
import * as memoryV3 from '../repos/memory-v3.js';
import type { RepositoryContext } from './repository-context.js';

export const memoryV3Methods = {
  getMemoryItemById(id: string): MemoryItemRow | null {
    return memoryV3.getMemoryItemById(this, id);
  },

  upsertMemoryItem(params: {
    scope: 'agent' | 'user';
    ownerId: string;
    category?: MemoryCategory;
    status?: MemoryStatus;
    title: string;
    content: string;
    tags: string[];
    importance: number;
    confidence?: number;
    pinned: boolean;
    source: string;
    contentHash: string;
    validAtMs?: number | null;
    sourceEntryIds?: string[];
  }): MemoryItemRow {
    return memoryV3.upsertMemoryItem(this, params);
  },

  updateMemoryItem(id: string, patch: Partial<{
      title: string;
      content: string;
      contentHash: string;
      category: MemoryCategory;
      status: MemoryStatus;
      tags: string[];
      importance: number;
      confidence: number;
      pinned: boolean;
      supersededBy: string | null;
      validAtMs: number | null;
      invalidAtMs: number | null;
      sourceEntryIds: string[];
    }>): MemoryItemRow | null {
    return memoryV3.updateMemoryItem(this, id, patch);
  },

  supersedeMemoryItem(oldId: string, newId: string, nowMs = Date.now()): boolean {
    return memoryV3.supersedeMemoryItem(this, oldId, newId, nowMs);
  },

  reinforceMemoryItem(id: string, nowMs = Date.now(), addEntryIds: string[] = []): MemoryItemRow | null {
    return memoryV3.reinforceMemoryItem(this, id, nowMs, addEntryIds);
  },

  deleteMemoryItem(id: string): boolean {
    return memoryV3.deleteMemoryItem(this, id);
  },

  deleteMemoryItemsForOwner(scope: 'agent' | 'user', ownerId: string): number {
    return memoryV3.deleteMemoryItemsForOwner(this, scope, ownerId);
  },

  runMemoryV3MigrationIfNeeded(): void {
    memoryV3.runMemoryV3MigrationIfNeeded(this);
  },

  listMemoryItems(params: {
    owners: Array<{ scope: 'agent' | 'user'; ownerId: string }>;
    status?: MemoryStatus | 'all';
    category?: MemoryCategory | string;
    limit?: number;
  }): MemoryItemRow[] {
    return memoryV3.listMemoryItems(this, params);
  },

  listMemoryItemsForOwners(owners: Array<{ scope: 'agent' | 'user'; ownerId: string }>, limit = 250): MemoryItemRow[] {
    return memoryV3.listMemoryItemsForOwners(this, owners, limit);
  },

  getMemoryExtractionCursor(agentId: string): MemoryExtractionCursorRow {
    return memoryV3.getMemoryExtractionCursor(this, agentId);
  },

  upsertMemoryExtractionCursor(agentId: string, patch: Partial<Omit<MemoryExtractionCursorRow, 'agentId' | 'updatedAtMs'>>): MemoryExtractionCursorRow {
    return memoryV3.upsertMemoryExtractionCursor(this, agentId, patch);
  },

  getMemoryStats(): {
    totalActive: number;
    totalArchived: number;
    totalSuperseded: number;
    agentActive: number;
    userActive: number;
  } {
    return memoryV3.getMemoryStats(this);
  },

  getMemoryConfigRaw(): RawMemoryConfig {
    return memoryV3.getMemoryConfigRaw(this);
  },

  getMemoryConfigPublic(): MemoryExtractionSettings {
    return memoryV3.getMemoryConfigPublic(this);
  },

  getExternalMemoryApiKey(): string | null {
    return memoryV3.getExternalMemoryApiKey(this);
  },

  saveMemoryConfig(patch: {
    enabled?: boolean;
    fallbackToChatModel?: boolean;
    extractFromCron?: boolean;
    extractFromGroupChat?: boolean;
    minNewTurns?: number;
    idleSeconds?: number;
    preCompactionFlush?: boolean;
    autoDreamEnabled?: boolean;
    dreamIdleMinutes?: number;
    dreamIntervalHours?: number;
    dreamMinNewItems?: number;
    writeGuardEnabled?: boolean;
    agentBudgetChars?: number;
    userBudgetChars?: number;
    promptBudgetChars?: number;
    perBotDisabledAgentIds?: string[];
    perBotEnabledAgentIds?: string[];
    perBotPolicies?: Record<string, AgentMemoryPolicy>;
    externalProvider?: {
      provider?: ExternalMemoryProviderKind;
      mode?: ExternalMemoryProviderMode;
      baseUrl?: string;
      apiKey?: string;
      clearApiKey?: boolean;
      namespace?: string;
      timeoutMs?: number;
      retainTimeoutMs?: number;
      allowLocalhost?: boolean;
      allowPrivateNetworks?: boolean;
      headers?: Record<string, string>;
      pluginId?: string;
      mcpConnectorId?: string;
      mcpTools?: Partial<ExternalMemoryMcpTools>;
      scopePolicy?: ExternalMemoryScopePolicy;
      prefetchEnabled?: boolean;
      prefetchTimeoutMs?: number;
      syncTurnEnabled?: boolean;
      forgetEnabled?: boolean;
      customEndpoints?: Partial<ExternalMemoryCustomEndpoints>;
    };
  }): MemoryExtractionSettings {
    return memoryV3.saveMemoryConfig(this, patch);
  },

  getAgentMemoryPolicy(agentId: string): AgentMemoryPolicy {
    return memoryV3.getAgentMemoryPolicy(this, agentId);
  },

  setAgentMemoryPolicy(agentId: string, patch: Partial<AgentMemoryPolicy>): AgentMemoryPolicy {
    return memoryV3.setAgentMemoryPolicy(this, agentId, patch);
  },

  setAgentMemoryLearnEnabled(agentId: string, learnEnabled: boolean): boolean {
    return memoryV3.setAgentMemoryLearnEnabled(this, agentId, learnEnabled);
  },

  isAgentMemoryLearnEnabled(agentId: string): boolean {
    return memoryV3.isAgentMemoryLearnEnabled(this, agentId);
  },

  searchMemoryItemsFts(owners: Array<{ scope: 'agent' | 'user'; ownerId: string }>, query: string, limit = 60): Map<string, number> {
    return memoryV3.searchMemoryItemsFts(this, owners, query, limit);
  },
} satisfies ThisType<RepositoryContext>;
