import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertOctagon,
  ArrowLeftRight,
  Bell,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FolderDown,
  Forward,
  Layers,
  ListTree,
  Loader2,
  Monitor,
  MoreHorizontal,
  PanelRight,
  PanelRightClose,
  Pause,
  Phone,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  SquareCheck,
  Trash2,
  Volume2,
  WifiOff,
  X,
} from 'lucide-react';
import type { ToolCallTranscriptEntry, ToolResultTranscriptEntry } from '@rokbot/protocol';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi } from '@/lib/i18n';
import { requestComposerFocus } from '@/lib/desktop-focus';
import { extractEntryAttachments } from '@/lib/entry-attachments';
import {
  clearChatFindHighlights,
  collectChatFindMatches,
  setChatFindActiveHighlight,
  setChatFindMatchHighlights,
  type CssHighlightMatch,
} from '@/lib/css-highlight';
import { extractDroppedFiles, hasDraggedFiles, isFileDropHandled } from '@/lib/file-drop';
import { useTtsStore } from '@/lib/tts-player';
import { generateNonce, useChatStore } from '@/stores/chat-store';
import { useOutboxStore } from '@/stores/outbox-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { isRealtimeSyncActive, startRealtimeSync } from '@/stores/sse-coordinator';
import { useUiStore, type LightboxImageItem, type RightPanelTab } from '@/stores/ui-store';
import { api, type SearchConversationItem } from '@/transport/api-client';
import { getDesktopBridge, isMacDesktopFrameless, isWindowsDesktopOverlay } from '@/transport/desktop-bridge';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import { Modal } from '@/components/common/Modal';
import { PluginSlotRenderer } from '@/components/plugins/PluginSlotRenderer';
import { AgentExchangeDrawer } from './AgentExchangeDrawer';
import { ChatFindBar } from './ChatFindBar';
import { selectBotCuaTask, useLongRunningCuaTask } from '@/lib/cua-visibility';
import { Composer } from './Composer';
import { downloadImagesAsZip, downloadImagesDirectly } from './LightboxModal';
import { ToolDetailDrawer, RunInspectorDrawer, type RunInspectorStep } from './ToolDetailDrawer';
import { TranscriptList } from './TranscriptList';
import { TaskCapsule } from './TaskCapsule';
import {
  HiddenCallButton,
  VoiceCallFeedbackSheet,
  VoiceCallHostContext,
  VoiceCallOverlay,
} from './VoiceCallOverlay';

const EMPTY_ENTRIES: never[] = [];
const MAX_KEEP_ALIVE_CHATS = 6;

export function computeActiveBackgroundTaskCount(agent: {
  isRunning?: boolean;
  isComposingMessage?: boolean;
  activeBackgroundTasks?: unknown;
  activeProgress?: unknown;
}): number {
  const isRunning = Boolean(agent.isRunning || agent.isComposingMessage);
  const ap =
    agent.activeProgress && typeof agent.activeProgress === 'object'
      ? (agent.activeProgress as Record<string, unknown>)
      : null;
  const toCount = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  const explicitRunning = Math.max(
    toCount(agent.activeBackgroundTasks),
    toCount(ap?.activeBackgroundTasks),
    toCount(ap?.runningWorkers),
    toCount(ap?.runningJobs),
  );
  const pendingApprovals = toCount(ap?.pendingApprovals);
  const planStatus = typeof ap?.planStatus === 'string' ? ap.planStatus : '';
  const goalStatus = typeof ap?.goalStatus === 'string' ? ap.goalStatus : '';
  const hasLiveStep = Boolean(isRunning && ap?.liveStep && typeof ap.liveStep === 'object');
  const needsAttention =
    pendingApprovals > 0 || planStatus === 'awaiting_approval' || goalStatus === 'blocked';
  const hasActiveGoal = goalStatus === 'active';
  const open = toCount(ap?.open);
  const blocked = toCount(ap?.blocked);
  const total = toCount(ap?.total);
  const done = toCount(ap?.done);
  const openTracked = Math.max(open + blocked, total > done ? total - done : 0);

  if (needsAttention) {
    return Math.max(1, pendingApprovals, explicitRunning);
  }
  if (explicitRunning > 0) {
    return Math.max(explicitRunning, isRunning ? openTracked : 0);
  }
  if (hasActiveGoal) {
    return Math.max(1, openTracked);
  }
  if (hasLiveStep) {
    return Math.max(1, openTracked);
  }
  if (isRunning && openTracked > 0) {
    return openTracked;
  }
  return 0;
}

const ChatPaneInner: React.FC<{ isCompact?: boolean }> = ({ isCompact = false }) => {
  const lang = useSessionStore((s) => s.lang);
  const connectionState = useSessionStore((s) => s.connectionState);
  const isInitialConnecting = useSessionStore((s) => s.isInitialConnecting);
  const refreshHostContext = useSessionStore((s) => s.refreshHostContext);
  const voiceCallNudge = useSessionStore((s) => s.voiceCallNudge);
  const dismissVoiceCallNudge = useSessionStore((s) => s.dismissVoiceCallNudge);
  const agents = useRosterStore((s) => s.agents);
  const selectedAgentId = useRosterStore((s) => s.selectedAgentId);
  const selectAgent = useRosterStore((s) => s.selectAgent);
  const loadAgents = useRosterStore((s) => s.loadAgents);

  const openChat = useChatStore((s) => s.openChat);
  const refreshTail = useChatStore((s) => s.refreshTail);
  const startFresh = useChatStore((s) => s.startFresh);
  const hasEntries = useChatStore((s) =>
    Boolean(selectedAgentId && (s.entriesByAgent[selectedAgentId]?.length ?? 0) > 0),
  );
  const multiSelectMode = useChatStore((s) => s.multiSelectMode);
  const selectedEntryIds = useChatStore((s) => s.selectedEntryIds);
  const enterMultiSelect = useChatStore((s) => s.enterMultiSelect);
  const exitMultiSelect = useChatStore((s) => s.exitMultiSelect);
  const selectAllDeletable = useChatStore((s) => s.selectAllDeletable);
  const deleteSelected = useChatStore((s) => s.deleteSelected);

  const ttsStatus = useTtsStore((s) => s.status);
  const ttsPreview = useTtsStore((s) => s.preview);
  const toggleTtsPause = useTtsStore((s) => s.togglePause);
  const stopTts = useTtsStore((s) => s.stop);

  const mobileView = useUiStore((s) => s.mobileView);
  const setMobileView = useUiStore((s) => s.setMobileView);
  const rightPanelOpen = useUiStore((s) => s.rightPanelOpen);
  const toggleRightPanel = useUiStore((s) => s.toggleRightPanel);
  const setRightPanelTab = useUiStore((s) => s.setRightPanelTab);
  const setPendingJumpEntryId = useUiStore((s) => s.setPendingJumpEntryId);
  const voiceCallAgentId = useUiStore((s) => s.voiceCallAgentId);
  const voiceCallPhase = useUiStore((s) => s.voiceCallPhase);
  const setVoiceCallAgentId = useUiStore((s) => s.setVoiceCallAgentId);
  const setVoiceCallMeta = useUiStore((s) => s.setVoiceCallMeta);
  const hostedInWorkspace = useContext(VoiceCallHostContext);
  const openComputerModal = useUiStore((s) => s.openComputerModal);
  const agentExchangeTarget = useUiStore((s) => s.agentExchangeTarget);
  const closeAgentExchange = useUiStore((s) => s.closeAgentExchange);
  const cuaStatus = useUiStore((s) => s.cuaStatus);
  const cuaIndicatorEnabled = useUiStore((s) => s.cuaIndicatorEnabled);
  const setCuaStatus = useUiStore((s) => s.setCuaStatus);
  const pushToast = useUiStore((s) => s.pushToast);

  const [menuOpen, setMenuOpen] = useState(false);
  const [capsuleOpen, setCapsuleOpen] = useState(false);
  const menuContainerRef = useRef<HTMLDivElement>(null);
  const capsuleContainerRef = useRef<HTMLDivElement>(null);
  const [dragDropActive, setDragDropActive] = useState(false);
  const dragDepthRef = useRef(0);
  const resetDragDrop = useCallback(() => {
    dragDepthRef.current = 0;
    setDragDropActive(false);
  }, []);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [confirmFreshOpen, setConfirmFreshOpen] = useState(false);
  const [carrySummaryChecked, setCarrySummaryChecked] = useState(false);
  const [confirmHardDeleteStep, setConfirmHardDeleteStep] = useState(false);
  const handleConfirmStartFresh = useCallback(
    (targetAgentId: string, opts: { carrySummary?: boolean; hardDelete?: boolean }) => {
      setConfirmFreshOpen(false);
      setCarrySummaryChecked(false);
      setConfirmHardDeleteStep(false);
      void startFresh(targetAgentId, opts).catch((err) => {
        pushToast(
          err instanceof Error
            ? err.message
            : bi('开启新话题失败', 'Failed to start new topic', lang),
          'danger',
        );
      });
    },
    [lang, pushToast, startFresh],
  );
  const [forwardModalOpen, setForwardModalOpen] = useState(false);
  const [forwardingBusy, setForwardingBusy] = useState(false);
  const [retryingConnection, setRetryingConnection] = useState(false);
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
  );
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findHits, setFindHits] = useState<SearchConversationItem[]>([]);
  const [findIndex, setFindIndex] = useState(0);
  const [findLoading, setFindLoading] = useState(false);
  const [findError, setFindError] = useState<string | null>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const chatPaneRootRef = useRef<HTMLElement>(null);
  const [drawerTool, setDrawerTool] = useState<{
    call: ToolCallTranscriptEntry;
    result?: ToolResultTranscriptEntry;
  } | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [toolSteps, setToolSteps] = useState<RunInspectorStep[]>([]);
  const findEntriesCount = useChatStore((s) =>
    findOpen && selectedAgentId ? (s.entriesByAgent[selectedAgentId]?.length ?? 0) : 0,
  );
  const menuEntries = useChatStore((s) =>
    menuOpen && selectedAgentId ? (s.entriesByAgent[selectedAgentId] ?? EMPTY_ENTRIES) : EMPTY_ENTRIES,
  );
  const inspectorEntries = useChatStore((s) =>
    inspectorOpen && selectedAgentId
      ? (s.entriesByAgent[selectedAgentId] ?? EMPTY_ENTRIES)
      : EMPTY_ENTRIES,
  );

  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const agent = useMemo(
    () => (selectedAgentId ? agentById.get(selectedAgentId) ?? null : null),
    [agentById, selectedAgentId],
  );
  const [keepAliveIds, setKeepAliveIds] = useState<string[]>(() =>
    selectedAgentId ? [selectedAgentId] : [],
  );
  const lruOrderRef = useRef<string[]>(selectedAgentId ? [selectedAgentId] : []);

  const maxKeepAlive = isCompact ? 2 : MAX_KEEP_ALIVE_CHATS;
  // Stable insertion-ordered keep-alive list so DOM nodes never move (moving resets scrollTop).
  useEffect(() => {
    if (!agent) return;
    const validSet = new Set(agents.map((a) => a.id));
    lruOrderRef.current = [
      agent.id,
      ...lruOrderRef.current.filter((id) => id !== agent.id && validSet.has(id)),
    ];
    setKeepAliveIds((prev) => {
      const next = prev.filter((id) => validSet.has(id));
      if (!next.includes(agent.id)) {
        next.push(agent.id);
      }
      while (next.length > maxKeepAlive) {
        let evictIdx = -1;
        let oldestRank = -1;
        for (let i = 0; i < next.length; i += 1) {
          const candidate = next[i]!;
          if (candidate === agent.id) continue;
          const rank = lruOrderRef.current.indexOf(candidate);
          const effectiveRank = rank === -1 ? Number.MAX_SAFE_INTEGER : rank;
          if (effectiveRank > oldestRank) {
            oldestRank = effectiveRank;
            evictIdx = i;
          }
        }
        if (evictIdx < 0) break;
        next.splice(evictIdx, 1);
      }
      if (next.length === prev.length && next.every((id, i) => id === prev[i])) {
        return prev;
      }
      return next;
    });
  }, [agent, agents, maxKeepAlive]);

  const mountedChatIds = useMemo(() => {
    const validSet = new Set(agents.map((a) => a.id));
    const list = keepAliveIds.filter((id) => validSet.has(id));
    if (agent && !list.includes(agent.id)) {
      list.push(agent.id);
    }
    return list;
  }, [agent, agents, keepAliveIds]);
  const activeExchange =
    agentExchangeTarget && agent && agentExchangeTarget.agentId === agent.id
      ? agentExchangeTarget
      : null;
  const exchangePeerAgent = useMemo(
    () =>
      activeExchange
        ? agents.find(
            (a) =>
              a.id === activeExchange.peerAgentId ||
              a.name === activeExchange.peerName,
          ) ?? null
        : null,
    [agents, activeExchange],
  );

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    if (!menuOpen && !capsuleOpen && !confirmDeleteOpen && !confirmFreshOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuOpen && menuContainerRef.current && !menuContainerRef.current.contains(target)) {
        setMenuOpen(false);
      }
      if (capsuleOpen && capsuleContainerRef.current && !capsuleContainerRef.current.contains(target)) {
        setCapsuleOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (confirmDeleteOpen) {
        e.stopPropagation();
        setConfirmDeleteOpen(false);
        return;
      }
      if (confirmFreshOpen) {
        e.stopPropagation();
        setConfirmFreshOpen(false);
        setCarrySummaryChecked(false);
        setConfirmHardDeleteStep(false);
        return;
      }
      if (menuOpen) {
        e.stopPropagation();
        setMenuOpen(false);
      }
      if (capsuleOpen) {
        e.stopPropagation();
        setCapsuleOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen, capsuleOpen, confirmDeleteOpen, confirmFreshOpen]);

  useEffect(() => {
    if (selectedAgentId) {
      void openChat(selectedAgentId);
    }
    setFindOpen(false);
    setFindQuery('');
    setFindHits([]);
    setFindIndex(0);
    setFindError(null);
    closeAgentExchange();
  }, [selectedAgentId, openChat, closeAgentExchange]);

  const openFindBar = useCallback(() => {
    setFindOpen(true);
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }, []);

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    setFindQuery('');
    setFindHits([]);
    setFindIndex(0);
    setFindError(null);
    requestComposerFocus();
  }, []);

  const openDetailTab = useCallback(
    (tab: RightPanelTab) => {
      setRightPanelTab(tab);
      if (isCompact) setMobileView('detail');
    },
    [isCompact, setMobileView, setRightPanelTab],
  );

  // Cmd/Ctrl+F shortcut opens inline in-chat find bar when chat pane is active
  useEffect(() => {
    if (!agent) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f' && !e.shiftKey && !e.altKey) {
        const ui = useUiStore.getState();
        if (
          ui.settingsOpen ||
          ui.connectorsOpen ||
          ui.searchOpen ||
          ui.newBotOpen ||
          ui.newGroupOpen ||
          ui.computerModal
        ) {
          return;
        }
        e.preventDefault();
        openFindBar();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [agent, openFindBar]);

  // Debounced server searchConversation(agentId, query) with local fallback if offline
  const activeSearchAgentId = agent?.id ?? null;
  useEffect(() => {
    if (!findOpen || !activeSearchAgentId) return;
    const trimmed = findQuery.trim();
    if (!trimmed) {
      setFindHits([]);
      setFindIndex(0);
      setFindLoading(false);
      setFindError(null);
      return;
    }

    let cancelled = false;
    setFindLoading(true);
    setFindError(null);
    const timer = setTimeout(() => {
      void api
        .searchConversation(activeSearchAgentId, trimmed)
        .then((res) => {
          if (cancelled) return;
          const items = Array.isArray(res?.items) ? res.items : [];
          setFindHits(items);
          setFindIndex(0);
          setFindLoading(false);
          if (items[0]?.entryId) {
            setPendingJumpEntryId(items[0].entryId);
          }
        })
        .catch((err) => {
          if (cancelled) return;
          // Local fallback across loaded entries if host RPC is unreachable
          const lower = trimmed.toLowerCase();
          const localHits: SearchConversationItem[] = [];
          const currentEntries =
            useChatStore.getState().entriesByAgent[activeSearchAgentId] ?? EMPTY_ENTRIES;
          for (const e of currentEntries) {
            if (!e.id) continue;
            const raw = e as {
              content?: string;
              text?: string;
              message?: { content?: string; text?: string; caption?: string };
            };
            const body =
              raw.content ?? raw.text ?? raw.message?.content ?? raw.message?.text ?? raw.message?.caption ?? '';
            if (body && body.toLowerCase().includes(lower)) {
              localHits.push({
                entryId: e.id,
                snippet: body.slice(0, 120),
                timestampMs: e.timestampMs ?? 0,
              });
            }
          }
          setFindHits(localHits);
          setFindIndex(0);
          setFindLoading(false);
          if (localHits[0]?.entryId) {
            setPendingJumpEntryId(localHits[0].entryId);
          } else {
            setFindError(err instanceof Error ? err.message : bi('搜索失败', 'Search failed', lang));
          }
        });
    }, 180);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [findOpen, findQuery, activeSearchAgentId, lang, setPendingJumpEntryId]);

  const findMatchesRef = useRef<CssHighlightMatch[]>([]);

  useEffect(() => {
    if (!findOpen || !findQuery.trim()) {
      findMatchesRef.current = [];
      clearChatFindHighlights();
      return;
    }
    const activeKeepalivePane = chatPaneRootRef.current?.querySelector(
      '[data-keepalive-active="true"]',
    ) as HTMLElement | null;
    const activeTranscriptEl =
      ((activeKeepalivePane ?? chatPaneRootRef.current)?.querySelector(
        '[data-testid="transcript-list"]',
      ) as HTMLElement | null) ??
      activeKeepalivePane ??
      chatPaneRootRef.current;
    const matches = collectChatFindMatches(activeTranscriptEl, findQuery);
    findMatchesRef.current = matches;
    setChatFindMatchHighlights(matches);
    return () => {
      findMatchesRef.current = [];
      clearChatFindHighlights();
    };
  }, [findOpen, findQuery, findEntriesCount, agent?.id]);

  useEffect(() => {
    if (!findOpen || !findQuery.trim()) return;
    setChatFindActiveHighlight(findMatchesRef.current, findIndex);
  }, [findOpen, findQuery, findIndex, findEntriesCount, agent?.id]);

  const stepFind = useCallback(
    (delta: number) => {
      if (findHits.length === 0) return;
      const next = (findIndex + delta + findHits.length) % findHits.length;
      setFindIndex(next);
      const hit = findHits[next];
      if (hit?.entryId) {
        setPendingJumpEntryId(hit.entryId);
      }
    },
    [findHits, findIndex, setPendingJumpEntryId],
  );

  const buildSelectedPlainText = useCallback((): string => {
    const selectedSet = new Set(selectedEntryIds);
    const currentEntries = agent?.id
      ? (useChatStore.getState().entriesByAgent[agent.id] ?? EMPTY_ENTRIES)
      : EMPTY_ENTRIES;
    const picked = currentEntries.filter((e) => e.id && selectedSet.has(e.id));
    const lines: string[] = [];
    for (const e of picked) {
      const rec = e as {
        role?: string;
        content?: string;
        text?: string;
        author?: { id?: string; name?: string };
        authorId?: string;
        senderId?: string;
        senderName?: string;
        message?: { content?: string; text?: string; caption?: string };
      };
      const body =
        (rec.content ?? rec.text ?? rec.message?.content ?? rec.message?.text ?? rec.message?.caption ?? '').trim();
      if (!body) continue;
      if (picked.length === 1) {
        lines.push(body);
      } else {
        const authorId = rec.author?.id || rec.authorId || rec.senderId;
        const liveAuthorName = authorId
          ? agents.find((a) => a.id === authorId)?.name
          : undefined;
        const speaker =
          rec.role === 'user'
            ? bi('你', 'You', lang)
            : liveAuthorName || rec.author?.name || rec.senderName || agent?.name || 'Bot';
        lines.push(`${speaker}: ${body}`);
      }
    }
    return lines.join('\n\n');
  }, [agent?.id, agent?.name, agents, lang, selectedEntryIds]);

  const handleCopySelected = useCallback(async () => {
    const text = buildSelectedPlainText();
    if (!text) return;
    try {
      await copyTextToClipboard(text);
      pushToast(
        bi(`已复制 ${selectedEntryIds.length} 条消息`, `Copied ${selectedEntryIds.length} messages`, lang),
        'success',
      );
      exitMultiSelect();
    } catch {
      pushToast(bi('复制失败', 'Copy failed', lang), 'danger');
    }
  }, [buildSelectedPlainText, exitMultiSelect, lang, pushToast, selectedEntryIds.length]);

  const handleForwardToTarget = useCallback(
    async (targetAgentId: string) => {
      const text = buildSelectedPlainText();
      if (!text || forwardingBusy) return;
      setForwardingBusy(true);
      try {
        await api.sendPrompt({
          agentId: targetAgentId,
          clientNonce: generateNonce(),
          prompt: text,
        });
        const targetName = agents.find((a) => a.id === targetAgentId)?.name || targetAgentId;
        pushToast(
          bi(`已转发给 ${targetName}`, `Forwarded to ${targetName}`, lang),
          'success',
        );
        setForwardModalOpen(false);
        exitMultiSelect();
      } catch (err) {
        pushToast(err instanceof Error ? err.message : bi('转发失败', 'Forward failed', lang), 'danger');
      } finally {
        setForwardingBusy(false);
      }
    },
    [agents, buildSelectedPlainText, exitMultiSelect, forwardingBusy, lang, pushToast],
  );

  const handleRetryConnection = useCallback(async () => {
    if (retryingConnection) return;
    setRetryingConnection(true);
    try {
      startRealtimeSync({ isReconnect: true });
      await Promise.all([
        refreshHostContext().catch(() => undefined),
        loadAgents().catch(() => undefined),
        agent ? refreshTail(agent.id).catch(() => undefined) : Promise.resolve(),
        useOutboxStore.getState().retryAllOnReconnect().catch(() => undefined),
      ]);
    } finally {
      setRetryingConnection(false);
    }
  }, [agent, loadAgents, refreshHostContext, refreshTail, retryingConnection]);

  const showConnectionBanner =
    !isOnline ||
    (connectionState === 'connecting' && !isInitialConnecting) ||
    (isRealtimeSyncActive() && connectionState === 'closed');

  const chatImages = useMemo(() => {
    if (!menuOpen) return [] as LightboxImageItem[];
    const imgs: LightboxImageItem[] = [];
    for (const e of menuEntries) {
      for (const [attIdx, att] of extractEntryAttachments(e).entries()) {
        if (att.kind === 'image') {
          imgs.push({
            id: `${e.id ?? 'img'}-${attIdx}-${att.name}`,
            name: att.name,
            path: att.path,
            src: att.url ? api.transport.assetUrl(att.url) : '',
          });
        }
      }
    }
    return imgs;
  }, [menuEntries, menuOpen]);

  const handleOpenToolDrawer = useCallback(
    (call: ToolCallTranscriptEntry, result?: ToolResultTranscriptEntry) => {
      setDrawerTool({ call, result });
    },
    [],
  );

  const quickActionHandlersRef = useRef<Map<string, (text: string) => void>>(new Map());
  const getQuickActionHandler = useCallback((targetAgentId: string) => {
    let fn = quickActionHandlersRef.current.get(targetAgentId);
    if (!fn) {
      fn = (text: string) => {
        void api.sendPrompt({
          agentId: targetAgentId,
          clientNonce: generateNonce(),
          prompt: text,
        });
      };
      quickActionHandlersRef.current.set(targetAgentId, fn);
    }
    return fn;
  }, []);

  const handleOpenDetailOrComputerTab = useCallback(
    (tab: RightPanelTab) => {
      const currentId = useRosterStore.getState().selectedAgentId;
      if (tab === 'computer' && currentId) {
        openComputerModal(currentId, { initialInteractive: true });
      } else {
        openDetailTab(tab);
      }
    },
    [openComputerModal, openDetailTab],
  );

  const activeBackgroundTasks = agent ? computeActiveBackgroundTaskCount(agent) : 0;
  const botCuaTask = useChatStore((s) => {
    if (!cuaIndicatorEnabled || !agent?.id) return null;
    return selectBotCuaTask({
      status: cuaStatus,
      agentId: agent.id,
      entries: s.entriesByAgent[agent.id] ?? EMPTY_ENTRIES,
    });
  });
  const visibleBotCuaTask = useLongRunningCuaTask(cuaIndicatorEnabled ? botCuaTask : null);

  useEffect(() => {
    if (activeBackgroundTasks === 0 && capsuleOpen) {
      setCapsuleOpen(false);
    }
  }, [activeBackgroundTasks, capsuleOpen]);

  useEffect(() => {
    resetDragDrop();
  }, [agent?.id, multiSelectMode, resetDragDrop]);

  useEffect(() => {
    if (!dragDropActive) return;
    const onWindowDrop = () => resetDragDrop();
    const onWindowDragEnd = () => resetDragDrop();
    const onWindowBlur = () => resetDragDrop();
    const onWindowKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') resetDragDrop();
    };
    const onVisibilityChange = () => {
      if (document.hidden) resetDragDrop();
    };
    const onDocumentDragLeave = (ev: DragEvent) => {
      if (ev.relatedTarget !== null) return;
      if (
        ev.clientX <= 0 ||
        ev.clientY <= 0 ||
        ev.clientX >= window.innerWidth ||
        ev.clientY >= window.innerHeight
      ) {
        resetDragDrop();
      }
    };
    window.addEventListener('drop', onWindowDrop, true);
    window.addEventListener('dragend', onWindowDragEnd, true);
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('keydown', onWindowKeyDown);
    document.addEventListener('visibilitychange', onVisibilityChange);
    document.addEventListener('dragleave', onDocumentDragLeave);
    return () => {
      window.removeEventListener('drop', onWindowDrop, true);
      window.removeEventListener('dragend', onWindowDragEnd, true);
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('keydown', onWindowKeyDown);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('dragleave', onDocumentDragLeave);
    };
  }, [dragDropActive, resetDragDrop]);

  if (!agent) {
    return (
      <div
        data-testid="chat-empty-pane"
        className="relative flex-1 flex flex-col items-center justify-center text-center p-8 bg-[var(--rok-bg-paper)] text-[var(--rok-text-muted)]"
      >
        {getDesktopBridge() && (
          <div
            data-testid="chat-empty-titlebar-drag"
            className="rok-titlebar-drag pointer-events-auto absolute top-0 inset-x-0 h-[48px]"
          />
        )}
        <p className="text-[16px] font-medium">
          {bi('从左侧选择一个 Bot 开始对话', 'Select a Bot from the sidebar to start chatting', lang)}
        </p>
      </div>
    );
  }

  const isRunning = agent.isRunning || agent.isComposingMessage;
  const hasActiveVoiceCall = voiceCallAgentId === agent.id;
  const isDesktop = Boolean(getDesktopBridge());
  const members = agent.isGroup
    ? agents.filter((a) => (agent.memberIds ?? []).includes(a.id))
    : [];

  return (
    <section
      ref={chatPaneRootRef}
      data-testid="chat-pane"
      onDragEnter={(e) => {
        if (!multiSelectMode && hasDraggedFiles(e.dataTransfer)) {
          e.preventDefault();
          dragDepthRef.current += 1;
          setDragDropActive(true);
        }
      }}
      onDragOver={(e) => {
        if (!multiSelectMode && hasDraggedFiles(e.dataTransfer)) {
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
          if (!dragDropActive) setDragDropActive(true);
        }
      }}
      onDragLeave={(e) => {
        if (!dragDropActive && dragDepthRef.current === 0) return;
        const related = e.relatedTarget as Node | null;
        if (related && !e.currentTarget.contains(related)) {
          resetDragDrop();
          return;
        }
        if (related === null) {
          const rect = e.currentTarget.getBoundingClientRect();
          if (
            rect.width > 0 &&
            rect.height > 0 &&
            (e.clientX <= rect.left ||
              e.clientX >= rect.right ||
              e.clientY <= rect.top ||
              e.clientY >= rect.bottom)
          ) {
            resetDragDrop();
            return;
          }
        }
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragDropActive(false);
      }}
      onDrop={(e) => {
        resetDragDrop();
        if (multiSelectMode || isFileDropHandled(e.nativeEvent)) return;
        const files = extractDroppedFiles(e.dataTransfer);
        if (files.length > 0) {
          e.preventDefault();
          window.dispatchEvent(
            new CustomEvent('rokbot:composer-drop-files', {
              detail: { agentId: agent.id, files },
            }),
          );
        }
      }}
      className="flex-1 min-w-0 h-full flex flex-col bg-[var(--rok-bg-paper)] relative"
    >
      {dragDropActive && (
        <div
          data-testid="chat-drop-overlay"
          className="absolute inset-0 z-40 bg-[var(--rok-bg-paper)]/85 backdrop-blur-xs border-2 border-dashed border-[var(--rok-blue-accent)] rounded-[18px] m-2 flex flex-col items-center justify-center gap-2 pointer-events-none"
        >
          <FolderDown className="w-9 h-9 text-[var(--rok-blue-accent)]" />
          <div className="text-[15px] font-semibold text-[var(--rok-text-primary)]">
            {bi('松开即可添加图片、视频、音频或文件', 'Drop files, images, video, or audio to attach', lang)}
          </div>
        </div>
      )}
      {/* Top header */}
      {multiSelectMode ? (
        <div
          data-testid="chat-multiselect-bar"
          className={`rok-titlebar-no-drag h-14 pr-4 border-b border-[var(--rok-border)] bg-[var(--rok-bg-header)] flex items-center justify-between gap-2 ${
            isCompact && isMacDesktopFrameless() ? 'pl-[78px]' : 'pl-4'
          }`}
        >
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={exitMultiSelect}
              aria-label={bi('退出多选', 'Cancel selection', lang)}
              className="rok-circle-btn !w-9 !h-9"
            >
              <X className="w-4 h-4" />
            </button>
            <span className="text-[15px] font-semibold">
              {bi(`已选 ${selectedEntryIds.length} 条`, `${selectedEntryIds.length} selected`, lang)}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="multiselect-select-all-btn"
              onClick={() => selectAllDeletable(agent.id)}
              className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] text-[13px] font-medium cursor-pointer"
            >
              {bi('全选', 'Select all', lang)}
            </button>
            <button
              type="button"
              data-testid="multiselect-delete-btn"
              disabled={selectedEntryIds.length === 0}
              onClick={() => setConfirmDeleteOpen(true)}
              className="h-8 px-3 rounded-full bg-[var(--rok-danger)] text-white text-[13px] font-semibold flex items-center gap-1 disabled:opacity-40 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>{bi('删除', 'Delete', lang)}</span>
            </button>
          </div>
        </div>
      ) : (
        <header
          data-testid="chat-header"
          className={`group/header absolute top-0 inset-x-0 h-[48px] ${
            isCompact && isMacDesktopFrameless() ? 'pl-[78px]' : 'pl-3.5'
          } grid grid-cols-[1fr_auto_1fr] items-center gap-2 z-[28] ${
            isDesktop ? 'rok-titlebar-drag pointer-events-auto' : 'pointer-events-none'
          } ${isWindowsDesktopOverlay() && !rightPanelOpen ? 'pr-[148px]' : 'pr-3.5'}`}
        >
          <div className="justify-self-start flex items-center gap-2 min-w-0">
            {isCompact && (
              <button
                type="button"
                data-testid="chat-back-btn"
                onClick={() => setMobileView('list')}
                aria-label={bi('返回', 'Back', lang)}
                className="rok-titlebar-no-drag pointer-events-auto rok-circle-btn !w-8 !h-8 rok-header-pill shrink-0"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
            )}
          </div>

          <div
            aria-hidden={hasActiveVoiceCall || undefined}
            className={`flex items-center justify-center gap-2 min-w-0 transition-all duration-200 ease-[var(--rok-ease-spring)] ${
              hasActiveVoiceCall
                ? 'opacity-0 scale-95 pointer-events-none invisible'
                : 'rok-titlebar-no-drag opacity-100 scale-100 pointer-events-auto'
            }`}
          >
            {activeExchange ? (
              <div
                data-testid="chat-header-exchange-pill"
                className="h-9 px-1.5 rounded-full rok-menu-opaque flex items-center gap-0.5 shadow-[0_4px_20px_rgba(28,28,28,0.06)] max-w-full"
              >
                <button
                  type="button"
                  onClick={() =>
                    window.dispatchEvent(new CustomEvent('rokbot:exchange-sheet-close'))
                  }
                  title={bi('返回当前对话', 'Return to chat', lang)}
                  className="h-7 pl-1 pr-2 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--rok-text-primary)] cursor-pointer transition-colors min-w-0"
                >
                  <RokBotLivingAvatar
                    id={agent.id}
                    name={agent.name}
                    avatarStyle={(agent as { avatarStyle?: string }).avatarStyle}
                    avatarShape={(agent as { avatarShape?: string }).avatarShape}
                    avatarColor={(agent as { avatarColor?: string }).avatarColor}
                    avatarUrl={agent.avatarUrl}
                    avatarDataUrl={agent.avatarDataUrl}
                    avatarVersion={(agent as { avatarVersion?: string | number | null }).avatarVersion}
                    size={22}
                  />
                  <span className="truncate max-w-[130px]">{agent.name}</span>
                </button>
                <ArrowLeftRight
                  className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0 mx-0.5"
                  aria-hidden="true"
                />
                <button
                  type="button"
                  data-testid="agent-exchange-open-chat"
                  onClick={() => {
                    selectAgent(exchangePeerAgent?.id ?? activeExchange.peerAgentId);
                    closeAgentExchange();
                  }}
                  title={bi(
                    `打开与 ${exchangePeerAgent?.name ?? activeExchange.peerName} 的对话`,
                    `Open chat with ${exchangePeerAgent?.name ?? activeExchange.peerName}`,
                    lang,
                  )}
                  className="h-7 pl-1 pr-2 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--rok-text-primary)] cursor-pointer transition-colors min-w-0"
                >
                  <RokBotLivingAvatar
                    id={exchangePeerAgent?.id ?? activeExchange.peerAgentId}
                    name={exchangePeerAgent?.name ?? activeExchange.peerName}
                    avatarStyle={
                      (exchangePeerAgent as { avatarStyle?: string } | null)?.avatarStyle
                    }
                    avatarShape={
                      (exchangePeerAgent as { avatarShape?: string } | null)?.avatarShape
                    }
                    avatarColor={
                      (exchangePeerAgent as { avatarColor?: string } | null)?.avatarColor
                    }
                    avatarUrl={exchangePeerAgent?.avatarUrl ?? activeExchange.peerAvatar}
                    avatarDataUrl={exchangePeerAgent?.avatarDataUrl}
                    avatarVersion={(exchangePeerAgent as { avatarVersion?: string | number | null } | null)?.avatarVersion}
                    size={22}
                  />
                  <span className="truncate max-w-[130px]">
                    {exchangePeerAgent?.name ?? activeExchange.peerName}
                  </span>
                </button>
              </div>
            ) : (
            <button
              type="button"
              data-testid="chat-agent-pill"
              onClick={() => {
                if (isCompact) {
                  setMobileView('detail');
                } else {
                  const wasOpen = rightPanelOpen;
                  toggleRightPanel();
                  if (wasOpen) {
                    requestComposerFocus();
                  }
                }
              }}
              className="group/pill h-9 pl-1.5 pr-3 rounded-full rok-header-pill flex items-center gap-2 min-w-0 hover:bg-[var(--rok-bg-card)] transition cursor-pointer"
            >
              <RokBotLivingAvatar
                id={agent.id}
                name={agent.name}
                avatarStyle={(agent as { avatarStyle?: string }).avatarStyle}
                avatarShape={(agent as { avatarShape?: string }).avatarShape}
                avatarColor={(agent as { avatarColor?: string }).avatarColor}
                avatarUrl={agent.avatarUrl}
                avatarDataUrl={agent.avatarDataUrl}
                avatarVersion={(agent as { avatarVersion?: string | number | null }).avatarVersion}
                isGroup={agent.isGroup}
                memberAgents={members}
                showRunningDot={isRunning}
                thinking={isRunning}
                idleAnimated={false}
                size={24}
              />
              <span className="text-[14px] font-semibold truncate text-[var(--rok-text-primary)]">
                {agent.name}
              </span>
              {agent.isGroup && members.length > 0 && (
                <span className="text-[11px] font-mono px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] shrink-0">
                  {members.length}
                </span>
              )}
              <ChevronRight className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0 max-w-0 opacity-0 group-hover/pill:max-w-[14px] group-hover/pill:opacity-100 transition-all duration-150 overflow-hidden" />
            </button>
            )}

            {/* Unified Task Progress Capsule & Control Center */}
            {activeBackgroundTasks > 0 && (
              <TaskCapsule
                key={agent.id}
                agent={agent}
                lang={lang}
                capsuleOpen={capsuleOpen}
                setCapsuleOpen={setCapsuleOpen}
                containerRef={capsuleContainerRef}
              />
            )}

            {/* Live CUA Emergency Stop badge shown only for long-running CUA tasks owned by this bot */}
            {visibleBotCuaTask && (
              <button
                type="button"
                data-testid="chat-cua-emergency-badge"
                onClick={() => {
                  const bridge = getDesktopBridge();
                  void bridge?.cua?.emergencyStop('chat-header').then(setCuaStatus);
                }}
                className="h-8 px-2.5 rounded-full bg-[var(--rok-danger)] hover:brightness-110 text-white text-[11.5px] font-semibold flex items-center gap-1 shadow-xs transition cursor-pointer shrink-0"
              >
                <AlertOctagon className="w-3.5 h-3.5" />
                <span className="hidden md:inline">{bi('CUA 运行中 · 急停', 'CUA Running · Stop', lang)}</span>
              </button>
            )}
          </div>

          <div
            ref={menuContainerRef}
            data-testid="chat-header-actions"
            className="rok-titlebar-no-drag justify-self-end flex items-center justify-end gap-1.5 shrink-0 relative pointer-events-auto"
          >
            {voiceCallAgentId && voiceCallAgentId !== agent.id && (
              <HiddenCallButton className="mr-0.5" />
            )}
            <div
              data-testid="chat-header-actions-pill"
              className="rok-header-pill h-9 px-1 rounded-full flex items-center gap-0.5 shrink-0"
            >
              <PluginSlotRenderer slot="chat.header.actions" agentId={agent.id} compact />
              <button
                type="button"
                data-testid="chat-search-btn"
                onClick={() => (findOpen ? closeFindBar() : openFindBar())}
                aria-pressed={findOpen}
                aria-label={bi('搜索对话', 'Search', lang)}
                title={bi('搜索对话 (⌘F)', 'Search in chat (⌘F)', lang)}
                className={`rok-titlebar-no-drag w-7 h-7 rounded-full hidden sm:inline-flex items-center justify-center hover:text-[var(--rok-text-primary)] hover:bg-black/6 dark:hover:bg-white/10 transition cursor-pointer ${
                  findOpen
                    ? 'bg-black/6 dark:bg-white/10 text-[var(--rok-text-primary)]'
                    : 'text-[var(--rok-text-secondary)]'
                }`}
              >
                <Search className="w-3.5 h-3.5" />
              </button>

              <button
                type="button"
                data-testid="chat-more-btn"
                onClick={() => setMenuOpen((o) => !o)}
                aria-label={bi('更多操作', 'More', lang)}
                className={`rok-titlebar-no-drag w-7 h-7 rounded-full inline-flex items-center justify-center hover:text-[var(--rok-text-primary)] hover:bg-black/6 dark:hover:bg-white/10 transition cursor-pointer ${
                  menuOpen
                    ? 'bg-black/6 dark:bg-white/10 text-[var(--rok-text-primary)]'
                    : 'text-[var(--rok-text-secondary)]'
                }`}
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>

              {!agent.isGroup && (
                <button
                  type="button"
                  data-testid="chat-header-phone-btn"
                  onClick={() => {
                    setVoiceCallAgentId(agent.id);
                    setVoiceCallMeta({ voiceCallMinimized: false });
                    window.dispatchEvent(
                      new CustomEvent('rokbot:voice-call-expand', { detail: { agentId: agent.id } }),
                    );
                  }}
                  aria-label={bi('语音通话', 'Voice call', lang)}
                  title={bi('语音通话', 'Voice call', lang)}
                  aria-pressed={hasActiveVoiceCall}
                  className={`rok-titlebar-no-drag w-7 h-7 rounded-full inline-flex items-center justify-center transition cursor-pointer shrink-0 ${
                    hasActiveVoiceCall
                      ? 'bg-[var(--rok-success)]/15 text-[var(--rok-success)] ring-1 ring-[var(--rok-success)]/35'
                      : 'text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] hover:bg-black/6 dark:hover:bg-white/10'
                  }`}
                >
                  <Phone className="w-3.5 h-3.5" />
                </button>
              )}

              {!isCompact && (
                <button
                  type="button"
                  data-testid="chat-detail-toggle-btn"
                  onClick={toggleRightPanel}
                  aria-label={bi('切换详情抽屉', 'Toggle detail drawer', lang)}
                  title={bi('Bot 详情', 'Bot details', lang)}
                  className={`rok-titlebar-no-drag w-7 h-7 rounded-full inline-flex items-center justify-center hover:text-[var(--rok-text-primary)] hover:bg-black/6 dark:hover:bg-white/10 transition cursor-pointer ${
                    rightPanelOpen
                      ? 'text-[var(--rok-text-primary)] bg-black/6 dark:bg-white/10'
                      : 'text-[var(--rok-text-secondary)]'
                  }`}
                >
                  {rightPanelOpen ? <PanelRightClose className="w-3.5 h-3.5" /> : <PanelRight className="w-3.5 h-3.5" />}
                </button>
              )}
            </div>

            {menuOpen && (
              <div
                data-testid="chat-more-menu"
                className="rok-pop-glass rok-pop-spring rok-popover-spring absolute right-0 top-10 w-48 rounded-[16px] shadow-[var(--rok-shadow-popover)] py-1.5 z-40 text-[13.5px]"
                style={{ '--rok-pop-origin': '100% 0%' } as React.CSSProperties}
              >
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    openFindBar();
                  }}
                  className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
                >
                  <Search className="w-4 h-4" />
                  <span>{bi('搜索对话', 'Search in chat', lang)}</span>
                </button>
                {!agent.isGroup && (
                  <button
                    type="button"
                    data-testid="chat-voice-btn"
                    onClick={() => {
                      setMenuOpen(false);
                      setVoiceCallAgentId(agent.id);
                      setVoiceCallMeta({ voiceCallMinimized: false });
                      window.dispatchEvent(
                        new CustomEvent('rokbot:voice-call-expand', { detail: { agentId: agent.id } }),
                      );
                    }}
                    className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
                  >
                    <Phone className="w-4 h-4" />
                    <span>{bi('语音通话', 'Voice call', lang)}</span>
                  </button>
                )}
                {!agent.isGroup && (
                  <button
                    type="button"
                    data-testid="chat-menu-computer-btn"
                    onClick={() => {
                      setMenuOpen(false);
                      openComputerModal(agent.id, { initialInteractive: false });
                    }}
                    className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
                  >
                    <Monitor className="w-4 h-4" />
                    <span>{bi('电脑', 'Cloud Computer', lang)}</span>
                  </button>
                )}
                {chatImages.length >= 2 && (
                  <>
                    <button
                      type="button"
                      data-testid="chat-batch-download-btn"
                      onClick={() => {
                        setMenuOpen(false);
                        void downloadImagesDirectly(chatImages)
                          .then((res) => {
                            if (!res) return;
                            pushToast(
                              res.dirPath
                                ? bi(`已保存 ${res.count} 张图片到 ${res.dirPath}`, `Saved ${res.count} images to ${res.dirPath}`, lang)
                                : bi(`已保存 ${res.count} 张图片`, `Saved ${res.count} images`, lang),
                              'success',
                            );
                          })
                          .catch(() => pushToast(bi('批量下载失败', 'Batch download failed', lang), 'danger'));
                      }}
                      className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
                    >
                      <Download className="w-4 h-4" />
                      <span>{bi(`下载全部图片 (${chatImages.length})`, `Download all images (${chatImages.length})`, lang)}</span>
                    </button>
                    <button
                      type="button"
                      data-testid="chat-select-images-btn"
                      onClick={() => {
                        setMenuOpen(false);
                        useUiStore.getState().openLightbox(chatImages, 0, { selectMode: true });
                      }}
                      className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
                    >
                      <SquareCheck className="w-4 h-4" />
                      <span>{bi('多选图片下载', 'Select images to download', lang)}</span>
                    </button>
                    <button
                      type="button"
                      data-testid="chat-batch-zip-btn"
                      onClick={() => {
                        setMenuOpen(false);
                        void downloadImagesAsZip(chatImages, `${agent.name}-images.zip`)
                          .then(() => pushToast(bi('已导出图片 ZIP', 'Images exported as ZIP', lang), 'success'))
                          .catch(() => pushToast(bi('导出失败', 'Export failed', lang), 'danger'));
                      }}
                      className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
                    >
                      <FolderDown className="w-4 h-4" />
                      <span>{bi('打包下载图片 (ZIP)', 'Export images ZIP', lang)}</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  data-testid="chat-menu-inspector-btn"
                  onClick={() => {
                    setMenuOpen(false);
                    setInspectorOpen(true);
                  }}
                  className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
                >
                  <ListTree className="w-4 h-4" />
                  <span>{bi('大纲与运行记录', 'Outline & Run Inspector', lang)}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    openDetailTab('context');
                  }}
                  className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
                >
                  <Layers className="w-4 h-4" />
                  <span>{bi('上下文', 'Context', lang)}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    enterMultiSelect();
                  }}
                  className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
                >
                  <SquareCheck className="w-4 h-4" />
                  <span>{bi('删除消息', 'Delete messages', lang)}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    void api
                      .setAgentNotifyOnUpdates(agent.id, !agent.notifyOnUpdatesEnabled)
                      .then(() => loadAgents());
                  }}
                  className="w-full px-3.5 py-2 flex items-center gap-2.5 hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
                >
                  <Bell className="w-4 h-4" />
                  <span>
                    {agent.notifyOnUpdatesEnabled
                      ? bi('关闭通知', 'Mute notifications', lang)
                      : bi('开启通知', 'Enable notifications', lang)}
                  </span>
                </button>
                <div className="my-1 border-t border-[var(--rok-border)]" />
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setCarrySummaryChecked(false);
                    setConfirmHardDeleteStep(false);
                    setConfirmFreshOpen(true);
                  }}
                  className="w-full px-3.5 py-2 flex items-center gap-2.5 text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
                >
                  <RotateCcw className="w-4 h-4" />
                  <span>{bi('开新话题', 'New topic', lang)}</span>
                </button>
              </div>
            )}
          </div>
        </header>
      )}

      {hostedInWorkspace ? (
        <VoiceCallOverlay hiddenByNav={isCompact && mobileView !== 'chat'} />
      ) : (
        <VoiceCallOverlay />
      )}

      {/* Inline docked in-chat Find Bar */}
      {findOpen && (
        <div className="pt-[52px] shrink-0">
          <ChatFindBar
            query={findQuery}
            onQueryChange={setFindQuery}
            totalHits={findHits.length}
            activeIndex={findIndex}
            loading={findLoading}
            error={findError}
            onPrev={() => stepFind(-1)}
            onNext={() => stepFind(1)}
            onClose={closeFindBar}
            inputRef={findInputRef}
          />
        </div>
      )}

      {/* Offline / Reconnecting banner with Retry */}
      {showConnectionBanner && (
        <div
          data-testid="chat-connection-banner"
          className={`rok-spring-sheet ${findOpen ? 'mt-2' : 'mt-[56px]'} mx-auto w-[calc(100%-32px)] sm:w-[calc(100%-48px)] max-w-[752px] px-3 py-2 rounded-[14px] bg-[var(--rok-warning)]/12 border border-[var(--rok-warning)]/35 text-[var(--rok-text-primary)] flex items-center justify-between gap-2 text-[12.5px] shrink-0 z-10`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <WifiOff className="w-4 h-4 text-[var(--rok-warning)] shrink-0" />
            <span className="truncate font-medium">
              {!isOnline
                ? bi('网络已断开，等待恢复连接…', 'Offline — check your connection', lang)
                : bi('正在重新连接服务器…', 'Reconnecting to host…', lang)}
            </span>
          </div>
          <button
            type="button"
            data-testid="chat-connection-retry"
            disabled={retryingConnection}
            onClick={() => void handleRetryConnection()}
            className="h-7 px-3 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[12px] font-semibold inline-flex items-center gap-1 hover:bg-[var(--rok-bg-surface-2)] cursor-pointer shrink-0 disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${retryingConnection ? 'animate-spin' : ''}`} />
            <span>{bi('重试', 'Retry', lang)}</span>
          </button>
        </div>
      )}

      {/* Persistent Read Aloud mini bar (pause / resume / stop) */}
      {ttsStatus !== 'idle' && (
        <div
          data-testid="tts-mini-bar"
          className={`rok-spring-sheet ${findOpen || showConnectionBanner ? 'mt-2' : 'mt-[56px]'} mx-auto w-[calc(100%-32px)] sm:w-[calc(100%-48px)] max-w-[752px] px-3 py-1.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-glass-stroke)] shadow-sm flex items-center justify-between gap-2.5 text-[12.5px] shrink-0 z-10`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {ttsStatus === 'loading' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--rok-blue-accent)] shrink-0" />
            ) : (
              <Volume2
                className={`w-3.5 h-3.5 text-[var(--rok-blue-accent)] shrink-0 ${
                  ttsStatus === 'playing' ? 'animate-pulse' : ''
                }`}
              />
            )}
            <span className="truncate text-[var(--rok-text-secondary)]">
              {ttsPreview || bi('正在朗读…', 'Reading aloud…', lang)}
            </span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              data-testid="tts-pause-btn"
              disabled={ttsStatus === 'loading'}
              onClick={toggleTtsPause}
              aria-label={ttsStatus === 'paused' ? bi('继续', 'Resume', lang) : bi('暂停', 'Pause', lang)}
              className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center cursor-pointer disabled:opacity-40"
            >
              {ttsStatus === 'paused' ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              data-testid="tts-stop-btn"
              onClick={stopTts}
              aria-label={bi('停止朗读', 'Stop', lang)}
              className="w-7 h-7 rounded-full hover:bg-[var(--rok-danger)]/12 text-[var(--rok-danger)] flex items-center justify-center cursor-pointer"
            >
              <Square className="w-3 h-3 fill-current" />
            </button>
          </div>
        </div>
      )}

      {/* Join Voice Call nudge banner (deduplicated against active call) */}
      {voiceCallNudge &&
        !(voiceCallAgentId === voiceCallNudge.agentId && voiceCallPhase !== 'idle') && (
          <div
            data-testid="voice-call-nudge-banner"
            className={`rok-spring-sheet rok-popover-spring ${
              findOpen || showConnectionBanner || ttsStatus !== 'idle' ? 'mt-2' : 'mt-[56px]'
            } mx-auto w-[calc(100%-32px)] sm:w-[calc(100%-48px)] max-w-[752px] px-3.5 py-2 rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-blue-accent)]/35 shadow-[var(--rok-shadow-card)] flex items-center justify-between gap-2.5 text-[12.5px] shrink-0 z-10`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-7 h-7 rounded-full bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)] flex items-center justify-center shrink-0">
                <Phone className="w-3.5 h-3.5" />
              </span>
              <div className="min-w-0">
                <div className="font-semibold text-[var(--rok-text-primary)] truncate">
                  {voiceCallNudge.label ||
                    bi('邀请加入语音通话', 'Join Voice Call', lang)}
                </div>
                {voiceCallNudge.reason && (
                  <div className="text-[11px] text-[var(--rok-text-muted)] truncate">
                    {voiceCallNudge.reason}
                  </div>
                )}
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                data-testid="voice-call-nudge-join"
                onClick={() => {
                  const targetId = voiceCallNudge.agentId;
                  if (targetId && targetId !== agent.id) {
                    selectAgent(targetId);
                  }
                  setVoiceCallAgentId(targetId);
                  setVoiceCallMeta({ voiceCallMinimized: false });
                  window.dispatchEvent(
                    new CustomEvent('rokbot:voice-call-expand', { detail: { agentId: targetId } }),
                  );
                  dismissVoiceCallNudge();
                }}
                className="h-7 px-3 rounded-full bg-[var(--rok-blue-accent)] text-white text-[12px] font-semibold inline-flex items-center gap-1 cursor-pointer hover:opacity-95 transition"
              >
                <Phone className="w-3 h-3" />
                <span>{bi('加入语音通话', 'Join Voice Call', lang)}</span>
              </button>
              <button
                type="button"
                data-testid="voice-call-nudge-dismiss"
                onClick={() => dismissVoiceCallNudge()}
                aria-label={bi('忽略', 'Dismiss', lang)}
                className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] flex items-center justify-center cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

      {/* Floating Voice Call Card pinned at top-center while chat stays 100% visible & interactive */}
      {!hostedInWorkspace && <VoiceCallFeedbackSheet />}

      {/* Transcript keep-alive pool: visibility-hidden preserves Virtuoso measurements & scrollTop */}
      <div className="relative flex-1 min-h-0 overflow-hidden">
        {mountedChatIds.map((chatId) => {
          const paneAgent = agentById.get(chatId);
          if (!paneAgent) return null;
          const isActivePane = chatId === agent.id;
          return (
            <div
              key={chatId}
              aria-hidden={!isActivePane}
              data-keepalive-agent={chatId}
              data-keepalive-active={isActivePane ? 'true' : 'false'}
              style={isActivePane ? undefined : { contentVisibility: 'hidden' }}
              className={`absolute inset-0 flex flex-col min-h-0 ${
                isActivePane
                  ? 'visible pointer-events-auto z-[1]'
                  : 'invisible pointer-events-none z-0'
              }`}
            >
              <TranscriptList
                agentId={paneAgent.id}
                agentName={paneAgent.name}
                agentPreviewText={
                  isActivePane && hasEntries
                    ? undefined
                    : (paneAgent.lastMessagePreview ?? undefined)
                }
                avatarStyle={(paneAgent as { avatarStyle?: string }).avatarStyle}
                avatarShape={(paneAgent as { avatarShape?: string }).avatarShape}
                avatarColor={(paneAgent as { avatarColor?: string }).avatarColor}
                avatarUrl={paneAgent.avatarUrl}
                avatarDataUrl={paneAgent.avatarDataUrl}
                avatarVersion={(paneAgent as { avatarVersion?: string | number | null }).avatarVersion}
                isRunning={Boolean(paneAgent.isRunning)}
                isComposingMessage={Boolean(paneAgent.isComposingMessage)}
                needsUser={Boolean(paneAgent.pendingAction || paneAgent.awaitingUserResponse)}
                activeProgress={paneAgent.activeProgress}
                isGroup={paneAgent.isGroup}
                isActive={isActivePane}
                isMobileViewport={isCompact}
                highlightQuery={isActivePane && findOpen ? findQuery.trim() : ''}
                onOpenToolDrawer={handleOpenToolDrawer}
                onToolStepsChange={isActivePane ? setToolSteps : undefined}
                onOpenDetailTab={handleOpenDetailOrComputerTab}
                onQuickAction={getQuickActionHandler(paneAgent.id)}
              />
            </div>
          );
        })}
      </div>

      {/* Composer or Multi-select floating bottom pill */}
      {multiSelectMode ? (
        <div className="px-3 sm:px-5 pb-3 pt-1.5 flex justify-center">
          <div
            data-testid="multiselect-floating-bar"
            className="rok-pop-glass rok-pop-spring rounded-full px-3 py-1.5 flex items-center gap-2 text-[13px] font-medium"
          >
            <span className="px-2 text-[var(--rok-text-secondary)] tabular-nums">
              {bi(`已选 ${selectedEntryIds.length}`, `${selectedEntryIds.length} selected`, lang)}
            </span>
            <button
              type="button"
              data-testid="multiselect-copy-btn"
              disabled={selectedEntryIds.length === 0}
              onClick={() => void handleCopySelected()}
              className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] flex items-center gap-1.5 cursor-pointer disabled:opacity-40 transition"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>{bi('复制', 'Copy', lang)}</span>
            </button>
            <button
              type="button"
              data-testid="multiselect-forward-btn"
              disabled={selectedEntryIds.length === 0}
              onClick={() => setForwardModalOpen(true)}
              className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] flex items-center gap-1.5 cursor-pointer disabled:opacity-40 transition"
            >
              <Forward className="w-3.5 h-3.5" />
              <span>{bi('转发', 'Forward', lang)}</span>
            </button>
            <button
              type="button"
              data-testid="multiselect-pill-delete-btn"
              disabled={selectedEntryIds.length === 0}
              onClick={() => setConfirmDeleteOpen(true)}
              className="h-8 px-3 rounded-full bg-[var(--rok-danger)] text-white font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-40 transition"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>{bi('删除', 'Delete', lang)}</span>
            </button>
          </div>
        </div>
      ) : (
        <Composer
          agent={agent}
          onRequestFresh={() => {
            setCarrySummaryChecked(false);
            setConfirmHardDeleteStep(false);
            setConfirmFreshOpen(true);
          }}
        />
      )}

      {/* Forward target picker modal */}
      <Modal
        open={forwardModalOpen}
        onClose={() => setForwardModalOpen(false)}
        title={bi('转发消息给…', 'Forward messages to…', lang)}
        maxWidthClass="max-w-sm"
        testId="forward-target-modal"
      >
        <div className="p-3 max-h-[60vh] overflow-y-auto space-y-1">
          {agents
            .filter((a) => !a.isHiddenFromSidebar)
            .map((target) => (
              <button
                key={target.id}
                type="button"
                data-testid={`forward-target-${target.id}`}
                disabled={forwardingBusy}
                onClick={() => void handleForwardToTarget(target.id)}
                className="w-full px-3 py-2 rounded-[12px] hover:bg-[var(--rok-bg-surface-2)] flex items-center gap-2.5 text-left cursor-pointer transition disabled:opacity-50"
              >
                <RokBotLivingAvatar
                  id={target.id}
                  name={target.name}
                  avatarStyle={(target as { avatarStyle?: string }).avatarStyle}
                  avatarShape={(target as { avatarShape?: string }).avatarShape}
                  avatarColor={(target as { avatarColor?: string }).avatarColor}
                  avatarUrl={target.avatarUrl}
                  avatarDataUrl={target.avatarDataUrl}
                  avatarVersion={(target as { avatarVersion?: string | number | null }).avatarVersion}
                  isGroup={target.isGroup}
                  size={28}
                />
                <div className="min-w-0 flex-1">
                  <div className="text-[14px] font-semibold truncate text-[var(--rok-text-primary)]">
                    {target.name}
                  </div>
                  {target.title && (
                    <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate">
                      {target.title}
                    </div>
                  )}
                </div>
                <Forward className="w-4 h-4 text-[var(--rok-text-muted)] shrink-0" />
              </button>
            ))}
        </div>
      </Modal>

      {/* Secondary Outline & Run Inspector drawer */}
      <RunInspectorDrawer
        open={inspectorOpen}
        onClose={() => setInspectorOpen(false)}
        steps={toolSteps}
        entries={inspectorEntries}
        onInspectTool={(call, result) => setDrawerTool({ call, result })}
        onJumpToEntry={(entryId) => setPendingJumpEntryId(entryId)}
      />

      {/* Tool detail drawer */}
      <ToolDetailDrawer
        toolCall={drawerTool?.call ?? null}
        toolResult={drawerTool?.result}
        onClose={() => setDrawerTool(null)}
      />

      {/* Embedded 1:1 upstream inter-bot exchange sheet */}
      {activeExchange && (
        <AgentExchangeDrawer
          target={activeExchange}
          onClose={closeAgentExchange}
          embedded
        />
      )}

      {/* Delete selected confirmation */}
      {confirmDeleteOpen && (
        <div
          className="rok-modal-backdrop fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
          onClick={() => setConfirmDeleteOpen(false)}
        >
          <div
            className="rok-modal-pop w-full max-w-sm bg-[var(--rok-bg-card)] border border-[var(--rok-border)] rounded-[20px] p-5 space-y-4 shadow-[var(--rok-shadow-floating)]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-[17px] font-semibold">
              {bi(
                `删除 ${selectedEntryIds.length} 条消息？`,
                `Delete ${selectedEntryIds.length} messages?`,
                lang,
              )}
            </h3>
            <p className="text-[14px] text-[var(--rok-text-secondary)]">
              {bi(
                '仅从本会话记录中移除，Bot 的记忆不受影响。',
                'They are removed from this conversation history only.',
                lang,
              )}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteOpen(false)}
                className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-[14px] font-medium"
              >
                {bi('取消', 'Cancel', lang)}
              </button>
              <button
                type="button"
                data-testid="confirm-delete-messages-btn"
                onClick={() => {
                  setConfirmDeleteOpen(false);
                  void deleteSelected(agent.id);
                }}
                className="h-9 px-4 rounded-full bg-[var(--rok-danger)] text-white text-[14px] font-semibold cursor-pointer"
              >
                {bi('删除', 'Delete', lang)}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Start fresh topic / explicit hard delete confirmation */}
      {confirmFreshOpen && (
        <div
          className="rok-modal-backdrop fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
          onClick={() => {
            setConfirmFreshOpen(false);
            setCarrySummaryChecked(false);
            setConfirmHardDeleteStep(false);
          }}
        >
          <div
            className="rok-modal-pop w-full max-w-sm bg-[var(--rok-bg-card)] border border-[var(--rok-border)] rounded-[20px] p-5 space-y-4 shadow-[var(--rok-shadow-floating)]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-[17px] font-semibold">
              {bi('开启新话题？', 'Start a new topic?', lang)}
            </h3>
            <p className="text-[14px] text-[var(--rok-text-secondary)]">
              {bi(
                '当前对话历史会保留在时间线中（默认折叠，可随时展开或搜索），仅重置模型上下文并开启新话题。',
                'Previous history stays in your timeline (collapsed and searchable); only the model context resets for the new topic.',
                lang,
              )}
            </p>
            <label className="flex items-start gap-2.5 text-[13px] text-[var(--rok-text-primary)] cursor-pointer select-none">
              <input
                type="checkbox"
                data-testid="fresh-carry-summary-checkbox"
                checked={carrySummaryChecked}
                onChange={(e) => setCarrySummaryChecked(e.target.checked)}
                className="mt-0.5 rounded border-[var(--rok-border)]"
              />
              <span>
                {bi(
                  '携带当前话题摘要作为新话题上下文',
                  'Carry current summary into the new topic',
                  lang,
                )}
              </span>
            </label>
            <div className="flex items-center justify-between gap-2 pt-1">
              {!confirmHardDeleteStep ? (
                <button
                  type="button"
                  data-testid="fresh-hard-delete-btn"
                  onClick={() => setConfirmHardDeleteStep(true)}
                  className="text-[12.5px] text-[var(--rok-danger)] hover:underline cursor-pointer"
                >
                  {bi('彻底删除历史', 'Delete permanently', lang)}
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="fresh-hard-delete-confirm-btn"
                  onClick={() => handleConfirmStartFresh(agent.id, { hardDelete: true })}
                  className="h-8 px-3 rounded-full bg-[var(--rok-danger)] text-white text-[12.5px] font-semibold cursor-pointer"
                >
                  {bi('确认彻底删除？', 'Confirm delete?', lang)}
                </button>
              )}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setConfirmFreshOpen(false);
                    setCarrySummaryChecked(false);
                    setConfirmHardDeleteStep(false);
                  }}
                  className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-[14px] font-medium cursor-pointer"
                >
                  {bi('取消', 'Cancel', lang)}
                </button>
                <button
                  type="button"
                  data-testid="fresh-confirm-new-topic-btn"
                  onClick={() => handleConfirmStartFresh(agent.id, { carrySummary: carrySummaryChecked })}
                  className="h-9 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[14px] font-semibold cursor-pointer"
                >
                  {bi('开启新话题', 'New topic', lang)}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};

export const ChatPane = React.memo(ChatPaneInner);
ChatPane.displayName = 'ChatPane';
