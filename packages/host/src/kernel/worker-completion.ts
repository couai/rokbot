import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import type { ContextObservations } from './context-observations.js';
import {
  formatCompactWorkerWakeupDetail,
  type IdleCompactionScheduler,
  type MemoryExtractionController,
  type SubagentOutcome,
  type SubagentRecord,
  type SubagentRuntime,
  type ToolSpillStore,
  type WorkerResourceLock,
} from './engine/index.js';
import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import type { PendingWorkLedger } from './turn-continuity.js';
import type { TurnLifecycle } from './turn-lifecycle.js';
import type { VoiceActivity, WorkerActivity } from './worker-activity.js';
import {
  parseWorkerStatusMarker,
  resolveWorkerOutcomeStatusHint,
  resolveWorkerWakeupDeferral,
  shouldWakeParentForWorker,
  type WorkerOutcomeReason,
} from './worker-wakeup-policy.js';

const DEFAULT_COALESCE_MS = 600;
const DEFAULT_ACTIVE_CHAT_WINDOW_MS = 5 * 60_000;
const DEFAULT_MAX_DEFER_MS = 10 * 60_000;

function resolveDurationMs(explicit: number | undefined, envVal: string | undefined, fallback: number): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0) return Math.floor(explicit);
  if (envVal !== undefined && envVal.trim() !== '') {
    const parsed = Number(envVal);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return fallback;
}

interface WorkerReport {
  subagentId: string;
  subagentType: string;
  prompt: string;
  verb: string;
  detail: string;
  stepsCompleted: number;
  changedFiles?: string[];
  statusHint?: WorkerOutcomeReason;
  activityItemId?: string;
  requireParentReport?: boolean;
  targetUserEntryId?: string;
  targetUserSeq?: number;
  targetUserPrompt?: string;
  originRequestIds?: string[];
}

interface PendingWakeupBuffer {
  convId: string;
  ownerId: string;
  groupSpeakerIds?: string[];
  items: WorkerReport[];
  timer: ReturnType<typeof setTimeout>;
  waitReason: 'coalesce' | 'idle';
  deferDeadlineAtMs?: number;
}

export interface WorkerCompletionOptions {
  coalesceMs?: number;
  activeChatWindowMs?: number;
  maxDeferMs?: number;
  postReplyQuietMs?: number;
}

interface WorkerCompletionDeps {
  db: HostDatabase;
  bus: EventBus;
  observations: ContextObservations;
  workerActivity: WorkerActivity;
  voiceActivity: VoiceActivity;
  workerResourceLock: WorkerResourceLock;
  idleCompaction: IdleCompactionScheduler;
  memoryExtractor?: MemoryExtractionController;
  subagents: SubagentRuntime;
  pendingWorkLedger: PendingWorkLedger;
  toolSpills: ToolSpillStore;
  turns?: TurnLifecycle;
  getLastUserMessageAtMs?: (convId: string) => number;
  syncActiveProgress: (agentId: string, opts: { publish: boolean }) => void;
  runHiddenTurn: (agentId: string, userId: string, prompt: string, opts: {
    role: 'parent'; contextNotice: boolean; groupSpeakerIds?: string[];
    requireVisibleReply?: boolean; targetUserEntryId?: string; targetUserSeq?: number;
    originRequestIds?: string[]; originSubagentIds?: string[];
    sourceActivityIds?: string[];
  }) => Promise<void>;
}

/** Settle a worker once, routing voice results to the call, gating silent completions,
 * coalescing siblings, and deferring non-urgent wakeups while the user is chatting. */
export class WorkerCompletion {
  private readonly pendingWorkerWakeups = new Map<string, PendingWakeupBuffer>();
  private readonly explicitCoalesceMs?: number;
  private readonly activeChatWindowMs: number;
  private readonly maxDeferMs: number;
  private readonly postReplyQuietMs: number;
  private unsubscribeIdle?: () => void;

  constructor(
    private readonly deps: WorkerCompletionDeps,
    opts: WorkerCompletionOptions = {},
  ) {
    this.explicitCoalesceMs = opts.coalesceMs;
    this.activeChatWindowMs = resolveDurationMs(
      opts.activeChatWindowMs,
      process.env.ROKBOT_WORKER_WAKEUP_ACTIVE_WINDOW_MS,
      DEFAULT_ACTIVE_CHAT_WINDOW_MS,
    );
    this.maxDeferMs = resolveDurationMs(
      opts.maxDeferMs,
      process.env.ROKBOT_WORKER_WAKEUP_DEFER_MAX_MS,
      DEFAULT_MAX_DEFER_MS,
    );
    this.postReplyQuietMs = resolveDurationMs(
      opts.postReplyQuietMs,
      process.env.ROKBOT_WORKER_WAKEUP_QUIET_MS,
      0,
    );
    this.unsubscribeIdle = this.deps.turns?.subscribeIdle((convId) => this.handleConvIdle(convId));
  }

  private getCoalesceMs(): number {
    return resolveDurationMs(
      this.explicitCoalesceMs,
      process.env.ROKBOT_WORKER_WAKEUP_COALESCE_MS,
      DEFAULT_COALESCE_MS,
    );
  }

  cancelWakeup(agentId: string): void {
    for (const [key, pending] of this.pendingWorkerWakeups) {
      if (key === agentId || key.startsWith(`${agentId}:`)) {
        clearTimeout(pending.timer);
        this.pendingWorkerWakeups.delete(key);
      }
    }
  }

  hasPendingWakeup(agentId: string): boolean {
    for (const key of this.pendingWorkerWakeups.keys()) {
      if (key === agentId || key.startsWith(`${agentId}:`)) return true;
    }
    return false;
  }

  flushReadyForDrain(convId: string): void {
    for (const [key, pending] of [...this.pendingWorkerWakeups.entries()]) {
      if (pending.convId !== convId) continue;
      this.flushPendingWorkerWakeups(key, { force: true });
    }
  }

  stop(): void {
    this.unsubscribeIdle?.();
    this.unsubscribeIdle = undefined;
    for (const id of [...this.pendingWorkerWakeups.keys()]) this.cancelWakeup(id);
  }

  private handleConvIdle(convId: string): void {
    if (this.deps.pendingWorkLedger.shuttingDown || !this.deps.db.db.open) return;
    for (const [key, pending] of [...this.pendingWorkerWakeups.entries()]) {
      if (pending.convId !== convId || pending.waitReason !== 'idle') continue;
      this.flushPendingWorkerWakeups(key);
    }
  }

  private resolveDeferMs(convId: string, items: ReadonlyArray<{ statusHint?: WorkerOutcomeReason }>): number | null {
    if (!this.deps.turns) return null;
    const deferral = resolveWorkerWakeupDeferral({
      items,
      hasActiveTurn: Boolean(this.deps.turns.current(convId)),
      lastUserMessageAtMs: this.deps.getLastUserMessageAtMs?.(convId) ?? 0,
      nowMs: Date.now(),
      activeChatWindowMs: this.activeChatWindowMs,
      postReplyQuietMs: this.postReplyQuietMs,
      lastIdleAtMs: this.deps.turns.lastIdleAt(convId),
    });
    if (!deferral) return null;
    const maxDelay = Math.max(1, this.maxDeferMs);
    if (deferral.reason === 'quiet_window') {
      return Math.min(maxDelay, deferral.remainingMs);
    }
    return maxDelay;
  }

  private selectLatestRequiredReportItem(items: readonly WorkerReport[]): WorkerReport | undefined {
    let best: WorkerReport | undefined;
    for (const item of items) {
      if (!item.requireParentReport) continue;
      if (!best) {
        best = item;
        continue;
      }
      const curSeq = item.targetUserSeq ?? 0;
      const bestSeq = best.targetUserSeq ?? 0;
      if (curSeq > bestSeq || (curSeq === bestSeq && (item.targetUserEntryId || !best.targetUserEntryId))) {
        best = item;
      }
    }
    return best;
  }

  private dispatchWakeupItems(
    convId: string,
    ownerId: string,
    items: WorkerReport[],
    groupSpeakerIds?: string[],
  ): void {
    const wakePrompt = this.formatCoalescedWorkerWakePrompt(items);
    const targetItem = this.selectLatestRequiredReportItem(items);
    const sourceActivityIds = items
      .map((item) => item.activityItemId)
      .filter((id): id is string => Boolean(id));
    const originSubagentIds = items.map((item) => item.subagentId).filter(Boolean);
    const originRequestIds = [
      ...new Set(items.flatMap((item) => item.originRequestIds ?? [])),
    ].slice(-16);
    void this.deps.runHiddenTurn(convId, ownerId, wakePrompt, {
      role: 'parent',
      contextNotice: true,
      ...(targetItem ? { requireVisibleReply: true } : {}),
      ...(targetItem?.targetUserEntryId ? { targetUserEntryId: targetItem.targetUserEntryId } : {}),
      ...(targetItem?.targetUserSeq ? { targetUserSeq: targetItem.targetUserSeq } : {}),
      ...(originRequestIds.length > 0 ? { originRequestIds } : {}),
      ...(originSubagentIds.length > 0 ? { originSubagentIds } : {}),
      ...(groupSpeakerIds ? { groupSpeakerIds } : {}),
      ...(sourceActivityIds.length > 0 ? { sourceActivityIds } : {}),
    });
  }

  settle(record: SubagentRecord, outcome: SubagentOutcome): void {
    this.deps.workerResourceLock.release(record.id);
    const changedFiles = this.deps.workerActivity.workerChangedFiles.get(record.id);
    this.deps.workerActivity.workerChangedFiles.delete(record.id);
    const wObs = this.deps.observations.lastObservedWorkerContext.get(record.id);
    if (wObs) {
      this.deps.observations.lastObservedWorkerContext.set(record.id, { ...wObs, inFlight: false });
    }
    if (outcome.status === 'done' && this.deps.db.db.open && !record.peerDelegation) {
      const sess = this.deps.db.getSubagentSession(record.id);
      const stickySummaryRaw = parseWorkerStatusMarker(outcome.result || record.prompt).cleanedText || outcome.result || record.prompt;
      const stickyEntry = {
        subagentId: record.id,
        summary: stickySummaryRaw.replace(/\s+/g, ' ').trim().slice(0, 240),
        settledAtMs: Date.now(),
        ...(sess?.worktreePath ? { worktreePath: sess.worktreePath } : {}),
      };
      if (record.origin === 'voice') {
        this.deps.voiceActivity.lastStickyVoiceWorkerByConv.set(record.conversationAgentId, stickyEntry);
      } else {
        this.deps.workerActivity.lastStickyWorkerByConv.set(record.conversationAgentId, stickyEntry);
      }
      // Ensure high-usage idle sticky workers are evaluated by idle auto-compaction without fabricating usage
      const estWorker = this.deps.observations.lastObservedWorkerContext.get(record.id)?.inputTokens ?? 0;
      const estMain = this.deps.observations.lastObservedContext.get(record.conversationAgentId)?.inputTokens ?? 0;
      const highEst = Math.max(estMain, estWorker);
      if (highEst > 0) {
        this.deps.idleCompaction.markActivity(record.conversationAgentId, highEst);
      }
    }
    const skipWake = this.deps.workerActivity.backgroundWakeSkip.delete(record.id);
    this.deps.workerActivity.subagentLiveActivity.delete(record.id);
    if (record.background && !(this.deps.pendingWorkLedger.shuttingDown && outcome.status !== 'done')) {
      this.deps.pendingWorkLedger.disarmSubagent(record.conversationAgentId, record.id);
    }
    if (
      record.origin !== 'voice' &&
      this.deps.db.db.open &&
      !(this.deps.pendingWorkLedger.shuttingDown && outcome.status !== 'done')
    ) {
      this.deps.syncActiveProgress(record.conversationAgentId, { publish: true });
    }
    if (!this.deps.db.db.open) return;
    const conv = this.deps.db.getAgentRecord(record.conversationAgentId);
    const ownerId = conv?.ownerUserId;
    if (!ownerId) return;

    const rawOutcomeText = outcome.status === 'done' ? outcome.result : outcome.error || outcome.result;
    const parsedMarker = outcome.status === 'done' ? parseWorkerStatusMarker(rawOutcomeText) : { cleanedText: rawOutcomeText };
    const cleanOutcomeText = parsedMarker.cleanedText || rawOutcomeText;
    const resolvedStatusHint = resolveWorkerOutcomeStatusHint({
      outcomeStatus: outcome.status,
      resultText: rawOutcomeText,
      explicitHint: outcome.statusHint ?? parsedMarker.hint,
    });
    const needsAttention = resolvedStatusHint === 'failed' || resolvedStatusHint === 'need_decision';

    let createdActivityId: string | undefined;
    if (record.origin !== 'voice') {
      const kind = outcome.status === 'done' ? 'subagent-completed' : 'subagent-failed';
      const title = record.peerDelegation
        ? outcome.status === 'done'
          ? `Internal peer task completed (${record.peerDelegation.targetAgentName})`
          : outcome.status === 'aborted'
            ? `Internal peer task stopped (${record.peerDelegation.targetAgentName})`
            : `Internal peer task failed (${record.peerDelegation.targetAgentName})`
        : outcome.status === 'done'
          ? `Subagent completed (${record.subagentType})`
          : outcome.status === 'aborted'
            ? `Subagent stopped (${record.subagentType})`
            : `Subagent failed (${record.subagentType})`;
      const body = cleanOutcomeText.slice(0, 300);
      const subAct = this.deps.db.createActivityItem({
        userId: ownerId,
        agentId: record.conversationAgentId,
        kind,
        title,
        body,
        payload: {
          parentAgentId: record.parentAgentId,
          subagentId: record.id,
          subagentType: record.subagentType,
          status: outcome.status,
          stepsCompleted: outcome.stepsCompleted,
          summary: cleanOutcomeText.slice(0, 1200),
          ...(changedFiles && changedFiles.length > 0 ? { changedFiles: changedFiles.slice(0, 12) } : {}),
          ...(resolvedStatusHint ? { statusHint: resolvedStatusHint } : {}),
          ...(needsAttention ? { needsAttention: true } : {}),
          ...(record.notifyOnComplete ? { notifyOnComplete: true } : {}),
          ...(record.origin ? { origin: record.origin } : {}),
          ...(record.peerDelegation ? { peerDelegation: record.peerDelegation } : {}),
        },
      });
      if (skipWake || record.peerDelegation) {
        this.deps.db.markActivityRead(ownerId, subAct.id);
      } else {
        createdActivityId = subAct.id;
        this.deps.bus.publish(
          'activity-inbox',
          {
            action: 'created',
            itemId: subAct.id,
            agentId: record.conversationAgentId,
            ...(resolvedStatusHint ? { statusHint: resolvedStatusHint } : {}),
            ...(needsAttention ? { needsAttention: true } : {}),
          },
          { ownerUserId: ownerId, agentId: record.conversationAgentId },
        );
      }
    }

    // Voice-origin workers report back strictly within the voice call instead of waking main chat.
    if (record.origin === 'voice') {
      const cleanVoiceSummary = stripThinkTagBlocks(cleanOutcomeText)
        .replace(/[`*_#>\[\]]+/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 160);
      const nowMs = Date.now();
      const prevOutcomes = (this.deps.voiceActivity.recentVoiceWorkerOutcomesByAgent.get(record.conversationAgentId) ?? []).filter(
        (o) => nowMs - o.atMs <= 15 * 60_000,
      );
      prevOutcomes.push({
        subagentId: record.id,
        task: record.prompt.slice(0, 120),
        status: outcome.status,
        summary: cleanVoiceSummary || (outcome.status === 'done' ? '弄好了。' : ''),
        atMs: nowMs,
      });
      this.deps.voiceActivity.recentVoiceWorkerOutcomesByAgent.set(record.conversationAgentId, prevOutcomes.slice(-5));
      if (!skipWake && !this.deps.pendingWorkLedger.shuttingDown && outcome.status !== 'aborted') {
        try {
          this.deps.voiceActivity.onVoiceMainThreadNotice?.({
            agentId: record.conversationAgentId,
            userId: ownerId,
            kind: outcome.status === 'done' ? 'task-completed' : 'task-failed',
            summary: cleanVoiceSummary,
            subagentId: record.id,
            origin: 'voice',
          });
        } catch {
          // non-fatal voice notice
        }
      } else if (
        record.background &&
        outcome.status === 'done' &&
        !record.peerDelegation &&
        !this.deps.pendingWorkLedger.shuttingDown
      ) {
        this.scheduleSilentWorkerMemoryExtraction(record, ownerId, cleanOutcomeText, changedFiles, Boolean(conv.isGroup));
      }
      return;
    }

    // Plan B (#790): when a background worker settles silently (`<<STATUS: done>>` or wake-skipped)
    // without waking its parent Bot, feed its sanitized summary directly to the memory extractor
    // instead of writing `kind: 'subagent'` into `transcript_entries`.
    const suppressedByRecentParentReply =
      record.background &&
      !skipWake &&
      !this.deps.pendingWorkLedger.shuttingDown &&
      outcome.status === 'done' &&
      !record.peerDelegation &&
      !record.notifyOnComplete &&
      resolvedStatusHint !== 'failed' &&
      resolvedStatusHint !== 'need_decision' &&
      Boolean(
        this.deps.db.hasRecentSubstantiveBotReplyForWorker?.(record.conversationAgentId, {
          ...(record.targetUserSeq ? { targetUserSeq: record.targetUserSeq } : {}),
          startedAtMs: record.startedAtMs,
          minLength: 160,
          ...(conv.isGroup ? { speakerAgentId: record.parentAgentId } : {}),
        }),
      );

    const willWakeParent =
      record.background &&
      !skipWake &&
      !suppressedByRecentParentReply &&
      !this.deps.pendingWorkLedger.shuttingDown &&
      outcome.status !== 'aborted' &&
      shouldWakeParentForWorker({
        statusHint: resolvedStatusHint,
        requireParentReport: record.requireParentReport,
        notifyOnComplete: record.notifyOnComplete,
        peerDelegation: record.peerDelegation,
      });

    if (
      record.background &&
      outcome.status === 'done' &&
      !this.deps.pendingWorkLedger.shuttingDown &&
      !willWakeParent
    ) {
      this.scheduleSilentWorkerMemoryExtraction(record, ownerId, cleanOutcomeText, changedFiles, Boolean(conv.isGroup));
    }

    // Auto-wake parent bot when a background subagent needs to report.
    // Quiet `done` workers only record in activity-inbox unless the user is explicitly waiting.
    if (
      record.background &&
      !skipWake &&
      !this.deps.pendingWorkLedger.shuttingDown &&
      outcome.status !== 'aborted'
    ) {
      const convId = record.conversationAgentId;
      const groupSpeakerIds = conv.isGroup
        ? record.peerDelegation
          ? [record.peerDelegation.callerAgentId]
          : record.parentAgentId !== conv.id
            ? [record.parentAgentId]
            : undefined
        : undefined;
      const wakeKey = groupSpeakerIds?.length ? `${convId}:${groupSpeakerIds.join(',')}` : convId;
      const otherRunning = record.peerDelegation
        ? false
        : this.deps.subagents
            .listRunningSubagents(record.parentAgentId)
            .some((w) => w.id !== record.id && w.conversationAgentId === convId && w.background && !w.peerDelegation);
      const existingBuf = record.peerDelegation ? undefined : this.pendingWorkerWakeups.get(wakeKey);

      if (
        suppressedByRecentParentReply ||
        !shouldWakeParentForWorker({
          statusHint: resolvedStatusHint,
          requireParentReport: record.requireParentReport,
          notifyOnComplete: record.notifyOnComplete,
          peerDelegation: record.peerDelegation,
        })
      ) {
        if (existingBuf && existingBuf.waitReason === 'coalesce' && !otherRunning) {
          this.flushPendingWorkerWakeups(wakeKey);
        }
        return;
      }

      const verb = outcome.status === 'done' ? 'finished' : 'failed';
      const compactReport = formatCompactWorkerWakeupDetail({
        rawText: cleanOutcomeText,
        spillStore: this.deps.toolSpills,
        convId: record.conversationAgentId,
        subagentId: record.id,
        maxInlineChars: 2_400,
      });
      const detail = record.peerDelegation
        ? `[Internal result from ${record.peerDelegation.targetAgentName}] ${compactReport.detail}`
        : compactReport.detail;
      const item: WorkerReport = {
        subagentId: record.id,
        subagentType: record.subagentType,
        prompt: record.prompt.slice(0, 120),
        verb,
        detail,
        stepsCompleted: outcome.stepsCompleted ?? record.stepsCompleted ?? 0,
        ...(changedFiles && changedFiles.length > 0
          ? { changedFiles: changedFiles.slice(0, 12) }
          : {}),
        ...(resolvedStatusHint ? { statusHint: resolvedStatusHint } : {}),
        ...(createdActivityId ? { activityItemId: createdActivityId } : {}),
        ...(record.requireParentReport ? { requireParentReport: true } : {}),
        ...(record.targetUserEntryId ? { targetUserEntryId: record.targetUserEntryId } : {}),
        ...(record.targetUserSeq ? { targetUserSeq: record.targetUserSeq } : {}),
        ...(record.targetUserPrompt ? { targetUserPrompt: record.targetUserPrompt } : {}),
        ...(record.originRequestIds?.length ? { originRequestIds: record.originRequestIds } : {}),
      };

      if (record.peerDelegation) {
        this.dispatchWakeupItems(convId, ownerId, [item], groupSpeakerIds);
        return;
      }

      const coalesceMs = this.getCoalesceMs();
      const hasFailure =
        item.statusHint === 'failed' ||
        Boolean(existingBuf?.items.some((entry) => entry.statusHint === 'failed'));

      if (hasFailure) {
        if (existingBuf) {
          existingBuf.items.push(item);
          this.flushPendingWorkerWakeups(wakeKey, { force: true });
        } else {
          this.dispatchWakeupItems(convId, ownerId, [item], groupSpeakerIds);
        }
        return;
      }

      if (existingBuf) {
        existingBuf.items.push(item);
        if (otherRunning && coalesceMs > 0) {
          clearTimeout(existingBuf.timer);
          existingBuf.waitReason = 'coalesce';
          existingBuf.timer = setTimeout(() => this.flushPendingWorkerWakeups(wakeKey), coalesceMs);
          existingBuf.timer.unref?.();
        } else {
          this.flushPendingWorkerWakeups(wakeKey);
        }
        return;
      }

      if (otherRunning && coalesceMs > 0) {
        const timer = setTimeout(() => this.flushPendingWorkerWakeups(wakeKey), coalesceMs);
        timer.unref?.();
        this.pendingWorkerWakeups.set(wakeKey, {
          convId,
          ownerId,
          ...(groupSpeakerIds ? { groupSpeakerIds } : {}),
          items: [item],
          timer,
          waitReason: 'coalesce',
        });
        return;
      }

      const deferMs = this.resolveDeferMs(convId, [item]);
      if (deferMs !== null) {
        const deadlineAtMs = Date.now() + deferMs;
        const timer = setTimeout(() => this.flushPendingWorkerWakeups(wakeKey, { force: true }), deferMs);
        timer.unref?.();
        this.pendingWorkerWakeups.set(wakeKey, {
          convId,
          ownerId,
          ...(groupSpeakerIds ? { groupSpeakerIds } : {}),
          items: [item],
          timer,
          waitReason: 'idle',
          deferDeadlineAtMs: deadlineAtMs,
        });
        return;
      }

      this.dispatchWakeupItems(convId, ownerId, [item], groupSpeakerIds);
    }
  }

  private scheduleSilentWorkerMemoryExtraction(
    record: SubagentRecord,
    ownerId: string,
    cleanOutcomeText: string,
    changedFiles: string[] | undefined,
    isGroup: boolean,
  ): void {
    if (!this.deps.memoryExtractor) return;
    const summary = stripThinkTagBlocks(cleanOutcomeText).trim();
    if (!summary) return;
    const ownerAgentId =
      record.peerDelegation?.callerAgentId || record.parentAgentId || record.conversationAgentId;
    const subagentType = record.peerDelegation
      ? `peer-internal (${record.peerDelegation.targetAgentName})`
      : record.subagentType;
    void this.deps.memoryExtractor
      .noteWorkerSettled({
        agentId: ownerAgentId,
        userId: ownerId,
        subagentId: record.id,
        subagentType,
        taskPrompt: record.prompt,
        summary,
        ...(changedFiles && changedFiles.length > 0 ? { changedFiles: changedFiles.slice(0, 12) } : {}),
        isGroup,
      })
      .catch(() => {});
  }

  private formatCoalescedWorkerWakePrompt(items: WorkerReport[]): string {
    const requiredItem = this.selectLatestRequiredReportItem(items);
    const silenceRuleLine = requiredItem
      ? [
          `The user is STILL waiting for a direct answer${requiredItem.targetUserPrompt ? ` to "${requiredItem.targetUserPrompt.slice(0, 120)}"` : ''} (no final reply was delivered before hand-off). You MUST deliver a clear, helpful first-person reply now — NEVER stay silent or output NO_REPLY.`,
          ...(requiredItem.targetUserEntryId
            ? [
                `Reply naturally like a real person (target entry "${requiredItem.targetUserEntryId}"): if newer messages arrived in between, the host automatically attaches a single quote on your first reply — do NOT add manual \`> quote\` blocks or repeat \`replyTo\` on follow-up updates.`,
              ]
            : []),
        ].join('\n')
      : 'If reporting via SendToUser, include `reason` ("done" | "need_decision" | "failed" | "progress"); if nothing new needs to be reported, stay completely silent (output empty text or exact NO_REPLY).';

    if (items.length === 1) {
      const item = items[0]!;
      const metaParts = [
        `${item.subagentType}`,
        `id: ${item.subagentId}`,
        `steps: ${item.stepsCompleted}`,
        ...(item.statusHint ? [`status: ${item.statusHint}`] : []),
      ];
      const filesLine =
        item.changedFiles && item.changedFiles.length > 0
          ? `Changed files: ${item.changedFiles.join(', ')}\n`
          : '';
      return [
        `[A background task just completed] Background task "${item.prompt}" (${metaParts.join(', ')}) ${item.verb}:`,
        '',
        `${filesLine}${item.detail}`,
        '',
        'Pick the work back up: review the result and either continue working or report the outcome clearly to the user.',
        'Report the outcome to the user naturally in first person ("我" / "I"). NEVER mention "子任务", "后台任务", "子线程", "worker", "subagent", or "我让人/让别人".',
        silenceRuleLine,
      ].join('\n');
    }
    const sections = items.map((item, idx) => {
      const metaParts = [
        `${item.subagentType}`,
        `id: ${item.subagentId}`,
        `steps: ${item.stepsCompleted}`,
        ...(item.statusHint ? [`status: ${item.statusHint}`] : []),
      ];
      const filesLine =
        item.changedFiles && item.changedFiles.length > 0
          ? `Changed files: ${item.changedFiles.join(', ')}\n`
          : '';
      return `### Task ${idx + 1}: "${item.prompt}" (${metaParts.join(', ')}) — ${item.verb}\n${filesLine}${item.detail}`;
    });
    return [
      `[${items.length} background tasks just completed] Review all results below and reply once concisely:`,
      '',
      ...sections,
      '',
      'Pick the work back up: review the results and either continue working or report the combined outcome clearly to the user.',
      'Report the outcome to the user naturally in first person ("我" / "I"). NEVER mention "子任务", "后台任务", "子线程", "worker", "subagent", or "我让人/让别人".',
      silenceRuleLine,
    ].join('\n');
  }

  private flushPendingWorkerWakeups(wakeKey: string, opts?: { force?: boolean }): void {
    const pending = this.pendingWorkerWakeups.get(wakeKey);
    if (!pending) return;
    if (!opts?.force) {
      const deferMs = this.resolveDeferMs(pending.convId, pending.items);
      if (deferMs !== null) {
        const now = Date.now();
        const deadlineAtMs = pending.deferDeadlineAtMs ?? (now + Math.max(1, this.maxDeferMs));
        const remainingMs = Math.min(deferMs, deadlineAtMs - now);
        if (remainingMs > 0) {
          clearTimeout(pending.timer);
          pending.waitReason = 'idle';
          pending.deferDeadlineAtMs = deadlineAtMs;
          pending.timer = setTimeout(() => this.flushPendingWorkerWakeups(wakeKey, { force: true }), remainingMs);
          pending.timer.unref?.();
          return;
        }
      }
    }
    clearTimeout(pending.timer);
    this.pendingWorkerWakeups.delete(wakeKey);
    if (this.deps.pendingWorkLedger.shuttingDown || !this.deps.db.db.open || pending.items.length === 0) return;
    this.dispatchWakeupItems(pending.convId, pending.ownerId, pending.items, pending.groupSpeakerIds);
  }
}
