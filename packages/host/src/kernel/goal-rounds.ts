import type { HostDatabase } from '../storage/db.js';
import { buildGoalContinuationPrompt, type WorkingStateProjector } from './engine/index.js';
import type { PendingWorkLedger } from './turn-continuity.js';
import type { RunHiddenTurn } from './turn-queue.js';

type GoalTimers = Map<string, ReturnType<typeof setTimeout>>;

export function cancelScheduledGoalRound(timers: GoalTimers, agentId: string): void {
  const existing = timers.get(agentId);
  if (existing) {
    clearTimeout(existing);
    timers.delete(agentId);
  }
}

/** A pause, replacement or explicit clear must fence off an already scheduled round. */
export function scheduleGoalRound(deps: {
  db: HostDatabase;
  timers: GoalTimers;
  pendingWorkLedger: PendingWorkLedger;
  workingState: WorkingStateProjector;
  cancelScheduledGoalRound: (agentId: string) => void;
  runHiddenTurn: RunHiddenTurn;
}, convId: string, userId: string, expectedVersion: number): void {
  deps.cancelScheduledGoalRound(convId);
  const timer = setTimeout(() => {
    deps.timers.delete(convId);
    if (deps.pendingWorkLedger.shuttingDown || !deps.db.db.open) return;
    const goal = deps.db.getAgentGoal(convId);
    if (!goal || goal.status !== 'active' || goal.mode !== 'same_session' || goal.version !== expectedVersion) {
      return;
    }
    const wsSummary = deps.workingState.formatForPrompt(convId);
    const nextPrompt = buildGoalContinuationPrompt(goal, wsSummary);
    void deps.runHiddenTurn(convId, userId, nextPrompt, { role: 'parent' });
  }, 100);
  timer.unref?.();
  deps.timers.set(convId, timer);
}

export function controlGoal(deps: {
  db: HostDatabase;
  cancelScheduledGoalRound: (agentId: string) => void;
  scheduleGoalRound: (agentId: string, userId: string, expectedVersion: number) => void;
  syncActiveProgress: (agentId: string, opts: { publish: boolean }) => void;
}, agentId: string, action: 'pause' | 'resume' | 'clear') {
  if (action === 'clear') {
    deps.cancelScheduledGoalRound(agentId);
    deps.db.clearAgentGoal(agentId);
    deps.syncActiveProgress(agentId, { publish: true });
    return { ok: true, goal: null };
  }
  const existing = deps.db.getAgentGoal(agentId);
  if (!existing) {
    return { ok: false, error: 'No active goal found', goal: null };
  }
  const nextStatus = action === 'pause' ? 'paused' : 'active';
  if (nextStatus === 'paused') {
    deps.cancelScheduledGoalRound(agentId);
  }
  const goal = deps.db.upsertAgentGoal({
    ...existing,
    status: nextStatus,
    ...(nextStatus === 'active'
      ? { blockCode: null, blockReason: null, consecutiveNoProgress: 0, consecutiveErrors: 0 }
      : {}),
    version: existing.version + 1,
    updatedAtMs: Date.now(),
    expectedVersion: existing.version,
  });
  if (!goal) {
    return {
      ok: false,
      error: 'Goal was modified or cleared concurrently',
      goal: deps.db.getAgentGoal(agentId),
    };
  }
  deps.syncActiveProgress(agentId, { publish: true });
  if (nextStatus === 'active') {
    const ownerId = deps.db.getAgentRecord(agentId)?.ownerUserId ?? '';
    if (ownerId) {
      deps.scheduleGoalRound(agentId, ownerId, goal.version);
    }
  }
  return { ok: true, goal };
}
