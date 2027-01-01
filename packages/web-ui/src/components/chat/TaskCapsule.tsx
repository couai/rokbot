import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  FileCode2,
  Loader2,
  Pause,
  Play,
  SkipForward,
  Square,
  Target,
  XCircle,
} from 'lucide-react';
import { bi, type Lang } from '@/lib/i18n';
import { humanizeLiveStepDetail, humanizeProgressText, resolveCommandAwareToolLabel } from '@/components/chat/BotActivityRow';
import { useChatStore } from '@/stores/chat-store';
import { api } from '@/transport/api-client';

export interface TaskCapsuleWorkerPreview {
  id: string;
  title: string;
  activity?: string;
  model?: string;
  steps?: number;
  startedAtMs?: number;
  kind?: 'subagent' | 'job' | 'acp';
  acpProfileId?: string;
  acpMode?: string;
  acpPlan?: Array<{ content: string; status?: string; priority?: string }>;
  acpRecentTools?: Array<{ title: string; kind?: string; status?: string }>;
}

export interface TaskCapsuleProgress {
  title?: string;
  summary?: string;
  currentStep?: string;
  phase?: 'idle' | 'waiting' | 'working' | 'blocked';
  kind?: 'needs_you' | 'goal' | 'plan' | 'workers' | 'live_step' | 'tasks' | 'idle';
  lane?: 'main' | 'worker' | 'hybrid';
  workerModel?: string;
  done?: number;
  total?: number;
  open?: number;
  blocked?: number;
  runningWorkers?: number;
  runningJobs?: number;
  pendingApprovals?: number;
  planStatus?: string;
  planTitle?: string;
  goalStatus?: string;
  goalObjective?: string;
  goalRound?: number;
  goalMaxRounds?: number;
  touchedFilesCount?: number;
  lastVerificationPassed?: boolean | null;
  liveStep?: {
    stepIndex?: number;
    toolName?: string;
    detail?: string;
    startedAtMs?: number;
  };
  workersPreview?: TaskCapsuleWorkerPreview[];
}

export interface TaskCapsuleAgentLike {
  id: string;
  isRunning?: boolean;
  isComposingMessage?: boolean;
  activeProgress?: unknown;
}

type ProjectionPayload = Awaited<ReturnType<typeof api.getSessionProjection>>['projection'];

function formatStepElapsed(startedAtMs: number | undefined, nowMs: number): string {
  if (!startedAtMs || !Number.isFinite(startedAtMs)) return '';
  const sec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${rem > 0 ? `${rem}s` : ''}`;
}

export interface TaskCapsuleProps {
  agent: TaskCapsuleAgentLike;
  lang: Lang;
  capsuleOpen: boolean;
  setCapsuleOpen: React.Dispatch<React.SetStateAction<boolean>>;
  containerRef: React.RefObject<HTMLDivElement | null>;
}

export const TaskCapsule: React.FC<TaskCapsuleProps> = ({
  agent,
  lang,
  capsuleOpen,
  setCapsuleOpen,
  containerRef,
}) => {
  const ap = (agent.activeProgress && typeof agent.activeProgress === 'object'
    ? (agent.activeProgress as TaskCapsuleProgress)
    : null) as TaskCapsuleProgress | null;

  const [projection, setProjection] = useState<ProjectionPayload | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const projectionEpochRef = useRef(0);
  const projectionRequestSeqRef = useRef(0);
  const currentAgentIdRef = useRef(agent.id);
  currentAgentIdRef.current = agent.id;

  const liveStartedAtMs = ap?.liveStep?.startedAtMs;
  useEffect(() => {
    if (!liveStartedAtMs && !capsuleOpen) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [liveStartedAtMs, capsuleOpen]);

  useEffect(() => {
    projectionEpochRef.current += 1;
    setProjection(null);
    return () => {
      projectionEpochRef.current += 1;
    };
  }, [agent.id]);

  const loadProjection = useCallback(async () => {
    if (typeof api.getSessionProjection !== 'function') return;
    const requestAgentId = agent.id;
    const requestEpoch = projectionEpochRef.current;
    const requestSeq = ++projectionRequestSeqRef.current;
    try {
      const res = await api.getSessionProjection(requestAgentId);
      if (
        projectionEpochRef.current !== requestEpoch ||
        currentAgentIdRef.current !== requestAgentId ||
        projectionRequestSeqRef.current !== requestSeq
      ) {
        return;
      }
      if (res?.ok && res.projection) {
        setProjection(res.projection);
      }
    } catch {
      // Graceful fallback to summary progress fields from agent.activeProgress
    }
  }, [agent.id]);

  useEffect(() => {
    if (!capsuleOpen) return;
    void loadProjection();
  }, [capsuleOpen, loadProjection]);

  const isRunning = Boolean(agent.isRunning || agent.isComposingMessage);
  const runningWorkers = Number(ap?.runningWorkers ?? 0);
  const runningJobs = Number(ap?.runningJobs ?? 0);
  const totalBg = runningWorkers + runningJobs;
  const pendingApprovals = Number(
    projection?.pendingApprovalsCount ?? ap?.pendingApprovals ?? 0,
  );
  const planStatus = projection?.plan?.status ?? ap?.planStatus;
  const planTitle = projection?.plan?.title || ap?.planTitle;
  const goalStatus = projection?.goal?.status ?? ap?.goalStatus;
  const goalObjective = projection?.goal?.objective || ap?.goalObjective;
  const goalRound = projection?.goal?.roundsCompleted ?? ap?.goalRound;
  const goalMaxRounds = projection?.goal?.maxRounds ?? ap?.goalMaxRounds;
  const touchedFilesCount =
    projection?.workingState?.touchedFiles?.length ?? ap?.touchedFilesCount ?? 0;
  const lastVerif =
    projection?.workingState?.verifications && projection.workingState.verifications.length > 0
      ? projection.workingState.verifications[projection.workingState.verifications.length - 1]
      : null;
  const lastVerificationPassed =
    lastVerif != null
      ? Boolean(lastVerif.passed)
      : ap?.lastVerificationPassed ?? null;

  const isNeedsYou =
    pendingApprovals > 0 ||
    planStatus === 'awaiting_approval' ||
    goalStatus === 'blocked' ||
    ap?.kind === 'needs_you' ||
    ap?.phase === 'blocked';

  const lane: 'main' | 'worker' | 'hybrid' | undefined =
    ap?.lane ??
    (totalBg > 0 && isRunning ? 'hybrid' : totalBg > 0 ? 'worker' : isRunning ? 'main' : undefined);

  const toneClass = isNeedsYou
    ? 'border-[var(--rok-warning,#f59e0b)]/45 bg-[var(--rok-warning,#f59e0b)]/10 text-[var(--rok-text-primary)]'
    : lane === 'worker' || lane === 'hybrid'
      ? 'border-[var(--rok-blue-accent)]/35'
      : '';

  const dotColor = isNeedsYou
    ? 'bg-[var(--rok-warning,#f59e0b)]'
    : lane === 'worker'
      ? 'bg-[var(--rok-blue-accent)]'
      : 'bg-[var(--rok-success)]';

  const headline = (() => {
    if (planStatus === 'awaiting_approval') {
      return planTitle
        ? bi(`待确认计划 · ${planTitle}`, `Review plan · ${planTitle}`, lang)
        : bi('待你确认 · 计划评审', 'Needs review · Plan', lang);
    }
    if (pendingApprovals > 0) {
      return bi(`待确认操作 (${pendingApprovals})`, `Pending approval (${pendingApprovals})`, lang);
    }
    if (goalStatus === 'blocked') {
      return bi('目标已暂停/受阻', 'Goal blocked', lang);
    }
    const fallbackRaw =
      ap?.currentStep ||
      ap?.title ||
      ap?.summary ||
      '';
    if (fallbackRaw) {
      return humanizeProgressText(fallbackRaw, lang) || fallbackRaw;
    }
    return totalBg > 0
      ? bi(`${totalBg} 个后台任务`, `${totalBg} background task(s)`, lang)
      : bi('正在运行中…', 'Running…', lang);
  })();

  const sublabel = (() => {
    if (isNeedsYou) {
      if (planStatus === 'awaiting_approval') return bi('待你确认 · 计划评审', 'Needs you · Plan review', lang);
      if (pendingApprovals > 0) return bi('待你确认', 'Needs approval', lang);
      return bi('需要你介入', 'Attention needed', lang);
    }
    if (totalBg > 0 && !isRunning) {
      return bi(`正在处理 · 可继续聊 (${totalBg})`, `Working · Chat ready (${totalBg})`, lang);
    }
    if (totalBg > 0 && isRunning) {
      return bi(`主聊 + 后台协同 (${totalBg})`, `Main + ${totalBg} bg`, lang);
    }
    if (ap?.liveStep?.stepIndex) {
      const elapsed = formatStepElapsed(ap.liveStep.startedAtMs, nowMs);
      return elapsed
        ? bi(`第 ${ap.liveStep.stepIndex} 步 · ${elapsed}`, `Step ${ap.liveStep.stepIndex} · ${elapsed}`, lang)
        : bi(`第 ${ap.liveStep.stepIndex} 步`, `Step ${ap.liveStep.stepIndex}`, lang);
    }
    if (typeof goalMaxRounds === 'number' && goalMaxRounds > 0 && goalStatus === 'active') {
      return bi(`目标 ${goalRound ?? 0}/${goalMaxRounds}`, `Goal ${goalRound ?? 0}/${goalMaxRounds}`, lang);
    }
    const total = Number(ap?.total ?? 0);
    const open = Number(ap?.open ?? 0);
    const done = Number(ap?.done ?? 0);
    if (total > 0 && open > 0) {
      return bi(`推进中 · ${done}/${total}`, `In progress · ${done}/${total}`, lang);
    }
    return bi('推进中', 'In progress', lang);
  })();

  const canSkipStep = Boolean(isRunning && ap?.liveStep);
  const runningSubagentsList = (projection?.activeSubagents ?? []).filter(
    (s) => s.status === 'running' || !s.status,
  );
  const runningJobsList = (projection?.backgroundJobs ?? []).filter(
    (j) => j.status === 'running',
  );
  const acpWorkersList = (ap?.workersPreview ?? []).filter((w) => w.kind === 'acp');

  const runAction = async (key: string, fn: () => Promise<unknown>) => {
    setActionBusy(key);
    try {
      await fn();
      await loadProjection();
    } catch {
      // non-fatal
    } finally {
      setActionBusy(null);
    }
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-testid="chat-task-capsule"
        data-lane={lane ?? 'none'}
        data-kind={ap?.kind ?? 'tasks'}
        aria-expanded={capsuleOpen}
        onClick={() => setCapsuleOpen((o) => !o)}
        className={`h-9 px-2.5 sm:px-3 rounded-full rok-header-pill flex items-center gap-1.5 sm:gap-2 text-[12px] hover:bg-[var(--rok-bg-card)] transition cursor-pointer max-w-[165px] sm:max-w-[250px] ${toneClass}`}
      >
        {isNeedsYou ? (
          <AlertTriangle className="w-3.5 h-3.5 text-[var(--rok-warning,#f59e0b)] shrink-0" />
        ) : (
          <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--rok-blue-accent)] shrink-0" />
        )}
        <span className="flex flex-col items-start min-w-0 leading-tight">
          <span className="truncate max-w-[115px] sm:max-w-[180px] font-medium text-[var(--rok-text-primary)]">
            {headline}
          </span>
          <span className="text-[10px] text-[var(--rok-text-muted)] flex items-center gap-1 truncate max-w-[115px] sm:max-w-[180px]">
            <span className={`w-1.5 h-1.5 rounded-full shrink-0 inline-block ${dotColor}`} />
            <span className="truncate">{sublabel}</span>
          </span>
        </span>
      </button>

      {capsuleOpen && (
        <div
          data-testid="chat-task-capsule-popover"
          className="rok-pop-glass rok-pop-spring absolute left-0 top-11 w-[300px] sm:w-[328px] rounded-[18px] shadow-[var(--rok-shadow-popover)] p-3.5 z-40 space-y-3"
        >
          {/* Header & primary actions */}
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold flex items-center gap-1.5 min-w-0">
              {isNeedsYou ? (
                <AlertTriangle className="w-3.5 h-3.5 text-[var(--rok-warning,#f59e0b)] shrink-0" />
              ) : (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--rok-blue-accent)] shrink-0" />
              )}
              <span className="truncate">{bi('任务控制中心', 'Task Control Center', lang)}</span>
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              {canSkipStep && (
                <button
                  type="button"
                  data-testid="capsule-skip-step-btn"
                  disabled={actionBusy === 'skip'}
                  onClick={() => void runAction('skip', () => api.cancelActiveTool(agent.id))}
                  className="h-6 px-2 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[var(--rok-text-primary)] text-[11px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <SkipForward className="w-2.5 h-2.5" />
                  <span>{bi('跳过此步', 'Skip step', lang)}</span>
                </button>
              )}
              {(isRunning || totalBg > 0) && (
                <button
                  type="button"
                  data-testid="capsule-stop-btn"
                  onClick={() => {
                    setCapsuleOpen(false);
                    void useChatStore.getState().interruptRun(agent.id);
                  }}
                  className="h-6 px-2.5 rounded-full bg-[var(--rok-danger)]/15 text-[var(--rok-danger)] text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                >
                  <Square className="w-2.5 h-2.5 fill-current" />
                  <span>{bi('停止', 'Stop', lang)}</span>
                </button>
              )}
            </div>
          </div>

          {/* Lane & model badge */}
          {(lane || ap?.workerModel) && (
            <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
              {lane && (
                <span className="px-2 py-0.5 rounded-full bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)] font-medium">
                  {lane === 'worker'
                    ? bi('正在处理 · 可继续聊', 'Working · Chat ready', lang)
                    : lane === 'hybrid'
                      ? bi('主聊 + 后台协同', 'Main + Background', lang)
                      : bi('主聊实时执行', 'Main thread', lang)}
                </span>
              )}
              {ap?.workerModel && (
                <span className="px-2 py-0.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[var(--rok-text-secondary)] flex items-center gap-1">
                  <Cpu className="w-2.5 h-2.5" />
                  <span className="truncate max-w-[140px]">{ap.workerModel}</span>
                </span>
              )}
            </div>
          )}

          {/* Live active tool step */}
          {ap?.liveStep && isRunning && (() => {
            const capsuleStepTitle = ap.currentStep
              ? humanizeProgressText(ap.currentStep, lang)
              : ap.liveStep.toolName
                ? (
                    resolveCommandAwareToolLabel(
                      ap.liveStep.toolName,
                      ap.liveStep.detail ?? null,
                      lang,
                    ) ?? bi('正在处理中…', 'Working on it…', lang)
                  ).replace(/…$/, '')
                : bi('执行中…', 'Running…', lang);
            const capsuleStepDetail = humanizeLiveStepDetail(
              ap.liveStep.detail,
              ap.liveStep.toolName,
              capsuleStepTitle,
              lang,
            );
            return (
            <div className="rounded-xl bg-[var(--rok-bg-card)]/70 border border-[var(--rok-border-subtle)] px-2.5 py-2 text-[11.5px] space-y-0.5">
              <div className="flex items-center justify-between gap-2 text-[var(--rok-text-muted)] text-[10.5px]">
                <span>
                  {bi(`当前步骤 #${ap.liveStep.stepIndex ?? 1}`, `Step #${ap.liveStep.stepIndex ?? 1}`, lang)}
                </span>
                {ap.liveStep.startedAtMs && (
                  <span>{formatStepElapsed(ap.liveStep.startedAtMs, nowMs)}</span>
                )}
              </div>
              <div className="font-medium text-[var(--rok-text-primary)] truncate">
                {capsuleStepTitle}
              </div>
              {capsuleStepDetail && (
                <div className="text-[10.5px] text-[var(--rok-text-secondary)] truncate">
                  {capsuleStepDetail}
                </div>
              )}
            </div>
            );
          })()}

          {/* Plan approval controls */}
          {planStatus && planStatus !== 'inactive' && (
            <div
              data-testid="capsule-plan-section"
              className="rounded-xl border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)]/60 p-2.5 space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-[var(--rok-text-primary)] truncate">
                  {planTitle || bi('执行计划', 'Plan', lang)}
                </span>
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--rok-bg-card)] text-[var(--rok-text-muted)] shrink-0">
                  {planStatus === 'awaiting_approval'
                    ? bi('待确认', 'Awaiting approval', lang)
                    : planStatus === 'approved'
                      ? bi('已批准', 'Approved', lang)
                      : planStatus === 'rejected'
                        ? bi('已驳回', 'Rejected', lang)
                        : bi('制定中', 'Planning', lang)}
                </span>
              </div>
              {planStatus === 'awaiting_approval' && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="capsule-plan-approve-btn"
                    disabled={actionBusy === 'plan-approve'}
                    onClick={() =>
                      void runAction('plan-approve', () => api.resolvePlanMode(agent.id, 'approve'))
                    }
                    className="flex-1 h-7 rounded-lg bg-[var(--rok-blue-accent)] text-white text-[11px] font-medium cursor-pointer disabled:opacity-50"
                  >
                    {bi('批准执行', 'Approve', lang)}
                  </button>
                  <button
                    type="button"
                    data-testid="capsule-plan-reject-btn"
                    disabled={actionBusy === 'plan-reject'}
                    onClick={() =>
                      void runAction('plan-reject', () => api.resolvePlanMode(agent.id, 'reject'))
                    }
                    className="flex-1 h-7 rounded-lg border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] text-[var(--rok-text-secondary)] text-[11px] font-medium cursor-pointer disabled:opacity-50"
                  >
                    {bi('驳回修改', 'Reject', lang)}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Goal controls */}
          {goalStatus && (goalStatus === 'active' || goalStatus === 'paused' || goalStatus === 'blocked') && (
            <div
              data-testid="capsule-goal-section"
              className="rounded-xl border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)]/60 p-2.5 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold flex items-center gap-1 min-w-0">
                  <Target className="w-3 h-3 text-[var(--rok-blue-accent)] shrink-0" />
                  <span className="truncate">{goalObjective || bi('长期目标', 'Goal', lang)}</span>
                </span>
                {typeof goalMaxRounds === 'number' && goalMaxRounds > 0 && (
                  <span className="text-[10px] text-[var(--rok-text-muted)] shrink-0">
                    {goalRound ?? 0}/{goalMaxRounds}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {goalStatus === 'active' ? (
                  <button
                    type="button"
                    data-testid="capsule-goal-pause-btn"
                    disabled={actionBusy === 'goal-pause'}
                    onClick={() =>
                      void runAction('goal-pause', () => api.controlAgentGoal(agent.id, 'pause'))
                    }
                    className="h-6 px-2.5 rounded-lg border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] text-[10.5px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Pause className="w-2.5 h-2.5" />
                    <span>{bi('暂停目标', 'Pause', lang)}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="capsule-goal-resume-btn"
                    disabled={actionBusy === 'goal-resume'}
                    onClick={() =>
                      void runAction('goal-resume', () => api.controlAgentGoal(agent.id, 'resume'))
                    }
                    className="h-6 px-2.5 rounded-lg bg-[var(--rok-blue-accent)]/15 text-[var(--rok-blue-accent)] text-[10.5px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Play className="w-2.5 h-2.5" />
                    <span>{bi('恢复目标', 'Resume', lang)}</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* ACP Agents Live Progress */}
          {acpWorkersList.length > 0 && (
            <div data-testid="capsule-acp-section" className="space-y-2">
              <div className="text-[10.5px] font-semibold text-[var(--rok-text-muted)]">
                {bi('ACP 代理', 'ACP Agents', lang)}
              </div>
              {acpWorkersList.map((w) => {
                const elapsed = formatStepElapsed(w.startedAtMs, nowMs);
                return (
                  <div
                    key={w.id}
                    className="rounded-xl border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)]/70 p-2.5 space-y-1.5 text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="px-1.5 py-0.5 rounded bg-[var(--rok-blue-accent)]/15 text-[var(--rok-blue-accent)] text-[9.5px] font-semibold shrink-0">
                          ACP
                        </span>
                        <span className="font-semibold text-[var(--rok-text-primary)] truncate">
                          {w.acpProfileId || w.title}
                        </span>
                        {w.acpMode && (
                          <span className="px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] text-[9.5px] font-mono shrink-0">
                            {w.acpMode}
                          </span>
                        )}
                      </div>
                      <span className="text-[10px] text-[var(--rok-text-muted)] font-mono shrink-0">
                        {typeof w.steps === 'number' && w.steps > 0 ? `#${w.steps}` : ''}
                        {typeof w.steps === 'number' && w.steps > 0 && elapsed ? ' · ' : ''}
                        {elapsed}
                      </span>
                    </div>
                    {w.acpPlan && w.acpPlan.length > 0 && (
                      <div className="space-y-0.5 pt-0.5">
                        {w.acpPlan.map((item, idx) => {
                          const s = (item.status ?? '').toLowerCase();
                          const isDone = s === 'completed' || s === 'done';
                          const isActive = s === 'in_progress' || s === 'active' || s === 'running';
                          return (
                            <div
                              key={`${w.id}-plan-${idx}`}
                              className="flex items-start gap-1.5 text-[10.5px] text-[var(--rok-text-secondary)]"
                            >
                              {isDone ? (
                                <CheckCircle2 className="w-3 h-3 text-[var(--rok-success)] shrink-0 mt-0.5" />
                              ) : isActive ? (
                                <Loader2 className="w-3 h-3 animate-spin text-[var(--rok-blue-accent)] shrink-0 mt-0.5" />
                              ) : (
                                <span className="w-3 h-3 inline-flex items-center justify-center shrink-0 mt-0.5 text-[var(--rok-text-muted)]">
                                  ○
                                </span>
                              )}
                              <span className={`min-w-0 break-words ${isDone ? 'line-through opacity-75' : ''}`}>
                                {item.content}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {w.acpRecentTools && w.acpRecentTools.length > 0 && (
                      <div className="space-y-0.5 pt-1 border-t border-[var(--rok-border-subtle)]/70">
                        {w.acpRecentTools.map((tc, idx) => (
                          <div
                            key={`${w.id}-tool-${idx}`}
                            className="flex items-center justify-between gap-2 text-[10px] text-[var(--rok-text-muted)]"
                          >
                            <span className="truncate font-mono">{tc.title}</span>
                            <div className="flex items-center gap-1 shrink-0">
                              {tc.kind && (
                                <span className="px-1 py-0.2 rounded bg-[var(--rok-bg-surface-2)] text-[9.5px]">
                                  {tc.kind}
                                </span>
                              )}
                              {tc.status && (
                                <span
                                  className={`px-1 py-0.2 rounded text-[9.5px] ${
                                    tc.status === 'completed'
                                      ? 'bg-[var(--rok-success)]/15 text-[var(--rok-success)]'
                                      : tc.status === 'failed' || tc.status === 'error'
                                        ? 'bg-[var(--rok-danger)]/15 text-[var(--rok-danger)]'
                                        : 'bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)]'
                                  }`}
                                >
                                  {tc.status}
                                </span>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Background Jobs & Subagents */}
          {(runningJobsList.length > 0 || runningSubagentsList.length > 0) && (
            <div data-testid="capsule-workers-section" className="space-y-1.5">
              <div className="text-[10.5px] font-semibold text-[var(--rok-text-muted)]">
                {bi('后台任务', 'Background Tasks', lang)}
              </div>
              {runningSubagentsList.map((sub) => (
                <div
                  key={sub.id}
                  className="flex items-center justify-between gap-2 rounded-lg bg-[var(--rok-bg-card)]/60 px-2 py-1.5 text-[11px]"
                >
                  <span className="truncate text-[var(--rok-text-primary)]">
                    {sub.prompt?.slice(0, 48) || sub.subagentType || sub.id}
                  </span>
                  <span className="text-[10px] text-[var(--rok-text-muted)] shrink-0">
                    {sub.stepsCompleted ? `#${sub.stepsCompleted}` : bi('运行中', 'running', lang)}
                  </span>
                </div>
              ))}
              {runningJobsList.map((job) => {
                const jobTitle =
                  (job.label ? humanizeProgressText(job.label, lang) : '') ||
                  humanizeProgressText(job.command, lang) ||
                  bi('正在后台执行命令', 'Running background command', lang);
                return (
                <div
                  key={job.jobId}
                  className="flex items-center justify-between gap-2 rounded-lg bg-[var(--rok-bg-card)]/60 px-2 py-1.5 text-[11px]"
                >
                  <span className="truncate text-[11px] font-medium text-[var(--rok-text-primary)]">
                    {jobTitle}
                  </span>
                  <button
                    type="button"
                    data-testid={`capsule-stop-job-${job.jobId}`}
                    disabled={actionBusy === `job-${job.jobId}`}
                    onClick={() =>
                      void runAction(`job-${job.jobId}`, () =>
                        api.stopBackgroundJob(agent.id, job.jobId),
                      )
                    }
                    className="h-5 px-1.5 rounded bg-[var(--rok-danger)]/12 text-[var(--rok-danger)] text-[10px] font-medium shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    {bi('停止', 'Stop', lang)}
                  </button>
                </div>
                );
              })}
            </div>
          )}

          {/* Fallback summary when projection has no extra sections */}
          {!ap?.liveStep &&
            !planStatus &&
            !goalStatus &&
            acpWorkersList.length === 0 &&
            runningJobsList.length === 0 &&
            runningSubagentsList.length === 0 && (
              <p className="text-[12px] text-[var(--rok-text-secondary)] m-0">
                {humanizeProgressText(ap?.currentStep || ap?.title || ap?.summary, lang) ||
                  bi('正在处理当前请求并推进子步骤…', 'Executing active run steps…', lang)}
              </p>
            )}

          {/* Footer metadata: touched files & verification badge */}
          {(touchedFilesCount > 0 || lastVerificationPassed !== null) && (
            <div className="pt-1 border-t border-[var(--rok-border-subtle)] flex items-center gap-2 text-[10.5px] text-[var(--rok-text-muted)]">
              {touchedFilesCount > 0 && (
                <span className="flex items-center gap-1">
                  <FileCode2 className="w-3 h-3" />
                  <span>{bi(`${touchedFilesCount} 个改动文件`, `${touchedFilesCount} file(s)`, lang)}</span>
                </span>
              )}
              {lastVerificationPassed !== null && (
                <span
                  className={`flex items-center gap-0.5 font-medium ${
                    lastVerificationPassed ? 'text-[var(--rok-success)]' : 'text-[var(--rok-danger)]'
                  }`}
                >
                  {lastVerificationPassed ? (
                    <CheckCircle2 className="w-3 h-3" />
                  ) : (
                    <XCircle className="w-3 h-3" />
                  )}
                  <span>
                    {lastVerificationPassed
                      ? bi('验证通过', 'Verified', lang)
                      : bi('验证失败', 'Check failed', lang)}
                  </span>
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
