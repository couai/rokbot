import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Bot,
  Clock,
  FileAudio,
  FileText,
  FileVideo,
  Image as ImageIcon,
  Layers,
  Loader2,
  MessageSquare,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import {
  formatRoutineTriggerSummary,
  type AgentSummary,
  type AutomationSummary,
} from '@rokbot/protocol';
import {
  bi,
  formatListTime,
  parseSidebarRichPreview,
  stripMarkdownForPreview,
} from '@/lib/i18n';
import { findFuzzyHighlightRanges, fuzzyScoreFields } from '@/lib/fuzzy-search';
import { isAdminAccount, isMemberAccount } from '@/lib/permissions';
import {
  searchSettingsItems,
  type SettingsSearchHit,
} from '@/lib/settings-search';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api, getDesktopBridge, type SearchMediaItem } from '@/transport';
import { openHostAdminUrl } from '@/transport/desktop-bridge';
import { isPluginEnabledInRuntime, usePluginRuntime } from '@/components/plugins/PluginSlotRenderer';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';

type SearchTab = 'all' | 'bots' | 'groups' | 'messages' | 'files' | 'routines' | 'settings';
type MediaKindFilter = 'all' | 'image' | 'video' | 'audio' | 'file';

interface MessageHit {
  agentId: string;
  entryId?: string;
  snippet?: string;
  timestampMs?: number;
}

type RoutineHit = AutomationSummary & {
  triggerType?: 'cron' | 'webhook' | 'event' | 'manual' | string;
  agentName?: string;
};

type NavigableItem =
  | { kind: 'bot'; agent: AgentSummary }
  | { kind: 'setting'; hit: SettingsSearchHit }
  | { kind: 'message'; hit: MessageHit }
  | { kind: 'media'; item: SearchMediaItem }
  | { kind: 'routine'; routine: RoutineHit };

const TAB_ORDER: readonly SearchTab[] = ['all', 'bots', 'groups', 'messages', 'files', 'routines', 'settings'];

const MEDIA_FILTERS: ReadonlyArray<{ id: MediaKindFilter; zh: string; en: string }> = [
  { id: 'all', zh: '全部', en: 'All' },
  { id: 'image', zh: '图片', en: 'Image' },
  { id: 'video', zh: '视频', en: 'Video' },
  { id: 'audio', zh: '音频', en: 'Audio' },
  { id: 'file', zh: '文件', en: 'File' },
];

function highlightText(text: string, rawQuery: string): React.ReactNode {
  const q = rawQuery.trim();
  if (!q || !text) return text;
  const ranges = findFuzzyHighlightRanges(text, q);
  if (ranges.length === 0) return text;
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < ranges.length; i++) {
    const [start, end] = ranges[i]!;
    if (start > cursor) {
      nodes.push(<React.Fragment key={`t-${i}`}>{text.slice(cursor, start)}</React.Fragment>);
    }
    nodes.push(
      <span key={`h-${i}`} className="font-semibold text-[var(--rok-text-primary)]">
        {text.slice(start, end + 1)}
      </span>,
    );
    cursor = end + 1;
  }
  if (cursor < text.length) {
    nodes.push(<React.Fragment key="t-end">{text.slice(cursor)}</React.Fragment>);
  }
  return nodes;
}

/**
 * Navigates to the agent conversation and queues `pendingJumpEntryId` in ui-store so
 * `TranscriptList` paginates up to 12 older pages, scrolls centered, and pulses the entry.
 */
export function jumpToTranscriptEntry(agentId: string, entryId?: string): void {
  const ui = useUiStore.getState();
  ui.closeWorkbench();
  ui.closeAgentExchange();
  useRosterStore.getState().selectAgent(agentId);
  ui.setPendingJumpEntryId(entryId ?? null);
}

function normalizeMessageHits(raw: {
  items?: Array<{ agentId?: string; entryId?: string; snippet?: string; timestampMs?: number }>;
  matches?: Array<{ agentId?: string; entryId?: string; snippet?: string; timestampMs?: number }>;
}): MessageHit[] {
  const source = raw.items && raw.items.length > 0 ? raw.items : (raw.matches ?? []);
  return source
    .filter((m): m is MessageHit => typeof m.agentId === 'string' && m.agentId.length > 0)
    .map((m) => ({
      agentId: m.agentId,
      entryId: m.entryId,
      snippet: m.snippet,
      timestampMs: m.timestampMs,
    }));
}

function extractContinuationCursor(raw: {
  nextCursor?: string;
  coverage?: { kind?: string; continuation?: string };
}): string | undefined {
  if (raw.coverage?.kind === 'resumable' && raw.coverage.continuation) {
    return raw.coverage.continuation;
  }
  return raw.nextCursor || raw.coverage?.continuation || undefined;
}

export const SearchDialog: React.FC = () => {
  const open = useUiStore((s) => s.searchOpen);
  const setOpen = useUiStore((s) => s.setSearchOpen);
  const openLightbox = useUiStore((s) => s.openLightbox);
  const toggleSidebarCollapsed = useUiStore((s) => s.toggleSidebarCollapsed);
  const toggleRightPanel = useUiStore((s) => s.toggleRightPanel);
  const openSettings = useUiStore((s) => s.openSettings);
  const setNewBotOpen = useUiStore((s) => s.setNewBotOpen);
  const setShortcutsOpen = useUiStore((s) => s.setShortcutsOpen);
  const setTraysOpen = useUiStore((s) => s.setTraysOpen);
  const setTasksHubOpen = useUiStore((s) => s.setTasksHubOpen);
  const setTemplatesOpen = useUiStore((s) => s.setTemplatesOpen);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const lang = useSessionStore((s) => s.lang);
  const agents = useRosterStore((s) => s.agents);
  const selectAgent = useRosterStore((s) => s.selectAgent);
  const { runtime: pluginRuntime } = usePluginRuntime(undefined, { trackLoading: false });
  const isDesktop = Boolean(getDesktopBridge());
  const isMember = isMemberAccount(activeAccount);
  const isAdmin = isAdminAccount(activeAccount);
  const codingWorkbenchEnabled = isPluginEnabledInRuntime(pluginRuntime, 'coding-workbench');
  const settingsCtx = useMemo(
    () => ({ isMember, isAdmin, isDesktop, codingWorkbenchEnabled }),
    [isMember, isAdmin, isDesktop, codingWorkbenchEnabled],
  );

  const [tab, setTab] = useState<SearchTab>('all');
  const [mediaKind, setMediaKind] = useState<MediaKindFilter>('all');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadingMoreMedia, setLoadingMoreMedia] = useState(false);
  const [loadingMoreMsgs, setLoadingMoreMsgs] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const [msgResults, setMsgResults] = useState<MessageHit[]>([]);
  const [msgCursor, setMsgCursor] = useState<string | undefined>(undefined);
  const [fileResults, setFileResults] = useState<SearchMediaItem[]>([]);
  const [fileCursor, setFileCursor] = useState<string | undefined>(undefined);
  const [allRoutines, setAllRoutines] = useState<RoutineHit[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement>(null);
  const routinesAbortRef = useRef<AbortController | null>(null);
  const routinesPromiseRef = useRef<{
    targetsKey: string;
    promise: Promise<{ items: RoutineHit[]; allFailed: boolean; aborted: boolean }>;
  } | null>(null);
  const routinesCacheRef = useRef<{
    targetsKey: string;
    items: RoutineHit[];
    loaded: boolean;
  }>({ targetsKey: '', items: [], loaded: false });
  const lastRetryTickRef = useRef(0);

  const agentMap = useMemo(() => {
    const m = new Map<string, AgentSummary>();
    for (const a of agents) m.set(a.id, a);
    return m;
  }, [agents]);

  const visibleAgents = useMemo(
    () => agents.filter((a) => !a.isHiddenFromSidebar),
    [agents],
  );
  const visibleAgentsKey = useMemo(
    () => visibleAgents.map((a) => a.id).join(','),
    [visibleAgents],
  );

  // Instant local Bots & Groups quick-jump filtering (with fuzzy fallback ranking)
  const filterAgentsLocal = useCallback(
    (pool: AgentSummary[], maxEmpty: number, maxQuery: number) => {
      const q = query.trim();
      if (!q) {
        return [...pool]
          .sort(
            (a, b) =>
              (b.lastMessageAt ?? b.updatedAtMs ?? 0) -
              (a.lastMessageAt ?? a.updatedAtMs ?? 0),
          )
          .slice(0, maxEmpty);
      }
      return pool
        .map((a) => ({
          agent: a,
          score: fuzzyScoreFields(
            [
              { text: a.name, weight: 4 },
              { text: a.title ?? '', weight: 2 },
              { text: a.lastMessagePreview ?? '', weight: 1 },
            ],
            q,
          ),
        }))
        .filter((x) => x.score > 0)
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          return (
            (b.agent.lastMessageAt ?? b.agent.updatedAtMs ?? 0) -
            (a.agent.lastMessageAt ?? a.agent.updatedAtMs ?? 0)
          );
        })
        .slice(0, maxQuery)
        .map((x) => x.agent);
    },
    [query],
  );

  const matchingBotsAll = useMemo(
    () => filterAgentsLocal(visibleAgents, 8, 12),
    [filterAgentsLocal, visibleAgents],
  );

  const matchingSingleBots = useMemo(
    () =>
      filterAgentsLocal(
        visibleAgents.filter((a) => !a.isGroup),
        20,
        24,
      ),
    [filterAgentsLocal, visibleAgents],
  );

  const matchingGroups = useMemo(
    () =>
      filterAgentsLocal(
        visibleAgents.filter((a) => Boolean(a.isGroup)),
        20,
        24,
      ),
    [filterAgentsLocal, visibleAgents],
  );

  const matchingRoutines = useMemo(() => {
    const q = query.trim();
    if (!q) return allRoutines;
    return allRoutines
      .map((r) => {
        const aName = r.agentName ?? agentMap.get(r.agentId)?.name ?? '';
        const cronStr = r.schedule?.cron || r.cron || '';
        return {
          routine: r,
          score: fuzzyScoreFields(
            [
              { text: r.name, weight: 4 },
              { text: aName, weight: 2 },
              { text: cronStr, weight: 2 },
              { text: r.prompt, weight: 1 },
            ],
            q,
          ),
        };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.routine);
  }, [allRoutines, query, agentMap]);

  const matchingSettings = useMemo(
    () => searchSettingsItems(query, settingsCtx, lang),
    [query, settingsCtx, lang],
  );

  // Abort and reset cached routines when dialog closes or unmounts
  useEffect(() => {
    if (!open) {
      routinesAbortRef.current?.abort();
      routinesAbortRef.current = null;
      routinesPromiseRef.current = null;
      routinesCacheRef.current = { targetsKey: '', items: [], loaded: false };
      lastRetryTickRef.current = 0;
      setAllRoutines([]);
    }
    return () => {
      routinesAbortRef.current?.abort();
      routinesAbortRef.current = null;
      routinesPromiseRef.current = null;
    };
  }, [open]);

  const getOrFetchAllRoutines = useCallback(
    (
      force = false,
    ): Promise<{ items: RoutineHit[]; allFailed: boolean; aborted: boolean }> => {
      if (visibleAgents.length === 0) {
        return Promise.resolve({ items: [], allFailed: false, aborted: false });
      }
      if (force) {
        routinesAbortRef.current?.abort();
        routinesAbortRef.current = null;
        routinesPromiseRef.current = null;
        routinesCacheRef.current = { targetsKey: '', items: [], loaded: false };
      } else {
        if (
          routinesCacheRef.current.loaded &&
          routinesCacheRef.current.targetsKey === visibleAgentsKey
        ) {
          return Promise.resolve({
            items: routinesCacheRef.current.items,
            allFailed: false,
            aborted: false,
          });
        }
        if (
          routinesPromiseRef.current &&
          routinesPromiseRef.current.targetsKey === visibleAgentsKey
        ) {
          return routinesPromiseRef.current.promise;
        }
      }

      if (routinesAbortRef.current) {
        routinesAbortRef.current.abort();
      }
      const controller = new AbortController();
      routinesAbortRef.current = controller;
      const targets = visibleAgents;
      const targetsKeySnapshot = visibleAgentsKey;
      const CONCURRENCY_LIMIT = 4;

      const promise = new Promise<{
        items: RoutineHit[];
        allFailed: boolean;
        aborted: boolean;
      }>((resolve) => {
        if (controller.signal.aborted) {
          resolve({ items: [], allFailed: false, aborted: true });
          return;
        }
        const onAbort = () => {
          resolve({ items: [], allFailed: false, aborted: true });
        };
        controller.signal.addEventListener('abort', onAbort, { once: true });

        const items: RoutineHit[] = [];
        let nextIdx = 0;
        let succeeded = 0;
        const workerCount = Math.min(CONCURRENCY_LIMIT, targets.length);

        const runWorker = async () => {
          while (!controller.signal.aborted) {
            const idx = nextIdx++;
            if (idx >= targets.length) break;
            const ag = targets[idx]!;
            try {
              const list = await api.getAgentAutomations(ag.id);
              if (controller.signal.aborted) break;
              succeeded += 1;
              if (Array.isArray(list)) {
                for (const r of list) {
                  items.push({ ...r, agentName: ag.name });
                }
              }
            } catch {
              // ignore individual agent failure
            }
          }
        };

        void Promise.all(Array.from({ length: workerCount }, () => runWorker())).then(() => {
          controller.signal.removeEventListener('abort', onAbort);
          if (controller.signal.aborted) {
            resolve({ items: [], allFailed: false, aborted: true });
            return;
          }
          const allFailed = succeeded === 0;
          if (!allFailed) {
            routinesCacheRef.current = {
              targetsKey: targetsKeySnapshot,
              items,
              loaded: true,
            };
          }
          if (routinesPromiseRef.current?.promise === promise) {
            routinesPromiseRef.current = null;
          }
          resolve({ items, allFailed, aborted: false });
        });
      });

      routinesPromiseRef.current = { targetsKey: targetsKeySnapshot, promise };
      return promise;
    },
    [visibleAgents, visibleAgentsKey],
  );

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const forceRoutineRetry = retryTick !== lastRetryTickRef.current;
    lastRetryTickRef.current = retryTick;
    setErrorMsg(null);
    const timer = setTimeout(() => {
      const q = query.trim();

      if (tab === 'bots' || tab === 'groups' || tab === 'settings') {
        setLoading(false);
        return;
      }

      if (tab === 'routines') {
        const alreadyCached =
          !forceRoutineRetry &&
          routinesCacheRef.current.loaded &&
          routinesCacheRef.current.targetsKey === visibleAgentsKey;
        if (!alreadyCached) setLoading(true);
        void getOrFetchAllRoutines(forceRoutineRetry)
          .then(({ items, allFailed, aborted }) => {
            if (cancelled || aborted) return;
            setAllRoutines(items);
            if (allFailed && visibleAgents.length > 0) {
              setErrorMsg(bi('搜索例行任务失败，请重试', 'Failed to load routines, please retry', lang));
            }
          })
          .finally(() => {
            if (!cancelled) setLoading(false);
          });
        return;
      }

      if (tab === 'files') {
        setLoading(true);
        void api
          .searchMedia({
            query: q || undefined,
            kinds: mediaKind === 'all' ? undefined : [mediaKind],
            limit: 30,
          })
          .then((r) => {
            if (cancelled) return;
            setFileResults(r.items ?? []);
            setFileCursor(r.nextCursor);
            setErrorMsg(null);
          })
          .catch((err) => {
            if (cancelled) return;
            setFileResults([]);
            setFileCursor(undefined);
            setErrorMsg(
              err instanceof Error
                ? err.message
                : bi('搜索文件失败，请重试', 'Failed to search files, please retry', lang),
            );
          })
          .finally(() => {
            if (!cancelled) setLoading(false);
          });
        return;
      }

      if (tab === 'messages') {
        if (!q) {
          setMsgResults([]);
          setMsgCursor(undefined);
          setLoading(false);
          return;
        }
        setLoading(true);
        void api
          .searchMessages({ query: q, limit: 30 })
          .then((r) => {
            if (cancelled) return;
            setMsgResults(normalizeMessageHits(r));
            setMsgCursor(extractContinuationCursor(r));
            setErrorMsg(null);
          })
          .catch((err) => {
            if (cancelled) return;
            setMsgResults([]);
            setMsgCursor(undefined);
            setErrorMsg(
              err instanceof Error
                ? err.message
                : bi('搜索消息失败，请重试', 'Failed to search messages, please retry', lang),
            );
          })
          .finally(() => {
            if (!cancelled) setLoading(false);
          });
        return;
      }

      // tab === 'all'
      if (!q) {
        setMsgResults([]);
        setMsgCursor(undefined);
        setFileResults([]);
        setFileCursor(undefined);
        setLoading(false);
        return;
      }

      setLoading(true);
      const routinesPromise = getOrFetchAllRoutines(forceRoutineRetry);

      void Promise.allSettled([
        api.searchMessages({ query: q, limit: 30 }),
        api.searchMedia({ query: q, limit: 15 }),
        routinesPromise,
      ])
        .then(([msgRes, fileRes, routineRes]) => {
          if (cancelled) return;
          if (msgRes.status === 'fulfilled') {
            setMsgResults(normalizeMessageHits(msgRes.value));
            setMsgCursor(extractContinuationCursor(msgRes.value));
            setErrorMsg(null);
          } else {
            setMsgResults([]);
            setMsgCursor(undefined);
            setErrorMsg(
              msgRes.reason instanceof Error
                ? msgRes.reason.message
                : bi('搜索消息失败，请重试', 'Failed to search messages, please retry', lang),
            );
          }

          if (fileRes.status === 'fulfilled') {
            setFileResults(fileRes.value.items ?? []);
            setFileCursor(fileRes.value.nextCursor);
          } else {
            setFileResults([]);
            setFileCursor(undefined);
          }

          if (routineRes.status === 'fulfilled' && !routineRes.value.aborted) {
            setAllRoutines(routineRes.value.items);
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    open,
    query,
    tab,
    mediaKind,
    retryTick,
    lang,
    getOrFetchAllRoutines,
    visibleAgents.length,
    visibleAgentsKey,
  ]);

  const handleLoadMoreMessages = async () => {
    const q = query.trim();
    if (!q || !msgCursor || loadingMoreMsgs) return;
    setLoadingMoreMsgs(true);
    try {
      const r = await api.searchMessages({ query: q, limit: 30, cursor: msgCursor });
      const incoming = normalizeMessageHits(r);
      setMsgResults((prev) => {
        const seen = new Set(prev.map((m) => `${m.agentId}:${m.entryId ?? m.snippet ?? ''}`));
        const next = [...prev];
        for (const item of incoming) {
          const key = `${item.agentId}:${item.entryId ?? item.snippet ?? ''}`;
          if (!seen.has(key)) {
            seen.add(key);
            next.push(item);
          }
        }
        return next;
      });
      setMsgCursor(extractContinuationCursor(r));
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : bi('加载更早消息失败', 'Failed to search older messages', lang),
      );
    } finally {
      setLoadingMoreMsgs(false);
    }
  };

  const handleLoadMoreMedia = async () => {
    if (!fileCursor || loadingMoreMedia) return;
    setLoadingMoreMedia(true);
    try {
      const r = await api.searchMedia({
        query: query.trim() || undefined,
        kinds: mediaKind === 'all' ? undefined : [mediaKind],
        limit: 30,
        cursor: fileCursor,
      });
      setFileResults((prev) => [...prev, ...(r.items ?? [])]);
      setFileCursor(r.nextCursor);
      setErrorMsg(null);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : bi('加载更多失败', 'Failed to load more', lang),
      );
    } finally {
      setLoadingMoreMedia(false);
    }
  };

  const allTabSettings = useMemo(
    () => (query.trim().length > 0 ? matchingSettings.slice(0, 6) : []),
    [matchingSettings, query],
  );
  const allTabFiles = useMemo(
    () => (query.trim().length > 0 ? fileResults.slice(0, 6) : []),
    [fileResults, query],
  );
  const allTabRoutines = useMemo(
    () => (query.trim().length > 0 ? matchingRoutines.slice(0, 6) : []),
    [matchingRoutines, query],
  );

  // Build unified flat list for ↑/↓/Enter keyboard navigation
  const navigableItems: NavigableItem[] = useMemo(() => {
    if (tab === 'all') {
      return [
        ...matchingBotsAll.map((agent): NavigableItem => ({ kind: 'bot', agent })),
        ...allTabSettings.map((hit): NavigableItem => ({ kind: 'setting', hit })),
        ...msgResults.map((hit): NavigableItem => ({ kind: 'message', hit })),
        ...allTabFiles.map((item): NavigableItem => ({ kind: 'media', item })),
        ...allTabRoutines.map((routine): NavigableItem => ({ kind: 'routine', routine })),
      ];
    }
    if (tab === 'bots') {
      return matchingSingleBots.map((agent): NavigableItem => ({ kind: 'bot', agent }));
    }
    if (tab === 'groups') {
      return matchingGroups.map((agent): NavigableItem => ({ kind: 'bot', agent }));
    }
    if (tab === 'settings') {
      return matchingSettings.map((hit): NavigableItem => ({ kind: 'setting', hit }));
    }
    if (tab === 'messages') {
      return msgResults.map((hit): NavigableItem => ({ kind: 'message', hit }));
    }
    if (tab === 'routines') {
      return matchingRoutines.map((routine): NavigableItem => ({ kind: 'routine', routine }));
    }
    return fileResults.map((item): NavigableItem => ({ kind: 'media', item }));
  }, [
    tab,
    matchingBotsAll,
    allTabSettings,
    matchingSingleBots,
    matchingGroups,
    matchingSettings,
    msgResults,
    allTabFiles,
    allTabRoutines,
    matchingRoutines,
    fileResults,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [tab, query, mediaKind, open]);

  useEffect(() => {
    if (activeIndex >= navigableItems.length && navigableItems.length > 0) {
      setActiveIndex(navigableItems.length - 1);
    }
  }, [activeIndex, navigableItems.length]);

  const activateItem = useCallback(
    (entry: NavigableItem) => {
      if (entry.kind === 'bot') {
        selectAgent(entry.agent.id);
        setOpen(false);
      } else if (entry.kind === 'setting') {
        const se = entry.hit.entry;
        openSettings(se.section, se.kind === 'item' ? se.id : null);
        setOpen(false);
      } else if (entry.kind === 'message') {
        jumpToTranscriptEntry(entry.hit.agentId, entry.hit.entryId);
        setOpen(false);
      } else if (entry.kind === 'routine') {
        selectAgent(entry.routine.agentId);
        const ui = useUiStore.getState();
        ui.setRightPanelTab('routines');
        if (typeof window !== 'undefined' && window.innerWidth < 600) {
          ui.setMobileView('detail');
        }
        setOpen(false);
      } else {
        const item = entry.item;
        const isImg = item.kind === 'image' || item.mimeType?.startsWith('image/');
        if (isImg) {
          const allImages = fileResults
            .filter((f) => f.kind === 'image' || f.mimeType?.startsWith('image/'))
            .map((f, idx) => ({
              id: `${f.agentId}-${f.entryId}-${idx}`,
              name: f.fileName,
              path: f.path,
              src: '',
            }));
          const targetIdx = Math.max(
            0,
            allImages.findIndex((img) => img.path === item.path && img.name === item.fileName),
          );
          openLightbox(
            allImages.length > 0
              ? allImages
              : [{ id: item.entryId, name: item.fileName, path: item.path, src: '' }],
            targetIdx,
          );
          setOpen(false);
        } else {
          jumpToTranscriptEntry(item.agentId, item.entryId);
          setOpen(false);
        }
      }
    },
    [fileResults, openLightbox, openSettings, selectAgent, setOpen],
  );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (navigableItems.length > 0) {
        setActiveIndex((i) => (i + 1) % navigableItems.length);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (navigableItems.length > 0) {
        setActiveIndex((i) => (i - 1 + navigableItems.length) % navigableItems.length);
      }
    } else if (e.key === 'Enter') {
      if (navigableItems[activeIndex]) {
        e.preventDefault();
        activateItem(navigableItems[activeIndex]!);
      }
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const next = TAB_ORDER[(TAB_ORDER.indexOf(tab) + 1) % TAB_ORDER.length]!;
      setTab(next);
    } else if (e.key === 'Escape') {
      if (query.trim()) {
        e.preventDefault();
        e.stopPropagation();
        setQuery('');
      }
    }
  };

  const agentName = (id: string) => agentMap.get(id)?.name ?? id;

  const renderMediaIcon = (item: SearchMediaItem) => {
    if (item.kind === 'image' || item.mimeType?.startsWith('image/')) {
      return <ImageIcon className="w-4 h-4 text-[var(--rok-blue-accent)]" />;
    }
    if (item.kind === 'video' || item.mimeType?.startsWith('video/')) {
      return <FileVideo className="w-4 h-4 text-[var(--rok-text-secondary)]" />;
    }
    if (item.kind === 'audio' || item.mimeType?.startsWith('audio/')) {
      return <FileAudio className="w-4 h-4 text-[var(--rok-text-secondary)]" />;
    }
    return <FileText className="w-4 h-4 text-[var(--rok-text-secondary)]" />;
  };

  // Close on Escape when query is empty
  useEffect(() => {
    if (!open) return;
    const onWinKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !query.trim()) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onWinKey);
    return () => window.removeEventListener('keydown', onWinKey);
  }, [open, query, setOpen]);

  let runningRowIdx = 0;

  const renderBotRow = (bot: AgentSummary) => {
    const rowIdx = runningRowIdx++;
    const isActive = rowIdx === activeIndex;
    const members = bot.isGroup
      ? (bot.memberIds ?? [])
          .map((id) => agentMap.get(id))
          .filter((x): x is AgentSummary => Boolean(x))
      : [];
    return (
      <button
        key={bot.id}
        type="button"
        data-testid={`search-bot-hit-${bot.id}`}
        data-active={isActive ? 'true' : 'false'}
        onMouseEnter={() => setActiveIndex(rowIdx)}
        onClick={() => activateItem({ kind: 'bot', agent: bot })}
        className={`w-full px-2.5 py-2 rounded-[10px] flex items-center gap-2.5 text-left cursor-pointer transition ${
          isActive
            ? 'bg-[#1c1c1c0d] dark:bg-white/10'
            : 'hover:bg-[#1c1c1c08] dark:hover:bg-white/6'
        }`}
      >
        <RokBotLivingAvatar
          id={bot.id}
          name={bot.name}
          avatarStyle={(bot as { avatarStyle?: string }).avatarStyle}
          avatarShape={(bot as { avatarShape?: string }).avatarShape}
          avatarColor={(bot as { avatarColor?: string }).avatarColor}
          avatarUrl={bot.avatarUrl}
          avatarDataUrl={bot.avatarDataUrl}
          avatarVersion={(bot as { avatarVersion?: string | number | null }).avatarVersion}
          isGroup={bot.isGroup}
          memberAgents={members}
          size={28}
        />
        <div className="flex-1 min-w-0">
          <div className="text-[13.5px] font-medium truncate text-[var(--rok-text-primary)]">
            {highlightText(bot.name, query)}
          </div>
          <div className="text-[12px] text-[#8e8e93] truncate">
            {highlightText(
              (() => {
                const parsed = parseSidebarRichPreview({
                  lastEntry: bot.lastEntry,
                  lastMessagePreview: bot.lastMessagePreview,
                });
                const badgePrefix = parsed.mediaBadge
                  ? `[${
                      parsed.mediaBadge.kind === 'voice'
                        ? bi('语音', 'Voice', lang)
                        : parsed.mediaBadge.kind === 'voice-call'
                          ? bi('通话', 'Call', lang)
                          : parsed.mediaBadge.kind === 'image'
                            ? bi('图片', 'Photo', lang)
                            : parsed.mediaBadge.kind === 'video'
                              ? bi('视频', 'Video', lang)
                              : bi('文件', 'File', lang)
                    }${parsed.mediaBadge.count && parsed.mediaBadge.count > 1 ? ` ×${parsed.mediaBadge.count}` : ''}] `
                  : '';
                const cleanBody = stripMarkdownForPreview(parsed.text);
                return (
                  `${badgePrefix}${cleanBody}`.trim() ||
                  bot.title ||
                  (bot.isGroup ? bi('群聊', 'Group', lang) : 'Bot')
                );
              })(),
              query,
            )}
          </div>
        </div>
        {(bot.hasUnread || (bot.unreadCount ?? 0) > 0) && (
          <span className="w-2 h-2 rounded-full bg-[#1084FE] shrink-0" />
        )}
      </button>
    );
  };

  const renderFileRow = (item: SearchMediaItem, idx: number) => {
    const rowIdx = runningRowIdx++;
    const isActive = rowIdx === activeIndex;
    return (
      <div
        key={`${item.agentId}-${item.entryId}-${idx}`}
        data-testid={`search-file-hit-${item.entryId}`}
        data-active={isActive ? 'true' : 'false'}
        onMouseEnter={() => setActiveIndex(rowIdx)}
        className={`py-2 px-2.5 flex items-center gap-3 rounded-[10px] transition ${
          isActive
            ? 'bg-[#1c1c1c0d] dark:bg-white/10'
            : 'hover:bg-[#1c1c1c08] dark:hover:bg-white/6'
        }`}
      >
        <button
          type="button"
          onClick={() => activateItem({ kind: 'media', item })}
          className="flex-1 min-w-0 flex items-center gap-3 text-left cursor-pointer"
        >
          <div className="w-8 h-8 rounded-lg bg-[var(--rok-bg-surface-2)] flex items-center justify-center shrink-0">
            {renderMediaIcon(item)}
          </div>
          <div className="flex-1 min-w-0">
            <div className="text-[13.5px] font-medium truncate">
              {highlightText(item.fileName, query)}
            </div>
            <div className="text-[11.5px] text-[#8e8e93] truncate">
              {agentName(item.agentId)} · {item.mimeType || item.kind}
            </div>
          </div>
        </button>
        <button
          type="button"
          onClick={() => {
            jumpToTranscriptEntry(item.agentId, item.entryId);
            setOpen(false);
          }}
          className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[11px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] cursor-pointer shrink-0"
        >
          {bi('定位会话', 'Jump', lang)}
        </button>
      </div>
    );
  };

  const renderRoutineRow = (routine: RoutineHit) => {
    const rowIdx = runningRowIdx++;
    const isActive = rowIdx === activeIndex;
    const rawCron = routine.schedule?.cron || routine.cron || '';
    const scheduleText = formatRoutineTriggerSummary(
      {
        triggerType: routine.triggerType,
        cron: rawCron,
        schedule: routine.schedule,
        triggerDescription: routine.triggerDescription,
        eventTrigger: routine.eventTrigger,
      },
      lang,
    );
    return (
      <button
        key={`${routine.agentId}-${routine.id}`}
        type="button"
        data-testid={`search-routine-hit-${routine.id}`}
        data-active={isActive ? 'true' : 'false'}
        onMouseEnter={() => setActiveIndex(rowIdx)}
        onClick={() => activateItem({ kind: 'routine', routine })}
        className={`w-full py-2 px-2.5 flex items-center gap-2.5 text-left rounded-[10px] cursor-pointer transition ${
          isActive
            ? 'bg-[#1c1c1c0d] dark:bg-white/10'
            : 'hover:bg-[#1c1c1c08] dark:hover:bg-white/6'
        }`}
      >
        <div className="w-7 h-7 rounded-lg bg-[var(--rok-bg-surface-2)] flex items-center justify-center shrink-0">
          <Clock className="w-3.5 h-3.5 text-[var(--rok-text-secondary)]" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13.5px] font-medium truncate text-[var(--rok-text-primary)]">
              {highlightText(routine.name, query)}
            </span>
            <span
              className="text-[11px] text-[#8e8e93] shrink-0 truncate max-w-[180px]"
              title={rawCron || undefined}
            >
              {scheduleText}
            </span>
          </div>
          <div className="text-[11.5px] text-[#8e8e93] truncate">
            {routine.agentName || agentName(routine.agentId)}
            {routine.prompt ? ` · ` : ''}
            {routine.prompt ? highlightText(routine.prompt, query) : null}
          </div>
        </div>
      </button>
    );
  };

  const renderSettingRow = (hit: SettingsSearchHit) => {
    const rowIdx = runningRowIdx++;
    const isActive = rowIdx === activeIndex;
    const se = hit.entry;
    const title = bi(se.titleZh, se.titleEn, lang);
    const desc = bi(se.descZh, se.descEn, lang);
    const breadcrumb =
      se.kind === 'item'
        ? `${bi(se.groupZh, se.groupEn, lang)} › ${bi(se.sectionZh, se.sectionEn, lang)}`
        : bi(se.groupZh, se.groupEn, lang);
    return (
      <button
        key={se.id}
        type="button"
        data-testid={`search-setting-hit-${se.id}`}
        data-active={isActive ? 'true' : 'false'}
        onMouseEnter={() => setActiveIndex(rowIdx)}
        onClick={() => activateItem({ kind: 'setting', hit })}
        className={`w-full py-2 px-2.5 flex items-center gap-2.5 text-left rounded-[10px] cursor-pointer transition ${
          isActive
            ? 'bg-[#1c1c1c0d] dark:bg-white/10'
            : 'hover:bg-[#1c1c1c08] dark:hover:bg-white/6'
        }`}
      >
        <div className="w-7 h-7 rounded-lg bg-[var(--rok-bg-surface-2)] flex items-center justify-center shrink-0">
          <Settings className="w-3.5 h-3.5 text-[var(--rok-text-secondary)]" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13.5px] font-medium truncate text-[var(--rok-text-primary)]">
              {highlightText(title, query)}
            </span>
            <span className="text-[11px] text-[#8e8e93] shrink-0 max-w-[180px] truncate">
              {breadcrumb}
            </span>
          </div>
          <div className="text-[11.5px] text-[#8e8e93] truncate">
            {highlightText(desc, query)}
          </div>
        </div>
      </button>
    );
  };

  if (!open) return null;

  const tabsMeta: ReadonlyArray<{ id: SearchTab; zh: string; en: string; icon: React.ReactNode }> = [
    { id: 'all', zh: '全部', en: 'All', icon: <Sparkles className="w-3 h-3" /> },
    { id: 'bots', zh: 'Bot', en: 'Bots', icon: <Bot className="w-3 h-3" /> },
    { id: 'groups', zh: '群聊', en: 'Group chats', icon: <Users className="w-3 h-3" /> },
    { id: 'messages', zh: '消息', en: 'Messages', icon: <MessageSquare className="w-3 h-3" /> },
    { id: 'files', zh: '文件', en: 'Files', icon: <Layers className="w-3 h-3" /> },
    { id: 'routines', zh: '例行任务', en: 'Routines', icon: <Clock className="w-3 h-3" /> },
    { id: 'settings', zh: '设置', en: 'Settings', icon: <Settings className="w-3 h-3" /> },
  ];

  return (
    <div
      data-testid="search-dialog"
      className="rok-modal-backdrop rok-titlebar-no-drag fixed inset-0 z-50 flex items-start justify-center bg-black/28 pt-[11vh] px-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={bi('搜索 Bot、文件和操作', 'Search Bots, files & actions', lang)}
        onKeyDown={handleKeyDown}
        className="rok-spring-pop w-full max-w-[560px] max-h-[74vh] flex flex-col bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] rounded-[18px] shadow-[0_18px_48px_rgba(28,28,28,0.18)] overflow-hidden"
      >
        {/* Borderless top search input with explicit × clear button */}
        <div className="h-12 px-4 flex items-center gap-2.5 border-b border-[var(--rok-border-subtle)] shrink-0">
          <Search className="w-4 h-4 text-[#8e8e93] shrink-0" />
          <input
            ref={inputRef}
            data-testid="search-dialog-input"
            type="text"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={bi('搜索 Bot、文件和操作', 'Search Bots, files & actions', lang)}
            className="flex-1 bg-transparent text-[14.5px] text-[var(--rok-text-primary)] outline-none placeholder:text-[#8e8e93]"
          />
          {query.length > 0 && (
            <button
              type="button"
              data-testid="search-clear-btn"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              aria-label={bi('清除搜索', 'Clear search', lang)}
              className="w-5 h-5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] flex items-center justify-center text-[var(--rok-text-secondary)] cursor-pointer shrink-0 transition"
            >
              <X className="w-3 h-3" />
            </button>
          )}
          <kbd className="hidden sm:inline-flex items-center px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] text-[10.5px] font-mono text-[#8e8e93]">
            Tab
          </kbd>
        </div>

        {/* Scope filter tabs */}
        <div className="px-3 pt-2 pb-1.5 flex items-center justify-between gap-2 border-b border-[var(--rok-border-subtle)] overflow-x-auto rok-no-scrollbar shrink-0">
          <div className="flex items-center gap-1">
            {tabsMeta.map((t) => (
              <button
                key={t.id}
                type="button"
                data-testid={`search-tab-${t.id}`}
                onClick={() => setTab(t.id)}
                className={`h-7 px-2.5 rounded-full text-[12px] font-medium flex items-center gap-1 cursor-pointer transition whitespace-nowrap shrink-0 ${
                  tab === t.id
                    ? 'bg-[#1c1c1c14] dark:bg-white/15 text-[var(--rok-text-primary)] font-semibold'
                    : 'text-[#8e8e93] hover:bg-[#1c1c1c0a] dark:hover:bg-white/6'
                }`}
              >
                {t.icon}
                <span>{bi(t.zh, t.en, lang)}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Media kind filter pills */}
        {tab === 'files' && (
          <div
            data-testid="search-media-kind-pills"
            className="px-3 pt-2 flex items-center gap-1.5 flex-wrap shrink-0"
          >
            {MEDIA_FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                data-testid={`search-media-kind-${f.id}`}
                onClick={() => setMediaKind(f.id)}
                className={`h-7 px-2.5 rounded-full text-[11.5px] font-semibold cursor-pointer transition ${
                  mediaKind === f.id
                    ? 'bg-[var(--rok-blue-accent)] text-white'
                    : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]'
                }`}
              >
                {bi(f.zh, f.en, lang)}
              </button>
            ))}
          </div>
        )}

        {/* Retryable error banner */}
        {errorMsg && (
          <div
            data-testid="search-error-banner"
            role="alert"
            className="mx-3 mt-2 px-3 py-2 rounded-[12px] bg-[var(--rok-danger)]/10 border border-[var(--rok-danger)]/30 text-[12.5px] text-[var(--rok-danger)] flex items-center justify-between gap-2 shrink-0"
          >
            <span className="flex items-center gap-1.5 min-w-0 truncate">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{errorMsg}</span>
            </span>
            <button
              type="button"
              data-testid="search-retry-btn"
              onClick={() => setRetryTick((t) => t + 1)}
              className="h-6 px-2.5 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-danger)]/40 text-[11.5px] font-semibold flex items-center gap-1 cursor-pointer shrink-0"
            >
              <RefreshCw className="w-3 h-3" />
              <span>{bi('重试', 'Retry', lang)}</span>
            </button>
          </div>
        )}

        <div className="p-2 overflow-y-auto flex-1 space-y-1">
          {/* Quick Command Palette Actions */}
          {tab === 'all' && (
            (() => {
              const qTrim = query.trim();
              const rawActions = [
                {
                  id: 'toggle-rail',
                  label: bi('切换 88px 侧边图标栏 (⌘B)', 'Toggle 88px Sidebar Rail (⌘B)', lang),
                  run: () => {
                    toggleSidebarCollapsed();
                    setOpen(false);
                  },
                },
                {
                  id: 'toggle-stage',
                  label: bi('切换右侧舞台面板 (⌘\\)', 'Toggle Right Stage Pane (⌘\\)', lang),
                  run: () => {
                    toggleRightPanel();
                    setOpen(false);
                  },
                },
                {
                  id: 'new-bot',
                  label: bi('新建 Bot (⌘N)', 'New Bot (⌘N)', lang),
                  run: () => {
                    setOpen(false);
                    setNewBotOpen(true);
                  },
                },
                {
                  id: 'tasks-hub',
                  label: bi('任务与线程中心', 'Tasks & Threads Hub', lang),
                  run: () => {
                    setOpen(false);
                    setTasksHubOpen(true);
                  },
                },
                {
                  id: 'trays',
                  label: bi('异常与托盘通知中心', 'Failures & Trays Center', lang),
                  run: () => {
                    setOpen(false);
                    setTraysOpen(true);
                  },
                },
                {
                  id: 'templates',
                  label: bi('Bot 模板导入 / 导出', 'Bot Templates', lang),
                  run: () => {
                    setOpen(false);
                    setTemplatesOpen(true);
                  },
                },
                {
                  id: 'shortcuts',
                  label: bi('键盘快捷键 (⌘/)', 'Keyboard Shortcuts (⌘/)', lang),
                  run: () => {
                    setOpen(false);
                    setShortcutsOpen(true);
                  },
                },
                {
                  id: 'host-admin',
                  label: bi('打开 Host Admin 管理后台 (/admin/)', 'Open Host Admin (/admin/)', lang),
                  run: () => {
                    setOpen(false);
                    void openHostAdminUrl(activeAccount?.gatewayUrl);
                  },
                },
                {
                  id: 'settings',
                  label: bi('打开设置', 'Open Settings', lang),
                  run: () => {
                    setOpen(false);
                    openSettings('account');
                  },
                },
              ];
              const actions = qTrim
                ? rawActions
                    .map((a) => ({
                      action: a,
                      score: fuzzyScoreFields(
                        [
                          { text: a.label, weight: 4 },
                          { text: a.id.replace(/-/g, ' '), weight: 2 },
                        ],
                        qTrim,
                      ),
                    }))
                    .filter((x) => x.score > 0)
                    .sort((a, b) => b.score - a.score)
                    .map((x) => x.action)
                : rawActions;
              if (actions.length === 0) return null;
              return (
                <div data-testid="search-command-actions" className="pb-1">
                  <div className="px-2.5 pt-1 pb-0.5 text-[11px] font-medium text-[#8e8e93]">
                    {bi('快捷指令', 'Commands', lang)}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1 px-1">
                    {actions.slice(0, qTrim ? 6 : 4).map((act) => (
                      <button
                        key={act.id}
                        type="button"
                        data-testid={`command-action-${act.id}`}
                        onClick={act.run}
                        className="px-2.5 py-1.5 rounded-[9px] text-left text-[12.5px] bg-[var(--rok-bg-surface-2)]/70 hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] truncate cursor-pointer"
                      >
                        {act.label}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })()
          )}
          {/* Instant local Bots & Groups quick-jump section (top of All tab) */}
          {tab === 'all' && matchingBotsAll.length > 0 && (
            <div data-testid="search-bots-section" className="space-y-0.5">
              {query.trim().length > 0 && (
                <div className="px-2.5 pt-1 pb-0.5 text-[11px] font-medium text-[#8e8e93]">
                  {bi('Bot 与群聊', 'Bots & Groups', lang)}
                </div>
              )}
              {matchingBotsAll.map(renderBotRow)}
            </div>
          )}

          {/* Settings section in All tab (when query present and hits exist) */}
          {tab === 'all' && query.trim().length > 0 && allTabSettings.length > 0 && (
            <div data-testid="search-all-settings-section" className="space-y-0.5">
              <div className="px-2.5 pt-2 pb-0.5 text-[11px] font-medium text-[#8e8e93]">
                {bi('设置', 'Settings', lang)}
              </div>
              {allTabSettings.map(renderSettingRow)}
            </div>
          )}

          {/* Dedicated Settings tab */}
          {tab === 'settings' && (
            <div data-testid="search-settings-section" className="space-y-0.5">
              {matchingSettings.length === 0 ? (
                <div className="py-8 text-center text-[13px] text-[#8e8e93]">
                  {bi('未找到匹配的设置项', 'No matching settings', lang)}
                </div>
              ) : (
                matchingSettings.map(renderSettingRow)
              )}
            </div>
          )}

          {/* Dedicated Bots tab */}
          {tab === 'bots' && (
            <div data-testid="search-bots-tab-section" className="space-y-0.5">
              {matchingSingleBots.length === 0 ? (
                <div className="py-8 text-center text-[13px] text-[#8e8e93]">
                  {bi('未找到匹配的 Bot', 'No matching Bots', lang)}
                </div>
              ) : (
                matchingSingleBots.map(renderBotRow)
              )}
            </div>
          )}

          {/* Dedicated Group chats tab */}
          {tab === 'groups' && (
            <div data-testid="search-groups-tab-section" className="space-y-0.5">
              {matchingGroups.length === 0 ? (
                <div className="py-8 text-center text-[13px] text-[#8e8e93]">
                  {bi('未找到匹配的群聊', 'No matching group chats', lang)}
                </div>
              ) : (
                matchingGroups.map(renderBotRow)
              )}
            </div>
          )}

          {/* Messages section (shown in 'all' when query present, or 'messages' tab) */}
          {(tab === 'messages' || (tab === 'all' && query.trim().length > 0)) && (
            <div data-testid="search-messages-section" className="space-y-0.5">
              {tab === 'all' && (
                <div className="px-2.5 pt-2 pb-0.5 text-[11px] font-medium text-[#8e8e93]">
                  {bi('消息记录', 'Messages', lang)}
                </div>
              )}
              {loading ? (
                <div className="py-6 flex items-center justify-center gap-2 text-[13px] text-[#8e8e93]">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>{bi('搜索中…', 'Searching…', lang)}</span>
                </div>
              ) : msgResults.length === 0 ? (
                !errorMsg && (
                  <div className="py-6 text-center text-[13px] text-[#8e8e93]">
                    {query.trim()
                      ? bi('未找到匹配消息', 'No matching messages', lang)
                      : bi('输入关键词开始搜索消息', 'Enter keywords to search messages', lang)}
                  </div>
                )
              ) : (
                <>
                  <div className="space-y-0.5">
                    {msgResults.map((item, idx) => {
                      const rowIdx = runningRowIdx++;
                      const isActive = rowIdx === activeIndex;
                      return (
                        <button
                          key={`${item.agentId}-${item.entryId ?? idx}`}
                          type="button"
                          data-testid={`search-msg-hit-${item.entryId ?? idx}`}
                          data-active={isActive ? 'true' : 'false'}
                          onMouseEnter={() => setActiveIndex(rowIdx)}
                          onClick={() => activateItem({ kind: 'message', hit: item })}
                          className={`w-full py-2 px-2.5 text-left rounded-[10px] cursor-pointer transition ${
                            isActive
                              ? 'bg-[#1c1c1c0d] dark:bg-white/10'
                              : 'hover:bg-[#1c1c1c08] dark:hover:bg-white/6'
                          }`}
                        >
                          <div className="flex items-center justify-between text-[12px] text-[#8e8e93]">
                            <span className="font-semibold text-[var(--rok-text-primary)] truncate">
                              {agentName(item.agentId)}
                            </span>
                            <span className="shrink-0">{formatListTime(item.timestampMs, lang)}</span>
                          </div>
                          <p className="text-[12.5px] text-[var(--rok-text-secondary)] line-clamp-2 mt-0.5">
                            {highlightText(item.snippet ?? '', query)}
                          </p>
                        </button>
                      );
                    })}
                  </div>

                  {msgCursor && (
                    <div className="pt-2 flex justify-center">
                      <button
                        type="button"
                        data-testid="search-messages-load-more"
                        disabled={loadingMoreMsgs}
                        onClick={() => void handleLoadMoreMessages()}
                        className="h-8 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        {loadingMoreMsgs && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        <span>{bi('搜索更早消息…', 'Search older...', lang)}</span>
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Files section in All tab (when query present and hits exist) */}
          {tab === 'all' && query.trim().length > 0 && allTabFiles.length > 0 && (
            <div data-testid="search-all-files-section" className="space-y-0.5">
              <div className="px-2.5 pt-2 pb-0.5 text-[11px] font-medium text-[#8e8e93]">
                {bi('文件与媒体', 'Files', lang)}
              </div>
              {allTabFiles.map(renderFileRow)}
            </div>
          )}

          {/* Routines section in All tab (when query present and hits exist) */}
          {tab === 'all' && query.trim().length > 0 && allTabRoutines.length > 0 && (
            <div data-testid="search-all-routines-section" className="space-y-0.5">
              <div className="px-2.5 pt-2 pb-0.5 text-[11px] font-medium text-[#8e8e93]">
                {bi('例行任务', 'Routines', lang)}
              </div>
              {allTabRoutines.map(renderRoutineRow)}
            </div>
          )}

          {/* Files & Media tab */}
          {tab === 'files' && (
            <div data-testid="search-files-section" className="space-y-1">
              {loading ? (
                <div className="py-8 flex items-center justify-center gap-2 text-[13px] text-[#8e8e93]">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>{bi('搜索中…', 'Searching…', lang)}</span>
                </div>
              ) : fileResults.length === 0 ? (
                !errorMsg && (
                  <div className="py-8 text-center text-[13px] text-[#8e8e93]">
                    {bi('未找到文件或媒体', 'No files or media found', lang)}
                  </div>
                )
              ) : (
                <>
                  <div className="space-y-0.5">
                    {fileResults.map(renderFileRow)}
                  </div>

                  {fileCursor && (
                    <div className="pt-2 flex justify-center">
                      <button
                        type="button"
                        data-testid="search-media-load-more"
                        disabled={loadingMoreMedia}
                        onClick={() => void handleLoadMoreMedia()}
                        className="h-8 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        {loadingMoreMedia && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        <span>{bi('加载更多', 'Load more', lang)}</span>
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Routines tab */}
          {tab === 'routines' && (
            <div data-testid="search-routines-section" className="space-y-0.5">
              {loading ? (
                <div className="py-8 flex items-center justify-center gap-2 text-[13px] text-[#8e8e93]">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>{bi('搜索中…', 'Searching…', lang)}</span>
                </div>
              ) : matchingRoutines.length === 0 ? (
                !errorMsg && (
                  <div className="py-8 text-center text-[13px] text-[#8e8e93]">
                    {bi('未找到匹配的例行任务', 'No matching routines', lang)}
                  </div>
                )
              ) : (
                matchingRoutines.map(renderRoutineRow)
              )}
            </div>
          )}

          {tab === 'all' && matchingBotsAll.length === 0 && !query.trim() && (
            <div className="py-8 text-center text-[13px] text-[#8e8e93]">
              {bi('输入关键词搜索 Bot、消息或文件', 'Type to search Bots, messages, or files', lang)}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
