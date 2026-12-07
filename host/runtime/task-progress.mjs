import { join } from 'node:path';
import { readTrackedTasksFile, mutateTrackedTaskFile } from './local-state-tools.mjs';

const ACTIVITY_RING_LIMIT = 24;
const SUMMARY_CACHE_MS = 1500;
export const STALE_IN_PROGRESS_MS = 6 * 60 * 60 * 1000;
export const STALE_OPEN_MS = 24 * 60 * 60 * 1000;

const BOOKKEEPING_TOOL_RE = /^(?:create_?tracked_?tasks|update_?tracked_?tasks|list_?tracked_?tasks|update_?tracked_?task_?tags|todo_?write|set_?status|update_?state|send_?to_?user|react_?to_?message)$/i;
const BOOKKEEPING_LABEL_RE = /^(?:任务清单已更新|新增任务:|清理已结束任务|清空当前任务|更新任务\s+T-\d+:)/;
const GENERIC_ACTIVITY_LABELS = new Set([
  '正在执行终端命令',
  '正在处理当前请求',
  '正在分析与思考',
  '查看文件内容',
  '编辑文件',
  '搜索代码与文件',
  '检索网络信息',
  '调度后台子任务',
  '操作浏览器/桌面',
  '调用外部工具',
  '生成媒体内容',
  '收到用户消息',
]);

function normalizeToolKey(name) {
  return String(name ?? '')
    .trim()
    .replace(/^local_[a-z0-9]+_[a-z0-9]+-/i, '')
    .replace(/^mcp__[^_]+__/, '')
    .replace(/[^a-z0-9]/gi, '')
    .toLowerCase();
}

export function isBookkeepingActivity(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return true;
  if (BOOKKEEPING_LABEL_RE.test(text)) return true;
  const stripped = text
    .replace(/^\[(?:running|done|error|pending)\]\s*/i, '')
    .replace(/^执行工具[:：]\s*/i, '')
    .trim();
  const toolHead = stripped.split(/[:：\s]/)[0] || '';
  return BOOKKEEPING_TOOL_RE.test(toolHead);
}

export function isGenericActivityLabel(label) {
  const clean = String(label ?? '').trim();
  return !clean || GENERIC_ACTIVITY_LABELS.has(clean);
}

function summarizeShellCommand(cmd) {
  const clean = String(cmd ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '正在执行终端命令';
  const low = clean.toLowerCase();
  if (/(?:^|[;&|\s])(?:scp|rsync|sftp)\b/.test(low)) return '传输同步文件';
  if (/(?:^|[;&|\s])docker(?:\s+compose)?\b/.test(low)) return '操作 Docker 容器';
  if (/(?:^|[;&|\s])(?:apt-get|apt|yum|dnf|brew|pip3?|npm\s+install|pnpm\s+install|yarn\s+add)\b/.test(low)) {
    return '安装依赖环境';
  }
  if (/(?:^|[;&|\s])(?:systemctl|service|caddy|nginx|supervisorctl)\b/.test(low)) return '配置与重启服务';
  if (/(?:^|[;&|\s])ssh\b/.test(low)) return '远程服务器操作';
  if (/(?:^|[;&|\s])git\b/.test(low)) return '执行 Git 操作';
  if (/(?:^|[;&|\s])(?:curl|wget)\b/.test(low)) return '请求接口/下载文件';
  if (/(?:^|[;&|\s])(?:pytest|vitest|jest|bun\s+test|npm\s+test|node\s+--test)\b/.test(low)) return '运行测试验证';
  return `执行命令: ${clip(clean, 44)}`;
}

/**
 * Translates raw tool names / runner activity lines into concise human-readable progress labels.
 * Preserves already-readable natural descriptions while eliminating raw `shell` / `Shell` strings.
 */
export function humanizeActivityLabel(raw) {
  const original = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!original) return '';
  let text = original
    .replace(/^\[(?:running|done|error|pending)\]\s*/i, '')
    .replace(/^执行工具[:：]\s*/i, '')
    .replace(/^local_[a-z0-9]+_[a-z0-9]+-/i, '')
    .replace(/^mcp__[^_]+__/, '')
    .trim();
  if (!text) return '';

  // Match `<ToolName>: <detail>` or bare `<ToolName>`
  const colonIdx = text.indexOf(':');
  const rawHead = colonIdx >= 0 ? text.slice(0, colonIdx).trim() : text;
  const detail = colonIdx >= 0 ? text.slice(colonIdx + 1).trim() : '';

  // Only treat as a raw tool identifier if the head is a single token (no spaces) or known tool name
  if (/^[A-Za-z0-9_.-]+$/.test(rawHead)) {
    const key = normalizeToolKey(rawHead);
    if (key === 'shell' || key === 'bash' || key === 'runshell' || key === 'exec' || key === 'terminal' || key === 'command' || key === 'runcommand') {
      return detail ? summarizeShellCommand(detail) : '正在执行终端命令';
    }
    if (key === 'read' || key === 'readfile' || key === 'readnote' || key === 'listfiles' || key === 'listdir' || key === 'glob' || key === 'ls') {
      return detail ? `读取文件: ${clip(detail, 40)}` : '查看文件内容';
    }
    if (key === 'write' || key === 'writefile' || key === 'edit' || key === 'editfile' || key === 'strreplace' || key === 'applypatch' || key === 'createnote' || key === 'editnote') {
      return detail ? `修改文件: ${clip(detail, 40)}` : '编辑文件';
    }
    if (key === 'grep' || key === 'search' || key === 'searchnotes' || key === 'contentsearch' || key === 'findinfiles') {
      return detail ? `搜索内容: ${clip(detail, 40)}` : '搜索代码与文件';
    }
    if (key === 'websearch' || key === 'webfetch' || key === 'fetchurl' || key === 'searchweb') {
      return detail ? `检索网页: ${clip(detail, 40)}` : '检索网络信息';
    }
    if (key === 'task' || key === 'dispatchsubagent' || key === 'checksubagent' || key === 'messagesubagent') {
      return detail ? `调度子任务: ${clip(detail, 36)}` : '调度后台子任务';
    }
    if (key.startsWith('browser') || key.startsWith('computer') || key === 'screenshot' || key === 'click' || key === 'navigate') {
      return detail ? `操作页面: ${clip(detail, 38)}` : '操作浏览器/桌面';
    }
    if (key === 'generateimage' || key === 'generatevideo') {
      return '生成媒体内容';
    }
    if (key === 'callmcptool') {
      return detail ? `调用工具: ${clip(detail, 38)}` : '调用外部工具';
    }
    if (key === 'thinking') {
      return '正在分析与思考';
    }
    if (key === 'backgroundcommand') {
      return detail ? summarizeShellCommand(detail) : '正在执行终端命令';
    }
  }

  // Handle `Background command <id>` fallback from background-recovery
  if (/^Background command\b/i.test(text)) {
    const rest = text.replace(/^Background command\s*/i, '').trim();
    return rest && !/^shell[-_a-z0-9]+$/i.test(rest) ? summarizeShellCommand(rest) : '正在执行终端命令';
  }

  return clip(text, 160);
}

function cleanWorkerTitle(worker) {
  const raw = String(worker?.title || '').trim();
  if (!raw || /^(?:shell|bash|Background command\b.*|shell[-_a-z0-9]+)$/i.test(raw)) {
    const act = humanizeActivityLabel(worker?.lastActivity);
    if (act && !isGenericActivityLabel(act)) return act;
    return worker?.kind === 'shell' ? '后台命令执行中' : (worker?.workId || '后台子任务');
  }
  const cleaned = humanizeActivityLabel(raw);
  return cleaned || raw;
}

function taskStampMs(task) {
  return Number(task?.updatedAtMs || task?.createdAtMs || 0);
}

function taskStatusRank(status) {
  if (status === 'in_progress' || status === 'for_review') return 0;
  return 1;
}

/**
 * Selects only current active tasks for display and summaries:
 * - excludes historical `done` and `canceled` items
 * - excludes open items untouched for > 24h
 * - excludes idle `in_progress` items stopped moving for > 6h when no worker/turn is active
 * - ranks active (`in_progress`/`for_review`) ahead of `queued`, newest-updated first, preserving step order on ties
 */
export function selectCurrentTasks(tasks = [], {
  nowMs = Date.now(),
  isRunning = false,
  workers = [],
} = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const hasRunningWorker = Array.isArray(workers) && workers.some((w) => w && w.status === 'running');
  const activeRun = Boolean(isRunning || hasRunningWorker);
  const current = [];
  for (let i = 0; i < list.length; i += 1) {
    const t = list[i];
    if (!t || t.status === 'done' || t.status === 'canceled') continue;
    const stamp = taskStampMs(t);
    if (stamp > 0 && nowMs > 0) {
      const age = nowMs - stamp;
      if (age > STALE_OPEN_MS) continue;
      if (t.status === 'in_progress' && !activeRun && age > STALE_IN_PROGRESS_MS) continue;
    }
    current.push({ t, i, stamp, rank: taskStatusRank(t.status) });
  }
  current.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (b.stamp !== a.stamp) return b.stamp - a.stamp;
    return a.i - b.i;
  });
  return current.map((entry) => entry.t);
}

function clip(text, max = 140) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

const STOP_PROMPT_RE = /(?:别跑了|都别跑了|停止(?:任务|运行|执行)?|取消(?:全部|当前)?任务|不用跑了|停掉(?:任务|进程)?|我自己(?:去)?解决|stop\s+(?:it|now|all|running|tasks?)|cancel\s+(?:all|current\s+)?tasks?)/i;
const STOP_PREFIX_RE = /^(?:别跑|都别跑|停止|取消|不用跑|停掉|stop\b|cancel\b)/i;

export function isStopTaskPrompt(text) {
  if (typeof text !== 'string') return false;
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return false;
  if (cleaned.length > 120 && !STOP_PREFIX_RE.test(cleaned)) return false;
  return STOP_PROMPT_RE.test(cleaned);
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
  nowMs = Date.now(),
} = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const workerList = Array.isArray(workers) ? workers : [];
  const openTasks = selectCurrentTasks(list, { nowMs, isRunning, workers: workerList });
  const inProgressTasks = openTasks.filter((t) => t.status === 'in_progress');
  const blockedTasks = openTasks.filter((t) => t.status === 'for_review');
  const activeWorkers = workerList.filter((w) => w.status === 'running' && w.kind !== 'turn');
  const runningTurns = workerList.filter((w) => w.status === 'running' && w.kind === 'turn');
  const stalledWorkers = activeWorkers.filter((w) => w.stalled);
  const activelyExecuting = Boolean(isRunning || runningTurns.length > 0 || activeWorkers.length > 0);

  let planDoneCount = 0;
  if (openTasks.length > 0) {
    const createdStamps = openTasks.map((t) => Number(t?.createdAtMs || 0)).filter((v) => v > 0);
    const earliestOpenCreatedAt = createdStamps.length > 0 ? Math.min(...createdStamps) : 0;
    if (earliestOpenCreatedAt > 0) {
      const windowStart = earliestOpenCreatedAt - 5 * 60 * 1000;
      for (const t of list) {
        if (!t || t.status !== 'done') continue;
        const created = Number(t.createdAtMs || 0);
        const updated = Number(t.updatedAtMs || created || 0);
        if (created < windowStart) continue;
        if (updated < earliestOpenCreatedAt) continue;
        if (nowMs > 0 && updated > 0 && (nowMs - updated) > STALE_OPEN_MS) continue;
        planDoneCount += 1;
      }
    }
  }

  const done = planDoneCount;
  const total = openTasks.length + done;
  const inProgress = inProgressTasks.length;
  const blocked = blockedTasks.length + (pendingAction ? 1 : 0);
  const runningWorkers = activeWorkers.length;

  const hasAnything = openTasks.length > 0 || runningWorkers > 0 || runningTurns.length > 0 || isRunning || Boolean(pendingAction);
  if (!hasAnything) return null;

  let phase = 'idle';
  if (pendingAction || blockedTasks.length > 0 || stalledWorkers.length > 0) phase = 'blocked';
  else if (activelyExecuting) phase = 'working';
  else if (openTasks.length > 0) phase = 'waiting';

  const currentTask = inProgressTasks[0] ?? blockedTasks[0] ?? openTasks[0] ?? null;
  const primaryWorker = activeWorkers[0] ?? runningTurns[0] ?? null;
  let rawLiveLabel = '';
  if (activeWorkers[0]) {
    rawLiveLabel = activeWorkers[0].lastActivity || cleanWorkerTitle(activeWorkers[0]);
  } else {
    const actList = Array.isArray(activity) ? activity : [];
    for (let i = actList.length - 1; i >= 0; i -= 1) {
      const candidate = String(actList[i]?.label ?? '').trim();
      if (!candidate || candidate === '收到用户消息' || isBookkeepingActivity(candidate)) continue;
      rawLiveLabel = candidate;
      break;
    }
    if (!rawLiveLabel && primaryWorker) {
      rawLiveLabel = primaryWorker.lastActivity || primaryWorker.title || '';
    }
  }
  const liveLabel = humanizeActivityLabel(rawLiveLabel);

  let summary = '';
  if (pendingAction?.kind === 'approval') summary = '等待操作审批';
  else if (pendingAction?.kind === 'question') summary = '等待你的确认';
  else if (stalledWorkers.length > 0) summary = `后台任务停滞 · ${clip(cleanWorkerTitle(stalledWorkers[0]), 40)}`;
  else if (blockedTasks.length > 0) summary = `待确认 · ${clip(blockedTasks[0].title, 48)}`;
  else if (currentTask && liveLabel && liveLabel !== currentTask.title && !isGenericActivityLabel(liveLabel)) {
    summary = `${clip(currentTask.title, 36)} (${clip(liveLabel, 28)})`;
  } else if (currentTask) {
    summary = clip(currentTask.title, 56);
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
    const rawLabel = String(event.label || event.detail || event.kind || '').trim();
    if (!rawLabel || isBookkeepingActivity(rawLabel)) return;
    const kind = String(event.kind || 'activity');
    const label = (kind === 'tool' || kind === 'activity' || kind === 'worker')
      ? humanizeActivityLabel(rawLabel)
      : clip(rawLabel, 160);
    if (!label) return;
    const list = activityByAgent.get(agentId) ?? [];
    const entry = {
      id: `${now()}-${Math.random().toString(36).slice(2, 7)}`,
      atMs: Number.isFinite(event.atMs) ? event.atMs : now(),
      kind,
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
    const allWorkers = tm?.rokbotBackgroundRecovery?.getLiveWork?.(agentId) ?? [];
    const visibleWorkers = allWorkers
      .filter((w) => w && w.kind !== 'turn')
      .map((w) => ({
        ...w,
        title: cleanWorkerTitle(w),
        lastActivity: humanizeActivityLabel(w.lastActivity),
      }));
    const runner = tm?.runnerRegistry?.peekRunner?.(agentId);
    let runnerActivity = [];
    try {
      const snap = runner?.getActivitySnapshot?.();
      if (Array.isArray(snap)) {
        runnerActivity = snap
          .slice(-8)
          .filter((line) => line && !isBookkeepingActivity(line))
          .map((line) => humanizeActivityLabel(line))
          .filter(Boolean);
      }
    } catch {}
    const activity = activityByAgent.get(agentId) ?? [];
    const seenTail = new Set(activity.slice(-8).map((entry) => entry.label));
    const extraRunner = runnerActivity
      .filter((line) => line && !seenTail.has(line))
      .map((line, i) => ({
        id: `runner-${i}`,
        atMs: now(),
        kind: 'tool',
        label: line,
      }));
    const mergedActivity = extraRunner.length > 0
      ? [...activity, ...extraRunner].slice(-ACTIVITY_RING_LIMIT)
      : activity;
    const currentNowMs = now();
    const rosterEntry = readAgentSummaryRecord(agentId);
    const isRunning = rosterEntry?.isRunning === true || allWorkers.some((w) => w.status === 'running');
    const currentTasks = selectCurrentTasks(tracked.tasks, { nowMs: currentNowMs, isRunning, workers: allWorkers });
    const latestTaskAt = currentTasks.reduce((max, t) => Math.max(max, taskStampMs(t)), 0);
    const latestWorkerAt = visibleWorkers.reduce((max, w) => Math.max(max, Number(w.lastProgressAtMs || w.startedAtMs) || 0), 0);
    const latestActivityAt = mergedActivity.reduce((max, a) => Math.max(max, Number(a.atMs) || 0), 0);
    const updatedAtMs = Math.max(latestTaskAt, latestWorkerAt, latestActivityAt, 0) || currentNowMs;
    const activeProgress = computeActiveProgress({
      tasks: tracked.tasks,
      workers: allWorkers,
      activity: mergedActivity,
      pendingAction: rosterEntry?.pendingAction ?? null,
      isRunning,
      updatedAtMs,
      nowMs: currentNowMs,
    });
    summaryCache.set(agentId, { at: currentNowMs, value: activeProgress });
    return {
      agentId,
      name: rosterEntry?.name || rosterEntry?.title || '',
      isRunning,
      tasks: currentTasks,
      archivedCount: Math.max(0, tracked.tasks.length - currentTasks.length),
      tags: tracked.tags,
      workers: visibleWorkers,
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
      const blockedTasks = tasks.filter((t) => t.status === 'for_review');
      const workers = snap?.workers ?? [];
      const doneTaskCount = snap?.activeProgress?.done ?? 0;
      const totalTaskCount = snap?.activeProgress?.total ?? tasks.length;
      items.push({
        agentId: agent.id,
        name: agent.name || agent.title || agent.id,
        title: agent.title || '',
        isRunning: snap?.isRunning === true,
        isGroup: agent.isGroup === true,
        activeProgress: snap?.activeProgress ?? null,
        openTaskCount: tasks.length,
        blockedTaskCount: blockedTasks.length,
        runningWorkerCount: workers.filter((w) => w.status === 'running' && w.kind !== 'turn').length,
        totalTaskCount,
        doneTaskCount,
        updatedAtMs: snap?.updatedAtMs ?? now(),
      });
    }

    if (allowed) {
      for (const id of allowed) {
        if (seen.has(id)) continue;
        const snap = getSnapshot(id);
        if (!snap) continue;
        const tasks = snap.tasks ?? [];
        if (tasks.length === 0 && snap.workers.length === 0) continue;
        items.push({
          agentId: id,
          name: id,
          title: '',
          isRunning: snap.isRunning,
          isGroup: false,
          activeProgress: snap.activeProgress,
          openTaskCount: tasks.length,
          blockedTaskCount: tasks.filter((t) => t.status === 'for_review').length,
          runningWorkerCount: snap.workers.filter((w) => w.status === 'running' && w.kind !== 'turn').length,
          totalTaskCount: snap.activeProgress?.total ?? tasks.length,
          doneTaskCount: snap.activeProgress?.done ?? 0,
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
    invalidateAndEmit(agentId);
  }

  function mutateTask(agentId, payload) {
    const agentDir = resolveAgentDir(agentId);
    const result = mutateTrackedTaskFile(agentDir, payload);
    if (result.changed) {
      invalidateAndEmit(agentId);
    }
    return {
      ok: true,
      changed: result.changed,
      task: result.task,
      snapshot: getSnapshot(agentId),
    };
  }

  function reconcileStoppedTurn(agentId, { turnStartMs = 0, aborted = false } = {}) {
    if (disposed || !agentId) return { changed: false };
    const agentDir = resolveAgentDir(agentId);
    if (!agentDir) return { changed: false };
    const workers = tm?.rokbotBackgroundRecovery?.getLiveWork?.(agentId) ?? [];
    if (workers.some((w) => w && w.status === 'running' && w.kind !== 'turn')) {
      return { changed: false };
    }
    const tracked = readTrackedTasksFile(agentDir);
    const open = (tracked.tasks ?? []).filter((t) => t && t.status !== 'done' && t.status !== 'canceled');
    if (open.length === 0) return { changed: false };
    const updatedDuringTurn = turnStartMs > 0 && open.some((t) => taskStampMs(t) >= turnStartMs);
    if (!aborted && updatedDuringTurn) return { changed: false };
    mutateTask(agentId, { op: 'clear_open' });
    return { changed: true };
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
    reconcileStoppedTurn,
    getSnapshot,
    getSummary,
    getOverview,
    mutateTask,
    nudge,
    dispose,
  };
}
