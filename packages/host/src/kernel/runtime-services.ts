import type { EventBus } from '../events/bus.js';
import type { HostDatabase } from '../storage/db.js';
import { ApprovalExpirySweeper, type ApprovalExpiryDeps } from './approval-expiry.js';
import { backgroundCompletionNotice, publishBackgroundActivity } from './background-completion.js';
import { autoCompactionThreshold, type AutoCompactionController } from './compaction.js';
import type { ContextObservations } from './context-observations.js';
import {
  BackgroundJobManager, IdleCompactionScheduler, type MemoryExtractionController, type ToolSpillStore,
} from './engine/index.js';
import { hasMicroCompactableBloat, microCompactTranscript } from './engine/micro-compaction.js';
import { evaluateProactiveDecisionGate, ProactiveEngine } from './proactive.js';
import { resolvePromptCacheRetentionMs } from './prompt-retention.js';
import type { ModelRouter } from './router.js';
import { BackgroundWorkWatchdog, describeInterruptedWork, type PendingWorkLedger } from './turn-continuity.js';
import type { TurnLifecycle } from './turn-lifecycle.js';
import type { RunHiddenTurn } from './turn-queue.js';

export function createApprovalExpiry(db: HostDatabase, expire: ApprovalExpiryDeps['expire']) {
  return new ApprovalExpirySweeper({
    listPending: () => {
      if (!db.db.open) return [];
      try {
        db.reconcileStaleApprovalActivities();
      } catch {
        // best-effort stale inbox reconciliation
      }
      return db.db
        .prepare(
          'SELECT agent_id AS agentId, entry_id AS entryId, expires_at_ms AS expiresAtMs FROM approvals WHERE status = ? ORDER BY created_at_ms ASC',
        )
        .all('pending') as Array<{ agentId: string; entryId: string; expiresAtMs: number | null }>;
    },
    expire,
  });
}

/** Idle maintenance respects both provider retention and the current compaction policy. */
export function createIdleCompaction(deps: {
  db: HostDatabase;
  router: ModelRouter;
  turns: TurnLifecycle;
  toolSpills: ToolSpillStore;
  observations: ContextObservations;
  memoryExtractor: MemoryExtractionController;
  compactIfNeeded: AutoCompactionController['compactIfNeeded'];
  invalidateSentPrefixState: (id: string) => void;
  compactIdleWorkersForAgent: (id: string, percent: number) => Promise<number>;
}) {
  const idleTtlEnvRaw = Number(process.env.ROKBOT_IDLE_COMPACTION_TTL_MS ?? '');
  const idleTtlOverrideMs =
    Number.isFinite(idleTtlEnvRaw) && idleTtlEnvRaw > 0 ? Math.max(1_000, Math.floor(idleTtlEnvRaw)) : null;
  const idlePollEnvRaw = Number(process.env.ROKBOT_IDLE_COMPACTION_POLL_MS ?? '');
  const idlePollOverrideMs =
    Number.isFinite(idlePollEnvRaw) && idlePollEnvRaw > 0 ? Math.max(250, Math.floor(idlePollEnvRaw)) : null;
  return new IdleCompactionScheduler(
    {
      isRunning: (agentId) => deps.turns.busy(agentId),
      getContextWindowTokens: (agentId) => {
        const candidate = deps.router.resolveCandidates(agentId)[0];
        return autoCompactionThreshold(candidate) === 0 ? null : candidate?.contextWindowTokens ?? 128_000;
      },
      getSummaryThresholdTokens: (agentId) => {
        const candidate = deps.router.resolveCandidates(agentId)[0];
        if (candidate?.contextMode === 'manual') return null;
        const raw = Number(candidate?.summaryThresholdTokens ?? 0);
        return Number.isFinite(raw) && raw > 0 ? raw : null;
      },
      getMinIdleMs: (agentId) => {
        if (idleTtlOverrideMs !== null) return idleTtlOverrideMs;
        const cand = deps.router.resolveCandidates(agentId)[0];
        const apiFormat = cand?.provider?.apiFormat ?? cand?.providerConfig?.apiFormat ?? '';
        const retentionMs = resolvePromptCacheRetentionMs(apiFormat, cand?.model ?? '');
        if (retentionMs >= 60 * 60_000) return retentionMs + 5 * 60_000;
        if (retentionMs >= 50 * 60_000) return 65 * 60_000;
        return 5 * 60_000;
      },
      hasMicroCompactableBloat: (agentId) => hasMicroCompactableBloat(deps.db, agentId),
      compactAgent: async (agentId, estimatedTokens) => {
        const rec = deps.db.getAgentRecord(agentId);
        if (!rec || !deps.db.db.open || autoCompactionThreshold(deps.router.resolveCandidates(agentId)[0]) === 0) return false;
        const micro = microCompactTranscript({
          db: deps.db,
          spillStore: deps.toolSpills,
          agentId,
        });
        if (micro.compacted) {
          deps.invalidateSentPrefixState(agentId);
          deps.observations.lastMicroCompactionByAgent.set(agentId, {
            atMs: Date.now(),
            compactedEntries: micro.compactedEntries,
            savedChars: micro.savedChars,
            estimatedSavedTokens: micro.estimatedSavedTokens,
          });
        }
        const remainingEstimated = Math.max(0, estimatedTokens - micro.estimatedSavedTokens);
        await deps.memoryExtractor.flushBeforeCompaction(agentId);
        const candidate = deps.router.resolveCandidates(agentId)[0];
        if (autoCompactionThreshold(candidate) === 0) return micro.compacted;
        const win = candidate?.contextWindowTokens ?? 128_000;
        // autoCompactionThreshold maps "unset" to a fixed 96k default; read the raw value so the
        // half-window fallback stays reachable when no threshold is configured.
        const configuredThreshold = Number(candidate?.summaryThresholdTokens ?? 0);
        const threshold = configuredThreshold > 0 ? configuredThreshold : Math.floor(win * 0.5);
        const res =
          remainingEstimated >= threshold
            ? deps.compactIfNeeded({
                agentId,
                ownerUserId: rec.ownerUserId,
                estimatedTokens: remainingEstimated,
                summaryThresholdTokens: threshold,
              })
            : { compacted: false };
        if (res.compacted) deps.invalidateSentPrefixState(agentId);
        const compactedWorkers = await deps.compactIdleWorkersForAgent(agentId, 65).catch(() => 0);
        return micro.compacted || res.compacted || compactedWorkers > 0;
      },
    },
    {
      ...(idleTtlOverrideMs !== null ? { idleMs: Math.min(5 * 60_000, idleTtlOverrideMs) } : {}),
      ...(idlePollOverrideMs !== null ? { pollIntervalMs: idlePollOverrideMs } : {}),
    },
  );
}

/** Wake the owning conversation when work ends or stalls. */
export function createBackgroundServices(deps: {
  db: HostDatabase;
  bus: EventBus;
  toolSpills: ToolSpillStore;
  pendingWorkLedger: PendingWorkLedger;
  syncActiveProgress: (agentId: string, opts: { publish: boolean }) => void;
  runHiddenTurn: RunHiddenTurn;
}) {
  const backgroundJobs = new BackgroundJobManager({
    spillStore: deps.toolSpills,
    onJobExited: (job) => {
      if (!deps.db.db.open || deps.pendingWorkLedger.shuttingDown) return;
      const conv = deps.db.getAgentRecord(job.agentId);
      if (!conv) return;
      publishBackgroundActivity(deps.db, deps.bus, conv.ownerUserId, job);
      deps.syncActiveProgress(job.agentId, { publish: true });
      if (job.status === 'completed' || job.status === 'failed' || job.status === 'timed_out') {
        const wakeupNotice = backgroundCompletionNotice(backgroundJobs, job);
        void deps.runHiddenTurn(job.agentId, conv.ownerUserId, wakeupNotice, {
          role: 'parent', contextNotice: true, backgroundJobId: job.jobId,
        }).catch(() => undefined);
      }
    },
  });
  const backgroundWatchdog = new BackgroundWorkWatchdog(
    deps.pendingWorkLedger,
    (entry, idleMs, elapsedMs) => {
      if (!deps.db.db.open || deps.pendingWorkLedger.shuttingDown) return;
      const conv = deps.db.getAgentRecord(entry.agentId);
      if (!conv) return;
      const notice = describeInterruptedWork(entry, { type: 'stall', idleMs, elapsedMs });
      const stallAct = deps.db.createActivityItem({
        userId: conv.ownerUserId,
        agentId: entry.agentId,
        kind: 'subagent-stalled',
        title: `Background task stalled (${entry.subagentType ?? entry.kind})`,
        body: notice.slice(0, 300),
        payload: { workId: entry.workId, kind: entry.kind, idleMs, elapsedMs },
      });
      deps.bus.publish(
        'activity-inbox',
        { action: 'created', itemId: stallAct.id, agentId: entry.agentId },
        { ownerUserId: conv.ownerUserId, agentId: entry.agentId },
      );
      void deps.runHiddenTurn(entry.agentId, conv.ownerUserId, notice, {
        role: 'parent',
        ...(entry.speakerIds ? { groupSpeakerIds: entry.speakerIds } : {}),
      });
    },
  );
  return { backgroundJobs, backgroundWatchdog };
}

export function createProactiveEngine(deps: {
  db: HostDatabase;
  router: ModelRouter;
  runHiddenTurn: RunHiddenTurn;
  drainAgent: (agentId: string) => Promise<void>;
  isDemoLlmMode: () => boolean;
}) {
  const proactive = new ProactiveEngine(deps.db);
  proactive.setTriggerHandler(async (agentId, userId, promptHint) => {
    await deps.runHiddenTurn(agentId, userId, promptHint, { role: 'parent', proactiveTurn: true });
    await deps.drainAgent(agentId);
  });
  proactive.setDecisionGate(async (ctx) => {
    if (deps.isDemoLlmMode()) return null;
    const gate = await deps.router.resolveDecisionProvider({ scenario: 'decisionGate' }).catch(() => null);
    if (!gate || gate.provider.kind === 'openai-moderation') return null;
    const res = await evaluateProactiveDecisionGate(gate.provider, ctx);
    deps.router.recordDecisionLog({
      agentId: ctx.agentId,
      scenario: 'proactiveGate',
      providerId: gate.providerId,
      model: gate.model,
      ok: res.decision !== null,
      label: res.decision,
      ...(res.latencyMs !== undefined ? { latencyMs: res.latencyMs } : {}),
    });
    return res.decision;
  });
  return proactive;
}
