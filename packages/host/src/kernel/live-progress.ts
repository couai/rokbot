import type { EventBus } from '../events/bus.js';
import type { AgentRecord, HostDatabase } from '../storage/db.js';
import type { LiveWorkerSummary } from '../storage/repos/context.js';
import {
  buildSessionProjection, classifyShellCommandIntent, formatSemanticToolStep,
  formatUserFacingLiveStepDetail, looksLikeRawShellCommand, summarizeTaskIntent,
  type BackgroundJobManager, type PlanModeManager, type SessionProjection, type SpanCollector,
  type SubagentRecord, type SubagentRuntime, type TurnSteerController, type WorkingStateProjector,
} from './engine/index.js';
import type { PendingWorkLedger } from './turn-continuity.js';
import type { TurnLifecycle } from './turn-lifecycle.js';
import type { WorkerActivity } from './worker-activity.js';

/** Overlay live activity on the durable progress shown by the host. */
export function attachLiveProgress(deps: {
  db: HostDatabase;
  subagents: SubagentRuntime;
  pendingWorkLedger: PendingWorkLedger;
  subagentLiveActivity: WorkerActivity['subagentLiveActivity'];
  backgroundJobs: BackgroundJobManager;
  turnSteer: TurnSteerController;
  getExternalWorkers?: (agentId: string) => LiveWorkerSummary[];
}): void {
  deps.db.getLiveWorkersForAgent = (agentId: string) => {
    const now = Date.now();
    const runningSubs = deps.subagents.listRunningForConversation(agentId, { excludeOrigin: 'voice' });
    const ledgerByWorkId = new Map(
      deps.pendingWorkLedger
        .listLiveWork(agentId)
        .filter((w) => w.kind !== 'turn')
        .map((w) => [w.workId, w]),
    );
    const formatRoleLabel = (role: string): string => {
      const r = role.trim().toLowerCase();
      if (r === 'explore' || r === 'explorer') return '探索分析';
      if (r === 'coder' || r === 'coding' || r === 'engineer' || r === 'worker') return '编写与修改代码';
      if (r === 'research' || r === 'researcher') return '调研检索';
      if (r === 'reviewer' || r === 'review') return '评审检查';
      if (r === 'general' || r === 'assistant' || !r) return '处理中';
      return '处理中';
    };
    const subagentWorkers: LiveWorkerSummary[] = runningSubs.map((r) => {
      const entry = ledgerByWorkId.get(r.id);
      const live = deps.subagentLiveActivity.get(r.id);
      const intentTitle = summarizeTaskIntent(r.prompt, 44);
      const safeFallbackPrompt = !looksLikeRawShellCommand(r.prompt) ? r.prompt.slice(0, 120) : '';
      return {
        kind: 'subagent',
        workId: r.id,
        title: intentTitle || safeFallbackPrompt || formatRoleLabel(r.subagentType),
        status: 'running',
        elapsedMs: Math.max(0, now - r.startedAtMs),
        toolCallCount: entry?.toolCallCount ?? r.stepsCompleted,
        lastActivity: live?.activity ?? entry?.lastActivity ?? formatRoleLabel(r.subagentType),
        stalled: false,
        ...(r.model ? { model: r.model } : {}),
        startedAtMs: r.startedAtMs,
        background: r.background,
      };
    });
    let externalWorkers: LiveWorkerSummary[] = [];
    if (deps.getExternalWorkers) {
      try {
        externalWorkers = deps.getExternalWorkers(agentId);
      } catch {
        externalWorkers = [];
      }
    }
    return externalWorkers.length > 0 ? [...subagentWorkers, ...externalWorkers] : subagentWorkers;
  };
  deps.db.getLiveBackgroundJobsForAgent = (agentId: string) =>
    deps.backgroundJobs.listJobs(agentId);
  deps.db.getLiveStepForAgent = (agentId: string) => {
    const snap = deps.turnSteer.getTurnSnapshot(agentId);
    if (!snap?.activeTool) return null;
    return {
      stepIndex: Math.max(1, snap.activeTool.stepIndex),
      toolName: snap.activeTool.toolName,
      ...(snap.activeTool.detail ? { detail: snap.activeTool.detail } : {}),
      label:
        snap.activeTool.label ||
        formatSemanticToolStep(snap.activeTool.toolName, undefined, 'zh'),
      ...(snap.taskSummary ? { taskSummary: snap.taskSummary } : {}),
      startedAtMs: snap.activeTool.startedAtMs,
    };
  };
}

export function syncActiveProgress(
  db: HostDatabase, bus: EventBus, planMode: PlanModeManager, agentId: string, opts: { publish?: boolean },
): AgentRecord | null {
  if (!db.db.open) return null;
  const current = db.getAgentRecord(agentId);
  if (!current) return null;
  const hasLiveWorkers = (db.getLiveWorkersForAgent?.(agentId).length ?? 0) > 0;
  const hasLiveJobs = (db.getLiveBackgroundJobsForAgent?.(agentId).filter((j) => j.status === 'running').length ?? 0) > 0;
  const plan = planMode.get(agentId);
  const hasPlan = plan.status === 'awaiting_approval' || plan.status === 'planning';
  const goal = db.getAgentGoal(agentId);
  const hasGoal = Boolean(goal && (goal.status === 'active' || goal.status === 'blocked'));
  if (
    current.activeProgress !== null ||
    hasLiveWorkers ||
    hasLiveJobs ||
    hasPlan ||
    hasGoal ||
    db.listAgentTasks(agentId).some(
      (t) => t.status === 'queued' || t.status === 'in_progress' || t.status === 'for_review',
    )
  ) {
    db.recomputeActiveProgress(agentId);
  }
  const latest = db.getAgentRecord(agentId);
  if (opts.publish && latest) {
    bus.publish(
      'agent-upserted',
      { activeAgentId: agentId, agent: db.toAgentSummary(latest, false) },
      { ownerUserId: latest.ownerUserId, agentId },
    );
  }
  return latest;
}

export function getSessionProjection(deps: {
  db: HostDatabase;
  turns: TurnLifecycle;
  planMode: PlanModeManager;
  workingState: WorkingStateProjector;
  listSubagents: (agentId: string) => SubagentRecord[];
  subagentLiveActivity: WorkerActivity['subagentLiveActivity'];
  backgroundJobs: BackgroundJobManager;
  tracer: SpanCollector;
  hasPendingWakeup?: (agentId: string) => boolean;
}, agentId: string): SessionProjection {
  const ag = deps.db.getAgentRecord(agentId);
  const pendingRow = deps.db.db
    .prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE agent_id = ? AND status = 'pending'")
    .get(agentId) as { cnt?: number } | undefined;
  const snapRow = deps.db.db
    .prepare('SELECT COUNT(*) AS cnt FROM turn_file_snapshots WHERE agent_id = ?')
    .get(agentId) as { cnt?: number } | undefined;
  return buildSessionProjection({
    agentId,
    isRunning: Boolean(ag?.isRunning) || deps.turns.current(agentId)?.state === 'WAITING_TOOL',
    awaitingUserResponse: ag?.awaitingUserResponse ?? null,
    ...(deps.hasPendingWakeup ? { pendingWakeup: deps.hasPendingWakeup(agentId) } : {}),
    plan: deps.planMode.get(agentId),
    goal: deps.db.getAgentGoal(agentId),
    workingState: deps.workingState.get(agentId),
    activeSubagents: deps
      .listSubagents(agentId)
      .filter((sub) => sub.status === 'running')
      .map((sub) => {
        const live = deps.subagentLiveActivity.get(sub.id);
        const intentTitle = summarizeTaskIntent(sub.prompt, 48);
        const title =
          intentTitle ||
          (!looksLikeRawShellCommand(sub.prompt) ? sub.prompt.slice(0, 120) : '后台任务');
        return live ? { ...sub, title, currentActivity: live.activity } : { ...sub, title };
      }),
    backgroundJobs: deps.backgroundJobs
      .listJobs(agentId)
      .filter((job) => job.status === 'running')
      .map((job) => {
        const jobArgs = job.intent ? { intent: job.intent } : undefined;
        const explicitIntent = job.intent?.trim() && !looksLikeRawShellCommand(job.intent) ? job.intent.trim() : '';
        const label =
          explicitIntent ||
          classifyShellCommandIntent(job.command, 'zh') ||
          '后台执行命令';
        const waitingFor = formatUserFacingLiveStepDetail('box_exec', jobArgs, job.command, label, 'zh');
        return {
          ...job,
          label,
          ...(waitingFor ? { waitingFor } : {}),
        };
      }),
    pendingApprovalsCount: Number(pendingRow?.cnt ?? 0),
    fileSnapshotsCount: Number(snapRow?.cnt ?? 0),
    recentSpans: deps.tracer.getRecentSpans(30, agentId),
  });
}
