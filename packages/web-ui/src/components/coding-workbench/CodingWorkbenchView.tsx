import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RokBotSelect } from '@/components/common/RokBotSelect';
import { HostModelPicker } from '@/components/common/HostModelPicker';
import { RokBotCheckbox } from '@/components/common/RokBotCheckbox';
import {
  Check,
  ChevronRight,
  FolderPlus,
  GitBranch,
  GitCommitHorizontal,
  Laptop,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Square,
  Terminal,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { bi, type Lang } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import {
  getDesktopBridge,
  type WorkbenchApprovalDecision,
  type WorkbenchEngineId,
  type WorkbenchPermissionMode,
} from '@/transport/desktop-bridge';
import type {
  WorkbenchDiffFile,
  WorkbenchEffort,
  WorkbenchEngineInfo,
  WorkbenchEvent,
  WorkbenchItem,
  WorkbenchProject,
  WorkbenchSnapshot,
  WorkbenchThread,
} from './types';

const EFFORT_OPTIONS: Array<{ value: '' | WorkbenchEffort; label: string }> = [
  { value: '', label: '默认' },
  { value: 'minimal', label: 'minimal' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh' },
];

const MODE_OPTIONS: Array<{ value: WorkbenchPermissionMode; zh: string; en: string }> = [
  { value: 'default', zh: '严格审批', en: 'Ask' },
  { value: 'acceptEdits', zh: '自动编辑', en: 'Accept Edits' },
  { value: 'plan', zh: '只读规划', en: 'Plan' },
  { value: 'fullAccess', zh: '完全访问', en: 'Full Access' },
];

function statusLabel(status: WorkbenchThread['status'], lang: Lang): string {
  switch (status) {
    case 'running':
      return bi('运行中', 'Running', lang);
    case 'awaiting_approval':
      return bi('待审批', 'Approval', lang);
    case 'completed':
      return bi('已完成', 'Done', lang);
    case 'failed':
      return bi('失败', 'Failed', lang);
    case 'interrupted':
      return bi('已中断', 'Stopped', lang);
    default:
      return bi('就绪', 'Idle', lang);
  }
}

function statusDotClass(status: WorkbenchThread['status']): string {
  switch (status) {
    case 'running':
      return 'bg-blue-500 animate-pulse';
    case 'awaiting_approval':
      return 'bg-amber-500 animate-pulse';
    case 'completed':
      return 'bg-emerald-500';
    case 'failed':
      return 'bg-red-500';
    case 'interrupted':
      return 'bg-zinc-400';
    default:
      return 'bg-zinc-300';
  }
}

export interface CodingWorkbenchViewProps {
  initialPrompt?: string;
  initialPromptNonce?: number;
}

export const CodingWorkbenchView: React.FC<CodingWorkbenchViewProps> = ({
  initialPrompt,
  initialPromptNonce,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const bridge = useMemo(() => getDesktopBridge()?.workbench ?? null, []);

  const [loading, setLoading] = useState(Boolean(bridge));
  const [error, setError] = useState<string | null>(null);
  const [engines, setEngines] = useState<WorkbenchEngineInfo[]>([]);
  const [projects, setProjects] = useState<WorkbenchProject[]>([]);
  const [threads, setThreads] = useState<WorkbenchThread[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);

  const [prompt, setPrompt] = useState('');

  useEffect(() => {
    if (initialPrompt && initialPrompt.trim()) {
      setPrompt(initialPrompt);
    }
  }, [initialPrompt, initialPromptNonce]);
  const [composerEngine, setComposerEngine] = useState<WorkbenchEngineId>('codex');
  const [composerModel, setComposerModel] = useState<string>('');
  const [composerEffort, setComposerEffort] = useState<'' | WorkbenchEffort>('');
  const [composerMode, setComposerMode] = useState<WorkbenchPermissionMode>('acceptEdits');
  const [useWorktree, setUseWorktree] = useState(false);

  const [diffOpen, setDiffOpen] = useState(true);
  const [diffs, setDiffs] = useState<WorkbenchDiffFile[]>([]);
  const [diffLoading, setDiffLoading] = useState(false);
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null);
  const [commitMessage, setCommitMessage] = useState('');
  const [committing, setCommitting] = useState(false);

  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdInput, setCmdInput] = useState('');
  const [cmdRunning, setCmdRunning] = useState(false);

  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) ?? null,
    [threads, activeThreadId],
  );

  const activeEngineInfo = useMemo(
    () => engines.find((e) => e.id === composerEngine) ?? null,
    [engines, composerEngine],
  );

  const refreshDiffs = useCallback(
    async (threadId: string) => {
      if (!bridge) return;
      setDiffLoading(true);
      try {
        const list = (await bridge.getDiff(threadId)) as WorkbenchDiffFile[];
        const arr = Array.isArray(list) ? list : [];
        setDiffs(arr);
        setSelectedDiffPath((prev) => (prev && arr.some((f) => f.path === prev) ? prev : arr[0]?.path ?? null));
      } catch {
        setDiffs([]);
      } finally {
        setDiffLoading(false);
      }
    },
    [bridge],
  );

  const loadSnapshot = useCallback(async () => {
    if (!bridge) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const snap = (await bridge.getSnapshot()) as WorkbenchSnapshot;
      setEngines(Array.isArray(snap?.engines) ? snap.engines : []);
      setProjects(Array.isArray(snap?.projects) ? snap.projects : []);
      const list = Array.isArray(snap?.threads) ? snap.threads : [];
      setThreads(list);
      setActiveThreadId((prev) => (prev && list.some((t) => t.id === prev) ? prev : list[0]?.id ?? null));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [bridge]);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  useEffect(() => {
    if (!activeThread) return;
    setComposerEngine(activeThread.engine);
    setComposerModel(activeThread.model ?? '');
    setComposerEffort(activeThread.effort ?? '');
    setComposerMode(activeThread.permissionMode);
    void refreshDiffs(activeThread.id);
  }, [activeThread?.id, refreshDiffs]);

  useEffect(() => {
    if (!bridge) return;
    const unsub = bridge.onEvent((raw) => {
      const ev = raw as WorkbenchEvent;
      if (!ev?.threadId) return;
      setThreads((prev) =>
        prev.map((t) => {
          if (t.id !== ev.threadId) return t;
          if (ev.type === 'thread_updated' && ev.thread) {
            return { ...t, ...ev.thread };
          }
          if (ev.type === 'item_upsert' && ev.item) {
            const item = ev.item;
            const exists = t.items.some((i) => i.id === item.id);
            const items = exists ? t.items.map((i) => (i.id === item.id ? { ...i, ...item } : i)) : [...t.items, item];
            return { ...t, items };
          }
          if (ev.type === 'item_delta' && ev.itemId && ev.delta) {
            const exists = t.items.some((i) => i.id === ev.itemId);
            const items: WorkbenchItem[] = exists
              ? t.items.map((i) => (i.id === ev.itemId ? { ...i, text: i.text + ev.delta! } : i))
              : [
                  ...t.items,
                  {
                    id: ev.itemId,
                    kind: ev.itemId.startsWith('reason-') ? 'reasoning' : 'assistant',
                    text: ev.delta,
                    status: 'streaming',
                    createdAt: Date.now(),
                  },
                ];
            return { ...t, items };
          }
          if (ev.type === 'approval_requested' && ev.approval) {
            const exists = t.pendingApprovals.some((a) => a.id === ev.approval!.id);
            return {
              ...t,
              status: 'awaiting_approval',
              pendingApprovals: exists ? t.pendingApprovals : [...t.pendingApprovals, ev.approval],
            };
          }
          if (ev.type === 'approval_resolved' && ev.approvalId) {
            const pendingApprovals = t.pendingApprovals.filter((a) => a.id !== ev.approvalId);
            return {
              ...t,
              pendingApprovals,
              status: pendingApprovals.length === 0 && t.status === 'awaiting_approval' ? 'running' : t.status,
            };
          }
          if (ev.type === 'turn_completed' && ev.status) {
            return { ...t, status: ev.status, pendingApprovals: [] };
          }
          return t;
        }),
      );
      if (ev.type === 'turn_completed' && ev.threadId === activeThreadId) {
        void refreshDiffs(ev.threadId);
      }
    });
    return unsub;
  }, [bridge, activeThreadId, refreshDiffs]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' });
  }, [activeThread?.items.length]);

  const handlePickProject = async () => {
    if (!bridge) return;
    try {
      const proj = (await bridge.pickProject()) as WorkbenchProject | null;
      if (!proj) return;
      setProjects((prev) => [proj, ...prev.filter((p) => p.id !== proj.id && p.path !== proj.path)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateThread = async (projectId: string) => {
    if (!bridge) return;
    setError(null);
    try {
      const thread = (await bridge.createThread({
        projectId,
        engine: composerEngine,
        model: composerModel || undefined,
        effort: composerEffort || undefined,
        permissionMode: composerMode,
        useWorktree,
      })) as WorkbenchThread;
      setThreads((prev) => [thread, ...prev]);
      setActiveThreadId(thread.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteThread = async (threadId: string) => {
    if (!bridge) return;
    try {
      await bridge.deleteThread(threadId);
      setThreads((prev) => {
        const next = prev.filter((t) => t.id !== threadId);
        if (activeThreadId === threadId) setActiveThreadId(next[0]?.id ?? null);
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSend = async () => {
    if (!bridge || !activeThread || !prompt.trim()) return;
    const text = prompt.trim();
    setPrompt('');
    setError(null);
    try {
      await bridge.sendTurn({
        threadId: activeThread.id,
        prompt: text,
        engine: composerEngine,
        model: composerModel || undefined,
        effort: composerEffort || undefined,
        permissionMode: composerMode,
      });
    } catch (err) {
      setPrompt(text);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleInterrupt = async () => {
    if (!bridge || !activeThread) return;
    try {
      await bridge.interruptThread(activeThread.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleApproval = async (approvalId: string, decision: WorkbenchApprovalDecision) => {
    if (!bridge) return;
    try {
      await bridge.resolveApproval(approvalId, decision);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDiscard = async (filePath: string) => {
    if (!bridge || !activeThread) return;
    try {
      const next = (await bridge.discardFile(activeThread.id, filePath)) as WorkbenchDiffFile[];
      setDiffs(Array.isArray(next) ? next : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCommit = async () => {
    if (!bridge || !activeThread || !commitMessage.trim()) return;
    setCommitting(true);
    setError(null);
    try {
      await bridge.commit(activeThread.id, commitMessage.trim());
      setCommitMessage('');
      await refreshDiffs(activeThread.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCommitting(false);
    }
  };

  const handleRunCommand = async () => {
    if (!bridge || !activeThread || !cmdInput.trim()) return;
    const cmd = cmdInput.trim();
    setCmdInput('');
    setCmdRunning(true);
    try {
      await bridge.runCommand(activeThread.id, cmd);
      await loadSnapshot();
      await refreshDiffs(activeThread.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCmdRunning(false);
    }
  };

  if (!bridge) {
    return (
      <div
        data-testid="coding-workbench-desktop-only"
        className="flex flex-col items-center justify-center py-16 px-6 text-center rounded-[16px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-paper)]"
      >
        <div className="w-12 h-12 rounded-2xl bg-[var(--rok-bg-surface-2)] flex items-center justify-center mb-4">
          <Laptop className="w-6 h-6 text-[var(--rok-text-secondary)]" />
        </div>
        <h3 className="text-[15px] font-semibold text-[var(--rok-text-primary)] mb-1.5">
          {bi('编码工作台需在桌面端使用', 'Coding Workbench requires the desktop app', lang)}
        </h3>
        <p className="text-[12.5px] text-[var(--rok-text-muted)] max-w-md">
          {bi(
            '编码工作台直接驱动本机 Codex / Claude Code CLI、Git Worktree 与审批流。请在 RokBot 桌面端打开此页面。',
            'Coding Workbench drives your local Codex / Claude Code CLI, Git worktrees, and approval flows directly. Open it in the RokBot desktop app.',
            lang,
          )}
        </p>
      </div>
    );
  }

  const selectedDiff = diffs.find((f) => f.path === selectedDiffPath) ?? diffs[0] ?? null;
  const isRunning = activeThread?.status === 'running' || activeThread?.status === 'awaiting_approval';

  return (
    <div
      data-testid="coding-workbench-root"
      className="h-[calc(100vh-180px)] min-h-[520px] flex rounded-[14px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-paper)] overflow-hidden"
    >
      {/* Left Pane: Projects & Threads */}
      <aside className="w-56 shrink-0 border-r border-[var(--rok-border-subtle)] flex flex-col bg-[var(--rok-bg-card)]">
        <div className="p-2.5 border-b border-[var(--rok-border-subtle)] space-y-2">
          <button
            type="button"
            data-testid="workbench-add-project"
            onClick={handlePickProject}
            className="w-full h-8 px-2.5 rounded-[9px] bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer hover:opacity-90 transition"
          >
            <FolderPlus className="w-3.5 h-3.5" />
            <span>{bi('添加项目', 'Add Project', lang)}</span>
          </button>
          <label className="flex items-center gap-1.5 text-[11px] text-[var(--rok-text-muted)] cursor-pointer select-none px-0.5">
            <RokBotCheckbox
              checked={useWorktree}
              onChange={(checked) => setUseWorktree(checked)}
            />
            <span>{bi('新建时创建 Git Worktree', 'Use Git worktree', lang)}</span>
          </label>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-3">
          {loading ? (
            <div className="flex items-center justify-center py-8 text-[var(--rok-text-muted)]">
              <Loader2 className="w-4 h-4 animate-spin" />
            </div>
          ) : projects.length === 0 ? (
            <div className="text-[11.5px] text-[var(--rok-text-muted)] text-center py-8 px-2">
              {bi('点击上方「添加项目」选择本地仓库目录', 'Click "Add Project" to select a local repository', lang)}
            </div>
          ) : (
            projects.map((proj) => {
              const projThreads = threads.filter((t) => t.projectId === proj.id);
              return (
                <div key={proj.id} className="space-y-1">
                  <div className="flex items-center justify-between gap-1 px-1.5">
                    <div className="min-w-0">
                      <div className="text-[12px] font-semibold text-[var(--rok-text-primary)] truncate">
                        {proj.name}
                      </div>
                      {proj.branch && (
                        <div className="text-[10px] font-mono text-[var(--rok-text-muted)] flex items-center gap-0.5 truncate">
                          <GitBranch className="w-2.5 h-2.5 shrink-0" />
                          <span>{proj.branch}</span>
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      title={bi('新建编码线程', 'New thread', lang)}
                      data-testid={`workbench-new-thread-${proj.id}`}
                      onClick={() => handleCreateThread(proj.id)}
                      className="w-6 h-6 rounded-md flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)] cursor-pointer shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <div className="space-y-0.5">
                    {projThreads.map((t) => {
                      const active = t.id === activeThreadId;
                      return (
                        <div
                          key={t.id}
                          onClick={() => setActiveThreadId(t.id)}
                          data-testid={`workbench-thread-${t.id}`}
                          className={`group flex items-center gap-1.5 px-2 py-1.5 rounded-[8px] cursor-pointer text-[12px] transition ${
                            active
                              ? 'bg-[var(--rok-ripple)] text-[var(--rok-text-primary)] font-medium'
                              : 'text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]/70'
                          }`}
                        >
                          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${statusDotClass(t.status)}`} />
                          <span className="truncate flex-1">{t.title}</span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleDeleteThread(t.id);
                            }}
                            className="opacity-0 group-hover:opacity-100 text-[var(--rok-text-muted)] hover:text-red-500 cursor-pointer p-0.5"
                            title={bi('删除线程', 'Delete thread', lang)}
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="p-2 border-t border-[var(--rok-border-subtle)] space-y-1">
          {engines.map((eng) => (
            <div key={eng.id} className="flex items-center justify-between text-[10.5px] px-1">
              <span className="text-[var(--rok-text-secondary)]">{eng.name}</span>
              <span className={eng.available ? 'text-emerald-600 font-medium' : 'text-[var(--rok-text-muted)]'}>
                {eng.available ? bi('可用', 'Ready', lang) : bi('未安装', 'Missing', lang)}
              </span>
            </div>
          ))}
        </div>
      </aside>

      {/* Center Pane: Transcript & Composer */}
      <section className="flex-1 min-w-0 flex flex-col bg-[var(--rok-bg-paper)]">
        {activeThread ? (
          <>
            <header className="h-11 px-3 border-b border-[var(--rok-border-subtle)] flex items-center justify-between gap-2 shrink-0 bg-[var(--rok-bg-card)]">
              <div className="flex items-center gap-2 min-w-0">
                <span className={`w-2 h-2 rounded-full shrink-0 ${statusDotClass(activeThread.status)}`} />
                <span className="text-[13px] font-semibold truncate">{activeThread.title}</span>
                {activeThread.branch && (
                  <span className="text-[10.5px] font-mono px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] shrink-0">
                    {activeThread.branch}
                  </span>
                )}
                <span className="text-[10.5px] text-[var(--rok-text-muted)] shrink-0">
                  {statusLabel(activeThread.status, lang)}
                </span>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => setCmdOpen((v) => !v)}
                  className="h-7 px-2 rounded-[7px] text-[11px] font-medium border border-[var(--rok-border-subtle)] hover:bg-[var(--rok-bg-surface-2)] flex items-center gap-1 cursor-pointer"
                >
                  <Terminal className="w-3 h-3" />
                  <span>{bi('命令', 'Cmd', lang)}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDiffOpen((v) => !v);
                    if (!diffOpen) void refreshDiffs(activeThread.id);
                  }}
                  className="h-7 px-2 rounded-[7px] text-[11px] font-medium border border-[var(--rok-border-subtle)] hover:bg-[var(--rok-bg-surface-2)] flex items-center gap-1 cursor-pointer"
                >
                  <GitCommitHorizontal className="w-3 h-3" />
                  <span>Diff ({diffs.length})</span>
                </button>
              </div>
            </header>

            {error && (
              <div className="mx-3 mt-2 px-3 py-2 rounded-[9px] bg-red-500/10 border border-red-500/25 text-red-600 text-[12px] flex items-center justify-between gap-2">
                <span className="truncate">{error}</span>
                <button type="button" onClick={() => setError(null)} className="cursor-pointer shrink-0">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {cmdOpen && (
              <div className="px-3 py-2 border-b border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/60 flex items-center gap-2">
                <input
                  type="text"
                  value={cmdInput}
                  onChange={(e) => setCmdInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleRunCommand();
                  }}
                  placeholder={bi('在当前工作区执行单次命令…', 'Run a one-shot command in workspace…', lang)}
                  className="flex-1 h-7 px-2.5 rounded-[7px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[12px] font-mono outline-none"
                />
                <button
                  type="button"
                  disabled={cmdRunning || !cmdInput.trim()}
                  onClick={() => void handleRunCommand()}
                  className="h-7 px-2.5 rounded-[7px] bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11px] font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  {cmdRunning ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                  <span>{bi('运行', 'Run', lang)}</span>
                </button>
              </div>
            )}

            <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
              {activeThread.items.length === 0 ? (
                <div className="text-[12.5px] text-[var(--rok-text-muted)] text-center py-12">
                  {bi(
                    '在下方输入指令，驱动 Codex 或 Claude Code 开始编码。',
                    'Send a prompt below to start coding with Codex or Claude Code.',
                    lang,
                  )}
                </div>
              ) : (
                activeThread.items.map((item) => {
                  if (item.kind === 'user') {
                    return (
                      <div key={item.id} className="flex justify-end">
                        <div className="max-w-[82%] px-3.5 py-2 rounded-2xl bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[13px] whitespace-pre-wrap break-words">
                          {item.text}
                        </div>
                      </div>
                    );
                  }
                  if (item.kind === 'assistant') {
                    return (
                      <div key={item.id} className="max-w-[92%] text-[13px] leading-relaxed">
                        <MarkdownContent content={item.text} streaming={item.status === 'streaming'} />
                      </div>
                    );
                  }
                  if (item.kind === 'reasoning') {
                    return (
                      <details
                        key={item.id}
                        className="rounded-[10px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] px-3 py-2 text-[11.5px] text-[var(--rok-text-muted)]"
                      >
                        <summary className="cursor-pointer font-medium flex items-center gap-1">
                          <ChevronRight className="w-3 h-3" />
                          <span>{bi('思考过程', 'Reasoning', lang)}</span>
                        </summary>
                        <pre className="mt-1.5 whitespace-pre-wrap font-mono text-[11px]">{item.text}</pre>
                      </details>
                    );
                  }
                  if (item.kind === 'command') {
                    return (
                      <div
                        key={item.id}
                        className="rounded-[10px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] overflow-hidden"
                      >
                        <div className="px-2.5 py-1.5 bg-[var(--rok-bg-surface-2)]/70 flex items-center justify-between gap-2 text-[11px] font-mono">
                          <span className="truncate">{item.title || item.command}</span>
                          <span className="text-[10px] text-[var(--rok-text-muted)] shrink-0">
                            {item.exitCode !== undefined ? `exit ${item.exitCode}` : item.status}
                          </span>
                        </div>
                        {item.text && (
                          <pre className="p-2.5 text-[11px] font-mono whitespace-pre-wrap max-h-48 overflow-y-auto text-[var(--rok-text-secondary)]">
                            {item.text}
                          </pre>
                        )}
                      </div>
                    );
                  }
                  if (item.kind === 'file_change') {
                    return (
                      <div
                        key={item.id}
                        className="rounded-[10px] border border-emerald-500/25 bg-emerald-500/5 px-3 py-2 text-[11.5px]"
                      >
                        <div className="font-semibold text-emerald-700 dark:text-emerald-400">
                          {item.title || bi('文件变更', 'File changes', lang)}
                        </div>
                        <div className="font-mono text-[11px] text-[var(--rok-text-secondary)] mt-1 whitespace-pre-wrap">
                          {item.text}
                        </div>
                      </div>
                    );
                  }
                  if (item.kind === 'approval') {
                    const isPending = item.status === 'pending' && item.approvalId;
                    return (
                      <div
                        key={item.id}
                        data-testid={`workbench-approval-${item.approvalId ?? item.id}`}
                        className="rounded-[12px] border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 space-y-2"
                      >
                        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-amber-800 dark:text-amber-300">
                          <ShieldAlert className="w-4 h-4 shrink-0" />
                          <span>{item.title || bi('需要审批', 'Approval required', lang)}</span>
                        </div>
                        <pre className="text-[11px] font-mono whitespace-pre-wrap break-all text-[var(--rok-text-primary)] bg-[var(--rok-bg-card)]/70 rounded-[8px] p-2">
                          {item.text}
                        </pre>
                        {isPending ? (
                          <div className="flex items-center gap-2 flex-wrap">
                            <button
                              type="button"
                              data-testid={`workbench-approve-once-${item.approvalId}`}
                              onClick={() => void handleApproval(item.approvalId!, 'accept')}
                              className="h-7 px-2.5 rounded-[7px] bg-emerald-600 text-white text-[11.5px] font-semibold flex items-center gap-1 cursor-pointer"
                            >
                              <Check className="w-3 h-3" />
                              <span>{bi('允许一次', 'Allow once', lang)}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleApproval(item.approvalId!, 'acceptForSession')}
                              className="h-7 px-2.5 rounded-[7px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[11.5px] font-medium cursor-pointer"
                            >
                              {bi('本会话允许', 'Allow session', lang)}
                            </button>
                            <button
                              type="button"
                              data-testid={`workbench-decline-${item.approvalId}`}
                              onClick={() => void handleApproval(item.approvalId!, 'decline')}
                              className="h-7 px-2.5 rounded-[7px] bg-red-600/15 text-red-600 text-[11.5px] font-semibold cursor-pointer"
                            >
                              {bi('拒绝', 'Decline', lang)}
                            </button>
                          </div>
                        ) : (
                          <div className="text-[11px] text-[var(--rok-text-muted)]">
                            {item.approvalDecision === 'decline'
                              ? bi('已拒绝', 'Declined', lang)
                              : bi('已允许', 'Approved', lang)}
                          </div>
                        )}
                      </div>
                    );
                  }
                  return (
                    <div
                      key={item.id}
                      className="rounded-[10px] border border-red-500/30 bg-red-500/10 px-3 py-2 text-[12px] text-red-600"
                    >
                      {item.text}
                    </div>
                  );
                })
              )}
              <div ref={transcriptEndRef} />
            </div>

            {/* Composer */}
            <div className="p-2.5 border-t border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] space-y-2 shrink-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <RokBotSelect
                  size="pill"
                  ariaLabel="Engine"
                  value={composerEngine}
                  options={[
                    { value: 'codex', label: 'Codex' },
                    { value: 'claude', label: 'Claude Code' },
                    { value: 'agy', label: 'Antigravity (ACP)' },
                    { value: 'acp', label: 'ACP Agent' },
                  ]}
                  onChange={(val) => setComposerEngine(val as WorkbenchEngineId)}
                  className="rounded-[7px]"
                />
                <HostModelPicker
                  profiles={(activeEngineInfo?.models ?? []).map((m) => ({
                    id: m.id,
                    name: m.name || m.id,
                    providerId: composerEngine,
                    providerName:
                      composerEngine === 'codex'
                        ? 'Codex CLI'
                        : composerEngine === 'claude'
                          ? 'Claude Code'
                          : composerEngine === 'agy'
                            ? 'Antigravity (ACP)'
                            : 'ACP Agent',
                    model: m.id,
                    authType: 'none' as const,
                  }))}
                  value={composerModel}
                  allowInherit
                  canAddCustom
                  size="pill"
                  ariaLabel="Model"
                  title={bi('选择编码引擎模型', 'Select Coding Engine Model', lang)}
                  inheritLabel={bi('CLI 默认模型', 'Default model', lang)}
                  inheritDescription={bi('使用当前 CLI 默认模型配置', 'Use active CLI default model', lang)}
                  lang={lang}
                  onChange={(val) => setComposerModel(val)}
                  onSelectCustomModelId={(modelId) => setComposerModel(modelId)}
                  className="rounded-[7px] max-w-[180px]"
                />
                {composerEngine === 'codex' && (
                  <RokBotSelect
                    size="pill"
                    ariaLabel="Effort"
                    value={composerEffort}
                    options={EFFORT_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))}
                    onChange={(val) => setComposerEffort(val as '' | WorkbenchEffort)}
                    className="rounded-[7px]"
                  />
                )}
                <RokBotSelect
                  size="pill"
                  ariaLabel="Permission mode"
                  value={composerMode}
                  options={MODE_OPTIONS.map((opt) => ({ value: opt.value, label: bi(opt.zh, opt.en, lang) }))}
                  onChange={(val) => setComposerMode(val as WorkbenchPermissionMode)}
                  className="rounded-[7px]"
                />
              </div>
              <div className="flex items-end gap-2">
                <textarea
                  data-testid="workbench-composer-input"
                  rows={2}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      void handleSend();
                    }
                  }}
                  placeholder={bi(
                    '描述任务，⌘/Ctrl + Enter 发送…',
                    'Describe a coding task, ⌘/Ctrl + Enter to send…',
                    lang,
                  )}
                  className="flex-1 px-3 py-2 rounded-[10px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] text-[13px] outline-none resize-none"
                />
                {isRunning ? (
                  <button
                    type="button"
                    data-testid="workbench-stop-btn"
                    onClick={() => void handleInterrupt()}
                    className="h-9 px-3 rounded-[10px] bg-red-600 text-white text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    <Square className="w-3.5 h-3.5" />
                    <span>{bi('停止', 'Stop', lang)}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="workbench-send-btn"
                    disabled={!prompt.trim()}
                    onClick={() => void handleSend()}
                    className="h-9 px-3 rounded-[10px] bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-45"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>{bi('发送', 'Send', lang)}</span>
                  </button>
                )}
              </div>
            </div>
          </>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center text-center px-6 text-[var(--rok-text-muted)]">
            <Terminal className="w-8 h-8 mb-3 opacity-40" />
            <p className="text-[13px]">
              {bi('在左侧选择或新建一个编码线程', 'Select or create a coding thread on the left', lang)}
            </p>
          </div>
        )}
      </section>

      {/* Right Collapsible Diff Pane */}
      {diffOpen && activeThread && (
        <aside className="w-72 shrink-0 border-l border-[var(--rok-border-subtle)] flex flex-col bg-[var(--rok-bg-card)]">
          <div className="h-11 px-3 border-b border-[var(--rok-border-subtle)] flex items-center justify-between">
            <span className="text-[12px] font-semibold">
              {bi('变更文件', 'Changed Files', lang)} ({diffs.length})
            </span>
            <button
              type="button"
              onClick={() => void refreshDiffs(activeThread.id)}
              className="w-6 h-6 rounded flex items-center justify-center hover:bg-[var(--rok-bg-surface-2)] cursor-pointer"
              title={bi('刷新 Diff', 'Refresh diff', lang)}
            >
              <RefreshCw className={`w-3 h-3 ${diffLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
          <div className="max-h-40 overflow-y-auto border-b border-[var(--rok-border-subtle)] p-1.5 space-y-0.5">
            {diffs.length === 0 ? (
              <div className="text-[11px] text-[var(--rok-text-muted)] text-center py-4">
                {bi('暂无未提交变更', 'No uncommitted changes', lang)}
              </div>
            ) : (
              diffs.map((file) => (
                <div
                  key={file.path}
                  onClick={() => setSelectedDiffPath(file.path)}
                  className={`group flex items-center justify-between gap-1 px-2 py-1 rounded-[7px] text-[11px] font-mono cursor-pointer ${
                    selectedDiff?.path === file.path
                      ? 'bg-[var(--rok-ripple)] text-[var(--rok-text-primary)]'
                      : 'text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]'
                  }`}
                >
                  <span className="truncate flex-1">{file.path}</span>
                  <span className="text-[10px] shrink-0 text-emerald-600">+{file.additions}</span>
                  <span className="text-[10px] shrink-0 text-red-500">-{file.deletions}</span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDiscard(file.path);
                    }}
                    title={bi('放弃改动', 'Discard changes', lang)}
                    className="opacity-0 group-hover:opacity-100 text-[var(--rok-text-muted)] hover:text-red-500 cursor-pointer"
                  >
                    <Undo2 className="w-3 h-3" />
                  </button>
                </div>
              ))
            )}
          </div>
          <div className="flex-1 overflow-auto p-2 bg-[var(--rok-bg-paper)] font-mono text-[10.5px] leading-relaxed">
            {selectedDiff ? (
              selectedDiff.patch.split(/\r?\n/).map((line, i) => {
                const cls = line.startsWith('+') && !line.startsWith('+++')
                  ? 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-300'
                  : line.startsWith('-') && !line.startsWith('---')
                    ? 'bg-red-500/15 text-red-800 dark:text-red-300'
                    : 'text-[var(--rok-text-secondary)]';
                return (
                  <div key={i} className={`px-1 whitespace-pre-wrap break-all ${cls}`}>
                    {line || ' '}
                  </div>
                );
              })
            ) : (
              <div className="text-[11px] text-[var(--rok-text-muted)] text-center py-6">
                {bi('选择文件查看补丁', 'Select a file to inspect patch', lang)}
              </div>
            )}
          </div>
          <div className="p-2 border-t border-[var(--rok-border-subtle)] space-y-1.5">
            <input
              type="text"
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              placeholder={bi('提交信息…', 'Commit message…', lang)}
              className="w-full h-7 px-2 rounded-[7px] bg-[var(--rok-bg-paper)] border border-[var(--rok-border-subtle)] text-[11.5px] outline-none"
            />
            <button
              type="button"
              disabled={committing || !commitMessage.trim() || diffs.length === 0}
              onClick={() => void handleCommit()}
              className="w-full h-7 rounded-[7px] bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold cursor-pointer disabled:opacity-45"
            >
              {committing ? bi('提交中…', 'Committing…', lang) : bi('提交变更', 'Commit Changes', lang)}
            </button>
          </div>
        </aside>
      )}
    </div>
  );
};
