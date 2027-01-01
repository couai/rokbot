import type { AgentMemoryPolicy, BotAvatarStyle, ExternalMemoryCustomEndpoints, ExternalMemoryMcpTools, ExternalMemoryProviderKind, ExternalMemoryProviderMode, ExternalMemoryScopePolicy, MemoryCategory, MemoryStatus } from '@rokbot/protocol';

export type UserRole = 'admin' | 'member';

export interface SubagentSessionRow {
  id: string;
  parentAgentId: string;
  conversationAgentId: string;
  subagentType: string;
  prompt: string;
  status: string;
  model?: string;
  messagesJson: string;
  result?: string;
  error?: string;
  stepsCompleted: number;
  tokensUsed: number;
  worktreePath?: string;
  worktreeBranch?: string;
  baseCommit?: string;
  background: boolean;
  startedAtMs: number;
  endedAtMs?: number;
  updatedAtMs: number;
}

export interface TeamTaskRow {
  id: string;
  conversationAgentId: string;
  title: string;
  description: string;
  status: 'open' | 'claimed' | 'done' | 'blocked';
  ownerId: string | null;
  dependsOn: string[];
  result: string | null;
  version: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface MemoryItemRow {
  id: string;
  scope: 'agent' | 'user';
  ownerId: string;
  category: MemoryCategory;
  status: MemoryStatus;
  title: string;
  content: string;
  tags: string[];
  importance: number;
  confidence: number;
  pinned: boolean;
  source: string;
  evidenceCount: number;
  supersededBy: string | null;
  validAtMs: number | null;
  invalidAtMs: number | null;
  sourceEntryIds: string[];
  contentHash: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface MemoryExtractionCursorRow {
  agentId: string;
  lastExtractedSeq: number;
  lastExtractedAtMs: number;
  lastDreamAtMs: number;
  itemsSinceDream: number;
  lastError: string | null;
  updatedAtMs: number;
}

export interface StoredEncryptedSecret {
  cipherText: string;
  iv: string;
  authTag: string;
  keyVersion?: number;
}

export interface RawMemoryConfig {
  configVersion?: number;
  enabled: boolean;
  fallbackToChatModel: boolean;
  extractFromCron: boolean;
  extractFromGroupChat: boolean;
  minNewTurns: number;
  idleSeconds: number;
  preCompactionFlush: boolean;
  autoDreamEnabled: boolean;
  dreamIdleMinutes: number;
  dreamIntervalHours: number;
  dreamMinNewItems: number;
  writeGuardEnabled: boolean;
  agentBudgetChars: number;
  userBudgetChars: number;
  promptBudgetChars: number;
  perBotDisabledAgentIds: string[];
  perBotEnabledAgentIds: string[];
  perBotPolicies: Record<string, AgentMemoryPolicy>;
  externalProvider: {
    provider: ExternalMemoryProviderKind;
    mode: ExternalMemoryProviderMode;
    baseUrl: string;
    apiKeyEncrypted?: StoredEncryptedSecret | null;
    apiKeyMasked?: string;
    namespace: string;
    timeoutMs: number;
    retainTimeoutMs: number;
    allowLocalhost: boolean;
    allowPrivateNetworks: boolean;
    headers: Record<string, string>;
    pluginId: string;
    mcpConnectorId: string;
    mcpTools: ExternalMemoryMcpTools;
    scopePolicy: ExternalMemoryScopePolicy;
    prefetchEnabled: boolean;
    prefetchTimeoutMs: number;
    syncTurnEnabled: boolean;
    forgetEnabled: boolean;
    customEndpoints?: ExternalMemoryCustomEndpoints;
  };
}

export interface UserRow {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  passwordHash: string;
  avatarDataUrl: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface DeviceRow {
  id: string;
  userId: string;
  deviceName: string;
  platform: string;
  clientKind: string;
  clientDeviceId: string;
  bundleId: string;
  appVersion: string;
  tokenHash: string;
  adminTrusted: boolean;
  pushCapable: boolean;
  pushConfig: Record<string, unknown>;
  revokedAtMs: number | null;
  createdAtMs: number;
  lastSeenAtMs: number;
}

export interface AgentDirectoryEntry {
  id: string;
  name: string;
  title: string;
  isGroup: boolean;
  createdAtMs: number;
}

export interface AgentRecord {
  id: string;
  ownerUserId: string;
  name: string;
  title: string;
  description: string;
  instructions?: string;
  role: string;
  avatarPath: string | null;
  avatarVersion: number;
  avatarShape: string;
  avatarColor: string;
  avatarStyle?: BotAvatarStyle;
  isActive: boolean;
  isRunning: boolean;
  isComposingMessage: boolean;
  hasUnread: boolean;
  unreadCount: number;
  lastViewedAtMs: number;
  lastActivityAtMs: number;
  awaitingUserResponse: unknown | null;
  activeProgress: Record<string, unknown> | null;
  notificationsEnabled: boolean;
  notifyOnUpdatesEnabled: boolean;
  isHiddenFromSidebar: boolean;
  origin: string;
  isGroup: boolean;
  voice: Record<string, unknown>;
  currentTopicEpoch?: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface SidebarSectionEntry {
  id: string;
  title: string;
  name: string;
  agentIds: string[];
  collapsed?: boolean;
  [key: string]: unknown;
}

export type CanonicalTaskStatus = 'queued' | 'in_progress' | 'for_review' | 'done' | 'canceled';

export interface AgentTaskRow {
  id: string;
  key: string;
  agentId: string;
  title: string;
  status: CanonicalTaskStatus;
  notes: string;
  done: boolean;
  read: boolean;
  pinned: boolean;
  createdAtMs?: number;
  updatedAtMs: number;
}

export interface SearchHitRow {
  kind: 'message';
  agentId: string;
  agentName: string;
  entryId: string;
  seq: number;
  role: 'user' | 'assistant';
  snippet: string;
  matchStart: number;
  matchEnd: number;
  timestamp: number;
  timestampMs: number;
  topicEpoch?: number;
  archived?: boolean;
}

export interface ConversationTopicRow {
  agentId: string;
  epoch: number;
  title: string;
  startedAtMs: number;
  archivedAtMs: number | null;
  summaryEntryId: string | null;
  carrySummary: boolean;
}

export interface SuggestionHabitRow {
  id: string;
  userId: string;
  agentId: string;
  normalizedKey: string;
  text: string;
  tapCount: number;
  sendCount: number;
  dismissCount: number;
  lastUsedAtMs: number;
}

export interface LibraryPinRow {
  id: string;
  agentId: string;
  userId: string;
  targetKind: 'file' | 'doc' | 'canvas' | 'message' | 'link';
  targetId: string;
  title: string;
  subtitle: string;
  metadata: Record<string, unknown>;
  pinnedAtMs: number;
}

export interface LibraryDocRow {
  id: string;
  agentId: string;
  userId: string;
  title: string;
  content: string;
  format: string;
  version: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CompactionArchiveRestoreReport {
  /** Conversations with hidden entries below a compaction boundary that were examined. */
  examinedAgents: number;
  /** Entries hidden by an old auto-compaction checkpoint that are visible again. */
  restoredEntries: number;
  /** Hidden entries that an edit or a regeneration had superseded; left hidden. */
  keptSupersededEntries: number;
  /** Conversations left untouched because their hidden entries cannot be attributed unambiguously. */
  ambiguousAgents: string[];
}

export interface TurnFileSnapshotRow {
  workspaceOnly?: boolean;
  id: string;
  agentId: string;
  requestId: string;
  filePath: string;
  existed: boolean;
  beforeContentB64: string | null;
  beforeSha256: string | null;
  afterSha256: string | null;
  createdAtMs: number;
}
