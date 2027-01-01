import type Database from 'better-sqlite3';
import type { UserRole, UserRow, DeviceRow } from '../db-types.js';
import { safeJsonParse } from '../db-helpers.js';
import type { BoundOperation, SqliteStore } from './context.js';
import type { SearchIndex } from '../search.js';
import type { deleteMemoryItemsForOwner } from './memory-v3.js';
import { purgeAgentAssociatedRows } from './agents-trays.js';
import { invalidateUserMemoryDiskCache } from './settings-locale.js';

const DEVICE_TOUCH_THROTTLE_MS = 15_000;
const MAX_DEVICE_TOUCH_CACHE_ENTRIES = 2048;

interface DeviceTouchEntry {
  persistedAtMs: number;
  lastSeenAtMs: number;
}

const deviceTouchCaches = new WeakMap<Database.Database, Map<string, DeviceTouchEntry>>();

function getDeviceTouchCache(db: Database.Database): Map<string, DeviceTouchEntry> {
  let cache = deviceTouchCaches.get(db);
  if (!cache) {
    cache = new Map();
    deviceTouchCaches.set(db, cache);
  }
  return cache;
}

function setDeviceTouchCacheEntry(
  cache: Map<string, DeviceTouchEntry>,
  deviceId: string,
  entry: DeviceTouchEntry,
): void {
  cache.delete(deviceId);
  cache.set(deviceId, entry);
  while (cache.size > MAX_DEVICE_TOUCH_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

interface UserStore extends SqliteStore {
  readonly search: Pick<SearchIndex, 'removeAgent'>;
  deleteMemoryItemsForOwner: BoundOperation<typeof deleteMemoryItemsForOwner>;
  getDeviceById: BoundOperation<typeof getDeviceById>;
  getUserById: BoundOperation<typeof getUserById>;
  getUserQuota: BoundOperation<typeof getUserQuota>;
}

export function countUsers(self: UserStore): number {
  const row = self.db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
  return row.c;
}

export function hasAdminUser(self: UserStore): boolean {
  const row = self.db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get() as { c: number };
  return row.c > 0;
}

export function getUserById(self: UserStore, id: string): UserRow | null {
  const r = self.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return r ? mapUser(self, r) : null;
}

export function getUserByUsername(self: UserStore, username: string): UserRow | null {
  const r = self.db.prepare('SELECT * FROM users WHERE username = ?').get(username) as Record<string, unknown> | undefined;
  return r ? mapUser(self, r) : null;
}

export function getFirstAdminUser(self: UserStore): UserRow | null {
  const r = self.db
    .prepare("SELECT * FROM users WHERE role = 'admin' ORDER BY created_at_ms ASC LIMIT 1")
    .get() as Record<string, unknown> | undefined;
  return r ? mapUser(self, r) : null;
}

export function listUsers(self: UserStore): UserRow[] {
  const rows = self.db.prepare('SELECT * FROM users ORDER BY created_at_ms ASC').all() as Record<string, unknown>[];
  return rows.map((r) => mapUser(self, r));
}

export function insertUser(self: UserStore, user: UserRow): void {
  self.db
    .prepare(
      `INSERT INTO users (id, username, display_name, role, password_hash, avatar_data_url, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      user.id,
      user.username,
      user.displayName,
      user.role,
      user.passwordHash,
      user.avatarDataUrl,
      user.createdAtMs,
      user.updatedAtMs,
    );
}

export function updateUserProfile(self: UserStore, userId: string, patch: { displayName?: string; avatarDataUrl?: string | null }): UserRow | null {
  const u = self.getUserById(userId);
  if (!u) return null;
  const now = Date.now();
  const displayName = patch.displayName !== undefined ? patch.displayName : u.displayName;
  const avatarDataUrl = patch.avatarDataUrl !== undefined ? patch.avatarDataUrl : u.avatarDataUrl;
  self.db
    .prepare('UPDATE users SET display_name = ?, avatar_data_url = ?, updated_at_ms = ? WHERE id = ?')
    .run(displayName, avatarDataUrl, now, userId);
  return self.getUserById(userId);
}

export function updateUserPassword(self: UserStore, userId: string, passwordHash: string): void {
  self.db
    .prepare('UPDATE users SET password_hash = ?, updated_at_ms = ? WHERE id = ?')
    .run(passwordHash, Date.now(), userId);
}

export function updateUserAdmin(self: UserStore, userId: string, patch: { displayName?: string; role?: UserRole }): UserRow | null {
  const u = self.getUserById(userId);
  if (!u) return null;
  const nextDisplay = patch.displayName !== undefined ? patch.displayName : u.displayName;
  const nextRole = patch.role !== undefined ? patch.role : u.role;
  self.db
    .prepare('UPDATE users SET display_name = ?, role = ?, updated_at_ms = ? WHERE id = ?')
    .run(nextDisplay, nextRole, Date.now(), userId);
  return self.getUserById(userId);
}

export function deleteUser(self: UserStore, userId: string): boolean {
  return self.db.transaction(() => {
    const touchCache = getDeviceTouchCache(self.db);
    if (touchCache.size > 0) {
      const userDevices = self.db.prepare('SELECT id FROM devices WHERE user_id = ?').all(userId) as Array<{ id: string }>;
      for (const { id } of userDevices) touchCache.delete(id);
    }
    const agents = self.db.prepare('SELECT id FROM agents WHERE owner_user_id = ?').all(userId) as Array<{ id: string }>;
    const runOptional = (fn: () => void) => {
      try {
        fn();
      } catch {
        // tolerate partial or legacy schemas
      }
    };
    runOptional(() => self.db.prepare('DELETE FROM mcp_tokens WHERE user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM mcp_handoffs WHERE user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM mcp_user_questions WHERE user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM connector_accounts WHERE owner_user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM connectors WHERE owner_user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM auto_approve_rules WHERE owner_user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM user_memory WHERE user_id = ?').run(userId));
    runOptional(() => self.deleteMemoryItemsForOwner('user', userId));
    runOptional(() => self.db.prepare('DELETE FROM user_quotas WHERE user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM vault_secrets WHERE user_id = ?').run(userId));
    runOptional(() =>
      self.db
        .prepare('DELETE FROM host_settings WHERE scope IN (?, ?, ?) OR scope LIKE ?')
        .run(`user:${userId}`, `migrate_tokens:${userId}`, `migrate_packages:${userId}`, `draft:${userId}:%`),
    );
    runOptional(() =>
      self.db
        .prepare('DELETE FROM webhook_deliveries WHERE webhook_id IN (SELECT id FROM webhooks WHERE owner_user_id = ?)')
        .run(userId),
    );
    runOptional(() => self.db.prepare('DELETE FROM webhooks WHERE owner_user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM activity_inbox WHERE user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM registered_computers WHERE user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM send_nonces WHERE user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM acp_runs WHERE owner_user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM notifications WHERE user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM trays WHERE user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM suggestion_habits WHERE user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM plugin_state WHERE owner_user_id = ?').run(userId));
    runOptional(() => self.db.prepare('DELETE FROM bot_templates WHERE user_id = ?').run(userId));

    const deleted = self.db.prepare('DELETE FROM users WHERE id = ?').run(userId).changes > 0;
    for (const { id } of agents) {
      purgeAgentAssociatedRows(self, id);
    }
    invalidateUserMemoryDiskCache(self.db, userId);
    return deleted;
  })();
}

function mapUser(self: UserStore, r: Record<string, unknown>): UserRow {
  return {
    id: String(r.id),
    username: String(r.username),
    displayName: String(r.display_name),
    role: r.role as UserRole,
    passwordHash: String(r.password_hash),
    avatarDataUrl: typeof r.avatar_data_url === 'string' ? r.avatar_data_url : null,
    createdAtMs: Number(r.created_at_ms),
    updatedAtMs: Number(r.updated_at_ms),
  };
}

export function countActiveDevices(self: UserStore): number {
  const row = self.db.prepare('SELECT COUNT(*) AS c FROM devices WHERE revoked_at_ms IS NULL').get() as { c: number };
  return row.c;
}

export function getDeviceByTokenHash(self: UserStore, tokenHash: string): DeviceRow | null {
  const r = self.db
    .prepare('SELECT * FROM devices WHERE token_hash = ? AND revoked_at_ms IS NULL')
    .get(tokenHash) as Record<string, unknown> | undefined;
  return r ? mapDevice(self, r) : null;
}

export function getDeviceById(self: UserStore, id: string): DeviceRow | null {
  const r = self.db.prepare('SELECT * FROM devices WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return r ? mapDevice(self, r) : null;
}

export function findDeviceByInstall(self: UserStore, platform: string, clientDeviceId: string, userId: string): DeviceRow | null {
  const r = self.db
    .prepare('SELECT * FROM devices WHERE platform = ? AND client_device_id = ? AND user_id = ?')
    .get(platform, clientDeviceId, userId) as Record<string, unknown> | undefined;
  return r ? mapDevice(self, r) : null;
}

export function upsertDevice(self: UserStore, dev: DeviceRow): void {
  getDeviceTouchCache(self.db).delete(dev.id);
  const existing = self.getDeviceById(dev.id);
  if (existing) {
    self.db
      .prepare(
        `UPDATE devices
         SET device_name = ?, platform = ?, client_kind = ?, client_device_id = ?, bundle_id = ?, app_version = ?, token_hash = ?,
             admin_trusted = ?, push_capable = ?, push_config_json = ?, revoked_at_ms = NULL, last_seen_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        dev.deviceName,
        dev.platform,
        dev.clientKind,
        dev.clientDeviceId,
        dev.bundleId,
        dev.appVersion,
        dev.tokenHash,
        dev.adminTrusted ? 1 : 0,
        dev.pushCapable ? 1 : 0,
        JSON.stringify(dev.pushConfig),
        dev.lastSeenAtMs,
        dev.id,
      );
  } else {
    self.db
      .prepare(
        `INSERT INTO devices
         (id, user_id, device_name, platform, client_kind, client_device_id, bundle_id, app_version, token_hash,
          admin_trusted, push_capable, push_config_json, revoked_at_ms, created_at_ms, last_seen_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        dev.id,
        dev.userId,
        dev.deviceName,
        dev.platform,
        dev.clientKind,
        dev.clientDeviceId,
        dev.bundleId,
        dev.appVersion,
        dev.tokenHash,
        dev.adminTrusted ? 1 : 0,
        dev.pushCapable ? 1 : 0,
        JSON.stringify(dev.pushConfig),
        dev.createdAtMs,
        dev.lastSeenAtMs,
      );
  }
}

export function touchDevice(self: UserStore, deviceId: string, opts?: { force?: boolean }): void {
  const now = Date.now();
  const cache = getDeviceTouchCache(self.db);
  const existing = cache.get(deviceId);
  if (!opts?.force && existing && now >= existing.persistedAtMs && now - existing.persistedAtMs < DEVICE_TOUCH_THROTTLE_MS) {
    existing.lastSeenAtMs = now;
    setDeviceTouchCacheEntry(cache, deviceId, existing);
    return;
  }
  self.db.prepare('UPDATE devices SET last_seen_at_ms = ? WHERE id = ?').run(now, deviceId);
  setDeviceTouchCacheEntry(cache, deviceId, { persistedAtMs: now, lastSeenAtMs: now });
}

export function revokeDevice(self: UserStore, deviceId: string): void {
  const now = Date.now();
  const cache = getDeviceTouchCache(self.db);
  const pending = cache.get(deviceId);
  cache.delete(deviceId);
  if (pending && pending.lastSeenAtMs > pending.persistedAtMs) {
    self.db
      .prepare('UPDATE devices SET revoked_at_ms = ?, last_seen_at_ms = MAX(COALESCE(last_seen_at_ms, 0), ?) WHERE id = ?')
      .run(now, pending.lastSeenAtMs, deviceId);
    return;
  }
  self.db.prepare('UPDATE devices SET revoked_at_ms = ? WHERE id = ?').run(now, deviceId);
}

export function deleteDevice(self: UserStore, deviceId: string): boolean {
  getDeviceTouchCache(self.db).delete(deviceId);
  const res = self.db.prepare('DELETE FROM devices WHERE id = ?').run(deviceId);
  return res.changes > 0;
}

export function deleteRevokedDevices(self: UserStore): number {
  const cache = getDeviceTouchCache(self.db);
  if (cache.size > 0) {
    const revokedRows = self.db.prepare('SELECT id FROM devices WHERE revoked_at_ms IS NOT NULL').all() as Array<{ id: string }>;
    for (const { id } of revokedRows) cache.delete(id);
  }
  const res = self.db.prepare('DELETE FROM devices WHERE revoked_at_ms IS NOT NULL').run();
  return res.changes;
}

export function revokeOtherDevices(self: UserStore, userId: string, exceptDeviceId: string | null): number {
  const now = Date.now();
  const cache = getDeviceTouchCache(self.db);
  if (cache.size > 0) {
    const rows = exceptDeviceId
      ? (self.db
          .prepare('SELECT id FROM devices WHERE user_id = ? AND id != ? AND revoked_at_ms IS NULL')
          .all(userId, exceptDeviceId) as Array<{ id: string }>)
      : (self.db
          .prepare('SELECT id FROM devices WHERE user_id = ? AND revoked_at_ms IS NULL')
          .all(userId) as Array<{ id: string }>);
    const flushStmt = self.db.prepare(
      'UPDATE devices SET last_seen_at_ms = MAX(COALESCE(last_seen_at_ms, 0), ?) WHERE id = ?',
    );
    for (const { id } of rows) {
      const pending = cache.get(id);
      if (pending && pending.lastSeenAtMs > pending.persistedAtMs) {
        flushStmt.run(pending.lastSeenAtMs, id);
      }
      cache.delete(id);
    }
  }
  const res = exceptDeviceId
    ? self.db
        .prepare('UPDATE devices SET revoked_at_ms = ? WHERE user_id = ? AND id != ? AND revoked_at_ms IS NULL')
        .run(now, userId, exceptDeviceId)
    : self.db
        .prepare('UPDATE devices SET revoked_at_ms = ? WHERE user_id = ? AND revoked_at_ms IS NULL')
        .run(now, userId);
  return res.changes;
}

export function deleteAdminSessionsForUser(self: UserStore, userId: string, exceptSessionHash?: string | null): number {
  const res = exceptSessionHash
    ? self.db.prepare('DELETE FROM admin_sessions WHERE user_id = ? AND id != ?').run(userId, exceptSessionHash)
    : self.db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').run(userId);
  return res.changes;
}

export function listDevices(self: UserStore, userId?: string): DeviceRow[] {
  const rows = userId
    ? (self.db.prepare('SELECT * FROM devices WHERE user_id = ? ORDER BY last_seen_at_ms DESC, created_at_ms DESC').all(userId) as Record<string, unknown>[])
    : (self.db.prepare('SELECT * FROM devices ORDER BY last_seen_at_ms DESC, created_at_ms DESC').all() as Record<string, unknown>[]);
  return rows.map((r) => mapDevice(self, r));
}

function mapDevice(self: UserStore, r: Record<string, unknown>): DeviceRow {
  return {
    id: String(r.id),
    userId: String(r.user_id),
    deviceName: String(r.device_name),
    platform: String(r.platform),
    clientKind: String(r.client_kind),
    clientDeviceId: String(r.client_device_id),
    bundleId: String(r.bundle_id ?? ''),
    appVersion: String(r.app_version ?? ''),
    tokenHash: String(r.token_hash),
    adminTrusted: Boolean(r.admin_trusted),
    pushCapable: Boolean(r.push_capable),
    pushConfig: safeJsonParse(String(r.push_config_json ?? '{}'), { provider: 'none' }),
    revokedAtMs: r.revoked_at_ms !== null && r.revoked_at_ms !== undefined ? Number(r.revoked_at_ms) : null,
    createdAtMs: Number(r.created_at_ms),
    lastSeenAtMs: Number(r.last_seen_at_ms),
  };
}

export function getUserQuota(self: UserStore, userId: string): {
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
  const row = self.db
    .prepare('SELECT * FROM user_quotas WHERE user_id = ?')
    .get(userId) as Record<string, unknown> | undefined;
  if (!row) {
    return {
      userId,
      enabled: true,
      allowedProfileIds: null,
      allowedProviderIds: null,
      dailySpendLimitUsd: null,
      monthlySpendLimitUsd: null,
      dailyTokenLimit: null,
      concurrencyLimit: null,
      mediaRpmLimit: null,
      updatedAtMs: 0,
    };
  }
  const parseOptArr = (raw: unknown): string[] | null => {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(String) : null;
    } catch {
      return null;
    }
  };
  const parseOptNum = (raw: unknown): number | null =>
    typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  return {
    userId,
    enabled: row.enabled !== 0,
    allowedProfileIds: parseOptArr(row.allowed_profile_ids_json),
    allowedProviderIds: parseOptArr(row.allowed_provider_ids_json),
    dailySpendLimitUsd: parseOptNum(row.daily_spend_limit_usd),
    monthlySpendLimitUsd: parseOptNum(row.monthly_spend_limit_usd),
    dailyTokenLimit: parseOptNum(row.daily_token_limit),
    concurrencyLimit: parseOptNum(row.concurrency_limit),
    mediaRpmLimit: parseOptNum(row.media_rpm_limit),
    updatedAtMs: Number(row.updated_at_ms ?? 0),
  };
}

export function setUserQuota(self: UserStore, userId: string, patch: {
      enabled?: boolean;
      allowedProfileIds?: string[] | null;
      allowedProviderIds?: string[] | null;
      dailySpendLimitUsd?: number | null;
      monthlySpendLimitUsd?: number | null;
      dailyTokenLimit?: number | null;
      concurrencyLimit?: number | null;
      mediaRpmLimit?: number | null;
    }) {
  const cur = self.getUserQuota(userId);
  const now = Date.now();
  const next = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
    allowedProfileIds:
      patch.allowedProfileIds !== undefined ? patch.allowedProfileIds : cur.allowedProfileIds,
    allowedProviderIds:
      patch.allowedProviderIds !== undefined ? patch.allowedProviderIds : cur.allowedProviderIds,
    dailySpendLimitUsd:
      patch.dailySpendLimitUsd !== undefined ? patch.dailySpendLimitUsd : cur.dailySpendLimitUsd,
    monthlySpendLimitUsd:
      patch.monthlySpendLimitUsd !== undefined ? patch.monthlySpendLimitUsd : cur.monthlySpendLimitUsd,
    dailyTokenLimit:
      patch.dailyTokenLimit !== undefined ? patch.dailyTokenLimit : cur.dailyTokenLimit,
    concurrencyLimit:
      patch.concurrencyLimit !== undefined ? patch.concurrencyLimit : cur.concurrencyLimit,
    mediaRpmLimit:
      patch.mediaRpmLimit !== undefined ? patch.mediaRpmLimit : cur.mediaRpmLimit,
  };
  self.db
    .prepare(
      `INSERT INTO user_quotas (
         user_id, enabled, allowed_profile_ids_json, allowed_provider_ids_json,
         daily_spend_limit_usd, monthly_spend_limit_usd, daily_token_limit,
         concurrency_limit, media_rpm_limit, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         enabled = excluded.enabled,
         allowed_profile_ids_json = excluded.allowed_profile_ids_json,
         allowed_provider_ids_json = excluded.allowed_provider_ids_json,
         daily_spend_limit_usd = excluded.daily_spend_limit_usd,
         monthly_spend_limit_usd = excluded.monthly_spend_limit_usd,
         daily_token_limit = excluded.daily_token_limit,
         concurrency_limit = excluded.concurrency_limit,
         media_rpm_limit = excluded.media_rpm_limit,
         updated_at_ms = excluded.updated_at_ms`,
    )
    .run(
      userId,
      next.enabled ? 1 : 0,
      next.allowedProfileIds !== null ? JSON.stringify(next.allowedProfileIds) : null,
      next.allowedProviderIds !== null ? JSON.stringify(next.allowedProviderIds) : null,
      next.dailySpendLimitUsd,
      next.monthlySpendLimitUsd,
      next.dailyTokenLimit,
      next.concurrencyLimit,
      next.mediaRpmLimit,
      now,
    );
  return self.getUserQuota(userId);
}

export function getUserSpendAndTokens(self: UserStore, userId: string, sinceMs: number): { spendUsd: number; totalTokens: number } {
  const row = self.db
    .prepare(
      `SELECT
         COALESCE(SUM(COALESCE(cost_usd, 0)), 0) AS spend_usd,
         COALESCE(SUM(input_tokens + output_tokens + cached_tokens + reasoning_tokens), 0) AS total_tokens
       FROM token_usage_events
       WHERE user_id = ? AND created_at_ms >= ?`,
    )
    .get(userId, sinceMs) as { spend_usd?: number; total_tokens?: number } | undefined;
  return {
    spendUsd: Number(row?.spend_usd ?? 0),
    totalTokens: Number(row?.total_tokens ?? 0),
  };
}

export function getProviderSpendUsd(self: UserStore, providerId: string, sinceMs: number): number {
  const row = self.db
    .prepare(
      `SELECT COALESCE(SUM(COALESCE(cost_usd, 0)), 0) AS spend_usd
       FROM token_usage_events
       WHERE provider_id = ? AND created_at_ms >= ?`,
    )
    .get(providerId, sinceMs) as { spend_usd?: number } | undefined;
  return Number(row?.spend_usd ?? 0);
}
