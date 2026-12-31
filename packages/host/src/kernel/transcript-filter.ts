import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { INTERNAL_PEER_CHANNEL } from '../storage/db-helpers.js';
import type { ActiveTranscriptOptions } from '../storage/repos/transcript.js';

const MAX_ACTIVE_FETCH_LIMIT = 5000;
const PAGINATION_BATCH_SIZE = 2000;

export const EXCLUDE_INTERNAL_PEER_SQL = `(kind <> 'message' OR COALESCE(json_extract(payload_json, '$.channel'), '') <> '${INTERNAL_PEER_CHANNEL}')`;

export function isKickoffEntry(e: TolerantTranscriptEntry): boolean {
  return e.kind === 'send-message' && typeof e.id === 'string' && e.id.startsWith('kickoff-');
}

function isKickoffRow(kind: string, id: string): boolean {
  return kind === 'send-message' && id.startsWith('kickoff-');
}

function isProtectedFromContextExclusion(e: TolerantTranscriptEntry): boolean {
  if (e.kind === 'message') {
    return (e as { role?: string }).role === 'user';
  }
  if (e.kind === 'send-message') {
    return !isKickoffEntry(e);
  }
  return (
    e.kind === 'render-card' ||
    e.kind === 'user-attachment' ||
    e.kind === 'voice-call' ||
    e.kind === 'agent-message' ||
    e.kind === 'approval' ||
    e.kind === 'form'
  );
}

/**
 * Exclude transient `kickoff-*` bubbles and turns marked `turn-ended(contextExcluded: true)`.
 * Safety guard: never drop a `requestId` that also contains a user message, visible bot reply,
 * render card, user attachment, or voice call entry.
 */
export function filterModelVisibleTranscriptEntries<T extends TolerantTranscriptEntry>(
  entries: readonly T[],
): T[] {
  const excludedRequestIds = new Set<string>();
  for (const e of entries) {
    if (
      e.kind === 'turn-ended' &&
      (e as { contextExcluded?: unknown }).contextExcluded === true
    ) {
      const reqId = (e as { requestId?: unknown }).requestId;
      if (typeof reqId === 'string' && reqId) {
        excludedRequestIds.add(reqId);
      }
    }
  }

  if (excludedRequestIds.size > 0) {
    for (const e of entries) {
      const reqId = (e as { requestId?: unknown }).requestId;
      if (typeof reqId === 'string' && excludedRequestIds.has(reqId)) {
        if (isProtectedFromContextExclusion(e)) {
          excludedRequestIds.delete(reqId);
        }
      }
    }
  }

  return entries.filter((e) => {
    if (isKickoffEntry(e)) return false;
    if (excludedRequestIds.size > 0) {
      const reqId = (e as { requestId?: unknown }).requestId;
      if (typeof reqId === 'string' && excludedRequestIds.has(reqId)) {
        return false;
      }
    }
    return true;
  });
}

interface RawSqliteHandle {
  prepare: (sql: string) => {
    all: (...params: unknown[]) => Array<Record<string, unknown>>;
    get?: (...params: unknown[]) => Record<string, unknown> | undefined;
  };
}

function readCurrentTopicEpoch(sqlite: RawSqliteHandle, agentId: string): number {
  try {
    const stmt = sqlite.prepare('SELECT current_topic_epoch FROM agents WHERE id = ?');
    const row = typeof stmt.get === 'function' ? stmt.get(agentId) : stmt.all(agentId)[0];
    const val = row?.current_topic_epoch;
    return typeof val === 'number' && Number.isFinite(val) ? Math.max(0, Math.floor(val)) : 0;
  } catch {
    return 0;
  }
}

export interface ActiveTranscriptReader {
  getActiveTranscriptAfterSeq: (
    agentId: string,
    afterSeq: number,
    limit?: number,
    opts?: ActiveTranscriptOptions,
  ) => TolerantTranscriptEntry[];
  getCurrentTopicEpoch?: (agentId: string) => number;
  db?: { prepare: (sql: string) => unknown };
}

function resolveExcludedRequestIdsAfterSeq(
  sqlite: RawSqliteHandle,
  agentId: string,
  afterSeq: number,
  topicEpoch: number,
): Set<string> {
  const excludedRequestIds = new Set<string>();
  const markerRows = sqlite
    .prepare(
      `SELECT request_id, payload_json FROM transcript_entries
       WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND seq > ?
         AND kind = 'turn-ended'
         AND payload_json LIKE '%contextExcluded%'`,
    )
    .all(agentId, topicEpoch, afterSeq) as Array<{ request_id: string | null; payload_json: string }>;

  for (const row of markerRows) {
    try {
      const parsed = JSON.parse(row.payload_json) as {
        kind?: unknown;
        contextExcluded?: unknown;
        requestId?: unknown;
      };
      if (parsed.kind !== 'turn-ended' || parsed.contextExcluded !== true) continue;
      const reqId =
        typeof parsed.requestId === 'string' && parsed.requestId
          ? parsed.requestId
          : typeof row.request_id === 'string' && row.request_id
            ? row.request_id
            : '';
      if (reqId) excludedRequestIds.add(reqId);
    } catch {
      // Ignore malformed rows
    }
  }

  if (excludedRequestIds.size === 0) return excludedRequestIds;

  // Cross-page protection check: never exclude a requestId that contains a user message,
  // non-kickoff bot reply, render card, user attachment, or voice call anywhere after afterSeq.
  const candidateRows = sqlite
    .prepare(
      `SELECT kind, id, request_id, payload_json FROM transcript_entries
       WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND seq > ?
         AND request_id IS NOT NULL AND request_id <> ''
         AND kind IN ('message', 'send-message', 'render-card', 'user-attachment', 'voice-call')
         AND (kind <> 'send-message' OR substr(id, 1, 8) <> 'kickoff-')
         AND ${EXCLUDE_INTERNAL_PEER_SQL}`,
    )
    .all(agentId, topicEpoch, afterSeq) as Array<{
    kind: string;
    id: string;
    request_id: string;
    payload_json: string;
  }>;

  for (const row of candidateRows) {
    if (!excludedRequestIds.has(row.request_id)) continue;
    if (row.kind !== 'message') {
      excludedRequestIds.delete(row.request_id);
      continue;
    }
    try {
      const parsed = JSON.parse(row.payload_json) as TolerantTranscriptEntry;
      if (isProtectedFromContextExclusion(parsed)) {
        excludedRequestIds.delete(row.request_id);
      }
    } catch {
      // Ignore malformed rows
    }
  }

  return excludedRequestIds;
}

function countModelVisibleActiveEntriesAfterSeq(
  sqlite: RawSqliteHandle,
  agentId: string,
  afterSeq: number,
  topicEpoch: number,
  kindFilter: string,
  excludedRequestIds: ReadonlySet<string>,
): number {
  let total = 0;
  let beforeSeq: number | null = null;
  const pageSize = MAX_ACTIVE_FETCH_LIMIT;

  while (true) {
    const rows = (
      beforeSeq === null
        ? sqlite
            .prepare(
              `SELECT seq, kind, id, request_id FROM transcript_entries
               WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND seq > ?
                 AND ${kindFilter} AND ${EXCLUDE_INTERNAL_PEER_SQL}
               ORDER BY seq DESC LIMIT ?`,
            )
            .all(agentId, topicEpoch, afterSeq, pageSize)
        : sqlite
            .prepare(
              `SELECT seq, kind, id, request_id FROM transcript_entries
               WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND seq > ? AND seq < ?
                 AND ${kindFilter} AND ${EXCLUDE_INTERNAL_PEER_SQL}
               ORDER BY seq DESC LIMIT ?`,
            )
            .all(agentId, topicEpoch, afterSeq, beforeSeq, pageSize)
    ) as Array<{ seq: number; kind: string; id: string; request_id: string | null }>;

    for (const row of rows) {
      if (isKickoffRow(row.kind, row.id)) continue;
      if (row.request_id && excludedRequestIds.has(row.request_id)) continue;
      total += 1;
    }

    if (rows.length < pageSize) break;
    beforeSeq = rows[rows.length - 1]!.seq;
  }

  return total;
}

function fetchNewestModelVisibleEntries(
  sqlite: RawSqliteHandle,
  agentId: string,
  afterSeq: number,
  topicEpoch: number,
  kindFilter: string,
  excludedRequestIds: ReadonlySet<string>,
  keepCount: number,
): TolerantTranscriptEntry[] {
  const collected: TolerantTranscriptEntry[] = [];
  let beforeSeq: number | null = null;
  const pageSize = Math.min(MAX_ACTIVE_FETCH_LIMIT, Math.max(PAGINATION_BATCH_SIZE, keepCount));

  while (collected.length < keepCount) {
    const rows = (
      beforeSeq === null
        ? sqlite
            .prepare(
              `SELECT seq, kind, id, request_id, payload_json FROM transcript_entries
               WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND seq > ?
                 AND ${kindFilter} AND ${EXCLUDE_INTERNAL_PEER_SQL}
               ORDER BY seq DESC LIMIT ?`,
            )
            .all(agentId, topicEpoch, afterSeq, pageSize)
        : sqlite
            .prepare(
              `SELECT seq, kind, id, request_id, payload_json FROM transcript_entries
               WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND seq > ? AND seq < ?
                 AND ${kindFilter} AND ${EXCLUDE_INTERNAL_PEER_SQL}
               ORDER BY seq DESC LIMIT ?`,
            )
            .all(agentId, topicEpoch, afterSeq, beforeSeq, pageSize)
    ) as Array<{
      seq: number;
      kind: string;
      id: string;
      request_id: string | null;
      payload_json: string;
    }>;

    for (const row of rows) {
      if (isKickoffRow(row.kind, row.id)) continue;
      if (row.request_id && excludedRequestIds.has(row.request_id)) continue;
      const parsed = JSON.parse(row.payload_json) as TolerantTranscriptEntry;
      if (isKickoffEntry(parsed)) continue;
      const reqId = (parsed as { requestId?: unknown }).requestId;
      if (typeof reqId === 'string' && excludedRequestIds.has(reqId)) continue;
      collected.push(parsed);
      if (collected.length >= keepCount) break;
    }

    if (rows.length < pageSize) break;
    beforeSeq = rows[rows.length - 1]!.seq;
  }

  collected.reverse();
  return collected;
}

/**
 * Fetch active transcript entries after `afterSeq`, filtering out `kickoff-*` rows and
 * `contextExcluded` silent automation turns BEFORE applying the target window limit
 * (and optional `windowStride` step alignment) so excluded rows never evict real history.
 *
 * Uses a single fast query when the active tail fits in the initial page, and falls back
 * to exact cursor pagination + cross-page `requestId` resolution beyond that cap so
 * large excluded runs or >5,000-row histories never shift the stride window or wipe history.
 */
export function loadModelVisibleActiveTranscript(
  db: ActiveTranscriptReader,
  agentId: string,
  afterSeq: number,
  targetLimit = 200,
  opts?: ActiveTranscriptOptions,
): TolerantTranscriptEntry[] {
  const capped = Math.max(1, Math.min(MAX_ACTIVE_FETCH_LIMIT, Math.floor(targetLimit)));
  const rawStride = opts?.windowStride;
  const hasStride =
    typeof rawStride === 'number' && Number.isFinite(rawStride) && rawStride >= 1 && rawStride < capped;
  const stride = hasStride ? Math.max(1, Math.min(capped - 1, Math.floor(rawStride))) : 0;

  const initialLimit = Math.min(
    MAX_ACTIVE_FETCH_LIMIT,
    hasStride ? Math.max(capped * 2, capped + stride) : Math.ceil(capped * 1.5),
  );

  // Fast path: single query suffices whenever the transcript after `afterSeq` fits inside `initialLimit`.
  const firstPage = db.getActiveTranscriptAfterSeq(agentId, afterSeq, initialLimit, {
    excludeTurnMarkers: false,
  });
  if (firstPage.length < initialLimit) {
    const filtered = filterModelVisibleTranscriptEntries(firstPage);
    const visible = opts?.excludeTurnMarkers
      ? filtered.filter((e) => e.kind !== 'turn-started' && e.kind !== 'turn-ended')
      : filtered;
    if (hasStride) {
      const total = visible.length;
      const dropCount = total > capped ? Math.ceil((total - capped) / stride) * stride : 0;
      if (dropCount > 0) {
        opts?.onWindowStepped?.();
        return visible.slice(dropCount);
      }
      return visible;
    }
    return visible.length > capped ? visible.slice(visible.length - capped) : visible;
  }

  // Exact SQL-backed pagination path for histories exceeding `initialLimit`.
  if (db.db) {
    const sqlite = db.db as RawSqliteHandle;
    const topicEpoch =
      typeof db.getCurrentTopicEpoch === 'function'
        ? db.getCurrentTopicEpoch(agentId)
        : readCurrentTopicEpoch(sqlite, agentId);
    const kindFilter = opts?.excludeTurnMarkers
      ? "kind NOT IN ('reasoning', 'thinking', 'context-compaction', 'topic-divider', 'turn-started', 'turn-ended')"
      : "kind NOT IN ('reasoning', 'thinking', 'context-compaction', 'topic-divider')";
    const excludedRequestIds = resolveExcludedRequestIdsAfterSeq(sqlite, agentId, afterSeq, topicEpoch);
    if (hasStride) {
      const total = countModelVisibleActiveEntriesAfterSeq(
        sqlite,
        agentId,
        afterSeq,
        topicEpoch,
        kindFilter,
        excludedRequestIds,
      );
      if (total === 0) return [];
      const dropCount = total > capped ? Math.ceil((total - capped) / stride) * stride : 0;
      if (dropCount > 0) opts?.onWindowStepped?.();
      const keepCount = Math.max(1, total - dropCount);
      return fetchNewestModelVisibleEntries(
        sqlite,
        agentId,
        afterSeq,
        topicEpoch,
        kindFilter,
        excludedRequestIds,
        keepCount,
      );
    }
    return fetchNewestModelVisibleEntries(
      sqlite,
      agentId,
      afterSeq,
      topicEpoch,
      kindFilter,
      excludedRequestIds,
      capped,
    );
  }

  // Fallback for minimal mock readers without a raw SQLite handle.
  let fetchLimit = Math.min(MAX_ACTIVE_FETCH_LIMIT, initialLimit * 2);
  let visible: TolerantTranscriptEntry[] = [];
  while (true) {
    const raw = db.getActiveTranscriptAfterSeq(agentId, afterSeq, fetchLimit, { excludeTurnMarkers: false });
    const filtered = filterModelVisibleTranscriptEntries(raw);
    visible = opts?.excludeTurnMarkers
      ? filtered.filter((e) => e.kind !== 'turn-started' && e.kind !== 'turn-ended')
      : filtered;
    const exhausted = raw.length < fetchLimit || fetchLimit >= MAX_ACTIVE_FETCH_LIMIT;
    if (exhausted) break;
    if (!hasStride && visible.length >= capped) break;
    fetchLimit = Math.min(MAX_ACTIVE_FETCH_LIMIT, fetchLimit * 2);
  }

  if (hasStride) {
    const total = visible.length;
    const dropCount = total > capped ? Math.ceil((total - capped) / stride) * stride : 0;
    if (dropCount > 0) {
      opts?.onWindowStepped?.();
      visible = visible.slice(dropCount);
    }
    return visible;
  }

  return visible.length > capped ? visible.slice(visible.length - capped) : visible;
}
