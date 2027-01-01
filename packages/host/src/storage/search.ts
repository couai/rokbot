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

const CJK_CHAR_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const BACKFILL_BATCH_SIZE = 500;
const KNOWN_MEDIA_KINDS = ['image', 'video', 'audio'] as const;
const MAX_SEARCH_QUERY_CHARS = 2048;
const MAX_SEARCH_QUERY_TOKENS = 32;

function escapeLikePattern(token: string): string {
  return token.replace(/[\\%_]/g, '\\$&');
}

type MessageRow = {
  agent_id: string;
  entry_id: string;
  seq: number;
  role: string;
  clean_text: string;
  timestamp_ms: number;
  topic_epoch: number;
  current_topic_epoch: number;
};

type MediaRow = {
  agent_id: string;
  entry_id: string;
  file_path: string;
  file_name: string;
  mime_type: string;
  media_kind: string;
  timestamp_ms: number;
};

function tokenizeQuery(raw: string): { tokens: string[]; hasCjk: boolean } {
  const trimmed = raw.trim().slice(0, MAX_SEARCH_QUERY_CHARS);
  if (!trimmed) return { tokens: [], hasCjk: false };
  const tokens = trimmed
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/["'*^(){}[\]]/g, ''))
    .filter(Boolean)
    .slice(0, MAX_SEARCH_QUERY_TOKENS);
  const hasCjk = tokens.some((t) => CJK_CHAR_RE.test(t));
  return { tokens, hasCjk };
}

function buildFtsPrefixQuery(tokens: string[]): string {
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' AND ');
}

function buildMediaKindClause(kinds?: Set<string> | null): { empty: boolean; sql: string; args: unknown[] } {
  if (!kinds) return { empty: false, sql: '', args: [] };
  if (kinds.size === 0) return { empty: true, sql: '', args: [] };

  const includesFile = kinds.has('file');
  const includedKnown = KNOWN_MEDIA_KINDS.filter((k) => kinds.has(k));
  if (!includesFile) {
    if (includedKnown.length === 0) return { empty: true, sql: '', args: [] };
    return {
      empty: false,
      sql: ` AND media_kind IN (${includedKnown.map(() => '?').join(',')})`,
      args: [...includedKnown],
    };
  }

  const excludedKnown = KNOWN_MEDIA_KINDS.filter((k) => !kinds.has(k));
  if (excludedKnown.length === 0) {
    return { empty: false, sql: '', args: [] };
  }
  return {
    empty: false,
    sql: ` AND media_kind NOT IN (${excludedKnown.map(() => '?').join(',')})`,
    args: [...excludedKnown],
  };
}

export class SearchIndex {
  private ftsAvailable = false;
  private hasAgentsTable = false;
  private insertMessageStmt!: Database.Statement;
  private insertMediaStmt!: Database.Statement;
  private deleteMessageStmt!: Database.Statement;
  private deleteMediaStmt!: Database.Statement;
  private deleteAgentMessagesStmt!: Database.Statement;
  private deleteAgentMediaStmt!: Database.Statement;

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

    this.prepareStatements();
    this.hasAgentsTable = this.checkAgentsTableExists();
    this.backfillIfNeeded();
  }

  private checkAgentsTableExists(): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agents'").get(),
    );
  }

  private prepareStatements(): void {
    this.insertMessageStmt = this.db.prepare(
      `INSERT INTO search_messages (agent_id, entry_id, seq, role, clean_text, timestamp_ms, content_hash, topic_epoch)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, entry_id) DO UPDATE SET
         seq = excluded.seq,
         role = excluded.role,
         clean_text = excluded.clean_text,
         timestamp_ms = excluded.timestamp_ms,
         content_hash = excluded.content_hash,
         topic_epoch = excluded.topic_epoch`,
    );
    this.insertMediaStmt = this.db.prepare(
      `INSERT INTO search_media (agent_id, entry_id, file_path, file_name, mime_type, media_kind, timestamp_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, entry_id, file_path) DO UPDATE SET
         file_name = excluded.file_name,
         mime_type = excluded.mime_type,
         media_kind = excluded.media_kind,
         timestamp_ms = excluded.timestamp_ms`,
    );
    this.deleteMessageStmt = this.db.prepare('DELETE FROM search_messages WHERE agent_id = ? AND entry_id = ?');
    this.deleteMediaStmt = this.db.prepare('DELETE FROM search_media WHERE agent_id = ? AND entry_id = ?');
    this.deleteAgentMessagesStmt = this.db.prepare('DELETE FROM search_messages WHERE agent_id = ?');
    this.deleteAgentMediaStmt = this.db.prepare('DELETE FROM search_media WHERE agent_id = ?');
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
    type BackfillRow = {
      _rowid: number;
      agent_id: string;
      id: string;
      seq: number;
      timestamp_ms: number;
      topic_epoch: number;
      payload_json: string;
    };
    const selectStmt = this.db.prepare(
      `SELECT rowid AS _rowid, agent_id, id, seq, timestamp_ms, COALESCE(topic_epoch, 0) AS topic_epoch, payload_json
       FROM transcript_entries
       WHERE rowid > ?
         AND branched = 0
         AND kind IN ('message', 'send-message', 'agent-message', 'user-attachment')
       ORDER BY rowid ASC
       LIMIT ?`,
    );
    const batchTx = this.db.transaction((batch: BackfillRow[]) => {
      for (const r of batch) {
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

    // Stream transcript_entries in bounded keyset batches so boot never buffers the entire table
    // and each write transaction releases the iterate() cursor before committing.
    let lastRowid = Number.MIN_SAFE_INTEGER;
    for (;;) {
      const batch: BackfillRow[] = [];
      for (const r of selectStmt.iterate(lastRowid, BACKFILL_BATCH_SIZE) as IterableIterator<BackfillRow>) {
        batch.push(r);
        lastRowid = r._rowid;
      }
      if (batch.length === 0) break;
      batchTx(batch);
      if (batch.length < BACKFILL_BATCH_SIZE) break;
    }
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
      this.insertMessageStmt.run(agentId, entryId, seq, extracted.role, extracted.bodyText, ts, hash, epoch);
    }

    for (const m of extracted.mediaItems) {
      const kind = m.mime.startsWith('image/')
        ? 'image'
        : m.mime.startsWith('video/')
          ? 'video'
          : m.mime.startsWith('audio/')
            ? 'audio'
            : 'file';
      this.insertMediaStmt.run(agentId, entryId, m.path, m.name, m.mime, kind, ts);
    }
  }

  removeTranscriptEntry(agentId: string, entryId: string): void {
    this.deleteMessageStmt.run(agentId, entryId);
    this.deleteMediaStmt.run(agentId, entryId);
  }

  removeAgent(agentId: string): void {
    this.deleteAgentMessagesStmt.run(agentId);
    this.deleteAgentMediaStmt.run(agentId);
  }

  private queryMessagesFts(opts: {
    ftsExpr: string;
    placeholders: string;
    seqFilter: string;
    agentJoin: string;
    currentEpochExpr: string;
    epochFilter: string;
    baseArgs: unknown[];
    singleAgentId?: string;
    perBotCap: number;
    limit: number;
    offset: number;
  }): { rows: MessageRow[]; ok: boolean } {
    try {
      const applyCap = !opts.singleAgentId && Number.isFinite(opts.perBotCap);
      if (applyCap) {
        // Compute bm25() in fts_hits first; SQLite forbids FTS auxiliary functions inside OVER (...).
        const sql = `
          WITH fts_hits AS (
            SELECT
              m.agent_id, m.entry_id, m.seq, m.role, m.clean_text, m.timestamp_ms,
              COALESCE(m.topic_epoch, 0) AS topic_epoch,
              ${opts.currentEpochExpr} AS current_topic_epoch,
              bm25(messages_fts) AS rank_score
            FROM messages_fts f
            JOIN search_messages m ON m.row_id = f.rowid${opts.agentJoin}
            WHERE messages_fts MATCH ? AND m.agent_id IN (${opts.placeholders})${opts.seqFilter}${opts.epochFilter}
          ),
          ranked AS (
            SELECT
              agent_id, entry_id, seq, role, clean_text, timestamp_ms, topic_epoch, current_topic_epoch, rank_score,
              ROW_NUMBER() OVER (
                PARTITION BY agent_id
                ORDER BY rank_score, timestamp_ms DESC, seq DESC
              ) AS rn
            FROM fts_hits
          )
          SELECT agent_id, entry_id, seq, role, clean_text, timestamp_ms, topic_epoch, current_topic_epoch
          FROM ranked
          WHERE rn <= ?
          ORDER BY rank_score, timestamp_ms DESC, seq DESC
          LIMIT ? OFFSET ?`;
        const rows = this.db
          .prepare(sql)
          .all(opts.ftsExpr, ...opts.baseArgs, opts.perBotCap, opts.limit, opts.offset) as MessageRow[];
        return { rows, ok: true };
      }

      const orderClause = opts.singleAgentId
        ? 'ORDER BY m.seq DESC'
        : 'ORDER BY bm25(messages_fts), m.timestamp_ms DESC, m.seq DESC';
      const rows = this.db
        .prepare(
          `SELECT m.agent_id, m.entry_id, m.seq, m.role, m.clean_text, m.timestamp_ms,
                  COALESCE(m.topic_epoch, 0) AS topic_epoch,
                  ${opts.currentEpochExpr} AS current_topic_epoch
           FROM messages_fts f
           JOIN search_messages m ON m.row_id = f.rowid${opts.agentJoin}
           WHERE messages_fts MATCH ? AND m.agent_id IN (${opts.placeholders})${opts.seqFilter}${opts.epochFilter}
           ${orderClause}
           LIMIT ? OFFSET ?`,
        )
        .all(opts.ftsExpr, ...opts.baseArgs, opts.limit, opts.offset) as MessageRow[];
      return { rows, ok: true };
    } catch {
      return { rows: [], ok: false };
    }
  }

  private hasAnyMessagesFtsMatch(opts: {
    ftsExpr: string;
    placeholders: string;
    seqFilter: string;
    agentJoin: string;
    epochFilter: string;
    baseArgs: unknown[];
  }): boolean {
    try {
      return Boolean(
        this.db
          .prepare(
            `SELECT 1 FROM messages_fts f
             JOIN search_messages m ON m.row_id = f.rowid${opts.agentJoin}
             WHERE messages_fts MATCH ? AND m.agent_id IN (${opts.placeholders})${opts.seqFilter}${opts.epochFilter}
             LIMIT 1`,
          )
          .get(opts.ftsExpr, ...opts.baseArgs),
      );
    } catch {
      return false;
    }
  }

  private queryMessagesLike(opts: {
    tokens: string[];
    placeholders: string;
    seqFilter: string;
    agentJoin: string;
    currentEpochExpr: string;
    epochFilter: string;
    baseArgs: unknown[];
    singleAgentId?: string;
    perBotCap: number;
    limit: number;
    offset: number;
  }): MessageRow[] {
    const likeClauses = opts.tokens.map(() => "LOWER(m.clean_text) LIKE ? ESCAPE '\\'").join(' AND ');
    const likeParams = opts.tokens.map((t) => `%${escapeLikePattern(t)}%`);
    const applyCap = !opts.singleAgentId && Number.isFinite(opts.perBotCap);
    if (applyCap) {
      const sql = `
        WITH ranked AS (
          SELECT
            m.agent_id, m.entry_id, m.seq, m.role, m.clean_text, m.timestamp_ms,
            COALESCE(m.topic_epoch, 0) AS topic_epoch,
            ${opts.currentEpochExpr} AS current_topic_epoch,
            ROW_NUMBER() OVER (
              PARTITION BY m.agent_id
              ORDER BY m.timestamp_ms DESC, m.seq DESC
            ) AS rn
          FROM search_messages m${opts.agentJoin}
          WHERE m.agent_id IN (${opts.placeholders})${opts.seqFilter}${opts.epochFilter} AND ${likeClauses}
        )
        SELECT agent_id, entry_id, seq, role, clean_text, timestamp_ms, topic_epoch, current_topic_epoch
        FROM ranked
        WHERE rn <= ?
        ORDER BY timestamp_ms DESC, seq DESC
        LIMIT ? OFFSET ?`;
      return this.db
        .prepare(sql)
        .all(...opts.baseArgs, ...likeParams, opts.perBotCap, opts.limit, opts.offset) as MessageRow[];
    }

    const orderClause = opts.singleAgentId ? 'ORDER BY m.seq DESC' : 'ORDER BY m.timestamp_ms DESC, m.seq DESC';
    return this.db
      .prepare(
        `SELECT m.agent_id, m.entry_id, m.seq, m.role, m.clean_text, m.timestamp_ms,
                COALESCE(m.topic_epoch, 0) AS topic_epoch,
                ${opts.currentEpochExpr} AS current_topic_epoch
         FROM search_messages m${opts.agentJoin}
         WHERE m.agent_id IN (${opts.placeholders})${opts.seqFilter}${opts.epochFilter} AND ${likeClauses}
         ${orderClause}
         LIMIT ? OFFSET ?`,
      )
      .all(...opts.baseArgs, ...likeParams, opts.limit, opts.offset) as MessageRow[];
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
    const { tokens, hasCjk } = tokenizeQuery(params.query);
    if (tokens.length === 0 || allowedIds.length === 0 || params.limit <= 0) {
      return { matches: [], isComplete: true };
    }

    const perBotCap = params.singleAgentId ? Number.POSITIVE_INFINITY : (params.perBotCap ?? 5);
    if (perBotCap <= 0) {
      return { matches: [], isComplete: true };
    }

    const offset = Math.max(0, params.cursorOffset);
    const limit = params.limit;
    const placeholders = allowedIds.map(() => '?').join(',');
    const seqFilter = params.beforeSeq !== undefined ? ' AND m.seq < ?' : '';
    const baseArgs: unknown[] = params.beforeSeq !== undefined ? [...allowedIds, params.beforeSeq] : [...allowedIds];
    if (!this.hasAgentsTable) {
      this.hasAgentsTable = this.checkAgentsTableExists();
    }
    const hasAgentsTable = this.hasAgentsTable;
    const agentJoin = hasAgentsTable ? ' LEFT JOIN agents a ON a.id = m.agent_id' : '';
    const currentEpochExpr = hasAgentsTable ? 'COALESCE(a.current_topic_epoch, 0)' : '0';
    const epochFilter = params.includeArchived === true ? '' : ` AND m.topic_epoch = ${currentEpochExpr}`;

    let pageRows: MessageRow[] = [];
    let hasMore = false;
    let usedFtsOrder = false;

    if (!this.ftsAvailable) {
      const likeRows = this.queryMessagesLike({
        tokens,
        placeholders,
        seqFilter,
        agentJoin,
        currentEpochExpr,
        epochFilter,
        baseArgs,
        singleAgentId: params.singleAgentId,
        perBotCap,
        limit: limit + 1,
        offset,
      });
      hasMore = likeRows.length > limit;
      pageRows = likeRows.slice(0, limit);
    } else if (!hasCjk) {
      const ftsExpr = buildFtsPrefixQuery(tokens);
      const fts = this.queryMessagesFts({
        ftsExpr,
        placeholders,
        seqFilter,
        agentJoin,
        currentEpochExpr,
        epochFilter,
        baseArgs,
        singleAgentId: params.singleAgentId,
        perBotCap,
        limit: limit + 1,
        offset,
      });
      if (fts.ok && fts.rows.length > 0) {
        usedFtsOrder = !params.singleAgentId;
        hasMore = fts.rows.length > limit;
        pageRows = fts.rows.slice(0, limit);
      } else if (
        !fts.ok ||
        offset === 0 ||
        !this.hasAnyMessagesFtsMatch({ ftsExpr, placeholders, seqFilter, agentJoin, epochFilter, baseArgs })
      ) {
        const likeRows = this.queryMessagesLike({
          tokens,
          placeholders,
          seqFilter,
          agentJoin,
          currentEpochExpr,
          epochFilter,
          baseArgs,
          singleAgentId: params.singleAgentId,
          perBotCap,
          limit: limit + 1,
          offset,
        });
        hasMore = likeRows.length > limit;
        pageRows = likeRows.slice(0, limit);
      }
    } else {
      // CJK query: try FTS5 up to needed = offset + limit + 1; only fall back to LIKE when FTS5
      // returns fewer than needed rows (e.g. unsegmented mid-string CJK substrings).
      const needed = offset + limit + 1;
      const ftsExpr = buildFtsPrefixQuery(tokens);
      const fts = this.queryMessagesFts({
        ftsExpr,
        placeholders,
        seqFilter,
        agentJoin,
        currentEpochExpr,
        epochFilter,
        baseArgs,
        singleAgentId: params.singleAgentId,
        perBotCap,
        limit: needed,
        offset: 0,
      });
      if (fts.ok && fts.rows.length >= needed) {
        usedFtsOrder = !params.singleAgentId;
        hasMore = fts.rows.length > offset + limit;
        pageRows = fts.rows.slice(offset, offset + limit);
      } else if (!fts.ok || fts.rows.length === 0) {
        const likeRows = this.queryMessagesLike({
          tokens,
          placeholders,
          seqFilter,
          agentJoin,
          currentEpochExpr,
          epochFilter,
          baseArgs,
          singleAgentId: params.singleAgentId,
          perBotCap,
          limit: limit + 1,
          offset,
        });
        hasMore = likeRows.length > limit;
        pageRows = likeRows.slice(0, limit);
      } else {
        const likeRows = this.queryMessagesLike({
          tokens,
          placeholders,
          seqFilter,
          agentJoin,
          currentEpochExpr,
          epochFilter,
          baseArgs,
          singleAgentId: params.singleAgentId,
          perBotCap,
          limit: needed,
          offset: 0,
        });
        const merged: MessageRow[] = [];
        const seenKeys = new Set<string>();
        const countPerBot = new Map<string, number>();
        for (const r of fts.rows) {
          const k = `${r.agent_id}\0${r.entry_id}`;
          if (seenKeys.has(k)) continue;
          seenKeys.add(k);
          countPerBot.set(r.agent_id, (countPerBot.get(r.agent_id) ?? 0) + 1);
          merged.push(r);
        }
        for (const r of likeRows) {
          const k = `${r.agent_id}\0${r.entry_id}`;
          if (seenKeys.has(k)) continue;
          const seen = countPerBot.get(r.agent_id) ?? 0;
          if (seen >= perBotCap) continue;
          seenKeys.add(k);
          countPerBot.set(r.agent_id, seen + 1);
          merged.push(r);
        }
        if (params.singleAgentId) {
          merged.sort((a, b) => b.seq - a.seq);
        }
        usedFtsOrder = !params.singleAgentId;
        hasMore = offset + limit < merged.length;
        pageRows = merged.slice(offset, offset + limit);
      }
    }

    let scannedUntilMs: number | undefined;
    const matches: SearchMessageHit[] = pageRows.map((r) => {
      scannedUntilMs = scannedUntilMs === undefined ? r.timestamp_ms : Math.min(scannedUntilMs, r.timestamp_ms);
      const { snippet, matchStart, matchEnd } = buildSnippet(r.clean_text, tokens);
      const archived = r.topic_epoch < r.current_topic_epoch;
      return {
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
      };
    });

    const nextCursor = hasMore ? String(offset + limit) : undefined;
    const nextBeforeSeq =
      hasMore && matches.length > 0 && params.singleAgentId && !usedFtsOrder
        ? matches[matches.length - 1]!.seq
        : undefined;

    return {
      matches,
      ...(nextCursor ? { nextCursor } : {}),
      ...(scannedUntilMs !== undefined ? { scannedUntilMs } : {}),
      isComplete: !hasMore,
      ...(nextBeforeSeq !== undefined ? { nextBeforeSeq } : {}),
    };
  }

  private queryMediaFts(opts: {
    ftsExpr: string;
    placeholders: string;
    kindSql: string;
    kindArgs: unknown[];
    allowedAgentIds: string[];
    limit: number;
    offset: number;
  }): { rows: MediaRow[]; ok: boolean } {
    try {
      const kindSqlAliased = opts.kindSql.replace(/\bmedia_kind\b/g, 'm.media_kind');
      const rows = this.db
        .prepare(
          `SELECT m.agent_id, m.entry_id, m.file_path, m.file_name, m.mime_type, m.media_kind, m.timestamp_ms
           FROM media_fts f
           JOIN search_media m ON m.row_id = f.rowid
           WHERE media_fts MATCH ? AND m.agent_id IN (${opts.placeholders})${kindSqlAliased}
           ORDER BY m.timestamp_ms DESC
           LIMIT ? OFFSET ?`,
        )
        .all(opts.ftsExpr, ...opts.allowedAgentIds, ...opts.kindArgs, opts.limit, opts.offset) as MediaRow[];
      return { rows, ok: true };
    } catch {
      return { rows: [], ok: false };
    }
  }

  private hasAnyMediaFtsMatch(opts: {
    ftsExpr: string;
    placeholders: string;
    kindSql: string;
    kindArgs: unknown[];
    allowedAgentIds: string[];
  }): boolean {
    try {
      const kindSqlAliased = opts.kindSql.replace(/\bmedia_kind\b/g, 'm.media_kind');
      return Boolean(
        this.db
          .prepare(
            `SELECT 1 FROM media_fts f
             JOIN search_media m ON m.row_id = f.rowid
             WHERE media_fts MATCH ? AND m.agent_id IN (${opts.placeholders})${kindSqlAliased}
             LIMIT 1`,
          )
          .get(opts.ftsExpr, ...opts.allowedAgentIds, ...opts.kindArgs),
      );
    } catch {
      return false;
    }
  }

  private queryMediaLike(opts: {
    tokens: string[];
    placeholders: string;
    kindSql: string;
    kindArgs: unknown[];
    allowedAgentIds: string[];
    limit: number;
    offset: number;
  }): MediaRow[] {
    const likeClauses = opts.tokens
      .map(() => "(LOWER(file_name) LIKE ? ESCAPE '\\' OR LOWER(mime_type) LIKE ? ESCAPE '\\')")
      .join(' AND ');
    const likeParams = opts.tokens.flatMap((t) => {
      const escaped = `%${escapeLikePattern(t)}%`;
      return [escaped, escaped];
    });
    return this.db
      .prepare(
        `SELECT agent_id, entry_id, file_path, file_name, mime_type, media_kind, timestamp_ms
         FROM search_media
         WHERE agent_id IN (${opts.placeholders})${opts.kindSql} AND ${likeClauses}
         ORDER BY timestamp_ms DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...opts.allowedAgentIds, ...opts.kindArgs, ...likeParams, opts.limit, opts.offset) as MediaRow[];
  }

  searchMedia(params: {
    allowedAgentIds: string[];
    query?: string;
    kinds?: Set<string> | null;
    limit: number;
    cursorOffset: number;
  }): { items: SearchMediaHit[]; nextCursor?: string } {
    if (params.allowedAgentIds.length === 0 || params.limit <= 0) {
      return { items: [] };
    }
    const kindClause = buildMediaKindClause(params.kinds);
    if (kindClause.empty) {
      return { items: [] };
    }

    const placeholders = params.allowedAgentIds.map(() => '?').join(',');
    const { tokens, hasCjk } = tokenizeQuery(params.query ?? '');
    const offset = Math.max(0, params.cursorOffset);
    const limit = params.limit;

    let pageRows: MediaRow[] = [];
    let hasMore = false;

    if (tokens.length === 0) {
      const rows = this.db
        .prepare(
          `SELECT agent_id, entry_id, file_path, file_name, mime_type, media_kind, timestamp_ms
           FROM search_media
           WHERE agent_id IN (${placeholders})${kindClause.sql}
           ORDER BY timestamp_ms DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params.allowedAgentIds, ...kindClause.args, limit + 1, offset) as MediaRow[];
      hasMore = rows.length > limit;
      pageRows = rows.slice(0, limit);
    } else if (!this.ftsAvailable) {
      const likeRows = this.queryMediaLike({
        tokens,
        placeholders,
        kindSql: kindClause.sql,
        kindArgs: kindClause.args,
        allowedAgentIds: params.allowedAgentIds,
        limit: limit + 1,
        offset,
      });
      hasMore = likeRows.length > limit;
      pageRows = likeRows.slice(0, limit);
    } else if (!hasCjk) {
      const ftsExpr = buildFtsPrefixQuery(tokens);
      const fts = this.queryMediaFts({
        ftsExpr,
        placeholders,
        kindSql: kindClause.sql,
        kindArgs: kindClause.args,
        allowedAgentIds: params.allowedAgentIds,
        limit: limit + 1,
        offset,
      });
      if (fts.ok && fts.rows.length > 0) {
        hasMore = fts.rows.length > limit;
        pageRows = fts.rows.slice(0, limit);
      } else if (
        !fts.ok ||
        offset === 0 ||
        !this.hasAnyMediaFtsMatch({
          ftsExpr,
          placeholders,
          kindSql: kindClause.sql,
          kindArgs: kindClause.args,
          allowedAgentIds: params.allowedAgentIds,
        })
      ) {
        const likeRows = this.queryMediaLike({
          tokens,
          placeholders,
          kindSql: kindClause.sql,
          kindArgs: kindClause.args,
          allowedAgentIds: params.allowedAgentIds,
          limit: limit + 1,
          offset,
        });
        hasMore = likeRows.length > limit;
        pageRows = likeRows.slice(0, limit);
      }
    } else {
      const needed = offset + limit + 1;
      const ftsExpr = buildFtsPrefixQuery(tokens);
      const fts = this.queryMediaFts({
        ftsExpr,
        placeholders,
        kindSql: kindClause.sql,
        kindArgs: kindClause.args,
        allowedAgentIds: params.allowedAgentIds,
        limit: needed,
        offset: 0,
      });
      if (fts.ok && fts.rows.length >= needed) {
        hasMore = fts.rows.length > offset + limit;
        pageRows = fts.rows.slice(offset, offset + limit);
      } else if (!fts.ok || fts.rows.length === 0) {
        const likeRows = this.queryMediaLike({
          tokens,
          placeholders,
          kindSql: kindClause.sql,
          kindArgs: kindClause.args,
          allowedAgentIds: params.allowedAgentIds,
          limit: limit + 1,
          offset,
        });
        hasMore = likeRows.length > limit;
        pageRows = likeRows.slice(0, limit);
      } else {
        const likeRows = this.queryMediaLike({
          tokens,
          placeholders,
          kindSql: kindClause.sql,
          kindArgs: kindClause.args,
          allowedAgentIds: params.allowedAgentIds,
          limit: needed,
          offset: 0,
        });
        const merged: MediaRow[] = [...fts.rows];
        const seen = new Set(fts.rows.map((r) => `${r.agent_id}\0${r.entry_id}\0${r.file_path}`));
        for (const lr of likeRows) {
          const k = `${lr.agent_id}\0${lr.entry_id}\0${lr.file_path}`;
          if (!seen.has(k)) {
            seen.add(k);
            merged.push(lr);
          }
        }
        hasMore = offset + limit < merged.length;
        pageRows = merged.slice(offset, offset + limit);
      }
    }

    const items: SearchMediaHit[] = pageRows.map((r) => {
      const kind =
        r.media_kind === 'image' || r.media_kind === 'video' || r.media_kind === 'audio'
          ? r.media_kind
          : 'file';
      return {
        agentId: r.agent_id,
        entryId: r.entry_id,
        path: r.file_path,
        fileName: r.file_name,
        mimeType: r.mime_type,
        kind,
        timestamp: r.timestamp_ms,
        timestampMs: r.timestamp_ms,
      };
    });

    const nextCursor = hasMore ? String(offset + limit) : undefined;
    return {
      items,
      ...(nextCursor ? { nextCursor } : {}),
    };
  }
}
