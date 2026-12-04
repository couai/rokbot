import { join } from 'node:path';
import { readTrackedTasksFile, mutateTrackedTaskFile } from './local-state-tools.mjs';

const ACTIVITY_RING_LIMIT = 24;
const SUMMARY_CACHE_MS = 1500;

function clip(text, max = 140) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function defaultAgentDirResolver(library, tm, agentId) {
  const fromStore = tm?.sessions?.store?.getAgentDir?.(agentId)
    ?? tm?.sessionStore?.getAgentDir?.(agentId);
  if (typeof fromStore === 'string' && fromStore) return fromStore;
  const root = library?.getSandAgentsRootDir?.();
  return root ? join(root, agentId) : '';
}

/**
 * Computes a compact, single-line summary for session lists and collapsed progress strips.
 */
export function computeActiveProgress({
  tasks = [],
  workers = [],
  activity = [],
  pendingAction = null,
  isRunning = false,
  updatedAtMs = 0,
} = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const workerList = Array.isArray(workers) ? workers : [];
  const openTasks = list.filter((t) => t.status !== 'done' && t.status !== 'canceled');
  const inProgressTasks = list.filter((t) => t.status === 'in_progress');
  const blockedTasks = list.filter((t) => t.status === 'for_review');
  const doneTasks = list.filter((t) => t.status === 'done');
  const activeWorkers = workerList.filter((w) => w.status === 'running' && w.kind !== 'turn');
  const runningTurns = workerList.filter((w) => w.status === 'running' && w.kind === 'turn');
  const stalledWorkers = activeWorkers.filter((w) => w.stalled);

  const total = list.filter((t) => t.status !== 'canceled').length;
  const done = doneTasks.length;
  const inProgress = inProgressTasks.length;
  const blocked = blockedTasks.length + (pendingAction ? 1 : 0);
  const runningWorkers = activeWorkers.length;

  const hasAnything = openTasks.length > 0 || runningWorkers > 0 || runningTurns.length > 0 || isRunning || Boolean(pendingAction);
  if (!hasAnything) return null;

  let phase = 'idle';
  if (pendingAction || blockedTasks.length > 0 || stalledWorkers.length > 0) phase = 'blocked';
  else if (isRunning || runningTurns.length > 0 || runningWorkers > 0 || inProgressTasks.length > 0) phase = 'working';
  else if (openTasks.length > 0) phase = 'waiting';
  else if (total > 0 && done === total) phase = 'done';

  const ratio = total > 0 ? `${done}/${total}` : '';
  const currentTask = inProgressTasks[0] ?? blockedTasks[0] ?? openTasks[0] ?? null;
  const primaryWorker = activeWorkers[0] ?? runningTurns[0] ?? null;
  const liveLabel = primaryWorker?.lastActivity || primaryWorker?.title || activity?.at?.(-1)?.label || '';

  let summary = '';
  if (pendingAction?.kind === 'approval') summary = '等待操作审批';
  else if (pendingAction?.kind === 'question') summary = '等待你的确认';
  else if (stalledWorkers.length > 0) summary = `后台任务停滞 · ${clip(stalledWorkers[0].title, 40)}`;
  else if (blockedTasks.length > 0) summary = `待确认 · ${clip(blockedTasks[0].title, 48)}`;
  else if (currentTask && liveLabel && liveLabel !== currentTask.title) {
    summary = `${ratio ? `${ratio} · ` : ''}${clip(currentTask.title, 34)} (${clip(liveLabel, 28)})`;
  } else if (currentTask) {
    summary = `${ratio ? `${ratio} · ` : ''}${clip(currentTask.title, 56)}`;
  } else if (liveLabel) {
    summary = clip(liveLabel, 60);
  } else if (runningWorkers > 0) {
    summary = `正在执行 ${runningWorkers} 个后台任务`;
  } else if (isRunning) {
    summary = '正在处理中…';
  }

  return {
    summary,
    phase,
    done,
    total,
    inProgress,
    blocked,
    open: openTasks.length,
    runningWorkers,
    stalledWorkers: stalledWorkers.length,
    updatedAtMs: updatedAtMs || Date.now(),
  };
}

/**
 * Aggregates Layer 1/2 (tracked-tasks.json), Layer 3 (BackgroundRecovery live workers),
 * and recent execution activity per Bot, and emits real-time `task-progress` SSE events.
 */
export function createTaskProgressHub({
  tm,
  library,
  resolveAgentDir = (agentId) => defaultAgentDirResolver(library, tm, agentId),
  runWake = null,
  rosterRefresh = null,
  now = () => Date.now(),
} = {}) {
  const activityByAgent = new Map();
  const summaryCache = new Map();
  const sseListeners = new Set();
  const pendingEmitTimers = new Map();
  let disposed = false;

  const unsubscribeRecovery = tm?.rokbotBackgroundRecovery?.subscribe?.((agentId) => {
    invalidateAndEmit(agentId);
  });

  function emitEvent(frame) {
    for (const listener of [...sseListeners]) {
      try { listener(frame); } catch {}
    }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    sseListeners.add(listener);
    return () => sseListeners.delete(listener);
  }

  function noteActivity(agentId, event = {}) {
    if (disposed || !agentId || typeof agentId !== 'string') return;
    const label = clip(event.label || event.detail || event.kind || '', 160);
    if (!label) return;
    const list = activityByAgent.get(agentId) ?? [];
    const entry = {
      id: `${now()}-${Math.random().toString(36).slice(2, 7)}`,
      atMs: Number.isFinite(event.atMs) ? event.atMs : now(),
      kind: String(event.kind || 'activity'),
      label,
      ...(event.detail ? { detail: clip(event.detail, 260) } : {}),
      ...(event.status ? { status: String(event.status) } : {}),
    };
    const next = [...list, entry].slice(-ACTIVITY_RING_LIMIT);
    activityByAgent.set(agentId, next);
    summaryCache.delete(agentId);
    scheduleEmit(agentId);
  }

  function readAgentSummaryRecord(agentId) {
    const list = tm?.roster?.listAgentsSync?.() ?? [];
    return list.find((a) => a?.id === agentId) ?? null;
  }

  function getSnapshot(agentId) {
    if (!agentId || typeof agentId !== 'string') return null;
    const agentDir = resolveAgentDir(agentId);
    const tracked = readTrackedTasksFile(agentDir);
    const workers = tm?.rokbotBackgroundRecovery?.getLiveWork?.(agentId) ?? [];
    const runner = tm?.runnerRegistry?.peekRunner?.(agentId);
    let runnerActivity = [];
    try {
      const snap = runner?.getActivitySnapshot?.();
      if (Array.isArray(snap)) runnerActivity = snap.slice(-8).map((line) => clip(line, 160));
    } catch {}
    const activity = activityByAgent.get(agentId) ?? [];
    const mergedActivity = activity.length > 0
      ? activity
      : runnerActivity.map((line, i) => ({
          id: `runner-${i}`,
          atMs: now(),
          kind: 'tool',
          label: line,
        }));
    const rosterEntry = readAgentSummaryRecord(agentId);
    const isRunning = rosterEntry?.isRunning === true || workers.some((w) => w.status === 'running');
    const latestTaskAt = tracked.tasks.reduce((max, t) => Math.max(max, Number(t.updatedAtMs) || 0), 0);
    const latestWorkerAt = workers.reduce((max, w) => Math.max(max, Number(w.lastProgressAtMs || w.startedAtMs) || 0), 0);
    const latestActivityAt = mergedActivity.reduce((max, a) => Math.max(max, Number(a.atMs) || 0), 0);
    const updatedAtMs = Math.max(latestTaskAt, latestWorkerAt, latestActivityAt, 0) || now();
    const activeProgress = computeActiveProgress({
      tasks: tracked.tasks,
      workers,
      activity: mergedActivity,
      pendingAction: rosterEntry?.pendingAction ?? null,
      isRunning,
      updatedAtMs,
    });
    summaryCache.set(agentId, { at: now(), value: activeProgress });
    return {
      agentId,
      name: rosterEntry?.name || rosterEntry?.title || '',
      isRunning,
      tasks: tracked.tasks,
      tags: tracked.tags,
      workers,
      activity: mergedActivity,
      activeProgress,
      updatedAtMs,
    };
  }

  function getSummary(agentId) {
    if (!agentId || typeof agentId !== 'string') return null;
    const hit = summaryCache.get(agentId);
    if (hit && now() - hit.at < SUMMARY_CACHE_MS) return hit.value;
    const snap = getSnapshot(agentId);
    return snap?.activeProgress ?? null;
  }

  function getOverview(agentIds = null) {
    const roster = tm?.roster?.listAgentsSync?.() ?? [];
    const allowed = Array.isArray(agentIds) ? new Set(agentIds) : null;
    const items = [];
    const seen = new Set();

    for (const agent of roster) {
      if (!agent?.id || (allowed && !allowed.has(agent.id))) continue;
      seen.add(agent.id);
      const snap = getSnapshot(agent.id);
      const tasks = snap?.tasks ?? [];
      const openTasks = tasks.filter((t) => t.status !== 'done' && t.status !== 'canceled');
      const blockedTasks = tasks.filter((t) => t.status === 'for_review');
      const workers = snap?.workers ?? [];
      items.push({
        agentId: agent.id,
        name: agent.name || agent.title || agent.id,
        title: agent.title || '',
        isRunning: snap?.isRunning === true,
        isGroup: agent.isGroup === true,
        activeProgress: snap?.activeProgress ?? null,
        openTaskCount: openTasks.length,
        blockedTaskCount: blockedTasks.length,
        runningWorkerCount: workers.filter((w) => w.status === 'running' && w.kind !== 'turn').length,
        totalTaskCount: tasks.filter((t) => t.status !== 'canceled').length,
        doneTaskCount: tasks.filter((t) => t.status === 'done').length,
        updatedAtMs: snap?.updatedAtMs ?? now(),
      });
    }

    if (allowed) {
      for (const id of allowed) {
        if (seen.has(id)) continue;
        const snap = getSnapshot(id);
        if (!snap) continue;
        const tasks = snap.tasks ?? [];
        const openTasks = tasks.filter((t) => t.status !== 'done' && t.status !== 'canceled');
        if (openTasks.length === 0 && snap.workers.length === 0) continue;
        items.push({
          agentId: id,
          name: id,
          title: '',
          isRunning: snap.isRunning,
          isGroup: false,
          activeProgress: snap.activeProgress,
          openTaskCount: openTasks.length,
          blockedTaskCount: tasks.filter((t) => t.status === 'for_review').length,
          runningWorkerCount: snap.workers.filter((w) => w.status === 'running' && w.kind !== 'turn').length,
          totalTaskCount: tasks.filter((t) => t.status !== 'canceled').length,
          doneTaskCount: tasks.filter((t) => t.status === 'done').length,
          updatedAtMs: snap.updatedAtMs,
        });
      }
    }
    return items;
  }

  function scheduleEmit(agentId) {
    if (disposed || !agentId || pendingEmitTimers.has(agentId)) return;
    const timer = setTimeout(() => {
      pendingEmitTimers.delete(agentId);
      if (disposed) return;
      const snapshot = getSnapshot(agentId);
      if (!snapshot) return;
      emitEvent({
        channel: 'task-progress',
        payload: {
          agentId,
          snapshot,
          activeProgress: snapshot.activeProgress,
          updatedAtMs: snapshot.updatedAtMs,
        },
      });
      try { rosterRefresh?.(agentId); } catch {}
    }, 60);
    timer.unref?.();
    pendingEmitTimers.set(agentId, timer);
  }

  function invalidateAndEmit(agentId) {
    if (!agentId) return;
    summaryCache.delete(agentId);
    scheduleEmit(agentId);
  }

  function notifyTasksChanged(agentId) {
    noteActivity(agentId, { kind: 'tasks', label: '任务清单已更新' });
    invalidateAndEmit(agentId);
  }

  function mutateTask(agentId, payload) {
    const agentDir = resolveAgentDir(agentId);
    const result = mutateTrackedTaskFile(agentDir, payload);
    if (result.changed) {
      const label = payload?.op === 'create'
        ? `新增任务: ${result.task?.title ?? ''}`
        : payload?.op === 'clear_closed'
          ? '清理已结束任务'
          : `更新任务 ${result.task?.key ?? ''}: ${result.task?.status ?? ''}`;
      noteActivity(agentId, { kind: 'tasks', label });
      invalidateAndEmit(agentId);
    }
    return {
      ok: true,
      changed: result.changed,
      task: result.task,
      snapshot: getSnapshot(agentId),
    };
  }

  async function nudge(agentId, { kind = 'status', workId = '', message = '' } = {}) {
    if (kind === 'cancel_worker') {
      const aborted = tm?.rokbotBackgroundRecovery?.abortWorker?.(agentId, workId) ?? { ok: false, reason: 'unavailable' };
      if (aborted.ok) {
        noteActivity(agentId, { kind: 'worker', label: `中止后台任务 ${workId}` });
        invalidateAndEmit(agentId);
      }
      return { ...aborted, snapshot: getSnapshot(agentId) };
    }
    if (typeof runWake !== 'function') {
      return { ok: false, reason: 'wake-unavailable' };
    }
    const snap = getSnapshot(agentId);
    const openSummary = (snap?.tasks ?? [])
      .filter((t) => t.status !== 'done' && t.status !== 'canceled')
      .map((t) => `- ${t.key} [${t.status}]: ${t.title}${t.notes ? ` (${t.notes})` : ''}`)
      .join('\n');
    const workerSummary = (snap?.workers ?? [])
      .map((w) => `- ${w.kind}:${w.workId} [${w.status}] ${w.title}${w.lastActivity ? ` — ${w.lastActivity}` : ''}`)
      .join('\n');
    const customNote = clip(message, 400);
    const prompt = kind === 'resume'
      ? [
          '[User requested task resume / progress check]',
          openSummary ? `Current open tracked tasks:\n${openSummary}` : 'No open tracked tasks recorded.',
          workerSummary ? `Live background workers:\n${workerSummary}` : '',
          customNote ? `User note: ${customNote}` : '',
          'Please check current progress, unblock or continue any pending tracked tasks, update their status with UpdateTrackedTasks, and send the user a concise update via SendToUser (or RequestUserForm if you need a decision).',
        ].filter(Boolean).join('\n\n')
      : [
          '[User requested a quick progress report]',
          openSummary ? `Current open tracked tasks:\n${openSummary}` : 'No open tracked tasks recorded.',
          workerSummary ? `Live background workers:\n${workerSummary}` : '',
          customNote ? `User question: ${customNote}` : '',
          'Send the user a concise, honest status update via SendToUser summarizing what is done, what is running right now, and whether you need any decision from them.',
        ].filter(Boolean).join('\n\n');

    noteActivity(agentId, { kind: 'nudge', label: kind === 'resume' ? '用户请求推进任务' : '用户催看进度' });
    const outcome = await runWake(agentId, prompt, { source: 'task-progress-nudge' });
    invalidateAndEmit(agentId);
    return { ok: true, outcome, snapshot: getSnapshot(agentId) };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    try { unsubscribeRecovery?.(); } catch {}
    for (const timer of pendingEmitTimers.values()) clearTimeout(timer);
    pendingEmitTimers.clear();
    sseListeners.clear();
  }

  return {
    subscribe,
    noteActivity,
    notifyTasksChanged,
    invalidateAndEmit,
    getSnapshot,
    getSummary,
    getOverview,
    mutateTask,
    nudge,
    dispose,
  };
}
