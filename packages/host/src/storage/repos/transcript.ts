import path from 'node:path';
import type { AnchoredCompactionSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { parseStoredAnchoredSummary, renderAnchoredSummary } from '../../kernel/engine/anchored-summary.js';
import { uuid } from '../../util/ids.js';
import type { AgentRecord, ConversationTopicRow, SearchHitRow, CompactionArchiveRestoreReport } from '../db-types.js';
import {
  INTERNAL_PEER_CHANNEL,
  isChatEntry,
  isInternalPeerEntry,
  extractBotReplyPreview,
  extractVisibleBotReplyText,
  isOffChatChannel,
  isVisibleBotChatEntry,
  safeJsonParse,
  sanitizeTranscriptEntryForRead,
} from '../db-helpers.js';

const EXCLUDE_INTERNAL_PEER_SQL = `(kind <> 'message' OR COALESCE(json_extract(payload_json, '$.channel'), '') <> '${INTERNAL_PEER_CHANNEL}')`;
import type { BoundOperation, SqliteStore, AgentRecords } from './context.js';
import type { SearchIndex } from '../search.js';

interface TranscriptStore extends SqliteStore, AgentRecords {
  readonly search: SearchIndex;
  getLatestActiveCompaction: BoundOperation<typeof getLatestActiveCompaction>;
  getTranscriptEntry: BoundOperation<typeof getTranscriptEntry>;
  getTranscriptTail: BoundOperation<typeof getTranscriptTail>;
  markBranchedAfterReturningIds: BoundOperation<typeof markBranchedAfterReturningIds>;
  markBranchedFromSeq: BoundOperation<typeof markBranchedFromSeq>;
  nextSeq: BoundOperation<typeof nextSeq>;
}

export function nextSeq(self: TranscriptStore, agentId: string): number {
  const row = self.db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM transcript_entries WHERE agent_id = ?')
    .get(agentId) as { m: number };
  return row.m + 1;
}

export function getLatestVisibleBotEntryTimestampMsAfterSeq(self: TranscriptStore, agentId: string, afterSeq: number): number | null {
  const rows = self.db
    .prepare(
      `SELECT payload_json, timestamp_ms FROM transcript_entries
       WHERE agent_id = ? AND seq > ? AND branched = 0
       ORDER BY seq DESC LIMIT 200`,
    )
    .all(agentId, afterSeq) as Array<{ payload_json: string; timestamp_ms: number }>;
  for (const row of rows) {
    const parsed = safeJsonParse<TolerantTranscriptEntry | null>(row.payload_json, null);
    if (parsed && isVisibleBotChatEntry(parsed)) {
      return typeof parsed.timestampMs === 'number' && Number.isFinite(parsed.timestampMs)
        ? parsed.timestampMs
        : Number(row.timestamp_ms ?? 0);
    }
  }
  return null;
}

export function getLatestVisibleBotReplyAfterSeq(self: TranscriptStore, agentId: string, afterSeq: number): { timestampMs: number; preview: string } | null {
  const rows = self.db
    .prepare(
      `SELECT payload_json, timestamp_ms FROM transcript_entries
       WHERE agent_id = ? AND seq > ? AND branched = 0
       ORDER BY seq DESC LIMIT 200`,
    )
    .all(agentId, afterSeq) as Array<{ payload_json: string; timestamp_ms: number }>;
  for (const row of rows) {
    const parsed = safeJsonParse<TolerantTranscriptEntry | null>(row.payload_json, null);
    if (!parsed) continue;
    const preview = extractBotReplyPreview(parsed);
    if (preview !== null) {
      const timestampMs =
        typeof parsed.timestampMs === 'number' && Number.isFinite(parsed.timestampMs)
          ? parsed.timestampMs
          : Number(row.timestamp_ms ?? 0);
      return { timestampMs, preview };
    }
  }
  return null;
}

/** Recent finalized bot reply texts since `sinceMs`, stopping at any real user chat entry. */
export function getRecentVisibleBotReplyTexts(
  self: TranscriptStore,
  agentId: string,
  sinceMs: number,
  limit = 80,
): Array<{ text: string; timestampMs: number }> {
  const rows = self.db
    .prepare(
      `SELECT payload_json, timestamp_ms FROM transcript_entries
       WHERE agent_id = ? AND timestamp_ms >= ? AND branched = 0
       ORDER BY seq DESC LIMIT ?`,
    )
    .all(agentId, sinceMs, Math.max(1, Math.min(200, limit))) as Array<{ payload_json: string; timestamp_ms: number }>;
  const out: Array<{ text: string; timestampMs: number }> = [];
  for (const row of rows) {
    const parsed = safeJsonParse<TolerantTranscriptEntry | null>(row.payload_json, null);
    if (!parsed) continue;
    if (
      parsed.kind === 'message' &&
      (parsed as { role?: string }).role === 'user' &&
      !isOffChatChannel((parsed as { channel?: string }).channel)
    ) {
      break;
    }
    const text = extractVisibleBotReplyText(parsed);
    if (!text) continue;
    const timestampMs =
      typeof parsed.timestampMs === 'number' && Number.isFinite(parsed.timestampMs)
        ? parsed.timestampMs
        : Number(row.timestamp_ms ?? 0);
    out.push({ text, timestampMs });
  }
  return out;
}

function isRealUserChatEntry(entry: TolerantTranscriptEntry): boolean {
  if (entry.kind === 'user-attachment') return true;
  return (
    entry.kind === 'message' &&
    (entry as { role?: unknown }).role === 'user' &&
    !isOffChatChannel((entry as { channel?: unknown }).channel) &&
    !isInternalPeerEntry(entry)
  );
}

/**
 * Check whether a substantive non-progress finalized bot reply was already delivered for the
 * worker's target turn (or after the worker started) with no newer real user message in between.
 */
export function hasRecentSubstantiveBotReplyForWorker(
  self: TranscriptStore,
  agentId: string,
  opts: { targetUserSeq?: number; startedAtMs: number; minLength?: number; speakerAgentId?: string },
): boolean {
  const minLength = Math.max(1, opts.minLength ?? 160);
  const startedAtMs = Number.isFinite(opts.startedAtMs) ? Math.max(0, opts.startedAtMs) : 0;
  const hasTargetSeq =
    typeof opts.targetUserSeq === 'number' && Number.isFinite(opts.targetUserSeq) && opts.targetUserSeq > 0;
  // Without `targetUserSeq` (ordinary user turns), anchor the window to the real user entry
  // the worker was dispatched from rather than to `startedAtMs`. A streaming reply keeps the
  // timestamp of its FIRST visible token, so a parent that starts answering, dispatches a
  // worker mid-reply and then continues to a substantive answer would otherwise fall outside
  // `timestamp_ms >= startedAtMs` and get woken again after it already replied (#828).
  let anchorTimestampMs = startedAtMs;
  if (!hasTargetSeq) {
    const anchorCandidates = self.db
      .prepare(
        `SELECT payload_json, timestamp_ms FROM transcript_entries
         WHERE agent_id = ? AND branched = 0
           AND kind IN ('message', 'user-attachment')
           AND timestamp_ms <= ?
           AND (
             kind = 'user-attachment'
             OR (
               json_extract(payload_json, '$.role') = 'user'
               AND COALESCE(json_extract(payload_json, '$.channel'), '') NOT IN ('voice', '${INTERNAL_PEER_CHANNEL}')
               AND COALESCE(json_extract(payload_json, '$.channel'), '') NOT LIKE 'voice:%'
               AND COALESCE(json_extract(payload_json, '$.channel'), '') NOT LIKE 'meeting:%'
               AND COALESCE(json_extract(payload_json, '$.channel'), '') NOT LIKE 'meeting-request:%'
             )
           )
         ORDER BY seq DESC LIMIT 8`,
      )
      .all(agentId, startedAtMs) as Array<{ payload_json: string; timestamp_ms: number }>;
    for (const cand of anchorCandidates) {
      const parsed = safeJsonParse<TolerantTranscriptEntry | null>(cand.payload_json, null);
      if (!parsed || !isRealUserChatEntry(parsed)) continue;
      const candTs =
        typeof (parsed as { timestampMs?: unknown }).timestampMs === 'number' &&
        Number.isFinite((parsed as { timestampMs: number }).timestampMs)
          ? (parsed as { timestampMs: number }).timestampMs
          : Number(cand.timestamp_ms ?? 0);
      anchorTimestampMs = Math.max(0, Math.min(Number(cand.timestamp_ms ?? candTs), candTs));
      break;
    }
  }
  const rows = hasTargetSeq
    ? (self.db
        .prepare(
          `SELECT seq, payload_json, timestamp_ms FROM transcript_entries
           WHERE agent_id = ? AND seq > ? AND branched = 0
             AND kind IN ('message', 'send-message', 'user-attachment')
           ORDER BY seq DESC LIMIT 80`,
        )
        .all(agentId, opts.targetUserSeq!) as Array<{ seq: number; payload_json: string; timestamp_ms: number }>)
    : (self.db
        .prepare(
          `SELECT seq, payload_json, timestamp_ms FROM transcript_entries
           WHERE agent_id = ? AND timestamp_ms >= ? AND branched = 0
             AND kind IN ('message', 'send-message', 'user-attachment')
           ORDER BY seq DESC LIMIT 80`,
        )
        .all(agentId, anchorTimestampMs) as Array<{
        seq: number;
        payload_json: string;
        timestamp_ms: number;
      }>);

  let foundSubstantiveReply = false;
  for (const row of rows) {
    const parsed = safeJsonParse<TolerantTranscriptEntry | null>(row.payload_json, null);
    if (!parsed) continue;
    const ts =
      typeof (parsed as { timestampMs?: unknown }).timestampMs === 'number' &&
      Number.isFinite((parsed as { timestampMs: number }).timestampMs)
        ? (parsed as { timestampMs: number }).timestampMs
        : Number(row.timestamp_ms ?? 0);
    if (isRealUserChatEntry(parsed)) {
      if (hasTargetSeq || ts > startedAtMs || !foundSubstantiveReply) {
        return false;
      }
      return true;
    }
    if (foundSubstantiveReply) continue;
    if (parsed.kind === 'send-message') {
      const entryId = typeof parsed.id === 'string' ? parsed.id : '';
      if (entryId.startsWith('kickoff-') || entryId.startsWith('apr-')) continue;
      if ((parsed as { syntheticFallback?: unknown }).syntheticFallback === true) continue;
      if ((parsed as { reason?: unknown }).reason === 'progress') continue;
    }
    if (opts.speakerAgentId) {
      const authorId = (parsed as { author?: { id?: unknown } }).author?.id;
      if (typeof authorId === 'string' && authorId !== opts.speakerAgentId) continue;
    }
    const text = extractVisibleBotReplyText(parsed);
    if (text && text.trim().length >= minLength) {
      foundSubstantiveReply = true;
    }
  }
  return foundSubstantiveReply;
}

export interface SendMessageRelayAttachment {
  kind?: unknown;
  fileName?: unknown;
  file_name?: unknown;
  path?: unknown;
  filePath?: unknown;
  transcript?: unknown;
}

export function hasSendMessageAttachments(post: {
  message?: { attachments?: readonly SendMessageRelayAttachment[] };
}): boolean {
  const attachments = Array.isArray(post.message?.attachments) ? post.message!.attachments : [];
  return attachments.some((att) => {
    if (!att || typeof att !== 'object') return false;
    return Boolean(
      (typeof att.transcript === 'string' && att.transcript.trim()) ||
        (typeof att.fileName === 'string' && att.fileName.trim()) ||
        (typeof att.file_name === 'string' && att.file_name.trim()) ||
        (typeof att.path === 'string' && att.path.trim()) ||
        (typeof att.filePath === 'string' && att.filePath.trim()),
    );
  });
}

export function extractSendMessageRelayText(
  post: {
    message?: {
      content?: unknown;
      text?: unknown;
      attachments?: readonly SendMessageRelayAttachment[];
    };
  },
  opts?: { includeAttachmentMetadata?: boolean },
): string {
  const includeMetadata = opts?.includeAttachmentMetadata !== false;
  const rawContent =
    typeof post.message?.content === 'string'
      ? post.message.content
      : typeof post.message?.text === 'string'
        ? post.message.text
        : '';
  const trimmedContent = rawContent.trim();
  const attachments = Array.isArray(post.message?.attachments) ? post.message!.attachments : [];
  const voiceTranscripts: string[] = [];
  const mediaNotes: string[] = [];
  for (const att of attachments) {
    if (!att || typeof att !== 'object') continue;
    const transcript = typeof att.transcript === 'string' ? att.transcript.trim() : '';
    if (transcript) voiceTranscripts.push(transcript);
    if (!includeMetadata) continue;
    const name =
      typeof att.fileName === 'string' && att.fileName.trim()
        ? att.fileName.trim()
        : typeof att.file_name === 'string' && att.file_name.trim()
          ? att.file_name.trim()
          : '';
    const attPath =
      typeof att.path === 'string' && att.path.trim()
        ? att.path.trim()
        : typeof att.filePath === 'string' && att.filePath.trim()
          ? att.filePath.trim()
          : '';
    if (!transcript && (name || attPath)) {
      const kind = typeof att.kind === 'string' && att.kind.trim() ? att.kind.trim() : 'file';
      const detail = [kind, attPath ? `path: "${attPath}"` : ''].filter(Boolean).join(', ');
      mediaNotes.push(`[Attachment: "${name || path.basename(attPath)}" (${detail})]`);
    }
  }
  const parts: string[] = [];
  if (trimmedContent) {
    parts.push(trimmedContent);
  } else if (voiceTranscripts.length > 0) {
    parts.push(includeMetadata ? `[Voice note]: ${voiceTranscripts.join(' ')}` : voiceTranscripts.join(' '));
  }
  if (mediaNotes.length > 0) {
    parts.push(mediaNotes.join('\n'));
  }
  return parts.join('\n');
}

export function listBotPostsAfterSeq(
  self: TranscriptStore,
  agentId: string,
  afterSeq: number,
): Array<{ authorId: string | null; text: string; hasAttachments?: boolean }> {
  const rows = self.db
    .prepare(
      `SELECT payload_json FROM transcript_entries
       WHERE agent_id = ? AND seq > ? AND branched = 0 AND kind = 'send-message'
       ORDER BY seq`,
    )
    .all(agentId, afterSeq) as Array<{ payload_json: string }>;
  return rows.map((row) => {
    const post = safeJsonParse<{
      author?: { id?: unknown };
      message?: { content?: unknown; text?: unknown; attachments?: SendMessageRelayAttachment[] };
    }>(row.payload_json, {});
    const authorId = post.author?.id;
    return {
      authorId: typeof authorId === 'string' ? authorId : null,
      text: extractSendMessageRelayText(post, { includeAttachmentMetadata: false }),
      hasAttachments: hasSendMessageAttachments(post),
    };
  });
}

export function getCurrentTopicEpoch(self: TranscriptStore, agentId: string): number {
  const row = self.db
    .prepare('SELECT current_topic_epoch FROM agents WHERE id = ?')
    .get(agentId) as { current_topic_epoch?: number } | undefined;
  return typeof row?.current_topic_epoch === 'number' && Number.isFinite(row.current_topic_epoch)
    ? Math.max(0, Math.floor(row.current_topic_epoch))
    : 0;
}

export function getTranscriptEntryTopicEpoch(self: TranscriptStore, agentId: string, entryId: string): number | null {
  const row = self.db
    .prepare('SELECT topic_epoch FROM transcript_entries WHERE agent_id = ? AND id = ?')
    .get(agentId, entryId) as { topic_epoch?: number } | undefined;
  return row ? Number(row.topic_epoch ?? 0) : null;
}

export function listConversationTopics(self: TranscriptStore, agentId: string): ConversationTopicRow[] {
  const rows = self.db
    .prepare(
      `SELECT agent_id, epoch, title, started_at_ms, archived_at_ms, summary_entry_id, carry_summary
       FROM conversation_topics
       WHERE agent_id = ?
       ORDER BY epoch ASC`,
    )
    .all(agentId) as Array<{
    agent_id: string;
    epoch: number;
    title: string;
    started_at_ms: number;
    archived_at_ms: number | null;
    summary_entry_id: string | null;
    carry_summary: number;
  }>;
  return rows.map((r) => ({
    agentId: String(r.agent_id),
    epoch: Number(r.epoch),
    title: String(r.title ?? ''),
    startedAtMs: Number(r.started_at_ms),
    archivedAtMs: r.archived_at_ms === null || r.archived_at_ms === undefined ? null : Number(r.archived_at_ms),
    summaryEntryId: r.summary_entry_id ? String(r.summary_entry_id) : null,
    carrySummary: Boolean(r.carry_summary),
  }));
}

export function hasArchivedTopics(self: TranscriptStore, agentId: string): boolean {
  if (getCurrentTopicEpoch(self, agentId) > 0) return true;
  const row = self.db
    .prepare('SELECT 1 AS hit FROM conversation_topics WHERE agent_id = ? AND archived_at_ms IS NOT NULL LIMIT 1')
    .get(agentId) as { hit: number } | undefined;
  return Boolean(row);
}

export function appendTranscriptEntry(self: TranscriptStore, agentId: string, entry: TolerantTranscriptEntry): TolerantTranscriptEntry {
  const tx = self.db.transaction(() => {
    const seq = typeof entry.seq === 'number' && entry.seq > 0 ? entry.seq : self.nextSeq(agentId);
    const ts = typeof entry.timestampMs === 'number' ? entry.timestampMs : Date.now();
    const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : uuid();
    const explicitEpoch = (entry as { topicEpoch?: unknown }).topicEpoch;
    const epoch =
      typeof explicitEpoch === 'number' && Number.isFinite(explicitEpoch) && explicitEpoch >= 0
        ? Math.floor(explicitEpoch)
        : getCurrentTopicEpoch(self, agentId);
    const full = (
      epoch > 0 || entry.kind === 'topic-divider' || typeof explicitEpoch === 'number'
        ? { ...entry, id, seq, timestampMs: ts, topicEpoch: epoch }
        : { ...entry, id, seq, timestampMs: ts }
    ) as TolerantTranscriptEntry;
    const insert = self.db
      .prepare(
        `INSERT INTO transcript_entries
         (id, agent_id, seq, kind, timestamp_ms, branched, topic_epoch, client_nonce, batch_id, request_id, reply_to, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        agentId,
        seq,
        full.kind,
        ts,
        (full as { branched?: boolean }).branched ? 1 : 0,
        epoch,
        (full as { clientNonce?: string }).clientNonce ?? null,
        (full as { batchId?: string }).batchId ?? null,
        (full as { requestId?: string }).requestId ?? null,
        (full as { replyTo?: string }).replyTo ?? null,
        JSON.stringify(full),
      );
    // A BEFORE trigger may silently ignore the row. Never index or
    // acknowledge an admitted message or attachment without its transcript.
    if (insert.changes !== 1 && (full as { clientNonce?: string }).clientNonce != null) {
      throw new Error('Prompt transcript row was not written');
    }
    if (!(full as { streaming?: boolean }).streaming) {
      self.search.indexTranscriptEntry(agentId, full, epoch);
    }
    return full;
  });
  return tx();
}

export function updateTranscriptEntry(self: TranscriptStore, agentId: string, entry: TolerantTranscriptEntry, opts?: { skipSearchIndex?: boolean; knownSeq?: number; knownTimestampMs?: number }): TolerantTranscriptEntry {
  const id = String(entry.id);
  const existingRow = self.db
    .prepare('SELECT seq, timestamp_ms, topic_epoch FROM transcript_entries WHERE agent_id = ? AND id = ?')
    .get(agentId, id) as { seq?: number; timestamp_ms?: number; topic_epoch?: number } | undefined;
  const seq = typeof entry.seq === 'number' ? entry.seq : opts?.knownSeq ?? existingRow?.seq ?? self.nextSeq(agentId);
  const ts = typeof entry.timestampMs === 'number' ? entry.timestampMs : opts?.knownTimestampMs ?? existingRow?.timestamp_ms ?? Date.now();
  const epoch =
    typeof existingRow?.topic_epoch === 'number'
      ? existingRow.topic_epoch
      : typeof (entry as { topicEpoch?: unknown }).topicEpoch === 'number'
        ? Math.max(0, Math.floor((entry as { topicEpoch: number }).topicEpoch))
        : getCurrentTopicEpoch(self, agentId);
  const full = (
    epoch > 0 || entry.kind === 'topic-divider' || typeof (entry as { topicEpoch?: unknown }).topicEpoch === 'number'
      ? { ...entry, id, seq, timestampMs: ts, topicEpoch: epoch }
      : { ...entry, id, seq, timestampMs: ts }
  ) as TolerantTranscriptEntry;
  self.db
    .prepare(
      `INSERT INTO transcript_entries
         (id, agent_id, seq, kind, timestamp_ms, branched, topic_epoch, client_nonce, batch_id, request_id, reply_to, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, id) DO UPDATE SET
         kind = excluded.kind,
         branched = excluded.branched,
         payload_json = excluded.payload_json`,
    )
    .run(
      id,
      agentId,
      seq,
      full.kind,
      ts,
      (full as { branched?: boolean }).branched ? 1 : 0,
      epoch,
      (full as { clientNonce?: string }).clientNonce ?? null,
      (full as { batchId?: string }).batchId ?? null,
      (full as { requestId?: string }).requestId ?? null,
      (full as { replyTo?: string }).replyTo ?? null,
      JSON.stringify(full),
    );
  if (!opts?.skipSearchIndex && !(full as { streaming?: boolean }).streaming) {
    self.search.indexTranscriptEntry(agentId, full, epoch);
  }
  return full;
}

export function getTranscriptEntry(self: TranscriptStore, agentId: string, entryId: string): TolerantTranscriptEntry | null {
  const r = self.db
    .prepare('SELECT payload_json FROM transcript_entries WHERE agent_id = ? AND id = ?')
    .get(agentId, entryId) as { payload_json: string } | undefined;
  return r ? safeJsonParse<TolerantTranscriptEntry | null>(r.payload_json, null) : null;
}

export function getTranscriptTail(self: TranscriptStore, agentId: string, beforeSeq?: number, limit = 500): { entries: TolerantTranscriptEntry[]; nextBeforeSeq?: number } {
  const capped = Math.max(1, Math.min(5000, limit));
  const rows =
    beforeSeq !== undefined
      ? (self.db
          .prepare(
            "SELECT seq, payload_json FROM transcript_entries WHERE agent_id = ? AND seq < ? AND kind NOT IN ('reasoning', 'thinking', 'runtime-context') ORDER BY seq DESC LIMIT ?",
          )
          .all(agentId, beforeSeq, capped + 1) as { seq: number; payload_json: string }[])
      : (self.db
          .prepare(
            "SELECT seq, payload_json FROM transcript_entries WHERE agent_id = ? AND kind NOT IN ('reasoning', 'thinking', 'runtime-context') ORDER BY seq DESC LIMIT ?",
          )
          .all(agentId, capped + 1) as { seq: number; payload_json: string }[]);

  const hasMore = rows.length > capped;
  const sliced = hasMore ? rows.slice(0, capped) : rows;
  sliced.reverse(); // ascending by seq
  const entries = sliced.map((r) => sanitizeTranscriptEntryForRead(JSON.parse(r.payload_json) as TolerantTranscriptEntry));
  const nextBeforeSeq = hasMore && entries.length > 0 ? entries[0]!.seq : undefined;
  return nextBeforeSeq !== undefined ? { entries, nextBeforeSeq } : { entries };
}

export function hasVisibleConversationEntries(self: TranscriptStore, agentId: string): boolean {
  const row = self.db
    .prepare(
      `SELECT 1 AS hit FROM transcript_entries
       WHERE agent_id = ?
         AND kind NOT IN ('reasoning', 'thinking', 'runtime-context', 'topic-divider')
         AND ${EXCLUDE_INTERNAL_PEER_SQL}
       LIMIT 1`,
    )
    .get(agentId) as { hit: number } | undefined;
  return Boolean(row);
}

export function getCurrentTopicTail(self: TranscriptStore, agentId: string, limit = 40): TolerantTranscriptEntry[] {
  const capped = Math.max(1, Math.min(500, limit));
  const currentEpoch = getCurrentTopicEpoch(self, agentId);
  const rows = self.db
    .prepare(
      `SELECT payload_json FROM transcript_entries
       WHERE agent_id = ? AND topic_epoch = ? AND kind NOT IN ('reasoning', 'thinking', 'runtime-context', 'topic-divider')
       ORDER BY seq DESC LIMIT ?`,
    )
    .all(agentId, currentEpoch, capped) as Array<{ payload_json: string }>;
  rows.reverse();
  return rows.map((r) => sanitizeTranscriptEntryForRead(JSON.parse(r.payload_json) as TolerantTranscriptEntry));
}

export function getActiveChatMessagesTail(self: TranscriptStore, agentId: string, limit = 20): TolerantTranscriptEntry[] {
  const capped = Math.max(1, Math.min(500, limit));
  const currentEpoch = getCurrentTopicEpoch(self, agentId);
  const rows = self.db
    .prepare(
      `SELECT payload_json FROM transcript_entries WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND kind IN ('message', 'send-message') AND ${EXCLUDE_INTERNAL_PEER_SQL} ORDER BY seq DESC LIMIT ?`,
    )
    .all(agentId, currentEpoch, capped) as Array<{ payload_json: string }>;
  rows.reverse();
  return rows.map((r) => sanitizeTranscriptEntryForRead(JSON.parse(r.payload_json) as TolerantTranscriptEntry));
}

export function getPromptBaseline(self: TranscriptStore, cacheKey: string): {
    cacheKey: string;
    agentId: string;
    staticDigest: string;
    pinnedSystemPrompt: string;
    initialRuntimeDigest: string;
    initialRuntimeSectionsJson: string | null;
    lastRuntimeSectionsJson: string;
    lastRuntimeDigest: string;
    updatedAtMs: number;
  } | null {
  const r = self.db
    .prepare('SELECT * FROM prompt_baselines WHERE cache_key = ?')
    .get(cacheKey) as Record<string, unknown> | undefined;
  if (!r) return null;
  return {
    cacheKey: String(r.cache_key),
    agentId: String(r.agent_id),
    staticDigest: String(r.static_digest),
    pinnedSystemPrompt: String(r.pinned_system_prompt),
    initialRuntimeDigest: String(r.initial_runtime_digest),
    initialRuntimeSectionsJson:
      r.initial_runtime_sections_json !== null && r.initial_runtime_sections_json !== undefined
        ? String(r.initial_runtime_sections_json)
        : null,
    lastRuntimeSectionsJson: String(r.last_runtime_sections_json),
    lastRuntimeDigest: String(r.last_runtime_digest),
    updatedAtMs: Number(r.updated_at_ms ?? 0),
  };
}

export function upsertPromptBaseline(self: TranscriptStore, row: {
    cacheKey: string;
    agentId: string;
    staticDigest: string;
    pinnedSystemPrompt: string;
    initialRuntimeDigest: string;
    initialRuntimeSectionsJson?: string | null;
    lastRuntimeSectionsJson: string;
    lastRuntimeDigest: string;
    updatedAtMs?: number;
  }): void {
  self.db
    .prepare(
      `INSERT INTO prompt_baselines (
         cache_key, agent_id, static_digest, pinned_system_prompt,
         initial_runtime_digest, initial_runtime_sections_json, last_runtime_sections_json, last_runtime_digest, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         agent_id = excluded.agent_id,
         static_digest = excluded.static_digest,
         pinned_system_prompt = excluded.pinned_system_prompt,
         initial_runtime_digest = excluded.initial_runtime_digest,
         initial_runtime_sections_json = CASE
           WHEN prompt_baselines.static_digest = excluded.static_digest
             AND prompt_baselines.initial_runtime_digest = excluded.initial_runtime_digest
             AND prompt_baselines.initial_runtime_sections_json IS NOT NULL
           THEN prompt_baselines.initial_runtime_sections_json
           ELSE COALESCE(excluded.initial_runtime_sections_json, prompt_baselines.initial_runtime_sections_json)
         END,
         last_runtime_sections_json = excluded.last_runtime_sections_json,
         last_runtime_digest = excluded.last_runtime_digest,
         updated_at_ms = excluded.updated_at_ms`,
    )
    .run(
      row.cacheKey,
      row.agentId,
      row.staticDigest,
      row.pinnedSystemPrompt,
      row.initialRuntimeDigest,
      row.initialRuntimeSectionsJson ?? null,
      row.lastRuntimeSectionsJson,
      row.lastRuntimeDigest,
      row.updatedAtMs ?? Date.now(),
    );
}

export function clearPromptBaselines(self: TranscriptStore, agentId: string, opts?: { changedOnly?: boolean }): void {
  const filter = opts?.changedOnly ? ' AND initial_runtime_digest <> last_runtime_digest' : '';
  self.db.prepare('DELETE FROM prompt_baselines WHERE agent_id = ?' + filter).run(agentId);
}

export function clearPromptBaselinesForUser(self: TranscriptStore, userId: string): void {
  try {
    self.db
      .prepare('DELETE FROM prompt_baselines WHERE agent_id IN (SELECT id FROM agents WHERE owner_user_id = ?)')
      .run(userId);
  } catch {
    // non-fatal
  }
}

export function getLatestActiveCompaction(
  self: TranscriptStore,
  agentId: string,
): {
  seq: number;
  id: string;
  summary: string;
  anchoredSummary?: AnchoredCompactionSummary;
  compactedThroughSeq?: number;
  inlineSummary?: boolean;
  timestampMs?: number;
} | null {
  const currentEpoch = getCurrentTopicEpoch(self, agentId);
  const row = self.db
    .prepare(
      "SELECT seq, id, timestamp_ms, payload_json FROM transcript_entries WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND kind = 'context-compaction' ORDER BY seq DESC LIMIT 1",
    )
    .get(agentId, currentEpoch) as { seq: number; id: string; timestamp_ms: number; payload_json: string } | undefined;
  if (!row) return null;
  const parsed = safeJsonParse<Record<string, unknown>>(row.payload_json, {});
  const anchoredSummary = parseStoredAnchoredSummary(parsed.anchoredSummary);
  const rawSummary = typeof parsed.summary === 'string' ? parsed.summary : '';
  const summary = rawSummary || (anchoredSummary ? renderAnchoredSummary(anchoredSummary) : '');
  const compactedThroughSeq =
    typeof parsed.compactedThroughSeq === 'number' && Number.isFinite(parsed.compactedThroughSeq)
      ? parsed.compactedThroughSeq
      : undefined;
  return {
    seq: row.seq,
    id: row.id,
    summary,
    ...(anchoredSummary ? { anchoredSummary } : {}),
    ...(parsed.inlineSummary === true ? { inlineSummary: true } : {}),
    ...(compactedThroughSeq !== undefined ? { compactedThroughSeq } : {}),
    timestampMs: row.timestamp_ms,
  };
}

export interface ActiveTranscriptOptions {
  windowStride?: number;
  excludeTurnMarkers?: boolean;
  onWindowStepped?: () => void;
}

export function getActiveTranscriptAfterSeq(self: TranscriptStore, agentId: string, afterSeq: number, limit = 200, opts?: ActiveTranscriptOptions): TolerantTranscriptEntry[] {
  const capped = Math.max(1, Math.min(5000, limit));
  const currentEpoch = getCurrentTopicEpoch(self, agentId);
  const kindFilter = opts?.excludeTurnMarkers
    ? "kind NOT IN ('reasoning', 'thinking', 'context-compaction', 'topic-divider', 'turn-started', 'turn-ended')"
    : "kind NOT IN ('reasoning', 'thinking', 'context-compaction', 'topic-divider')";
  let keepCount = capped;
  const rawStride = opts?.windowStride;
  if (typeof rawStride === 'number' && Number.isFinite(rawStride) && rawStride >= 1 && rawStride < capped) {
    const stride = Math.max(1, Math.min(capped - 1, Math.floor(rawStride)));
    const countRow = self.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM transcript_entries WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND seq > ? AND ${kindFilter} AND ${EXCLUDE_INTERNAL_PEER_SQL}`,
      )
      .get(agentId, currentEpoch, afterSeq) as { cnt: number } | undefined;
    const total = countRow?.cnt ?? 0;
    const dropCount = total > capped ? Math.ceil((total - capped) / stride) * stride : 0;
    if (dropCount > 0) opts?.onWindowStepped?.();
    keepCount = Math.max(1, total - dropCount);
  }
  const rows = self.db
    .prepare(
      `SELECT seq, payload_json FROM transcript_entries WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND seq > ? AND ${kindFilter} AND ${EXCLUDE_INTERNAL_PEER_SQL} ORDER BY seq DESC LIMIT ?`,
    )
    .all(agentId, currentEpoch, afterSeq, keepCount) as { seq: number; payload_json: string }[];
  rows.reverse();
  return rows.map((r) => JSON.parse(r.payload_json) as TolerantTranscriptEntry);
}

export function getTranscriptWindowForDisplay(self: TranscriptStore, agentId: string, beforeSeq?: number, limit = 80): { entries: TolerantTranscriptEntry[]; nextBeforeSeq?: number } {
  const capped = Math.max(1, Math.min(500, limit));
  const hasBefore = beforeSeq !== undefined;
  const msgChannelSql =
    "CASE WHEN json_valid(payload_json) THEN COALESCE(json_extract(payload_json, '$.channel'), '') ELSE '' END";
  const msgRoleSql =
    "CASE WHEN json_valid(payload_json) THEN COALESCE(json_extract(payload_json, '$.role'), '') ELSE '' END";
  const smTypeSql =
    "CASE WHEN json_valid(payload_json) THEN COALESCE(json_extract(payload_json, '$.message.type'), '') ELSE '' END";
  const smChannelSql =
    "CASE WHEN json_valid(payload_json) THEN COALESCE(json_extract(payload_json, '$.message.channel'), json_extract(payload_json, '$.channel'), '') ELSE '' END";
  const isOffChatExpr = (chExpr: string) =>
    `(${chExpr} = 'voice' OR ${chExpr} LIKE 'voice:%' OR ${chExpr} LIKE 'meeting:%' OR ${chExpr} LIKE 'meeting-request:%')`;
  const visWhere =
    "(kind NOT IN ('reasoning', 'thinking', 'runtime-context', 'tool-call', 'tool-result', 'turn-started', 'turn-ended', 'request-id', 'status', 'memory-extraction', 'introduction-pending', 'runner-event', 'tool-progress') " +
    `AND NOT (kind = 'message' AND (${msgRoleSql} = 'system' OR ${isOffChatExpr(msgChannelSql)})) ` +
    `AND NOT (kind = 'send-message' AND ${smTypeSql} <> 'voice-call-receipt' AND ${isOffChatExpr(smChannelSql)})) ` +
    "OR (kind = 'turn-ended' AND payload_json LIKE '%\"status\":\"error\"%') " +
    "OR (kind = 'tool-result' AND (payload_json LIKE '%screenshotUrl%' OR payload_json LIKE '%imageUrl%' OR payload_json LIKE '%screenshotPath%'))";

  const visibleSeqRows = hasBefore
    ? (self.db
        .prepare(
          `SELECT seq FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND seq < ? AND (${visWhere}) ORDER BY seq DESC LIMIT ?`,
        )
        .all(agentId, beforeSeq, capped + 1) as { seq: number }[])
    : (self.db
        .prepare(
          `SELECT seq FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND (${visWhere}) ORDER BY seq DESC LIMIT ?`,
        )
        .all(agentId, capped + 1) as { seq: number }[]);

  if (visibleSeqRows.length === 0) {
    if (hasBefore) {
      return { entries: [] };
    }
    const tail = self.getTranscriptTail(agentId, beforeSeq, Math.min(40, capped));
    const nonBranched = tail.entries.filter((e) => !(e as { branched?: boolean }).branched);
    if (nonBranched.length === 0) {
      return { entries: [] };
    }
    return tail.nextBeforeSeq !== undefined && nonBranched.length === tail.entries.length
      ? { entries: nonBranched, nextBeforeSeq: tail.nextBeforeSeq }
      : { entries: nonBranched };
  }

  const hasMore = visibleSeqRows.length > capped;
  const keptRows = hasMore ? visibleSeqRows.slice(0, capped) : visibleSeqRows;
  const minVisibleSeq = keptRows[keptRows.length - 1]!.seq;
  const nextBeforeSeq = hasMore ? minVisibleSeq : undefined;

  const rangeRows = hasBefore
    ? (self.db
        .prepare(
          "SELECT seq, kind, payload_json FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND seq >= ? AND seq < ? AND kind NOT IN ('reasoning', 'thinking', 'runtime-context') ORDER BY seq ASC",
        )
        .all(agentId, minVisibleSeq, beforeSeq) as { seq: number; kind: string; payload_json: string }[])
    : (self.db
        .prepare(
          "SELECT seq, kind, payload_json FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND seq >= ? AND kind NOT IN ('reasoning', 'thinking', 'runtime-context') ORDER BY seq ASC",
        )
        .all(agentId, minVisibleSeq) as { seq: number; kind: string; payload_json: string }[]);

  // Keep latest turn's turn-started / turn-ended when loading newest window so active/error indicators stay accurate.
  let latestTurnRowSeq: number | null = null;
  if (!hasBefore) {
    for (let i = rangeRows.length - 1; i >= 0; i -= 1) {
      if (rangeRows[i]!.kind === 'turn-started' || rangeRows[i]!.kind === 'turn-ended') {
        latestTurnRowSeq = rangeRows[i]!.seq;
        break;
      }
    }
  }

  // Collect screenshot-bearing tool-results (and their paired tool-calls) + up to newest 16 tool rows on initial window.
  const includeToolSeqs = new Set<number>();
  const screenshotCallIds = new Set<string>();
  const toolRows: { seq: number; kind: string; payload_json: string }[] = [];
  for (const r of rangeRows) {
    if (r.kind === 'tool-call' || r.kind === 'tool-result') {
      toolRows.push(r);
      if (
        r.kind === 'tool-result' &&
        (r.payload_json.includes('screenshotUrl') ||
          r.payload_json.includes('imageUrl') ||
          r.payload_json.includes('screenshotPath'))
      ) {
        includeToolSeqs.add(r.seq);
        const parsed = safeJsonParse<Record<string, unknown> | null>(r.payload_json, null);
        const callId =
          typeof parsed?.toolCallId === 'string'
            ? parsed.toolCallId
            : typeof parsed?.callId === 'string'
              ? parsed.callId
              : '';
        if (callId) screenshotCallIds.add(callId);
      }
    }
  }
  if (screenshotCallIds.size > 0) {
    for (const r of toolRows) {
      if (r.kind !== 'tool-call') continue;
      const parsed = safeJsonParse<Record<string, unknown> | null>(r.payload_json, null);
      const callId =
        typeof parsed?.toolCallId === 'string'
          ? parsed.toolCallId
          : typeof parsed?.callId === 'string'
            ? parsed.callId
            : '';
      if (callId && screenshotCallIds.has(callId)) includeToolSeqs.add(r.seq);
    }
  }
  if (!hasBefore) {
    const start = Math.max(0, toolRows.length - 16);
    for (let i = start; i < toolRows.length; i += 1) {
      includeToolSeqs.add(toolRows[i]!.seq);
    }
  }

  const hiddenWireKinds = new Set([
    'request-id',
    'status',
    'memory-extraction',
    'introduction-pending',
    'runner-event',
    'tool-progress',
  ]);
  const entries: TolerantTranscriptEntry[] = [];
  for (const r of rangeRows) {
    if (hiddenWireKinds.has(r.kind)) continue;
    if (r.kind === 'tool-call' || r.kind === 'tool-result') {
      if (!includeToolSeqs.has(r.seq)) continue;
    } else if (r.kind === 'turn-started') {
      if (r.seq !== latestTurnRowSeq) continue;
    } else if (r.kind === 'turn-ended') {
      const isErr = r.payload_json.includes('"status":"error"');
      if (!isErr && r.seq !== latestTurnRowSeq) continue;
    }
    const parsed = safeJsonParse<TolerantTranscriptEntry | null>(r.payload_json, null);
    if (!parsed) continue;
    if (parsed.kind === 'message') {
      const msg = parsed as { role?: unknown; channel?: unknown };
      if (msg.role === 'system' || isOffChatChannel(msg.channel)) continue;
    } else if (parsed.kind === 'send-message') {
      const sm = parsed as { channel?: unknown; message?: { type?: unknown; channel?: unknown } };
      if (sm.message?.type !== 'voice-call-receipt' && isOffChatChannel(sm.message?.channel ?? sm.channel)) {
        continue;
      }
    }
    entries.push(sanitizeTranscriptEntryForRead(parsed));
  }

  return nextBeforeSeq !== undefined ? { entries, nextBeforeSeq } : { entries };
}

export const MAX_EXCHANGE_SCAN_ROWS = 25_000;

export function getAgentExchange(self: TranscriptStore, agentId: string, peerAgentId: string, limit = 100): TolerantTranscriptEntry[] {
  const capped = Math.max(1, Math.min(500, Math.floor(limit)));
  const batchSize = Math.min(1000, Math.max(capped * 4, 200));
  const canFilterSubstring = peerAgentId.length > 0 && !/["\\\u0000-\u001f]/.test(peerAgentId);
  const firstStmt = self.db.prepare(
    `SELECT seq, payload_json FROM transcript_entries
     WHERE agent_id = ? AND branched = 0
       AND kind IN ('message', 'agent-message', 'send-message')
     ORDER BY seq DESC LIMIT ?`,
  );
  const nextStmt = self.db.prepare(
    `SELECT seq, payload_json FROM transcript_entries
     WHERE agent_id = ? AND branched = 0
       AND kind IN ('message', 'agent-message', 'send-message')
       AND seq < ?
     ORDER BY seq DESC LIMIT ?`,
  );
  const matches: TolerantTranscriptEntry[] = [];
  let beforeSeq: number | undefined;
  let scannedRows = 0;
  while (matches.length < capped && scannedRows < MAX_EXCHANGE_SCAN_ROWS) {
    const remainingBudget = MAX_EXCHANGE_SCAN_ROWS - scannedRows;
    const fetchLimit = Math.min(batchSize, remainingBudget);
    const rows = (
      beforeSeq === undefined
        ? firstStmt.all(agentId, fetchLimit)
        : nextStmt.all(agentId, beforeSeq, fetchLimit)
    ) as { seq: number; payload_json: string }[];
    if (rows.length === 0) break;
    scannedRows += rows.length;
    for (const r of rows) {
      beforeSeq = r.seq;
      if (canFilterSubstring && !r.payload_json.includes(peerAgentId)) continue;
      const entry = safeJsonParse<TolerantTranscriptEntry | null>(r.payload_json, null);
      if (!entry) continue;
      const fromId = (entry as { fromAgent?: { id?: string } }).fromAgent?.id;
      const toId = (entry as { toAgent?: { id?: string } }).toAgent?.id;
      if (fromId === peerAgentId || toId === peerAgentId) {
        matches.push(entry);
        if (matches.length >= capped) break;
      }
    }
    if (rows.length < fetchLimit) break;
  }
  matches.reverse();
  return matches;
}

export function deleteTranscriptEntries(self: TranscriptStore, agentId: string, ids: string[]): string[] {
  const deleted: string[] = [];
  const tx = self.db.transaction(() => {
    const del = self.db.prepare('DELETE FROM transcript_entries WHERE agent_id = ? AND id = ?');
    for (const id of ids) {
      const res = del.run(agentId, id);
      if (res.changes > 0) deleted.push(id);
    }
  });
  tx();
  for (const id of deleted) {
    try {
      self.search.removeTranscriptEntry(agentId, id);
    } catch {
      // non-fatal search index cleanup
    }
  }
  return deleted;
}

export function countTranscriptEntries(self: TranscriptStore, agentId: string): number {
  const row = self.db
    .prepare('SELECT COUNT(*) AS c FROM transcript_entries WHERE agent_id = ?')
    .get(agentId) as { c: number };
  return row.c;
}

export function markBranchedAfter(self: TranscriptStore, agentId: string, toEntryId: string): boolean {
  return self.markBranchedAfterReturningIds(agentId, toEntryId).ok;
}

export function markBranchedAfterReturningIds(self: TranscriptStore, agentId: string, toEntryId: string): { ok: boolean; branchedIds: string[] } {
  const target = self.getTranscriptEntry(agentId, toEntryId);
  if (!target || typeof target.seq !== 'number') return { ok: false, branchedIds: [] };
  const branchedIds = self.markBranchedFromSeq(agentId, target.seq + 1);
  return { ok: true, branchedIds };
}

export function markBranchedFromSeq(self: TranscriptStore, agentId: string, minSeq: number, compactionBoundarySeq?: number): string[] {
  const compactionBoundary = compactionBoundarySeq ?? minSeq;
  const rows = self.db
    .prepare(
      'SELECT id, kind, payload_json FROM transcript_entries WHERE agent_id = ? AND seq >= ? AND branched = 0 ORDER BY seq ASC',
    )
    .all(agentId, minSeq) as { id: string; kind: string; payload_json: string }[];
  const ids: string[] = [];
  const tx = self.db.transaction(() => {
    const upd = self.db.prepare(
      'UPDATE transcript_entries SET branched = 1, payload_json = ? WHERE agent_id = ? AND id = ?',
    );
    for (const r of rows) {
      const obj = JSON.parse(r.payload_json) as Record<string, unknown>;
      if (r.kind === 'context-compaction') {
        const compactedThroughSeq = obj.compactedThroughSeq;
        // A compaction checkpoint whose compacted range lies strictly before the compaction
        // boundary contains no discarded history and must stay active instead of being voided.
        // The boundary defaults to minSeq; editMessage passes the edited message's own seq so a
        // checkpoint that compacted that (now-modified) message is still branched.
        if (
          typeof compactedThroughSeq === 'number' &&
          Number.isFinite(compactedThroughSeq) &&
          compactedThroughSeq < compactionBoundary
        ) {
          continue;
        }
      }
      obj.branched = true;
      upd.run(JSON.stringify(obj), agentId, r.id);
      ids.push(r.id);
    }
  });
  tx();
  for (const id of ids) {
    try {
      self.search.removeTranscriptEntry(agentId, id);
    } catch {
      // non-fatal search index cleanup
    }
  }
  return ids;
}

export function restoreCompactionArchivedEntries(self: TranscriptStore): CompactionArchiveRestoreReport {
  const report: CompactionArchiveRestoreReport = {
    examinedAgents: 0,
    restoredEntries: 0,
    keptSupersededEntries: 0,
    ambiguousAgents: [],
  };
  const agentIds = (
    self.db
      .prepare("SELECT DISTINCT agent_id FROM transcript_entries WHERE kind = 'context-compaction'")
      .all() as { agent_id: string }[]
  ).map((r) => r.agent_id);
  const archivedByCheckpoints = self.db.prepare(
    `SELECT COALESCE(SUM(CAST(json_extract(payload_json, '$.compactedCount') AS INTEGER)), 0) AS archived
     FROM transcript_entries
     WHERE agent_id = ? AND kind = 'context-compaction'
       AND branched = 0
       AND json_type(payload_json, '$.compactedCount') = 'integer'
       AND json_extract(payload_json, '$.compactedThroughSeq') <= ?`,
  );
  const hiddenUpTo = self.db.prepare(
    "SELECT seq, id, payload_json FROM transcript_entries WHERE agent_id = ? AND branched = 1 AND kind != 'runtime-context' AND seq <= ? ORDER BY seq ASC",
  );
  const unbranch = self.db.prepare(
    'UPDATE transcript_entries SET branched = 0, payload_json = ? WHERE agent_id = ? AND id = ?',
  );

  for (const agentId of agentIds) {
    // A checkpoint without `compactedThroughSeq` (manual compaction) never hid anything.
    const boundary = self.getLatestActiveCompaction(agentId)?.compactedThroughSeq;
    if (typeof boundary !== 'number') continue;
    const hidden = hiddenUpTo.all(agentId, boundary) as { seq: number; id: string; payload_json: string }[];
    if (hidden.length === 0) continue;
    report.examinedAgents += 1;

    const superseded = supersededTranscriptSeqRanges(self, agentId);
    const provablySuperseded = hidden.filter((r) =>
      superseded.some(([from, to]) => r.seq >= from && r.seq < to),
    );
    const archived = (archivedByCheckpoints.get(agentId, boundary) as { archived: number }).archived;
    const unexplained = hidden.length - provablySuperseded.length - archived;
    if (unexplained > 0) {
      report.ambiguousAgents.push(agentId);
      continue;
    }

    const provablySupersededSeqs = new Set<number>(provablySuperseded.map((r) => r.seq));
    const restored: TolerantTranscriptEntry[] = [];
    self.db.transaction(() => {
      for (const row of hidden) {
        if (provablySupersededSeqs.has(row.seq)) continue;
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        } catch {
          continue;
        }
        delete payload.branched;
        unbranch.run(JSON.stringify(payload), agentId, row.id);
        restored.push({ ...payload, id: row.id, seq: row.seq } as TolerantTranscriptEntry);
      }
    })();
    for (const entry of restored) {
      try {
        self.search.indexTranscriptEntry(agentId, entry);
      } catch {
        // non-fatal search index rebuild
      }
    }
    report.restoredEntries += restored.length;
    report.keptSupersededEntries += provablySuperseded.length;
  }
  return report;
}

function supersededTranscriptSeqRanges(self: TranscriptStore, agentId: string): Array<[number, number]> {
  type RowMeta = {
    seq: number;
    isUser: boolean;
    isTurnStarted: boolean;
    batchId?: unknown;
    clientNonce?: unknown;
    editedAtMs?: number;
    timestampMs?: number;
  };
  const rows: RowMeta[] = [];
  const byId = new Map<string, number>();
  const firstReplacementIdx = new Map<string, number>();
  const editedIndices: number[] = [];

  const stmt = self.db.prepare('SELECT seq, payload_json FROM transcript_entries WHERE agent_id = ? ORDER BY seq ASC');
  for (const r of stmt.iterate(agentId) as IterableIterator<{ seq: number; payload_json: string }>) {
    let p: Record<string, unknown>;
    try {
      const parsed = JSON.parse(r.payload_json);
      if (!parsed || typeof parsed !== 'object') continue;
      p = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const isUser = (p.kind === 'message' && p.role === 'user') || p.kind === 'user-attachment';
    const isTurnStarted = p.kind === 'turn-started';
    const timestampMs = typeof p.timestampMs === 'number' ? p.timestampMs : undefined;
    const editedAtMs = isUser && typeof p.editedAtMs === 'number' ? p.editedAtMs : undefined;
    const meta: RowMeta = {
      seq: r.seq,
      isUser,
      isTurnStarted,
      ...(isUser && p.batchId ? { batchId: p.batchId } : {}),
      ...(isUser && p.clientNonce ? { clientNonce: p.clientNonce } : {}),
      ...(editedAtMs !== undefined ? { editedAtMs } : {}),
      ...(timestampMs !== undefined ? { timestampMs } : {}),
    };
    const idx = rows.length;
    rows.push(meta);

    if (typeof p.id === 'string') {
      byId.set(p.id, idx);
    }
    if (typeof p.regeneratedFromEntryId === 'string' && !firstReplacementIdx.has(p.regeneratedFromEntryId)) {
      firstReplacementIdx.set(p.regeneratedFromEntryId, idx);
    }
    if (editedAtMs !== undefined) {
      editedIndices.push(idx);
    }
  }

  if (rows.length === 0) return [];

  // An edit or regeneration cuts after the whole batch of user entries that share its batch id
  // or client nonce, exactly as `editMessage` and `regenerateMessage` do.
  const batchEndIndex = (index: number): number => {
    const first = rows[index]!;
    for (let j = index + 1; j < rows.length; j += 1) {
      const next = rows[j]!;
      const sameBatch =
        next.isUser &&
        ((Boolean(first.batchId) && next.batchId === first.batchId) ||
          (Boolean(first.clientNonce) && next.clientNonce === first.clientNonce));
      if (!sameBatch) return j - 1;
    }
    return rows.length - 1;
  };
  const userEntryIdxBefore = (beforeIndex: number): number | undefined => {
    for (let j = beforeIndex - 1; j >= 0; j -= 1) {
      if (rows[j]!.isUser) return j;
    }
    return undefined;
  };

  const ranges: Array<[number, number]> = [];
  // Regeneration cuts after the user batch and stamps the replacement with `regeneratedFromEntryId`.
  for (const [originId, replacementIdx] of firstReplacementIdx) {
    const originIdx = byId.get(originId);
    if (originIdx === undefined) continue;
    const origin = rows[originIdx]!;
    const questionIdx = origin.isUser ? originIdx : userEntryIdxBefore(originIdx);
    const from = questionIdx !== undefined ? rows[batchEndIndex(questionIdx)]!.seq + 1 : origin.seq;
    // The replacement turn opens with its own `turn-started` marker, which is not superseded.
    const before = replacementIdx > 0 ? rows[replacementIdx - 1] : undefined;
    const replacementSeq = rows[replacementIdx]!.seq;
    const to = before?.isTurnStarted ? before.seq : replacementSeq;
    if (from < to) ranges.push([from, to]);
  }
  // An edit with rerun leaves no mark on the new turn. It is recognisable because the turn starts
  // at once without a new user entry: the first `turn-started` after the edited batch began right
  // at the edit, and nothing was written after the edit before it. An edit without rerun starts
  // no turn, and a later user message is itself written before its `turn-started`.
  for (const i of editedIndices) {
    const edited = rows[i]!;
    const editedAt = edited.editedAtMs!;
    const endIdx = batchEndIndex(i);
    const from = rows[endIdx]!.seq + 1;
    for (let m = endIdx + 1; m < rows.length; m += 1) {
      const r = rows[m]!;
      if (r.seq < from) continue;
      if (
        r.isTurnStarted &&
        r.timestampMs !== undefined &&
        r.timestampMs >= editedAt &&
        r.timestampMs - editedAt <= 10_000
      ) {
        if (from < r.seq) ranges.push([from, r.seq]);
        break;
      }
      if (r.timestampMs !== undefined && r.timestampMs > editedAt) {
        break;
      }
    }
  }

  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  return merged;
}

export function expirePendingApprovalsForEntries(self: TranscriptStore, agentId: string, entryIds: string[]): number {
  if (entryIds.length === 0) return 0;
  const now = Date.now();
  let changed = 0;
  const stmt = self.db.prepare(
    "UPDATE approvals SET status = 'expired', resolved_at_ms = ? WHERE agent_id = ? AND entry_id = ? AND status = 'pending'",
  );
  const tx = self.db.transaction(() => {
    for (const eid of entryIds) {
      changed += stmt.run(now, agentId, eid).changes;
    }
  });
  tx();
  return changed;
}

export function recomputeLastActivityAt(self: TranscriptStore, agentId: string): AgentRecord | null {
  const rec = self.getAgentRecord(agentId);
  if (!rec) return null;
  const tail = self.getTranscriptTail(agentId, undefined, 200).entries;
  const chatEntries = tail.filter(isChatEntry);
  const newest = chatEntries.length > 0 ? chatEntries[chatEntries.length - 1]! : null;
  const nextActivity = newest && typeof newest.timestampMs === 'number' ? newest.timestampMs : rec.createdAtMs;
  return self.updateAgentFields(agentId, { lastActivityAtMs: nextActivity });
}

export function searchTranscriptEntries(self: TranscriptStore, params: {
    agents: AgentRecord[];
    query: string;
    limit: number;
    cursorOffset: number;
    beforeSeq?: number;
    singleAgentId?: string;
    perBotCap?: number;
    includeArchived?: boolean;
  }): { matches: SearchHitRow[]; nextCursor?: string; scannedUntilMs?: number; isComplete: boolean; nextBeforeSeq?: number } {
  const agentNamesById = new Map(params.agents.map((a) => [a.id, a.name]));
  return self.search.searchMessages({
    agentNamesById,
    query: params.query,
    limit: params.limit,
    cursorOffset: params.cursorOffset,
    beforeSeq: params.beforeSeq,
    singleAgentId: params.singleAgentId,
    perBotCap: params.perBotCap,
    includeArchived: params.includeArchived,
  });
}

export function searchMediaEntries(self: TranscriptStore, params: {
    allowedAgentIds: string[];
    query?: string;
    kinds?: Set<string> | null;
    limit: number;
    cursorOffset: number;
  }) {
  return self.search.searchMedia(params);
}

export function listCanvasAnnotations(self: TranscriptStore, canvasId: string): Array<{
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
  const rows = self.db
    .prepare('SELECT * FROM canvas_annotations WHERE canvas_id = ? ORDER BY created_at_ms ASC')
    .all(canvasId) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    canvasId: String(r.canvas_id),
    userId: String(r.user_id),
    xPct: Number(r.x_pct),
    yPct: Number(r.y_pct),
    selector: String(r.selector ?? ''),
    comment: String(r.comment ?? ''),
    status: r.status === 'resolved' ? 'resolved' : 'open',
    createdAtMs: Number(r.created_at_ms),
  }));
}

export function createCanvasAnnotation(self: TranscriptStore, input: {
    canvasId: string;
    userId: string;
    xPct: number;
    yPct: number;
    selector?: string;
    comment: string;
  }) {
  const id = `cann-${uuid().slice(0, 12)}`;
  const now = Date.now();
  const xPct = Math.max(0, Math.min(100, Number(input.xPct)));
  const yPct = Math.max(0, Math.min(100, Number(input.yPct)));
  const selector = String(input.selector ?? '').slice(0, 240);
  const comment = String(input.comment ?? '').trim().slice(0, 2000);
  self.db
    .prepare(
      `INSERT INTO canvas_annotations (id, canvas_id, user_id, x_pct, y_pct, selector, comment, status, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
    )
    .run(id, input.canvasId, input.userId, xPct, yPct, selector, comment, now);
  return {
    id,
    canvasId: input.canvasId,
    userId: input.userId,
    xPct,
    yPct,
    selector,
    comment,
    status: 'open' as const,
    createdAtMs: now,
  };
}

export function updateCanvasAnnotationStatus(self: TranscriptStore, canvasId: string, annotationId: string, status: 'open' | 'resolved') {
  const res = self.db
    .prepare('UPDATE canvas_annotations SET status = ? WHERE canvas_id = ? AND id = ?')
    .run(status, canvasId, annotationId);
  if (res.changes === 0) return null;
  const r = self.db
    .prepare('SELECT * FROM canvas_annotations WHERE canvas_id = ? AND id = ?')
    .get(canvasId, annotationId) as Record<string, unknown> | undefined;
  if (!r) return null;
  return {
    id: String(r.id),
    canvasId: String(r.canvas_id),
    userId: String(r.user_id),
    xPct: Number(r.x_pct),
    yPct: Number(r.y_pct),
    selector: String(r.selector ?? ''),
    comment: String(r.comment ?? ''),
    status: (r.status === 'resolved' ? 'resolved' : 'open') as 'open' | 'resolved',
    createdAtMs: Number(r.created_at_ms),
  };
}

export function deleteCanvasAnnotation(self: TranscriptStore, canvasId: string, annotationId: string): boolean {
  const res = self.db
    .prepare('DELETE FROM canvas_annotations WHERE canvas_id = ? AND id = ?')
    .run(canvasId, annotationId);
  return res.changes > 0;
}

export interface TurnMarkerRow {
  seq: number;
  kind: 'turn-started' | 'turn-ended';
  requestId?: string;
  steeredEntryIds?: string[];
  targetUserSeq?: number;
}

export function getTurnMarkersInRange(
  self: TranscriptStore,
  agentId: string,
  minSeq: number,
  maxSeq: number,
): TurnMarkerRow[] {
  const rows = self.db
    .prepare(
      `SELECT seq, kind, payload_json
       FROM transcript_entries
       WHERE agent_id = ? AND branched = 0 AND seq >= ? AND seq <= ? AND kind IN ('turn-started', 'turn-ended')
       ORDER BY seq ASC`,
    )
    .all(agentId, minSeq, maxSeq) as Array<{ seq: number; kind: 'turn-started' | 'turn-ended'; payload_json: string }>;
  return rows.map((r) => {
    const p = safeJsonParse<Record<string, unknown>>(r.payload_json, {});
    return {
      seq: r.seq,
      kind: r.kind,
      ...(typeof p.requestId === 'string' && p.requestId ? { requestId: p.requestId } : {}),
      ...(Array.isArray(p.steeredEntryIds)
        ? { steeredEntryIds: p.steeredEntryIds.filter((x): x is string => typeof x === 'string') }
        : {}),
      ...(typeof p.targetUserSeq === 'number' && p.targetUserSeq > 0 ? { targetUserSeq: p.targetUserSeq } : {}),
    };
  });
}

export interface ArchiveTranscriptTopicResult {
  archived: boolean;
  topicEpoch: number;
  previousEpoch: number;
  dividerEntry: TolerantTranscriptEntry | null;
  seedEntry: TolerantTranscriptEntry | null;
}

export function archiveTranscriptTopic(
  self: TranscriptStore,
  agentId: string,
  opts?: { carrySummaryText?: string | null; title?: string },
): ArchiveTranscriptTopicResult {
  const tx = self.db.transaction((): ArchiveTranscriptTopicResult => {
    const currentEpoch = getCurrentTopicEpoch(self, agentId);
    const hasCurrentEntries = Boolean(
      self.db
        .prepare(
          "SELECT 1 FROM transcript_entries WHERE agent_id = ? AND topic_epoch = ? AND kind <> 'topic-divider' LIMIT 1",
        )
        .get(agentId, currentEpoch),
    );
    const summaryText = typeof opts?.carrySummaryText === 'string' ? opts.carrySummaryText.trim() : '';
    if (!hasCurrentEntries && !summaryText) {
      return {
        archived: false,
        topicEpoch: currentEpoch,
        previousEpoch: currentEpoch,
        dividerEntry: null,
        seedEntry: null,
      };
    }

    const now = Date.now();
    const earliestRow = self.db
      .prepare('SELECT MIN(timestamp_ms) AS min_ts FROM transcript_entries WHERE agent_id = ? AND topic_epoch = ?')
      .get(agentId, currentEpoch) as { min_ts?: number | null } | undefined;
    const agentRec = self.getAgentRecord(agentId);
    const startedAtMs =
      typeof earliestRow?.min_ts === 'number' && earliestRow.min_ts > 0
        ? earliestRow.min_ts
        : agentRec?.createdAtMs ?? now;

    self.db
      .prepare(
        `INSERT INTO conversation_topics (agent_id, epoch, title, started_at_ms, archived_at_ms, summary_entry_id, carry_summary)
         VALUES (?, ?, ?, ?, ?, NULL, 0)
         ON CONFLICT(agent_id, epoch) DO UPDATE SET
           archived_at_ms = COALESCE(conversation_topics.archived_at_ms, excluded.archived_at_ms)`,
      )
      .run(agentId, currentEpoch, opts?.title?.trim() ?? '', startedAtMs, now);

    const nextEpoch = currentEpoch + 1;
    self.db.prepare('UPDATE agents SET current_topic_epoch = ? WHERE id = ?').run(nextEpoch, agentId);

    const dividerEntry = appendTranscriptEntry(self, agentId, {
      id: `topic-${uuid().slice(0, 12)}`,
      kind: 'topic-divider',
      epoch: nextEpoch,
      previousEpoch: currentEpoch,
      topicEpoch: nextEpoch,
      carrySummary: Boolean(summaryText),
      ...(summaryText ? { carriedSummaryPreview: summaryText.slice(0, 200) } : {}),
      ...(opts?.title?.trim() ? { title: opts.title.trim() } : {}),
      timestampMs: now,
    } as unknown as TolerantTranscriptEntry);

    let seedEntry: TolerantTranscriptEntry | null = null;
    if (summaryText) {
      seedEntry = appendTranscriptEntry(self, agentId, {
        id: `topic-seed-${uuid().slice(0, 12)}`,
        kind: 'runtime-context',
        topicSeed: true,
        previousEpoch: currentEpoch,
        topicEpoch: nextEpoch,
        content: `[Context carried over from previous topic]\n从旧话题带来的上下文：\n${summaryText}`,
        timestampMs: now + 1,
      } as unknown as TolerantTranscriptEntry);
    }

    self.db
      .prepare(
        `INSERT INTO conversation_topics (agent_id, epoch, title, started_at_ms, archived_at_ms, summary_entry_id, carry_summary)
         VALUES (?, ?, '', ?, NULL, ?, ?)
         ON CONFLICT(agent_id, epoch) DO UPDATE SET
           summary_entry_id = excluded.summary_entry_id,
           carry_summary = excluded.carry_summary`,
      )
      .run(agentId, nextEpoch, now, seedEntry?.id ?? null, seedEntry ? 1 : 0);

    return {
      archived: true,
      topicEpoch: nextEpoch,
      previousEpoch: currentEpoch,
      dividerEntry,
      seedEntry,
    };
  });
  return tx();
}

export function clearTranscript(self: TranscriptStore, agentId: string): void {
  self.db.transaction(() => {
    self.db.prepare('DELETE FROM transcript_entries WHERE agent_id = ?').run(agentId);
    self.db.prepare('DELETE FROM conversation_topics WHERE agent_id = ?').run(agentId);
    self.db.prepare('UPDATE agents SET current_topic_epoch = 0 WHERE id = ?').run(agentId);
    self.search.removeAgent(agentId);
    try {
      const escaped = agentId.replace(/[\\%_]/g, '\\$&');
      self.db
        .prepare(
          "UPDATE memory_extraction_cursors SET last_extracted_seq = 0, last_extracted_at_ms = 0, items_since_dream = 0, last_error = NULL, updated_at_ms = ? WHERE agent_id = ? OR agent_id LIKE ? ESCAPE '\\'",
        )
        .run(Date.now(), agentId, `${escaped}::%`);
    } catch {
      // non-fatal
    }
  })();
}
