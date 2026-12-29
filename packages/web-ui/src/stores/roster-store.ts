import { create } from 'zustand';
import type { AgentSummary, SidebarSection } from '@rokbot/protocol';
import type { SectionCollapseState } from '@/storage/local-cache';
import { api } from '@/transport';
import { useSessionStore } from './session-store';
import { useUiStore } from './ui-store';

export type RosterGroupKey = 'pending' | 'running' | 'unread' | 'read';
export type ListArrangement = 'lastMessage' | 'official';

type BeforeSelectAgentHook = (agentId: string, agent: AgentSummary | undefined) => void;
// Use hoisted `var` without an initializer so circular ESM imports calling registerBeforeSelectAgentHook never hit TDZ or get clobbered.
// eslint-disable-next-line no-var
var beforeSelectAgentHook: BeforeSelectAgentHook | null | undefined;
export function registerBeforeSelectAgentHook(hook: BeforeSelectAgentHook | null): void {
  beforeSelectAgentHook = hook;
}

export const LIST_ARRANGEMENT_STORAGE_KEY = 'rokbot.listArrangement';

function tryGetSessionCache() {
  try {
    return typeof useSessionStore === 'function' ? useSessionStore.getState()?.cache ?? null : null;
  } catch {
    return null;
  }
}

export function readStoredListArrangement(): ListArrangement {
  const cache = tryGetSessionCache();
  if (cache) {
    return cache.readListArrangement();
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved =
        window.localStorage.getItem(LIST_ARRANGEMENT_STORAGE_KEY) ??
        window.localStorage.getItem('rokbot.listArrangement.v1');
      if (saved === 'official' || saved === 'lastMessage') {
        return saved;
      }
    }
  } catch {
    // ignore storage errors
  }
  return 'official';
}

function writeStoredListArrangement(mode: ListArrangement): void {
  const cache = tryGetSessionCache();
  if (cache) {
    cache.writeListArrangement(mode);
    return;
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(LIST_ARRANGEMENT_STORAGE_KEY, mode);
    }
  } catch {
    // ignore storage errors
  }
}

function notifyDesktopViewingAgent(agentId: string | null): void {
  if (typeof window === 'undefined') return;
  const winBridge = (
    window.rokbot?.window as
      | { setViewingAgent?: (id: string | null) => void | Promise<void> }
      | undefined
  );
  try {
    void winBridge?.setViewingAgent?.(agentId);
  } catch {
    // ignore
  }
}

/**
 * Classifies an agent into one of the 4 sidebar groups per UX_SPEC §3.2 (first match wins):
 * 1. pending: pendingAction != null OR awaitingUserResponse != null
 * 2. running: isRunning || isComposingMessage
 * 3. unread: hasUnread || unreadCount > 0 || (lastMessageAt > lastViewedAt && lastMessageAuthorId !== 'user')
 * 4. read: everything else
 */
export function classifyAgentGroup(agent: AgentSummary): RosterGroupKey {
  if (agent.pendingAction != null || agent.awaitingUserResponse != null) {
    return 'pending';
  }
  const ap =
    agent.activeProgress && typeof agent.activeProgress === 'object'
      ? (agent.activeProgress as { runningWorkers?: unknown; runningJobs?: unknown })
      : null;
  const activeBg =
    (typeof ap?.runningWorkers === 'number' && Number.isFinite(ap.runningWorkers) && ap.runningWorkers > 0
      ? ap.runningWorkers
      : 0) +
    (typeof ap?.runningJobs === 'number' && Number.isFinite(ap.runningJobs) && ap.runningJobs > 0
      ? ap.runningJobs
      : 0);
  if (agent.isRunning || agent.isComposingMessage || activeBg > 0) {
    return 'running';
  }
  const lastMsgAt = agent.lastMessageAt ?? 0;
  const lastViewed = agent.lastViewedAt ?? 0;
  const botSpokeNewer =
    lastMsgAt > lastViewed &&
    agent.lastMessageAuthorId !== 'user' &&
    agent.lastMessagePreviewSource !== 'user';
  if (agent.hasUnread || (agent.unreadCount ?? 0) > 0 || botSpokeNewer) {
    return 'unread';
  }
  return 'read';
}

export function sortAgentsWithinGroup(
  items: AgentSummary[],
  pinnedIds: readonly string[],
): AgentSummary[] {
  const pinOrder = new Map<string, number>();
  pinnedIds.forEach((id, idx) => pinOrder.set(id, idx));

  return [...items].sort((a, b) => {
    const aPin = pinOrder.get(a.id);
    const bPin = pinOrder.get(b.id);
    if (aPin !== undefined && bPin !== undefined) return aPin - bPin;
    if (aPin !== undefined) return -1;
    if (bPin !== undefined) return 1;

    const aTs = a.lastMessageAt ?? a.lastActivityAt ?? a.updatedAtMs ?? a.updatedAt ?? 0;
    const bTs = b.lastMessageAt ?? b.lastActivityAt ?? b.updatedAtMs ?? b.updatedAt ?? 0;
    if (bTs !== aTs) return bTs - aTs;
    return a.name.localeCompare(b.name);
  });
}

export function groupAgentsForSidebar(
  agents: readonly AgentSummary[],
  pinnedIds: readonly string[],
  filterQuery = '',
): Record<RosterGroupKey, AgentSummary[]> {
  const q = filterQuery.trim().toLowerCase();
  const visible = agents.filter((a) => {
    if (a.isHiddenFromSidebar) return false;
    if (!q) return true;
    return (
      a.name.toLowerCase().includes(q) ||
      (a.title ?? '').toLowerCase().includes(q) ||
      (a.lastMessagePreview ?? '').toLowerCase().includes(q)
    );
  });

  const buckets: Record<RosterGroupKey, AgentSummary[]> = {
    pending: [],
    running: [],
    unread: [],
    read: [],
  };

  for (const agent of visible) {
    buckets[classifyAgentGroup(agent)].push(agent);
  }

  return {
    pending: sortAgentsWithinGroup(buckets.pending, pinnedIds),
    running: sortAgentsWithinGroup(buckets.running, pinnedIds),
    unread: sortAgentsWithinGroup(buckets.unread, pinnedIds),
    read: sortAgentsWithinGroup(buckets.read, pinnedIds),
  };
}

export function flatAgentsForSidebar(
  agents: readonly AgentSummary[],
  pinnedIds: readonly string[],
  filterQuery = '',
): AgentSummary[] {
  const q = filterQuery.trim().toLowerCase();
  const visible = agents.filter((a) => {
    if (a.isHiddenFromSidebar) return false;
    if (!q) return true;
    return (
      a.name.toLowerCase().includes(q) ||
      (a.title ?? '').toLowerCase().includes(q) ||
      (a.lastMessagePreview ?? '').toLowerCase().includes(q)
    );
  });
  return sortAgentsWithinGroup(visible, pinnedIds);
}

export interface OfficialBotSections {
  pinned: AgentSummary[];
  custom: Array<{ section: SidebarSection; items: AgentSummary[] }>;
  others: AgentSummary[];
}

export function selectPinnedAgentsForSidebar(
  agents: readonly AgentSummary[],
  pinnedIds: readonly string[],
  filterQuery = '',
): AgentSummary[] {
  const q = filterQuery.trim().toLowerCase();
  const visibleById = new Map<string, AgentSummary>();
  for (const a of agents) {
    if (a.isHiddenFromSidebar) continue;
    if (
      q &&
      !a.name.toLowerCase().includes(q) &&
      !(a.title ?? '').toLowerCase().includes(q) &&
      !(a.lastMessagePreview ?? '').toLowerCase().includes(q)
    ) {
      continue;
    }
    visibleById.set(a.id, a);
  }
  const pinned: AgentSummary[] = [];
  const seen = new Set<string>();
  for (const id of pinnedIds) {
    if (seen.has(id)) continue;
    const found = visibleById.get(id);
    if (found) {
      seen.add(id);
      pinned.push(found);
    }
  }
  return pinned;
}

export function buildOfficialBotSections(
  agents: readonly AgentSummary[],
  pinnedIds: readonly string[],
  sidebarSections: readonly SidebarSection[],
  filterQuery = '',
): OfficialBotSections {
  const q = filterQuery.trim().toLowerCase();
  const visible = agents.filter((a) => {
    if (a.isHiddenFromSidebar) return false;
    if (!q) return true;
    return (
      a.name.toLowerCase().includes(q) ||
      (a.title ?? '').toLowerCase().includes(q) ||
      (a.lastMessagePreview ?? '').toLowerCase().includes(q)
    );
  });

  const visibleById = new Map<string, AgentSummary>();
  for (const a of visible) visibleById.set(a.id, a);

  const pinnedSet = new Set(pinnedIds);
  const pinned = selectPinnedAgentsForSidebar(agents, pinnedIds, filterQuery);

  const assignedIds = new Set<string>(pinned.map((a) => a.id));
  const custom = sidebarSections.map((section) => {
    const items: AgentSummary[] = [];
    for (const id of section.agentIds ?? []) {
      const found = visibleById.get(id);
      if (found) {
        items.push(found);
        assignedIds.add(id);
      }
    }
    return { section, items };
  });

  const others = sortAgentsWithinGroup(
    visible.filter((a) => !assignedIds.has(a.id) && !pinnedSet.has(a.id)),
    [],
  );

  return { pinned, custom, others };
}

interface RosterState {
  agents: AgentSummary[];
  selectedAgentId: string | null;
  manualUnreadAgentIds: Record<string, boolean>;
  collapsedSections: SectionCollapseState;
  draftPreviews: Record<string, string>;
  loading: boolean;
  offline: boolean;
  snapshotStale: boolean;
  sidebarFilter: string;
  listArrangement: ListArrangement;

  hydrateFromCache: () => void;
  loadAgents: () => Promise<void>;
  replaceAgents: (agents: AgentSummary[]) => void;
  upsertAgent: (agent: AgentSummary) => void;
  removeAgent: (id: string) => void;
  selectAgent: (id: string | null) => void;
  setAgentManualUnread: (id: string, unread: boolean) => void;
  toggleSection: (key: RosterGroupKey) => void;
  toggleCustomSection: (sectionKey: string, currentCollapsed?: boolean) => void;
  pruneCustomSectionCollapse: (sectionKey: string) => void;
  setSidebarFilter: (q: string) => void;
  setListArrangement: (mode: ListArrangement) => void;
  toggleListArrangement: () => ListArrangement;
  refreshDraftPreviews: () => void;
  setDraftPreview: (agentId: string, preview: string | null) => void;
  togglePin: (agentId: string) => Promise<void>;
  createBot: (body: {
    name: string;
    title?: string;
    description?: string;
    avatarShape?: string;
    avatarColor?: string;
    avatarStyle?: string;
  }) => Promise<AgentSummary>;
  createGroup: (body: { name?: string; memberAgentIds: string[] }) => Promise<AgentSummary>;
  deleteAgents: (ids: string[]) => Promise<void>;
  markAllAgentsRead: () => Promise<void>;
}

let snapshotTimer: ReturnType<typeof setTimeout> | null = null;
let snapshotIdleId: number | null = null;

function cancelScheduledSnapshot(): void {
  if (snapshotTimer) {
    clearTimeout(snapshotTimer);
    snapshotTimer = null;
  }
  if (snapshotIdleId !== null && typeof window !== 'undefined' && 'cancelIdleCallback' in window) {
    (window as Window & { cancelIdleCallback: (id: number) => void }).cancelIdleCallback(snapshotIdleId);
    snapshotIdleId = null;
  }
}
let lastPendingAgents: AgentSummary[] | null = null;
let unloadFlushRegistered = false;

function writeHomeSnapshotImmediate(agents: AgentSummary[]): void {
  const session = useSessionStore.getState();
  session.cache?.writeHomeSnapshot({
    agents,
    hostSettings: {
      pinnedAgentIds: session.hostSettings.pinnedAgentIds ?? [],
      sidebarSections: session.hostSettings.sidebarSections ?? [],
    },
    profile: {
      displayName: session.profile.displayName,
      avatarDataUrl: session.profile.avatarDataUrl ?? null,
    },
  });
}

export function resetRosterRuntime(): void {
  cancelScheduledSnapshot();
  lastPendingAgents = null;
}

export function flushHomeSnapshotNow(): void {
  cancelScheduledSnapshot();
  const agents = lastPendingAgents ?? useRosterStore.getState().agents;
  lastPendingAgents = null;
  if (agents.length > 0) {
    writeHomeSnapshotImmediate(agents);
  }
}

function scheduleSnapshotWrite(agents: AgentSummary[]): void {
  lastPendingAgents = agents;
  if (!unloadFlushRegistered && typeof window !== 'undefined') {
    unloadFlushRegistered = true;
    const onExit = () => flushHomeSnapshotNow();
    window.addEventListener('beforeunload', onExit);
    window.addEventListener('pagehide', onExit);
  }
  cancelScheduledSnapshot();
  const runWrite = () => {
    snapshotTimer = null;
    snapshotIdleId = null;
    const toWrite = lastPendingAgents ?? agents;
    lastPendingAgents = null;
    writeHomeSnapshotImmediate(toWrite);
  };
  if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
    snapshotIdleId = (
      window as Window & {
        requestIdleCallback: (cb: () => void, opts?: { timeout?: number }) => number;
      }
    ).requestIdleCallback(runWrite, { timeout: 2000 });
  } else {
    snapshotTimer = setTimeout(runWrite, 600);
  }
}

export function isAgentActivelyViewed(
  agentId: string | null | undefined,
  state?: { selectedAgentId: string | null; manualUnreadAgentIds?: Record<string, boolean> },
): boolean {
  if (!agentId) return false;
  const s = state ?? useRosterStore.getState();
  if (s.selectedAgentId !== agentId) return false;
  if (s.manualUnreadAgentIds?.[agentId]) return false;
  if (typeof document !== 'undefined') {
    if (document.hidden) return false;
    if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false;
  }
  if (typeof window !== 'undefined' && window.innerWidth < 768) {
    if (useUiStore.getState().mobileView !== 'chat') return false;
  }
  return true;
}

export function sanitizeViewedAgent(agent: AgentSummary, isViewed: boolean): AgentSummary {
  if (!isViewed) return agent;
  const needsClear =
    Boolean(agent.hasUnread) ||
    (agent.unreadCount ?? 0) > 0 ||
    (agent.lastMessageAt ?? 0) > (agent.lastViewedAt ?? 0);
  if (!needsClear) return agent;
  return {
    ...agent,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAt: Math.max(Date.now(), agent.lastViewedAt ?? 0, agent.lastMessageAt ?? 0),
  };
}

const DEEP_EQUAL_AGENT_KEYS = new Set<string>([
  'activeProgress',
  'pendingAction',
  'awaitingUserResponse',
  'lastEntry',
  'memberIds',
]);

export function agentSummaryEqual(a: AgentSummary, b: AgentSummary): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a) as (keyof AgentSummary)[];
  const bKeys = Object.keys(b) as (keyof AgentSummary)[];
  if (aKeys.length !== bKeys.length) return false;
  for (const k of bKeys) {
    const va = a[k];
    const vb = b[k];
    if (Object.is(va, vb)) continue;
    if (
      DEEP_EQUAL_AGENT_KEYS.has(k as string) &&
      va !== null &&
      vb !== null &&
      typeof va === 'object' &&
      typeof vb === 'object'
    ) {
      try {
        if (JSON.stringify(va) === JSON.stringify(vb)) continue;
      } catch {
        return false;
      }
    }
    return false;
  }
  return true;
}

export const useRosterStore = create<RosterState>((set, get) => ({
  agents: [],
  selectedAgentId: null,
  manualUnreadAgentIds: {},
  collapsedSections: {
    pending: false,
    running: false,
    unread: false,
    read: false,
    custom: {},
  },
  draftPreviews: {},
  loading: false,
  offline: false,
  snapshotStale: false,
  sidebarFilter: '',
  listArrangement: readStoredListArrangement(),

  hydrateFromCache: () => {
    const cache = useSessionStore.getState().cache;
    if (!cache) {
      set({
        agents: [],
        selectedAgentId: null,
        snapshotStale: false,
        collapsedSections: {
          pending: false,
          running: false,
          unread: false,
          read: false,
          custom: {},
        },
        draftPreviews: {},
        listArrangement: readStoredListArrangement(),
      });
      return;
    }
    const snapRes = cache.readHomeSnapshot();
    const agents = snapRes?.snapshot.agents ?? [];
    const readCount = agents.filter((a) => classifyAgentGroup(a) === 'read').length;
    const rememberedId = cache.readLastSelectedAgentId();
    const curSelected = get().selectedAgentId;
    const nextSelected =
      (curSelected && agents.some((a) => a.id === curSelected))
        ? curSelected
        : (rememberedId && agents.some((a) => a.id === rememberedId))
          ? rememberedId
          : agents.find((a) => a.isActive)?.id ??
            agents.find((a) => !a.isHiddenFromSidebar)?.id ??
            agents[0]?.id ??
            null;
    set({
      agents,
      selectedAgentId: nextSelected,
      snapshotStale: snapRes?.isStale7d ?? false,
      collapsedSections: cache.readSections(readCount),
      draftPreviews: cache.listDraftPreviews(),
      listArrangement: cache.readListArrangement(),
    });
  },

  loadAgents: async () => {
    if (get().agents.length === 0) {
      set({ loading: true });
    }
    try {
      const agents = await api.listAgents();
      const cache = useSessionStore.getState().cache;
      const readCount = agents.filter((a) => classifyAgentGroup(a) === 'read').length;
      const collapsedSections = cache
        ? cache.readSections(readCount)
        : get().collapsedSections;

      set((s) => {
        const rememberedId = cache?.readLastSelectedAgentId() ?? null;
        const nextSelected =
          s.selectedAgentId && agents.some((a) => a.id === s.selectedAgentId)
            ? s.selectedAgentId
            : rememberedId && agents.some((a) => a.id === rememberedId)
              ? rememberedId
              : agents.find((a) => a.isActive)?.id ??
                agents.find((a) => !a.isHiddenFromSidebar)?.id ??
                agents[0]?.id ??
                null;
        if (nextSelected && cache) {
          cache.writeLastSelectedAgentId(nextSelected);
        }
        const sanitized = agents.map((a) =>
          sanitizeViewedAgent(
            a,
            isAgentActivelyViewed(a.id, { selectedAgentId: nextSelected, manualUnreadAgentIds: s.manualUnreadAgentIds }),
          ),
        );
        scheduleSnapshotWrite(sanitized);
        return {
          agents: sanitized,
          loading: false,
          offline: false,
          snapshotStale: false,
          collapsedSections,
          draftPreviews: cache ? cache.listDraftPreviews() : s.draftPreviews,
          selectedAgentId: nextSelected,
        };
      });
      flushHomeSnapshotNow();
    } catch {
      set({ loading: false, offline: true });
    }
  },

  replaceAgents: (agents) => {
    const cache = useSessionStore.getState().cache;
    set((s) => {
      const rememberedId = cache?.readLastSelectedAgentId() ?? null;
      const nextSelected =
        s.selectedAgentId && agents.some((a) => a.id === s.selectedAgentId)
          ? s.selectedAgentId
          : rememberedId && agents.some((a) => a.id === rememberedId)
            ? rememberedId
            : agents.find((a) => a.isActive)?.id ??
              agents.find((a) => !a.isHiddenFromSidebar)?.id ??
              agents[0]?.id ??
              null;
      if (nextSelected && nextSelected !== s.selectedAgentId && cache) {
        cache.writeLastSelectedAgentId(nextSelected);
      }
      const prevById = new Map<string, AgentSummary>();
      for (const prev of s.agents) prevById.set(prev.id, prev);
      let allSame = agents.length === s.agents.length;
      const sanitized = agents.map((a, idx) => {
        const cleaned = sanitizeViewedAgent(
          a,
          isAgentActivelyViewed(a.id, {
            selectedAgentId: nextSelected,
            manualUnreadAgentIds: s.manualUnreadAgentIds,
          }),
        );
        const prev = prevById.get(cleaned.id);
        const kept = prev && agentSummaryEqual(prev, cleaned) ? prev : cleaned;
        if (kept !== s.agents[idx]) allSame = false;
        return kept;
      });
      if (allSame && nextSelected === s.selectedAgentId) {
        return s.offline ? { offline: false } : s;
      }
      scheduleSnapshotWrite(sanitized);
      return {
        agents: sanitized,
        offline: false,
        selectedAgentId: nextSelected,
      };
    });
  },

  upsertAgent: (agent) => {
    set((s) => {
      const cleanAgent = sanitizeViewedAgent(
        agent,
        isAgentActivelyViewed(agent.id, {
          selectedAgentId: s.selectedAgentId,
          manualUnreadAgentIds: s.manualUnreadAgentIds,
        }),
      );
      const idx = s.agents.findIndex((a) => a.id === cleanAgent.id);
      if (idx !== -1 && agentSummaryEqual(s.agents[idx]!, cleanAgent)) {
        return s.offline ? { offline: false } : s;
      }
      const next = idx === -1 ? [cleanAgent, ...s.agents] : s.agents.map((a) => (a.id === cleanAgent.id ? cleanAgent : a));
      scheduleSnapshotWrite(next);
      return { agents: next, offline: false };
    });
  },

  removeAgent: (id) => {
    const cache = useSessionStore.getState().cache;
    cache?.purgeAgent(id);
    set((s) => {
      const next = s.agents.filter((a) => a.id !== id);
      const { [id]: _, ...restDrafts } = s.draftPreviews;
      scheduleSnapshotWrite(next);
      return {
        agents: next,
        draftPreviews: restDrafts,
        selectedAgentId: s.selectedAgentId === id ? next[0]?.id ?? null : s.selectedAgentId,
      };
    });
  },

  selectAgent: (id) => {
    const targetBefore = id ? get().agents.find((a) => a.id === id) : undefined;
    if (id) {
      // Synchronously prime transcript/draft cache before React paints Frame 0 of the selected Bot.
      beforeSelectAgentHook?.(id, targetBefore);
    }
    const targetWasUnread = Boolean(
      targetBefore &&
        (targetBefore.hasUnread ||
          (targetBefore.unreadCount ?? 0) > 0 ||
          get().manualUnreadAgentIds[id!]),
    );
    set((s) => {
      const nextManual = id && s.manualUnreadAgentIds[id]
        ? Object.fromEntries(Object.entries(s.manualUnreadAgentIds).filter(([k]) => k !== id))
        : s.manualUnreadAgentIds;
      let changed = false;
      const nextAgents = id
        ? s.agents.map((a) => {
            if (a.id !== id) return a;
            const cleaned = sanitizeViewedAgent(a, true);
            if (
              cleaned.hasUnread !== a.hasUnread ||
              cleaned.unreadCount !== a.unreadCount ||
              cleaned.lastViewedAt !== a.lastViewedAt
            ) {
              changed = true;
              return cleaned;
            }
            return a;
          })
        : s.agents;
      return {
        selectedAgentId: id,
        manualUnreadAgentIds: nextManual,
        ...(changed ? { agents: nextAgents } : {}),
      };
    });
    notifyDesktopViewingAgent(id);
    useSessionStore.getState().cache?.writeLastSelectedAgentId(id);
    if (id) {
      useSessionStore.getState().clearAgentNotifications(id, targetBefore?.name);
      useUiStore.getState().setMobileView('chat');
      if (targetWasUnread) {
        void api.markAgentRead?.(id)?.catch?.(() => undefined);
      }
    } else {
      useUiStore.getState().setMobileView('list');
    }
  },

  setAgentManualUnread: (id, unread) => {
    set((s) => {
      if (unread) {
        return { manualUnreadAgentIds: { ...s.manualUnreadAgentIds, [id]: true } };
      }
      if (!s.manualUnreadAgentIds[id]) return s;
      const { [id]: _removed, ...rest } = s.manualUnreadAgentIds;
      return { manualUnreadAgentIds: rest };
    });
  },

  toggleSection: (key) => {
    set((s) => {
      const next: SectionCollapseState = {
        ...s.collapsedSections,
        [key]: !s.collapsedSections[key],
      };
      useSessionStore.getState().cache?.writeSections(next);
      return { collapsedSections: next };
    });
  },

  toggleCustomSection: (sectionKey, currentCollapsed) => {
    set((s) => {
      const prevCustom = s.collapsedSections.custom ?? {};
      const effectiveCurrent =
        currentCollapsed !== undefined ? currentCollapsed : Boolean(prevCustom[sectionKey]);
      const next: SectionCollapseState = {
        ...s.collapsedSections,
        custom: {
          ...prevCustom,
          [sectionKey]: !effectiveCurrent,
        },
      };
      useSessionStore.getState().cache?.writeSections(next);
      return { collapsedSections: next };
    });
  },

  pruneCustomSectionCollapse: (sectionKey) => {
    set((s) => {
      const prevCustom = s.collapsedSections.custom ?? {};
      if (!(sectionKey in prevCustom)) return s;
      const { [sectionKey]: _removed, ...restCustom } = prevCustom;
      const next: SectionCollapseState = {
        ...s.collapsedSections,
        custom: restCustom,
      };
      useSessionStore.getState().cache?.writeSections(next);
      return { collapsedSections: next };
    });
  },

  setSidebarFilter: (sidebarFilter) => set({ sidebarFilter }),

  setListArrangement: (listArrangement) => {
    writeStoredListArrangement(listArrangement);
    set({ listArrangement });
  },

  toggleListArrangement: () => {
    const next: ListArrangement = get().listArrangement === 'lastMessage' ? 'official' : 'lastMessage';
    writeStoredListArrangement(next);
    set({ listArrangement: next });
    return next;
  },

  refreshDraftPreviews: () => {
    const cache = useSessionStore.getState().cache;
    if (cache) {
      set({ draftPreviews: cache.listDraftPreviews() });
    }
  },

  setDraftPreview: (agentId, preview) => {
    set((s) => {
      const normalized = preview && preview.length > 0 ? preview : null;
      const prev = s.draftPreviews[agentId] ?? null;
      if (prev === normalized) return s;
      if (normalized === null) {
        const { [agentId]: _removed, ...rest } = s.draftPreviews;
        return { draftPreviews: rest };
      }
      return { draftPreviews: { ...s.draftPreviews, [agentId]: normalized } };
    });
  },

  togglePin: async (agentId) => {
    const session = useSessionStore.getState();
    const current = session.hostSettings.pinnedAgentIds ?? [];
    const exists = current.includes(agentId);
    const nextPinned = exists ? current.filter((id) => id !== agentId) : [agentId, ...current];
    await session.updateHostSettings({ pinnedAgentIds: nextPinned });
  },

  createBot: async (body) => {
    const res = await api.createAgent(body);
    get().upsertAgent(res.agent);
    get().selectAgent(res.agent.id);
    return res.agent;
  },

  createGroup: async (body) => {
    if (body.memberAgentIds.length === 0 || body.memberAgentIds.length > 6) {
      throw new Error('Group requires 1 to 6 bots');
    }
    const res = await api.createGroup(body);
    get().upsertAgent(res.agent);
    get().selectAgent(res.agent.id);
    return res.agent;
  },

  deleteAgents: async (ids) => {
    const prevAgents = get().agents;
    const idSet = new Set(ids);
    for (const id of ids) {
      get().removeAgent(id);
    }
    try {
      const res = await api.deleteAgents(ids);
      const refused = res?.refusedAgentIds ?? [];
      const failed = res?.failedAgentIds ?? [];
      if (ids.some((id) => refused.includes(id) || failed.includes(id))) {
        set({ agents: prevAgents });
        throw new Error('Host refused or failed to delete bot');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err ?? '');
      const status =
        typeof err === 'object' && err !== null && 'status' in err
          ? Number((err as { status?: unknown }).status)
          : NaN;
      const mayHaveSucceeded =
        /timeout|timed out|abort|network|fetch|502|504/i.test(msg) ||
        status === 502 ||
        status === 504 ||
        status === 408;
      if (mayHaveSucceeded) {
        const checkAllGone = async () => {
          const fresh = await api.listAgents();
          return !fresh.some((a) => idSet.has(a.id));
        };
        try {
          if (await checkAllGone()) return;
          await new Promise((r) => setTimeout(r, 1500));
          if (await checkAllGone()) return;
        } catch {
          // Fall through to rollback below
        }
      }
      set({ agents: prevAgents });
      throw err;
    }
  },

  markAllAgentsRead: async () => {
    const prev = get().agents;
    const now = Date.now();
    set({
      manualUnreadAgentIds: {},
      agents: prev.map((a) => {
        const nextViewed = Math.max(now, a.lastMessageAt ?? 0);
        return a.hasUnread || (a.unreadCount ?? 0) > 0 || (a.lastMessageAt ?? 0) > (a.lastViewedAt ?? 0)
          ? { ...a, hasUnread: false, unreadCount: 0, lastViewedAt: Math.max(a.lastViewedAt ?? 0, nextViewed) }
          : a;
      }),
    });
    useSessionStore.getState().clearUnreadNotifications();
    try {
      await api.markAllAgentsRead();
    } catch (err) {
      set({ agents: prev });
      throw err;
    }
  },
}));
