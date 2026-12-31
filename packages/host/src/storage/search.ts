import type Database from 'better-sqlite3';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { stripThinkTagBlocks } from '../kernel/providers/think-tag-filter.js';
import { sha256Hex } from '../util/ids.js';

/**
 * Cleanroom FTS5 Full-Text & Media Search Index for `@rokbot/host-native`.
 *
 * Replaces linear transcript scans with persisted indexed tables
 * (`search_messages`, `search_media`) backed by SQLite FTS5 (`messages_fts`,
 * `media_fts`) when available, falling back gracefully to normalized multi-token
 * AND `LIKE` queries when FTS5 is absent.
 */

export interface SearchMessageHit {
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

export interface SearchMediaHit {
  agentId: string;
  entryId: string;
  path: string;
  fileName: string;
  mimeType: string;
  kind: 'image' | 'video' | 'audio' | 'file';
  timestamp: number;
  timestampMs: number;
}

export function stripMarkdownForSearch(raw: string): string {
  return stripThinkTagBlocks(raw)
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[a-zA-Z0-9_-]*\n?/g, ' '))
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|[\s(])\*([^*]+)\*(?=[\s).,!?]|$)/g, '$1$2')
    .replace(/(^|[\s(])_([^_]+)_(?=[\s).,!?]|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildSnippet(text: string, tokens: string[]): { snippet: string; matchStart: number; matchEnd: number } {
  const lower = text.toLowerCase();
  let firstIdx = -1;
  let firstLen = 0;
  for (const tok of tokens) {
    const idx = lower.indexOf(tok.toLowerCase());
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
      firstIdx = idx;
      firstLen = tok.length;
    }
  }
  if (firstIdx < 0) firstIdx = 0;
  const start = Math.max(0, firstIdx - 48);
  const end = Math.min(text.length, start + 180);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < text.length ? '...' : '';
  const snippet = `${prefix}${text.slice(start, end)}${suffix}`;
  const matchStart = prefix.length + (firstIdx - start);
  return {
    snippet,
    matchStart,
    matchEnd: Math.min(snippet.length, matchStart + Math.max(1, firstLen)),
  };
}

export function extractSearchableTranscriptText(entry: TolerantTranscriptEntry): string | null {
  const data = extractEntryIndexData(entry);
  return data && data.bodyText ? data.bodyText : null;
}

function extractEntryIndexData(entry: TolerantTranscriptEntry): {
  role: 'user' | 'assistant';
  bodyText: string;
  mediaItems: Array<{ name: string; path: string; mime: string }>;
} | null {
  if (entry.kind === 'reasoning' || entry.kind === 'thinking') {
    return null;
  }
  const e = entry as Record<string, unknown>;
  const mediaItems: Array<{ name: string; path: string; mime: string }> = [];
  if (Array.isArray(e.attachments)) {
    for (const att of e.attachments as Record<string, unknown>[]) {
      const name = String(att?.name ?? att?.fileName ?? '');
      const filePath = String(att?.path ?? att?.url ?? '');
      const mime = String(att?.contentType ?? att?.mimeType ?? 'application/octet-stream');
      if (name || filePath) mediaItems.push({ name: name || filePath, path: filePath, mime });
    }
  }
  if (entry.kind === 'user-attachment') {
    const name = String(e.name ?? e.fileName ?? '');
    const filePath = String(e.path ?? '');
    const mime = String(e.contentType ?? e.mimeType ?? 'application/octet-stream');
    if (name || filePath) mediaItems.push({ name: name || filePath, path: filePath, mime });
    const raw = typeof e.caption === 'string' && e.caption ? e.caption : name;
    return { role: 'user', bodyText: stripMarkdownForSearch(raw), mediaItems };
  }

  let rawText = '';
  let role: 'user' | 'assistant' = e.role === 'user' ? 'user' : 'assistant';
  const readRichText = (val: unknown): string => {
    if (typeof val === 'string') return val;
    if (Array.isArray(val)) {
      return val
        .map((part) => {
          if (typeof part === 'string') return part;
          if (part && typeof part === 'object') {
            const p = part as Record<string, unknown>;
            if (typeof p.text === 'string') return p.text;
            if (typeof p.content === 'string') return p.content;
          }
          return '';
        })
        .filter(Boolean)
        .join(' ');
    }
    if (val && typeof val === 'object') {
      const obj = val as Record<string, unknown>;
      if (typeof obj.content === 'string') return obj.content;
      if (Array.isArray(obj.content)) return readRichText(obj.content);
      if (typeof obj.text === 'string') return obj.text;
      if (typeof obj.caption === 'string') return obj.caption;
    }
    return '';
  };
  if (entry.kind === 'message') {
    rawText = readRichText(e.content);
  } else if (entry.kind === 'send-message' || entry.kind === 'agent-message') {
    rawText = readRichText(e.content) || readRichText(e.message) || readRichText(e.text);
    role = 'assistant';
  } else if (entry.kind === 'tool-result' && typeof e.summary === 'string') {
    rawText = e.summary;
    role = 'assistant';
  }
  const clean = stripMarkdownForSearch(rawText);
  if (!clean && mediaItems.length === 0) return null;
  return { role, bodyText: clean, mediaItems };
}

export class SearchIndex {
  private ftsAvailable = false;

  constructor(private readonly db: Database.Database) {
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS search_messages (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        clean_text TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        topic_epoch INTEGER NOT NULL DEFAULT 0,
        UNIQUE(agent_id, entry_id)
      );
      CREATE INDEX IF NOT EXISTS idx_search_messages_agent_seq ON search_messages(agent_id, seq DESC);
      CREATE INDEX IF NOT EXISTS idx_search_messages_ts ON search_messages(timestamp_ms DESC);

      CREATE TABLE IF NOT EXISTS search_media (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        file_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        media_kind TEXT NOT NULL,
        timestamp_ms INTEGER NOT NULL,
        UNIQUE(agent_id, entry_id, file_path)
      );
      CREATE INDEX IF NOT EXISTS idx_search_media_agent_ts ON search_media(agent_id, timestamp_ms DESC);
    `);

    const searchMsgCols = this.db.prepare('PRAGMA table_info(search_messages)').all() as { name: string }[];
    if (!searchMsgCols.some((c) => c.name === 'topic_epoch')) {
      this.db.exec('ALTER TABLE search_messages ADD COLUMN topic_epoch INTEGER NOT NULL DEFAULT 0');
      try {
        this.db.exec(`
          UPDATE search_messages
          SET topic_epoch = COALESCE(
            (SELECT t.topic_epoch FROM transcript_entries t WHERE t.agent_id = search_messages.agent_id AND t.id = search_messages.entry_id),
            0
          )
        `);
      } catch {
        // transcript_entries may not exist in standalone SearchIndex tests
      }
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_search_messages_agent_epoch_seq ON search_messages(agent_id, topic_epoch, seq DESC)');

    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
          clean_text,
          agent_id UNINDEXED,
          entry_id UNINDEXED,
          content='search_messages',
          content_rowid='row_id',
          tokenize='unicode61 remove_diacritics 2'
        );
        CREATE TRIGGER IF NOT EXISTS trg_search_messages_ai AFTER INSERT ON search_messages BEGIN
          INSERT INTO messages_fts(rowid, clean_text, agent_id, entry_id)
          VALUES (new.row_id, new.clean_text, new.agent_id, new.entry_id);
        END;
        CREATE TRIGGER IF NOT EXISTS trg_search_messages_ad AFTER DELETE ON search_messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, clean_text, agent_id, entry_id)
          VALUES('delete', old.row_id, old.clean_text, old.agent_id, old.entry_id);
        END;
        CREATE TRIGGER IF NOT EXISTS trg_search_messages_au AFTER UPDATE ON search_messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, clean_text, agent_id, entry_id)
          VALUES('delete', old.row_id, old.clean_text, old.agent_id, old.entry_id);
          INSERT INTO messages_fts(rowid, clean_text, agent_id, entry_id)
          VALUES (new.row_id, new.clean_text, new.agent_id, new.entry_id);
        END;

        CREATE VIRTUAL TABLE IF NOT EXISTS media_fts USING fts5(
          file_name,
          mime_type,
          content='search_media',
          content_rowid='row_id',
          tokenize='unicode61 remove_diacritics 2'
        );
        CREATE TRIGGER IF NOT EXISTS trg_search_media_ai AFTER INSERT ON search_media BEGIN
          INSERT INTO media_fts(rowid, file_name, mime_type)
          VALUES (new.row_id, new.file_name, new.mime_type);
        END;
        CREATE TRIGGER IF NOT EXISTS trg_search_media_ad AFTER DELETE ON search_media BEGIN
          INSERT INTO media_fts(media_fts, rowid, file_name, mime_type)
          VALUES('delete', old.row_id, old.file_name, old.mime_type);
        END;
        CREATE TRIGGER IF NOT EXISTS trg_search_media_au AFTER UPDATE ON search_media BEGIN
          INSERT INTO media_fts(media_fts, rowid, file_name, mime_type)
          VALUES('delete', old.row_id, old.file_name, old.mime_type);
          INSERT INTO media_fts(rowid, file_name, mime_type)
          VALUES (new.row_id, new.file_name, new.mime_type);
        END;
      `);
      this.ftsAvailable = true;
    } catch {
      this.ftsAvailable = false;
    }

    try {
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_attachments_ai_search_media AFTER INSERT ON attachments BEGIN
          INSERT INTO search_media (agent_id, entry_id, file_path, file_name, mime_type, media_kind, timestamp_ms)
          VALUES (
            new.agent_id,
            new.id,
            new.file_path,
            new.file_name,
            new.mime_type,
            CASE
              WHEN new.mime_type LIKE 'image/%' THEN 'image'
              WHEN new.mime_type LIKE 'video/%' THEN 'video'
              WHEN new.mime_type LIKE 'audio/%' THEN 'audio'
              ELSE 'file'
            END,
            new.created_at_ms
          )
          ON CONFLICT(agent_id, entry_id, file_path) DO UPDATE SET
            file_name = excluded.file_name,
            mime_type = excluded.mime_type,
            media_kind = excluded.media_kind,
            timestamp_ms = excluded.timestamp_ms;
        END;
        CREATE TRIGGER IF NOT EXISTS trg_attachments_ad_search_media AFTER DELETE ON attachments BEGIN
          DELETE FROM search_media WHERE agent_id = old.agent_id AND entry_id = old.id AND file_path = old.file_path;
        END;
      `);
    } catch {
      // ignore if attachments table not created yet
    }

    this.backfillIfNeeded();
  }

  private backfillIfNeeded(): void {
    try {
      const attCnt = (this.db.prepare('SELECT COUNT(*) AS cnt FROM attachments').get() as { cnt: number }).cnt;
      if (attCnt > 0) {
        this.db.exec(`
          INSERT OR IGNORE INTO search_media (agent_id, entry_id, file_path, file_name, mime_type, media_kind, timestamp_ms)
          SELECT
            agent_id,
            id,
            file_path,
            file_name,
            mime_type,
            CASE
              WHEN mime_type LIKE 'image/%' THEN 'image'
              WHEN mime_type LIKE 'video/%' THEN 'video'
              WHEN mime_type LIKE 'audio/%' THEN 'audio'
              ELSE 'file'
            END,
            created_at_ms
          FROM attachments
        `);
      }
    } catch {
      // ignore if attachments table unavailable
    }
    const existingCnt = (this.db.prepare('SELECT COUNT(*) AS cnt FROM search_messages').get() as { cnt: number }).cnt;
    if (existingCnt > 0) return;
    const rows = this.db
      .prepare(
        `SELECT agent_id, id, seq, timestamp_ms, COALESCE(topic_epoch, 0) AS topic_epoch, payload_json
         FROM transcript_entries
         WHERE branched = 0 AND kind IN ('message', 'send-message', 'agent-message', 'user-attachment')
         ORDER BY seq ASC`,
      )
      .all() as { agent_id: string; id: string; seq: number; timestamp_ms: number; topic_epoch: number; payload_json: string }[];
    if (rows.length === 0) return;
    const tx = this.db.transaction(() => {
      for (const r of rows) {
        try {
          const entry = JSON.parse(r.payload_json) as TolerantTranscriptEntry;
          this.indexTranscriptEntry(
            r.agent_id,
            { ...entry, id: r.id, seq: r.seq, timestampMs: r.timestamp_ms },
            r.topic_epoch,
          );
        } catch {
          // skip corrupt row
        }
      }
    });
    tx();
  }

  indexTranscriptEntry(agentId: string, entry: TolerantTranscriptEntry, topicEpoch?: number): void {
    if ((entry as { branched?: boolean }).branched) {
      this.removeTranscriptEntry(agentId, String(entry.id));
      return;
    }
    const extracted = extractEntryIndexData(entry);
    if (!extracted) return;
    const entryId = String(entry.id);
    const seq = Number(entry.seq ?? 0);
    const ts = Number(entry.timestampMs ?? Date.now());
    const epoch =
      typeof topicEpoch === 'number' && Number.isFinite(topicEpoch)
        ? Math.max(0, Math.floor(topicEpoch))
        : typeof (entry as { topicEpoch?: unknown }).topicEpoch === 'number' &&
            Number.isFinite((entry as { topicEpoch: number }).topicEpoch)
          ? Math.max(0, Math.floor((entry as { topicEpoch: number }).topicEpoch))
          : 0;
    const hash = sha256Hex(Buffer.from(extracted.bodyText, 'utf8'));

    if (extracted.bodyText) {
      this.db
        .prepare(
          `INSERT INTO search_messages (agent_id, entry_id, seq, role, clean_text, timestamp_ms, content_hash, topic_epoch)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(agent_id, entry_id) DO UPDATE SET
             seq = excluded.seq,
             role = excluded.role,
             clean_text = excluded.clean_text,
             timestamp_ms = excluded.timestamp_ms,
             content_hash = excluded.content_hash,
             topic_epoch = excluded.topic_epoch`,
        )
        .run(agentId, entryId, seq, extracted.role, extracted.bodyText, ts, hash, epoch);
    }

    for (const m of extracted.mediaItems) {
      const kind = m.mime.startsWith('image/')
        ? 'image'
        : m.mime.startsWith('video/')
          ? 'video'
          : m.mime.startsWith('audio/')
            ? 'audio'
            : 'file';
      this.db
        .prepare(
          `INSERT INTO search_media (agent_id, entry_id, file_path, file_name, mime_type, media_kind, timestamp_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(agent_id, entry_id, file_path) DO UPDATE SET
             file_name = excluded.file_name,
             mime_type = excluded.mime_type,
             media_kind = excluded.media_kind,
             timestamp_ms = excluded.timestamp_ms`,
        )
        .run(agentId, entryId, m.path, m.name, m.mime, kind, ts);
    }
  }

  removeTranscriptEntry(agentId: string, entryId: string): void {
    this.db.prepare('DELETE FROM search_messages WHERE agent_id = ? AND entry_id = ?').run(agentId, entryId);
    this.db.prepare('DELETE FROM search_media WHERE agent_id = ? AND entry_id = ?').run(agentId, entryId);
  }

  removeAgent(agentId: string): void {
    this.db.prepare('DELETE FROM search_messages WHERE agent_id = ?').run(agentId);
    this.db.prepare('DELETE FROM search_media WHERE agent_id = ?').run(agentId);
  }

  searchMessages(params: {
    agentNamesById: Map<string, string>;
    query: string;
    limit: number;
    cursorOffset: number;
    perBotCap?: number;
    beforeSeq?: number;
    singleAgentId?: string;
    includeArchived?: boolean;
  }): { matches: SearchMessageHit[]; nextCursor?: string; scannedUntilMs?: number; isComplete: boolean; nextBeforeSeq?: number } {
    const allowedIds = [...params.agentNamesById.keys()];
    const trimmed = params.query.trim();
    if (!trimmed || allowedIds.length === 0) {
      return { matches: [], isComplete: true };
    }
    const tokens = trimmed
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.replace(/["'*^(){}[\]]/g, ''))
      .filter(Boolean);
    if (tokens.length === 0) return { matches: [], isComplete: true };

    const placeholders = allowedIds.map(() => '?').join(',');
    const seqFilter = params.beforeSeq !== undefined ? ' AND m.seq < ?' : '';
    const extraArgs: unknown[] = params.beforeSeq !== undefined ? [...allowedIds, params.beforeSeq] : [...allowedIds];
    const hasAgentsTable = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agents'").get(),
    );
    const agentJoin = hasAgentsTable ? ' LEFT JOIN agents a ON a.id = m.agent_id' : '';
    const currentEpochExpr = hasAgentsTable ? 'COALESCE(a.current_topic_epoch, 0)' : '0';
    const epochFilter = params.includeArchived === true ? '' : ` AND m.topic_epoch = ${currentEpochExpr}`;

    let rows: Array<{
      agent_id: string;
      entry_id: string;
      seq: number;
      role: string;
      clean_text: string;
      timestamp_ms: number;
      topic_epoch: number;
      current_topic_epoch: number;
    }> = [];

    let usedFtsOrder = false;
    if (this.ftsAvailable) {
      try {
        // Multi-token AND prefix match via FTS5, supplemented by LIKE if CJK/substring tokens require it.
        // Single-agent conversation search orders strictly by seq DESC so beforeSeq pagination stays monotonic.
        const ftsExpr = tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' AND ');
        const orderClause = params.singleAgentId
          ? 'ORDER BY m.seq DESC'
          : 'ORDER BY bm25(messages_fts), m.timestamp_ms DESC, m.seq DESC';
        rows = this.db
          .prepare(
            `SELECT m.agent_id, m.entry_id, m.seq, m.role, m.clean_text, m.timestamp_ms,
                    COALESCE(m.topic_epoch, 0) AS topic_epoch,
                    ${currentEpochExpr} AS current_topic_epoch
             FROM messages_fts f
             JOIN search_messages m ON m.row_id = f.rowid${agentJoin}
             WHERE messages_fts MATCH ? AND m.agent_id IN (${placeholders})${seqFilter}${epochFilter}
             ${orderClause}
             LIMIT 1000`,
          )
          .all(ftsExpr, ...extraArgs) as typeof rows;
        if (rows.length > 0 && !params.singleAgentId) usedFtsOrder = true;
      } catch {
        rows = [];
      }
    }

    const hasCjkToken = tokens.some((t) => /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(t));
    // Substring / CJK multi-token AND fallback when FTS returned empty, is disabled, or query contains CJK chars
    if (rows.length === 0 || hasCjkToken) {
      const likeClauses = tokens.map(() => 'LOWER(m.clean_text) LIKE ?').join(' AND ');
      const likeParams = tokens.map((t) => `%${t}%`);
      const likeRows = this.db
        .prepare(
          `SELECT m.agent_id, m.entry_id, m.seq, m.role, m.clean_text, m.timestamp_ms,
                  COALESCE(m.topic_epoch, 0) AS topic_epoch,
                  ${currentEpochExpr} AS current_topic_epoch
           FROM search_messages m${agentJoin}
           WHERE m.agent_id IN (${placeholders})${seqFilter}${epochFilter} AND ${likeClauses}
           ORDER BY m.timestamp_ms DESC, m.seq DESC
           LIMIT 1000`,
        )
        .all(...extraArgs, ...likeParams) as typeof rows;
      if (rows.length === 0) {
        rows = likeRows;
        usedFtsOrder = false;
      } else {
        const seenKeys = new Set(rows.map((r) => `${r.agent_id}\0${r.entry_id}`));
        for (const lr of likeRows) {
          const k = `${lr.agent_id}\0${lr.entry_id}`;
          if (!seenKeys.has(k)) {
            seenKeys.add(k);
            rows.push(lr);
          }
        }
        if (params.singleAgentId) {
          rows.sort((a, b) => b.seq - a.seq);
        }
      }
    }

    const hits: SearchMessageHit[] = [];
    const countPerBot = new Map<string, number>();
    const perBotCap = params.singleAgentId ? Number.POSITIVE_INFINITY : (params.perBotCap ?? 5);
    let scannedUntilMs: number | undefined;

    for (const r of rows) {
      scannedUntilMs = scannedUntilMs === undefined ? r.timestamp_ms : Math.min(scannedUntilMs, r.timestamp_ms);
      const seen = countPerBot.get(r.agent_id) ?? 0;
      if (seen >= perBotCap) continue;
      countPerBot.set(r.agent_id, seen + 1);
      const { snippet, matchStart, matchEnd } = buildSnippet(r.clean_text, tokens);
      const archived = r.topic_epoch < r.current_topic_epoch;
      hits.push({
        kind: 'message',
        agentId: r.agent_id,
        agentName: params.agentNamesById.get(r.agent_id) ?? r.agent_id,
        entryId: r.entry_id,
        seq: r.seq,
        role: r.role === 'user' ? 'user' : 'assistant',
        snippet,
        matchStart,
        matchEnd,
        timestamp: r.timestamp_ms,
        timestampMs: r.timestamp_ms,
        topicEpoch: r.topic_epoch,
        ...(archived ? { archived: true } : {}),
      });
    }

    const offset = Math.max(0, params.cursorOffset);
    const page = hits.slice(offset, offset + params.limit);
    const hasMore = offset + params.limit < hits.length;
    const nextCursor = hasMore ? String(offset + params.limit) : undefined;
    const nextBeforeSeq =
      hasMore && page.length > 0 && params.singleAgentId && !usedFtsOrder
        ? page[page.length - 1]!.seq
        : undefined;

    return {
      matches: page,
      ...(nextCursor ? { nextCursor } : {}),
      ...(scannedUntilMs !== undefined ? { scannedUntilMs } : {}),
      isComplete: !hasMore,
      ...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}),
    };
  }

  searchMedia(params: {
    allowedAgentIds: string[];
    query?: string;
    kinds?: Set<string> | null;
    limit: number;
    cursorOffset: number;
  }): { items: SearchMediaHit[]; nextCursor?: string } {
    if (params.allowedAgentIds.length === 0) {
      return { items: [] };
    }
    const placeholders = params.allowedAgentIds.map(() => '?').join(',');
    const trimmed = (params.query ?? '').trim();
    const tokens = trimmed
      ? trimmed
          .toLowerCase()
          .split(/\s+/)
          .map((t) => t.replace(/["'*^(){}[\]]/g, ''))
          .filter(Boolean)
      : [];

    type MediaRow = {
      agent_id: string;
      entry_id: string;
      file_path: string;
      file_name: string;
      mime_type: string;
      media_kind: string;
      timestamp_ms: number;
    };

    let rows: MediaRow[] = [];
    if (tokens.length === 0) {
      rows = this.db
        .prepare(
          `SELECT agent_id, entry_id, file_path, file_name, mime_type, media_kind, timestamp_ms
           FROM search_media
           WHERE agent_id IN (${placeholders})
           ORDER BY timestamp_ms DESC
           LIMIT 1000`,
        )
        .all(...params.allowedAgentIds) as MediaRow[];
    } else {
      if (this.ftsAvailable) {
        try {
          const ftsExpr = tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' AND ');
          rows = this.db
            .prepare(
              `SELECT m.agent_id, m.entry_id, m.file_path, m.file_name, m.mime_type, m.media_kind, m.timestamp_ms
               FROM media_fts f
               JOIN search_media m ON m.row_id = f.rowid
               WHERE media_fts MATCH ? AND m.agent_id IN (${placeholders})
               ORDER BY m.timestamp_ms DESC
               LIMIT 1000`,
            )
            .all(ftsExpr, ...params.allowedAgentIds) as MediaRow[];
        } catch {
          rows = [];
        }
      }
      const hasCjk = tokens.some((t) => /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(t));
      if (rows.length === 0 || hasCjk) {
        const likeClauses = tokens
          .map(() => '(LOWER(file_name) LIKE ? OR LOWER(mime_type) LIKE ?)')
          .join(' AND ');
        const likeParams = tokens.flatMap((t) => [`%${t}%`, `%${t}%`]);
        const likeRows = this.db
          .prepare(
            `SELECT agent_id, entry_id, file_path, file_name, mime_type, media_kind, timestamp_ms
             FROM search_media
             WHERE agent_id IN (${placeholders}) AND ${likeClauses}
             ORDER BY timestamp_ms DESC
             LIMIT 1000`,
          )
          .all(...params.allowedAgentIds, ...likeParams) as MediaRow[];
        const seen = new Set(rows.map((r) => `${r.agent_id}\0${r.entry_id}\0${r.file_path}`));
        for (const lr of likeRows) {
          const k = `${lr.agent_id}\0${lr.entry_id}\0${lr.file_path}`;
          if (!seen.has(k)) {
            seen.add(k);
            rows.push(lr);
          }
        }
      }
    }

    const filtered: SearchMediaHit[] = [];
    for (const r of rows) {
      const kind =
        r.media_kind === 'image' || r.media_kind === 'video' || r.media_kind === 'audio'
          ? r.media_kind
          : 'file';
      if (params.kinds && !params.kinds.has(kind)) continue;
      filtered.push({
        agentId: r.agent_id,
        entryId: r.entry_id,
        path: r.file_path,
        fileName: r.file_name,
        mimeType: r.mime_type,
        kind,
        timestamp: r.timestamp_ms,
        timestampMs: r.timestamp_ms,
      });
    }

    const offset = Math.max(0, params.cursorOffset);
    const page = filtered.slice(offset, offset + params.limit);
    const nextCursor = offset + params.limit < filtered.length ? String(offset + params.limit) : undefined;
    return {
      items: page,
      ...(nextCursor ? { nextCursor } : {}),
    };
  }
}
