import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import { derivePendingAction, type AgentSummary, type LastEntry, type PushMessageContent, type TolerantTranscriptEntry } from '@rokbot/protocol';
import { newToken } from '../../util/ids.js';
import { stripThinkTagBlocks } from '../../kernel/providers/think-tag-filter.js';
import { hasVisibleText, stripInvisibleChars } from '../../util/silent-reply.js';
import { uuid } from '../../util/ids.js';
import { harmonyRunScope, recordHarmonyRunState, type HarmonyRunOutcome } from '../harmony-runs.js';
import type { UserRole, AgentRecord } from '../db-types.js';
import { normalizeAvatarStyle, formatTaskShortTitle, isChatEntry, extensionToKind, safeJsonParse, LEGACY_TASK_COUNTER_RE, pickLeadOpenTask } from '../db-helpers.js';
import type { BoundOperation, SqliteStore, JsonScopes, ProgressHooks } from './context.js';
import type { SearchIndex } from '../search.js';
import type { deleteMemoryItemsForOwner } from './memory-v3.js';
import type { listAgentTasks } from './tasks-habits-library.js';
import type { getTranscriptTail } from './transcript.js';
import type { getUserById } from './users-devices-quotas.js';

interface AgentStore extends SqliteStore, JsonScopes, Pick<ProgressHooks, 'getLiveWorkersForAgent' | 'getLiveBackgroundJobsForAgent'> {
  readonly search: Pick<SearchIndex, 'removeAgent'>;
  readonly snapshotEpoch: number;
  nextSnapshotSeq(): number;
  deleteMemoryItemsForOwner: BoundOperation<typeof deleteMemoryItemsForOwner>;
  getAgentRecord: BoundOperation<typeof getAgentRecord>;
  getGroupMemberIds: BoundOperation<typeof getGroupMemberIds>;
  getMainAgentId: BoundOperation<typeof getMainAgentId>;
  getTranscriptTail: BoundOperation<typeof getTranscriptTail>;
  getUserById: BoundOperation<typeof getUserById>;
  listAgentTasks: BoundOperation<typeof listAgentTasks>;
  listOwnedAgentRecords: BoundOperation<typeof listOwnedAgentRecords>;
  signAvatarUrl: BoundOperation<typeof signAvatarUrl>;
}

export function getAgentRecord(self: AgentStore, id: string): AgentRecord | null {
  const r = self.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return r ? mapAgentRecord(self, r) : null;
}

function getAvatarSecret(self: AgentStore): string {
  const cur = self.getJsonScope<{ key?: string }>('avatar_ticket_secret', {});
  if (cur?.key && cur.key.length >= 16) return cur.key;
  const key = newToken();
  self.setJsonScope('avatar_ticket_secret', { key });
  return key;
}

export function signAvatarUrl(self: AgentStore, agentId: string, version: number | string): string {
  return createHmac('sha256', getAvatarSecret(self))
    .update(`${agentId}|${String(version)}`)
    .digest('hex')
    .slice(0, 32);
}

export function verifyAvatarSig(self: AgentStore, agentId: string, version: number | string | null | undefined, sig: string | null | undefined): boolean {
  if (!sig || version === null || version === undefined || version === '') return false;
  const expected = self.signAvatarUrl(agentId, version);
  if (sig.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

export function listOwnedAgentRecords(self: AgentStore, userId: string): AgentRecord[] {
  if (!userId) return [];
  const rows = self.db
    .prepare('SELECT * FROM agents WHERE owner_user_id = ? ORDER BY updated_at_ms DESC')
    .all(userId) as Record<string, unknown>[];
  return rows.map((r) => mapAgentRecord(self, r));
}

export function listAllAgentRecords(self: AgentStore, filter?: { ownerUserId?: string }): AgentRecord[] {
  const rows = filter?.ownerUserId
    ? (self.db
        .prepare('SELECT * FROM agents WHERE owner_user_id = ? ORDER BY updated_at_ms DESC')
        .all(filter.ownerUserId) as Record<string, unknown>[])
    : (self.db.prepare('SELECT * FROM agents ORDER BY updated_at_ms DESC').all() as Record<string, unknown>[]);
  return rows.map((r) => mapAgentRecord(self, r));
}

export function listAgentRecordsForUser(self: AgentStore, userId: string, _role: UserRole): AgentRecord[] {
  // Strictly owner-scoped: even admins cannot read other users' Bots.
  return self.listOwnedAgentRecords(userId);
}

export function canUserAccessAgent(self: AgentStore, userId: string, _role: UserRole, agentId: string): AgentRecord | null {
  const rec = self.getAgentRecord(agentId);
  if (!rec) return null;
  return rec.ownerUserId === userId ? rec : null;
}

export function insertAgent(self: AgentStore, rec: AgentRecord, memberIds: string[] = []): void {
  const tx = self.db.transaction(() => {
    self.db
      .prepare(
        `INSERT INTO agents (
           id, owner_user_id, name, title, description, instructions, role,
           avatar_path, avatar_version, avatar_shape, avatar_color, avatar_style,
           is_active, is_running, is_composing_message, has_unread, unread_count,
           last_viewed_at_ms, last_activity_at_ms, awaiting_user_response_json, active_progress_json,
           notifications_enabled, notify_on_updates_enabled, is_hidden_from_sidebar, origin, is_group,
           voice_json, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.id,
        rec.ownerUserId,
        rec.name,
        rec.title,
        rec.description,
        rec.instructions ?? '',
        rec.role,
        rec.avatarPath,
        rec.avatarVersion,
        rec.avatarShape,
        rec.avatarColor,
        normalizeAvatarStyle(rec.avatarStyle),
        rec.isActive ? 1 : 0,
        rec.isRunning ? 1 : 0,
        rec.isComposingMessage ? 1 : 0,
        rec.hasUnread ? 1 : 0,
        rec.unreadCount,
        rec.lastViewedAtMs,
        rec.lastActivityAtMs,
        rec.awaitingUserResponse === null ? null : JSON.stringify(rec.awaitingUserResponse),
        rec.activeProgress === null ? null : JSON.stringify(rec.activeProgress),
        rec.notificationsEnabled ? 1 : 0,
        rec.notifyOnUpdatesEnabled ? 1 : 0,
        rec.isHiddenFromSidebar ? 1 : 0,
        rec.origin,
        rec.isGroup ? 1 : 0,
        JSON.stringify(rec.voice),
        rec.createdAtMs,
        rec.updatedAtMs,
      );
    if (memberIds.length > 0) {
      const ins = self.db.prepare('INSERT INTO group_members (group_id, member_agent_id, position) VALUES (?, ?, ?)');
      memberIds.forEach((m, idx) => ins.run(rec.id, m, idx));
    }
  });
  tx();
}

export function updateAgentFields(
  self: AgentStore,
  id: string,
  patch: Partial<AgentRecord>,
  runOutcome?: HarmonyRunOutcome,
): AgentRecord | null {
  const cur = self.getAgentRecord(id);
  if (!cur) return null;
  const next: AgentRecord = {
    ...cur,
    ...patch,
    updatedAtMs: patch.updatedAtMs ?? Date.now(),
  };
  self.db
    .prepare(
      `UPDATE agents SET
         name = ?, title = ?, description = ?, instructions = ?, role = ?,
         avatar_path = ?, avatar_version = ?, avatar_shape = ?, avatar_color = ?, avatar_style = ?,
         is_active = ?, is_running = ?, is_composing_message = ?,
         has_unread = ?, unread_count = ?, last_viewed_at_ms = ?, last_activity_at_ms = ?,
         awaiting_user_response_json = ?, active_progress_json = ?,
         notifications_enabled = ?, notify_on_updates_enabled = ?,
         is_hidden_from_sidebar = ?, voice_json = ?, updated_at_ms = ?
       WHERE id = ?`,
    )
    .run(
      next.name,
      next.title,
      next.description,
      next.instructions ?? '',
      next.role,
      next.avatarPath,
      next.avatarVersion,
      next.avatarShape,
      next.avatarColor,
      normalizeAvatarStyle(next.avatarStyle),
      next.isActive ? 1 : 0,
      next.isRunning ? 1 : 0,
      next.isComposingMessage ? 1 : 0,
      next.hasUnread ? 1 : 0,
      next.unreadCount,
      next.lastViewedAtMs,
      next.lastActivityAtMs,
      next.awaitingUserResponse === null ? null : JSON.stringify(next.awaitingUserResponse),
      next.activeProgress === null ? null : JSON.stringify(next.activeProgress),
      next.notificationsEnabled ? 1 : 0,
      next.notifyOnUpdatesEnabled ? 1 : 0,
      next.isHiddenFromSidebar ? 1 : 0,
      JSON.stringify(next.voice),
      next.updatedAtMs,
      id,
    );
  if (cur.isRunning !== next.isRunning) {
    recordHarmonyRunState(self, next.ownerUserId, id, next.isRunning, runOutcome);
  }
  return self.getAgentRecord(id);
}

export function setActiveAgent(self: AgentStore, id: string): void {
  const tx = self.db.transaction(() => {
    const row = self.db.prepare('SELECT owner_user_id FROM agents WHERE id = ?').get(id) as
      | { owner_user_id?: string }
      | undefined;
    if (!row?.owner_user_id) return;
    self.db.prepare('UPDATE agents SET is_active = 0 WHERE owner_user_id = ?').run(row.owner_user_id);
    self.db.prepare('UPDATE agents SET is_active = 1 WHERE id = ?').run(id);
  });
  tx();
}

export function deleteAgents(self: AgentStore, ids: string[]): string[] {
  const deleted: string[] = [];
  const tx = self.db.transaction(() => {
    const del = self.db.prepare('DELETE FROM agents WHERE id = ?');
    const delSettings = self.db.prepare('DELETE FROM host_settings WHERE scope = ?');
    for (const id of ids) {
      const res = del.run(id);
      if (res.changes > 0) {
        delSettings.run(harmonyRunScope(id));
        self.search.removeAgent(id);
        self.deleteMemoryItemsForOwner('agent', id);
        deleted.push(id);
      }
    }
  });
  tx();
  return deleted;
}

export function getGroupMemberIds(self: AgentStore, groupId: string): string[] {
  const rows = self.db
    .prepare('SELECT member_agent_id FROM group_members WHERE group_id = ? ORDER BY position ASC')
    .all(groupId) as { member_agent_id: string }[];
  return rows.map((r) => r.member_agent_id);
}

export function setGroupMembers(self: AgentStore, groupId: string, memberIds: string[]): void {
  const tx = self.db.transaction(() => {
    self.db.prepare('DELETE FROM group_members WHERE group_id = ?').run(groupId);
    const ins = self.db.prepare('INSERT INTO group_members (group_id, member_agent_id, position) VALUES (?, ?, ?)');
    memberIds.forEach((m, idx) => ins.run(groupId, m, idx));
    self.db.prepare('UPDATE agents SET updated_at_ms = ? WHERE id = ?').run(Date.now(), groupId);
  });
  tx();
}

export function toAgentSummary(self: AgentStore, rec: AgentRecord, slimAvatar = false): AgentSummary {
  const tail = self.getTranscriptTail(rec.id, undefined, 48).entries;
  const chatEntries = tail.filter(isChatEntry);
  let newestChat = chatEntries.length > 0 ? chatEntries[chatEntries.length - 1]! : null;
  if (!newestChat) {
    const fallbackRow = self.db
      .prepare(
        `SELECT payload_json FROM transcript_entries
         WHERE agent_id = ? AND branched = 0
           AND kind IN ('message', 'send-message', 'agent-message', 'user-attachment', 'voice-call', 'voice-call-receipt')
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(rec.id) as { payload_json: string } | undefined;
    if (fallbackRow) {
      const parsed = safeJsonParse<TolerantTranscriptEntry | null>(fallbackRow.payload_json, null);
      if (parsed && isChatEntry(parsed)) newestChat = parsed;
    }
  }
  const newestAny = tail.length > 0 ? tail[tail.length - 1]! : null;

  let lastEntry: LastEntry | null = null;
  let lastMessageId: string | null = null;
  let lastMessagePreview: string | null = null;
  let lastMessageAuthorId: string | null = null;
  let lastMessagePreviewSource: 'user' | 'assistant' | null = null;
  let lastMessageAt: number | null = null;

  if (newestChat) {
    lastMessageAt = newestChat.timestampMs ?? null;
    lastMessageId = newestChat.id ?? null;
    const isUserChat =
      newestChat.kind === 'user-attachment' ||
      (newestChat.kind === 'message' && (newestChat as { role?: string }).role === 'user');
    if (isUserChat) {
      lastMessageAuthorId = 'user';
      lastMessagePreviewSource = 'user';
    } else {
      const author = (newestChat as { author?: { id?: string } }).author;
      lastMessageAuthorId = typeof author?.id === 'string' && author.id.length > 0 ? author.id : null;
      lastMessagePreviewSource = 'assistant';
    }

    if (newestChat.kind === 'message') {
      const rawText = String((newestChat as { content?: string }).content ?? '');
      const text = isUserChat ? rawText : stripThinkTagBlocks(rawText);
      lastEntry = { kind: 'text', text: text.slice(0, 300) };
      lastMessagePreview = text.slice(0, 200);
    } else if (newestChat.kind === 'send-message') {
      const msg = (newestChat as { message?: Record<string, unknown> }).message ?? {};
      const msgType = String(msg.type ?? 'text');
      const atts = Array.isArray(msg.attachments) ? (msg.attachments as Record<string, unknown>[]) : [];
      if (msgType === 'image' || atts.length > 0) {
        const counts = new Map<string, number>();
        for (const a of atts) {
          const k = String(a.kind ?? extensionToKind(String(a.fileName ?? ''), String(a.mimeType ?? '')));
          counts.set(k, (counts.get(k) ?? 0) + 1);
        }
        if (counts.size === 0) counts.set('image', 1);
        const kinds = [...counts.entries()].map(([kind, count]) => ({ kind, count }));
        const total = kinds.reduce((acc, k) => acc + k.count, 0);
        lastEntry = { kind: 'attachment', count: total, kinds };
        const nonEmptyStr = (v: unknown): string => (typeof v === 'string' && hasVisibleText(v) ? v.trim() : '');
        const previewText =
          nonEmptyStr(stripThinkTagBlocks(nonEmptyStr(msg.content))) ||
          nonEmptyStr(msg.caption) ||
          nonEmptyStr(atts[0]?.transcript) ||
          `[${kinds[0]?.kind ?? 'attachment'}]`;
        lastMessagePreview = previewText.slice(0, 200);
      } else {
        const rawPreview = stripThinkTagBlocks(String(msg.content ?? msg.text ?? msg.title ?? ''));
        const text = hasVisibleText(rawPreview) ? rawPreview : stripInvisibleChars(rawPreview).trim();
        lastEntry = { kind: 'text', text: text.slice(0, 300) };
        lastMessagePreview = text.slice(0, 200);
      }
    } else if (newestChat.kind === 'user-attachment') {
      const fileName = String((newestChat as { file_name?: string }).file_name ?? 'file');
      const mime = (newestChat as { mimeType?: string }).mimeType;
      const k = extensionToKind(fileName, mime);
      lastEntry = { kind: 'attachment', count: 1, kinds: [{ kind: k, count: 1 }] };
      lastMessagePreview = `[${k}] ${fileName}`;
    } else if (newestChat.kind === 'voice-call' || newestChat.kind === 'voice-call-receipt') {
      const vc = newestChat as { summary?: unknown; durationMs?: unknown };
      const rawSummary = typeof vc.summary === 'string' && vc.summary.trim().length > 0 ? vc.summary.trim() : '';
      const secs =
        typeof vc.durationMs === 'number' && Number.isFinite(vc.durationMs)
          ? Math.max(0, Math.round(vc.durationMs / 1000))
          : 0;
      const summary = rawSummary || `Voice call (${secs}s)`;
      lastEntry = { kind: 'text', text: `[Voice call]: ${summary}`.slice(0, 200) };
      lastMessagePreview = summary.slice(0, 200);
    }
  }

  const sendMessages = tail.filter((e) => e.kind === 'send-message');
  let pushMessageContent: PushMessageContent | null = null;
  if (sendMessages.length >= 2) {
    const pred = sendMessages[sendMessages.length - 2]!;
    const latest = sendMessages[sendMessages.length - 1]! as Record<string, unknown>;
    pushMessageContent = {
      v: 1,
      predecessorMessageId: pred.id ?? '',
      message: {
        kind: 'send-message',
        id: String(latest.id),
        message: (latest.message as Record<string, unknown>) ?? { type: 'text', content: '' },
        ...(latest.author ? { author: latest.author as { id: string; name: string; kind?: string } } : {}),
        ...(typeof latest.replyTo === 'string' ? { replyTo: latest.replyTo } : {}),
        ...(typeof latest.batchId === 'string' ? { batchId: latest.batchId } : {}),
        ...(latest.voice_memo ? { voice_memo: true } : {}),
        timestampMs: Number(latest.timestampMs),
      },
    };
  }

  let avatarDataUrl: string | null = null;
  const hasAvatarFile = Boolean(rec.avatarPath && fs.existsSync(rec.avatarPath));
  if (!slimAvatar && hasAvatarFile && rec.avatarPath) {
    const b64 = fs.readFileSync(rec.avatarPath).toString('base64');
    avatarDataUrl = `data:image/png;base64,${b64}`;
  }

  const pendingAction = derivePendingAction(tail, Date.now());
  const memberIds = rec.isGroup ? self.getGroupMemberIds(rec.id) : [];

  let activeProgress = rec.activeProgress;
  if (activeProgress && typeof activeProgress === 'object') {
    const ap = activeProgress as Record<string, unknown>;
    const storedWorkers =
      typeof ap.runningWorkers === 'number' && Number.isFinite(ap.runningWorkers)
        ? ap.runningWorkers
        : 0;
    const liveWorkersList = self.getLiveWorkersForAgent
      ? self.getLiveWorkersForAgent(rec.id)
      : null;
    const liveWorkers = liveWorkersList ? liveWorkersList.length : storedWorkers;
    const storedJobs =
      typeof ap.runningJobs === 'number' && Number.isFinite(ap.runningJobs)
        ? ap.runningJobs
        : 0;
    const liveJobs = self.getLiveBackgroundJobsForAgent
      ? self.getLiveBackgroundJobsForAgent(rec.id).filter((j) => j.status === 'running').length
      : storedJobs;
    const open = Number(ap.open ?? 0);
    const blocked = Number(ap.blocked ?? 0);
    const pendingApprovals = Number(ap.pendingApprovals ?? 0);
    const planStatus = typeof ap.planStatus === 'string' ? ap.planStatus : '';
    const goalStatus = typeof ap.goalStatus === 'string' ? ap.goalStatus : '';
    const hasLiveStep = Boolean(rec.isRunning && ap.liveStep && typeof ap.liveStep === 'object');
    const hasRetryStep = Boolean(rec.isRunning && ap.retryStep && typeof ap.retryStep === 'object');
    const hasPlanSignal = planStatus === 'awaiting_approval' || planStatus === 'planning';
    const hasGoalSignal = goalStatus === 'active' || goalStatus === 'blocked';
    const hasAwaitingUserSignal = rec.awaitingUserResponse != null;
    const hasAnySignal =
      open > 0 ||
      blocked > 0 ||
      liveWorkers > 0 ||
      liveJobs > 0 ||
      hasLiveStep ||
      hasRetryStep ||
      pendingApprovals > 0 ||
      hasPlanSignal ||
      hasGoalSignal ||
      hasAwaitingUserSignal;
    if (!hasAnySignal) {
      activeProgress = null;
    } else {
      let next: Record<string, unknown> = { ...ap };
      if (!rec.isRunning && next.liveStep !== undefined) {
        delete next.liveStep;
      }
      if (!rec.isRunning && next.retryStep !== undefined) {
        delete next.retryStep;
      }
      const totalBg = liveWorkers + liveJobs;
      const nextLane: 'main' | 'worker' | 'hybrid' | undefined =
        totalBg > 0 && rec.isRunning ? 'hybrid' : totalBg > 0 ? 'worker' : rec.isRunning ? 'main' : undefined;
      if (!rec.isRunning && totalBg === 0 && (ap.phase === 'working' || storedWorkers > 0 || storedJobs > 0)) {
        next = {
          ...next,
          phase:
            pendingApprovals > 0 || planStatus === 'awaiting_approval' || goalStatus === 'blocked' || blocked > 0 || hasAwaitingUserSignal
              ? 'blocked'
              : open > 0 || hasGoalSignal || hasPlanSignal
                ? 'waiting'
                : 'idle',
          runningWorkers: 0,
          runningJobs: 0,
        };
      } else {
        if (self.getLiveWorkersForAgent && liveWorkers !== storedWorkers) {
          next = {
            ...next,
            runningWorkers: liveWorkers,
            ...(liveWorkers > 0 && ap.phase !== 'blocked' ? { phase: 'working' } : {}),
          };
        }
        if (self.getLiveBackgroundJobsForAgent && liveJobs !== storedJobs) {
          next = {
            ...next,
            runningJobs: liveJobs,
            ...(liveJobs > 0 && ap.phase !== 'blocked' ? { phase: 'working' } : {}),
          };
        }
        if (nextLane && next.lane !== nextLane) {
          next = { ...next, lane: nextLane };
        }
      }
      const curSummary = typeof next.summary === 'string' ? next.summary.trim() : '';
      const curTitle = typeof next.title === 'string' ? next.title.trim() : '';
      if (
        (open > 0 || blocked > 0) &&
        (!curTitle || LEGACY_TASK_COUNTER_RE.test(curSummary))
      ) {
        const lead = pickLeadOpenTask(self.listAgentTasks(rec.id));
        const shortTitle = formatTaskShortTitle(lead?.title, 36);
        if (shortTitle) {
          next = {
            ...next,
            title: shortTitle,
            summary: shortTitle,
          };
        }
      }
      activeProgress = next;
    }
  }

  const ownerUser = rec.ownerUserId ? self.getUserById(rec.ownerUserId) : null;
  const avatarSig = hasAvatarFile ? self.signAvatarUrl(rec.id, rec.avatarVersion) : '';
  return {
    id: rec.id,
    name: rec.name,
    title: rec.title,
    description: rec.description,
    instructions: rec.instructions ?? '',
    role: rec.role,
    ownerUserId: rec.ownerUserId,
    ...(ownerUser ? { ownerUsername: ownerUser.username, ownerDisplayName: ownerUser.displayName } : {}),
    avatarDataUrl,
    avatarUrl: hasAvatarFile ? `/avatars/${encodeURIComponent(rec.id)}?v=${rec.avatarVersion}&sig=${avatarSig}` : null,
    avatarVersion: hasAvatarFile ? rec.avatarVersion : null,
    avatarShape: rec.avatarShape,
    avatarColor: rec.avatarColor,
    avatarStyle: normalizeAvatarStyle(rec.avatarStyle),
    createdAt: rec.createdAtMs,
    createdAtMs: rec.createdAtMs,
    updatedAt: rec.updatedAtMs,
    updatedAtMs: rec.updatedAtMs,
    isActive: rec.isActive,
    isRunning: rec.isRunning,
    isComposingMessage: rec.isComposingMessage,
    lastEntry,
    lastMessageId,
    lastMessagePreview,
    lastMessagePreviewSource,
    lastMessageAuthorId,
    lastMessageAt,
    pushMessageContent,
    newestEntryId: newestAny?.id ?? null,
    hasUnread: rec.hasUnread,
    unreadCount: rec.unreadCount,
    unreadThreadCount: 0,
    snapshotEpoch: self.snapshotEpoch,
    snapshotSeq: self.nextSnapshotSeq(),
    lastViewedAt: rec.lastViewedAtMs,
    lastActivityAt: rec.lastActivityAtMs || rec.updatedAtMs,
    awaitingUserResponse: rec.awaitingUserResponse,
    pendingAction,
    activeProgress,
    notificationsEnabled: rec.notificationsEnabled,
    notifyOnUpdatesEnabled: rec.notifyOnUpdatesEnabled,
    isHiddenFromSidebar: rec.isHiddenFromSidebar,
    origin: rec.origin,
    isMain: self.getMainAgentId(rec.ownerUserId) === rec.id,
    isGroup: rec.isGroup,
    memberIds,
  };
}

export function getMainAgentId(self: AgentStore, userId: string): string | null {
  const row = self.db
    .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
    .get(`user:${userId}`) as { settings_json: string } | undefined;
  if (!row) return null;
  const parsed = safeJsonParse<Record<string, unknown>>(row.settings_json, {});
  return typeof parsed.mainAgentId === 'string' && parsed.mainAgentId.trim()
    ? parsed.mainAgentId.trim()
    : null;
}

export function setMainAgentId(self: AgentStore, userId: string, agentId: string | null): void {
  const now = Date.now();
  const row = self.db
    .prepare('SELECT settings_json FROM host_settings WHERE scope = ?')
    .get(`user:${userId}`) as { settings_json: string } | undefined;
  const cur = safeJsonParse<Record<string, unknown>>(row?.settings_json, {});
  cur.mainAgentId = agentId;
  self.db
    .prepare(
      'INSERT INTO host_settings (scope, settings_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET settings_json = excluded.settings_json, updated_at_ms = excluded.updated_at_ms',
    )
    .run(`user:${userId}`, JSON.stringify(cur), now);
}

export function listTrays(self: AgentStore, userId: string) {
  const rows = self.db
    .prepare('SELECT * FROM trays WHERE user_id = ? AND COALESCE(dismissed, 0) = 0 ORDER BY created_at_ms DESC')
    .all(userId) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    agentId: r.agent_id ? String(r.agent_id) : null,
    category: String(r.category ?? r.kind ?? 'system'),
    severity: (r.severity === 'info' || r.severity === 'error' ? r.severity : 'warning') as 'info' | 'warning' | 'error',
    kind: String(r.kind ?? r.category ?? 'system'),
    title: String(r.title ?? ''),
    body: String(r.body ?? ''),
    resourceId: r.resource_id ? String(r.resource_id) : null,
    actionLabel: r.action_label ? String(r.action_label) : null,
    deepLink: r.deep_link ? String(r.deep_link) : null,
    dismissed: Boolean(r.dismissed),
    createdAtMs: Number(r.created_at_ms),
  }));
}

export function addTray(self: AgentStore, params: {
    userId: string;
    agentId?: string | null;
    category: string;
    severity?: 'info' | 'warning' | 'error';
    title: string;
    body: string;
    resourceId?: string | null;
    actionLabel?: string | null;
    deepLink?: string | null;
  }): string {
  const now = Date.now();
  const resourceId =
    typeof params.resourceId === 'string' && params.resourceId.trim()
      ? params.resourceId.trim()
      : null;
  if (resourceId !== null) {
    const existing = self.db
      .prepare(
        `SELECT id FROM trays
         WHERE user_id = ? AND category = ? AND resource_id = ? AND COALESCE(dismissed, 0) = 0
         ORDER BY created_at_ms DESC, rowid DESC`,
      )
      .all(params.userId, params.category, resourceId) as Array<{ id: string }>;
    if (existing.length > 0) {
      const keepId = String(existing[0]!.id);
      self.db
        .prepare(
          `UPDATE trays
           SET agent_id = ?, title = ?, body = ?, kind = ?, severity = ?, action_label = ?, deep_link = ?, created_at_ms = ?
           WHERE id = ? AND user_id = ?`,
        )
        .run(
          params.agentId ?? null,
          params.title,
          params.body,
          params.category,
          params.severity ?? 'warning',
          params.actionLabel ?? null,
          params.deepLink ?? null,
          now,
          keepId,
          params.userId,
        );
      if (existing.length > 1) {
        self.db
          .prepare(
            `UPDATE trays
             SET dismissed = 1
             WHERE user_id = ? AND category = ? AND resource_id = ? AND COALESCE(dismissed, 0) = 0 AND id <> ?`,
          )
          .run(params.userId, params.category, resourceId, keepId);
      }
      return keepId;
    }
  }
  const id = `tray-${uuid().slice(0, 12)}`;
  self.db
    .prepare(
      `INSERT INTO trays (id, user_id, agent_id, title, body, kind, category, severity, resource_id, action_label, deep_link, dismissed, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(
      id,
      params.userId,
      params.agentId ?? null,
      params.title,
      params.body,
      params.category,
      params.category,
      params.severity ?? 'warning',
      resourceId,
      params.actionLabel ?? null,
      params.deepLink ?? null,
      now,
    );
  return id;
}

export function dismissTray(self: AgentStore, userId: string, trayId: string): void {
  self.db.prepare('UPDATE trays SET dismissed = 1 WHERE id = ? AND user_id = ?').run(trayId, userId);
}

export function clearTrays(self: AgentStore, userId: string): void {
  self.db.prepare('UPDATE trays SET dismissed = 1 WHERE user_id = ?').run(userId);
}

function mapAgentRecord(self: AgentStore, r: Record<string, unknown>): AgentRecord {
  return {
    id: String(r.id),
    ownerUserId: String(r.owner_user_id),
    name: String(r.name),
    title: String(r.title ?? ''),
    description: String(r.description ?? ''),
    instructions: typeof r.instructions === 'string' ? r.instructions : '',
    role: String(r.role ?? 'assistant'),
    avatarPath: typeof r.avatar_path === 'string' ? r.avatar_path : null,
    avatarVersion: Number(r.avatar_version ?? 1),
    avatarShape: String(r.avatar_shape ?? 'circle'),
    avatarColor: String(r.avatar_color ?? 'blue'),
    avatarStyle: normalizeAvatarStyle(typeof r.avatar_style === 'string' ? r.avatar_style : undefined),
    isActive: Boolean(r.is_active),
    isRunning: Boolean(r.is_running),
    isComposingMessage: Boolean(r.is_composing_message),
    hasUnread: Boolean(r.has_unread),
    unreadCount: Number(r.unread_count ?? 0),
    lastViewedAtMs: Number(r.last_viewed_at_ms ?? 0),
    lastActivityAtMs: Number(r.last_activity_at_ms ?? 0),
    awaitingUserResponse: r.awaiting_user_response_json
      ? safeJsonParse(String(r.awaiting_user_response_json), null)
      : null,
    activeProgress: r.active_progress_json
      ? safeJsonParse(String(r.active_progress_json), null)
      : null,
    notificationsEnabled: Boolean(r.notifications_enabled),
    notifyOnUpdatesEnabled: Boolean(r.notify_on_updates_enabled),
    isHiddenFromSidebar: Boolean(r.is_hidden_from_sidebar),
    origin: String(r.origin ?? 'user'),
    isGroup: Boolean(r.is_group),
    voice: safeJsonParse(String(r.voice_json ?? '{}'), {}),
    currentTopicEpoch: Number(r.current_topic_epoch ?? 0),
    createdAtMs: Number(r.created_at_ms),
    updatedAtMs: Number(r.updated_at_ms),
  };
}
