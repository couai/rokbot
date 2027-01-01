import { hasHarmonyDevice, harmonyRunSnapshot } from '../harmony-runs.js';
import {
  classifyShellCommandIntent, formatSemanticToolStep, formatUserFacingLiveStepDetail,
  looksLikeRawShellCommand, summarizeTaskIntent,
} from '../../kernel/engine/turn-steer.js';
import { badRequest } from '../../util/http.js';
import { uuid } from '../../util/ids.js';
import type { UserRole, AgentRecord, CanonicalTaskStatus, AgentTaskRow, SuggestionHabitRow, LibraryPinRow, LibraryDocRow } from '../db-types.js';
import { normalizeTaskStatus, formatTaskShortTitle, safeJsonParse, pickLeadOpenTask } from '../db-helpers.js';
import type { BoundOperation, SqliteStore, JsonScopes, ProgressHooks, AgentRecords } from './context.js';
import type { getAgentGoal, getAgentPlan, getAgentWorkingState } from './orchestration.js';

interface TaskStore extends SqliteStore, AgentRecords, ProgressHooks, JsonScopes {
  listAgentRecordsForUser(userId: string, role: UserRole): AgentRecord[];
  getAgentGoal: BoundOperation<typeof getAgentGoal>;
  getAgentPlan: BoundOperation<typeof getAgentPlan>;
  getAgentWorkingState: BoundOperation<typeof getAgentWorkingState>;
  getAgentProgressSnapshot: BoundOperation<typeof getAgentProgressSnapshot>;
  getLibraryDoc: BoundOperation<typeof getLibraryDoc>;
  listAgentTasks: BoundOperation<typeof listAgentTasks>;
  listLibraryPins: BoundOperation<typeof listLibraryPins>;
  recomputeActiveProgress: BoundOperation<typeof recomputeActiveProgress>;
}

function mapAgentTaskRow(r: Record<string, unknown>): AgentTaskRow {
  const id = String(r.id);
  const done = Boolean(r.done);
  const status = normalizeTaskStatus(r.status, done);
  return {
    id,
    key: typeof r.task_key === 'string' && r.task_key.trim() ? r.task_key.trim() : id,
    agentId: String(r.agent_id),
    title: String(r.title),
    status,
    notes: typeof r.notes === 'string' ? r.notes : '',
    done: done || status === 'done',
    read: Boolean(r.read),
    pinned: Boolean(r.pinned),
    createdAtMs: Number(r.created_at_ms ?? 0),
    updatedAtMs: Number(r.updated_at_ms),
  };
}

export function listAgentTasks(self: TaskStore, agentId: string): AgentTaskRow[] {
  const rows = self.db
    .prepare('SELECT * FROM agent_tasks WHERE agent_id = ? ORDER BY pinned DESC, updated_at_ms DESC, created_at_ms DESC')
    .all(agentId) as Record<string, unknown>[];
  return rows.map(mapAgentTaskRow);
}

interface PreloadedProgressContext {
  pendingApprovals: number;
  plan: ReturnType<TaskStore['getAgentPlan']>;
  goal: ReturnType<TaskStore['getAgentGoal']>;
  workingState: ReturnType<TaskStore['getAgentWorkingState']>;
}

function computeActiveProgress(
  self: TaskStore,
  agent: AgentRecord,
  tasks: readonly AgentTaskRow[],
  preloaded?: PreloadedProgressContext,
): Record<string, unknown> | null {
  const agentId = agent.id;
  const doneTotal = tasks.filter((t) => t.status === 'done' || t.done).length;
  const RECENT_DONE_WINDOW_MS = 24 * 60 * 60 * 1000;
  const doneCutoffMs = Date.now() - RECENT_DONE_WINDOW_MS;
  const done = tasks.filter((t) => {
    const isDone = t.status === 'done' || t.done;
    if (!isDone) return false;
    return Number(t.updatedAtMs ?? 0) >= doneCutoffMs;
  }).length;
  const blocked = tasks.filter((t) => t.status === 'for_review').length;
  const open = tasks.filter((t) => t.status === 'queued' || t.status === 'in_progress' || t.status === 'for_review').length;
  const total = done + open;
  const liveWorkers = self.getLiveWorkersForAgent?.(agentId) ?? [];
  const runningWorkers = liveWorkers.length;
  const allJobs = self.getLiveBackgroundJobsForAgent?.(agentId) ?? [];
  const runningJobsList = allJobs.filter((j) => j.status === 'running');
  const runningJobs = runningJobsList.length;
  const totalBg = runningWorkers + runningJobs;
  const hasOpenTasks = open > 0 || blocked > 0;

  let pendingApprovals = 0;
  if (preloaded) {
    pendingApprovals = preloaded.pendingApprovals;
  } else {
    try {
      const pendingRow = self.db
        .prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE agent_id = ? AND status = 'pending'")
        .get(agentId) as { cnt?: number } | undefined;
      pendingApprovals = Math.max(0, Number(pendingRow?.cnt ?? 0));
    } catch {
      pendingApprovals = 0;
    }
  }

  let plan: ReturnType<TaskStore['getAgentPlan']> = null;
  if (preloaded) {
    plan = preloaded.plan;
  } else {
    try {
      plan = self.getAgentPlan(agentId);
    } catch {
      plan = null;
    }
  }
  const planActive = Boolean(
    plan && (plan.status === 'awaiting_approval' || plan.status === 'planning'),
  );

  let goal: ReturnType<TaskStore['getAgentGoal']> = null;
  if (preloaded) {
    goal = preloaded.goal;
  } else {
    try {
      goal = self.getAgentGoal(agentId);
    } catch {
      goal = null;
    }
  }
  const goalActive = Boolean(goal && (goal.status === 'active' || goal.status === 'blocked'));

  let workingState: ReturnType<TaskStore['getAgentWorkingState']> = null;
  if (preloaded) {
    workingState = preloaded.workingState;
  } else {
    try {
      workingState = self.getAgentWorkingState(agentId);
    } catch {
      workingState = null;
    }
  }
  const touchedFilesCount = workingState?.touchedFiles?.length ?? 0;
  const lastVerif =
    workingState?.verifications && workingState.verifications.length > 0
      ? workingState.verifications[workingState.verifications.length - 1]
      : null;

  const liveStepFromHook = agent.isRunning ? self.getLiveStepForAgent?.(agentId) ?? null : null;
  const prevLiveStep =
    agent.isRunning &&
    agent.activeProgress &&
    typeof agent.activeProgress === 'object' &&
    (agent.activeProgress as Record<string, unknown>).liveStep &&
    typeof (agent.activeProgress as Record<string, unknown>).liveStep === 'object'
      ? ((agent.activeProgress as Record<string, unknown>).liveStep as {
          ownerTag?: string;
          stepIndex: number;
          toolName?: string;
          retryTag?: string;
          label?: string;
          detail?: string;
          startedAtMs: number;
        })
      : null;
  const rawRetryStep =
    agent.isRunning &&
    agent.activeProgress &&
    typeof agent.activeProgress === 'object' &&
    (agent.activeProgress as Record<string, unknown>).retryStep &&
    typeof (agent.activeProgress as Record<string, unknown>).retryStep === 'object'
      ? ((agent.activeProgress as Record<string, unknown>).retryStep as {
          retryTag?: string;
          detail?: string;
          activeRetries?: Array<{ retryTag: string; detail: string }>;
        })
      : null;
  const retryStep =
    rawRetryStep && typeof rawRetryStep.retryTag === 'string' && typeof rawRetryStep.detail === 'string'
      ? {
          retryTag: rawRetryStep.retryTag,
          detail: rawRetryStep.detail,
          ...(Array.isArray(rawRetryStep.activeRetries) ? { activeRetries: rawRetryStep.activeRetries } : {}),
        }
      : null;
  const rawLiveStep = liveStepFromHook
    ? {
        stepIndex: liveStepFromHook.stepIndex,
        ...(liveStepFromHook.toolName ? { toolName: liveStepFromHook.toolName } : {}),
        ...(liveStepFromHook.detail ? { detail: liveStepFromHook.detail } : {}),
        startedAtMs: liveStepFromHook.startedAtMs,
      }
    : prevLiveStep && prevLiveStep.toolName !== 'retry'
      ? {
          stepIndex: prevLiveStep.stepIndex,
          ...(prevLiveStep.ownerTag ? { ownerTag: prevLiveStep.ownerTag } : {}),
          ...(prevLiveStep.toolName ? { toolName: prevLiveStep.toolName } : {}),
          ...(prevLiveStep.label ? { label: prevLiveStep.label } : {}),
          ...(prevLiveStep.detail ? { detail: prevLiveStep.detail } : {}),
          startedAtMs: prevLiveStep.startedAtMs,
        }
      : null;
  const liveStepLabel =
    liveStepFromHook?.label?.trim() ||
    (rawLiveStep
      ? (typeof (rawLiveStep as { label?: unknown }).label === 'string' && (rawLiveStep as { label?: string }).label!.trim()) ||
        (rawLiveStep.toolName === 'retry' && typeof rawLiveStep.detail === 'string' ? rawLiveStep.detail.trim() : '') ||
        formatSemanticToolStep(rawLiveStep.toolName ?? '', rawLiveStep.detail, 'zh')
      : '');
  const sanitizedLiveDetail = rawLiveStep?.detail
    ? formatUserFacingLiveStepDetail(rawLiveStep.toolName ?? '', undefined, rawLiveStep.detail, liveStepLabel, 'zh')
    : '';
  const liveStep = rawLiveStep
    ? {
        stepIndex: rawLiveStep.stepIndex,
        ...((rawLiveStep as { ownerTag?: string }).ownerTag ? { ownerTag: (rawLiveStep as { ownerTag?: string }).ownerTag } : {}),
        ...(rawLiveStep.toolName ? { toolName: rawLiveStep.toolName } : {}),
        ...((rawLiveStep as { label?: string }).label ? { label: (rawLiveStep as { label?: string }).label } : {}),
        ...(sanitizedLiveDetail ? { detail: sanitizedLiveDetail } : {}),
        startedAtMs: rawLiveStep.startedAtMs,
      }
    : null;

  const isNeedsYou =
    pendingApprovals > 0 ||
    plan?.status === 'awaiting_approval' ||
    goal?.status === 'blocked' ||
    agent.awaitingUserResponse != null;

  const kind: 'needs_you' | 'workers' | 'goal' | 'plan' | 'live_step' | 'tasks' | 'idle' =
    isNeedsYou
      ? 'needs_you'
      : totalBg > 0
        ? 'workers'
        : goal?.status === 'active'
          ? 'goal'
          : plan?.status === 'planning'
            ? 'plan'
            : liveStep
              ? 'live_step'
              : retryStep
                ? 'live_step'
                : hasOpenTasks
                  ? 'tasks'
                  : 'idle';

  const lane: 'main' | 'worker' | 'hybrid' | undefined =
    totalBg > 0 && agent.isRunning
      ? 'hybrid'
      : totalBg > 0
        ? 'worker'
        : agent.isRunning || liveStep || retryStep
          ? 'main'
          : undefined;

  const workerModel = liveWorkers.find((w) => w.model && w.model.trim())?.model?.trim();

  const phase: 'idle' | 'waiting' | 'working' | 'blocked' =
    isNeedsYou || blocked > 0
      ? 'blocked'
      : agent.isRunning || totalBg > 0 || goal?.status === 'active'
        ? 'working'
        : open > 0 || plan?.status === 'planning'
          ? 'waiting'
          : 'idle';

  const leadTask = pickLeadOpenTask(tasks);

  const workerTitle =
    liveWorkers.length > 0
      ? summarizeTaskIntent(liveWorkers[0]!.title, 36) ||
        formatTaskShortTitle(liveWorkers[0]!.title, 36)
      : '';
  const jobLabel =
    runningJobsList.length > 0
      ? formatSemanticToolStep(
          'box_exec',
          runningJobsList[0]!.command,
          'zh',
          runningJobsList[0]!.intent ? { intent: runningJobsList[0]!.intent } : undefined,
        )
      : '';
  const GENERIC_STEP_LABELS = new Set([
    '处理中',
    '执行操作',
    '运行脚本',
    'Running script',
    'Working',
    '执行命令',
    '分析与处理数据',
  ]);

  const currentStep = (() => {
    if (pendingApprovals > 0) return `待确认操作（${pendingApprovals}）`;
    if (plan?.status === 'awaiting_approval') {
      return formatTaskShortTitle(plan.title ? `计划待确认：${plan.title}` : '计划待确认', 48);
    }
    if (goal?.status === 'blocked') {
      return formatTaskShortTitle(goal.blockReason || goal.objective || '目标受阻', 48);
    }
    if (agent.awaitingUserResponse != null) return '等待你的回复';
    if (liveStepLabel && agent.isRunning) {
      if (GENERIC_STEP_LABELS.has(liveStepLabel.trim()) && liveStepFromHook?.taskSummary) {
        return formatTaskShortTitle(liveStepFromHook.taskSummary, 48);
      }
      return formatTaskShortTitle(liveStepLabel, 48);
    }
    if (retryStep?.detail && agent.isRunning) {
      return formatTaskShortTitle(retryStep.detail, 48);
    }
    if (liveWorkers.length > 0) {
      const rawAct = (liveWorkers[0]!.lastActivity ?? '').trim();
      if (!rawAct || GENERIC_STEP_LABELS.has(rawAct)) {
        return workerTitle || formatTaskShortTitle(liveWorkers[0]!.title, 48);
      }
      return formatTaskShortTitle(rawAct, 48);
    }
    if (runningJobsList.length > 0) {
      return formatTaskShortTitle(jobLabel || '后台处理中', 48);
    }
    if (goal?.status === 'active') {
      return formatTaskShortTitle(summarizeTaskIntent(goal.objective, 48) || goal.objective, 48);
    }
    if (plan?.status === 'planning') {
      return formatTaskShortTitle(plan.title || '正在制定计划', 48);
    }
    if (leadTask) return formatTaskShortTitle(leadTask.title, 48);
    return '';
  })();

  const shortTitle =
    goalActive && goal?.objective
      ? summarizeTaskIntent(goal.objective, 36) || formatTaskShortTitle(goal.objective, 36)
      : planActive && plan?.title
        ? formatTaskShortTitle(plan.title, 36)
        : leadTask
          ? formatTaskShortTitle(leadTask.title, 36)
          : workerTitle
            ? workerTitle
            : jobLabel
              ? formatTaskShortTitle(jobLabel, 36)
              : liveStepLabel
                ? formatTaskShortTitle(liveStepLabel, 36)
                : retryStep?.detail
                  ? formatTaskShortTitle(retryStep.detail, 36)
                  : '';

  const summary = shortTitle
    ? shortTitle
    : currentStep
      ? currentStep
      : hasOpenTasks
        ? `${done}/${total} tasks done${blocked > 0 ? ` (${blocked} for review)` : ''}`
        : totalBg > 0
          ? `${totalBg} background task${totalBg > 1 ? 's' : ''} running`
          : agent.isRunning
            ? 'Working'
            : 'Idle';

  const shouldPersist =
    hasOpenTasks ||
    totalBg > 0 ||
    Boolean(liveStep) ||
    Boolean(retryStep) ||
    pendingApprovals > 0 ||
    planActive ||
    goalActive ||
    agent.awaitingUserResponse != null;

  const VERIFICATION_FRESHNESS_MS = 30 * 60_000;
  const nowForPreview = Date.now();
  const activeStartCandidates: number[] = [];
  for (const w of liveWorkers) {
    if (typeof w.startedAtMs === 'number' && Number.isFinite(w.startedAtMs) && w.startedAtMs > 0) {
      activeStartCandidates.push(w.startedAtMs);
    }
  }
  for (const j of runningJobsList) {
    if (typeof j.startedAtMs === 'number' && Number.isFinite(j.startedAtMs) && j.startedAtMs > 0) {
      activeStartCandidates.push(j.startedAtMs);
    }
  }
  const liveStepStart = liveStep?.startedAtMs;
  if (typeof liveStepStart === 'number' && Number.isFinite(liveStepStart) && liveStepStart > 0) {
    activeStartCandidates.push(liveStepStart);
  }
  const minActiveStartMs = activeStartCandidates.length > 0 ? Math.min(...activeStartCandidates) : null;
  const lastVerifAtMs =
    lastVerif && typeof lastVerif.atMs === 'number' && Number.isFinite(lastVerif.atMs) && lastVerif.atMs > 0
      ? lastVerif.atMs
      : null;
  const isLastVerifFresh =
    lastVerif != null &&
    (lastVerifAtMs === null ||
      (nowForPreview - lastVerifAtMs <= VERIFICATION_FRESHNESS_MS &&
        (minActiveStartMs === null || lastVerifAtMs >= minActiveStartMs - 60_000)));
  const lastVerificationPassed = isLastVerifFresh ? Boolean(lastVerif.passed) : null;
  const workersPreview = [
    ...liveWorkers.map((w) => {
      const rawAct = (w.lastActivity ?? '').trim();
      const isRawToken =
        /^[a-zA-Z][a-zA-Z0-9]*(?:_[a-zA-Z0-9]+)+$/.test(rawAct) ||
        /^(?:computer|box|cua|oasis|mcp)[_a-zA-Z0-9.:-]*$/i.test(rawAct);
      const cleanActivity = rawAct
        ? isRawToken
          ? formatSemanticToolStep(rawAct, undefined, 'zh')
          : formatTaskShortTitle(rawAct, 40)
        : undefined;
      return {
        id: w.workId,
        title: formatTaskShortTitle(w.title, 44) || '处理中',
        ...(cleanActivity ? { activity: cleanActivity } : {}),
        ...(w.model && w.model.trim() ? { model: w.model.trim() } : {}),
        ...(Number.isFinite(w.toolCallCount) ? { steps: Math.max(0, Math.floor(w.toolCallCount)) } : {}),
        startedAtMs:
          typeof w.startedAtMs === 'number' && Number.isFinite(w.startedAtMs)
            ? w.startedAtMs
            : Math.max(0, nowForPreview - Math.max(0, w.elapsedMs)),
        kind: w.kind === 'acp' ? ('acp' as const) : ('subagent' as const),
        ...(w.acpProfileId ? { acpProfileId: w.acpProfileId } : {}),
        ...(w.acpMode ? { acpMode: w.acpMode } : {}),
        ...(w.acpPlan && w.acpPlan.length > 0 ? { acpPlan: w.acpPlan } : {}),
        ...(w.acpRecentTools && w.acpRecentTools.length > 0 ? { acpRecentTools: w.acpRecentTools } : {}),
      };
    }),
    ...runningJobsList.map((j) => {
      const jobArgs = j.intent ? { intent: j.intent } : undefined;
      const explicitIntent = j.intent?.trim() && !looksLikeRawShellCommand(j.intent) ? j.intent.trim() : '';
      const semanticJobLabel =
        explicitIntent ||
        classifyShellCommandIntent(j.command, 'zh') ||
        '后台执行命令';
      const waitingHint = formatUserFacingLiveStepDetail('box_exec', jobArgs, j.command, semanticJobLabel, 'zh');
      return {
        id: j.jobId,
        title: semanticJobLabel,
        ...(waitingHint ? { activity: waitingHint } : {}),
        startedAtMs: j.startedAtMs,
        kind: 'job' as const,
      };
    }),
  ].slice(0, 4);

  const activeProgress = shouldPersist
    ? {
        ...(shortTitle ? { title: shortTitle } : {}),
        summary,
        ...(currentStep ? { currentStep } : {}),
        phase,
        kind,
        ...(lane ? { lane } : {}),
        ...(workerModel ? { workerModel } : {}),
        done,
        doneTotal,
        total,
        open,
        blocked,
        runningWorkers,
        ...(runningJobs > 0 ? { runningJobs } : {}),
        ...(pendingApprovals > 0 ? { pendingApprovals } : {}),
        ...(plan && plan.status !== 'inactive'
          ? { planStatus: plan.status, ...(plan.title ? { planTitle: plan.title } : {}) }
          : {}),
        ...(goal
          ? {
              goalStatus: goal.status,
              ...(goal.objective ? { goalObjective: goal.objective } : {}),
              goalRound: goal.roundsCompleted,
              goalMaxRounds: goal.maxRounds,
            }
          : {}),
        ...(touchedFilesCount > 0 ? { touchedFilesCount } : {}),
        ...(lastVerificationPassed !== null ? { lastVerificationPassed } : {}),
        ...(liveStep ? { liveStep } : {}),
        ...(retryStep ? { retryStep } : {}),
        ...(workersPreview.length > 0 ? { workersPreview } : {}),
      }
    : null;
  return activeProgress;
}

export function recomputeActiveProgress(self: TaskStore, agentId: string): Record<string, unknown> | null {
  const agent = self.getAgentRecord(agentId);
  if (!agent) return null;
  const tasks = self.listAgentTasks(agentId);
  const activeProgress = computeActiveProgress(self, agent, tasks);
  self.updateAgentFields(agentId, { activeProgress });
  return activeProgress;
}

export function getAgentProgressSnapshot(self: TaskStore, agentId: string) {
  const agent = self.getAgentRecord(agentId);
  if (!agent) return null;
  const tasks = self.listAgentTasks(agentId);
  const activeProgress = self.recomputeActiveProgress(agentId);
  const workers = self.getLiveWorkersForAgent?.(agentId) ?? [];
  const backgroundJobs = self.getLiveBackgroundJobsForAgent?.(agentId) ?? [];
  let plan: ReturnType<TaskStore['getAgentPlan']> = null;
  let goal: ReturnType<TaskStore['getAgentGoal']> = null;
  let workingState: ReturnType<TaskStore['getAgentWorkingState']> = null;
  let pendingApprovalsCount = 0;
  let fileSnapshotsCount = 0;
  try {
    plan = self.getAgentPlan(agentId);
  } catch {
    plan = null;
  }
  try {
    goal = self.getAgentGoal(agentId);
  } catch {
    goal = null;
  }
  try {
    workingState = self.getAgentWorkingState(agentId);
  } catch {
    workingState = null;
  }
  try {
    const pRow = self.db
      .prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE agent_id = ? AND status = 'pending'")
      .get(agentId) as { cnt?: number } | undefined;
    pendingApprovalsCount = Math.max(0, Number(pRow?.cnt ?? 0));
  } catch {
    pendingApprovalsCount = 0;
  }
  try {
    const sRow = self.db
      .prepare('SELECT COUNT(*) AS cnt FROM turn_file_snapshots WHERE agent_id = ?')
      .get(agentId) as { cnt?: number } | undefined;
    fileSnapshotsCount = Math.max(0, Number(sRow?.cnt ?? 0));
  } catch {
    fileSnapshotsCount = 0;
  }
  const activity = tasks.slice(0, 10).map((t) => ({
    kind: 'task',
    label: `${t.title} (${t.status})`,
    atMs: t.updatedAtMs,
  }));
  return {
    agentId: agent.id,
    name: agent.name,
    isRunning: agent.isRunning,
    activeProgress,
    tasks,
    workers,
    backgroundJobs,
    ...harmonyRunSnapshot(self, agent.ownerUserId, agentId, tasks),
    plan,
    goal,
    workingState,
    pendingApprovalsCount,
    fileSnapshotsCount,
    activity,
  };
}

function chunkIds(ids: readonly string[], size = 400): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

export function getTasksOverview(self: TaskStore, userId: string, role: UserRole, includeRuns = false) {
  const agents = self.listAgentRecordsForUser(userId, role);
  if (agents.length === 0) return [];

  const allAgentIds = agents.map((ag) => ag.id);
  const tasksByAgent = new Map<string, AgentTaskRow[]>();
  for (const batch of chunkIds(allAgentIds)) {
    const placeholders = batch.map(() => '?').join(', ');
    const rows = self.db
      .prepare(
        `SELECT * FROM agent_tasks WHERE agent_id IN (${placeholders})
         ORDER BY pinned DESC, updated_at_ms DESC, created_at_ms DESC`,
      )
      .all(...batch) as Record<string, unknown>[];
    for (const r of rows) {
      const task = mapAgentTaskRow(r);
      let list = tasksByAgent.get(task.agentId);
      if (!list) {
        list = [];
        tasksByAgent.set(task.agentId, list);
      }
      list.push(task);
    }
  }

  const runningWorkerCountByAgent = new Map<string, number>();
  const recomputeIds: string[] = [];
  for (const ag of agents) {
    const tasks = tasksByAgent.get(ag.id) ?? [];
    const runningWorkerCount = (self.getLiveWorkersForAgent?.(ag.id) ?? []).length;
    runningWorkerCountByAgent.set(ag.id, runningWorkerCount);
    const hasStaleWorking = Boolean(
      ag.activeProgress &&
        typeof ag.activeProgress === 'object' &&
        (ag.activeProgress as { phase?: unknown }).phase === 'working',
    );
    if (tasks.length > 0 || ag.isRunning || runningWorkerCount > 0 || hasStaleWorking) {
      recomputeIds.push(ag.id);
    }
  }

  const pendingApprovalsByAgent = new Map<string, number>();
  const plansByAgent = new Map<string, ReturnType<TaskStore['getAgentPlan']>>();
  const goalsByAgent = new Map<string, ReturnType<TaskStore['getAgentGoal']>>();
  const workingStatesByAgent = new Map<string, ReturnType<TaskStore['getAgentWorkingState']>>();

  for (const batch of chunkIds(recomputeIds)) {
    const placeholders = batch.map(() => '?').join(', ');
    try {
      const approvalRows = self.db
        .prepare(
          `SELECT agent_id, COUNT(*) AS cnt FROM approvals
           WHERE agent_id IN (${placeholders}) AND status = 'pending'
           GROUP BY agent_id`,
        )
        .all(...batch) as Array<{ agent_id: string; cnt: number }>;
      for (const r of approvalRows) {
        pendingApprovalsByAgent.set(String(r.agent_id), Math.max(0, Number(r.cnt ?? 0)));
      }
    } catch {
      // ignore on partial schemas
    }

    try {
      const planRows = self.db
        .prepare(`SELECT * FROM agent_plans WHERE agent_id IN (${placeholders})`)
        .all(...batch) as Record<string, unknown>[];
      for (const r of planRows) {
        const aid = String(r.agent_id);
        plansByAgent.set(aid, {
          agentId: aid,
          status: String(r.status) as 'inactive' | 'planning' | 'awaiting_approval' | 'approved' | 'rejected',
          title: String(r.title ?? ''),
          content: String(r.content ?? ''),
          feedback: String(r.feedback ?? ''),
          version: Number(r.version ?? 1),
          updatedAtMs: Number(r.updated_at_ms ?? 0),
        });
      }
    } catch {
      // ignore on partial schemas
    }

    try {
      const goalRows = self.db
        .prepare(`SELECT * FROM agent_goals WHERE agent_id IN (${placeholders})`)
        .all(...batch) as Record<string, unknown>[];
      for (const r of goalRows) {
        const aid = String(r.agent_id);
        goalsByAgent.set(aid, {
          agentId: aid,
          objective: String(r.objective),
          acceptanceCriteria: String(r.acceptance_criteria ?? ''),
          status: String(r.status) as 'active' | 'paused' | 'completed' | 'blocked',
          mode: String(r.mode) as 'same_session' | 'ralph_fresh',
          roundsCompleted: Number(r.rounds_completed ?? 0),
          maxRounds: Number(r.max_rounds ?? 64),
          tokensUsed: Number(r.tokens_used ?? 0),
          maxTokenBudget:
            r.max_token_budget !== null && r.max_token_budget !== undefined ? Number(r.max_token_budget) : null,
          consecutiveNoProgress: Number(r.consecutive_no_progress ?? 0),
          consecutiveErrors: Number(r.consecutive_errors ?? 0),
          lastProgressFingerprint: String(r.last_progress_fingerprint ?? ''),
          lastHandoff: String(r.last_handoff ?? ''),
          blockCode: r.block_code ? String(r.block_code) : null,
          blockReason: r.block_reason ? String(r.block_reason) : null,
          version: Number(r.version ?? 1),
          updatedAtMs: Number(r.updated_at_ms ?? 0),
        });
      }
    } catch {
      // ignore on partial schemas
    }

    try {
      const wsRows = self.db
        .prepare(`SELECT agent_id, state_json, updated_at_ms FROM agent_working_states WHERE agent_id IN (${placeholders})`)
        .all(...batch) as Array<{ agent_id: string; state_json?: string; updated_at_ms?: number }>;
      for (const r of wsRows) {
        if (!r.state_json) continue;
        const parsed = safeJsonParse<{
          touchedFiles: string[];
          verifications: Array<{ command: string; passed: boolean; summary: string; atMs: number }>;
          keyDecisions: string[];
          activeConstraints: string[];
        } | null>(r.state_json, null);
        if (!parsed) continue;
        workingStatesByAgent.set(String(r.agent_id), {
          ...parsed,
          ...(typeof r.updated_at_ms === 'number' ? { updatedAtMs: r.updated_at_ms } : {}),
        });
      }
    } catch {
      // ignore on partial schemas
    }
  }

  const recomputeSet = new Set(recomputeIds);
  const harmonyByOwner = new Map<string, boolean>();
  const items: Record<string, unknown>[] = [];
  for (const ag of agents) {
    const tasks = tasksByAgent.get(ag.id) ?? [];
    const openTaskCount = tasks.filter((t) => t.status === 'queued' || t.status === 'in_progress' || t.status === 'for_review').length;
    const blockedTaskCount = tasks.filter((t) => t.status === 'for_review').length;
    const runningWorkerCount = runningWorkerCountByAgent.get(ag.id) ?? 0;
    const activeProgress = recomputeSet.has(ag.id)
      ? computeActiveProgress(self, ag, tasks, {
          pendingApprovals: pendingApprovalsByAgent.get(ag.id) ?? 0,
          plan: plansByAgent.get(ag.id) ?? null,
          goal: goalsByAgent.get(ag.id) ?? null,
          workingState: workingStatesByAgent.get(ag.id) ?? null,
        })
      : ag.activeProgress;
    if (ag.isRunning || tasks.length > 0 || runningWorkerCount > 0 || activeProgress) {
      let includeHarmonyRun = false;
      if (includeRuns) {
        let hasHarmony = harmonyByOwner.get(ag.ownerUserId);
        if (hasHarmony === undefined) {
          hasHarmony = hasHarmonyDevice(self, ag.ownerUserId);
          harmonyByOwner.set(ag.ownerUserId, hasHarmony);
        }
        includeHarmonyRun = hasHarmony;
      }
      items.push({
        agentId: ag.id,
        name: ag.name,
        isRunning: ag.isRunning,
        isGroup: ag.isGroup,
        openTaskCount,
        blockedTaskCount,
        runningWorkerCount,
        ...(includeHarmonyRun ? { run: harmonyRunSnapshot(self, ag.ownerUserId, ag.id, tasks).run } : {}),
        activeProgress: activeProgress ?? null,
      });
    }
  }
  return items;
}

export function mutateAgentTask(self: TaskStore, agentId: string, payload: {
      op: string;
      id?: string;
      key?: string;
      title?: string;
      status?: string;
      notes?: string;
      done?: boolean;
      read?: boolean;
      pinned?: boolean;
    }) {
  const now = Date.now();
  const op = String(payload.op ?? '');
  const findTask = () => {
    const candidates: string[] = [];
    const rawId = typeof payload.id === 'string' ? payload.id.trim() : '';
    const rawKey = typeof payload.key === 'string' ? payload.key.trim() : '';
    if (rawId) candidates.push(rawId);
    if (rawKey && rawKey !== rawId) candidates.push(rawKey);
    for (const cand of candidates) {
      const exact = self.db
        .prepare('SELECT * FROM agent_tasks WHERE agent_id = ? AND (id = ? OR task_key = ?) LIMIT 1')
        .get(agentId, cand, cand) as Record<string, unknown> | undefined;
      if (exact) return exact;
      const prefixed = self.db
        .prepare('SELECT * FROM agent_tasks WHERE agent_id = ? AND id = ? LIMIT 1')
        .get(agentId, `${agentId}:${cand}`) as Record<string, unknown> | undefined;
      if (prefixed) return prefixed;
      const ciKey = self.db
        .prepare('SELECT * FROM agent_tasks WHERE agent_id = ? AND LOWER(task_key) = LOWER(?) LIMIT 1')
        .get(agentId, cand) as Record<string, unknown> | undefined;
      if (ciKey) return ciKey;
    }
    return undefined;
  };

  let completedTask: { id: string; title: string; status: string } | null = null;

  if (op === 'create') {
    const title = String(payload.title ?? '').trim();
    if (!title) throw badRequest('task title is required');
    const rawKey = payload.key?.trim() || '';
    const status = normalizeTaskStatus(payload.status, payload.done);
    const done = status === 'done' || payload.done === true ? 1 : 0;
    const notes = typeof payload.notes === 'string' ? payload.notes : '';
    const pinned = payload.pinned ? 1 : 0;
    const read = payload.read ? 1 : 0;
    const existingOpen = rawKey
      ? (self.db
          .prepare(
            "SELECT * FROM agent_tasks WHERE agent_id = ? AND LOWER(task_key) = LOWER(?) AND done = 0 AND status NOT IN ('done', 'canceled') ORDER BY updated_at_ms DESC LIMIT 1",
          )
          .get(agentId, rawKey) as Record<string, unknown> | undefined)
      : undefined;
    if (existingOpen) {
      const exId = String(existingOpen.id);
      self.db
        .prepare(
          `UPDATE agent_tasks SET title = ?, status = ?, notes = ?, done = ?, read = ?, pinned = ?, updated_at_ms = ? WHERE id = ? AND agent_id = ?`,
        )
        .run(title, done ? 'done' : status, notes || String(existingOpen.notes ?? ''), done, read, pinned, now, exId, agentId);
      if (done === 1) {
        completedTask = { id: exId, title, status: 'done' };
      }
    } else {
      const id = payload.id?.trim() || `task-${uuid().slice(0, 10)}`;
      const key = rawKey || id;
      self.db
        .prepare(
          `INSERT INTO agent_tasks (id, agent_id, task_key, title, status, notes, done, read, pinned, kind, created_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'task', ?, ?)`,
        )
        .run(id, agentId, key, title, done ? 'done' : status, notes, done, read, pinned, now, now);
      if (done === 1) {
        completedTask = { id, title, status: 'done' };
      }
    }
  } else if (op === 'update') {
    const cur = findTask();
    if (!cur) throw badRequest('task not found');
    const curDone = Boolean(cur.done);
    let nextStatus = payload.status !== undefined ? normalizeTaskStatus(payload.status, payload.done) : normalizeTaskStatus(cur.status, curDone);
    let nextDone = payload.done !== undefined ? payload.done : nextStatus === 'done';
    if (payload.status !== undefined && payload.done === undefined) {
      nextDone = nextStatus === 'done';
    } else if (payload.done !== undefined && payload.status === undefined) {
      nextStatus = nextDone ? 'done' : nextStatus === 'done' ? 'in_progress' : nextStatus;
    }
    const nextTitle = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : String(cur.title);
    const nextNotes = typeof payload.notes === 'string' ? payload.notes : String(cur.notes ?? '');
    const nextRead = payload.read !== undefined ? (payload.read ? 1 : 0) : Number(cur.read);
    const nextPinned = payload.pinned !== undefined ? (payload.pinned ? 1 : 0) : Number(cur.pinned);
    self.db
      .prepare(
        `UPDATE agent_tasks SET title = ?, status = ?, notes = ?, done = ?, read = ?, pinned = ?, updated_at_ms = ? WHERE id = ? AND agent_id = ?`,
      )
      .run(nextTitle, nextStatus, nextNotes, nextDone ? 1 : 0, nextRead, nextPinned, now, String(cur.id), agentId);
    const matchedByKeyOnly = !payload.id?.trim() && Boolean(payload.key?.trim());
    if (matchedByKeyOnly && (nextDone || nextStatus === 'done' || nextStatus === 'canceled')) {
      self.db
        .prepare(
          "UPDATE agent_tasks SET status = ?, done = ?, updated_at_ms = ? WHERE agent_id = ? AND LOWER(task_key) = LOWER(?) AND id != ? AND done = 0 AND status NOT IN ('done', 'canceled')",
        )
        .run(nextStatus, nextDone ? 1 : 0, now, agentId, payload.key!.trim(), String(cur.id));
    }
    if (!curDone && nextDone) {
      completedTask = { id: String(cur.id), title: nextTitle, status: nextStatus };
    }
  } else if (op === 'delete') {
    const cur = findTask();
    if (cur) {
      self.db.prepare('DELETE FROM agent_tasks WHERE id = ? AND agent_id = ?').run(String(cur.id), agentId);
    }
  } else if (op === 'mark_done') {
    const cur = findTask();
    if (cur) {
      const done = payload.done !== undefined ? payload.done : true;
      const nextStatus: CanonicalTaskStatus = done ? 'done' : 'in_progress';
      self.db
        .prepare('UPDATE agent_tasks SET done = ?, status = ?, updated_at_ms = ? WHERE id = ? AND agent_id = ?')
        .run(done ? 1 : 0, nextStatus, now, String(cur.id), agentId);
      const matchedByKeyOnly = !payload.id?.trim() && Boolean(payload.key?.trim());
      if (matchedByKeyOnly && done) {
        self.db
          .prepare(
            "UPDATE agent_tasks SET done = 1, status = 'done', updated_at_ms = ? WHERE agent_id = ? AND LOWER(task_key) = LOWER(?) AND id != ? AND done = 0 AND status NOT IN ('done', 'canceled')",
          )
          .run(now, agentId, payload.key!.trim(), String(cur.id));
      }
      if (!Boolean(cur.done) && done) {
        completedTask = { id: String(cur.id), title: String(cur.title ?? ''), status: nextStatus };
      }
    }
  } else if (op === 'mark_read') {
    const cur = findTask();
    if (cur) {
      const read = payload.read !== undefined ? payload.read : true;
      self.db
        .prepare('UPDATE agent_tasks SET read = ?, updated_at_ms = ? WHERE id = ? AND agent_id = ?')
        .run(read ? 1 : 0, now, String(cur.id), agentId);
    }
  } else if (op === 'clear_done') {
    self.db
      .prepare("DELETE FROM agent_tasks WHERE agent_id = ? AND (done = 1 OR status IN ('done', 'canceled'))")
      .run(agentId);
  } else {
    throw badRequest(`unsupported task mutation op: ${op}`);
  }

  if (completedTask && self.onTaskCompleted) {
    try {
      self.onTaskCompleted(agentId, completedTask);
    } catch {
      // non-blocking hook
    }
  }

  return self.getAgentProgressSnapshot(agentId)!;
}

export function recordSuggestionHabit(self: TaskStore, userId: string, agentId: string, text: string, action: 'send' | 'tap' | 'dismiss'): void {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length < 2 || cleaned.length > 200) return;
  const normalizedKey = cleaned.toLowerCase();
  const now = Date.now();
  const sendInc = action === 'send' ? 1 : 0;
  const tapInc = action === 'tap' ? 1 : 0;
  const dismissInc = action === 'dismiss' ? 1 : 0;
  self.db
    .prepare(
      `INSERT INTO suggestion_habits (id, user_id, agent_id, normalized_key, text, tap_count, send_count, dismiss_count, last_used_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, agent_id, normalized_key) DO UPDATE SET
         text = excluded.text,
         tap_count = suggestion_habits.tap_count + excluded.tap_count,
         send_count = suggestion_habits.send_count + excluded.send_count,
         dismiss_count = suggestion_habits.dismiss_count + excluded.dismiss_count,
         last_used_at_ms = excluded.last_used_at_ms`,
    )
    .run(uuid(), userId, agentId, normalizedKey, cleaned, tapInc, sendInc, dismissInc, now);
}

export function listSuggestionHabits(self: TaskStore, userId: string, agentId?: string, limit = 100): SuggestionHabitRow[] {
  const rows = agentId
    ? (self.db
        .prepare(
          `SELECT * FROM suggestion_habits
           WHERE user_id = ? AND (agent_id = ? OR agent_id = '')
           ORDER BY (send_count * 2 + tap_count * 3 - dismiss_count) DESC, last_used_at_ms DESC
           LIMIT ?`,
        )
        .all(userId, agentId, limit) as Record<string, unknown>[])
    : (self.db
        .prepare(
          `SELECT * FROM suggestion_habits
           WHERE user_id = ?
           ORDER BY (send_count * 2 + tap_count * 3 - dismiss_count) DESC, last_used_at_ms DESC
           LIMIT ?`,
        )
        .all(userId, limit) as Record<string, unknown>[]);
  return rows.map((r) => ({
    id: String(r.id),
    userId: String(r.user_id),
    agentId: String(r.agent_id),
    normalizedKey: String(r.normalized_key),
    text: String(r.text),
    tapCount: Number(r.tap_count),
    sendCount: Number(r.send_count),
    dismissCount: Number(r.dismiss_count),
    lastUsedAtMs: Number(r.last_used_at_ms),
  }));
}

export function clearSuggestionHabits(self: TaskStore, userId: string): number {
  const res = self.db.prepare('DELETE FROM suggestion_habits WHERE user_id = ?').run(userId);
  self.setJsonScope(`habits:${userId}`, []);
  return res.changes;
}

export function listLibraryPins(self: TaskStore, agentId: string): LibraryPinRow[] {
  const rows = self.db
    .prepare('SELECT * FROM library_pins WHERE agent_id = ? ORDER BY pinned_at_ms DESC')
    .all(agentId) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    agentId: String(r.agent_id),
    userId: String(r.user_id),
    targetKind: r.target_kind as LibraryPinRow['targetKind'],
    targetId: String(r.target_id),
    title: String(r.title ?? ''),
    subtitle: String(r.subtitle ?? ''),
    metadata: safeJsonParse<Record<string, unknown>>(String(r.metadata_json ?? '{}'), {}),
    pinnedAtMs: Number(r.pinned_at_ms),
  }));
}

export function setLibraryPin(self: TaskStore, params: {
    agentId: string;
    userId: string;
    targetKind: LibraryPinRow['targetKind'];
    targetId: string;
    pinned: boolean;
    title?: string;
    subtitle?: string;
    metadata?: Record<string, unknown>;
  }): { pinned: boolean; pin: LibraryPinRow | null; pins: LibraryPinRow[] } {
  if (!params.pinned) {
    self.db
      .prepare('DELETE FROM library_pins WHERE agent_id = ? AND target_kind = ? AND target_id = ?')
      .run(params.agentId, params.targetKind, params.targetId);
    return { pinned: false, pin: null, pins: self.listLibraryPins(params.agentId) };
  }
  const now = Date.now();
  const id = uuid();
  self.db
    .prepare(
      `INSERT INTO library_pins (id, agent_id, user_id, target_kind, target_id, title, subtitle, metadata_json, pinned_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, target_kind, target_id) DO UPDATE SET
         title = excluded.title,
         subtitle = excluded.subtitle,
         metadata_json = excluded.metadata_json,
         pinned_at_ms = excluded.pinned_at_ms`,
    )
    .run(
      id,
      params.agentId,
      params.userId,
      params.targetKind,
      params.targetId,
      params.title ?? '',
      params.subtitle ?? '',
      JSON.stringify(params.metadata ?? {}),
      now,
    );
  const pins = self.listLibraryPins(params.agentId);
  const pin = pins.find((p) => p.targetKind === params.targetKind && p.targetId === params.targetId) ?? null;
  return { pinned: true, pin, pins };
}

export function deleteLibraryPin(self: TaskStore, pinId: string): LibraryPinRow | null {
  const r = self.db.prepare('SELECT * FROM library_pins WHERE id = ?').get(pinId) as Record<string, unknown> | undefined;
  if (!r) return null;
  self.db.prepare('DELETE FROM library_pins WHERE id = ?').run(pinId);
  return {
    id: String(r.id),
    agentId: String(r.agent_id),
    userId: String(r.user_id),
    targetKind: r.target_kind as LibraryPinRow['targetKind'],
    targetId: String(r.target_id),
    title: String(r.title ?? ''),
    subtitle: String(r.subtitle ?? ''),
    metadata: safeJsonParse<Record<string, unknown>>(String(r.metadata_json ?? '{}'), {}),
    pinnedAtMs: Number(r.pinned_at_ms),
  };
}

export function listLibraryDocs(self: TaskStore, agentId: string): LibraryDocRow[] {
  const rows = self.db
    .prepare('SELECT * FROM library_docs WHERE agent_id = ? ORDER BY updated_at_ms DESC')
    .all(agentId) as Record<string, unknown>[];
  return rows.map((r) => mapLibraryDoc(self, r));
}

export function getLibraryDoc(self: TaskStore, id: string): LibraryDocRow | null {
  const r = self.db.prepare('SELECT * FROM library_docs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return r ? mapLibraryDoc(self, r) : null;
}

export function createLibraryDoc(self: TaskStore, params: {
    agentId: string;
    userId: string;
    title: string;
    content: string;
    format?: string;
  }): LibraryDocRow {
  const id = `doc-${uuid().slice(0, 12)}`;
  const now = Date.now();
  self.db
    .prepare(
      `INSERT INTO library_docs (id, agent_id, user_id, title, content, format, version, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(id, params.agentId, params.userId, params.title, params.content, params.format ?? 'markdown', now, now);
  return self.getLibraryDoc(id)!;
}

export function updateLibraryDoc(self: TaskStore, id: string, patch: { title?: string; content?: string; format?: string }): LibraryDocRow | null {
  const cur = self.getLibraryDoc(id);
  if (!cur) return null;
  const now = Date.now();
  self.db
    .prepare('UPDATE library_docs SET title = ?, content = ?, format = ?, version = version + 1, updated_at_ms = ? WHERE id = ?')
    .run(
      patch.title !== undefined ? patch.title : cur.title,
      patch.content !== undefined ? patch.content : cur.content,
      patch.format !== undefined ? patch.format : cur.format,
      now,
      id,
    );
  return self.getLibraryDoc(id);
}

export function deleteLibraryDoc(self: TaskStore, id: string): boolean {
  const res = self.db.prepare('DELETE FROM library_docs WHERE id = ?').run(id);
  return res.changes > 0;
}

function mapLibraryDoc(self: TaskStore, r: Record<string, unknown>): LibraryDocRow {
  return {
    id: String(r.id),
    agentId: String(r.agent_id),
    userId: String(r.user_id),
    title: String(r.title),
    content: String(r.content),
    format: String(r.format ?? 'markdown'),
    version: Number(r.version ?? 1),
    createdAtMs: Number(r.created_at_ms),
    updatedAtMs: Number(r.updated_at_ms),
  };
}

export function getJsonScope<T>(self: TaskStore, scope: string, fallback: T): T {
  const r = self.db.prepare('SELECT settings_json FROM host_settings WHERE scope = ?').get(scope) as
    | { settings_json: string }
    | undefined;
  return safeJsonParse<T>(r?.settings_json, fallback);
}
