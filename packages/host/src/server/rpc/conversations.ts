import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { AgentRecord, HostDatabase } from '../../storage/db.js';
import { isOffChatChannel } from '../../storage/db-helpers.js';
import { badRequest, notFound, optBool, optStr, str } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import type { RpcCall } from './context.js';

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

function hardClearConversation({ deps, id, auth, rec, slim }: {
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
  deps.bus.publish('agent-upserted', { activeAgentId: id, agent: deps.db.toAgentSummary(deps.db.getAgentRecord(id)!, slim) }, { ownerUserId: rec.ownerUserId, agentId: id });
  return { ok: true, hardDeleted: true, topicEpoch: 0 };
}

export function startFreshConversation({ deps, method, args, auth, slim }: RpcCall): unknown {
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
  deps.db.updateAgentFields(id, { awaitingUserResponse: null, hasUnread: false, unreadCount: 0 });
  const readAct = deps.db.markAgentActivityRead(auth.user.id, id, { includeApprovals: true });
  if (readAct > 0) {
    deps.bus.publish(
      'activity-inbox',
      { action: 'updated', agentId: id },
      { ownerUserId: auth.user.id, agentId: id },
    );
  }
  const entries = deps.db.getTranscriptWindowForDisplay(id, undefined, 120).entries;
  deps.bus.publish('transcript', { type: 'snapshot', activeAgentId: id, entries }, { ownerUserId: rec.ownerUserId, agentId: id });
  deps.bus.publish('agent-upserted', { activeAgentId: id, agent: deps.db.toAgentSummary(deps.db.getAgentRecord(id)!, slim) }, { ownerUserId: rec.ownerUserId, agentId: id });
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

export function clearConversationHistory({ deps, method, args, auth, slim }: RpcCall): unknown {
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
    { activeAgentId: id, agent: deps.db.toAgentSummary(updatedRec, slim) },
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
    let seq = editedSeq;
    const batchId = (updatedEntry as { batchId?: string }).batchId;
    const clientNonce = (updatedEntry as { clientNonce?: string }).clientNonce;
    if (batchId || clientNonce) {
      const active = deps.db.getCurrentTopicTail(agentId, 2000).filter(
        (e) => !(e as { branched?: boolean }).branched,
      );
      const pos = active.findIndex((e) => e.id === updatedEntry.id);
      if (pos !== -1) {
        let j = pos;
        while (j + 1 < active.length) {
          const next = active[j + 1]!;
          const nextIsUser =
            (next.kind === 'message' && (next as { role?: string }).role === 'user') ||
            next.kind === 'user-attachment';
          const nextBatch = (next as { batchId?: string }).batchId;
          const nextNonce = (next as { clientNonce?: string }).clientNonce;
          const sameBatch =
            nextIsUser &&
            ((batchId && nextBatch === batchId) || (clientNonce && nextNonce === clientNonce));
          if (!sameBatch) break;
          j += 1;
        }
        seq = typeof active[j]!.seq === 'number' ? active[j]!.seq! : seq;
      }
    }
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

  const all = deps.db.getCurrentTopicTail(agentId, 2000).filter(
    (e) => !(e as { branched?: boolean }).branched,
  );

  const isUserTurnEntry = (e: TolerantTranscriptEntry): boolean =>
    (e.kind === 'message' && (e as { role?: string }).role === 'user') ||
    e.kind === 'user-attachment';

  let targetUser: TolerantTranscriptEntry | null = null;
  let targetIdx = -1;
  let cutSeq = 0;
  let regeneratedFromId: string | undefined;

  if (entryId) {
    const idx = all.findIndex((e) => e.id === entryId);
    if (idx === -1) throw notFound(`entry not found: ${entryId}`);
    const target = all[idx]!;
    if (isUserTurnEntry(target)) {
      targetUser = target;
      targetIdx = idx;
    } else {
      regeneratedFromId = target.id;
      for (let i = idx - 1; i >= 0; i--) {
        const cand = all[i]!;
        if (isUserTurnEntry(cand)) {
          targetUser = cand;
          targetIdx = i;
          break;
        }
      }
    }
  } else {
    for (let i = all.length - 1; i >= 0; i--) {
      const cand = all[i]!;
      if (isUserTurnEntry(cand)) {
        targetUser = cand;
        targetIdx = i;
        break;
      }
    }
  }

  if (!targetUser || targetIdx === -1) {
    throw badRequest(`${method}: no user message found to regenerate from`);
  }

  const targetBatchId = (targetUser as { batchId?: string }).batchId;
  const targetClientNonce = (targetUser as { clientNonce?: string }).clientNonce;
  let firstBatchIdx = targetIdx;
  if (targetBatchId || targetClientNonce) {
    while (firstBatchIdx - 1 >= 0) {
      const cand = all[firstBatchIdx - 1]!;
      if (!isUserTurnEntry(cand)) break;
      const candBatchId = (cand as { batchId?: string }).batchId;
      const candClientNonce = (cand as { clientNonce?: string }).clientNonce;
      const sameBatch =
        (targetBatchId && candBatchId === targetBatchId) ||
        (targetClientNonce && candClientNonce === targetClientNonce);
      if (!sameBatch) break;
      firstBatchIdx -= 1;
    }
  }
  let lastBatchIdx = targetIdx;
  if (targetBatchId || targetClientNonce) {
    while (lastBatchIdx + 1 < all.length) {
      const cand = all[lastBatchIdx + 1]!;
      if (!isUserTurnEntry(cand)) break;
      const candBatchId = (cand as { batchId?: string }).batchId;
      const candClientNonce = (cand as { clientNonce?: string }).clientNonce;
      const sameBatch =
        (targetBatchId && candBatchId === targetBatchId) ||
        (targetClientNonce && candClientNonce === targetClientNonce);
      if (!sameBatch) break;
      lastBatchIdx += 1;
    }
  }
  cutSeq = (all[lastBatchIdx]!.seq ?? 0) + 1;

  if (!regeneratedFromId) {
    const nextAssistant = all
      .slice(lastBatchIdx + 1)
      .find((e) => e.kind === 'send-message' || (e.kind === 'message' && (e as { role?: string }).role === 'assistant'));
    regeneratedFromId = nextAssistant?.id ?? (entryId || undefined);
  }

  let promptText = '';
  for (let k = firstBatchIdx; k <= lastBatchIdx; k++) {
    const item = all[k] as { content?: string; caption?: string };
    const text = String(item.content ?? item.caption ?? '').trim();
    if (text) {
      promptText = text;
      if (all[k]!.kind === 'message') break;
    }
  }
  if (!promptText) {
    for (let k = firstBatchIdx; k <= lastBatchIdx; k++) {
      const fallbackAtt = all[k] as {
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
  const target = deps.db.getTranscriptEntry(id, toEntryId);
  if (!target || typeof target.seq !== 'number') {
    throw notFound(`entry not found: ${toEntryId}`);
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
  deps.db.insertAgent(clonedRec, memberIds);

  const srcRows = deps.db.db
    .prepare(
      'SELECT payload_json FROM transcript_entries WHERE agent_id = ? AND branched = 0 AND seq <= ? ORDER BY seq ASC',
    )
    .all(id, target.seq) as { payload_json: string }[];
  const branchedFrom = { agentId: id, entryId: toEntryId };
  const copiedEntries: TolerantTranscriptEntry[] = [];
  for (const r of srcRows) {
    const parsed = JSON.parse(r.payload_json) as Record<string, unknown>;
    const copied = deps.db.appendTranscriptEntry(newId, {
      ...parsed,
      id: `${String(parsed.id ?? uuid())}-br`,
      seq: undefined,
      branchedFrom,
    } as unknown as TolerantTranscriptEntry);
    copiedEntries.push(copied);
  }
  const finalRec = deps.db.recomputeLastActivityAt(newId) ?? deps.db.getAgentRecord(newId)!;
  const summary = deps.db.toAgentSummary(finalRec, slim);
  deps.bus.publish(
    'agent-upserted',
    { activeAgentId: newId, agent: summary },
    { ownerUserId: auth.user.id, agentId: newId },
  );
  return { ok: true, agent: summary, transcript: copiedEntries, branchedFrom };
}
