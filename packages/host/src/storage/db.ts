import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openSqlite } from './schema.js';
import { SearchIndex } from './search.js';
import type { AgentMemoryPolicy, AgentSummary, ExternalMemoryCustomEndpoints, ExternalMemoryMcpTools, ExternalMemoryProviderKind, ExternalMemoryProviderMode, ExternalMemoryScopePolicy, HostSettings, MemoryCategory, MemoryExtractionSettings, MemoryStatus, ModelRoutingConfig, SupportedLocale, TolerantTranscriptEntry } from '@rokbot/protocol';
import type { UserRole, SubagentSessionRow, TeamTaskRow, MemoryItemRow, MemoryExtractionCursorRow, RawMemoryConfig, UserRow, DeviceRow, AgentRecord, AgentTaskRow, SearchHitRow, SuggestionHabitRow, LibraryPinRow, LibraryDocRow, CompactionArchiveRestoreReport, TurnFileSnapshotRow } from './db-types.js';
export * from './db-types.js';
import { DEFAULT_HOST_SETTINGS, USER_SCOPED_SETTING_KEYS, normalizeExecutionMode, normalizeAgentExecutionMode, resolveEffectiveExecutionMode, isLocalToolPermission, isValidMachinePermissionKey, sanitizeLocalToolPermissionMap, resolveLocalToolPermission, sanitizeSidebarSectionTitle, normalizeSidebarSections, normalizeCollapsedSectionIds, normalizeAvatarStyle, normalizeTaskStatus, formatTaskShortTitle } from './db-helpers.js';
export { DEFAULT_HOST_SETTINGS, USER_SCOPED_SETTING_KEYS, normalizeExecutionMode, normalizeAgentExecutionMode, resolveEffectiveExecutionMode, isLocalToolPermission, isValidMachinePermissionKey, sanitizeLocalToolPermissionMap, resolveLocalToolPermission, sanitizeSidebarSectionTitle, normalizeSidebarSections, normalizeCollapsedSectionIds, normalizeAvatarStyle, normalizeTaskStatus, formatTaskShortTitle };
import * as usersDevicesQuotas from './repos/users-devices-quotas.js';
import * as agentsTrays from './repos/agents-trays.js';
import * as transcript from './repos/transcript.js';
import * as settingsLocale from './repos/settings-locale.js';
import * as tasksHabitsLibrary from './repos/tasks-habits-library.js';
import * as usageInbox from './repos/usage-inbox.js';
import * as orchestration from './repos/orchestration.js';
import * as memoryV3 from './repos/memory-v3.js';

export class HostDatabase {
  readonly db: Database.Database;

  readonly dataDir: string;

  readonly dbPath: string;

  readonly agentsDir: string;

  readonly userMemoryDir: string;

  readonly voiceCacheDir: string;

  readonly linkPreviewCacheDir: string;

  readonly search: SearchIndex;

  readonly snapshotEpoch: number = Date.now();

  private snapshotSeqCounter = 0;

  onTaskCompleted?: (agentId: string, task: { id: string; title: string; status: string }) => void;

  getLiveWorkersForAgent?: (agentId: string) => Array<{
    kind: string;
    workId: string;
    title: string;
    status: string;
    elapsedMs: number;
    toolCallCount: number;
    lastActivity: string;
    stalled: boolean;
    model?: string;
    startedAtMs?: number;
    background?: boolean;
  }>;

  getLiveBackgroundJobsForAgent?: (agentId: string) => Array<{
    jobId: string;
    agentId: string;
    command: string;
    status: string;
    startedAtMs: number;
    endedAtMs?: number;
    exitCode?: number | null;
    outputBytes?: number;
    cwd?: string;
    pid?: number;
  }>;

  getLiveStepForAgent?: (agentId: string) => {
    stepIndex: number;
    toolName?: string;
    detail?: string;
    label?: string;
    taskSummary?: string;
    startedAtMs: number;
  } | null;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.agentsDir = path.join(this.dataDir, 'agents');
    fs.mkdirSync(this.agentsDir, { recursive: true });
    this.userMemoryDir = path.join(this.dataDir, 'user-memory');
    fs.mkdirSync(this.userMemoryDir, { recursive: true });
    this.voiceCacheDir = path.join(this.dataDir, 'voice-cache');
    fs.mkdirSync(this.voiceCacheDir, { recursive: true });
    this.linkPreviewCacheDir = path.join(this.dataDir, 'link-preview-cache');
    fs.mkdirSync(this.linkPreviewCacheDir, { recursive: true });
    this.dbPath = path.join(this.dataDir, 'host.db');
    this.db = openSqlite(this.dbPath);
    this.search = new SearchIndex(this.db);
    this.ensureR14SchemaAndIndexes();
    this.seedDefaults();
    this.runMemoryV3MigrationIfNeeded();
  }

  private ensureR14SchemaAndIndexes(): void {
    try {
      const cols = this.db.prepare('PRAGMA table_info(webhooks)').all() as { name: string }[];
      if (!cols.some((c) => c.name === 'direction')) {
        this.db.exec("ALTER TABLE webhooks ADD COLUMN direction TEXT NOT NULL DEFAULT 'both'");
      }
      if (!cols.some((c) => c.name === 'events_json')) {
        this.db.exec('ALTER TABLE webhooks ADD COLUMN events_json TEXT NOT NULL DEFAULT \'["*"]\'');
      }
    } catch {
      // ignore for schema compatibility
    }

    try {
      const compCols = this.db.prepare('PRAGMA table_info(registered_computers)').all() as { name: string }[];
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
        if (!compColNames.has(col)) this.db.exec(ddl);
      }
    } catch {
      // ignore for schema compatibility
    }

    const indexStatements = [
      'CREATE INDEX IF NOT EXISTS idx_webhooks_agent_enabled ON webhooks(agent_id, enabled)',
      'CREATE INDEX IF NOT EXISTS idx_plugins_enabled ON plugins(enabled)',
      'CREATE INDEX IF NOT EXISTS idx_transcript_agent_ts ON transcript_entries(agent_id, timestamp_ms)',
      'CREATE INDEX IF NOT EXISTS idx_transcript_agent_branched_kind_seq ON transcript_entries(agent_id, branched, kind, seq DESC)',
    ];
    for (const ddl of indexStatements) {
      try {
        this.db.exec(ddl);
      } catch {
        // table/column may not exist in older or partial schemas
      }
    }
  }

  close(): void {
    this.db.close();
  }

  private seedDefaults(): void {
    const now = Date.now();
    const existingSettings = this.db.prepare('SELECT scope FROM host_settings WHERE scope = ?').get('global');
    if (!existingSettings) {
      this.db
        .prepare('INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?)')
        .run('global', JSON.stringify(DEFAULT_HOST_SETTINGS), now);
    }

    const existingModel = this.db.prepare('SELECT id FROM model_config WHERE id = 1').get();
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
      this.db
        .prepare(
          'INSERT INTO model_config (id, config_json, revision, reload_status, updated_at_iso) VALUES (1, ?, 1, ?, ?)',
        )
        .run(JSON.stringify(defaultModelCfg), 'ok', new Date(now).toISOString());
    }

    const existingSuggestions = this.db.prepare('SELECT scope FROM host_settings WHERE scope = ?').get('suggestions');
    if (!existingSuggestions) {
      this.db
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

    const existingComputerControl = this.getJsonScope<{ enabled?: boolean }>('computer_control', {});
    if (typeof existingComputerControl?.enabled !== 'boolean') {
      const legacyCua = this.db.prepare('SELECT enabled FROM plugins WHERE id = ?').get('cua-driver') as
        | { enabled: number }
        | undefined;
      this.setJsonScope('computer_control', {
        enabled: legacyCua ? Boolean(legacyCua.enabled) : true,
      });
    }
  }

  nextSnapshotSeq(): number {
    return ++this.snapshotSeqCounter;
  }

  countUsers(): number {
    return usersDevicesQuotas.countUsers(this);
  }

  hasAdminUser(): boolean {
    return usersDevicesQuotas.hasAdminUser(this);
  }

  getUserById(id: string): UserRow | null {
    return usersDevicesQuotas.getUserById(this, id);
  }

  getUserByUsername(username: string): UserRow | null {
    return usersDevicesQuotas.getUserByUsername(this, username);
  }

  getFirstAdminUser(): UserRow | null {
    return usersDevicesQuotas.getFirstAdminUser(this);
  }

  listUsers(): UserRow[] {
    return usersDevicesQuotas.listUsers(this);
  }

  insertUser(user: UserRow): void {
    usersDevicesQuotas.insertUser(this, user);
  }

  updateUserProfile(userId: string, patch: { displayName?: string; avatarDataUrl?: string | null }): UserRow | null {
    return usersDevicesQuotas.updateUserProfile(this, userId, patch);
  }

  updateUserPassword(userId: string, passwordHash: string): void {
    usersDevicesQuotas.updateUserPassword(this, userId, passwordHash);
  }

  updateUserAdmin(userId: string, patch: { displayName?: string; role?: UserRole }): UserRow | null {
    return usersDevicesQuotas.updateUserAdmin(this, userId, patch);
  }

  deleteUser(userId: string): boolean {
    return usersDevicesQuotas.deleteUser(this, userId);
  }

  countActiveDevices(): number {
    return usersDevicesQuotas.countActiveDevices(this);
  }

  getDeviceByTokenHash(tokenHash: string): DeviceRow | null {
    return usersDevicesQuotas.getDeviceByTokenHash(this, tokenHash);
  }

  getDeviceById(id: string): DeviceRow | null {
    return usersDevicesQuotas.getDeviceById(this, id);
  }

  findDeviceByInstall(platform: string, clientDeviceId: string, userId: string): DeviceRow | null {
    return usersDevicesQuotas.findDeviceByInstall(this, platform, clientDeviceId, userId);
  }

  upsertDevice(dev: DeviceRow): void {
    usersDevicesQuotas.upsertDevice(this, dev);
  }

  touchDevice(deviceId: string): void {
    usersDevicesQuotas.touchDevice(this, deviceId);
  }

  revokeDevice(deviceId: string): void {
    usersDevicesQuotas.revokeDevice(this, deviceId);
  }

  deleteDevice(deviceId: string): boolean {
    return usersDevicesQuotas.deleteDevice(this, deviceId);
  }

  deleteRevokedDevices(): number {
    return usersDevicesQuotas.deleteRevokedDevices(this);
  }

  revokeOtherDevices(userId: string, exceptDeviceId: string | null): number {
    return usersDevicesQuotas.revokeOtherDevices(this, userId, exceptDeviceId);
  }

  deleteAdminSessionsForUser(userId: string, exceptSessionHash?: string | null): number {
    return usersDevicesQuotas.deleteAdminSessionsForUser(this, userId, exceptSessionHash);
  }

  listDevices(userId?: string): DeviceRow[] {
    return usersDevicesQuotas.listDevices(this, userId);
  }

  getUserQuota(userId: string): {
    userId: string;
    enabled: boolean;
    allowedProfileIds: string[] | null;
    allowedProviderIds: string[] | null;
    dailySpendLimitUsd: number | null;
    monthlySpendLimitUsd: number | null;
    dailyTokenLimit: number | null;
    concurrencyLimit: number | null;
    mediaRpmLimit: number | null;
    updatedAtMs: number;
  } {
    return usersDevicesQuotas.getUserQuota(this, userId);
  }

  setUserQuota(userId: string, patch: {
      enabled?: boolean;
      allowedProfileIds?: string[] | null;
      allowedProviderIds?: string[] | null;
      dailySpendLimitUsd?: number | null;
      monthlySpendLimitUsd?: number | null;
      dailyTokenLimit?: number | null;
      concurrencyLimit?: number | null;
      mediaRpmLimit?: number | null;
    }) {
    return usersDevicesQuotas.setUserQuota(this, userId, patch);
  }

  getUserSpendAndTokens(userId: string, sinceMs: number): { spendUsd: number; totalTokens: number } {
    return usersDevicesQuotas.getUserSpendAndTokens(this, userId, sinceMs);
  }

  getProviderSpendUsd(providerId: string, sinceMs: number): number {
    return usersDevicesQuotas.getProviderSpendUsd(this, providerId, sinceMs);
  }

  getAgentRecord(id: string): AgentRecord | null {
    return agentsTrays.getAgentRecord(this, id);
  }

  signAvatarUrl(agentId: string, version: number | string): string {
    return agentsTrays.signAvatarUrl(this, agentId, version);
  }

  verifyAvatarSig(agentId: string, version: number | string | null | undefined, sig: string | null | undefined): boolean {
    return agentsTrays.verifyAvatarSig(this, agentId, version, sig);
  }

  listOwnedAgentRecords(userId: string): AgentRecord[] {
    return agentsTrays.listOwnedAgentRecords(this, userId);
  }

  listAllAgentRecords(filter?: { ownerUserId?: string }): AgentRecord[] {
    return agentsTrays.listAllAgentRecords(this, filter);
  }

  listAgentRecordsForUser(userId: string, _role: UserRole): AgentRecord[] {
    return agentsTrays.listAgentRecordsForUser(this, userId, _role);
  }

  canUserAccessAgent(userId: string, _role: UserRole, agentId: string): AgentRecord | null {
    return agentsTrays.canUserAccessAgent(this, userId, _role, agentId);
  }

  insertAgent(rec: AgentRecord, memberIds: string[] = []): void {
    agentsTrays.insertAgent(this, rec, memberIds);
  }

  updateAgentFields(id: string, patch: Partial<AgentRecord>): AgentRecord | null {
    return agentsTrays.updateAgentFields(this, id, patch);
  }

  setActiveAgent(id: string): void {
    agentsTrays.setActiveAgent(this, id);
  }

  deleteAgents(ids: string[]): string[] {
    return agentsTrays.deleteAgents(this, ids);
  }

  getGroupMemberIds(groupId: string): string[] {
    return agentsTrays.getGroupMemberIds(this, groupId);
  }

  setGroupMembers(groupId: string, memberIds: string[]): void {
    agentsTrays.setGroupMembers(this, groupId, memberIds);
  }

  toAgentSummary(rec: AgentRecord, slimAvatar = false): AgentSummary {
    return agentsTrays.toAgentSummary(this, rec, slimAvatar);
  }

  getMainAgentId(userId: string): string | null {
    return agentsTrays.getMainAgentId(this, userId);
  }

  setMainAgentId(userId: string, agentId: string | null): void {
    agentsTrays.setMainAgentId(this, userId, agentId);
  }

  listTrays(userId: string) {
    return agentsTrays.listTrays(this, userId);
  }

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
  }

  dismissTray(userId: string, trayId: string): void {
    agentsTrays.dismissTray(this, userId, trayId);
  }

  clearTrays(userId: string): void {
    agentsTrays.clearTrays(this, userId);
  }

  nextSeq(agentId: string): number {
    return transcript.nextSeq(this, agentId);
  }

  getLatestVisibleBotEntryTimestampMsAfterSeq(agentId: string, afterSeq: number): number | null {
    return transcript.getLatestVisibleBotEntryTimestampMsAfterSeq(this, agentId, afterSeq);
  }

  getLatestVisibleBotReplyAfterSeq(agentId: string, afterSeq: number): { timestampMs: number; preview: string } | null {
    return transcript.getLatestVisibleBotReplyAfterSeq(this, agentId, afterSeq);
  }

  listBotPostsAfterSeq(agentId: string, afterSeq: number): Array<{ authorId: string | null; text: string }> {
    return transcript.listBotPostsAfterSeq(this, agentId, afterSeq);
  }

  appendTranscriptEntry(agentId: string, entry: TolerantTranscriptEntry): TolerantTranscriptEntry {
    return transcript.appendTranscriptEntry(this, agentId, entry);
  }

  updateTranscriptEntry(agentId: string, entry: TolerantTranscriptEntry, opts?: { skipSearchIndex?: boolean; knownSeq?: number; knownTimestampMs?: number }): TolerantTranscriptEntry {
    return transcript.updateTranscriptEntry(this, agentId, entry, opts);
  }

  getTranscriptEntry(agentId: string, entryId: string): TolerantTranscriptEntry | null {
    return transcript.getTranscriptEntry(this, agentId, entryId);
  }

  getTranscriptTail(agentId: string, beforeSeq?: number, limit = 500): { entries: TolerantTranscriptEntry[]; nextBeforeSeq?: number } {
    return transcript.getTranscriptTail(this, agentId, beforeSeq, limit);
  }

  getPromptBaseline(cacheKey: string): {
    cacheKey: string;
    agentId: string;
    staticDigest: string;
    pinnedSystemPrompt: string;
    initialRuntimeDigest: string;
    lastRuntimeSectionsJson: string;
    lastRuntimeDigest: string;
    updatedAtMs: number;
  } | null {
    return transcript.getPromptBaseline(this, cacheKey);
  }

  upsertPromptBaseline(row: {
    cacheKey: string;
    agentId: string;
    staticDigest: string;
    pinnedSystemPrompt: string;
    initialRuntimeDigest: string;
    lastRuntimeSectionsJson: string;
    lastRuntimeDigest: string;
    updatedAtMs?: number;
  }): void {
    transcript.upsertPromptBaseline(this, row);
  }

  clearPromptBaselines(agentId: string): void {
    transcript.clearPromptBaselines(this, agentId);
  }

  clearPromptBaselinesForUser(userId: string): void {
    transcript.clearPromptBaselinesForUser(this, userId);
  }

  getLatestActiveCompaction(agentId: string): { seq: number; id: string; summary: string; compactedThroughSeq?: number; timestampMs?: number } | null {
    return transcript.getLatestActiveCompaction(this, agentId);
  }

  getActiveTranscriptAfterSeq(agentId: string, afterSeq: number, limit = 200, opts?: { windowStride?: number; excludeTurnMarkers?: boolean }): TolerantTranscriptEntry[] {
    return transcript.getActiveTranscriptAfterSeq(this, agentId, afterSeq, limit, opts);
  }

  getTranscriptWindowForDisplay(agentId: string, beforeSeq?: number, limit = 80): { entries: TolerantTranscriptEntry[]; nextBeforeSeq?: number } {
    return transcript.getTranscriptWindowForDisplay(this, agentId, beforeSeq, limit);
  }

  getAgentExchange(agentId: string, peerAgentId: string, limit = 100): TolerantTranscriptEntry[] {
    return transcript.getAgentExchange(this, agentId, peerAgentId, limit);
  }

  deleteTranscriptEntries(agentId: string, ids: string[]): string[] {
    return transcript.deleteTranscriptEntries(this, agentId, ids);
  }

  countTranscriptEntries(agentId: string): number {
    return transcript.countTranscriptEntries(this, agentId);
  }

  markBranchedAfter(agentId: string, toEntryId: string): boolean {
    return transcript.markBranchedAfter(this, agentId, toEntryId);
  }

  markBranchedAfterReturningIds(agentId: string, toEntryId: string): { ok: boolean; branchedIds: string[] } {
    return transcript.markBranchedAfterReturningIds(this, agentId, toEntryId);
  }

  markBranchedFromSeq(agentId: string, minSeq: number, compactionBoundarySeq?: number): string[] {
    return transcript.markBranchedFromSeq(this, agentId, minSeq, compactionBoundarySeq);
  }

  restoreCompactionArchivedEntries(): CompactionArchiveRestoreReport {
    return transcript.restoreCompactionArchivedEntries(this);
  }

  expirePendingApprovalsForEntries(agentId: string, entryIds: string[]): number {
    return transcript.expirePendingApprovalsForEntries(this, agentId, entryIds);
  }

  recomputeLastActivityAt(agentId: string): AgentRecord | null {
    return transcript.recomputeLastActivityAt(this, agentId);
  }

  searchTranscriptEntries(params: {
    agents: AgentRecord[];
    query: string;
    limit: number;
    cursorOffset: number;
    beforeSeq?: number;
    singleAgentId?: string;
    perBotCap?: number;
  }): { matches: SearchHitRow[]; nextCursor?: string; scannedUntilMs?: number; isComplete: boolean; nextBeforeSeq?: number } {
    return transcript.searchTranscriptEntries(this, params);
  }

  searchMediaEntries(params: {
    allowedAgentIds: string[];
    query?: string;
    kinds?: Set<string> | null;
    limit: number;
    cursorOffset: number;
  }) {
    return transcript.searchMediaEntries(this, params);
  }

  listCanvasAnnotations(canvasId: string): Array<{
    id: string;
    canvasId: string;
    userId: string;
    xPct: number;
    yPct: number;
    selector: string;
    comment: string;
    status: 'open' | 'resolved';
    createdAtMs: number;
  }> {
    return transcript.listCanvasAnnotations(this, canvasId);
  }

  createCanvasAnnotation(input: {
    canvasId: string;
    userId: string;
    xPct: number;
    yPct: number;
    selector?: string;
    comment: string;
  }) {
    return transcript.createCanvasAnnotation(this, input);
  }

  updateCanvasAnnotationStatus(canvasId: string, annotationId: string, status: 'open' | 'resolved') {
    return transcript.updateCanvasAnnotationStatus(this, canvasId, annotationId, status);
  }

  deleteCanvasAnnotation(canvasId: string, annotationId: string): boolean {
    return transcript.deleteCanvasAnnotation(this, canvasId, annotationId);
  }

  clearTranscript(agentId: string): void {
    transcript.clearTranscript(this, agentId);
  }

  getHostSettings(userId: string): HostSettings {
    return settingsLocale.getHostSettings(this, userId);
  }

  setHostSettings(userId: string, role: UserRole, patch: Record<string, unknown>): { settings: HostSettings; fields: string[]; userScopedOnly: boolean } {
    return settingsLocale.setHostSettings(this, userId, role, patch);
  }

  setDeviceLocale(deviceId: string, rawLocale: string): SupportedLocale {
    return settingsLocale.setDeviceLocale(this, deviceId, rawLocale);
  }

  getDeviceLocale(deviceId: string): SupportedLocale | undefined {
    return settingsLocale.getDeviceLocale(this, deviceId);
  }

  resolveUserPreferredLocale(userId: string, opts?: { deviceId?: string; fallbackLocale?: string }): SupportedLocale {
    return settingsLocale.resolveUserPreferredLocale(this, userId, opts);
  }

  getAgentMemoryPath(agentId: string): string {
    return settingsLocale.getAgentMemoryPath(this, agentId);
  }

  getUserMemoryPath(userId?: string): string {
    return settingsLocale.getUserMemoryPath(this, userId);
  }

  getAgentMemory(agentId: string): { agentId: string; content: string; updatedAtMs: number } {
    return settingsLocale.getAgentMemory(this, agentId);
  }

  setAgentMemory(agentId: string, content: string): { agentId: string; content: string; updatedAtMs: number } {
    return settingsLocale.setAgentMemory(this, agentId, content);
  }

  getUserMemory(userId: string): { userId: string; content: string; updatedAtMs: number } {
    return settingsLocale.getUserMemory(this, userId);
  }

  setUserMemory(userId: string, content: string): { userId: string; content: string; updatedAtMs: number } {
    return settingsLocale.setUserMemory(this, userId, content);
  }

  setJsonScope(scope: string, val: unknown, opts?: { requireWrite?: boolean }): void {
    settingsLocale.setJsonScope(this, scope, val, opts);
  }

  getModelConfigRow(): {
    config: ModelRoutingConfig;
    revision: number;
    status: string;
    error: string | null;
    updatedAt: string;
  } {
    return settingsLocale.getModelConfigRow(this);
  }

  saveModelConfig(config: ModelRoutingConfig, status = 'ok', error: string | null = null): {
    revision: number;
    status: string;
    error: string | null;
    updatedAt: string;
  } {
    return settingsLocale.saveModelConfig(this, config, status, error);
  }

  mutateModelConfig<T = void>(updater: (config: ModelRoutingConfig) => {
      config: ModelRoutingConfig;
      result?: T;
      status?: string;
      error?: string | null;
    }): {
    revision: number;
    status: string;
    error: string | null;
    updatedAt: string;
    config: ModelRoutingConfig;
    result: T;
  } {
    return settingsLocale.mutateModelConfig(this, updater);
  }

  listAgentTasks(agentId: string): AgentTaskRow[] {
    return tasksHabitsLibrary.listAgentTasks(this, agentId);
  }

  recomputeActiveProgress(agentId: string): Record<string, unknown> | null {
    return tasksHabitsLibrary.recomputeActiveProgress(this, agentId);
  }

  getAgentProgressSnapshot(agentId: string) {
    return tasksHabitsLibrary.getAgentProgressSnapshot(this, agentId);
  }

  getTasksOverview(userId: string, role: UserRole) {
    return tasksHabitsLibrary.getTasksOverview(this, userId, role);
  }

  mutateAgentTask(agentId: string, payload: {
      op: string;
      id?: string;
      key?: string;
      title?: string;
      status?: string;
      notes?: string;
      done?: boolean;
      read?: boolean;
      pinned?: boolean;
    }) {
    return tasksHabitsLibrary.mutateAgentTask(this, agentId, payload);
  }

  recordSuggestionHabit(userId: string, agentId: string, text: string, action: 'send' | 'tap' | 'dismiss'): void {
    tasksHabitsLibrary.recordSuggestionHabit(this, userId, agentId, text, action);
  }

  listSuggestionHabits(userId: string, agentId?: string, limit = 100): SuggestionHabitRow[] {
    return tasksHabitsLibrary.listSuggestionHabits(this, userId, agentId, limit);
  }

  clearSuggestionHabits(userId: string): number {
    return tasksHabitsLibrary.clearSuggestionHabits(this, userId);
  }

  listLibraryPins(agentId: string): LibraryPinRow[] {
    return tasksHabitsLibrary.listLibraryPins(this, agentId);
  }

  setLibraryPin(params: {
    agentId: string;
    userId: string;
    targetKind: LibraryPinRow['targetKind'];
    targetId: string;
    pinned: boolean;
    title?: string;
    subtitle?: string;
    metadata?: Record<string, unknown>;
  }): { pinned: boolean; pin: LibraryPinRow | null; pins: LibraryPinRow[] } {
    return tasksHabitsLibrary.setLibraryPin(this, params);
  }

  deleteLibraryPin(pinId: string): LibraryPinRow | null {
    return tasksHabitsLibrary.deleteLibraryPin(this, pinId);
  }

  listLibraryDocs(agentId: string): LibraryDocRow[] {
    return tasksHabitsLibrary.listLibraryDocs(this, agentId);
  }

  getLibraryDoc(id: string): LibraryDocRow | null {
    return tasksHabitsLibrary.getLibraryDoc(this, id);
  }

  createLibraryDoc(params: {
    agentId: string;
    userId: string;
    title: string;
    content: string;
    format?: string;
  }): LibraryDocRow {
    return tasksHabitsLibrary.createLibraryDoc(this, params);
  }

  updateLibraryDoc(id: string, patch: { title?: string; content?: string; format?: string }): LibraryDocRow | null {
    return tasksHabitsLibrary.updateLibraryDoc(this, id, patch);
  }

  deleteLibraryDoc(id: string): boolean {
    return tasksHabitsLibrary.deleteLibraryDoc(this, id);
  }

  getJsonScope<T>(scope: string, fallback: T): T {
    return tasksHabitsLibrary.getJsonScope(this, scope, fallback);
  }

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
  }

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
  }

  createActivityItem(params: {
    userId: string;
    agentId?: string | null;
    kind: string;
    title: string;
    body?: string;
    payload?: Record<string, unknown>;
  }) {
    return usageInbox.createActivityItem(this, params);
  }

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
  }

  listActivityInbox(userId: string, opts: { status?: string; unreadOnly?: boolean; agentId?: string; limit?: number } = {}) {
    return usageInbox.listActivityInbox(this, userId, opts);
  }

  markActivityRead(userId: string, itemId?: string): number {
    return usageInbox.markActivityRead(this, userId, itemId);
  }

  resolveActivityItem(userId: string, itemId: string, resolution?: string): boolean {
    return usageInbox.resolveActivityItem(this, userId, itemId, resolution);
  }

  markAgentActivityRead(userId: string, agentId: string, opts?: { includeApprovals?: boolean }): number {
    return usageInbox.markAgentActivityRead(this, userId, agentId, opts);
  }

  resolveApprovalActivityItems(userId: string, agentId: string, entryId?: string, resolution?: string): number {
    return usageInbox.resolveApprovalActivityItems(this, userId, agentId, entryId, resolution);
  }

  reconcileStaleApprovalActivities(): number {
    return usageInbox.reconcileStaleApprovalActivities(this);
  }

  setActivityItemState(userId: string, itemId: string, state: 'unread' | 'read' | 'resolved', resolution?: string) {
    return usageInbox.setActivityItemState(this, userId, itemId, state, resolution);
  }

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
  }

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
  }

  upsertSubagentSession(row: Omit<SubagentSessionRow, 'updatedAtMs'> & { updatedAtMs?: number }): SubagentSessionRow {
    return orchestration.upsertSubagentSession(this, row);
  }

  getSubagentSession(id: string): SubagentSessionRow | null {
    return orchestration.getSubagentSession(this, id);
  }

  listSubagentSessionsForParent(parentAgentId: string, limit = 50): SubagentSessionRow[] {
    return orchestration.listSubagentSessionsForParent(this, parentAgentId, limit);
  }

  listSubagentSessionsForConversation(conversationAgentId: string, limit = 50): SubagentSessionRow[] {
    return orchestration.listSubagentSessionsForConversation(this, conversationAgentId, limit);
  }

  deleteSubagentSession(id: string): boolean {
    return orchestration.deleteSubagentSession(this, id);
  }

  pruneOldSubagentSessions(parentAgentId: string, keep = 50): number {
    return orchestration.pruneOldSubagentSessions(this, parentAgentId, keep);
  }

  createTeamTask(params: {
    conversationAgentId: string;
    title: string;
    description?: string;
    dependsOn?: string[];
  }): TeamTaskRow {
    return orchestration.createTeamTask(this, params);
  }

  listTeamTasks(conversationAgentId: string): TeamTaskRow[] {
    return orchestration.listTeamTasks(this, conversationAgentId);
  }

  claimTeamTask(conversationAgentId: string, taskId: string, ownerId: string, expectedVersion?: number): { ok: boolean; task?: TeamTaskRow; error?: string } {
    return orchestration.claimTeamTask(this, conversationAgentId, taskId, ownerId, expectedVersion);
  }

  completeTeamTask(conversationAgentId: string, taskId: string, result?: string): { ok: boolean; task?: TeamTaskRow; error?: string } {
    return orchestration.completeTeamTask(this, conversationAgentId, taskId, result);
  }

  blockTeamTask(conversationAgentId: string, taskId: string, reason?: string): { ok: boolean; task?: TeamTaskRow; error?: string } {
    return orchestration.blockTeamTask(this, conversationAgentId, taskId, reason);
  }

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
  }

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
  }

  getAgentWorkingState(agentId: string): {
    touchedFiles: string[];
    verifications: Array<{ command: string; passed: boolean; summary: string; atMs: number }>;
    keyDecisions: string[];
    activeConstraints: string[];
    updatedAtMs?: number;
  } | null {
    return orchestration.getAgentWorkingState(this, agentId);
  }

  upsertAgentWorkingState(agentId: string, state: {
      touchedFiles: string[];
      verifications: Array<{ command: string; passed: boolean; summary: string; atMs: number }>;
      keyDecisions: string[];
      activeConstraints: string[];
    }): void {
    orchestration.upsertAgentWorkingState(this, agentId, state);
  }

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
  }

  upsertAgentGoal(goal: {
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
  }) {
    return orchestration.upsertAgentGoal(this, goal);
  }

  clearAgentGoal(agentId: string): void {
    orchestration.clearAgentGoal(this, agentId);
  }

  recordTurnFileSnapshot(row: TurnFileSnapshotRow): void {
    orchestration.recordTurnFileSnapshot(this, row);
  }

  listTurnFileSnapshots(agentId: string, limit = 100): TurnFileSnapshotRow[] {
    return orchestration.listTurnFileSnapshots(this, agentId, limit);
  }

  listTurnFileSnapshotsForRequests(agentId: string, requestIds: readonly string[]): TurnFileSnapshotRow[] {
    return orchestration.listTurnFileSnapshotsForRequests(this, agentId, requestIds);
  }

  deleteTurnFileSnapshots(agentId: string, ids?: readonly string[]): number {
    return orchestration.deleteTurnFileSnapshots(this, agentId, ids);
  }

  getMemoryItemById(id: string): MemoryItemRow | null {
    return memoryV3.getMemoryItemById(this, id);
  }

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
  }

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
  }

  supersedeMemoryItem(oldId: string, newId: string, nowMs = Date.now()): boolean {
    return memoryV3.supersedeMemoryItem(this, oldId, newId, nowMs);
  }

  reinforceMemoryItem(id: string, nowMs = Date.now(), addEntryIds: string[] = []): MemoryItemRow | null {
    return memoryV3.reinforceMemoryItem(this, id, nowMs, addEntryIds);
  }

  deleteMemoryItem(id: string): boolean {
    return memoryV3.deleteMemoryItem(this, id);
  }

  deleteMemoryItemsForOwner(scope: 'agent' | 'user', ownerId: string): number {
    return memoryV3.deleteMemoryItemsForOwner(this, scope, ownerId);
  }

  runMemoryV3MigrationIfNeeded(): void {
    memoryV3.runMemoryV3MigrationIfNeeded(this);
  }

  listMemoryItems(params: {
    owners: Array<{ scope: 'agent' | 'user'; ownerId: string }>;
    status?: MemoryStatus | 'all';
    category?: MemoryCategory | string;
    limit?: number;
  }): MemoryItemRow[] {
    return memoryV3.listMemoryItems(this, params);
  }

  listMemoryItemsForOwners(owners: Array<{ scope: 'agent' | 'user'; ownerId: string }>, limit = 250): MemoryItemRow[] {
    return memoryV3.listMemoryItemsForOwners(this, owners, limit);
  }

  getMemoryExtractionCursor(agentId: string): MemoryExtractionCursorRow {
    return memoryV3.getMemoryExtractionCursor(this, agentId);
  }

  upsertMemoryExtractionCursor(agentId: string, patch: Partial<Omit<MemoryExtractionCursorRow, 'agentId' | 'updatedAtMs'>>): MemoryExtractionCursorRow {
    return memoryV3.upsertMemoryExtractionCursor(this, agentId, patch);
  }

  getMemoryStats(): {
    totalActive: number;
    totalArchived: number;
    totalSuperseded: number;
    agentActive: number;
    userActive: number;
  } {
    return memoryV3.getMemoryStats(this);
  }

  getMemoryConfigRaw(): RawMemoryConfig {
    return memoryV3.getMemoryConfigRaw(this);
  }

  getMemoryConfigPublic(): MemoryExtractionSettings {
    return memoryV3.getMemoryConfigPublic(this);
  }

  getExternalMemoryApiKey(): string | null {
    return memoryV3.getExternalMemoryApiKey(this);
  }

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
      allowLocalhost?: boolean;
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
  }

  getAgentMemoryPolicy(agentId: string): AgentMemoryPolicy {
    return memoryV3.getAgentMemoryPolicy(this, agentId);
  }

  setAgentMemoryPolicy(agentId: string, patch: Partial<AgentMemoryPolicy>): AgentMemoryPolicy {
    return memoryV3.setAgentMemoryPolicy(this, agentId, patch);
  }

  setAgentMemoryLearnEnabled(agentId: string, learnEnabled: boolean): boolean {
    return memoryV3.setAgentMemoryLearnEnabled(this, agentId, learnEnabled);
  }

  isAgentMemoryLearnEnabled(agentId: string): boolean {
    return memoryV3.isAgentMemoryLearnEnabled(this, agentId);
  }

  searchMemoryItemsFts(owners: Array<{ scope: 'agent' | 'user'; ownerId: string }>, query: string, limit = 60): Map<string, number> {
    return memoryV3.searchMemoryItemsFts(this, owners, query, limit);
  }
}
