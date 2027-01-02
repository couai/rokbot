import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { AgentRecord, HostDatabase } from '../../storage/db.js';
import { isOffChatChannel, safeJsonParse } from '../../storage/db-helpers.js';
import { badRequest, notFound, optBool, optStr, str } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import type { RpcCall } from './context.js';

const TOPIC_HIDDEN_KINDS = new Set(['reasoning', 'thinking', 'runtime-context', 'topic-divider']);
const TOPIC_EXCLUDED_KINDS_SQL = "kind NOT IN ('reasoning', 'thinking', 'runtime-context', 'topic-divider')";

function isUserTurnEntry(e: TolerantTranscriptEntry): boolean {
  return (e.kind === 'message' && (e as { role?: string }).role === 'user') || e.kind === 'user-attachment';
}

function isSameUserBatch(
  cand: TolerantTranscriptEntry,
  batchId: string | undefined,
  clientNonce: string | undefined,
): boolean {
  if (!isUserTurnEntry(cand)) return false;
  const candBatchId = (cand as { batchId?: string }).batchId;
  const candClientNonce = (cand as { clientNonce?: string }).clientNonce;
  return Boolean((batchId && candBatchId === batchId) || (clientNonce && candClientNonce === clientNonce));
}

function parseEntryRow(row: { seq: number; payload_json: string }): TolerantTranscriptEntry | null {
  const parsed = safeJsonParse<TolerantTranscriptEntry | null>(row.payload_json, null);
  if (!parsed) return null;
  return typeof parsed.seq === 'number' ? parsed : ({ ...parsed, seq: row.seq } as TolerantTranscriptEntry);
}

function findUserBatchEntriesInTopic(
  db: HostDatabase,
  agentId: string,
  topicEpoch: number,
  pivot: TolerantTranscriptEntry,
): TolerantTranscriptEntry[] {
  const batchId = (pivot as { batchId?: string }).batchId;
  const clientNonce = (pivot as { clientNonce?: string }).clientNonce;
  if (!batchId && !clientNonce) return [pivot];

  const pivotSeq = typeof pivot.seq === 'number' ? pivot.seq : 0;
  const pageSize = 64;
  const prevStmt = db.db.prepare(
    `SELECT seq, payload_json FROM transcript_entries
     WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND seq < ? AND ${TOPIC_EXCLUDED_KINDS_SQL}
     ORDER BY seq DESC LIMIT ?`,
  );
  const nextStmt = db.db.prepare(
    `SELECT seq, payload_json FROM transcript_entries
     WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND seq > ? AND ${TOPIC_EXCLUDED_KINDS_SQL}
     ORDER BY seq ASC LIMIT ?`,
  );

  const before: TolerantTranscriptEntry[] = [];
  let backSeq = pivotSeq;
  while (true) {
    const rows = prevStmt.all(agentId, topicEpoch, backSeq, pageSize) as Array<{ seq: number; payload_json: string }>;
    if (rows.length === 0) break;
    let done = false;
    for (const r of rows) {
      backSeq = r.seq;
      const cand = parseEntryRow(r);
      if (!cand || !isSameUserBatch(cand, batchId, clientNonce)) {
        done = true;
        break;
      }
      before.push(cand);
    }
    if (done || rows.length < pageSize) break;
  }

  const after: TolerantTranscriptEntry[] = [];
  let fwdSeq = pivotSeq;
  while (true) {
    const rows = nextStmt.all(agentId, topicEpoch, fwdSeq, pageSize) as Array<{ seq: number; payload_json: string }>;
    if (rows.length === 0) break;
    let done = false;
    for (const r of rows) {
      fwdSeq = r.seq;
      const cand = parseEntryRow(r);
      if (!cand || !isSameUserBatch(cand, batchId, clientNonce)) {
        done = true;
        break;
      }
      after.push(cand);
    }
    if (done || rows.length < pageSize) break;
  }

  before.reverse();
  return [...before, pivot, ...after];
}

function findUserEntryInTopic(
  db: HostDatabase,
  agentId: string,
  topicEpoch: number,
  beforeSeq?: number,
): TolerantTranscriptEntry | null {
  const pageSize = 200;
  const stmt =
    beforeSeq !== undefined
      ? db.db.prepare(
          `SELECT seq, payload_json FROM transcript_entries
           WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND seq < ? AND kind IN ('message', 'user-attachment')
           ORDER BY seq DESC LIMIT ?`,
        )
      : db.db.prepare(
          `SELECT seq, payload_json FROM transcript_entries
           WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND kind IN ('message', 'user-attachment')
           ORDER BY seq DESC LIMIT ?`,
        );
  const nextStmt = db.db.prepare(
    `SELECT seq, payload_json FROM transcript_entries
     WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND seq < ? AND kind IN ('message', 'user-attachment')
     ORDER BY seq DESC LIMIT ?`,
  );

  let cursorSeq = beforeSeq;
  let firstPass = true;
  while (true) {
    const rows = (
      firstPass
        ? beforeSeq !== undefined
          ? stmt.all(agentId, topicEpoch, beforeSeq, pageSize)
          : stmt.all(agentId, topicEpoch, pageSize)
        : nextStmt.all(agentId, topicEpoch, cursorSeq!, pageSize)
    ) as Array<{ seq: number; payload_json: string }>;
    firstPass = false;
    if (rows.length === 0) return null;
    for (const r of rows) {
      cursorSeq = r.seq;
      const cand = parseEntryRow(r);
      if (cand && isUserTurnEntry(cand)) return cand;
    }
    if (rows.length < pageSize) return null;
  }
}

function findFirstAssistantReplyAfterSeq(
  db: HostDatabase,
  agentId: string,
  topicEpoch: number,
  afterSeq: number,
): string | undefined {
  const pageSize = 200;
  const stmt = db.db.prepare(
    `SELECT seq, payload_json FROM transcript_entries
     WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND seq > ? AND kind IN ('send-message', 'message')
     ORDER BY seq ASC LIMIT ?`,
  );
  let cursorSeq = afterSeq;
  while (true) {
    const rows = stmt.all(agentId, topicEpoch, cursorSeq, pageSize) as Array<{ seq: number; payload_json: string }>;
    if (rows.length === 0) return undefined;
    for (const r of rows) {
      cursorSeq = r.seq;
      const cand = parseEntryRow(r);
      if (!cand) continue;
      if (cand.kind === 'send-message' || (cand.kind === 'message' && (cand as { role?: string }).role === 'assistant')) {
        return cand.id;
      }
    }
    if (rows.length < pageSize) return undefined;
  }
}

function buildCarryOverTopicSummary(db: HostDatabase, agentId: string): string | null {
  const latestCmp = db.getLatestActiveCompaction(agentId);
  const boundary = latestCmp ? (latestCmp.compactedThroughSeq ?? latestCmp.seq) : 0;
  const recentRaw = db.getActiveTranscriptAfterSeq(agentId, boundary, 60, { excludeTurnMarkers: true });
  const recentLines: string[] = [];
  for (const e of recentRaw) {
    if (e.kind === 'message') {
      const msg = e as { role?: string; content?: unknown; channel?: string };
      if (isOffChatChannel(msg.channel)) continue;
      if (msg.role !== 'user' && msg.role !== 'assistant') continue;
      const text = typeof msg.content === 'string' ? msg.content.replace(/\s+/g, ' ').trim() : '';
      if (text) recentLines.push(`- ${msg.role}: ${text.slice(0, 240)}`);
    } else if (e.kind === 'send-message') {
      const sm = e as { message?: { content?: unknown; text?: unknown; channel?: string } };
      if (isOffChatChannel(sm.message?.channel)) continue;
      const raw = sm.message?.content ?? sm.message?.text;
      const text = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
      if (text) recentLines.push(`- assistant: ${text.slice(0, 240)}`);
    }
  }
  const tailLines = recentLines.slice(-12);
  const baseSummary = latestCmp?.summary?.trim() ?? '';
  if (baseSummary && tailLines.length > 0) {
    return `${baseSummary}\n\nRecent turns:\n${tailLines.join('\n')}`;
  }
  if (baseSummary) return baseSummary;
  if (tailLines.length > 0) return tailLines.join('\n');
  return null;
}

async function hardClearConversation({ deps, id, auth, rec, slim }: {
  deps: RpcCall['deps'];
  id: string;
  auth: RpcCall['auth'];
  rec: AgentRecord;
  slim: boolean;
}) {
  deps.db.clearTranscript(id);
  deps.kernel.resetAgentRuntime(id);
  deps.db.updateAgentFields(id, { awaitingUserResponse: null, hasUnread: false, unreadCount: 0 });
  const readAct = deps.db.markAgentActivityRead(auth.user.id, id, { includeApprovals: true });
  if (readAct > 0) {
    deps.bus.publish(
      'activity-inbox',
      { action: 'updated', agentId: id },
      { ownerUserId: auth.user.id, agentId: id },
    );
  }
  deps.bus.publish('transcript', { type: 'snapshot', activeAgentId: id, entries: [] }, { ownerUserId: rec.ownerUserId, agentId: id });
  deps.bus.publish('agent-upserted', { activeAgentId: id, agent: await deps.db.toAgentSummaryAsync(deps.db.getAgentRecord(id)!, slim) }, { ownerUserId: rec.ownerUserId, agentId: id });
  return { ok: true, hardDeleted: true, topicEpoch: 0 };
}

export async function startFreshConversation({ deps, method, args, auth, slim }: RpcCall): Promise<unknown> {
  const id = str(args, 'id', method, { min: 1 });
  const carrySummary = optBool(args, 'carrySummary', method) === true;
  const hardDelete = optBool(args, 'hardDelete', method) === true;
  const title = optStr(args, 'title', method)?.trim();
  const rec = deps.auth.assertAgentAccess(auth, id);
  deps.kernel.interruptAgentRun(id, { discardSteers: true });

  if (hardDelete) {
    return hardClearConversation({ deps, id, auth, rec, slim });
  }

  const carriedSummaryText = carrySummary ? buildCarryOverTopicSummary(deps.db, id) : null;
  const archived = deps.db.archiveTranscriptTopic(id, {
    carrySummaryText: carriedSummaryText,
    ...(title ? { title } : {}),
  });
  deps.kernel.resetAgentRuntime(id, { topicReset: true });
  if (archived.archived) {
    void deps.kernel.memoryExtractor?.flushArchivedTopic?.(id, archived.previousEpoch)?.catch(() => {});
  }
  deps.db.updateAgentFields(id, { awaitingUserResponse: null, hasUnread: false, unreadCount: 0 });
  const readAct = deps.db.markAgentActivityRead(auth.user.id, id, { includeApprovals: true });
  if (readAct > 0) {
    deps.bus.publish(
      'activity-inbox',
      { action: 'updated', agentId: id },
      { ownerUserId: auth.user.id, agentId: id },
    );
  }
  const win = deps.db.getTranscriptWindowForDisplay(id, undefined, 120);
  deps.bus.publish(
    'transcript',
    {
      type: 'snapshot',
      activeAgentId: id,
      entries: win.entries,
      ...(win.nextBeforeSeq !== undefined ? { nextBeforeSeq: win.nextBeforeSeq } : {}),
    },
    { ownerUserId: rec.ownerUserId, agentId: id },
  );
  deps.bus.publish('agent-upserted', { activeAgentId: id, agent: await deps.db.toAgentSummaryAsync(deps.db.getAgentRecord(id)!, slim) }, { ownerUserId: rec.ownerUserId, agentId: id });
  return {
    ok: true,
    archived: archived.archived,
    topicEpoch: archived.topicEpoch,
    previousEpoch: archived.previousEpoch,
    carrySummary: Boolean(archived.seedEntry),
    ...(archived.dividerEntry ? { dividerEntry: archived.dividerEntry } : {}),
    ...(archived.seedEntry ? { seedEntryId: archived.seedEntry.id } : {}),
  };
}

export async function clearConversationHistory({ deps, method, args, auth, slim }: RpcCall): Promise<unknown> {
  const id = optStr(args, 'id', method) ?? str(args, 'agentId', method, { min: 1 });
  const rec = deps.auth.assertAgentAccess(auth, id);
  deps.kernel.interruptAgentRun(id, { discardSteers: true });
  return hardClearConversation({ deps, id, auth, rec, slim });
}

export function listConversationTopics({ deps, method, args, auth }: RpcCall): unknown {
  const id = optStr(args, 'id', method) ?? str(args, 'agentId', method, { min: 1 });
  deps.auth.assertAgentAccess(auth, id);
  return {
    ok: true,
    agentId: id,
    currentTopicEpoch: deps.db.getCurrentTopicEpoch(id),
    topics: deps.db.listConversationTopics(id),
  };
}

export async function rollBackConversation({ deps, method, args, auth, slim }: RpcCall): Promise<unknown> {
  const id = str(args, 'id', method, { min: 1 });
  const toEntryId = str(args, 'toEntryId', method, { min: 1 });
  const rollbackFiles = args.rollbackFiles !== false;
  const rec = deps.auth.assertAgentAccess(auth, id);
  const targetEpoch = deps.db.getTranscriptEntryTopicEpoch(id, toEntryId);
  if (targetEpoch === null) throw notFound(`entry not found: ${toEntryId}`);
  if (targetEpoch < deps.db.getCurrentTopicEpoch(id)) {
    throw badRequest(`${method}: cannot roll back into an archived topic`);
  }
  deps.kernel.interruptAgentRun(id, { discardSteers: true });
  const { ok, branchedIds } = deps.db.markBranchedAfterReturningIds(id, toEntryId);
  if (!ok) throw notFound(`entry not found: ${toEntryId}`);
  let fileRollback: { restored: string[]; removed: string[]; errors: Array<{ path: string; error: string }> } | undefined;
  if (rollbackFiles && branchedIds.length > 0) {
    const requestIds = [
      ...new Set(
        branchedIds
          .map((eid) => (deps.db.getTranscriptEntry(id, eid) as { requestId?: string } | null)?.requestId)
          .filter((rid): rid is string => typeof rid === 'string' && rid.length > 0),
      ),
    ];
    if (requestIds.length > 0) {
      fileRollback = await deps.kernel.rollbackFilesForRequests(id, auth.user.id, requestIds);
    }
  }
  deps.kernel.invalidateSentPrefixState(id);
  deps.db.expirePendingApprovalsForEntries(id, branchedIds);
  deps.db.updateAgentFields(id, { awaitingUserResponse: null });
  const readAct = deps.db.markAgentActivityRead(auth.user.id, id);
  if (readAct > 0) {
    deps.bus.publish(
      'activity-inbox',
      { action: 'updated', agentId: id },
      { ownerUserId: auth.user.id, agentId: id },
    );
  }
  const updatedRec = deps.db.recomputeLastActivityAt(id) ?? deps.db.getAgentRecord(id)!;
  const entries = deps.db.getTranscriptTail(id, undefined, 500).entries;
  deps.bus.publish('transcript', { type: 'snapshot', activeAgentId: id, entries }, { ownerUserId: rec.ownerUserId, agentId: id });
  deps.bus.publish(
    'agent-upserted',
    { activeAgentId: id, agent: await deps.db.toAgentSummaryAsync(updatedRec, slim) },
    { ownerUserId: updatedRec.ownerUserId, agentId: id },
  );
  return { ok: true, id, toEntryId, branchedIds, ...(fileRollback ? { fileRollback } : {}) };
}

export function editMessage({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  const entryId = str(args, 'entryId', method, { min: 1 });
  const rawContent = str(args, 'content', method);
  const content = rawContent.trim();
  if (!content || Buffer.byteLength(content, 'utf8') > 256 * 1024) {
    throw badRequest(`${method}: args.content: must be non-empty string (<= 256 KB)`);
  }
  const rerun = optBool(args, 'rerun', method) !== false;
  const rec = deps.auth.assertAgentAccess(auth, agentId);
  const entry = deps.db.getTranscriptEntry(agentId, entryId);
  if (!entry) throw notFound(`entry not found: ${entryId}`);
  const isEditableUserEntry =
    (entry.kind === 'message' && (entry as { role?: string }).role === 'user') ||
    entry.kind === 'user-attachment';
  if (!isEditableUserEntry) {
    throw badRequest(`${method}: only user messages can be edited`);
  }
  if ((entry as { branched?: boolean }).branched) {
    throw badRequest(`${method}: cannot edit a branched message`);
  }
  const entryEpoch = deps.db.getTranscriptEntryTopicEpoch(agentId, entryId);
  if (entryEpoch !== null && entryEpoch < deps.db.getCurrentTopicEpoch(agentId)) {
    throw badRequest(`${method}: cannot edit a message in an archived topic`);
  }
  deps.kernel.interruptAgentRun(agentId, { discardSteers: true });
  const prevContent = String(
    (entry as { content?: string; caption?: string }).content ??
      (entry as { caption?: string }).caption ??
      '',
  );
  const existingOriginal = (entry as { originalContent?: string }).originalContent;
  const updatedEntry = deps.db.updateTranscriptEntry(agentId, {
    ...entry,
    content,
    ...(entry.kind === 'user-attachment' ? { caption: content } : {}),
    editedAtMs: Date.now(),
    ...(existingOriginal === undefined ? { originalContent: prevContent } : {}),
  } as TolerantTranscriptEntry);
  deps.kernel.invalidateSentPrefixState(agentId);

  let branchedIds: string[] = [];
  deps.bus.publish(
    'transcript',
    { type: 'updated', agentId, activeAgentId: agentId, entry: updatedEntry },
    { ownerUserId: rec.ownerUserId, agentId },
  );
  if (rerun) {
    const editedSeq = typeof updatedEntry.seq === 'number' ? updatedEntry.seq : 0;
    const currentEpoch = deps.db.getCurrentTopicEpoch(agentId);
    const batch = findUserBatchEntriesInTopic(deps.db, agentId, currentEpoch, updatedEntry);
    const lastBatchEntry = batch[batch.length - 1] ?? updatedEntry;
    const seq = typeof lastBatchEntry.seq === 'number' ? lastBatchEntry.seq : editedSeq;
    branchedIds = deps.db.markBranchedFromSeq(agentId, seq + 1, editedSeq);
    deps.db.expirePendingApprovalsForEntries(agentId, branchedIds);
    deps.db.updateAgentFields(agentId, { awaitingUserResponse: null });
    if (branchedIds.length > 0) {
      deps.bus.publish(
        'transcript',
        { type: 'removed', agentId, entryIds: branchedIds },
        { ownerUserId: rec.ownerUserId, agentId },
      );
    }
    deps.kernel.runFollowUpTurn(agentId, auth.user.id, content);
  }
  return { ok: true, agentId, entry: updatedEntry, rerun, branchedIds };
}

export function regenerateMessage({ deps, method, args, auth }: RpcCall): unknown {
  const agentId = optStr(args, 'agentId', method) ?? str(args, 'id', method, { min: 1 });
  const entryId = optStr(args, 'entryId', method);
  const rec = deps.auth.assertAgentAccess(auth, agentId);
  deps.kernel.interruptAgentRun(agentId, { discardSteers: true });

  const currentEpoch = deps.db.getCurrentTopicEpoch(agentId);
  let targetUser: TolerantTranscriptEntry | null = null;
  let regeneratedFromId: string | undefined;

  if (entryId) {
    const target = deps.db.getTranscriptEntry(agentId, entryId);
    const targetEpoch = target ? deps.db.getTranscriptEntryTopicEpoch(agentId, entryId) : null;
    if (
      !target ||
      targetEpoch !== currentEpoch ||
      (target as { branched?: boolean }).branched ||
      TOPIC_HIDDEN_KINDS.has(target.kind)
    ) {
      throw notFound(`entry not found: ${entryId}`);
    }
    if (isUserTurnEntry(target)) {
      targetUser = target;
    } else {
      regeneratedFromId = target.id;
      const targetSeq = typeof target.seq === 'number' ? target.seq : 0;
      targetUser = findUserEntryInTopic(deps.db, agentId, currentEpoch, targetSeq);
    }
  } else {
    targetUser = findUserEntryInTopic(deps.db, agentId, currentEpoch);
  }

  if (!targetUser) {
    throw badRequest(`${method}: no user message found to regenerate from`);
  }

  const batchEntries = findUserBatchEntriesInTopic(deps.db, agentId, currentEpoch, targetUser);
  const lastBatchEntry = batchEntries[batchEntries.length - 1]!;
  const lastBatchSeq = typeof lastBatchEntry.seq === 'number' ? lastBatchEntry.seq : 0;
  const cutSeq = lastBatchSeq + 1;

  if (!regeneratedFromId) {
    regeneratedFromId =
      findFirstAssistantReplyAfterSeq(deps.db, agentId, currentEpoch, lastBatchSeq) ?? (entryId || undefined);
  }

  let promptText = '';
  for (const itemEntry of batchEntries) {
    const item = itemEntry as { content?: string; caption?: string };
    const text = String(item.content ?? item.caption ?? '').trim();
    if (text) {
      promptText = text;
      if (itemEntry.kind === 'message') break;
    }
  }
  if (!promptText) {
    for (const itemEntry of batchEntries) {
      const fallbackAtt = itemEntry as {
        caption?: string;
        fileName?: string;
        file_name?: string;
        name?: string;
      };
      const fb = String(
        fallbackAtt.caption ??
          fallbackAtt.fileName ??
          fallbackAtt.file_name ??
          fallbackAtt.name ??
          '',
      ).trim();
      if (fb) {
        promptText = fb;
        break;
      }
    }
  }
  if (!promptText) {
    promptText = '[Attachment]';
  }
  const branchedIds = deps.db.markBranchedFromSeq(agentId, cutSeq);
  deps.kernel.invalidateSentPrefixState(agentId);
  deps.db.expirePendingApprovalsForEntries(agentId, branchedIds);
  deps.db.updateAgentFields(agentId, { awaitingUserResponse: null });
  if (branchedIds.length > 0) {
    deps.bus.publish(
      'transcript',
      { type: 'removed', agentId, entryIds: branchedIds },
      { ownerUserId: rec.ownerUserId, agentId },
    );
  }
  deps.kernel.runFollowUpTurn(agentId, auth.user.id, promptText, {
    regeneratedFromEntryId: regeneratedFromId ?? branchedIds[0],
  });
  return { ok: true, accepted: true, agentId, branchedIds };
}

export function branchConversation({ deps, method, args, auth, slim }: RpcCall): unknown {
  const id = optStr(args, 'id', method) ?? str(args, 'agentId', method, { min: 1 });
  const toEntryId = str(args, 'toEntryId', method, { min: 1 });
  const src = deps.auth.assertAgentAccess(auth, id);
  const currentEpoch = deps.db.getCurrentTopicEpoch(id);
  const targetRow = deps.db.db
    .prepare('SELECT seq, branched, topic_epoch FROM transcript_entries WHERE agent_id = ? AND id = ?')
    .get(id, toEntryId) as { seq: number; branched: number; topic_epoch: number } | undefined;
  const target = deps.db.getTranscriptEntry(id, toEntryId);
  if (!target || typeof target.seq !== 'number' || !targetRow) {
    throw notFound(`entry not found: ${toEntryId}`);
  }
  if (targetRow.branched !== 0 || (target as { branched?: boolean }).branched) {
    throw badRequest(`${method}: cannot branch from a branched entry`);
  }
  if (targetRow.topic_epoch !== currentEpoch) {
    throw badRequest(`${method}: cannot branch from an archived topic`);
  }
  const rawName = optStr(args, 'name', method)?.trim();
  const name = rawName && rawName.length > 0 ? rawName.slice(0, 120) : `${src.name} (Branch)`;
  const now = Date.now();
  const newId = `bot-${uuid().slice(0, 12)}`;
  const memberIds = src.isGroup ? deps.db.getGroupMemberIds(src.id) : [];
  const clonedRec: AgentRecord = {
    id: newId,
    ownerUserId: auth.user.id,
    name,
    title: src.title,
    description: src.description,
    instructions: src.instructions,
    role: src.role,
    avatarPath: null,
    avatarVersion: 1,
    avatarShape: src.avatarShape,
    avatarColor: src.avatarColor,
    avatarStyle: src.avatarStyle,
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAtMs: now,
    lastActivityAtMs: now,
    awaitingUserResponse: null,
    activeProgress: null,
    notificationsEnabled: src.notificationsEnabled,
    notifyOnUpdatesEnabled: src.notifyOnUpdatesEnabled,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: src.isGroup,
    voice: { ...src.voice },
    createdAtMs: now,
    updatedAtMs: now,
  };
  const branchedFrom = { agentId: id, entryId: toEntryId };
  const copyBatchSize = 200;
  const selectFirstBatch = deps.db.db.prepare(
    'SELECT seq, payload_json FROM transcript_entries WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND seq <= ? ORDER BY seq ASC LIMIT ?',
  );
  const selectNextBatch = deps.db.db.prepare(
    'SELECT seq, payload_json FROM transcript_entries WHERE agent_id = ? AND topic_epoch = ? AND branched = 0 AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?',
  );
  const finalRec = deps.db.db.transaction(() => {
    deps.db.insertAgent(clonedRec, memberIds);
    let lastSeq: number | null = null;
    while (true) {
      const batch = (
        lastSeq === null
          ? selectFirstBatch.all(id, currentEpoch, target.seq, copyBatchSize)
          : selectNextBatch.all(id, currentEpoch, lastSeq, target.seq, copyBatchSize)
      ) as Array<{ seq: number; payload_json: string }>;
      if (batch.length === 0) break;
      for (const r of batch) {
        const parsed = JSON.parse(r.payload_json) as Record<string, unknown>;
        deps.db.appendTranscriptEntry(newId, {
          ...parsed,
          id: `${String(parsed.id ?? uuid())}-br`,
          seq: undefined,
          branchedFrom,
        } as unknown as TolerantTranscriptEntry);
      }
      lastSeq = batch[batch.length - 1]!.seq;
      if (batch.length < copyBatchSize) break;
    }
    return deps.db.recomputeLastActivityAt(newId) ?? deps.db.getAgentRecord(newId)!;
  })();
  const summary = deps.db.toAgentSummary(finalRec, slim);
  const transcript = deps.db.getTranscriptTail(newId, undefined, 500).entries;
  deps.bus.publish(
    'agent-upserted',
    { activeAgentId: newId, agent: summary },
    { ownerUserId: auth.user.id, agentId: newId },
  );
  return { ok: true, agent: summary, transcript, branchedFrom };
}
