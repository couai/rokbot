import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import type Database from 'better-sqlite3';
import { derivePendingAction, normaliseTranscriptEntry, type AgentSummary, type LastEntry, type PendingAction, type PushMessageContent, type TolerantTranscriptEntry } from '@rokbot/protocol';
import { newToken } from '../../util/ids.js';
import { stripThinkTagBlocks } from '../../kernel/providers/think-tag-filter.js';
import { hasVisibleText, stripInvisibleChars } from '../../util/silent-reply.js';
import { uuid } from '../../util/ids.js';
import { harmonyRunScope, recordHarmonyRunState, type HarmonyRunOutcome } from '../harmony-runs.js';
import type { UserRole, AgentDirectoryEntry, AgentRecord, UserRow } from '../db-types.js';
import { normalizeAvatarStyle, formatTaskShortTitle, isChatEntry, extensionToKind, safeJsonParse, LEGACY_TASK_COUNTER_RE, pickLeadOpenTask } from '../db-helpers.js';
import type { BoundOperation, SqliteStore, JsonScopes, ProgressHooks } from './context.js';
import type { SearchIndex } from '../search.js';
import type { deleteMemoryItemsForOwner } from './memory-v3.js';
import type { listAgentTasks } from './tasks-habits-library.js';
import type { getTranscriptTail } from './transcript.js';
import { invalidateAgentMemoryDiskCache } from './settings-locale.js';
import type { getUserById } from './users-devices-quotas.js';

interface AgentStore extends SqliteStore, JsonScopes, Pick<ProgressHooks, 'getLiveWorkersForAgent' | 'getLiveBackgroundJobsForAgent'> {
  readonly search: Pick<SearchIndex, 'removeAgent'>;
  readonly snapshotEpoch: number;
  nextSnapshotSeq(): number;
  deleteMemoryItemsForOwner: BoundOperation<typeof deleteMemoryItemsForOwner>;
  getAgentRecord: BoundOperation<typeof getAgentRecord>;
  getGroupMemberIds: BoundOperation<typeof getGroupMemberIds>;
  getMainAgentId: BoundOperation<typeof getMainAgentId>;
  getTranscriptTail: BoundOperation<typeof getTranscriptTail>;
  getUserById: BoundOperation<typeof getUserById>;
  listAgentTasks: BoundOperation<typeof listAgentTasks>;
  listOwnedAgentRecords: BoundOperation<typeof listOwnedAgentRecords>;
  signAvatarUrl: BoundOperation<typeof signAvatarUrl>;
}

interface TranscriptSummarySlice {
  lastEntry: LastEntry | null;
  lastMessageId: string | null;
  lastMessagePreview: string | null;
  lastMessagePreviewSource: 'user' | 'assistant' | null;
  lastMessageAuthorId: string | null;
  lastMessageAt: number | null;
  pushMessageContent: PushMessageContent | null;
  newestEntryId: string | null;
  pendingAction: PendingAction | null;
}

interface TranscriptSummaryCacheEntry {
  value: TranscriptSummarySlice;
  dataVersion: number;
  pendingActionExpiresAtMs: number | null;
  newestSeq: number;
  safeNonChatShiftsRemaining: number;
  dirtyNewestOnly: boolean;
}

interface AgentRepoCache {
  triggersActive: boolean;
  txTriggersActive: boolean;
  triggersAttempted: boolean;
  avatarSecret: { key: string; cachedAtMs: number; expiresAtMs: number } | null;
  mainAgentByUser: Map<string, { value: string | null; cachedAtMs: number; expiresAtMs: number }>;
  userById: Map<string, { value: UserRow | null; cachedAtMs: number; expiresAtMs: number }>;
  transcriptSummaryByAgent: Map<string, TranscriptSummaryCacheEntry>;
}

interface AvatarFileCacheEntry {
  avatarVersion: number;
  exists: boolean;
  mtimeMs: number;
  size: number;
  dataUrl: string | null;
}

const MAX_USER_CACHE_ENTRIES = 512;
const MAX_TRANSCRIPT_SUMMARY_CACHE_ENTRIES = 512;
const MAX_AVATAR_CACHE_ENTRIES = 256;
const TRIGGER_CACHE_TTL_MS = 30_000;
const FALLBACK_CACHE_TTL_MS = 2_000;

const TAIL_EXCLUDED_KINDS = new Set(['reasoning', 'thinking', 'runtime-context']);
const SUMMARY_RELEVANT_KINDS = new Set([
  'message',
  'send-message',
  'user-attachment',
  'approval',
  'form',
  'render-card',
  'agent-message',
  'voice-call',
  'voice-call-receipt',
]);

const dbRepoCaches = new WeakMap<Database.Database, AgentRepoCache>();
const avatarFileCache = new Map<string, AvatarFileCacheEntry>();

function getDbDataVersion(db: Database.Database | undefined | null): number {
  if (!db) return 0;
  try {
    if (typeof db.pragma === 'function') {
      const v = db.pragma('data_version', { simple: true });
      return typeof v === 'number' ? v : Number(v ?? 0);
    }
    const row = db.prepare('PRAGMA data_version').get() as { data_version?: number } | undefined;
    return Number(row?.data_version ?? 0);
  } catch {
    return 0;
  }
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function getRepoCache(db: Database.Database): AgentRepoCache {
  let cache = dbRepoCaches.get(db);
  if (!cache) {
    cache = {
      triggersActive: false,
      txTriggersActive: false,
      triggersAttempted: false,
      avatarSecret: null,
      mainAgentByUser: new Map(),
      userById: new Map(),
      transcriptSummaryByAgent: new Map(),
    };
    dbRepoCaches.set(db, cache);
  }
  if (!cache.triggersAttempted) {
    cache.triggersAttempted = true;
    const sqlite = db as Partial<Pick<Database.Database, 'function' | 'exec'>>;
    if (typeof sqlite.function === 'function' && typeof sqlite.exec === 'function') {
      try {
        sqlite.function('__rokbot_agents_hs_inv', (scope: unknown) => {
          if (typeof scope !== 'string') return 0;
          if (scope === 'avatar_ticket_secret') {
            cache!.avatarSecret = null;
          } else if (scope.startsWith('user:')) {
            cache!.mainAgentByUser.delete(scope.slice(5));
          }
          return 0;
        });
        sqlite.function('__rokbot_agents_user_inv', (userId: unknown) => {
          if (typeof userId === 'string') {
            cache!.userById.delete(userId);
          }
          return 0;
        });
        sqlite.exec(`
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_agents_hs_ins AFTER INSERT ON host_settings
          BEGIN SELECT __rokbot_agents_hs_inv(NEW.scope); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_agents_hs_upd AFTER UPDATE ON host_settings
          BEGIN SELECT __rokbot_agents_hs_inv(NEW.scope); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_agents_hs_del AFTER DELETE ON host_settings
          BEGIN SELECT __rokbot_agents_hs_inv(OLD.scope); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_agents_usr_ins AFTER INSERT ON users
          BEGIN SELECT __rokbot_agents_user_inv(NEW.id); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_agents_usr_upd AFTER UPDATE ON users
          BEGIN SELECT __rokbot_agents_user_inv(NEW.id); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_agents_usr_del AFTER DELETE ON users
          BEGIN SELECT __rokbot_agents_user_inv(OLD.id); END;
        `);
        cache.triggersActive = true;
      } catch {
        cache.triggersActive = false;
      }
      try {
        sqlite.function('__rokbot_agents_tx_inv', (agentId1: unknown, agentId2: unknown, kind: unknown) => {
          if (typeof agentId1 === 'string') {
            if (typeof kind === 'string') {
              if (TAIL_EXCLUDED_KINDS.has(kind)) {
                return 0;
              }
              if (!SUMMARY_RELEVANT_KINDS.has(kind)) {
                const cached = cache!.transcriptSummaryByAgent.get(agentId1);
                if (cached && cached.safeNonChatShiftsRemaining > 0) {
                  cached.dirtyNewestOnly = true;
                  if (Number.isFinite(cached.safeNonChatShiftsRemaining)) {
                    cached.safeNonChatShiftsRemaining -= 1;
                  }
                  return 0;
                }
              }
            }
            cache!.transcriptSummaryByAgent.delete(agentId1);
          }
          if (typeof agentId2 === 'string' && agentId2 !== agentId1) {
            cache!.transcriptSummaryByAgent.delete(agentId2);
          }
          return 0;
        });
        sqlite.exec(`
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_agents_tx_ins AFTER INSERT ON transcript_entries
          BEGIN SELECT __rokbot_agents_tx_inv(NEW.agent_id, NULL, NEW.kind); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_agents_tx_upd AFTER UPDATE ON transcript_entries
          BEGIN SELECT __rokbot_agents_tx_inv(NEW.agent_id, OLD.agent_id, NULL); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_agents_tx_del AFTER DELETE ON transcript_entries
          BEGIN SELECT __rokbot_agents_tx_inv(OLD.agent_id, NULL, NULL); END;
        `);
        cache.txTriggersActive = true;
      } catch {
        cache.txTriggersActive = false;
      }
    }
  }
  return cache;
}

function cacheTtlMs(cache: AgentRepoCache): number {
  return cache.triggersActive ? TRIGGER_CACHE_TTL_MS : FALLBACK_CACHE_TTL_MS;
}

function isCacheEntryFresh(entry: { cachedAtMs: number; expiresAtMs: number } | null | undefined, now: number): boolean {
  return Boolean(entry && now >= entry.cachedAtMs && now < entry.expiresAtMs);
}

function getCachedOwnerUser(self: AgentStore, userId: string): UserRow | null {
  if (!userId) return null;
  const cache = getRepoCache(self.db);
  const now = Date.now();
  const cached = cache.userById.get(userId);
  if (cached && isCacheEntryFresh(cached, now)) {
    return cached.value;
  }
  const user = self.getUserById(userId);
  setBoundedMap(
    cache.userById,
    userId,
    { value: user, cachedAtMs: now, expiresAtMs: now + cacheTtlMs(cache) },
    MAX_USER_CACHE_ENTRIES,
  );
  return user;
}

type AvatarState = { hasAvatarFile: boolean; avatarDataUrl: string | null };

function tryReadAvatarCacheFromStat(
  avatarPath: string,
  avatarVersion: number,
  slimAvatar: boolean,
  stat: fs.Stats,
): AvatarState | null {
  const existing = avatarFileCache.get(avatarPath);
  const metadataMatches =
    existing !== undefined &&
    existing.exists &&
    existing.avatarVersion === avatarVersion &&
    existing.mtimeMs === stat.mtimeMs &&
    existing.size === stat.size;
  if (slimAvatar) {
    setBoundedMap(
      avatarFileCache,
      avatarPath,
      {
        avatarVersion,
        exists: true,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        dataUrl: metadataMatches ? existing.dataUrl : null,
      },
      MAX_AVATAR_CACHE_ENTRIES,
    );
    return { hasAvatarFile: true, avatarDataUrl: null };
  }
  if (metadataMatches && existing.dataUrl !== null) {
    setBoundedMap(avatarFileCache, avatarPath, existing, MAX_AVATAR_CACHE_ENTRIES);
    return { hasAvatarFile: true, avatarDataUrl: existing.dataUrl };
  }
  return null;
}

function storeAvatarBytesInCache(
  avatarPath: string,
  avatarVersion: number,
  stat: fs.Stats,
  bytes: Buffer,
): AvatarState {
  const dataUrl = `data:image/png;base64,${bytes.toString('base64')}`;
  setBoundedMap(
    avatarFileCache,
    avatarPath,
    { avatarVersion, exists: true, mtimeMs: stat.mtimeMs, size: stat.size, dataUrl },
    MAX_AVATAR_CACHE_ENTRIES,
  );
  return { hasAvatarFile: true, avatarDataUrl: dataUrl };
}

function storeMissingAvatarInCache(avatarPath: string, avatarVersion: number): AvatarState {
  setBoundedMap(
    avatarFileCache,
    avatarPath,
    { avatarVersion, exists: false, mtimeMs: 0, size: 0, dataUrl: null },
    MAX_AVATAR_CACHE_ENTRIES,
  );
  return { hasAvatarFile: false, avatarDataUrl: null };
}

function readCachedAvatarState(
  avatarPath: string | null,
  avatarVersion: number,
  slimAvatar: boolean,
): AvatarState {
  if (!avatarPath) {
    return { hasAvatarFile: false, avatarDataUrl: null };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(avatarPath);
  } catch {
    avatarFileCache.delete(avatarPath);
    return { hasAvatarFile: false, avatarDataUrl: null };
  }
  const cached = tryReadAvatarCacheFromStat(avatarPath, avatarVersion, slimAvatar, stat);
  if (cached) return cached;
  try {
    const bytes = fs.readFileSync(avatarPath);
    return storeAvatarBytesInCache(avatarPath, avatarVersion, stat, bytes);
  } catch {
    return storeMissingAvatarInCache(avatarPath, avatarVersion);
  }
}

async function readCachedAvatarStateAsync(
  avatarPath: string | null,
  avatarVersion: number,
  slimAvatar: boolean,
): Promise<AvatarState> {
  if (!avatarPath) {
    return { hasAvatarFile: false, avatarDataUrl: null };
  }
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(avatarPath);
  } catch {
    avatarFileCache.delete(avatarPath);
    return { hasAvatarFile: false, avatarDataUrl: null };
  }
  const cached = tryReadAvatarCacheFromStat(avatarPath, avatarVersion, slimAvatar, stat);
  if (cached) return cached;
  try {
    const bytes = await fs.promises.readFile(avatarPath);
    return storeAvatarBytesInCache(avatarPath, avatarVersion, stat, bytes);
  } catch {
    return storeMissingAvatarInCache(avatarPath, avatarVersion);
  }
}

export function getAgentRecord(self: AgentStore, id: string): AgentRecord | null {
  const r = self.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return r ? mapAgentRecord(self, r) : null;
}

function getAvatarSecret(self: AgentStore): string {
  const cache = getRepoCache(self.db);
  const now = Date.now();
  if (cache.avatarSecret && isCacheEntryFresh(cache.avatarSecret, now)) {
    return cache.avatarSecret.key;
  }
  const cur = self.getJsonScope<{ key?: string }>('avatar_ticket_secret', {});
  if (cur?.key && cur.key.length >= 16) {
    cache.avatarSecret = { key: cur.key, cachedAtMs: now, expiresAtMs: now + cacheTtlMs(cache) };
    return cur.key;
  }
  const key = newToken();
  self.setJsonScope('avatar_ticket_secret', { key });
  cache.avatarSecret = { key, cachedAtMs: now, expiresAtMs: now + cacheTtlMs(cache) };
  return key;
}

export function signAvatarUrl(self: AgentStore, agentId: string, version: number | string): string {
  return createHmac('sha256', getAvatarSecret(self))
    .update(`${agentId}|${String(version)}`)
    .digest('hex')
    .slice(0, 32);
}

export function verifyAvatarSig(self: AgentStore, agentId: string, version: number | string | null | undefined, sig: string | null | undefined): boolean {
  if (!sig || version === null || version === undefined || version === '') return false;
  const expected = self.signAvatarUrl(agentId, version);
  if (sig.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

export function listOwnedAgentRecords(self: AgentStore, userId: string): AgentRecord[] {
  if (!userId) return [];
  const rows = self.db
    .prepare('SELECT * FROM agents WHERE owner_user_id = ? ORDER BY updated_at_ms DESC')
    .all(userId) as Record<string, unknown>[];
  return rows.map((r) => mapAgentRecord(self, r));
}

export function listAllAgentRecords(self: AgentStore, filter?: { ownerUserId?: string }): AgentRecord[] {
  const rows = filter?.ownerUserId
    ? (self.db
        .prepare('SELECT * FROM agents WHERE owner_user_id = ? ORDER BY updated_at_ms DESC')
        .all(filter.ownerUserId) as Record<string, unknown>[])
    : (self.db.prepare('SELECT * FROM agents ORDER BY updated_at_ms DESC').all() as Record<string, unknown>[]);
  return rows.map((r) => mapAgentRecord(self, r));
}

export function listAgentDirectoryEntries(self: AgentStore, ownerUserId: string): AgentDirectoryEntry[] {
  if (!ownerUserId) return [];
  const rows = self.db
    .prepare(
      `SELECT id, name, title, is_group, created_at_ms
       FROM agents
       WHERE owner_user_id = ?
       ORDER BY created_at_ms DESC, id ASC`,
    )
    .all(ownerUserId) as Array<{
    id: unknown;
    name: unknown;
    title: unknown;
    is_group: unknown;
    created_at_ms: unknown;
  }>;
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    title: String(r.title ?? ''),
    isGroup: Boolean(r.is_group),
    createdAtMs: Number(r.created_at_ms ?? 0),
  }));
}

export function listAgentRecordsForUser(self: AgentStore, userId: string, _role: UserRole): AgentRecord[] {
  // Strictly owner-scoped: even admins cannot read other users' Bots.
  return self.listOwnedAgentRecords(userId);
}

export function canUserAccessAgent(self: AgentStore, userId: string, _role: UserRole, agentId: string): AgentRecord | null {
  const rec = self.getAgentRecord(agentId);
  if (!rec) return null;
  return rec.ownerUserId === userId ? rec : null;
}

export function insertAgent(self: AgentStore, rec: AgentRecord, memberIds: string[] = []): void {
  const tx = self.db.transaction(() => {
    self.db
      .prepare(
        `INSERT INTO agents (
           id, owner_user_id, name, title, description, instructions, role,
           avatar_path, avatar_version, avatar_shape, avatar_color, avatar_style,
           is_active, is_running, is_composing_message, has_unread, unread_count,
           last_viewed_at_ms, last_activity_at_ms, awaiting_user_response_json, active_progress_json,
           notifications_enabled, notify_on_updates_enabled, is_hidden_from_sidebar, origin, is_group,
           voice_json, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id,
        rec.ownerUserId,
        rec.name,
        rec.title,
        rec.description,
        rec.instructions ?? '',
        rec.role,
        rec.avatarPath,
        rec.avatarVersion,
        rec.avatarShape,
        rec.avatarColor,
        normalizeAvatarStyle(rec.avatarStyle),
        rec.isActive ? 1 : 0,
        rec.isRunning ? 1 : 0,
        rec.isComposingMessage ? 1 : 0,
        rec.hasUnread ? 1 : 0,
        rec.unreadCount,
        rec.lastViewedAtMs,
        rec.lastActivityAtMs,
        rec.awaitingUserResponse === null ? null : JSON.stringify(rec.awaitingUserResponse),
        rec.activeProgress === null ? null : JSON.stringify(rec.activeProgress),
        rec.notificationsEnabled ? 1 : 0,
        rec.notifyOnUpdatesEnabled ? 1 : 0,
        rec.isHiddenFromSidebar ? 1 : 0,
        rec.origin,
        rec.isGroup ? 1 : 0,
        JSON.stringify(rec.voice),
        rec.createdAtMs,
        rec.updatedAtMs,
      );
    if (memberIds.length > 0) {
      const ins = self.db.prepare('INSERT INTO group_members (group_id, member_agent_id, position) VALUES (?, ?, ?)');
      memberIds.forEach((m, idx) => ins.run(rec.id, m, idx));
    }
  });
  tx();
}

export function updateAgentFields(
  self: AgentStore,
  id: string,
  patch: Partial<AgentRecord>,
  runOutcome?: HarmonyRunOutcome,
): AgentRecord | null {
  const cur = self.getAgentRecord(id);
  if (!cur) return null;
  const next: AgentRecord = {
    ...cur,
    ...patch,
    updatedAtMs: patch.updatedAtMs ?? Date.now(),
  };
  const instructions = typeof next.instructions === 'string' ? next.instructions : '';
  const avatarStyle = normalizeAvatarStyle(next.avatarStyle);
  const awaitingJson =
    next.awaitingUserResponse === null || next.awaitingUserResponse === undefined
      ? null
      : (JSON.stringify(next.awaitingUserResponse) ?? null);
  const activeProgressJson =
    next.activeProgress === null || next.activeProgress === undefined
      ? null
      : (JSON.stringify(next.activeProgress) ?? null);
  const voiceJson = JSON.stringify(next.voice ?? {}) ?? '{}';

  const res = self.db
    .prepare(
      `UPDATE agents SET
         name = ?, title = ?, description = ?, instructions = ?, role = ?,
         avatar_path = ?, avatar_version = ?, avatar_shape = ?, avatar_color = ?, avatar_style = ?,
         is_active = ?, is_running = ?, is_composing_message = ?,
         has_unread = ?, unread_count = ?, last_viewed_at_ms = ?, last_activity_at_ms = ?,
         awaiting_user_response_json = ?, active_progress_json = ?,
         notifications_enabled = ?, notify_on_updates_enabled = ?,
         is_hidden_from_sidebar = ?, voice_json = ?, updated_at_ms = ?
       WHERE id = ?`,
    )
    .run(
      next.name,
      next.title,
      next.description,
      instructions,
      next.role,
      next.avatarPath,
      next.avatarVersion,
      next.avatarShape,
      next.avatarColor,
      avatarStyle,
      next.isActive ? 1 : 0,
      next.isRunning ? 1 : 0,
      next.isComposingMessage ? 1 : 0,
      next.hasUnread ? 1 : 0,
      next.unreadCount,
      next.lastViewedAtMs,
      next.lastActivityAtMs,
      awaitingJson,
      activeProgressJson,
      next.notificationsEnabled ? 1 : 0,
      next.notifyOnUpdatesEnabled ? 1 : 0,
      next.isHiddenFromSidebar ? 1 : 0,
      voiceJson,
      next.updatedAtMs,
      id,
    );
  if (res.changes === 0) return null;
  if (patch.avatarPath !== undefined || patch.avatarVersion !== undefined) {
    if (cur.avatarPath) avatarFileCache.delete(cur.avatarPath);
    if (typeof next.avatarPath === 'string') avatarFileCache.delete(next.avatarPath);
  }
  if (cur.isRunning !== Boolean(next.isRunning)) {
    recordHarmonyRunState(self, cur.ownerUserId, id, Boolean(next.isRunning), runOutcome);
  }
  return {
    id: cur.id,
    ownerUserId: cur.ownerUserId,
    name: String(next.name),
    title: String(next.title ?? ''),
    description: String(next.description ?? ''),
    instructions,
    role: String(next.role ?? 'assistant'),
    avatarPath: typeof next.avatarPath === 'string' ? next.avatarPath : null,
    avatarVersion: Number(next.avatarVersion ?? 1),
    avatarShape: String(next.avatarShape ?? 'circle'),
    avatarColor: String(next.avatarColor ?? 'blue'),
    avatarStyle,
    isActive: Boolean(next.isActive),
    isRunning: Boolean(next.isRunning),
    isComposingMessage: Boolean(next.isComposingMessage),
    hasUnread: Boolean(next.hasUnread),
    unreadCount: Number(next.unreadCount ?? 0),
    lastViewedAtMs: Number(next.lastViewedAtMs ?? 0),
    lastActivityAtMs: Number(next.lastActivityAtMs ?? 0),
    awaitingUserResponse: awaitingJson ? safeJsonParse(awaitingJson, null) : null,
    activeProgress: activeProgressJson ? safeJsonParse(activeProgressJson, null) : null,
    notificationsEnabled: Boolean(next.notificationsEnabled),
    notifyOnUpdatesEnabled: Boolean(next.notifyOnUpdatesEnabled),
    isHiddenFromSidebar: Boolean(next.isHiddenFromSidebar),
    origin: cur.origin,
    isGroup: cur.isGroup,
    currentTopicEpoch: next.currentTopicEpoch ?? cur.currentTopicEpoch ?? 0,
    voice: safeJsonParse(voiceJson, {}),
    createdAtMs: cur.createdAtMs,
    updatedAtMs: Number(next.updatedAtMs),
  };
}

export function setActiveAgent(self: AgentStore, id: string): void {
  const tx = self.db.transaction(() => {
    const row = self.db.prepare('SELECT owner_user_id FROM agents WHERE id = ?').get(id) as
      | { owner_user_id?: string }
      | undefined;
    if (!row?.owner_user_id) return;
    self.db.prepare('UPDATE agents SET is_active = 0 WHERE owner_user_id = ?').run(row.owner_user_id);
    self.db.prepare('UPDATE agents SET is_active = 1 WHERE id = ?').run(id);
  });
  tx();
}

export type AgentPurgeStore = Pick<AgentStore, 'db' | 'search' | 'deleteMemoryItemsForOwner'>;

function runOptionalSql(fn: () => void): void {
  try {
    fn();
  } catch {
    // tolerate partial or legacy schemas
  }
}

/**
 * Purges all non-FK-cascaded rows and search/memory entries associated with a deleted agent.
 * Must be called inside the caller's DB transaction.
 */
export function purgeAgentAssociatedRows(self: AgentPurgeStore, id: string): void {
  getRepoCache(self.db).transcriptSummaryByAgent.delete(id);
  // Dynamically cleared via WeakMap lookup when settings-locale cache exists for this DB.
  invalidateAgentMemoryDiskCache(self.db, id);
  self.db.prepare('DELETE FROM host_settings WHERE scope = ?').run(harmonyRunScope(id));
  runOptionalSql(() => self.search.removeAgent(id));
  runOptionalSql(() => self.deleteMemoryItemsForOwner('agent', id));
  runOptionalSql(() => self.db.prepare('DELETE FROM prompt_baselines WHERE agent_id = ?').run(id));
  runOptionalSql(() =>
    self.db.prepare('DELETE FROM subagent_sessions WHERE parent_agent_id = ? OR conversation_agent_id = ?').run(id, id),
  );
  runOptionalSql(() =>
    self.db.prepare('DELETE FROM acp_runs WHERE agent_id = ? OR conversation_agent_id = ?').run(id, id),
  );
  runOptionalSql(() => self.db.prepare('DELETE FROM team_tasks WHERE conversation_agent_id = ?').run(id));
  runOptionalSql(() => self.db.prepare('DELETE FROM tool_execution_journal WHERE conversation_id = ?').run(id));
  runOptionalSql(() => self.db.prepare('DELETE FROM notifications WHERE agent_id = ?').run(id));
  runOptionalSql(() => self.db.prepare('DELETE FROM trays WHERE agent_id = ?').run(id));
  runOptionalSql(() => self.db.prepare('DELETE FROM suggestion_habits WHERE agent_id = ?').run(id));
  runOptionalSql(() => self.db.prepare('DELETE FROM plugin_state WHERE agent_id = ?').run(id));
}

export function deleteAgents(self: AgentStore, ids: string[]): string[] {
  const deleted: string[] = [];
  const tx = self.db.transaction(() => {
    const del = self.db.prepare('DELETE FROM agents WHERE id = ?');
    for (const id of ids) {
      const res = del.run(id);
      if (res.changes > 0) {
        purgeAgentAssociatedRows(self, id);
        deleted.push(id);
      }
    }
  });
  tx();
  return deleted;
}

export function getGroupMemberIds(self: AgentStore, groupId: string): string[] {
  const rows = self.db
    .prepare('SELECT member_agent_id FROM group_members WHERE group_id = ? ORDER BY position ASC')
    .all(groupId) as { member_agent_id: string }[];
  return rows.map((r) => r.member_agent_id);
}

export function setGroupMembers(self: AgentStore, groupId: string, memberIds: string[]): void {
  const tx = self.db.transaction(() => {
    self.db.prepare('DELETE FROM group_members WHERE group_id = ?').run(groupId);
    const ins = self.db.prepare('INSERT INTO group_members (group_id, member_agent_id, position) VALUES (?, ?, ?)');
    memberIds.forEach((m, idx) => ins.run(groupId, m, idx));
    self.db.prepare('UPDATE agents SET updated_at_ms = ? WHERE id = ?').run(Date.now(), groupId);
  });
  tx();
}

function computeTranscriptSummarySlice(
  self: AgentStore,
  agentId: string,
  now: number,
): {
  slice: TranscriptSummarySlice;
  pendingActionExpiresAtMs: number | null;
  newestSeq: number;
  safeNonChatShiftsRemaining: number;
} {
  const tail = self.getTranscriptTail(agentId, undefined, 48).entries;
  const chatEntries = tail.filter(isChatEntry);
  const newestChatFromTail = chatEntries.length > 0 ? chatEntries[chatEntries.length - 1]! : null;
  let newestChat = newestChatFromTail;
  if (!newestChat) {
    const fallbackRow = self.db
      .prepare(
        `SELECT payload_json FROM transcript_entries
         WHERE agent_id = ? AND branched = 0
           AND kind IN ('message', 'send-message', 'agent-message', 'user-attachment', 'voice-call', 'voice-call-receipt')
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(agentId) as { payload_json: string } | undefined;
    if (fallbackRow) {
      const parsed = safeJsonParse<TolerantTranscriptEntry | null>(fallbackRow.payload_json, null);
      if (parsed && isChatEntry(parsed)) newestChat = parsed;
    }
  }
  const newestAny = tail.length > 0 ? tail[tail.length - 1]! : null;

  let lastEntry: LastEntry | null = null;
  let lastMessageId: string | null = null;
  let lastMessagePreview: string | null = null;
  let lastMessageAuthorId: string | null = null;
  let lastMessagePreviewSource: 'user' | 'assistant' | null = null;
  let lastMessageAt: number | null = null;

  if (newestChat) {
    lastMessageAt = newestChat.timestampMs ?? null;
    lastMessageId = newestChat.id ?? null;
    const isUserChat =
      newestChat.kind === 'user-attachment' ||
      (newestChat.kind === 'message' && (newestChat as { role?: string }).role === 'user');
    if (isUserChat) {
      lastMessageAuthorId = 'user';
      lastMessagePreviewSource = 'user';
    } else {
      const author = (newestChat as { author?: { id?: string } }).author;
      lastMessageAuthorId = typeof author?.id === 'string' && author.id.length > 0 ? author.id : null;
      lastMessagePreviewSource = 'assistant';
    }

    if (newestChat.kind === 'message') {
      const rawText = String((newestChat as { content?: string }).content ?? '');
      const text = isUserChat ? rawText : stripThinkTagBlocks(rawText);
      lastEntry = { kind: 'text', text: text.slice(0, 300) };
      lastMessagePreview = text.slice(0, 200);
    } else if (newestChat.kind === 'send-message') {
      const msg = (newestChat as { message?: Record<string, unknown> }).message ?? {};
      const msgType = String(msg.type ?? 'text');
      const atts = Array.isArray(msg.attachments) ? (msg.attachments as Record<string, unknown>[]) : [];
      if (msgType === 'image' || atts.length > 0) {
        const counts = new Map<string, number>();
        for (const a of atts) {
          const k = String(a.kind ?? extensionToKind(String(a.fileName ?? ''), String(a.mimeType ?? '')));
          counts.set(k, (counts.get(k) ?? 0) + 1);
        }
        if (counts.size === 0) counts.set('image', 1);
        const kinds = [...counts.entries()].map(([kind, count]) => ({ kind, count }));
        const total = kinds.reduce((acc, k) => acc + k.count, 0);
        lastEntry = { kind: 'attachment', count: total, kinds };
        const nonEmptyStr = (v: unknown): string => (typeof v === 'string' && hasVisibleText(v) ? v.trim() : '');
        const previewText =
          nonEmptyStr(stripThinkTagBlocks(nonEmptyStr(msg.content))) ||
          nonEmptyStr(msg.caption) ||
          nonEmptyStr(atts[0]?.transcript) ||
          `[${kinds[0]?.kind ?? 'attachment'}]`;
        lastMessagePreview = previewText.slice(0, 200);
      } else {
        const rawPreview = stripThinkTagBlocks(String(msg.content ?? msg.text ?? msg.title ?? ''));
        const text = hasVisibleText(rawPreview) ? rawPreview : stripInvisibleChars(rawPreview).trim();
        lastEntry = { kind: 'text', text: text.slice(0, 300) };
        lastMessagePreview = text.slice(0, 200);
      }
    } else if (newestChat.kind === 'user-attachment') {
      const fileName = String((newestChat as { file_name?: string }).file_name ?? 'file');
      const mime = (newestChat as { mimeType?: string }).mimeType;
      const k = extensionToKind(fileName, mime);
      lastEntry = { kind: 'attachment', count: 1, kinds: [{ kind: k, count: 1 }] };
      lastMessagePreview = `[${k}] ${fileName}`;
    } else if (newestChat.kind === 'voice-call' || newestChat.kind === 'voice-call-receipt') {
      const vc = newestChat as { summary?: unknown; durationMs?: unknown };
      const rawSummary = typeof vc.summary === 'string' && vc.summary.trim().length > 0 ? vc.summary.trim() : '';
      const secs =
        typeof vc.durationMs === 'number' && Number.isFinite(vc.durationMs)
          ? Math.max(0, Math.round(vc.durationMs / 1000))
          : 0;
      const summary = rawSummary || `Voice call (${secs}s)`;
      lastEntry = { kind: 'text', text: `[Voice call]: ${summary}`.slice(0, 200) };
      lastMessagePreview = summary.slice(0, 200);
    }
  }

  const sendMessages = tail.filter((e) => e.kind === 'send-message');
  let pushMessageContent: PushMessageContent | null = null;
  if (sendMessages.length >= 2) {
    const pred = sendMessages[sendMessages.length - 2]!;
    const latest = sendMessages[sendMessages.length - 1]! as Record<string, unknown>;
    pushMessageContent = {
      v: 1,
      predecessorMessageId: pred.id ?? '',
      message: {
        kind: 'send-message',
        id: String(latest.id),
        message: (latest.message as Record<string, unknown>) ?? { type: 'text', content: '' },
        ...(latest.author ? { author: latest.author as { id: string; name: string; kind?: string } } : {}),
        ...(typeof latest.replyTo === 'string' ? { replyTo: latest.replyTo } : {}),
        ...(typeof latest.batchId === 'string' ? { batchId: latest.batchId } : {}),
        ...(latest.voice_memo ? { voice_memo: true } : {}),
        timestampMs: Number(latest.timestampMs),
      },
    };
  }

  const pendingAction = derivePendingAction(tail, now);
  let pendingActionExpiresAtMs: number | null = null;
  if (pendingAction?.kind === 'approval') {
    for (let i = tail.length - 1; i >= 0; i -= 1) {
      const raw = tail[i];
      if (!raw || raw.id !== pendingAction.entryId) continue;
      const norm = normaliseTranscriptEntry(raw, now);
      if (norm.kind === 'approval' && typeof norm.expiresAtMs === 'number' && Number.isFinite(norm.expiresAtMs)) {
        pendingActionExpiresAtMs = norm.expiresAtMs;
      }
      break;
    }
  }

  const newestSeq = typeof newestAny?.seq === 'number' ? newestAny.seq : 0;
  const newestChatIdx = newestChatFromTail ? tail.indexOf(newestChatFromTail) : -1;
  const predSendIdx = sendMessages.length >= 2 ? tail.indexOf(sendMessages[sendMessages.length - 2]!) : -1;
  const pendingActionIdx = pendingAction ? tail.findIndex((e) => e.id === pendingAction.entryId) : -1;
  let minCriticalIdx = Number.POSITIVE_INFINITY;
  if (newestChatIdx >= 0) minCriticalIdx = Math.min(minCriticalIdx, newestChatIdx);
  if (predSendIdx >= 0) minCriticalIdx = Math.min(minCriticalIdx, predSendIdx);
  if (pendingActionIdx >= 0) minCriticalIdx = Math.min(minCriticalIdx, pendingActionIdx);
  const safeNonChatShiftsRemaining = Number.isFinite(minCriticalIdx)
    ? Math.max(0, (48 - tail.length) + minCriticalIdx)
    : Number.POSITIVE_INFINITY;

  return {
    slice: {
      lastEntry,
      lastMessageId,
      lastMessagePreview,
      lastMessagePreviewSource,
      lastMessageAuthorId,
      lastMessageAt,
      pushMessageContent,
      newestEntryId: newestAny?.id ?? null,
      pendingAction,
    },
    pendingActionExpiresAtMs,
    newestSeq,
    safeNonChatShiftsRemaining,
  };
}

function getCachedTranscriptSummarySlice(self: AgentStore, agentId: string): TranscriptSummarySlice {
  const cache = getRepoCache(self.db);
  const now = Date.now();
  if (cache.txTriggersActive) {
    const dataVersion = getDbDataVersion(self.db);
    const cached = cache.transcriptSummaryByAgent.get(agentId);
    if (
      cached &&
      cached.dataVersion === dataVersion &&
      (cached.pendingActionExpiresAtMs === null || now < cached.pendingActionExpiresAtMs)
    ) {
      if (!cached.dirtyNewestOnly) {
        return cached.value;
      }
      const row = self.db
        .prepare(
          "SELECT id, seq FROM transcript_entries WHERE agent_id = ? AND kind NOT IN ('reasoning', 'thinking', 'runtime-context') ORDER BY seq DESC LIMIT 1",
        )
        .get(agentId) as { id: string; seq: number } | undefined;
      const newestEntryId = row?.id ?? null;
      if (!self.db.inTransaction) {
        cached.value.newestEntryId = newestEntryId;
        cached.newestSeq = row?.seq ?? 0;
        cached.dirtyNewestOnly = false;
        return cached.value;
      }
      return { ...cached.value, newestEntryId };
    }
    const { slice, pendingActionExpiresAtMs, newestSeq, safeNonChatShiftsRemaining } = computeTranscriptSummarySlice(
      self,
      agentId,
      now,
    );
    if (!self.db.inTransaction) {
      setBoundedMap(
        cache.transcriptSummaryByAgent,
        agentId,
        {
          value: slice,
          dataVersion,
          pendingActionExpiresAtMs,
          newestSeq,
          safeNonChatShiftsRemaining,
          dirtyNewestOnly: false,
        },
        MAX_TRANSCRIPT_SUMMARY_CACHE_ENTRIES,
      );
    }
    return slice;
  }
  return computeTranscriptSummarySlice(self, agentId, now).slice;
}

export function toAgentSummary(self: AgentStore, rec: AgentRecord, slimAvatar = false): AgentSummary {
  const avatarState = readCachedAvatarState(rec.avatarPath, rec.avatarVersion, slimAvatar);
  return buildAgentSummaryFromAvatarState(self, rec, avatarState);
}

export async function toAgentSummaryAsync(
  self: AgentStore,
  rec: AgentRecord,
  slimAvatar = false,
): Promise<AgentSummary> {
  const avatarState = await readCachedAvatarStateAsync(rec.avatarPath, rec.avatarVersion, slimAvatar);
  return buildAgentSummaryFromAvatarState(self, rec, avatarState);
}

export async function toAgentSummariesAsync(
  self: AgentStore,
  recs: AgentRecord[],
  slimAvatar = false,
): Promise<AgentSummary[]> {
  return Promise.all(recs.map((rec) => toAgentSummaryAsync(self, rec, slimAvatar)));
}

function buildAgentSummaryFromAvatarState(
  self: AgentStore,
  rec: AgentRecord,
  avatarState: AvatarState,
): AgentSummary {
  const transcriptSlice = getCachedTranscriptSummarySlice(self, rec.id);
  const { hasAvatarFile, avatarDataUrl } = avatarState;
  const memberIds = rec.isGroup ? self.getGroupMemberIds(rec.id) : [];

  let activeProgress = rec.activeProgress;
  if (activeProgress && typeof activeProgress === 'object') {
    const ap = activeProgress as Record<string, unknown>;
    const storedWorkers =
      typeof ap.runningWorkers === 'number' && Number.isFinite(ap.runningWorkers)
        ? ap.runningWorkers
        : 0;
    const liveWorkersList = self.getLiveWorkersForAgent
      ? self.getLiveWorkersForAgent(rec.id)
      : null;
    const liveWorkers = liveWorkersList ? liveWorkersList.length : storedWorkers;
    const storedJobs =
      typeof ap.runningJobs === 'number' && Number.isFinite(ap.runningJobs)
        ? ap.runningJobs
        : 0;
    const liveJobs = self.getLiveBackgroundJobsForAgent
      ? self.getLiveBackgroundJobsForAgent(rec.id).filter((j) => j.status === 'running').length
      : storedJobs;
    const open = Number(ap.open ?? 0);
    const blocked = Number(ap.blocked ?? 0);
    const pendingApprovals = Number(ap.pendingApprovals ?? 0);
    const planStatus = typeof ap.planStatus === 'string' ? ap.planStatus : '';
    const goalStatus = typeof ap.goalStatus === 'string' ? ap.goalStatus : '';
    const hasLiveStep = Boolean(rec.isRunning && ap.liveStep && typeof ap.liveStep === 'object');
    const hasRetryStep = Boolean(rec.isRunning && ap.retryStep && typeof ap.retryStep === 'object');
    const hasPlanSignal = planStatus === 'awaiting_approval' || planStatus === 'planning';
    const hasGoalSignal = goalStatus === 'active' || goalStatus === 'blocked';
    const hasAwaitingUserSignal = rec.awaitingUserResponse != null;
    const hasAnySignal =
      open > 0 ||
      blocked > 0 ||
      liveWorkers > 0 ||
      liveJobs > 0 ||
      hasLiveStep ||
      hasRetryStep ||
      pendingApprovals > 0 ||
      hasPlanSignal ||
      hasGoalSignal ||
      hasAwaitingUserSignal;
    if (!hasAnySignal) {
      activeProgress = null;
    } else {
      let next: Record<string, unknown> = { ...ap };
      if (!rec.isRunning && next.liveStep !== undefined) {
        delete next.liveStep;
      }
      if (!rec.isRunning && next.retryStep !== undefined) {
        delete next.retryStep;
      }
      const totalBg = liveWorkers + liveJobs;
      const nextLane: 'main' | 'worker' | 'hybrid' | undefined =
        totalBg > 0 && rec.isRunning ? 'hybrid' : totalBg > 0 ? 'worker' : rec.isRunning ? 'main' : undefined;
      if (!rec.isRunning && totalBg === 0 && (ap.phase === 'working' || storedWorkers > 0 || storedJobs > 0)) {
        next = {
          ...next,
          phase:
            pendingApprovals > 0 || planStatus === 'awaiting_approval' || goalStatus === 'blocked' || blocked > 0 || hasAwaitingUserSignal
              ? 'blocked'
              : open > 0 || hasGoalSignal || hasPlanSignal
                ? 'waiting'
                : 'idle',
          runningWorkers: 0,
          runningJobs: 0,
        };
      } else {
        if (self.getLiveWorkersForAgent && liveWorkers !== storedWorkers) {
          next = {
            ...next,
            runningWorkers: liveWorkers,
            ...(liveWorkers > 0 && ap.phase !== 'blocked' ? { phase: 'working' } : {}),
          };
        }
        if (self.getLiveBackgroundJobsForAgent && liveJobs !== storedJobs) {
          next = {
            ...next,
            runningJobs: liveJobs,
            ...(liveJobs > 0 && ap.phase !== 'blocked' ? { phase: 'working' } : {}),
          };
        }
        if (nextLane && next.lane !== nextLane) {
          next = { ...next, lane: nextLane };
        }
      }
      const curSummary = typeof next.summary === 'string' ? next.summary.trim() : '';
      const curTitle = typeof next.title === 'string' ? next.title.trim() : '';
      if (
        (open > 0 || blocked > 0) &&
        (!curTitle || LEGACY_TASK_COUNTER_RE.test(curSummary))
      ) {
        const lead = pickLeadOpenTask(self.listAgentTasks(rec.id));
        const shortTitle = formatTaskShortTitle(lead?.title, 36);
        if (shortTitle) {
          next = {
            ...next,
            title: shortTitle,
            summary: shortTitle,
          };
        }
      }
      activeProgress = next;
    }
  }

  const ownerUser = rec.ownerUserId ? getCachedOwnerUser(self, rec.ownerUserId) : null;
  const avatarSig = hasAvatarFile ? self.signAvatarUrl(rec.id, rec.avatarVersion) : '';
  return {
    id: rec.id,
    name: rec.name,
    title: rec.title,
    description: rec.description,
    instructions: rec.instructions ?? '',
    role: rec.role,
    ownerUserId: rec.ownerUserId,
    ...(ownerUser ? { ownerUsername: ownerUser.username, ownerDisplayName: ownerUser.displayName } : {}),
    avatarDataUrl,
    avatarUrl: hasAvatarFile ? `/avatars/${encodeURIComponent(rec.id)}?v=${rec.avatarVersion}&sig=${avatarSig}` : null,
    avatarVersion: hasAvatarFile ? rec.avatarVersion : null,
    avatarShape: rec.avatarShape,
    avatarColor: rec.avatarColor,
    avatarStyle: normalizeAvatarStyle(rec.avatarStyle),
    createdAt: rec.createdAtMs,
    createdAtMs: rec.createdAtMs,
    updatedAt: rec.updatedAtMs,
    updatedAtMs: rec.updatedAtMs,
    isActive: rec.isActive,
    isRunning: rec.isRunning,
    isComposingMessage: rec.isComposingMessage,
    lastEntry: transcriptSlice.lastEntry ? structuredClone(transcriptSlice.lastEntry) : null,
    lastMessageId: transcriptSlice.lastMessageId,
    lastMessagePreview: transcriptSlice.lastMessagePreview,
    lastMessagePreviewSource: transcriptSlice.lastMessagePreviewSource,
    lastMessageAuthorId: transcriptSlice.lastMessageAuthorId,
    lastMessageAt: transcriptSlice.lastMessageAt,
    pushMessageContent: transcriptSlice.pushMessageContent ? structuredClone(transcriptSlice.pushMessageContent) : null,
    newestEntryId: transcriptSlice.newestEntryId,
    hasUnread: rec.hasUnread,
    unreadCount: rec.unreadCount,
    unreadThreadCount: 0,
    snapshotEpoch: self.snapshotEpoch,
    snapshotSeq: self.nextSnapshotSeq(),
    lastViewedAt: rec.lastViewedAtMs,
    lastActivityAt: rec.lastActivityAtMs || rec.updatedAtMs,
    awaitingUserResponse: rec.awaitingUserResponse,
    pendingAction: transcriptSlice.pendingAction ? { ...transcriptSlice.pendingAction } : null,
    activeProgress,
    notificationsEnabled: rec.notificationsEnabled,
    notifyOnUpdatesEnabled: rec.notifyOnUpdatesEnabled,
    isHiddenFromSidebar: rec.isHiddenFromSidebar,
    origin: rec.origin,
    isMain: self.getMainAgentId(rec.ownerUserId) === rec.id,
    isGroup: rec.isGroup,
    memberIds,
  };
}

export function getMainAgentId(self: AgentStore, userId: string): string | null {
  const cache = getRepoCache(self.db);
  const now = Date.now();
  const cached = cache.mainAgentByUser.get(userId);
  if (cached && isCacheEntryFresh(cached, now)) {
    return cached.value;
  }
  const row = self.db
    .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
    .get(`user:${userId}`) as { settings_json: string } | undefined;
  let value: string | null = null;
  if (row) {
    const parsed = safeJsonParse<Record<string, unknown>>(row.settings_json, {});
    value = typeof parsed.mainAgentId === 'string' && parsed.mainAgentId.trim()
      ? parsed.mainAgentId.trim()
      : null;
  }
  setBoundedMap(
    cache.mainAgentByUser,
    userId,
    { value, cachedAtMs: now, expiresAtMs: now + cacheTtlMs(cache) },
    MAX_USER_CACHE_ENTRIES,
  );
  return value;
}

export function setMainAgentId(self: AgentStore, userId: string, agentId: string | null): void {
  const now = Date.now();
  const row = self.db
    .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
    .get(`user:${userId}`) as { settings_json: string } | undefined;
  const cur = safeJsonParse<Record<string, unknown>>(row?.settings_json, {});
  cur.mainAgentId = agentId;
  self.db
    .prepare(
      'INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET settings_json = excluded.settings_json, updated_at_ms = excluded.updated_at_ms',
    )
    .run(`user:${userId}`, JSON.stringify(cur), now);
  const cache = getRepoCache(self.db);
  const normalized = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : null;
  setBoundedMap(
    cache.mainAgentByUser,
    userId,
    { value: normalized, cachedAtMs: now, expiresAtMs: now + cacheTtlMs(cache) },
    MAX_USER_CACHE_ENTRIES,
  );
}

export function listTrays(self: AgentStore, userId: string) {
  const rows = self.db
    .prepare('SELECT * FROM trays WHERE user_id = ? AND dismissed = 0 ORDER BY created_at_ms DESC')
    .all(userId) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    agentId: r.agent_id ? String(r.agent_id) : null,
    category: String(r.category ?? r.kind ?? 'system'),
    severity: (r.severity === 'info' || r.severity === 'error' ? r.severity : 'warning') as 'info' | 'warning' | 'error',
    kind: String(r.kind ?? r.category ?? 'system'),
    title: String(r.title ?? ''),
    body: String(r.body ?? ''),
    resourceId: r.resource_id ? String(r.resource_id) : null,
    actionLabel: r.action_label ? String(r.action_label) : null,
    deepLink: r.deep_link ? String(r.deep_link) : null,
    dismissed: Boolean(r.dismissed),
    createdAtMs: Number(r.created_at_ms),
  }));
}

export function addTray(self: AgentStore, params: {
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
  const now = Date.now();
  const resourceId =
    typeof params.resourceId === 'string' && params.resourceId.trim()
      ? params.resourceId.trim()
      : null;
  if (resourceId !== null) {
    const existing = self.db
      .prepare(
        `SELECT id FROM trays
         WHERE user_id = ? AND category = ? AND resource_id = ? AND dismissed = 0
         ORDER BY created_at_ms DESC, rowid DESC`,
      )
      .all(params.userId, params.category, resourceId) as Array<{ id: string }>;
    if (existing.length > 0) {
      const keepId = String(existing[0]!.id);
      self.db
        .prepare(
          `UPDATE trays
           SET agent_id = ?, title = ?, body = ?, kind = ?, severity = ?, action_label = ?, deep_link = ?, created_at_ms = ?
           WHERE id = ? AND user_id = ?`,
        )
        .run(
          params.agentId ?? null,
          params.title,
          params.body,
          params.category,
          params.severity ?? 'warning',
          params.actionLabel ?? null,
          params.deepLink ?? null,
          now,
          keepId,
          params.userId,
        );
      if (existing.length > 1) {
        self.db
          .prepare(
            `UPDATE trays
             SET dismissed = 1
             WHERE user_id = ? AND category = ? AND resource_id = ? AND dismissed = 0 AND id <> ?`,
          )
          .run(params.userId, params.category, resourceId, keepId);
      }
      return keepId;
    }
  }
  const id = `tray-${uuid().slice(0, 12)}`;
  self.db
    .prepare(
      `INSERT INTO trays (id, user_id, agent_id, title, body, kind, category, severity, resource_id, action_label, deep_link, dismissed, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(
      id,
      params.userId,
      params.agentId ?? null,
      params.title,
      params.body,
      params.category,
      params.category,
      params.severity ?? 'warning',
      resourceId,
      params.actionLabel ?? null,
      params.deepLink ?? null,
      now,
    );
  return id;
}

export function dismissTray(self: AgentStore, userId: string, trayId: string): void {
  self.db.prepare('UPDATE trays SET dismissed = 1 WHERE id = ? AND user_id = ?').run(trayId, userId);
}

export function clearTrays(self: AgentStore, userId: string): void {
  self.db.prepare('UPDATE trays SET dismissed = 1 WHERE user_id = ?').run(userId);
}

function mapAgentRecord(self: AgentStore, r: Record<string, unknown>): AgentRecord {
  return {
    id: String(r.id),
    ownerUserId: String(r.owner_user_id),
    name: String(r.name),
    title: String(r.title ?? ''),
    description: String(r.description ?? ''),
    instructions: typeof r.instructions === 'string' ? r.instructions : '',
    role: String(r.role ?? 'assistant'),
    avatarPath: typeof r.avatar_path === 'string' ? r.avatar_path : null,
    avatarVersion: Number(r.avatar_version ?? 1),
    avatarShape: String(r.avatar_shape ?? 'circle'),
    avatarColor: String(r.avatar_color ?? 'blue'),
    avatarStyle: normalizeAvatarStyle(typeof r.avatar_style === 'string' ? r.avatar_style : undefined),
    isActive: Boolean(r.is_active),
    isRunning: Boolean(r.is_running),
    isComposingMessage: Boolean(r.is_composing_message),
    hasUnread: Boolean(r.has_unread),
    unreadCount: Number(r.unread_count ?? 0),
    lastViewedAtMs: Number(r.last_viewed_at_ms ?? 0),
    lastActivityAtMs: Number(r.last_activity_at_ms ?? 0),
    awaitingUserResponse: r.awaiting_user_response_json
      ? safeJsonParse(String(r.awaiting_user_response_json), null)
      : null,
    activeProgress: r.active_progress_json
      ? safeJsonParse(String(r.active_progress_json), null)
      : null,
    notificationsEnabled: Boolean(r.notifications_enabled),
    notifyOnUpdatesEnabled: Boolean(r.notify_on_updates_enabled),
    isHiddenFromSidebar: Boolean(r.is_hidden_from_sidebar),
    origin: String(r.origin ?? 'user'),
    isGroup: Boolean(r.is_group),
    voice: safeJsonParse(String(r.voice_json ?? '{}'), {}),
    currentTopicEpoch: Number(r.current_topic_epoch ?? 0),
    createdAtMs: Number(r.created_at_ms),
    updatedAtMs: Number(r.updated_at_ms),
  };
}
