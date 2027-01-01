import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { NOTIFICATION_SOUND_IDS, normalizeLocaleCode, type HostSettings, type LocalToolPermission, type ModelRoutingConfig, type NotificationSound, type SupportedLocale } from '@rokbot/protocol';
import { badRequest, forbidden } from '../../util/http.js';
import type { UserRole } from '../db-types.js';
import { DEFAULT_HOST_SETTINGS, USER_SCOPED_SETTING_KEYS, isLocalToolPermission, isValidMachinePermissionKey, sanitizeLocalToolPermissionMap, normalizeSidebarSections, normalizeCollapsedSectionIds, normalizeAvatarStyle, safeJsonParse } from '../db-helpers.js';
import type { BoundOperation, SqliteStore, JsonScopes } from './context.js';
import type { getUserById, getFirstAdminUser, listDevices } from './users-devices-quotas.js';

interface SettingsStore extends SqliteStore, JsonScopes {
  readonly agentsDir: string;
  readonly userMemoryDir: string;
  getUserById: BoundOperation<typeof getUserById>;
  getFirstAdminUser: BoundOperation<typeof getFirstAdminUser>;
  listDevices: BoundOperation<typeof listDevices>;
  getAgentMemoryPath: BoundOperation<typeof getAgentMemoryPath>;
  getUserMemoryPath: BoundOperation<typeof getUserMemoryPath>;
  getDeviceLocale: BoundOperation<typeof getDeviceLocale>;
  getHostSettings: BoundOperation<typeof getHostSettings>;
  getModelConfigRow: BoundOperation<typeof getModelConfigRow>;
  mutateModelConfig: BoundOperation<typeof mutateModelConfig>;
}

type ModelConfigRowResult = {
  config: ModelRoutingConfig;
  revision: number;
  status: string;
  error: string | null;
  updatedAt: string;
};

interface LegacyMemoryDiskCacheEntry {
  content: string;
  updatedAtMs: number;
  cachedAtMs: number;
}

interface SettingsRepoCache {
  modelConfigTriggersActive: boolean;
  hostSettingsTriggersActive: boolean;
  triggersAttempted: boolean;
  modelConfig: { value: ModelConfigRowResult; dataVersion: number } | null;
  hostSettingsByUser: Map<string, { value: HostSettings; dataVersion: number }>;
  agentMemoryDisk: Map<string, LegacyMemoryDiskCacheEntry>;
  userMemoryDisk: Map<string, LegacyMemoryDiskCacheEntry>;
}

const MAX_HOST_SETTINGS_CACHE_ENTRIES = 512;
const MAX_MEMORY_DISK_CACHE_ENTRIES = 512;
const LEGACY_MEMORY_DISK_CACHE_TTL_MS = 5_000;
const settingsRepoCaches = new WeakMap<Database.Database, SettingsRepoCache>();

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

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

function invalidateHostSettingsScope(cache: SettingsRepoCache, scope: unknown): void {
  if (typeof scope !== 'string') return;
  if (scope === 'global') {
    cache.hostSettingsByUser.clear();
  } else if (scope.startsWith('user:')) {
    cache.hostSettingsByUser.delete(scope.slice(5));
  }
}

function getRepoCache(db: Database.Database): SettingsRepoCache {
  let cache = settingsRepoCaches.get(db);
  if (!cache) {
    cache = {
      modelConfigTriggersActive: false,
      hostSettingsTriggersActive: false,
      triggersAttempted: false,
      modelConfig: null,
      hostSettingsByUser: new Map(),
      agentMemoryDisk: new Map(),
      userMemoryDisk: new Map(),
    };
    settingsRepoCaches.set(db, cache);
  }
  if (!cache.triggersAttempted) {
    cache.triggersAttempted = true;
    const sqlite = db as Partial<Pick<Database.Database, 'function' | 'exec'>>;
    if (typeof sqlite.function === 'function' && typeof sqlite.exec === 'function') {
      try {
        sqlite.function('__rokbot_settings_mc_inv', () => {
          cache!.modelConfig = null;
          return 0;
        });
        sqlite.exec(`
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_settings_mc_ins AFTER INSERT ON model_config
          BEGIN SELECT __rokbot_settings_mc_inv(); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_settings_mc_upd AFTER UPDATE ON model_config
          BEGIN SELECT __rokbot_settings_mc_inv(); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_settings_mc_del AFTER DELETE ON model_config
          BEGIN SELECT __rokbot_settings_mc_inv(); END;
        `);
        cache.modelConfigTriggersActive = true;
      } catch {
        cache.modelConfigTriggersActive = false;
      }

      try {
        sqlite.function('__rokbot_settings_hs_inv', (s1: unknown, s2: unknown) => {
          invalidateHostSettingsScope(cache!, s1);
          if (s2 !== s1) invalidateHostSettingsScope(cache!, s2);
          return 0;
        });
        sqlite.function('__rokbot_settings_usr_inv', (u1: unknown, u2: unknown) => {
          if (typeof u1 === 'string') cache!.hostSettingsByUser.delete(u1);
          if (typeof u2 === 'string' && u2 !== u1) cache!.hostSettingsByUser.delete(u2);
          return 0;
        });
        sqlite.function('__rokbot_settings_rc_inv', (u1: unknown, u2: unknown) => {
          if (typeof u1 === 'string') cache!.hostSettingsByUser.delete(u1);
          if (typeof u2 === 'string' && u2 !== u1) cache!.hostSettingsByUser.delete(u2);
          return 0;
        });
        sqlite.exec(`
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_settings_hs_ins AFTER INSERT ON host_settings
          BEGIN SELECT __rokbot_settings_hs_inv(NEW.scope, NULL); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_settings_hs_upd AFTER UPDATE ON host_settings
          BEGIN SELECT __rokbot_settings_hs_inv(NEW.scope, OLD.scope); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_settings_hs_del AFTER DELETE ON host_settings
          BEGIN SELECT __rokbot_settings_hs_inv(OLD.scope, NULL); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_settings_usr_ins AFTER INSERT ON users
          BEGIN SELECT __rokbot_settings_usr_inv(NEW.id, NULL); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_settings_usr_upd AFTER UPDATE ON users
          BEGIN SELECT __rokbot_settings_usr_inv(NEW.id, OLD.id); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_settings_usr_del AFTER DELETE ON users
          BEGIN SELECT __rokbot_settings_usr_inv(OLD.id, NULL); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_settings_rc_ins AFTER INSERT ON registered_computers
          BEGIN SELECT __rokbot_settings_rc_inv(NEW.user_id, NULL); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_settings_rc_upd AFTER UPDATE ON registered_computers
          BEGIN SELECT __rokbot_settings_rc_inv(NEW.user_id, OLD.user_id); END;
          CREATE TEMP TRIGGER IF NOT EXISTS __rokbot_settings_rc_del AFTER DELETE ON registered_computers
          BEGIN SELECT __rokbot_settings_rc_inv(OLD.user_id, NULL); END;
        `);
        cache.hostSettingsTriggersActive = true;
      } catch {
        cache.hostSettingsTriggersActive = false;
      }
    }
  }
  return cache;
}

export function getHostSettings(self: SettingsStore, userId: string): HostSettings {
  const cache = getRepoCache(self.db);
  const cacheKey = userId ?? '';
  const dataVersion = cache.hostSettingsTriggersActive ? getDbDataVersion(self.db) : -1;
  if (cache.hostSettingsTriggersActive) {
    const cached = cache.hostSettingsByUser.get(cacheKey);
    if (cached && cached.dataVersion === dataVersion) {
      return structuredClone(cached.value);
    }
  }

  const globalRow = self.db
    .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
    .get('global') as { settings_json: string } | undefined;
  const globalSettings = safeJsonParse<Record<string, unknown>>(globalRow?.settings_json, { ...DEFAULT_HOST_SETTINGS });

  const userRow = self.db
    .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
    .get(`user:${userId}`) as { settings_json: string } | undefined;
  const userSettings = safeJsonParse<Record<string, unknown>>(userRow?.settings_json, {});

  const merged = {
    ...DEFAULT_HOST_SETTINGS,
    ...globalSettings,
    ...userSettings,
  } as HostSettings;
  const rawAuto = merged.autoReviewInstructions as Partial<HostSettings['autoReviewInstructions']> | undefined;
  merged.autoReviewInstructions = {
    isEnabled: Boolean(rawAuto?.isEnabled),
    allowInstructions: Array.isArray(rawAuto?.allowInstructions) ? rawAuto.allowInstructions.map(String) : [],
    blockInstructions: Array.isArray(rawAuto?.blockInstructions) ? rawAuto.blockInstructions.map(String) : [],
  };
  merged.highRiskCommandApprovalEnabled = globalSettings.highRiskCommandApprovalEnabled !== false;
  if (!Array.isArray(merged.pinnedAgentIds)) {
    merged.pinnedAgentIds = [];
  }
  if (Array.isArray(merged.sidebarSections)) {
    try {
      merged.sidebarSections = normalizeSidebarSections(merged.sidebarSections, { strictLength: false });
    } catch {
      merged.sidebarSections = [];
    }
  } else {
    merged.sidebarSections = [];
  }
  if (!Array.isArray(merged.collapsedSectionIds)) {
    merged.collapsedSectionIds = [];
  }
  if (merged.localToolPermissionByMachineId !== undefined) {
    const sanitized = sanitizeLocalToolPermissionMap(merged.localToolPermissionByMachineId);
    const user = self.getUserById(userId);
    if (user && user.role !== 'admin') {
      const ownedRows = self.db
        .prepare('SELECT id FROM registered_computers WHERE user_id = ?')
        .all(userId) as Array<{ id: string }>;
      const ownedIds = new Set(ownedRows.map((r) => r.id));
      const syntheticBoxIds = new Set(['boxd-primary', 'local-virtual', 'host-local']);
      const scoped: Record<string, LocalToolPermission> = {};
      for (const [mid, mode] of Object.entries(sanitized)) {
        if (ownedIds.has(mid) || syntheticBoxIds.has(mid)) {
          scoped[mid] = mode;
        }
      }
      merged.localToolPermissionByMachineId = scoped;
    } else {
      merged.localToolPermissionByMachineId = sanitized;
    }
  }
  delete (merged as Record<string, unknown>).localToolPermissionMachineId;
  delete (merged as Record<string, unknown>).executionMode;
  delete (merged as Record<string, unknown>).dualBrainFrontdesk;
  if (cache.hostSettingsTriggersActive && !self.db.inTransaction) {
    setBoundedMap(
      cache.hostSettingsByUser,
      cacheKey,
      { value: structuredClone(merged), dataVersion },
      MAX_HOST_SETTINGS_CACHE_ENTRIES,
    );
  }
  return merged;
}

export function setHostSettings(self: SettingsStore, userId: string, role: UserRole, patch: Record<string, unknown>): { settings: HostSettings; fields: string[]; userScopedOnly: boolean } {
  const now = Date.now();
  const fields: string[] = [];

  const globalRow = self.db
    .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
    .get('global') as { settings_json: string } | undefined;
  const globalSettings = safeJsonParse<Record<string, unknown>>(globalRow?.settings_json, { ...DEFAULT_HOST_SETTINGS });

  const userRow = self.db
    .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
    .get(`user:${userId}`) as { settings_json: string } | undefined;
  const userSettings = safeJsonParse<Record<string, unknown>>(userRow?.settings_json, {});

  let globalDirty = false;
  let userDirty = false;
  let memberOwnedMachineUpdated = false;
  const hasMachineIdParam = patch.localToolPermissionMachineId !== undefined;
  const rawMachineId =
    typeof patch.localToolPermissionMachineId === 'string' ? patch.localToolPermissionMachineId.trim() : '';
  if (hasMachineIdParam && (!rawMachineId || !isValidMachinePermissionKey(rawMachineId))) {
    throw badRequest('localToolPermissionMachineId is invalid');
  }
  const targetMachineId = rawMachineId;

  for (const [k, v] of Object.entries(patch)) {
    if (
      v === undefined ||
      k === 'localToolPermissionMachineId' ||
      k === 'executionMode' ||
      k === 'dualBrainFrontdesk'
    ) {
      continue;
    }
    if (USER_SCOPED_SETTING_KEYS.has(k)) {
      if (k === 'sidebarSections') {
        userSettings[k] = normalizeSidebarSections(v, { strictLength: true });
      } else if (k === 'collapsedSectionIds') {
        userSettings[k] = normalizeCollapsedSectionIds(v);
      } else if (
        k === 'hapticFeedbackEnabled' ||
        k === 'botColorInChatEnabled' ||
        k === 'streamingReplies' ||
        k === 'playNotificationSound'
      ) {
        if (typeof v !== 'boolean') throw badRequest(`${k} must be a boolean`);
        userSettings[k] = v;
      } else if (k === 'notificationSound') {
        if (typeof v !== 'string' || !(NOTIFICATION_SOUND_IDS as readonly string[]).includes(v)) {
          throw badRequest(`notificationSound must be one of: ${NOTIFICATION_SOUND_IDS.join(', ')}`);
        }
        userSettings[k] = v as NotificationSound;
      } else if (k === 'osLocale') {
        if (typeof v !== 'string' || !v.trim() || v.trim().length > 32) {
          throw badRequest('osLocale must be a non-empty locale string (<= 32 chars)');
        }
        userSettings[k] = normalizeLocaleCode(v);
      } else if (k === 'defaultBotAvatarStyle') {
        if (typeof v !== 'string') throw badRequest('defaultBotAvatarStyle must be a string');
        userSettings[k] = normalizeAvatarStyle(v);
      } else {
        userSettings[k] = v;
      }
      userDirty = true;
      fields.push(k);
    } else if (role === 'admin') {
      if (k === 'highRiskCommandApprovalEnabled' && typeof v !== 'boolean') {
        throw badRequest('highRiskCommandApprovalEnabled must be a boolean');
      }
      if (k === 'localToolPermission') {
        if (!isLocalToolPermission(v)) {
          throw badRequest('localToolPermission must be one of: always, ask, never');
        }
        delete globalSettings.localToolPermissionMachineId;
        if (targetMachineId) {
          globalSettings.localToolPermissionByMachineId = {
            ...sanitizeLocalToolPermissionMap(globalSettings.localToolPermissionByMachineId),
            [targetMachineId]: v,
          };
          globalDirty = true;
          fields.push('localToolPermissionByMachineId');
        } else {
          globalSettings.localToolPermission = v;
          globalDirty = true;
          fields.push('localToolPermission');
        }
        continue;
      }
      if (k === 'localToolPermissionByMachineId') {
        if (!v || typeof v !== 'object' || Array.isArray(v)) {
          throw badRequest('localToolPermissionByMachineId must be an object');
        }
        const entries = Object.entries(v as Record<string, unknown>);
        if (entries.length > 500) {
          throw badRequest('localToolPermissionByMachineId has too many entries');
        }
        const validated: Record<string, LocalToolPermission> = {};
        for (const [mk, mv] of entries) {
          const trimmedKey = mk.trim();
          if (!isValidMachinePermissionKey(trimmedKey)) {
            throw badRequest(`Invalid machineId in localToolPermissionByMachineId: ${mk}`);
          }
          if (!isLocalToolPermission(mv)) {
            throw badRequest(`Invalid permission for machineId ${trimmedKey}`);
          }
          validated[trimmedKey] = mv;
        }
        delete globalSettings.localToolPermissionMachineId;
        globalSettings.localToolPermissionByMachineId = validated;
        globalDirty = true;
        fields.push('localToolPermissionByMachineId');
        continue;
      }
      globalSettings[k] = v;
      globalDirty = true;
      fields.push(k);
    } else if (k === 'localToolPermission' && targetMachineId) {
      if (!isLocalToolPermission(v)) {
        throw badRequest('localToolPermission must be one of: always, ask, never');
      }
      const owned = self.db
        .prepare('SELECT user_id FROM registered_computers WHERE id = ?')
        .get(targetMachineId) as { user_id: string | null } | undefined;
      if (!owned || owned.user_id !== userId) {
        throw forbidden(`Access denied to computer ${targetMachineId}`);
      }
      delete globalSettings.localToolPermissionMachineId;
      globalSettings.localToolPermissionByMachineId = {
        ...sanitizeLocalToolPermissionMap(globalSettings.localToolPermissionByMachineId),
        [targetMachineId]: v,
      };
      globalDirty = true;
      memberOwnedMachineUpdated = true;
      fields.push('localToolPermissionByMachineId');
    }
  }

  if (globalDirty) {
    self.db
      .prepare(
        'INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET settings_json = excluded.settings_json, updated_at_ms = excluded.updated_at_ms',
      )
      .run('global', JSON.stringify(globalSettings), now);
  }
  if (userDirty) {
    self.db
      .prepare(
        'INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET settings_json = excluded.settings_json, updated_at_ms = excluded.updated_at_ms',
      )
      .run(`user:${userId}`, JSON.stringify(userSettings), now);
  }
  if (globalDirty || userDirty) {
    const cache = getRepoCache(self.db);
    if (globalDirty) {
      cache.hostSettingsByUser.clear();
    } else {
      cache.hostSettingsByUser.delete(userId ?? '');
    }
  }

  return {
    settings: self.getHostSettings(userId),
    fields,
    userScopedOnly: (userDirty || memberOwnedMachineUpdated) && role !== 'admin' ? true : userDirty && !globalDirty,
  };
}

export function setDeviceLocale(self: SettingsStore, deviceId: string, rawLocale: string): SupportedLocale {
  const normalized = normalizeLocaleCode(rawLocale);
  const map = { ...self.getJsonScope<Record<string, string>>('device_locales', {}) };
  map[deviceId] = normalized;
  const keys = Object.keys(map);
  if (keys.length > 200) {
    const existingRows = self.db.prepare('SELECT id FROM devices').all() as Array<{ id: string }>;
    const validIds = new Set(existingRows.map((r) => r.id));
    for (const k of keys) {
      if (!validIds.has(k)) delete map[k];
    }
  }
  self.setJsonScope('device_locales', map);
  return normalized;
}

export function getDeviceLocale(self: SettingsStore, deviceId: string): SupportedLocale | undefined {
  const map = self.getJsonScope<Record<string, string>>('device_locales', {});
  const val = map[deviceId];
  return typeof val === 'string' && val.trim() ? normalizeLocaleCode(val) : undefined;
}

export function resolveUserPreferredLocale(self: SettingsStore, userId: string, opts?: { deviceId?: string; fallbackLocale?: string }): SupportedLocale {
  if (opts?.deviceId) {
    const devLocale = self.getDeviceLocale(opts.deviceId);
    if (devLocale) return devLocale;
  }

  const userRow = self.db
    .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
    .get(`user:${userId}`) as { settings_json: string } | undefined;
  const userSettings = safeJsonParse<Record<string, unknown>>(userRow?.settings_json, {});
  if (typeof userSettings.osLocale === 'string' && userSettings.osLocale.trim()) {
    return normalizeLocaleCode(userSettings.osLocale);
  }

  const map = self.getJsonScope<Record<string, string>>('device_locales', {});
  for (const dev of self.listDevices(userId)) {
    if (dev.revokedAtMs != null) continue;
    const loc = map[dev.id];
    if (typeof loc === 'string' && loc.trim()) {
      return normalizeLocaleCode(loc);
    }
  }

  if (opts?.fallbackLocale && opts.fallbackLocale.trim()) {
    return normalizeLocaleCode(opts.fallbackLocale);
  }

  const envRaw = (process.env.ROKBOT_LOCALE || process.env.LC_ALL || process.env.LANG || '').trim();
  if (envRaw) {
    const cleaned = envRaw.split('.')[0]?.split('@')[0]?.trim() ?? '';
    if (cleaned && cleaned !== 'C' && cleaned !== 'POSIX') {
      const normalized = normalizeLocaleCode(cleaned);
      const primary = cleaned.toLowerCase().replace(/_/g, '-').split('-')[0] || '';
      if (normalized !== 'en' || primary === 'en') {
        return normalized;
      }
    }
  }

  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
    if (intlLocale) {
      const normalized = normalizeLocaleCode(intlLocale);
      const primary = intlLocale.toLowerCase().replace(/_/g, '-').split('-')[0] || '';
      if (normalized !== 'en' || primary === 'en') {
        return normalized;
      }
    }
  } catch {
    // ignore Intl errors
  }

  return 'en';
}

export function getAgentMemoryPath(self: SettingsStore, agentId: string): string {
  return path.join(self.agentsDir, agentId, 'memory', 'profile.md');
}

export function getUserMemoryPath(self: SettingsStore, userId?: string): string {
  if (!userId) {
    return path.join(self.userMemoryDir, 'profile.md');
  }
  const safeUserId = userId.replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(self.userMemoryDir, `${safeUserId}.md`);
}

export function invalidateAgentMemoryDiskCache(db: Database.Database | undefined | null, agentId: string): void {
  if (!db) return;
  settingsRepoCaches.get(db)?.agentMemoryDisk.delete(agentId);
}

export function invalidateUserMemoryDiskCache(db: Database.Database | undefined | null, userId: string): void {
  if (!db) return;
  settingsRepoCaches.get(db)?.userMemoryDisk.delete(userId);
}

function readMemoryFileSync(filePath: string): { content: string; updatedAtMs: number } | null {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const st = fs.statSync(filePath);
    return { content, updatedAtMs: Math.round(st.mtimeMs) };
  } catch {
    return null;
  }
}

export function getAgentMemory(self: SettingsStore, agentId: string): { agentId: string; content: string; updatedAtMs: number } {
  const cache = getRepoCache(self.db);
  const row = self.db
    .prepare('SELECT content, updated_at_ms FROM agent_memory WHERE agent_id = ?')
    .get(agentId) as { content: string; updated_at_ms: number } | undefined;
  if (row) {
    cache.agentMemoryDisk.delete(agentId);
    return { agentId, content: row.content, updatedAtMs: Number(row.updated_at_ms) };
  }
  const now = Date.now();
  const cached = cache.agentMemoryDisk.get(agentId);
  if (cached && now >= cached.cachedAtMs && now - cached.cachedAtMs < LEGACY_MEMORY_DISK_CACHE_TTL_MS) {
    return { agentId, content: cached.content, updatedAtMs: cached.updatedAtMs };
  }
  const disk = readMemoryFileSync(self.getAgentMemoryPath(agentId));
  const entry: LegacyMemoryDiskCacheEntry = disk
    ? { content: disk.content, updatedAtMs: disk.updatedAtMs, cachedAtMs: now }
    : { content: '', updatedAtMs: 0, cachedAtMs: now };
  setBoundedMap(cache.agentMemoryDisk, agentId, entry, MAX_MEMORY_DISK_CACHE_ENTRIES);
  return { agentId, content: entry.content, updatedAtMs: entry.updatedAtMs };
}

async function readMemoryFileAsync(filePath: string): Promise<{ content: string; updatedAtMs: number } | null> {
  try {
    const [content, st] = await Promise.all([
      fs.promises.readFile(filePath, 'utf8'),
      fs.promises.stat(filePath),
    ]);
    return { content, updatedAtMs: Math.round(st.mtimeMs) };
  } catch {
    return null;
  }
}

export async function getAgentMemoryAsync(
  self: SettingsStore,
  agentId: string,
): Promise<{ agentId: string; content: string; updatedAtMs: number }> {
  const cache = getRepoCache(self.db);
  const row = self.db
    .prepare('SELECT content, updated_at_ms FROM agent_memory WHERE agent_id = ?')
    .get(agentId) as { content: string; updated_at_ms: number } | undefined;
  if (row) {
    cache.agentMemoryDisk.delete(agentId);
    return { agentId, content: row.content, updatedAtMs: Number(row.updated_at_ms) };
  }
  const disk = await readMemoryFileAsync(self.getAgentMemoryPath(agentId));
  const entry: LegacyMemoryDiskCacheEntry = disk
    ? { content: disk.content, updatedAtMs: disk.updatedAtMs, cachedAtMs: Date.now() }
    : { content: '', updatedAtMs: 0, cachedAtMs: Date.now() };
  setBoundedMap(cache.agentMemoryDisk, agentId, entry, MAX_MEMORY_DISK_CACHE_ENTRIES);
  return { agentId, content: entry.content, updatedAtMs: entry.updatedAtMs };
}

export function setAgentMemory(self: SettingsStore, agentId: string, content: string): { agentId: string; content: string; updatedAtMs: number } {
  const now = Date.now();
  self.db
    .prepare(
      `INSERT INTO agent_memory (agent_id, content, updated_at_ms) VALUES (?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET content = excluded.content, updated_at_ms = excluded.updated_at_ms`,
    )
    .run(agentId, content, now);
  invalidateAgentMemoryDiskCache(self.db, agentId);
  const diskPath = self.getAgentMemoryPath(agentId);
  fs.mkdirSync(path.dirname(diskPath), { recursive: true });
  fs.writeFileSync(diskPath, content, 'utf8');
  return { agentId, content, updatedAtMs: now };
}

export async function setAgentMemoryAsync(
  self: SettingsStore,
  agentId: string,
  content: string,
): Promise<{ agentId: string; content: string; updatedAtMs: number }> {
  const now = Date.now();
  self.db
    .prepare(
      `INSERT INTO agent_memory (agent_id, content, updated_at_ms) VALUES (?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET content = excluded.content, updated_at_ms = excluded.updated_at_ms`,
    )
    .run(agentId, content, now);
  invalidateAgentMemoryDiskCache(self.db, agentId);
  const diskPath = self.getAgentMemoryPath(agentId);
  await fs.promises.mkdir(path.dirname(diskPath), { recursive: true });
  await fs.promises.writeFile(diskPath, content, 'utf8');
  return { agentId, content, updatedAtMs: now };
}

export function getUserMemory(self: SettingsStore, userId: string): { userId: string; content: string; updatedAtMs: number } {
  const cache = getRepoCache(self.db);
  const row = self.db
    .prepare('SELECT content, updated_at_ms FROM user_memory WHERE user_id = ?')
    .get(userId) as { content: string; updated_at_ms: number } | undefined;
  if (row) {
    cache.userMemoryDisk.delete(userId);
    return { userId, content: row.content, updatedAtMs: Number(row.updated_at_ms) };
  }
  const now = Date.now();
  const cached = cache.userMemoryDisk.get(userId);
  if (cached && now >= cached.cachedAtMs && now - cached.cachedAtMs < LEGACY_MEMORY_DISK_CACHE_TTL_MS) {
    return { userId, content: cached.content, updatedAtMs: cached.updatedAtMs };
  }
  let disk = readMemoryFileSync(self.getUserMemoryPath(userId));
  if (!disk) {
    // Legacy global profile.md fallback is strictly limited to the primary admin account (never members).
    const firstAdmin = self.getFirstAdminUser();
    if (firstAdmin && firstAdmin.id === userId) {
      disk = readMemoryFileSync(path.join(self.userMemoryDir, 'profile.md'));
    }
  }
  const entry: LegacyMemoryDiskCacheEntry = disk
    ? { content: disk.content, updatedAtMs: disk.updatedAtMs, cachedAtMs: now }
    : { content: '', updatedAtMs: 0, cachedAtMs: now };
  setBoundedMap(cache.userMemoryDisk, userId, entry, MAX_MEMORY_DISK_CACHE_ENTRIES);
  return { userId, content: entry.content, updatedAtMs: entry.updatedAtMs };
}

export async function getUserMemoryAsync(
  self: SettingsStore,
  userId: string,
): Promise<{ userId: string; content: string; updatedAtMs: number }> {
  const cache = getRepoCache(self.db);
  const row = self.db
    .prepare('SELECT content, updated_at_ms FROM user_memory WHERE user_id = ?')
    .get(userId) as { content: string; updated_at_ms: number } | undefined;
  if (row) {
    cache.userMemoryDisk.delete(userId);
    return { userId, content: row.content, updatedAtMs: Number(row.updated_at_ms) };
  }
  let disk = await readMemoryFileAsync(self.getUserMemoryPath(userId));
  if (!disk) {
    // Legacy global profile.md fallback is strictly limited to the primary admin account (never members).
    const firstAdmin = self.getFirstAdminUser();
    if (firstAdmin && firstAdmin.id === userId) {
      disk = await readMemoryFileAsync(path.join(self.userMemoryDir, 'profile.md'));
    }
  }
  const entry: LegacyMemoryDiskCacheEntry = disk
    ? { content: disk.content, updatedAtMs: disk.updatedAtMs, cachedAtMs: Date.now() }
    : { content: '', updatedAtMs: 0, cachedAtMs: Date.now() };
  setBoundedMap(cache.userMemoryDisk, userId, entry, MAX_MEMORY_DISK_CACHE_ENTRIES);
  return { userId, content: entry.content, updatedAtMs: entry.updatedAtMs };
}

export function setUserMemory(self: SettingsStore, userId: string, content: string): { userId: string; content: string; updatedAtMs: number } {
  const now = Date.now();
  self.db
    .prepare(
      `INSERT INTO user_memory (user_id, content, updated_at_ms) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET content = excluded.content, updated_at_ms = excluded.updated_at_ms`,
    )
    .run(userId, content, now);
  invalidateUserMemoryDiskCache(self.db, userId);
  const diskPath = self.getUserMemoryPath(userId);
  fs.mkdirSync(path.dirname(diskPath), { recursive: true });
  fs.writeFileSync(diskPath, content, 'utf8');
  return { userId, content, updatedAtMs: now };
}

export async function setUserMemoryAsync(
  self: SettingsStore,
  userId: string,
  content: string,
): Promise<{ userId: string; content: string; updatedAtMs: number }> {
  const now = Date.now();
  self.db
    .prepare(
      `INSERT INTO user_memory (user_id, content, updated_at_ms) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET content = excluded.content, updated_at_ms = excluded.updated_at_ms`,
    )
    .run(userId, content, now);
  invalidateUserMemoryDiskCache(self.db, userId);
  const diskPath = self.getUserMemoryPath(userId);
  await fs.promises.mkdir(path.dirname(diskPath), { recursive: true });
  await fs.promises.writeFile(diskPath, content, 'utf8');
  return { userId, content, updatedAtMs: now };
}

export function setJsonScope(self: SettingsStore, scope: string, val: unknown, opts?: { requireWrite?: boolean }): void {
  const write = self.db
    .prepare(
      'INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET settings_json = excluded.settings_json, updated_at_ms = excluded.updated_at_ms',
    )
    .run(scope, JSON.stringify(val), Date.now());
  if (opts?.requireWrite && write.changes !== 1) throw new Error('Required settings row was not written');
  invalidateHostSettingsScope(getRepoCache(self.db), scope);
}

export function getModelConfigRow(self: SettingsStore): {
    config: ModelRoutingConfig;
    revision: number;
    status: string;
    error: string | null;
    updatedAt: string;
  } {
  const cache = getRepoCache(self.db);
  const dataVersion = cache.modelConfigTriggersActive ? getDbDataVersion(self.db) : -1;
  if (cache.modelConfigTriggersActive && cache.modelConfig && cache.modelConfig.dataVersion === dataVersion) {
    return structuredClone(cache.modelConfig.value);
  }
  const r = self.db.prepare('SELECT * FROM model_config WHERE id = 1').get() as Record<string, unknown>;
  const value: ModelConfigRowResult = {
    config: JSON.parse(String(r.config_json)) as ModelRoutingConfig,
    revision: Number(r.revision),
    status: String(r.reload_status),
    error: typeof r.reload_error === 'string' ? r.reload_error : null,
    updatedAt: String(r.updated_at_iso),
  };
  if (cache.modelConfigTriggersActive && !self.db.inTransaction) {
    cache.modelConfig = { value: structuredClone(value), dataVersion };
  }
  return value;
}

export function saveModelConfig(self: SettingsStore, config: ModelRoutingConfig, status = 'ok', error: string | null = null): {
    revision: number;
    status: string;
    error: string | null;
    updatedAt: string;
  } {
  const res = self.mutateModelConfig(() => ({ config, status, error }));
  getRepoCache(self.db).modelConfig = null;
  return {
    revision: res.revision,
    status: res.status,
    error: res.error,
    updatedAt: res.updatedAt,
  };
}

export function mutateModelConfig<T = void>(self: SettingsStore, updater: (config: ModelRoutingConfig) => {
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
  const cache = getRepoCache(self.db);
  const tx = self.db.transaction(() => {
    const cur = self.getModelConfigRow();
    const cloned = JSON.parse(JSON.stringify(cur.config)) as ModelRoutingConfig;
    const out = updater(cloned);
    const revision = cur.revision + 1;
    const status = out.status ?? 'ok';
    const error = out.error ?? null;
    const updatedAt = new Date().toISOString();
    self.db
      .prepare(
        'UPDATE model_config SET config_json = ?, revision = ?, reload_status = ?, reload_error = ?, updated_at_iso = ? WHERE id = 1',
      )
      .run(JSON.stringify(out.config), revision, status, error, updatedAt);
    cache.modelConfig = null;
    return {
      revision,
      status,
      error,
      updatedAt,
      config: out.config,
      result: out.result as T,
    };
  });
  const res = tx();
  cache.modelConfig = null;
  return res;
}
