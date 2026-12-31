import { createHash } from 'node:crypto';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { ScenarioKey } from '@rokbot/protocol';
import type { EventBus } from '../events/bus.js';
import type { ConnectorsManager } from '../connectors/manager.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import { INTERNAL_PEER_CHANNEL, isInternalPeerEntry } from '../storage/db-helpers.js';
import { uuid } from '../util/ids.js';
import type { BackgroundJobManager, SubagentRuntime } from './engine/index.js';
import { groupRelayNotice } from './group-orchestrator.js';
import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import type { ModelRouter } from './router.js';
import type {
  AgentMessageDispatchFn,
  AgentMessageDispatchParams,
  AgentMessageDispatchResult,
} from './tools/types.js';
import type { TurnLifecycle } from './turn-lifecycle.js';
import type { WorkerActivity } from './worker-activity.js';
import type { WorkerLoop } from './worker-loop.js';

interface AgentMessagesDeps {
  db: Pick<HostDatabase,
    'getAgentRecord' | 'listAgentRecordsForUser' | 'getTranscriptTail' | 'getGroupMemberIds' |
    'appendTranscriptEntry' | 'updateAgentFields' | 'toAgentSummary'> &
    Partial<Pick<HostDatabase, 'db' | 'recordSecurityAudit'>>;
  bus: Pick<EventBus, 'publish' | 'hasForegroundClient'>;
  turns: Pick<TurnLifecycle, 'current'>;
  router?: Pick<ModelRouter, 'resolveCandidates' | 'resolveReviewRoute'>;
  connectors?: Pick<ConnectorsManager, 'recordAudit'>;
  lastObservedContext?: Map<string, { model?: string; providerId?: string }>;
  runHiddenTurn: (agentId: string, userId: string, prompt: string, opts: { role?: 'parent'; groupSpeakerIds?: string[]; contextNotice: boolean }) => Promise<void>;
  runFollowUpTurn: (agentId: string, userId: string, prompt: string, opts: { preserveUnread: boolean; scenario?: ScenarioKey }) => void;
  executeSubagentLoop?: WorkerLoop['executeSubagentLoop'];
  subagents?: Pick<SubagentRuntime, 'getSubagent' | 'listRunningSubagents' | 'hasRunningInConversation'>;
  workerActivity?: Pick<WorkerActivity, 'backgroundWakeSkip'>;
  backgroundJobs?: Pick<BackgroundJobManager, 'listJobs'>;
  drainAgent?: (agentId: string) => Promise<void>;
  hasPendingWakeup?: (agentId: string) => boolean;
  isAgentBusy?: (agentId: string) => boolean;
}

const DEFAULT_AWAIT_TIMEOUT_MS = 60_000;
const MIN_AWAIT_TIMEOUT_MS = 50;
const MAX_AWAIT_TIMEOUT_MS = 300_000;
const LATE_RESULT_MAX_WAIT_MS = 10 * 60_000;
const INTERNAL_DUP_WINDOW_MS = 10_000;
const INTERNAL_DUP_PRUNE_MS = 60_000;
const MAX_INTERNAL_DISPATCH_ENTRIES = 1024;
const MAX_RESET_GENERATION_ENTRIES = 1024;

function hashInternalDispatchKey(senderId: string, targetId: string, text: string): string {
  return createHash('sha256')
    .update(`${senderId.length}:${senderId}\0${targetId.length}:${targetId}\0${text}`)
    .digest('hex');
}

function clampAwaitTimeoutMs(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_AWAIT_TIMEOUT_MS;
  return Math.max(MIN_AWAIT_TIMEOUT_MS, Math.min(MAX_AWAIT_TIMEOUT_MS, Math.floor(raw)));
}

function extractEntryText(entry: TolerantTranscriptEntry): string | null {
  if (entry.kind === 'send-message') {
    const msg = (entry as { message?: { type?: string; content?: unknown } }).message;
    if (msg?.type === 'text' && typeof msg.content === 'string') {
      const trimmed = msg.content.trim();
      return trimmed || null;
    }
    return null;
  }
  if (entry.kind === 'message') {
    const msg = entry as { role?: string; fromAgent?: unknown; toAgent?: unknown; content?: unknown };
    if (msg.role === 'assistant' && !msg.fromAgent && !msg.toAgent && typeof msg.content === 'string') {
      const trimmed = msg.content.trim();
      return trimmed || null;
    }
  }
  return null;
}

/** Deliver a peer message in a shared group, to private transcripts, or via an internal silent task channel. */
export class AgentMessages {
  private readonly recentInternalDispatches = new Map<string, { ts: number; senderId: string; targetId: string }>();
  private readonly resetGenerations = new Map<string, number>();
  private readonly activeSyncVisibleAwaits = new Map<string, number>();
  private readonly pendingVisibleContinuations = new Map<string, number>();
  private readonly stopController = new AbortController();
  private stopped = false;

  constructor(private readonly deps: AgentMessagesDeps) {}

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.stopController.abort();
  }

  invalidateAgent(agentId: string, opts?: { deleted?: boolean }): void {
    const isDeleted = opts?.deleted === true || !this.deps.db.getAgentRecord(agentId);
    if (isDeleted) {
      this.resetGenerations.delete(agentId);
    } else {
      const nextGen = this.getGeneration(agentId) + 1;
      this.resetGenerations.delete(agentId);
      this.resetGenerations.set(agentId, nextGen);
      if (this.resetGenerations.size > MAX_RESET_GENERATION_ENTRIES) {
        for (const id of this.resetGenerations.keys()) {
          if (id !== agentId && !this.deps.db.getAgentRecord(id)) {
            this.resetGenerations.delete(id);
          }
        }
        while (this.resetGenerations.size > MAX_RESET_GENERATION_ENTRIES) {
          const oldest = this.resetGenerations.keys().next().value;
          if (oldest === undefined) break;
          this.resetGenerations.delete(oldest);
        }
      }
    }
    for (const [key, entry] of this.recentInternalDispatches) {
      if (entry.senderId === agentId || entry.targetId === agentId) {
        this.recentInternalDispatches.delete(key);
      }
    }
  }

  private getGeneration(agentId: string): number {
    return this.resetGenerations.get(agentId) ?? 0;
  }

  private resolveTarget(sender: AgentRecord, params: Pick<AgentMessageDispatchParams, 'toAgentId' | 'toAgentName' | 'userId'>): AgentRecord | null {
    let target: AgentRecord | null = null;
    if (params.toAgentId) {
      target = this.deps.db.getAgentRecord(params.toAgentId);
    } else if (params.toAgentName) {
      const needle = params.toAgentName.trim().toLowerCase();
      const candidates = this.deps.db.listAgentRecordsForUser(sender.ownerUserId, 'member');
      target = candidates.find((a) => a.name.toLowerCase() === needle) ?? null;
    }
    if (!target || (target.ownerUserId !== sender.ownerUserId && target.ownerUserId !== params.userId)) {
      return null;
    }
    return target;
  }

  private pruneExpiredInternalDispatches(now: number): void {
    for (const [k, entry] of this.recentInternalDispatches) {
      if (now - entry.ts >= INTERNAL_DUP_PRUNE_MS) {
        this.recentInternalDispatches.delete(k);
      }
    }
  }

  private hasRecentInternalDuplicate(senderId: string, targetId: string, text: string, now: number): boolean {
    this.pruneExpiredInternalDispatches(now);
    const key = hashInternalDispatchKey(senderId, targetId, text);
    const prev = this.recentInternalDispatches.get(key);
    return prev !== undefined && now - prev.ts < INTERNAL_DUP_WINDOW_MS;
  }

  private recordInternalDispatch(senderId: string, targetId: string, text: string, now: number): void {
    this.pruneExpiredInternalDispatches(now);
    const key = hashInternalDispatchKey(senderId, targetId, text);
    if (this.recentInternalDispatches.has(key)) {
      this.recentInternalDispatches.delete(key);
    }
    while (this.recentInternalDispatches.size >= MAX_INTERNAL_DISPATCH_ENTRIES) {
      const oldest = this.recentInternalDispatches.keys().next().value;
      if (oldest === undefined) break;
      this.recentInternalDispatches.delete(oldest);
    }
    this.recentInternalDispatches.set(key, { ts: now, senderId, targetId });
  }

  private recordInternalExchangeEntry(
    agent: AgentRecord,
    fields: {
      content: string;
      fromAgent?: { id: string; name: string; kind: 'agent' };
      toAgent?: { id: string; name: string; kind: 'agent' };
      timestampMs: number;
    },
  ): TolerantTranscriptEntry {
    const entry = this.deps.db.appendTranscriptEntry(agent.id, {
      kind: 'message',
      id: `msg-${uuid().slice(0, 12)}`,
      role: 'assistant',
      content: fields.content,
      ...(fields.fromAgent ? { fromAgent: fields.fromAgent } : {}),
      ...(fields.toAgent ? { toAgent: fields.toAgent } : {}),
      channel: INTERNAL_PEER_CHANNEL,
      isStreaming: false,
      timestampMs: fields.timestampMs,
    });
    this.deps.bus.publish(
      'transcript',
      { type: 'appended', agentId: agent.id, entry },
      { ownerUserId: agent.ownerUserId, agentId: agent.id },
    );
    return entry;
  }

  appendGroupPost(
    group: AgentRecord,
    author: { id: string; name: string },
    content: string,
    replyTo?: string,
  ): TolerantTranscriptEntry {
    const entry = this.deps.db.appendTranscriptEntry(group.id, {
      kind: 'send-message',
      id: `send-${uuid().slice(0, 12)}`,
      streaming: false,
      author: { id: author.id, name: author.name, kind: 'agent' },
      ...(replyTo ? { replyTo } : {}),
      message: { type: 'text', content },
      timestampMs: Date.now(),
    });
    this.deps.bus.publish(
      'transcript',
      { type: 'appended', agentId: group.id, entry },
      { ownerUserId: group.ownerUserId, agentId: group.id },
    );
    return entry;
  }

  private evaluateReviewModels(
    sender: AgentRecord,
    target: AgentRecord,
    params: AgentMessageDispatchParams,
    effectiveScenario: ScenarioKey | undefined,
  ): Pick<AgentMessageDispatchResult, 'warning' | 'sameModelReview' | 'builderModel' | 'reviewerModel'> {
    if (params.purpose !== 'review' || !this.deps.router) return {};
    const callerConvId = params.conversationAgentId || sender.id;
    const obs = this.deps.lastObservedContext?.get(callerConvId);
    const builderCand = params.callerModel
      ? { providerId: params.callerModel.providerId, model: params.callerModel.model }
      : obs?.model && obs?.providerId
        ? { providerId: obs.providerId, model: obs.model }
        : (() => {
            const c = this.deps.router!.resolveCandidates(sender.id)[0];
            return c ? { providerId: c.providerId, model: c.model } : undefined;
          })();
    const revCand = this.deps.router.resolveCandidates(target.id, effectiveScenario)[0];
    const reviewerModel = revCand ? { providerId: revCand.providerId, model: revCand.model } : undefined;
    const sameModel = Boolean(
      builderCand &&
        reviewerModel &&
        builderCand.providerId.trim().toLowerCase() === reviewerModel.providerId.trim().toLowerCase() &&
        builderCand.model.trim().toLowerCase() === reviewerModel.model.trim().toLowerCase(),
    );
    const warning = sameModel
      ? 'Reviewer uses the same model as builder; independent review recommended'
      : undefined;
    this.deps.connectors?.recordAudit({
      agentId: sender.id,
      toolName: 'message_agent',
      command: `review:${target.id}`,
      decision: 'allow',
      reason: sameModel
        ? `same-model review warning: ${builderCand?.providerId}/${builderCand?.model} -> ${reviewerModel?.providerId}/${reviewerModel?.model}`
        : `independent review dispatched: ${builderCand?.providerId ?? 'unknown'}/${builderCand?.model ?? 'unknown'} -> ${reviewerModel?.providerId ?? 'unknown'}/${reviewerModel?.model ?? 'unknown'}`,
    });
    this.deps.db.recordSecurityAudit?.({
      eventType: sameModel ? 'review.same_model_warning' : 'review.dispatched',
      actorUserId: params.userId,
      targetId: target.id,
      outcome: 'allow',
      detail: {
        fromAgentId: sender.id,
        toAgentId: target.id,
        purpose: 'review',
        sameModelReview: sameModel,
        builderModel: builderCand ?? null,
        reviewerModel: reviewerModel ?? null,
      },
    });
    return {
      sameModelReview: sameModel,
      ...(warning ? { warning } : {}),
      ...(builderCand ? { builderModel: builderCand } : {}),
      ...(reviewerModel ? { reviewerModel } : {}),
    };
  }

  sendAgentMessage(params: Parameters<AgentMessageDispatchFn>[0]): ReturnType<AgentMessageDispatchFn> {
    const sender = this.deps.db.getAgentRecord(params.fromAgentId);
    if (!sender) return { ok: false, error: `unknown sender agent: ${params.fromAgentId}` };

    const target = this.resolveTarget(sender, params);
    if (!target) {
      return { ok: false, error: 'Target agent not found' };
    }
    if (target.id === sender.id) {
      return { ok: false, error: 'Cannot send message to self' };
    }

    let text = params.message.trim();
    if (!text) return { ok: false, error: 'message is required' };

    const now = Date.now();
    const recentEntries = this.deps.db.getTranscriptTail(sender.id, undefined, 24).entries;
    let checkedIncoming = false;
    let checkedOutbound = false;
    for (let i = recentEntries.length - 1; i >= 0 && (!checkedIncoming || !checkedOutbound); i--) {
      const entry = recentEntries[i];
      if (!entry || entry.kind !== 'message' || isInternalPeerEntry(entry)) continue;
      const entryTs = typeof entry.timestampMs === 'number' ? entry.timestampMs : 0;
      const entryContent =
        typeof (entry as { content?: unknown }).content === 'string'
          ? (entry as { content: string }).content.trim()
          : '';
      const fromId = (entry as { fromAgent?: { id?: string } }).fromAgent?.id;
      const toId = (entry as { toAgent?: { id?: string } }).toAgent?.id;
      if (!checkedIncoming && fromId === target.id) {
        checkedIncoming = true;
        if (entryTs > 0 && now - entryTs < 10 * 60_000 && text === entryContent) {
          const fallback = params.fallbackContent?.trim();
          if (fallback && fallback !== entryContent) {
            text = fallback;
          } else {
            return {
              ok: false,
              error: 'Refused to echo back the exact incoming message verbatim to its sender. Send your actual response or result instead.',
            };
          }
        }
      }
      if (!checkedOutbound && toId === target.id) {
        checkedOutbound = true;
        if (entryTs > 0 && now - entryTs < 10_000 && text === entryContent) {
          return {
            ok: false,
            error: 'Duplicate message to the same agent suppressed within 10s window.',
          };
        }
      }
    }

    // Work between members of a group happens in the group, where the user can follow it: from a group
    // turn, a message to another member is posted there as an @mention instead of to its 1:1 chat.
    const room = params.conversationAgentId ? this.deps.db.getAgentRecord(params.conversationAgentId) : null;
    if (room?.isGroup && params.dispatchTurn !== false) {
      const memberIds = this.deps.db.getGroupMemberIds(room.id);
      if (memberIds.includes(sender.id) && memberIds.includes(target.id)) {
        const entry = this.appendGroupPost(room, sender, `@${target.name} ${text}`);
        // The running group turn hands over to the members its posts mention. Without one, start it.
        if (!this.deps.turns.current(room.id)) {
          void this.deps.runHiddenTurn(room.id, params.userId, groupRelayNotice([sender.name]), {
            contextNotice: true,
            groupSpeakerIds: [target.id],
          });
        }
        return { ok: true, fromAgentId: sender.id, toAgentId: target.id, senderEntryId: entry.id, dispatched: true, groupRelay: true };
      }
    }

    const fromAgent = { id: sender.id, name: sender.name, kind: 'agent' as const };
    const toAgent = { id: target.id, name: target.name, kind: 'agent' as const };

    const syncAwaitActive = (this.activeSyncVisibleAwaits.get(`${target.id}\0${sender.id}`) ?? 0) > 0;
    const shouldDispatch = params.dispatchTurn !== false && !syncAwaitActive;
    const activeForegroundView = Boolean(target.isActive && this.deps.bus.hasForegroundClient(target.ownerUserId));
    const markTargetUnreadNow = !shouldDispatch && !activeForegroundView;

    const writeDbChanges = () => {
      const senderEntry = this.deps.db.appendTranscriptEntry(sender.id, {
        kind: 'message',
        id: `msg-${uuid().slice(0, 12)}`,
        role: 'assistant',
        content: text,
        toAgent,
        isStreaming: false,
        timestampMs: now,
      });
      const recipientEntry = this.deps.db.appendTranscriptEntry(target.id, {
        kind: 'message',
        id: `msg-${uuid().slice(0, 12)}`,
        role: 'assistant',
        content: text,
        fromAgent,
        isStreaming: false,
        timestampMs: now,
      });
      let updatedSender: AgentRecord | null = null;
      let updatedTarget: AgentRecord | null = null;
      if (this.deps.db.db) {
        this.deps.db.db
          .prepare('UPDATE agents SET last_activity_at_ms = ?, updated_at_ms = ? WHERE id = ?')
          .run(now, now, sender.id);
        updatedSender = this.deps.db.getAgentRecord(sender.id);
        if (markTargetUnreadNow) {
          this.deps.db.db
            .prepare(
              'UPDATE agents SET last_activity_at_ms = ?, has_unread = 1, unread_count = unread_count + 1, updated_at_ms = ? WHERE id = ?',
            )
            .run(now, now, target.id);
        } else {
          this.deps.db.db
            .prepare('UPDATE agents SET last_activity_at_ms = ?, updated_at_ms = ? WHERE id = ?')
            .run(now, now, target.id);
        }
        updatedTarget = this.deps.db.getAgentRecord(target.id);
      } else {
        updatedSender = this.deps.db.updateAgentFields(sender.id, { lastActivityAtMs: now });
        updatedTarget = this.deps.db.updateAgentFields(target.id, {
          lastActivityAtMs: now,
          ...(markTargetUnreadNow ? { hasUnread: true, unreadCount: target.unreadCount + 1 } : {}),
        });
      }
      return { senderEntry, recipientEntry, updatedSender, updatedTarget };
    };

    const { senderEntry, recipientEntry, updatedSender, updatedTarget } = this.deps.db.db
      ? this.deps.db.db.transaction(writeDbChanges)()
      : writeDbChanges();

    this.deps.bus.publish('transcript', { type: 'appended', agentId: sender.id, entry: senderEntry }, { ownerUserId: sender.ownerUserId, agentId: sender.id });
    if (updatedSender) {
      this.deps.bus.publish('agent-upserted', { activeAgentId: sender.id, agent: this.deps.db.toAgentSummary(updatedSender, false) }, { ownerUserId: updatedSender.ownerUserId, agentId: sender.id });
    }
    this.deps.bus.publish('transcript', { type: 'appended', agentId: target.id, entry: recipientEntry }, { ownerUserId: target.ownerUserId, agentId: target.id });
    if (updatedTarget) {
      this.deps.bus.publish('agent-upserted', { activeAgentId: target.id, agent: this.deps.db.toAgentSummary(updatedTarget, false) }, { ownerUserId: updatedTarget.ownerUserId, agentId: target.id });
    }

    const hasDedicatedReview =
      params.purpose === 'review' && Boolean(this.deps.router?.resolveReviewRoute(target.id).hasDedicatedRoute);
    const effectiveScenario: ScenarioKey | undefined = hasDedicatedReview ? 'review' : undefined;
    const reviewMeta = this.evaluateReviewModels(sender, target, params, effectiveScenario);

    if (shouldDispatch) {
      this.deps.runFollowUpTurn(target.id, target.ownerUserId, text, {
        preserveUnread: true,
        ...(effectiveScenario ? { scenario: effectiveScenario } : {}),
      });
    }

    return {
      ok: true,
      fromAgentId: sender.id,
      toAgentId: target.id,
      senderEntryId: senderEntry.id,
      recipientEntryId: recipientEntry.id,
      dispatched: shouldDispatch,
      ...reviewMeta,
    };
  }

  async dispatchAsync(params: AgentMessageDispatchParams): Promise<AgentMessageDispatchResult> {
    if (params.internal) {
      return this.dispatchInternalPeerTask(params);
    }
    if (params.awaitResult) {
      return this.dispatchVisibleAndAwait(params);
    }
    return this.sendAgentMessage(params);
  }

  async dispatchInternalPeerTask(params: AgentMessageDispatchParams): Promise<AgentMessageDispatchResult> {
    if (!this.deps.executeSubagentLoop || !this.deps.subagents) {
      return { ok: false, error: 'Internal peer dispatch is not configured', internal: true };
    }
    const sender = this.deps.db.getAgentRecord(params.fromAgentId);
    if (!sender) return { ok: false, error: `unknown sender agent: ${params.fromAgentId}`, internal: true };

    const target = this.resolveTarget(sender, params);
    if (!target) {
      return { ok: false, error: 'Target agent not found', internal: true };
    }
    if (target.id === sender.id) {
      return { ok: false, error: 'Cannot send message to self', internal: true };
    }
    if (target.isGroup) {
      return { ok: false, error: 'Internal peer dispatch requires a single target bot, not a group', internal: true };
    }

    const text = params.message.trim();
    if (!text) return { ok: false, error: 'message is required', internal: true };

    const now = Date.now();
    if (this.hasRecentInternalDuplicate(sender.id, target.id, text, now)) {
      return {
        ok: false,
        error: 'Duplicate internal dispatch to the same agent suppressed within 10s window.',
        internal: true,
      };
    }

    const room = params.conversationAgentId ? this.deps.db.getAgentRecord(params.conversationAgentId) : null;
    const callerConvId = room ? room.id : sender.id;
    const shouldAwait = params.awaitResult !== false;
    const senderGen = this.getGeneration(sender.id);
    const targetGen = this.getGeneration(target.id);

    const hasDedicatedReview =
      params.purpose === 'review' && Boolean(this.deps.router?.resolveReviewRoute(target.id).hasDedicatedRoute);
    const effectiveScenario: ScenarioKey | undefined = hasDedicatedReview ? 'review' : 'subagent';
    const reviewMeta = this.evaluateReviewModels(sender, target, params, effectiveScenario);

    const handle = this.deps.executeSubagentLoop({
      // Caller owns lifecycle (await/steer/stop/interrupt); target executes via peerDelegation.targetAgentId.
      parentAgentId: sender.id,
      conversationAgentId: callerConvId,
      userId: params.userId,
      prompt: text,
      subagentType: 'generalPurpose',
      background: true,
      wakeParent: true,
      fork: false,
      bubbleApprovals: false,
      ...(hasDedicatedReview ? { scenario: 'review' as const } : {}),
      peerDelegation: {
        callerAgentId: sender.id,
        callerAgentName: sender.name,
        targetAgentId: target.id,
        targetAgentName: target.name,
        internal: true,
      },
    });

    if (handle.record.status === 'error') {
      return {
        ok: false,
        error: handle.record.error ?? 'Internal peer dispatch rejected',
        internal: true,
      };
    }

    // Record duplicate suppression key only after admission succeeds so rejected calls can retry.
    this.recordInternalDispatch(sender.id, target.id, text, now);

    // Record private exchange history on sender and target only (never on a group room),
    // without touching unread counts, lastActivityAtMs, agent-upserted, or activity-inbox.
    const fromAgent = { id: sender.id, name: sender.name, kind: 'agent' as const };
    const toAgent = { id: target.id, name: target.name, kind: 'agent' as const };
    const senderEntry = this.recordInternalExchangeEntry(sender, {
      content: text,
      toAgent,
      timestampMs: now,
    });
    const recipientEntry = this.recordInternalExchangeEntry(target, {
      content: text,
      fromAgent,
      timestampMs: now,
    });

    let replyRecorded = false;
    const recordReplyOnce = (settled: Awaited<typeof handle.promise>) => {
      if (replyRecorded) return;
      replyRecorded = true;
      if (this.stopped || this.deps.subagents?.getSubagent(handle.record.id)?.status === 'aborted') {
        return;
      }
      const rawBody = settled.ok ? (settled.result ?? '') : (settled.error || settled.result || '');
      const replyText = stripThinkTagBlocks(rawBody).trim();
      if (!replyText) return;
      const settledAt = Date.now();
      try {
        if (this.getGeneration(sender.id) === senderGen) {
          const latestSender = this.deps.db.getAgentRecord(sender.id);
          if (latestSender) {
            this.recordInternalExchangeEntry(latestSender, {
              content: replyText,
              fromAgent: toAgent,
              timestampMs: settledAt,
            });
          }
        }
        if (this.getGeneration(target.id) === targetGen) {
          const latestTarget = this.deps.db.getAgentRecord(target.id);
          if (latestTarget) {
            this.recordInternalExchangeEntry(latestTarget, {
              content: replyText,
              toAgent: fromAgent,
              timestampMs: settledAt,
            });
          }
        }
      } catch {
        // best-effort exchange persistence during shutdown/closed DB
      }
    };
    void handle.promise.then((settled) => {
      recordReplyOnce(settled);
    }).catch(() => {
      // non-fatal late settlement error
    });

    if (!shouldAwait) {
      return {
        ok: true,
        status: 'pending',
        internal: true,
        dispatched: true,
        fromAgentId: sender.id,
        toAgentId: target.id,
        senderEntryId: senderEntry.id,
        recipientEntryId: recipientEntry.id,
        subagentId: handle.record.id,
        ...reviewMeta,
        note: 'Dispatched internally in background. Do NOT poll — the final result will be delivered automatically when finished.',
      };
    }

    if (params.signal?.aborted) {
      return {
        ok: true,
        status: 'pending',
        internal: true,
        dispatched: true,
        fromAgentId: sender.id,
        toAgentId: target.id,
        senderEntryId: senderEntry.id,
        recipientEntryId: recipientEntry.id,
        subagentId: handle.record.id,
        note: 'Wait aborted; target bot continues in background and the final result will be delivered automatically when finished.',
      };
    }

    // Add synchronously before awaiting so fast completion never fires a duplicate wakeup turn.
    this.deps.workerActivity?.backgroundWakeSkip.add(handle.record.id);

    const timeoutMs = clampAwaitTimeoutMs(params.timeoutMs);
    const callerGen = this.getGeneration(callerConvId);
    const TIMEOUT = Symbol('timeout');
    const ABORTED = Symbol('aborted');
    let skippedReleasedOnAbort = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let raced: Awaited<typeof handle.promise> | typeof TIMEOUT | typeof ABORTED;
    try {
      const racers: Array<Promise<Awaited<typeof handle.promise> | typeof TIMEOUT | typeof ABORTED>> = [
        handle.promise,
        new Promise<typeof TIMEOUT>((resolve) => {
          timer = setTimeout(() => resolve(TIMEOUT), timeoutMs);
          timer.unref?.();
        }),
      ];
      if (params.signal) {
        racers.push(
          new Promise<typeof ABORTED>((resolve) => {
            onAbort = () => {
              // Release synchronously so a racing settle() does not drop the wakeup.
              skippedReleasedOnAbort =
                this.deps.workerActivity?.backgroundWakeSkip.delete(handle.record.id) ?? false;
              resolve(ABORTED);
            };
            if (params.signal!.aborted) {
              onAbort();
            } else {
              params.signal!.addEventListener('abort', onAbort, { once: true });
            }
          }),
        );
      }
      raced = await Promise.race(racers);
    } finally {
      if (timer) clearTimeout(timer);
      if (params.signal && onAbort) {
        params.signal.removeEventListener('abort', onAbort);
      }
    }

    if (raced !== TIMEOUT && raced !== ABORTED) {
      recordReplyOnce(raced);
      return {
        ok: raced.ok,
        status: raced.ok ? 'completed' : 'error',
        internal: true,
        dispatched: true,
        fromAgentId: sender.id,
        toAgentId: target.id,
        senderEntryId: senderEntry.id,
        recipientEntryId: recipientEntry.id,
        subagentId: handle.record.id,
        result: raced.result,
        ...reviewMeta,
        ...(raced.error ? { error: raced.error } : {}),
      };
    }

    const live = this.deps.subagents.getSubagent(handle.record.id);
    if (raced === ABORTED) {
      if (live && live.status === 'running') {
        this.deps.workerActivity?.backgroundWakeSkip.delete(handle.record.id);
      } else if (
        !skippedReleasedOnAbort &&
        !this.stopped &&
        this.getGeneration(callerConvId) === callerGen &&
        this.deps.db.getAgentRecord(callerConvId)
      ) {
        // settle() consumed backgroundWakeSkip on the same tick before onAbort ran; deliver once.
        const settled = await handle.promise;
        recordReplyOnce(settled);
        if (settled.result || settled.error) {
          const groupSpeakerIds = room?.isGroup ? [sender.id] : undefined;
          const statusVerb = settled.ok ? 'finished' : 'failed';
          const body = settled.ok ? settled.result : settled.error || settled.result;
          const wakePrompt = [
            `[A background task just completed] Background task "${text.slice(0, 120)}" (peer-internal, id: ${handle.record.id}) ${statusVerb}:`,
            '',
            `[Internal result from ${target.name}] ${body}`,
            '',
            'Pick the work back up: review the result and either continue working or report the outcome clearly to the user in first person ("我" / "I").',
            'If nothing new needs to be reported, stay completely silent (output empty text or exact NO_REPLY).',
          ].join('\n');
          void this.deps.runHiddenTurn(callerConvId, params.userId, wakePrompt, {
            role: 'parent',
            contextNotice: true,
            ...(groupSpeakerIds ? { groupSpeakerIds } : {}),
          });
        }
      }
      throw params.signal?.reason ?? new DOMException('Internal peer wait aborted', 'AbortError');
    }

    if (live && live.status === 'running') {
      // Allow WorkerCompletion.settle() to wake the caller automatically once finished.
      this.deps.workerActivity?.backgroundWakeSkip.delete(handle.record.id);
      return {
        ok: true,
        status: 'pending',
        internal: true,
        dispatched: true,
        fromAgentId: sender.id,
        toAgentId: target.id,
        senderEntryId: senderEntry.id,
        recipientEntryId: recipientEntry.id,
        subagentId: handle.record.id,
        note: 'Target bot is still working in background. Do NOT poll — end your turn or continue other work; the final result will be delivered automatically when finished.',
      };
    }

    const settled = await handle.promise;
    recordReplyOnce(settled);
    return {
      ok: settled.ok,
      status: settled.ok ? 'completed' : 'error',
      internal: true,
      dispatched: true,
      fromAgentId: sender.id,
      toAgentId: target.id,
      senderEntryId: senderEntry.id,
      recipientEntryId: recipientEntry.id,
      subagentId: handle.record.id,
      result: settled.result,
      ...(settled.error ? { error: settled.error } : {}),
    };
  }

  async dispatchVisibleAndAwait(params: AgentMessageDispatchParams): Promise<AgentMessageDispatchResult> {
    const startedAtMs = Date.now();
    const senderRecord = this.deps.db.getAgentRecord(params.fromAgentId);
    const senderBeforeIds = new Set<string>(
      senderRecord
        ? this.deps.db
            .getTranscriptTail(senderRecord.id, undefined, 50)
            .entries.map((e) => e.id)
            .filter((id): id is string => typeof id === 'string')
        : [],
    );

    const res = this.sendAgentMessage(params);
    if (!res.ok || !res.dispatched || !res.toAgentId || !res.fromAgentId) {
      return res;
    }

    if (res.groupRelay === true) {
      // Never block a group turn waiting on itself to relay an @mention.
      return res;
    }

    const targetId = res.toAgentId;
    const senderId = res.fromAgentId;
    const targetName = this.deps.db.getAgentRecord(targetId)?.name ?? targetId;
    const callerRoom = params.conversationAgentId ? this.deps.db.getAgentRecord(params.conversationAgentId) : null;
    const callerConvId = callerRoom ? callerRoom.id : senderId;
    const callerGroupSpeakerIds = callerRoom?.isGroup ? [senderId] : undefined;
    const callerGen = this.getGeneration(callerConvId);
    const targetGen = this.getGeneration(targetId);

    const timeoutMs = clampAwaitTimeoutMs(params.timeoutMs);
    const deadline = startedAtMs + timeoutMs;

    const hasOutstandingWork = () => {
      const runningInConv =
        this.deps.subagents?.hasRunningInConversation(targetId, { excludeOrigin: 'voice' }) ?? false;
      const pendingWake = this.deps.hasPendingWakeup?.(targetId) ?? false;
      const pendingCont = (this.pendingVisibleContinuations.get(targetId) ?? 0) > 0;
      const runningShell = this.deps.backgroundJobs?.listJobs(targetId).some((j) => j.status === 'running') ?? false;
      const busy = this.deps.isAgentBusy?.(targetId) ?? false;
      return runningInConv || pendingWake || pendingCont || runningShell || busy;
    };

    const awaitKey = `${senderId}\0${targetId}`;
    this.activeSyncVisibleAwaits.set(awaitKey, (this.activeSyncVisibleAwaits.get(awaitKey) ?? 0) + 1);
    try {
      await this.waitUntilSettled(targetId, deadline, hasOutstandingWork, params.signal);
    } finally {
      const next = (this.activeSyncVisibleAwaits.get(awaitKey) ?? 1) - 1;
      if (next <= 0) this.activeSyncVisibleAwaits.delete(awaitKey);
      else this.activeSyncVisibleAwaits.set(awaitKey, next);
    }

    if (hasOutstandingWork()) {
      // Register an exactly-once late-result continuation for the caller so timeout delivery always fires.
      this.pendingVisibleContinuations.set(callerConvId, (this.pendingVisibleContinuations.get(callerConvId) ?? 0) + 1);
      void this.deliverVisibleLateResult({
        targetId,
        targetName,
        senderId,
        callerConvId,
        callerGroupSpeakerIds,
        callerGen,
        targetGen,
        userId: params.userId,
        recipientEntryId: res.recipientEntryId,
        senderBeforeIds,
        startedAtMs,
        hasOutstandingWork,
      })
        .catch(() => {
          // best-effort background continuation
        })
        .finally(() => {
          const next = (this.pendingVisibleContinuations.get(callerConvId) ?? 1) - 1;
          if (next <= 0) this.pendingVisibleContinuations.delete(callerConvId);
          else this.pendingVisibleContinuations.set(callerConvId, next);
        });
      return {
        ...res,
        status: 'pending',
        note: 'Target bot is still running background work. Do NOT poll — the final result will be delivered when completed.',
      };
    }

    const extracted = this.extractCorrelatedVisibleReply(
      targetId,
      senderId,
      res.recipientEntryId,
      senderBeforeIds,
      startedAtMs,
    );
    if (extracted.errorText && !extracted.text) {
      return {
        ...res,
        ok: false,
        status: 'error',
        error: extracted.errorText,
      };
    }
    return {
      ...res,
      status: 'completed',
      ...(extracted.text !== null ? { result: extracted.text } : {}),
    };
  }

  private async waitUntilSettled(
    targetId: string,
    deadline: number,
    hasOutstandingWork: () => boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const sleepUntil = async (ms: number) => {
      if (this.stopped || signal?.aborted) return;
      const wait = Math.max(0, Math.min(ms, deadline - Date.now()));
      if (wait <= 0) return;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(t);
          this.stopController.signal.removeEventListener('abort', done);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const t = setTimeout(done, wait);
        t.unref?.();
        this.stopController.signal.addEventListener('abort', done, { once: true });
        signal?.addEventListener('abort', done, { once: true });
      });
    };

    const drainWithDeadline = async () => {
      if (!this.deps.drainAgent) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0 || this.stopped || signal?.aborted) return false;
      const TIMEOUT = Symbol('timeout');
      const ABORTED = Symbol('aborted');
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        const racers: Array<Promise<boolean | typeof TIMEOUT | typeof ABORTED>> = [
          this.deps.drainAgent(targetId).then(() => true),
          new Promise<typeof TIMEOUT>((resolve) => {
            timer = setTimeout(() => resolve(TIMEOUT), remaining);
            timer.unref?.();
          }),
          new Promise<typeof ABORTED>((resolve) => {
            onAbort = () => resolve(ABORTED);
            if (this.stopController.signal.aborted || signal?.aborted) {
              resolve(ABORTED);
            } else {
              this.stopController.signal.addEventListener('abort', onAbort, { once: true });
              signal?.addEventListener('abort', onAbort, { once: true });
            }
          }),
        ];
        return (await Promise.race(racers)) === true;
      } finally {
        if (timer) clearTimeout(timer);
        if (onAbort) {
          this.stopController.signal.removeEventListener('abort', onAbort);
          signal?.removeEventListener('abort', onAbort);
        }
      }
    };

    while (!this.stopped && !signal?.aborted) {
      if (Date.now() >= deadline) break;
      const drained = await drainWithDeadline();
      if (!drained || this.stopped || signal?.aborted) break;

      if (!hasOutstandingWork()) {
        // Yield briefly so synchronously-scheduled background wakeups or follow-ups show up.
        await sleepUntil(20);
        if (!hasOutstandingWork()) break;
      } else {
        await sleepUntil(40);
      }
    }
  }

  private async deliverVisibleLateResult(ctx: {
    targetId: string;
    targetName: string;
    senderId: string;
    callerConvId: string;
    callerGroupSpeakerIds?: string[];
    callerGen: number;
    targetGen: number;
    userId: string;
    recipientEntryId?: string;
    senderBeforeIds: Set<string>;
    startedAtMs: number;
    hasOutstandingWork: () => boolean;
  }): Promise<void> {
    const safetyDeadline = Date.now() + LATE_RESULT_MAX_WAIT_MS;
    await this.waitUntilSettled(ctx.targetId, safetyDeadline, ctx.hasOutstandingWork);
    if (
      this.stopped ||
      this.getGeneration(ctx.callerConvId) !== ctx.callerGen ||
      this.getGeneration(ctx.targetId) !== ctx.targetGen ||
      !this.deps.db.getAgentRecord(ctx.callerConvId) ||
      !this.deps.db.getAgentRecord(ctx.targetId)
    ) {
      return;
    }

    if (ctx.hasOutstandingWork()) {
      const expiredPrompt = [
        `[A delegated peer request timed out] Teammate "${ctx.targetName}" did not finish within the background wait window.`,
        '',
        'Let the user know clearly that the task is taking longer than expected or check whether to retry.',
      ].join('\n');
      await this.deps.runHiddenTurn(ctx.callerConvId, ctx.userId, expiredPrompt, {
        role: 'parent',
        contextNotice: true,
        ...(ctx.callerGroupSpeakerIds ? { groupSpeakerIds: ctx.callerGroupSpeakerIds } : {}),
      });
      return;
    }

    const extracted = this.extractCorrelatedVisibleReply(
      ctx.targetId,
      ctx.senderId,
      ctx.recipientEntryId,
      ctx.senderBeforeIds,
      ctx.startedAtMs,
    );
    // Avoid double-delivery in 1:1 chats when target already sent an explicit peer reply to senderId.
    // For group-originated requests, still wake the group caller speaker.
    if (extracted.fromExplicitPeerReply && ctx.callerConvId === ctx.senderId) return;
    if (!extracted.text && !extracted.errorText) return;

    const wakePrompt = extracted.errorText && !extracted.text
      ? [
          `[A delegated peer request failed] Teammate "${ctx.targetName}" encountered an error while handling your request:`,
          '',
          extracted.errorText,
          '',
          'Report the outcome honestly to the user in first person ("我" / "I").',
        ].join('\n')
      : [
          `[A delegated peer request just completed] Teammate "${ctx.targetName}" finished processing your request and replied:`,
          '',
          extracted.text!,
          '',
          'Pick the work back up: review the result and either continue working or report the outcome clearly to the user in first person ("我" / "I").',
          'If nothing new needs to be reported, stay completely silent (output empty text or exact NO_REPLY).',
        ].join('\n');

    await this.deps.runHiddenTurn(ctx.callerConvId, ctx.userId, wakePrompt, {
      role: 'parent',
      contextNotice: true,
      ...(ctx.callerGroupSpeakerIds ? { groupSpeakerIds: ctx.callerGroupSpeakerIds } : {}),
    });
  }

  private extractCorrelatedVisibleReply(
    targetId: string,
    senderId: string,
    recipientEntryId: string | undefined,
    senderBeforeIds: Set<string>,
    startedAtMs: number,
  ): { text: string | null; errorText: string | null; fromExplicitPeerReply: boolean } {
    // Prefer an explicit new peer reply sent directly back to senderId over target chat prose.
    const senderEntries = this.deps.db.getTranscriptTail(senderId, undefined, 50).entries;
    let explicitReply: string | null = null;
    for (const entry of senderEntries) {
      if ((typeof entry.id === 'string' && senderBeforeIds.has(entry.id)) || entry.kind !== 'message' || isInternalPeerEntry(entry)) continue;
      const msg = entry as { fromAgent?: { id?: string }; content?: unknown; timestampMs?: number };
      if (msg.fromAgent?.id !== targetId || typeof msg.content !== 'string') continue;
      const text = msg.content.trim();
      if (!text) continue;
      explicitReply = text;
    }
    if (explicitReply !== null) {
      return { text: explicitReply, errorText: null, fromExplicitPeerReply: true };
    }

    // Otherwise scan targetId strictly between recipientEntryId and the next incoming peer dispatch.
    let targetEntries = this.deps.db.getTranscriptTail(targetId, undefined, 50).entries;
    let startIdx = recipientEntryId
      ? targetEntries.findIndex((e) => e.id === recipientEntryId)
      : -1;
    if (recipientEntryId && startIdx < 0 && targetEntries.length === 50) {
      targetEntries = this.deps.db.getTranscriptTail(targetId, undefined, 500).entries;
      startIdx = targetEntries.findIndex((e) => e.id === recipientEntryId);
    }
    const slice = startIdx >= 0 ? targetEntries.slice(startIdx + 1) : targetEntries;

    let bestText: string | null = null;
    let bestError: string | null = null;
    for (const entry of slice) {
      if (isInternalPeerEntry(entry)) continue;
      const ts = typeof entry.timestampMs === 'number' ? entry.timestampMs : 0;
      if (entry.kind === 'message') {
        const msg = entry as { fromAgent?: unknown; timestampMs?: number };
        if (msg.fromAgent) {
          // A subsequent incoming peer message marks the start of another request.
          if (startIdx >= 0 || ts >= startedAtMs) break;
          continue;
        }
      }
      if (startIdx < 0 && ts < startedAtMs) continue;
      if (entry.kind === 'error') {
        const errRec = entry as { message?: unknown; error?: unknown };
        const rawErr =
          typeof errRec.message === 'string'
            ? errRec.message.trim()
            : typeof errRec.error === 'string'
              ? errRec.error.trim()
              : '';
        if (rawErr) {
          bestError = rawErr;
          bestText = null;
        }
        continue;
      }
      const text = extractEntryText(entry);
      if (text) {
        bestText = text;
        bestError = null;
      }
    }

    return { text: bestText, errorText: bestError, fromExplicitPeerReply: false };
  }
}
