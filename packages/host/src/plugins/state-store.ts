import type { HostDatabase } from '../storage/db.js';
import { badRequest, HttpError } from '../util/http.js';
import { uuid } from '../util/ids.js';

export type PluginStateScope = 'user' | 'agent';

export const PLUGIN_STATE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
export const MAX_PLUGIN_STATE_VALUE_BYTES = 64 * 1024;
export const MAX_PLUGIN_STATE_KEYS_PER_USER = 500;
export const MAX_PLUGIN_STATE_TOTAL_BYTES_PER_USER = 2 * 1024 * 1024;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface PluginStateEntry {
  key: string;
  value: unknown;
  scope: PluginStateScope;
  agentId: string | null;
  byteSize: number;
  updatedAtMs: number;
}

function validateStateKey(raw: string): string {
  const key = raw.trim();
  if (!PLUGIN_STATE_KEY_RE.test(key)) {
    throw badRequest('Invalid plugin state key (must match ^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$)');
  }
  for (const part of key.split(/[./:]/)) {
    if (FORBIDDEN_KEYS.has(part)) {
      throw badRequest(`Forbidden plugin state key segment: ${part}`);
    }
  }
  return key;
}

function normalizeScope(scope?: string, agentId?: string): { scope: PluginStateScope; agentId: string } {
  const cleanScope: PluginStateScope = scope === 'agent' ? 'agent' : 'user';
  const cleanAgentId = cleanScope === 'agent' ? String(agentId ?? '').trim() : '';
  if (cleanScope === 'agent' && !cleanAgentId) {
    throw badRequest('agentId is required when scope is "agent"');
  }
  return { scope: cleanScope, agentId: cleanAgentId };
}

function encodeValue(value: unknown): { json: string; byteSize: number } {
  let json: string;
  try {
    json = JSON.stringify(value ?? null);
  } catch {
    throw badRequest('Plugin state value must be JSON-serializable');
  }
  if (json === undefined) json = 'null';
  const byteSize = Buffer.byteLength(json, 'utf8');
  if (byteSize > MAX_PLUGIN_STATE_VALUE_BYTES) {
    throw new HttpError(413, `Plugin state value exceeds ${MAX_PLUGIN_STATE_VALUE_BYTES} bytes`);
  }
  return { json, byteSize };
}

function parseValue(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export class PluginStateStore {
  constructor(private readonly db: HostDatabase) {}

  get(params: {
    pluginId: string;
    ownerUserId: string;
    key: string;
    scope?: PluginStateScope;
    agentId?: string;
  }): PluginStateEntry | null {
    const stateKey = validateStateKey(params.key);
    const { scope, agentId } = normalizeScope(params.scope, params.agentId);
    const row = this.db.db
      .prepare(
        `SELECT state_key, value_json, byte_size, updated_at_ms
         FROM plugin_state
         WHERE plugin_id = ? AND owner_user_id = ? AND scope = ? AND agent_id = ? AND state_key = ?`,
      )
      .get(params.pluginId, params.ownerUserId, scope, agentId, stateKey) as
      | { state_key: string; value_json: string; byte_size: number; updated_at_ms: number }
      | undefined;
    if (!row) return null;
    return {
      key: row.state_key,
      value: parseValue(row.value_json),
      scope,
      agentId: agentId || null,
      byteSize: row.byte_size,
      updatedAtMs: row.updated_at_ms,
    };
  }

  private assertQuotaForWrite(pluginId: string, ownerUserId: string, scope: PluginStateScope, agentId: string, stateKey: string, nextBytes: number): void {
    const existing = this.db.db
      .prepare(
        `SELECT byte_size FROM plugin_state
         WHERE plugin_id = ? AND owner_user_id = ? AND scope = ? AND agent_id = ? AND state_key = ?`,
      )
      .get(pluginId, ownerUserId, scope, agentId, stateKey) as { byte_size: number } | undefined;
    const totals = this.db.db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(byte_size), 0) AS total_bytes
         FROM plugin_state
         WHERE plugin_id = ? AND owner_user_id = ?`,
      )
      .get(pluginId, ownerUserId) as { cnt: number; total_bytes: number };

    const nextCount = totals.cnt + (existing ? 0 : 1);
    const nextTotalBytes = totals.total_bytes - (existing?.byte_size ?? 0) + nextBytes;
    if (nextCount > MAX_PLUGIN_STATE_KEYS_PER_USER) {
      throw new HttpError(413, `Plugin state key quota exceeded (max ${MAX_PLUGIN_STATE_KEYS_PER_USER})`);
    }
    if (nextTotalBytes > MAX_PLUGIN_STATE_TOTAL_BYTES_PER_USER) {
      throw new HttpError(413, `Plugin state storage quota exceeded (max ${MAX_PLUGIN_STATE_TOTAL_BYTES_PER_USER} bytes)`);
    }
  }

  set(params: {
    pluginId: string;
    ownerUserId: string;
    key: string;
    value: unknown;
    scope?: PluginStateScope;
    agentId?: string;
  }): PluginStateEntry {
    const stateKey = validateStateKey(params.key);
    const { scope, agentId } = normalizeScope(params.scope, params.agentId);
    const { json, byteSize } = encodeValue(params.value);
    const now = Date.now();
    this.db.db.transaction(() => {
      this.assertQuotaForWrite(params.pluginId, params.ownerUserId, scope, agentId, stateKey, byteSize);
      this.db.db
        .prepare(
          `INSERT INTO plugin_state (plugin_id, owner_user_id, scope, agent_id, state_key, value_json, byte_size, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(plugin_id, owner_user_id, scope, agent_id, state_key) DO UPDATE SET
             value_json = excluded.value_json,
             byte_size = excluded.byte_size,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(params.pluginId, params.ownerUserId, scope, agentId, stateKey, json, byteSize, now);
    })();
    return {
      key: stateKey,
      value: parseValue(json),
      scope,
      agentId: agentId || null,
      byteSize,
      updatedAtMs: now,
    };
  }

  delete(params: {
    pluginId: string;
    ownerUserId: string;
    key: string;
    scope?: PluginStateScope;
    agentId?: string;
  }): boolean {
    const stateKey = validateStateKey(params.key);
    const { scope, agentId } = normalizeScope(params.scope, params.agentId);
    const res = this.db.db
      .prepare(
        `DELETE FROM plugin_state
         WHERE plugin_id = ? AND owner_user_id = ? AND scope = ? AND agent_id = ? AND state_key = ?`,
      )
      .run(params.pluginId, params.ownerUserId, scope, agentId, stateKey);
    return res.changes > 0;
  }

  list(params: {
    pluginId: string;
    ownerUserId: string;
    scope?: PluginStateScope;
    agentId?: string;
    prefix?: string;
    limit?: number;
  }): PluginStateEntry[] {
    const { scope, agentId } = normalizeScope(params.scope, params.agentId);
    const limit = Math.max(1, Math.min(200, Math.floor(params.limit ?? 50)));
    const prefix = params.prefix?.trim() ?? '';
    const rows = prefix
      ? (this.db.db
          .prepare(
            `SELECT state_key, value_json, byte_size, updated_at_ms
             FROM plugin_state
             WHERE plugin_id = ? AND owner_user_id = ? AND scope = ? AND agent_id = ? AND state_key LIKE ?
             ORDER BY updated_at_ms DESC
             LIMIT ?`,
          )
          .all(params.pluginId, params.ownerUserId, scope, agentId, `${prefix.replace(/[%_\\]/g, '\\$&')}%`, limit) as Array<{
          state_key: string;
          value_json: string;
          byte_size: number;
          updated_at_ms: number;
        }>)
      : (this.db.db
          .prepare(
            `SELECT state_key, value_json, byte_size, updated_at_ms
             FROM plugin_state
             WHERE plugin_id = ? AND owner_user_id = ? AND scope = ? AND agent_id = ?
             ORDER BY updated_at_ms DESC
             LIMIT ?`,
          )
          .all(params.pluginId, params.ownerUserId, scope, agentId, limit) as Array<{
          state_key: string;
          value_json: string;
          byte_size: number;
          updated_at_ms: number;
        }>);
    return rows.map((row) => ({
      key: row.state_key,
      value: parseValue(row.value_json),
      scope,
      agentId: agentId || null,
      byteSize: row.byte_size,
      updatedAtMs: row.updated_at_ms,
    }));
  }

  append(params: {
    pluginId: string;
    ownerUserId: string;
    key: string;
    item: unknown;
    scope?: PluginStateScope;
    agentId?: string;
    maxItems?: number;
  }): { entry: PluginStateEntry; item: unknown; items: unknown[] } {
    const stateKey = validateStateKey(params.key);
    const { scope, agentId } = normalizeScope(params.scope, params.agentId);
    const maxItems = Math.max(1, Math.min(500, Math.floor(params.maxItems ?? 100)));
    const now = Date.now();
    let storedItem: unknown = params.item;
    let nextItems: unknown[] = [];
    let nextByteSize = 0;

    this.db.db.transaction(() => {
      const existing = this.db.db
        .prepare(
          `SELECT value_json FROM plugin_state
           WHERE plugin_id = ? AND owner_user_id = ? AND scope = ? AND agent_id = ? AND state_key = ?`,
        )
        .get(params.pluginId, params.ownerUserId, scope, agentId, stateKey) as { value_json: string } | undefined;
      const curParsed = existing ? parseValue(existing.value_json) : [];
      const curArr = Array.isArray(curParsed) ? curParsed : [];
      if (params.item && typeof params.item === 'object' && !Array.isArray(params.item)) {
        const obj = params.item as Record<string, unknown>;
        storedItem = {
          id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : uuid().slice(0, 12),
          createdAtMs: typeof obj.createdAtMs === 'number' ? obj.createdAtMs : now,
          ...obj,
        };
      } else {
        storedItem = { id: uuid().slice(0, 12), text: String(params.item ?? ''), createdAtMs: now };
      }
      nextItems = [...curArr, storedItem].slice(-maxItems);
      const encoded = encodeValue(nextItems);
      nextByteSize = encoded.byteSize;
      this.assertQuotaForWrite(params.pluginId, params.ownerUserId, scope, agentId, stateKey, encoded.byteSize);
      this.db.db
        .prepare(
          `INSERT INTO plugin_state (plugin_id, owner_user_id, scope, agent_id, state_key, value_json, byte_size, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(plugin_id, owner_user_id, scope, agent_id, state_key) DO UPDATE SET
             value_json = excluded.value_json,
             byte_size = excluded.byte_size,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(params.pluginId, params.ownerUserId, scope, agentId, stateKey, encoded.json, encoded.byteSize, now);
    })();

    return {
      entry: {
        key: stateKey,
        value: nextItems,
        scope,
        agentId: agentId || null,
        byteSize: nextByteSize,
        updatedAtMs: now,
      },
      item: storedItem,
      items: nextItems,
    };
  }

  removeItem(params: {
    pluginId: string;
    ownerUserId: string;
    key: string;
    id?: string;
    index?: number;
    scope?: PluginStateScope;
    agentId?: string;
  }): { removed: boolean; items: unknown[]; entry: PluginStateEntry | null } {
    const stateKey = validateStateKey(params.key);
    const { scope, agentId } = normalizeScope(params.scope, params.agentId);
    const now = Date.now();
    let removed = false;
    let nextItems: unknown[] = [];
    let updatedEntry: PluginStateEntry | null = null;

    this.db.db.transaction(() => {
      const existing = this.db.db
        .prepare(
          `SELECT value_json FROM plugin_state
           WHERE plugin_id = ? AND owner_user_id = ? AND scope = ? AND agent_id = ? AND state_key = ?`,
        )
        .get(params.pluginId, params.ownerUserId, scope, agentId, stateKey) as { value_json: string } | undefined;
      if (!existing) return;
      const curParsed = parseValue(existing.value_json);
      if (!Array.isArray(curParsed)) return;
      if (params.id) {
        const targetId = params.id.trim();
        nextItems = curParsed.filter((el) => {
          const match = Boolean(el && typeof el === 'object' && (el as { id?: unknown }).id === targetId);
          if (match) removed = true;
          return !match;
        });
      } else if (typeof params.index === 'number' && Number.isInteger(params.index) && params.index >= 0 && params.index < curParsed.length) {
        nextItems = curParsed.filter((_el, idx) => idx !== params.index);
        removed = true;
      } else {
        nextItems = curParsed;
      }
      if (!removed) return;
      const encoded = encodeValue(nextItems);
      this.assertQuotaForWrite(params.pluginId, params.ownerUserId, scope, agentId, stateKey, encoded.byteSize);
      this.db.db
        .prepare(
          `UPDATE plugin_state SET value_json = ?, byte_size = ?, updated_at_ms = ?
           WHERE plugin_id = ? AND owner_user_id = ? AND scope = ? AND agent_id = ? AND state_key = ?`,
        )
        .run(encoded.json, encoded.byteSize, now, params.pluginId, params.ownerUserId, scope, agentId, stateKey);
      updatedEntry = {
        key: stateKey,
        value: nextItems,
        scope,
        agentId: agentId || null,
        byteSize: encoded.byteSize,
        updatedAtMs: now,
      };
    })();

    return { removed, items: nextItems, entry: updatedEntry };
  }

  getUsage(pluginId: string, ownerUserId?: string): {
    pluginId: string;
    keyCount: number;
    totalBytes: number;
    userCount: number;
    lastUpdatedAtMs: number | null;
    quotas: {
      maxValueBytes: number;
      maxKeysPerUser: number;
      maxTotalBytesPerUser: number;
    };
    scopes: Array<{
      ownerUserId: string;
      scope: PluginStateScope;
      agentId: string | null;
      keyCount: number;
      totalBytes: number;
      lastUpdatedAtMs: number;
    }>;
  } {
    const cleanPluginId = pluginId.trim();
    const aggSql = ownerUserId
      ? `SELECT COUNT(*) AS key_count, COALESCE(SUM(byte_size), 0) AS total_bytes, COUNT(DISTINCT owner_user_id) AS user_count, MAX(updated_at_ms) AS last_updated_at_ms
         FROM plugin_state WHERE plugin_id = ? AND owner_user_id = ?`
      : `SELECT COUNT(*) AS key_count, COALESCE(SUM(byte_size), 0) AS total_bytes, COUNT(DISTINCT owner_user_id) AS user_count, MAX(updated_at_ms) AS last_updated_at_ms
         FROM plugin_state WHERE plugin_id = ?`;
    const agg = (
      ownerUserId
        ? this.db.db.prepare(aggSql).get(cleanPluginId, ownerUserId)
        : this.db.db.prepare(aggSql).get(cleanPluginId)
    ) as { key_count: number; total_bytes: number; user_count: number; last_updated_at_ms: number | null };

    const scopeSql = ownerUserId
      ? `SELECT owner_user_id, scope, agent_id, COUNT(*) AS key_count, COALESCE(SUM(byte_size), 0) AS total_bytes, MAX(updated_at_ms) AS last_updated_at_ms
         FROM plugin_state WHERE plugin_id = ? AND owner_user_id = ?
         GROUP BY owner_user_id, scope, agent_id ORDER BY total_bytes DESC, owner_user_id ASC`
      : `SELECT owner_user_id, scope, agent_id, COUNT(*) AS key_count, COALESCE(SUM(byte_size), 0) AS total_bytes, MAX(updated_at_ms) AS last_updated_at_ms
         FROM plugin_state WHERE plugin_id = ?
         GROUP BY owner_user_id, scope, agent_id ORDER BY total_bytes DESC, owner_user_id ASC`;
    const scopeRows = (
      ownerUserId
        ? this.db.db.prepare(scopeSql).all(cleanPluginId, ownerUserId)
        : this.db.db.prepare(scopeSql).all(cleanPluginId)
    ) as Array<{
      owner_user_id: string;
      scope: string;
      agent_id: string;
      key_count: number;
      total_bytes: number;
      last_updated_at_ms: number;
    }>;

    return {
      pluginId: cleanPluginId,
      keyCount: Number(agg?.key_count ?? 0),
      totalBytes: Number(agg?.total_bytes ?? 0),
      userCount: Number(agg?.user_count ?? 0),
      lastUpdatedAtMs: agg?.last_updated_at_ms != null ? Number(agg.last_updated_at_ms) : null,
      quotas: {
        maxValueBytes: MAX_PLUGIN_STATE_VALUE_BYTES,
        maxKeysPerUser: MAX_PLUGIN_STATE_KEYS_PER_USER,
        maxTotalBytesPerUser: MAX_PLUGIN_STATE_TOTAL_BYTES_PER_USER,
      },
      scopes: scopeRows.map((row) => ({
        ownerUserId: String(row.owner_user_id),
        scope: row.scope === 'agent' ? 'agent' : 'user',
        agentId: row.agent_id ? String(row.agent_id) : null,
        keyCount: Number(row.key_count ?? 0),
        totalBytes: Number(row.total_bytes ?? 0),
        lastUpdatedAtMs: Number(row.last_updated_at_ms ?? 0),
      })),
    };
  }

  clearPlugin(pluginId: string): number {
    return this.db.db.prepare('DELETE FROM plugin_state WHERE plugin_id = ?').run(pluginId).changes;
  }
}
