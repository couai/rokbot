import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import type { ContextObservations } from './context-observations.js';
import {
  formatCompactWorkerWakeupDetail,
  type IdleCompactionScheduler,
  type SubagentOutcome,
  type SubagentRecord,
  type SubagentRuntime,
  type ToolSpillStore,
  type WorkerResourceLock,
} from './engine/index.js';
import { stripThinkTagBlocks } from './providers/think-tag-filter.js';
import type { PendingWorkLedger } from './turn-continuity.js';
import type { VoiceActivity, WorkerActivity } from './worker-activity.js';

interface WorkerReport {
  subagentId: string;
  subagentType: string;
  prompt: string;
  verb: string;
  detail: string;
  stepsCompleted: number;
  changedFiles?: string[];
  requireParentReport?: boolean;
  targetUserEntryId?: string;
  targetUserSeq?: number;
  targetUserPrompt?: string;
}

interface WorkerCompletionDeps {
  db: HostDatabase;
  bus: EventBus;
  observations: ContextObservations;
  workerActivity: WorkerActivity;
  voiceActivity: VoiceActivity;
  workerResourceLock: WorkerResourceLock;
  idleCompaction: IdleCompactionScheduler;
  subagents: SubagentRuntime;
  pendingWorkLedger: PendingWorkLedger;
  toolSpills: ToolSpillStore;
  syncActiveProgress: (agentId: string, opts: { publish: boolean }) => void;
  runHiddenTurn: (agentId: string, userId: string, prompt: string, opts: {
    role: 'parent'; contextNotice: boolean; groupSpeakerIds?: string[];
    requireVisibleReply?: boolean; targetUserEntryId?: string; targetUserSeq?: number;
  }) => Promise<void>;
}

/** Settle a worker once, routing voice results to the call and coalescing sibling wakeups for chat. */
export class WorkerCompletion {
  private readonly pendingWorkerWakeups = new Map<string, {
    convId: string;
    ownerId: string;
    groupSpeakerIds?: string[];
    items: WorkerReport[];
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(private readonly deps: WorkerCompletionDeps) {}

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

  stop(): void {
    for (const id of this.pendingWorkerWakeups.keys()) this.cancelWakeup(id);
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
      const stickyEntry = {
        subagentId: record.id,
        summary: (outcome.result || record.prompt).replace(/\s+/g, ' ').trim().slice(0, 240),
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
      const body = (outcome.status === 'done' ? outcome.result : outcome.error || outcome.result).slice(0, 300);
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
          ...(record.origin ? { origin: record.origin } : {}),
          ...(record.peerDelegation ? { peerDelegation: record.peerDelegation } : {}),
        },
      });
      if (skipWake || record.peerDelegation) {
        this.deps.db.markActivityRead(ownerId, subAct.id);
      } else {
        this.deps.bus.publish(
          'activity-inbox',
          { action: 'created', itemId: subAct.id, agentId: record.conversationAgentId },
          { ownerUserId: ownerId, agentId: record.conversationAgentId },
        );
      }
    }

    // Voice-origin workers report back strictly within the voice call instead of waking main chat.
    if (record.origin === 'voice') {
      const rawVoiceReport = outcome.status === 'done' ? outcome.result : outcome.error || outcome.result;
      const cleanVoiceSummary = stripThinkTagBlocks(rawVoiceReport)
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
      }
      return;
    }

    // Auto-wake parent bot when a background subagent finishes or fails (mirrors background-recovery.mjs).
    // Coalesce concurrent sibling completions into a single parent wakeup turn when siblings are still running.
    if (
      record.background &&
      !skipWake &&
      !this.deps.pendingWorkLedger.shuttingDown &&
      outcome.status !== 'aborted'
    ) {
      const verb = outcome.status === 'done' ? 'finished' : 'failed';
      const rawReport = outcome.status === 'done' ? outcome.result : outcome.error || outcome.result;
      const compactReport = formatCompactWorkerWakeupDetail({
        rawText: rawReport,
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
        ...(record.requireParentReport ? { requireParentReport: true } : {}),
        ...(record.targetUserEntryId ? { targetUserEntryId: record.targetUserEntryId } : {}),
        ...(record.targetUserSeq ? { targetUserSeq: record.targetUserSeq } : {}),
        ...(record.targetUserPrompt ? { targetUserPrompt: record.targetUserPrompt } : {}),
      };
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
      const coalesceMs = Math.max(0, Number(process.env.ROKBOT_WORKER_WAKEUP_COALESCE_MS ?? 600));
      if (record.peerDelegation || (!existingBuf && (!otherRunning || coalesceMs === 0))) {
        const wakePrompt = this.formatCoalescedWorkerWakePrompt([item]);
        const targetItem = item.requireParentReport ? item : undefined;
        void this.deps.runHiddenTurn(convId, ownerId, wakePrompt, {
          role: 'parent', contextNotice: true,
          ...(targetItem ? { requireVisibleReply: true } : {}),
          ...(targetItem?.targetUserEntryId ? { targetUserEntryId: targetItem.targetUserEntryId } : {}),
          ...(targetItem?.targetUserSeq ? { targetUserSeq: targetItem.targetUserSeq } : {}),
          ...(groupSpeakerIds ? { groupSpeakerIds } : {}),
        });
      } else if (existingBuf) {
        existingBuf.items.push(item);
        if (!otherRunning) {
          this.flushPendingWorkerWakeups(wakeKey);
        } else {
          clearTimeout(existingBuf.timer);
          existingBuf.timer = setTimeout(() => this.flushPendingWorkerWakeups(wakeKey), coalesceMs);
          existingBuf.timer.unref?.();
        }
      } else {
        const timer = setTimeout(() => this.flushPendingWorkerWakeups(wakeKey), coalesceMs);
        timer.unref?.();
        this.pendingWorkerWakeups.set(wakeKey, {
          convId,
          ownerId,
          ...(groupSpeakerIds ? { groupSpeakerIds } : {}),
          items: [item],
          timer,
        });
      }
    }
  }

  private formatCoalescedWorkerWakePrompt(items: WorkerReport[]): string {
    const requiredItem = items.find((item) => item.requireParentReport);
    const silenceRuleLine = requiredItem
      ? [
          `The user is STILL waiting for a direct answer${requiredItem.targetUserPrompt ? ` to "${requiredItem.targetUserPrompt.slice(0, 120)}"` : ''} (no final reply was delivered before hand-off). You MUST deliver a clear, helpful first-person reply now — NEVER stay silent or output NO_REPLY.`,
          ...(requiredItem.targetUserEntryId
            ? [
                `If newer conversation messages arrived after entry "${requiredItem.targetUserEntryId}", quote that original message via SendToUser(replyTo: "${requiredItem.targetUserEntryId}") or a brief \`> quote\` so it is clear which message you are answering.`,
              ]
            : []),
        ].join('\n')
      : 'If nothing new needs to be reported, stay completely silent (output empty text or exact NO_REPLY).';

    if (items.length === 1) {
      const item = items[0]!;
      const metaParts = [`${item.subagentType}`, `id: ${item.subagentId}`, `steps: ${item.stepsCompleted}`];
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
      const metaParts = [`${item.subagentType}`, `id: ${item.subagentId}`, `steps: ${item.stepsCompleted}`];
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

  private flushPendingWorkerWakeups(wakeKey: string): void {
    const pending = this.pendingWorkerWakeups.get(wakeKey);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingWorkerWakeups.delete(wakeKey);
    if (this.deps.pendingWorkLedger.shuttingDown || !this.deps.db.db.open || pending.items.length === 0) return;
    const wakePrompt = this.formatCoalescedWorkerWakePrompt(pending.items);
    const targetItem = pending.items.find((item) => item.requireParentReport);
    void this.deps.runHiddenTurn(pending.convId, pending.ownerId, wakePrompt, {
      role: 'parent', contextNotice: true,
      ...(targetItem ? { requireVisibleReply: true } : {}),
      ...(targetItem?.targetUserEntryId ? { targetUserEntryId: targetItem.targetUserEntryId } : {}),
      ...(targetItem?.targetUserSeq ? { targetUserSeq: targetItem.targetUserSeq } : {}),
      ...(pending.groupSpeakerIds ? { groupSpeakerIds: pending.groupSpeakerIds } : {}),
    });
  }
}
