import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { AgentMemoryPolicy, AgentSharedMemoryAccess, ExternalMemoryCustomEndpoints, ExternalMemoryMcpTools, ExternalMemoryProviderKind, ExternalMemoryProviderMode, ExternalMemoryScopePolicy, MemoryCategory, MemoryExtractionSettings, MemoryStatus } from '@rokbot/protocol';
import { uuid } from '../../util/ids.js';
import { decryptVaultSecret, encryptVaultSecret } from '../../util/vault-crypto.js';
import type { MemoryItemRow, MemoryExtractionCursorRow, RawMemoryConfig } from '../db-types.js';
import { safeJsonParse } from '../db-helpers.js';
import type { BoundOperation, SqliteStore, JsonScopes } from './context.js';
import type { getAgentMemory, getUserMemory } from './settings-locale.js';

interface MemoryStore extends SqliteStore, JsonScopes {
  readonly dataDir: string;
  getAgentMemory: BoundOperation<typeof getAgentMemory>;
  getUserMemory: BoundOperation<typeof getUserMemory>;
  getMemoryItemById: BoundOperation<typeof getMemoryItemById>;
  getMemoryExtractionCursor: BoundOperation<typeof getMemoryExtractionCursor>;
  getMemoryConfigPublic: BoundOperation<typeof getMemoryConfigPublic>;
  getMemoryConfigRaw: BoundOperation<typeof getMemoryConfigRaw>;
  getAgentMemoryPolicy: BoundOperation<typeof getAgentMemoryPolicy>;
  setAgentMemoryPolicy: BoundOperation<typeof setAgentMemoryPolicy>;
  listMemoryItems: BoundOperation<typeof listMemoryItems>;
  saveMemoryConfig: BoundOperation<typeof saveMemoryConfig>;
}

const VALID_MEMORY_CATEGORIES = new Set(['profile', 'preference', 'feedback', 'project', 'fact', 'reference']);
const VALID_MEMORY_STATUSES = new Set(['active', 'superseded', 'archived', 'rejected']);

interface CachedMemoryConfig {
  dataVersion: number;
  config: RawMemoryConfig;
}

const memoryConfigCache = new WeakMap<Database.Database, CachedMemoryConfig>();
const memoryConfigRevisions = new WeakMap<Database.Database, number>();
const memoryConfigListeners = new WeakMap<
  Database.Database,
  Set<{ ref: WeakRef<object>; onSave: (target: object) => void }>
>();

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

export function getMemoryConfigRevision(db: Database.Database | undefined | null): number {
  if (!db || typeof db !== 'object') return 0;
  return memoryConfigRevisions.get(db) ?? 0;
}

function bumpMemoryConfigRevision(db: Database.Database | undefined | null): void {
  if (!db || typeof db !== 'object') return;
  memoryConfigRevisions.set(db, (memoryConfigRevisions.get(db) ?? 0) + 1);
}

export function invalidateMemoryConfigCache(db: Database.Database | undefined | null): void {
  if (!db || typeof db !== 'object') return;
  memoryConfigCache.delete(db);
  bumpMemoryConfigRevision(db);
}

export function onMemoryConfigSaved<T extends object>(
  db: Database.Database | undefined | null,
  target: T,
  onSave: (target: T) => void,
): void {
  if (!db || typeof db !== 'object') return;
  let set = memoryConfigListeners.get(db);
  if (!set) {
    set = new Set();
    memoryConfigListeners.set(db, set);
  }
  set.add({
    ref: new WeakRef(target),
    onSave: onSave as (t: object) => void,
  });
}

function notifyMemoryConfigSaved(db: Database.Database | undefined | null): void {
  if (!db || typeof db !== 'object') return;
  const set = memoryConfigListeners.get(db);
  if (!set) return;
  for (const entry of set) {
    const target = entry.ref.deref();
    if (!target) {
      set.delete(entry);
      continue;
    }
    try {
      entry.onSave(target);
    } catch {
      // non-fatal
    }
  }
}

function mapMemoryItemRow(self: MemoryStore, r: Record<string, unknown>): MemoryItemRow {
  const rawCat = String(r.category ?? 'fact');
  const rawStatus = String(r.status ?? 'active');
  return {
    id: String(r.id),
    scope: String(r.scope) as 'agent' | 'user',
    ownerId: String(r.owner_id),
    category: (VALID_MEMORY_CATEGORIES.has(rawCat) ? rawCat : 'fact') as MemoryCategory,
    status: (VALID_MEMORY_STATUSES.has(rawStatus) ? rawStatus : 'active') as MemoryStatus,
    title: String(r.title ?? ''),
    content: String(r.content ?? ''),
    tags: safeJsonParse<string[]>(String(r.tags_json ?? '[]'), []),
    importance: Number(r.importance ?? 1.0),
    confidence: Number.isFinite(Number(r.confidence)) ? Number(r.confidence) : 1.0,
    pinned: Boolean(r.pinned),
    source: String(r.source ?? 'manual'),
    evidenceCount: Math.max(1, Math.floor(Number(r.evidence_count ?? 1) || 1)),
    supersededBy: r.superseded_by ? String(r.superseded_by) : null,
    validAtMs: r.valid_at_ms !== null && r.valid_at_ms !== undefined ? Number(r.valid_at_ms) : null,
    invalidAtMs: r.invalid_at_ms !== null && r.invalid_at_ms !== undefined ? Number(r.invalid_at_ms) : null,
    sourceEntryIds: safeJsonParse<string[]>(String(r.source_entry_ids_json ?? '[]'), []),
    contentHash: String(r.content_hash ?? ''),
    createdAtMs: Number(r.created_at_ms ?? 0),
    updatedAtMs: Number(r.updated_at_ms ?? 0),
  };
}

function mapMemoryItemPromptRow(r: Record<string, unknown>): MemoryItemRow {
  const rawCat = String(r.category ?? 'fact');
  const rawStatus = String(r.status ?? 'active');
  return {
    id: String(r.id),
    scope: String(r.scope) as 'agent' | 'user',
    ownerId: String(r.owner_id),
    category: (VALID_MEMORY_CATEGORIES.has(rawCat) ? rawCat : 'fact') as MemoryCategory,
    status: (VALID_MEMORY_STATUSES.has(rawStatus) ? rawStatus : 'active') as MemoryStatus,
    title: '',
    content: String(r.content ?? ''),
    tags: [],
    importance: Number(r.importance ?? 1.0),
    confidence: Number.isFinite(Number(r.confidence)) ? Number(r.confidence) : 1.0,
    pinned: Boolean(r.pinned),
    source: 'manual',
    evidenceCount: Math.max(1, Math.floor(Number(r.evidence_count ?? 1) || 1)),
    supersededBy: null,
    validAtMs: null,
    invalidAtMs: null,
    sourceEntryIds: [],
    contentHash: '',
    createdAtMs: 0,
    updatedAtMs: Number(r.updated_at_ms ?? 0),
  };
}

function syncMemoryItemFtsRow(self: MemoryStore, row: MemoryItemRow): void {
  try {
    self.db.prepare('DELETE FROM memory_items_fts WHERE item_id = ?').run(row.id);
    if (row.status !== 'active') return;
    self.db
      .prepare(
        'INSERT INTO memory_items_fts (item_id, scope, owner_id, title, content, tags) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(row.id, row.scope, row.ownerId, row.title, row.content, row.tags.join(' '));
  } catch {
    // FTS5 may be unavailable; ignore cleanly.
  }
}

export function getMemoryItemById(self: MemoryStore, id: string): MemoryItemRow | null {
  const row = self.db.prepare('SELECT * FROM memory_items WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? mapMemoryItemRow(self, row) : null;
}

export function upsertMemoryItem(self: MemoryStore, params: {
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
  const now = Date.now();
  const category = params.category ?? 'fact';
  const status = params.status ?? 'active';
  const confidence = Math.max(0.1, Math.min(1.0, params.confidence ?? 1.0));
  const entryIds = Array.isArray(params.sourceEntryIds) ? [...new Set(params.sourceEntryIds.filter(Boolean))].slice(0, 20) : [];
  const existing = self.db
    .prepare('SELECT * FROM memory_items WHERE scope = ? AND owner_id = ? AND content_hash = ?')
    .get(params.scope, params.ownerId, params.contentHash) as Record<string, unknown> | undefined;
  const id = existing ? String(existing.id) : `mem-${uuid().slice(0, 10)}`;
  if (existing) {
    const prevIds = safeJsonParse<string[]>(String(existing.source_entry_ids_json ?? '[]'), []);
    const mergedIds = [...new Set([...prevIds, ...entryIds])].slice(-20);
    const nextStatus = existing.status === 'rejected' ? 'rejected' : status;
    self.db
      .prepare(
        `UPDATE memory_items
         SET category = ?, status = ?, title = ?, content = ?, tags_json = ?,
             importance = MAX(importance, ?), confidence = MAX(confidence, ?),
             pinned = ?, evidence_count = evidence_count + 1,
             source_entry_ids_json = ?, invalid_at_ms = CASE WHEN ? = 'active' THEN NULL ELSE invalid_at_ms END,
             updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        params.category ? category : String(existing.category ?? category),
        nextStatus,
        params.title || String(existing.title ?? ''),
        params.content,
        JSON.stringify(params.tags.length > 0 ? params.tags : safeJsonParse<string[]>(String(existing.tags_json ?? '[]'), [])),
        params.importance,
        confidence,
        params.pinned ? 1 : existing.pinned ? 1 : 0,
        JSON.stringify(mergedIds),
        nextStatus,
        now,
        id,
      );
  } else {
    self.db
      .prepare(
        `INSERT INTO memory_items (
          id, scope, owner_id, category, status, title, content, tags_json,
          importance, confidence, pinned, source, evidence_count,
          superseded_by, valid_at_ms, invalid_at_ms, source_entry_ids_json,
          content_hash, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, NULL, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.scope,
        params.ownerId,
        category,
        status,
        params.title,
        params.content,
        JSON.stringify(params.tags),
        params.importance,
        confidence,
        params.pinned ? 1 : 0,
        params.source,
        params.validAtMs ?? now,
        JSON.stringify(entryIds),
        params.contentHash,
        now,
        now,
      );
  }
  const row = self.db.prepare('SELECT * FROM memory_items WHERE id = ?').get(id) as Record<string, unknown>;
  const mapped = mapMemoryItemRow(self, row);
  syncMemoryItemFtsRow(self, mapped);
  return mapped;
}

export function updateMemoryItem(self: MemoryStore, id: string, patch: Partial<{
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
  const existing = self.getMemoryItemById(id);
  if (!existing) return null;
  const now = Date.now();
  const nextContent = patch.content !== undefined ? patch.content.trim() : existing.content;
  if (!nextContent) return existing;
  const nextHash =
    patch.contentHash ??
    (patch.content !== undefined
      ? createHash('sha256').update(nextContent.toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 24)
      : existing.contentHash);
  const nextStatus = patch.status ?? existing.status;
  const nextInvalid =
    patch.invalidAtMs !== undefined
      ? patch.invalidAtMs
      : nextStatus === 'active'
        ? null
        : existing.invalidAtMs ?? now;
  try {
    self.db
      .prepare(
        `UPDATE memory_items
         SET category = ?, status = ?, title = ?, content = ?, tags_json = ?,
             importance = ?, confidence = ?, pinned = ?, superseded_by = ?,
             valid_at_ms = ?, invalid_at_ms = ?, source_entry_ids_json = ?,
             content_hash = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        patch.category ?? existing.category,
        nextStatus,
        patch.title ?? existing.title,
        nextContent,
        JSON.stringify(patch.tags ?? existing.tags),
        patch.importance !== undefined ? Math.max(0.1, Math.min(2.0, patch.importance)) : existing.importance,
        patch.confidence !== undefined ? Math.max(0.1, Math.min(1.0, patch.confidence)) : existing.confidence,
        patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned ? 1 : 0,
        patch.supersededBy !== undefined ? patch.supersededBy : existing.supersededBy,
        patch.validAtMs !== undefined ? patch.validAtMs : existing.validAtMs,
        nextInvalid,
        JSON.stringify(patch.sourceEntryIds ?? existing.sourceEntryIds),
        nextHash,
        now,
        id,
      );
  } catch {
    // Unique constraint collision on content_hash: keep metadata update without hash change
    self.db
      .prepare(
        `UPDATE memory_items
         SET category = ?, status = ?, title = ?, tags_json = ?,
             importance = ?, confidence = ?, pinned = ?, superseded_by = ?,
             valid_at_ms = ?, invalid_at_ms = ?, updated_at_ms = ?
         WHERE id = ?`,
      )
      .run(
        patch.category ?? existing.category,
        nextStatus,
        patch.title ?? existing.title,
        JSON.stringify(patch.tags ?? existing.tags),
        patch.importance !== undefined ? Math.max(0.1, Math.min(2.0, patch.importance)) : existing.importance,
        patch.confidence !== undefined ? Math.max(0.1, Math.min(1.0, patch.confidence)) : existing.confidence,
        patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned ? 1 : 0,
        patch.supersededBy !== undefined ? patch.supersededBy : existing.supersededBy,
        patch.validAtMs !== undefined ? patch.validAtMs : existing.validAtMs,
        nextInvalid,
        now,
        id,
      );
  }
  const updated = self.getMemoryItemById(id);
  if (updated) syncMemoryItemFtsRow(self, updated);
  return updated;
}

export function supersedeMemoryItem(self: MemoryStore, oldId: string, newId: string, nowMs = Date.now()): boolean {
  if (!oldId || !newId || oldId === newId) return false;
  const res = self.db
    .prepare(
      `UPDATE memory_items
       SET status = 'superseded', superseded_by = ?, invalid_at_ms = ?, updated_at_ms = ?
       WHERE id = ? AND status = 'active'`,
    )
    .run(newId, nowMs, nowMs, oldId);
  if (res.changes > 0) {
    try {
      self.db.prepare('DELETE FROM memory_items_fts WHERE item_id = ?').run(oldId);
    } catch {
      // ignore if FTS unavailable
    }
    return true;
  }
  return false;
}

export function reinforceMemoryItem(self: MemoryStore, id: string, nowMs = Date.now(), addEntryIds: string[] = []): MemoryItemRow | null {
  const existing = self.getMemoryItemById(id);
  if (!existing) return null;
  const mergedIds = [...new Set([...existing.sourceEntryIds, ...addEntryIds.filter(Boolean)])].slice(-20);
  self.db
    .prepare(
      `UPDATE memory_items
       SET evidence_count = evidence_count + 1,
           confidence = MIN(1.0, confidence + 0.05),
           source_entry_ids_json = ?,
           updated_at_ms = ?
       WHERE id = ?`,
    )
    .run(JSON.stringify(mergedIds), nowMs, id);
  return self.getMemoryItemById(id);
}

export function deleteMemoryItem(self: MemoryStore, id: string): boolean {
  const res = self.db.prepare('DELETE FROM memory_items WHERE id = ?').run(id);
  try {
    self.db.prepare('DELETE FROM memory_items_fts WHERE item_id = ?').run(id);
  } catch {
    // ignore if FTS unavailable
  }
  return res.changes > 0;
}

export function deleteMemoryItemsForOwner(self: MemoryStore, scope: 'agent' | 'user', ownerId: string): number {
  let deleted = 0;
  try {
    const run = self.db.transaction(() => {
      const rows = self.db
        .prepare('SELECT id FROM memory_items WHERE scope = ? AND owner_id = ?')
        .all(scope, ownerId) as Array<{ id: string }>;
      if (rows.length > 0) {
        const delFts = self.db.prepare('DELETE FROM memory_items_fts WHERE item_id = ?');
        for (const r of rows) {
          try {
            delFts.run(r.id);
          } catch {
            // ignore if FTS unavailable
          }
        }
      }
      const res = self.db.prepare('DELETE FROM memory_items WHERE scope = ? AND owner_id = ?').run(scope, ownerId);
      deleted = res.changes;
      if (scope === 'agent') {
        const escaped = ownerId.replace(/[\\%_]/g, '\\$&');
        self.db
          .prepare("DELETE FROM memory_extraction_cursors WHERE agent_id = ? OR agent_id LIKE ? ESCAPE '\\' OR agent_id LIKE ? ESCAPE '\\'")
          .run(ownerId, `${escaped}::%`, `%::${escaped}`);
      }
    });
    run();
  } catch {
    // tolerate older schemas
  }
  return deleted;
}

export function runMemoryV3MigrationIfNeeded(self: MemoryStore): void {
  try {
    const sentinel = self.getJsonScope<{ version?: number } | null>('memory_v3_migrated', null);
    if (sentinel && Number(sentinel.version ?? 0) >= 3) return;

    const run = self.db.transaction(() => {
      const now = Date.now();
      const autoSources = new Set([
        'auto_extract',
        'auto-consolidation',
        'pre_compaction',
        'dream_consolidation',
        'manual_extract',
      ]);
      const activeRows = self.db
        .prepare("SELECT * FROM memory_items WHERE status = 'active'")
        .all() as Record<string, unknown>[];

      const normCache = new Map<string, string>();
      const getManualNorm = (scope: 'agent' | 'user', ownerId: string): string => {
        const key = `${scope}:${ownerId}`;
        if (normCache.has(key)) return normCache.get(key)!;
        const txt = scope === 'user' ? self.getUserMemory(ownerId).content : self.getAgentMemory(ownerId).content;
        const norm = txt.toLowerCase().replace(/\s+/g, ' ').trim();
        normCache.set(key, norm);
        return norm;
      };

      const archiveStmt = self.db.prepare(
        "UPDATE memory_items SET status = 'archived', invalid_at_ms = ?, updated_at_ms = ? WHERE id = ?",
      );
      const delFtsStmt = self.db.prepare('DELETE FROM memory_items_fts WHERE item_id = ?');
      let archivedCount = 0;

      for (const r of activeRows) {
        const source = String(r.source ?? 'manual');
        if (!autoSources.has(source)) continue;
        const scope = String(r.scope) === 'user' ? 'user' : 'agent';
        const ownerId = String(r.owner_id ?? '');
        const contentNorm = String(r.content ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
        const manualNorm = getManualNorm(scope, ownerId);
        if (manualNorm && contentNorm && manualNorm.includes(contentNorm)) continue;
        const id = String(r.id);
        archiveStmt.run(now, now, id);
        try {
          delFtsStmt.run(id);
        } catch {
          // ignore if FTS unavailable
        }
        archivedCount += 1;
      }

      const storedCfg = self.getJsonScope<Partial<RawMemoryConfig> | null>('memory_config', null);
      if (storedCfg && Number(storedCfg.configVersion ?? 0) < 3) {
        self.setJsonScope('memory_config', {
          ...storedCfg,
          configVersion: 3,
          enabled: false,
          autoDreamEnabled: false,
          extractFromGroupChat: false,
          preCompactionFlush: false,
          writeGuardEnabled: storedCfg.writeGuardEnabled !== undefined ? Boolean(storedCfg.writeGuardEnabled) : true,
        });
        invalidateMemoryConfigCache(self.db);
      }

      self.setJsonScope('memory_v3_migrated', {
        version: 3,
        migratedAtMs: now,
        archivedLegacyAutoItems: archivedCount,
      });
    });
    run();
  } catch {
    // non-fatal during startup
  }
}

export function listMemoryItems(self: MemoryStore, params: {
    owners: Array<{ scope: 'agent' | 'user'; ownerId: string }>;
    status?: MemoryStatus | 'all';
    category?: MemoryCategory | string;
    limit?: number;
  }): MemoryItemRow[] {
  if (params.owners.length === 0) return [];
  const ownerClause = params.owners.map(() => '(scope = ? AND owner_id = ?)').join(' OR ');
  const where: string[] = [`(${ownerClause})`];
  const bind: unknown[] = [];
  for (const o of params.owners) {
    bind.push(o.scope, o.ownerId);
  }
  if (params.status && params.status !== 'all') {
    where.push('status = ?');
    bind.push(params.status);
  }
  if (params.category && params.category !== 'all') {
    where.push('category = ?');
    bind.push(params.category);
  }
  bind.push(Math.max(1, Math.min(500, params.limit ?? 250)));
  const rows = self.db
    .prepare(`SELECT * FROM memory_items WHERE ${where.join(' AND ')} ORDER BY pinned DESC, updated_at_ms DESC LIMIT ?`)
    .all(...bind) as Record<string, unknown>[];
  return rows.map((r) => mapMemoryItemRow(self, r));
}

export function listMemoryItemsForPrompt(
  self: SqliteStore,
  params: {
    owners: Array<{ scope: 'agent' | 'user'; ownerId: string }>;
    limit?: number;
  },
): MemoryItemRow[] {
  if (params.owners.length === 0) return [];
  const ownerClause = params.owners.map(() => '(scope = ? AND owner_id = ?)').join(' OR ');
  const bind: unknown[] = [];
  for (const o of params.owners) {
    bind.push(o.scope, o.ownerId);
  }
  bind.push(Math.max(1, Math.min(500, params.limit ?? 100)));
  const rows = self.db
    .prepare(
      `SELECT id, scope, owner_id, category, status, content, importance, confidence,
              pinned, evidence_count, updated_at_ms
       FROM memory_items
       WHERE (${ownerClause}) AND status = 'active'
       ORDER BY pinned DESC, updated_at_ms DESC
       LIMIT ?`,
    )
    .all(...bind) as Record<string, unknown>[];
  return rows.map((r) => mapMemoryItemPromptRow(r));
}

export function listMemoryItemsForOwners(self: MemoryStore, owners: Array<{ scope: 'agent' | 'user'; ownerId: string }>, limit = 250): MemoryItemRow[] {
  return self.listMemoryItems({ owners, status: 'active', limit });
}

export function getMemoryExtractionCursor(self: MemoryStore, agentId: string): MemoryExtractionCursorRow {
  const row = self.db
    .prepare('SELECT * FROM memory_extraction_cursors WHERE agent_id = ?')
    .get(agentId) as Record<string, unknown> | undefined;
  if (!row) {
    return {
      agentId,
      lastExtractedSeq: 0,
      lastExtractedAtMs: 0,
      lastDreamAtMs: 0,
      itemsSinceDream: 0,
      lastError: null,
      updatedAtMs: 0,
    };
  }
  return {
    agentId: String(row.agent_id),
    lastExtractedSeq: Number(row.last_extracted_seq ?? 0),
    lastExtractedAtMs: Number(row.last_extracted_at_ms ?? 0),
    lastDreamAtMs: Number(row.last_dream_at_ms ?? 0),
    itemsSinceDream: Number(row.items_since_dream ?? 0),
    lastError: row.last_error ? String(row.last_error) : null,
    updatedAtMs: Number(row.updated_at_ms ?? 0),
  };
}

export function upsertMemoryExtractionCursor(self: MemoryStore, agentId: string, patch: Partial<Omit<MemoryExtractionCursorRow, 'agentId' | 'updatedAtMs'>>): MemoryExtractionCursorRow {
  const cur = self.getMemoryExtractionCursor(agentId);
  const now = Date.now();
  const next: MemoryExtractionCursorRow = {
    agentId,
    lastExtractedSeq: patch.lastExtractedSeq ?? cur.lastExtractedSeq,
    lastExtractedAtMs: patch.lastExtractedAtMs ?? cur.lastExtractedAtMs,
    lastDreamAtMs: patch.lastDreamAtMs ?? cur.lastDreamAtMs,
    itemsSinceDream: patch.itemsSinceDream ?? cur.itemsSinceDream,
    lastError: patch.lastError !== undefined ? patch.lastError : cur.lastError,
    updatedAtMs: now,
  };
  self.db
    .prepare(
      `INSERT INTO memory_extraction_cursors
        (agent_id, last_extracted_seq, last_extracted_at_ms, last_dream_at_ms, items_since_dream, last_error, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET
         last_extracted_seq = excluded.last_extracted_seq,
         last_extracted_at_ms = excluded.last_extracted_at_ms,
         last_dream_at_ms = excluded.last_dream_at_ms,
         items_since_dream = excluded.items_since_dream,
         last_error = excluded.last_error,
         updated_at_ms = excluded.updated_at_ms`,
    )
    .run(
      next.agentId,
      next.lastExtractedSeq,
      next.lastExtractedAtMs,
      next.lastDreamAtMs,
      next.itemsSinceDream,
      next.lastError,
      next.updatedAtMs,
    );
  return next;
}

export function getMemoryStats(self: MemoryStore): {
    totalActive: number;
    totalArchived: number;
    totalSuperseded: number;
    agentActive: number;
    userActive: number;
  } {
  const row = self.db
    .prepare(
      `SELECT
         SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS total_active,
         SUM(CASE WHEN status = 'archived' THEN 1 ELSE 0 END) AS total_archived,
         SUM(CASE WHEN status = 'superseded' THEN 1 ELSE 0 END) AS total_superseded,
         SUM(CASE WHEN status = 'active' AND scope = 'agent' THEN 1 ELSE 0 END) AS agent_active,
         SUM(CASE WHEN status = 'active' AND scope = 'user' THEN 1 ELSE 0 END) AS user_active
       FROM memory_items`,
    )
    .get() as Record<string, unknown> | undefined;
  return {
    totalActive: Number(row?.total_active ?? 0),
    totalArchived: Number(row?.total_archived ?? 0),
    totalSuperseded: Number(row?.total_superseded ?? 0),
    agentActive: Number(row?.agent_active ?? 0),
    userActive: Number(row?.user_active ?? 0),
  };
}

export function getMemoryConfigRaw(self: MemoryStore): RawMemoryConfig {
  const db = self.db;
  const dataVersion = getDbDataVersion(db);
  if (db && typeof db === 'object') {
    const cached = memoryConfigCache.get(db);
    if (cached && cached.dataVersion === dataVersion) {
      return cached.config;
    }
    if (cached && cached.dataVersion !== dataVersion) {
      bumpMemoryConfigRevision(db);
    }
  }

  const defaults: RawMemoryConfig = {
    configVersion: 3,
    enabled: false,
    fallbackToChatModel: true,
    extractFromCron: false,
    extractFromGroupChat: false,
    minNewTurns: 3,
    idleSeconds: 90,
    preCompactionFlush: false,
    autoDreamEnabled: false,
    dreamIdleMinutes: 120,
    dreamIntervalHours: 24,
    dreamMinNewItems: 12,
    writeGuardEnabled: true,
    agentBudgetChars: 3000,
    userBudgetChars: 2000,
    promptBudgetChars: 3000,
    perBotDisabledAgentIds: [],
    perBotEnabledAgentIds: [],
    perBotPolicies: {},
    externalProvider: {
      provider: 'none',
      mode: 'recall_only',
      baseUrl: '',
      apiKeyEncrypted: null,
      apiKeyMasked: '',
      namespace: '',
      timeoutMs: 15000,
      retainTimeoutMs: 60000,
      allowLocalhost: true,
      allowPrivateNetworks: false,
      headers: {},
      pluginId: '',
      mcpConnectorId: '',
      mcpTools: { recall: '', retain: '', forget: '', prefetch: '' },
      scopePolicy: 'both',
      prefetchEnabled: false,
      prefetchTimeoutMs: 1200,
      syncTurnEnabled: false,
      forgetEnabled: true,
    },
  };
  const stored = self.getJsonScope<Partial<RawMemoryConfig>>('memory_config', {});
  const ext = stored.externalProvider ?? ({} as Partial<RawMemoryConfig['externalProvider']>);
  const validProviders = new Set<ExternalMemoryProviderKind>([
    'none',
    'mem0',
    'supermemory',
    'honcho',
    'hindsight',
    'http_custom',
    'plugin',
    'mcp',
  ]);
  const provider = validProviders.has(ext.provider as ExternalMemoryProviderKind)
    ? (ext.provider as ExternalMemoryProviderKind)
    : 'none';
  const mode: ExternalMemoryProviderMode = ext.mode === 'recall_and_write' ? 'recall_and_write' : 'recall_only';
  const scopePolicy: ExternalMemoryScopePolicy =
    ext.scopePolicy === 'agent_only' || ext.scopePolicy === 'user_only' ? ext.scopePolicy : 'both';
  const rawPolicies = stored.perBotPolicies && typeof stored.perBotPolicies === 'object' ? stored.perBotPolicies : {};
  const perBotPolicies: Record<string, AgentMemoryPolicy> = {};
  for (const [aid, pol] of Object.entries(rawPolicies)) {
    if (!pol || typeof pol !== 'object') continue;
    const access: AgentSharedMemoryAccess =
      pol.sharedMemoryAccess === 'read_only' || pol.sharedMemoryAccess === 'disabled'
        ? pol.sharedMemoryAccess
        : 'read_write';
    perBotPolicies[aid] = {
      learnEnabled: Boolean(pol.learnEnabled),
      sharedMemoryAccess: access,
      externalProviderEnabled: pol.externalProviderEnabled !== false,
    };
  }
  const mcpToolsRaw = (ext.mcpTools ?? {}) as Partial<ExternalMemoryMcpTools>;
  const legacyBudget = Number(stored.promptBudgetChars ?? 0);
  const parsedConfig: RawMemoryConfig = {
    configVersion: Number(stored.configVersion ?? 3),
    enabled: stored.enabled !== undefined ? Boolean(stored.enabled) : defaults.enabled,
    fallbackToChatModel:
      stored.fallbackToChatModel !== undefined ? Boolean(stored.fallbackToChatModel) : defaults.fallbackToChatModel,
    extractFromCron: stored.extractFromCron !== undefined ? Boolean(stored.extractFromCron) : defaults.extractFromCron,
    extractFromGroupChat:
      stored.extractFromGroupChat !== undefined ? Boolean(stored.extractFromGroupChat) : defaults.extractFromGroupChat,
    minNewTurns: Math.max(1, Math.min(20, Math.round(Number(stored.minNewTurns ?? defaults.minNewTurns) || defaults.minNewTurns))),
    idleSeconds: Math.max(10, Math.min(3600, Math.round(Number(stored.idleSeconds ?? defaults.idleSeconds) || defaults.idleSeconds))),
    preCompactionFlush:
      stored.preCompactionFlush !== undefined ? Boolean(stored.preCompactionFlush) : defaults.preCompactionFlush,
    autoDreamEnabled:
      stored.autoDreamEnabled !== undefined ? Boolean(stored.autoDreamEnabled) : defaults.autoDreamEnabled,
    dreamIdleMinutes: Math.max(5, Math.min(1440, Math.round(Number(stored.dreamIdleMinutes ?? defaults.dreamIdleMinutes) || defaults.dreamIdleMinutes))),
    dreamIntervalHours: Math.max(1, Math.min(168, Math.round(Number(stored.dreamIntervalHours ?? defaults.dreamIntervalHours) || defaults.dreamIntervalHours))),
    dreamMinNewItems: Math.max(2, Math.min(200, Math.round(Number(stored.dreamMinNewItems ?? defaults.dreamMinNewItems) || defaults.dreamMinNewItems))),
    writeGuardEnabled:
      stored.writeGuardEnabled !== undefined ? Boolean(stored.writeGuardEnabled) : defaults.writeGuardEnabled,
    agentBudgetChars: Math.max(
      500,
      Math.min(16000, Math.round(Number(stored.agentBudgetChars ?? (legacyBudget > 0 ? legacyBudget : defaults.agentBudgetChars)) || defaults.agentBudgetChars)),
    ),
    userBudgetChars: Math.max(
      500,
      Math.min(16000, Math.round(Number(stored.userBudgetChars ?? defaults.userBudgetChars) || defaults.userBudgetChars)),
    ),
    promptBudgetChars: Math.max(
      500,
      Math.min(16000, Math.round(Number(stored.promptBudgetChars ?? defaults.promptBudgetChars) || defaults.promptBudgetChars)),
    ),
    perBotDisabledAgentIds: Array.isArray(stored.perBotDisabledAgentIds)
      ? [...new Set(stored.perBotDisabledAgentIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0))]
      : [],
    perBotEnabledAgentIds: Array.isArray(stored.perBotEnabledAgentIds)
      ? [...new Set(stored.perBotEnabledAgentIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0))]
      : [],
    perBotPolicies,
    externalProvider: {
      provider,
      mode,
      baseUrl: typeof ext.baseUrl === 'string' ? ext.baseUrl.trim() : '',
      apiKeyEncrypted: ext.apiKeyEncrypted ?? null,
      apiKeyMasked: typeof ext.apiKeyMasked === 'string' ? ext.apiKeyMasked : '',
      namespace: typeof ext.namespace === 'string' ? ext.namespace.trim() : '',
      timeoutMs: Math.max(2000, Math.min(30000, Math.round(Number(ext.timeoutMs ?? 15000) || 15000))),
      retainTimeoutMs: Math.max(5000, Math.min(120000, Math.round(Number(ext.retainTimeoutMs ?? 60000) || 60000))),
      allowLocalhost: ext.allowLocalhost !== undefined ? Boolean(ext.allowLocalhost) : true,
      allowPrivateNetworks: ext.allowPrivateNetworks !== undefined ? Boolean(ext.allowPrivateNetworks) : false,
      headers: ext.headers && typeof ext.headers === 'object' ? { ...ext.headers } : {},
      pluginId: typeof ext.pluginId === 'string' ? ext.pluginId.trim() : '',
      mcpConnectorId: typeof ext.mcpConnectorId === 'string' ? ext.mcpConnectorId.trim() : '',
      mcpTools: {
        recall: typeof mcpToolsRaw.recall === 'string' ? mcpToolsRaw.recall.trim() : '',
        retain: typeof mcpToolsRaw.retain === 'string' ? mcpToolsRaw.retain.trim() : '',
        forget: typeof mcpToolsRaw.forget === 'string' ? mcpToolsRaw.forget.trim() : '',
        prefetch: typeof mcpToolsRaw.prefetch === 'string' ? mcpToolsRaw.prefetch.trim() : '',
      },
      scopePolicy,
      prefetchEnabled: Boolean(ext.prefetchEnabled),
      prefetchTimeoutMs: Math.max(200, Math.min(5000, Math.round(Number(ext.prefetchTimeoutMs ?? 1200) || 1200))),
      syncTurnEnabled: Boolean(ext.syncTurnEnabled),
      forgetEnabled: ext.forgetEnabled !== false,
      ...(ext.customEndpoints && typeof ext.customEndpoints === 'object' ? { customEndpoints: { ...ext.customEndpoints } } : {}),
    },
  };
  if (db && typeof db === 'object') {
    memoryConfigCache.set(db, { dataVersion, config: parsedConfig });
  }
  return parsedConfig;
}

export function getMemoryConfigPublic(self: MemoryStore): MemoryExtractionSettings {
  const raw = self.getMemoryConfigRaw();
  return {
    enabled: raw.enabled,
    fallbackToChatModel: raw.fallbackToChatModel,
    extractFromCron: raw.extractFromCron,
    extractFromGroupChat: raw.extractFromGroupChat,
    minNewTurns: raw.minNewTurns,
    idleSeconds: raw.idleSeconds,
    preCompactionFlush: raw.preCompactionFlush,
    autoDreamEnabled: raw.autoDreamEnabled,
    dreamIdleMinutes: raw.dreamIdleMinutes,
    dreamIntervalHours: raw.dreamIntervalHours,
    dreamMinNewItems: raw.dreamMinNewItems,
    writeGuardEnabled: raw.writeGuardEnabled,
    agentBudgetChars: raw.agentBudgetChars,
    userBudgetChars: raw.userBudgetChars,
    promptBudgetChars: raw.promptBudgetChars,
    perBotDisabledAgentIds: raw.perBotDisabledAgentIds,
    perBotEnabledAgentIds: raw.perBotEnabledAgentIds,
    perBotPolicies: raw.perBotPolicies,
    externalProvider: {
      provider: raw.externalProvider.provider,
      mode: raw.externalProvider.mode,
      baseUrl: raw.externalProvider.baseUrl,
      hasApiKey: Boolean(raw.externalProvider.apiKeyEncrypted),
      apiKeyMasked: raw.externalProvider.apiKeyMasked ?? '',
      namespace: raw.externalProvider.namespace,
      timeoutMs: raw.externalProvider.timeoutMs,
      retainTimeoutMs: raw.externalProvider.retainTimeoutMs,
      allowLocalhost: raw.externalProvider.allowLocalhost,
      allowPrivateNetworks: raw.externalProvider.allowPrivateNetworks,
      headers: raw.externalProvider.headers,
      pluginId: raw.externalProvider.pluginId,
      mcpConnectorId: raw.externalProvider.mcpConnectorId,
      mcpTools: raw.externalProvider.mcpTools,
      scopePolicy: raw.externalProvider.scopePolicy,
      prefetchEnabled: raw.externalProvider.prefetchEnabled,
      prefetchTimeoutMs: raw.externalProvider.prefetchTimeoutMs,
      syncTurnEnabled: raw.externalProvider.syncTurnEnabled,
      forgetEnabled: raw.externalProvider.forgetEnabled,
      ...(raw.externalProvider.customEndpoints ? { customEndpoints: raw.externalProvider.customEndpoints } : {}),
    },
  };
}

export function getExternalMemoryApiKey(self: MemoryStore): string | null {
  const blob = self.getMemoryConfigRaw().externalProvider.apiKeyEncrypted;
  if (!blob) return null;
  try {
    return decryptVaultSecret(self.dataDir, blob);
  } catch {
    return null;
  }
}

function clampFiniteInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function saveMemoryConfig(self: MemoryStore, patch: {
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
  const cur = self.getMemoryConfigRaw();
  const extPatch = patch.externalProvider;
  let apiKeyEncrypted = cur.externalProvider.apiKeyEncrypted ?? null;
  let apiKeyMasked = cur.externalProvider.apiKeyMasked ?? '';
  if (extPatch?.clearApiKey) {
    apiKeyEncrypted = null;
    apiKeyMasked = '';
  } else if (typeof extPatch?.apiKey === 'string' && extPatch.apiKey.trim().length > 0) {
    const plain = extPatch.apiKey.trim();
    apiKeyEncrypted = encryptVaultSecret(self.dataDir, plain);
    apiKeyMasked = plain.length <= 8 ? '••••••••' : `${plain.slice(0, 3)}••••${plain.slice(-4)}`;
  }
  const next: RawMemoryConfig = {
    configVersion: 3,
    enabled: patch.enabled ?? cur.enabled,
    fallbackToChatModel: patch.fallbackToChatModel ?? cur.fallbackToChatModel,
    extractFromCron: patch.extractFromCron ?? cur.extractFromCron,
    extractFromGroupChat: patch.extractFromGroupChat ?? cur.extractFromGroupChat,
    minNewTurns: clampFiniteInt(patch.minNewTurns, 1, 20, cur.minNewTurns),
    idleSeconds: clampFiniteInt(patch.idleSeconds, 10, 3600, cur.idleSeconds),
    preCompactionFlush: patch.preCompactionFlush ?? cur.preCompactionFlush,
    autoDreamEnabled: patch.autoDreamEnabled ?? cur.autoDreamEnabled,
    dreamIdleMinutes: clampFiniteInt(patch.dreamIdleMinutes, 5, 1440, cur.dreamIdleMinutes),
    dreamIntervalHours: clampFiniteInt(patch.dreamIntervalHours, 1, 168, cur.dreamIntervalHours),
    dreamMinNewItems: clampFiniteInt(patch.dreamMinNewItems, 2, 200, cur.dreamMinNewItems),
    writeGuardEnabled: patch.writeGuardEnabled ?? cur.writeGuardEnabled,
    agentBudgetChars: clampFiniteInt(patch.agentBudgetChars, 500, 16000, cur.agentBudgetChars),
    userBudgetChars: clampFiniteInt(patch.userBudgetChars, 500, 16000, cur.userBudgetChars),
    promptBudgetChars: clampFiniteInt(patch.promptBudgetChars, 500, 16000, cur.promptBudgetChars),
    perBotDisabledAgentIds: patch.perBotDisabledAgentIds !== undefined
      ? [...new Set(patch.perBotDisabledAgentIds.filter((s) => typeof s === 'string' && s.trim().length > 0))]
      : cur.perBotDisabledAgentIds,
    perBotEnabledAgentIds: patch.perBotEnabledAgentIds !== undefined
      ? [...new Set(patch.perBotEnabledAgentIds.filter((s) => typeof s === 'string' && s.trim().length > 0))]
      : cur.perBotEnabledAgentIds,
    perBotPolicies: patch.perBotPolicies !== undefined ? { ...patch.perBotPolicies } : cur.perBotPolicies,
    externalProvider: {
      provider: extPatch?.provider ?? cur.externalProvider.provider,
      mode: extPatch?.mode ?? cur.externalProvider.mode,
      baseUrl: extPatch?.baseUrl !== undefined ? extPatch.baseUrl.trim().replace(/\/+$/, '') : cur.externalProvider.baseUrl,
      apiKeyEncrypted,
      apiKeyMasked,
      namespace: extPatch?.namespace !== undefined ? extPatch.namespace.trim() : cur.externalProvider.namespace,
      timeoutMs: clampFiniteInt(extPatch?.timeoutMs, 2000, 30000, cur.externalProvider.timeoutMs),
      retainTimeoutMs: clampFiniteInt(extPatch?.retainTimeoutMs, 5000, 120000, cur.externalProvider.retainTimeoutMs),
      allowLocalhost: extPatch?.allowLocalhost ?? cur.externalProvider.allowLocalhost,
      allowPrivateNetworks: extPatch?.allowPrivateNetworks ?? cur.externalProvider.allowPrivateNetworks,
      headers: extPatch?.headers !== undefined ? { ...extPatch.headers } : cur.externalProvider.headers,
      pluginId: extPatch?.pluginId !== undefined ? extPatch.pluginId.trim() : cur.externalProvider.pluginId,
      mcpConnectorId: extPatch?.mcpConnectorId !== undefined ? extPatch.mcpConnectorId.trim() : cur.externalProvider.mcpConnectorId,
      mcpTools: extPatch?.mcpTools !== undefined
        ? {
            recall: extPatch.mcpTools.recall !== undefined ? extPatch.mcpTools.recall.trim() : cur.externalProvider.mcpTools.recall,
            retain: extPatch.mcpTools.retain !== undefined ? extPatch.mcpTools.retain.trim() : cur.externalProvider.mcpTools.retain,
            forget: extPatch.mcpTools.forget !== undefined ? extPatch.mcpTools.forget.trim() : cur.externalProvider.mcpTools.forget,
            prefetch: extPatch.mcpTools.prefetch !== undefined ? extPatch.mcpTools.prefetch.trim() : cur.externalProvider.mcpTools.prefetch,
          }
        : cur.externalProvider.mcpTools,
      scopePolicy: extPatch?.scopePolicy ?? cur.externalProvider.scopePolicy,
      prefetchEnabled: extPatch?.prefetchEnabled ?? cur.externalProvider.prefetchEnabled,
      prefetchTimeoutMs: clampFiniteInt(extPatch?.prefetchTimeoutMs, 200, 5000, cur.externalProvider.prefetchTimeoutMs),
      syncTurnEnabled: extPatch?.syncTurnEnabled ?? cur.externalProvider.syncTurnEnabled,
      forgetEnabled: extPatch?.forgetEnabled ?? cur.externalProvider.forgetEnabled,
      ...(extPatch?.customEndpoints !== undefined
        ? {
            customEndpoints: {
              health: extPatch.customEndpoints.health ?? cur.externalProvider.customEndpoints?.health ?? '/health',
              prefetch: extPatch.customEndpoints.prefetch ?? cur.externalProvider.customEndpoints?.prefetch ?? '/prefetch',
              recall: extPatch.customEndpoints.recall ?? cur.externalProvider.customEndpoints?.recall ?? '/recall',
              retain: extPatch.customEndpoints.retain ?? cur.externalProvider.customEndpoints?.retain ?? '/retain',
              forget: extPatch.customEndpoints.forget ?? cur.externalProvider.customEndpoints?.forget ?? '/forget',
              syncTurn: extPatch.customEndpoints.syncTurn ?? cur.externalProvider.customEndpoints?.syncTurn ?? '/sync-turn',
            },
          }
        : cur.externalProvider.customEndpoints
          ? { customEndpoints: cur.externalProvider.customEndpoints }
          : {}),
    },
  };
  self.setJsonScope('memory_config', next);
  invalidateMemoryConfigCache(self.db);
  notifyMemoryConfigSaved(self.db);
  return self.getMemoryConfigPublic();
}

export function getAgentMemoryPolicy(self: MemoryStore, agentId: string): AgentMemoryPolicy {
  const cur = self.getMemoryConfigRaw();
  const stored = cur.perBotPolicies[agentId];
  const learnEnabled = cur.perBotDisabledAgentIds.includes(agentId)
    ? false
    : cur.perBotEnabledAgentIds.includes(agentId)
      ? true
      : stored
        ? stored.learnEnabled
        : cur.enabled;
  return {
    learnEnabled,
    sharedMemoryAccess: stored?.sharedMemoryAccess ?? 'read_write',
    externalProviderEnabled: stored?.externalProviderEnabled !== false,
  };
}

export function setAgentMemoryPolicy(self: MemoryStore, agentId: string, patch: Partial<AgentMemoryPolicy>): AgentMemoryPolicy {
  const cur = self.getMemoryConfigRaw();
  const prev = self.getAgentMemoryPolicy(agentId);
  const nextPolicy: AgentMemoryPolicy = {
    learnEnabled: patch.learnEnabled !== undefined ? Boolean(patch.learnEnabled) : prev.learnEnabled,
    sharedMemoryAccess: patch.sharedMemoryAccess ?? prev.sharedMemoryAccess,
    externalProviderEnabled:
      patch.externalProviderEnabled !== undefined ? Boolean(patch.externalProviderEnabled) : prev.externalProviderEnabled,
  };
  const disabledSet = new Set(cur.perBotDisabledAgentIds);
  const enabledSet = new Set(cur.perBotEnabledAgentIds);
  if (patch.learnEnabled !== undefined) {
    if (nextPolicy.learnEnabled) {
      disabledSet.delete(agentId);
      enabledSet.add(agentId);
    } else {
      enabledSet.delete(agentId);
      disabledSet.add(agentId);
    }
  }
  self.saveMemoryConfig({
    perBotDisabledAgentIds: [...disabledSet],
    perBotEnabledAgentIds: [...enabledSet],
    perBotPolicies: { ...cur.perBotPolicies, [agentId]: nextPolicy },
  });
  return nextPolicy;
}

export function setAgentMemoryLearnEnabled(self: MemoryStore, agentId: string, learnEnabled: boolean): boolean {
  return self.setAgentMemoryPolicy(agentId, { learnEnabled }).learnEnabled;
}

export function isAgentMemoryLearnEnabled(self: MemoryStore, agentId: string): boolean {
  return self.getAgentMemoryPolicy(agentId).learnEnabled;
}

export function searchMemoryItemsFts(self: MemoryStore, owners: Array<{ scope: 'agent' | 'user'; ownerId: string }>, query: string, limit = 60): Map<string, number> {
  const out = new Map<string, number>();
  if (owners.length === 0 || !query.trim()) return out;
  const tokens = query
    .replace(/["'*()^~:-]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 8);
  if (tokens.length === 0) return out;
  const matchExpr = tokens.map((t) => `"${t}"*`).join(' OR ');
  const clauses = owners.map(() => '(scope = ? AND owner_id = ?)').join(' OR ');
  const params: unknown[] = [matchExpr];
  for (const o of owners) params.push(o.scope, o.ownerId);
  params.push(Math.max(1, Math.min(100, limit)));
  try {
    const rows = self.db
      .prepare(
        `SELECT item_id, bm25(memory_items_fts) AS rank
         FROM memory_items_fts
         WHERE memory_items_fts MATCH ? AND (${clauses})
         ORDER BY rank ASC
         LIMIT ?`,
      )
      .all(...params) as Array<{ item_id: string; rank: number }>;
    for (const r of rows) {
      const normalized = 1 / (1 + Math.abs(Number(r.rank ?? 0)));
      out.set(String(r.item_id), normalized);
    }
  } catch {
    // Fallback gracefully if FTS5 query syntax or extension unavailable
  }
  return out;
}
