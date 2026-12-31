import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import { BellRing, Check, ListChecks, Loader2, MessageSquare, RefreshCw } from 'lucide-react';
import type { TaskProgressOverviewResponse, ThreadSummary } from '@rokbot/protocol';
import { bi, formatListTime } from '@/lib/i18n';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { Modal } from '@/components/common/Modal';

type HubTab = 'tasks' | 'threads';
type TaskStatusFilter = 'all' | 'active' | 'waiting' | 'completed';

export const TasksThreadsHubModal: React.FC = () => {
  const open = useUiStore((s) => s.tasksHubOpen);
  const setOpen = useUiStore((s) => s.setTasksHubOpen);
  const taskProgressRevision = useUiStore((s) => s.taskProgressRevision);
  const pushToast = useUiStore((s) => s.pushToast);
  const lang = useSessionStore((s) => s.lang);
  const agents = useRosterStore((s) => s.agents);
  const selectedAgentId = useRosterStore((s) => s.selectedAgentId);
  const selectAgent = useRosterStore((s) => s.selectAgent);

  const [tab, setTab] = useState<HubTab>('tasks');
  const [filter, setFilter] = useState<TaskStatusFilter>('all');
  const [agentFilter, setAgentFilter] = useState<string>('all');
  const [overview, setOverview] = useState<TaskProgressOverviewResponse | null>(null);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [threadAgentId, setThreadAgentId] = useState<string>('');
  const [loading, setLoading] = useState(false);

  const firstAgentId = agents[0]?.id ?? '';
  const effectiveThreadAgentId = threadAgentId || selectedAgentId || firstAgentId;

  const mountedRef = useRef(true);
  const tasksReqSeqRef = useRef(0);
  const threadsReqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadTasks = useCallback(async (isCancelled?: () => boolean) => {
    const seq = ++tasksReqSeqRef.current;
    const isStale = () => !mountedRef.current || seq !== tasksReqSeqRef.current || Boolean(isCancelled?.());
    setLoading(true);
    try {
      const res = await api.getTasksOverview();
      if (isStale()) return;
      setOverview(res);
    } catch {
      if (isStale()) return;
      setOverview(null);
    } finally {
      if (!isStale()) setLoading(false);
    }
  }, []);

  const loadThreads = useCallback(async (targetAgentId: string, isCancelled?: () => boolean) => {
    const seq = ++threadsReqSeqRef.current;
    const isStale = () => !mountedRef.current || seq !== threadsReqSeqRef.current || Boolean(isCancelled?.());
    if (!targetAgentId) {
      if (!isStale()) {
        setThreads([]);
        setLoading(false);
      }
      return;
    }
    setLoading(true);
    try {
      const res = await api.listThreads(targetAgentId);
      if (isStale()) return;
      setThreads(Array.isArray(res?.threads) ? res.threads : []);
    } catch {
      if (isStale()) return;
      setThreads([]);
    } finally {
      if (!isStale()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open || tab !== 'tasks') return;
    let cancelled = false;
    void loadTasks(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [open, tab, taskProgressRevision, loadTasks]);

  useEffect(() => {
    if (!open || tab !== 'threads') return;
    let cancelled = false;
    void loadThreads(effectiveThreadAgentId, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [open, tab, effectiveThreadAgentId, loadThreads]);

  const rawItems = useMemo(() => {
    const list = (overview as { items?: Array<Record<string, unknown>>; agents?: Array<Record<string, unknown>> } | null)?.items
      ?? (overview as { agents?: Array<Record<string, unknown>> } | null)?.agents
      ?? [];
    return Array.isArray(list) ? list : [];
  }, [overview]);

  const resolveHubTaskStatus = (item: Record<string, unknown>): string => {
    const explicit = item.status ?? item.state;
    if (typeof explicit === 'string' && explicit.trim()) return explicit.trim().toLowerCase();
    const prog =
      item.activeProgress && typeof item.activeProgress === 'object'
        ? (item.activeProgress as Record<string, unknown>)
        : null;
    if (typeof prog?.phase === 'string' && prog.phase.trim()) return prog.phase.trim().toLowerCase();
    if (item.isRunning || Number(item.runningWorkerCount ?? prog?.runningWorkers ?? 0) > 0) return 'working';
    if (Number(item.blockedTaskCount ?? prog?.blocked ?? 0) > 0) return 'blocked';
    if (Number(item.openTaskCount ?? prog?.open ?? 0) > 0) return 'waiting';
    return 'idle';
  };

  const filteredTasks = useMemo(() => {
    return rawItems.filter((item) => {
      const statusStr = resolveHubTaskStatus(item);
      if (agentFilter !== 'all' && String(item.agentId ?? '') !== agentFilter) return false;
      if (filter === 'all') return true;
      if (filter === 'active') return ['active', 'running', 'in_progress', 'working'].includes(statusStr);
      if (filter === 'waiting') return ['waiting', 'pending', 'blocked'].includes(statusStr);
      if (filter === 'completed') return ['completed', 'done', 'idle'].includes(statusStr);
      return true;
    });
  }, [rawItems, filter, agentFilter]);

  const handleMarkSeen = async (agentId?: string) => {
    try {
      await api.markTasksSeen({ ...(agentId ? { agentId } : {}), seenAtMs: Date.now() });
      pushToast(bi('已标记任务进度为已读', 'Marked tasks as seen', lang), 'success');
      void loadTasks();
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Failed', 'danger');
    }
  };

  const handleNudge = async (agentId: string) => {
    try {
      await api.nudgeAgentTasks(agentId, { note: 'Please update task status' });
      pushToast(bi('已发送催办提醒', 'Nudge sent to Bot', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Nudge failed', 'danger');
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      title={bi('任务与线程中心', 'Tasks & Threads Hub', lang)}
      maxWidthClass="max-w-2xl"
    >
      <div data-testid="tasks-hub-modal" className="p-4 space-y-4">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1 p-1 rounded-full bg-[var(--rok-bg-surface-2)]">
            <button
              type="button"
              data-testid="hub-tab-tasks"
              onClick={() => setTab('tasks')}
              className={`h-7 px-3 rounded-full text-[12.5px] font-medium cursor-pointer flex items-center gap-1.5 ${
                tab === 'tasks' ? 'bg-[var(--rok-bg-card)] shadow-xs' : 'text-[var(--rok-text-secondary)]'
              }`}
            >
              <ListChecks className="w-3.5 h-3.5" />
              <span>{bi('后台任务', 'Tasks', lang)}</span>
            </button>
            <button
              type="button"
              data-testid="hub-tab-threads"
              onClick={() => setTab('threads')}
              className={`h-7 px-3 rounded-full text-[12.5px] font-medium cursor-pointer flex items-center gap-1.5 ${
                tab === 'threads' ? 'bg-[var(--rok-bg-card)] shadow-xs' : 'text-[var(--rok-text-secondary)]'
              }`}
            >
              <MessageSquare className="w-3.5 h-3.5" />
              <span>{bi('线程列表', 'Threads', lang)}</span>
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            {tab === 'tasks' && (
              <button
                type="button"
                data-testid="hub-mark-seen-btn"
                onClick={() => void handleMarkSeen()}
                className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[12px] font-medium flex items-center gap-1 cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{bi('全部标为已读', 'Mark All Seen', lang)}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() =>
                tab === 'tasks'
                  ? void loadTasks()
                  : void loadThreads(effectiveThreadAgentId)
              }
              className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[12px] flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
              <span>{bi('刷新', 'Refresh', lang)}</span>
            </button>
          </div>
        </div>

        {tab === 'tasks' ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1">
                {(['all', 'active', 'waiting', 'completed'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    data-testid={`hub-filter-${f}`}
                    onClick={() => setFilter(f)}
                    className={`h-7 px-2.5 rounded-full text-[12px] font-medium cursor-pointer ${
                      filter === f
                        ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                        : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
                    }`}
                  >
                    {f === 'all'
                      ? bi('全部', 'All', lang)
                      : f === 'active'
                        ? bi('进行中', 'Active', lang)
                        : f === 'waiting'
                          ? bi('待确认', 'Waiting', lang)
                          : bi('已完成', 'Completed', lang)}
                  </button>
                ))}
              </div>
              <RokBotSelect
                size="pill"
                testId="hub-agent-filter"
                value={agentFilter}
                options={[
                  { value: 'all', label: bi('所有 Bot', 'All Bots', lang) },
                  ...agents.map((a) => ({ value: a.id, label: a.name })),
                ]}
                onChange={(val) => setAgentFilter(val)}
              />
            </div>

            {loading ? (
              <div className="py-10 flex justify-center text-[var(--rok-text-muted)]">
                <Loader2 className="w-5 h-5 animate-spin" />
              </div>
            ) : filteredTasks.length === 0 ? (
              <div className="py-10 text-center text-[13px] text-[var(--rok-text-muted)]">
                {bi('暂无符合条件的任务', 'No tasks matching filter', lang)}
              </div>
            ) : (
              <div className="space-y-2 max-h-[52vh] overflow-y-auto">
                {filteredTasks.map((t, idx) => {
                  const agentId = String(t.agentId ?? '');
                  const agentName =
                    String(t.agentName ?? t.name ?? '') ||
                    agents.find((a) => a.id === agentId)?.name ||
                    agentId;
                  const prog = (t.activeProgress && typeof t.activeProgress === 'object' ? (t.activeProgress as Record<string, unknown>) : null);
                  const openCount = Number(t.openTaskCount ?? prog?.open ?? 0);
                  const reviewCount = Number(t.blockedTaskCount ?? prog?.blocked ?? 0);
                  const progSummary = typeof prog?.summary === 'string' && prog.summary.trim() ? prog.summary.trim() : '';
                  const title =
                    String(t.title ?? t.summary ?? t.task ?? '') ||
                    progSummary ||
                    `${agentName} (${openCount} open${reviewCount > 0 ? `, ${reviewCount} review` : ''})`;
                  const status = resolveHubTaskStatus(t);
                  return (
                    <div
                      key={String(t.id ?? `${agentId}-${idx}`)}
                      data-testid={`hub-task-row-${String(t.id ?? idx)}`}
                      className="p-3 rounded-[14px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/50 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-semibold truncate">{title}</div>
                        <div className="text-[11.5px] text-[var(--rok-text-muted)] flex items-center gap-2 mt-0.5">
                          <span>{agentName}</span>
                          <span>·</span>
                          <span className="uppercase font-mono">{status}</span>
                          <span>·</span>
                          <span>{openCount} {bi('待办', 'open', lang)}{reviewCount > 0 ? ` / ${reviewCount} ${bi('待审', 'review', lang)}` : ''}</span>
                        </div>
                      </div>
                      {agentId && (
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => void handleNudge(agentId)}
                            className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[11.5px] font-medium flex items-center gap-1 cursor-pointer"
                          >
                            <BellRing className="w-3 h-3" />
                            <span>{bi('催办', 'Nudge', lang)}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              selectAgent(agentId);
                              setOpen(false);
                            }}
                            className="h-7 px-2.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-medium cursor-pointer"
                          >
                            {bi('查看', 'Open', lang)}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <label className="text-[12.5px] text-[var(--rok-text-secondary)]">
                {bi('选择 Bot:', 'Bot:', lang)}
              </label>
              <RokBotSelect
                size="pill"
                testId="hub-threads-agent-select"
                value={effectiveThreadAgentId}
                options={agents.map((a) => ({ value: a.id, label: a.name }))}
                onChange={(val) => {
                  setThreadAgentId(val);
                }}
                className="h-8"
              />
            </div>

            {loading ? (
              <div className="py-10 flex justify-center text-[var(--rok-text-muted)]">
                <Loader2 className="w-5 h-5 animate-spin" />
              </div>
            ) : threads.length === 0 ? (
              <div className="py-10 text-center text-[13px] text-[var(--rok-text-muted)]">
                {bi('该 Bot 暂无历史线程', 'No threads for this Bot', lang)}
              </div>
            ) : (
              <div className="space-y-2 max-h-[52vh] overflow-y-auto">
                {threads.map((th, idx) => {
                  const thId = String(th.id ?? idx);
                  const thTitle = String(th.title || th.id || `Thread ${idx + 1}`);
                  const thCount = Number(th.messageCount ?? 0);
                  const thUpdated = typeof th.updatedAtMs === 'number' ? th.updatedAtMs : 0;
                  return (
                  <div
                    key={thId}
                    data-testid={`hub-thread-row-${thId}`}
                    className="p-3 rounded-[14px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/50 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="text-[13.5px] font-medium truncate">
                        {thTitle}
                      </div>
                      <div className="text-[11.5px] text-[var(--rok-text-muted)] mt-0.5">
                        {thCount} {bi('条消息', 'msgs', lang)}
                        {thUpdated > 0 ? ` · ${formatListTime(thUpdated, lang)}` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        selectAgent(effectiveThreadAgentId);
                        setOpen(false);
                      }}
                      className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[11.5px] font-medium cursor-pointer shrink-0"
                    >
                      {bi('跳转', 'Open', lang)}
                    </button>
                  </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
};
