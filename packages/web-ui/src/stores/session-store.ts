import { create } from 'zustand';
import type {
  HostSettings,
  ModelSummaryResponse,
  NotificationItem,
  SetBotModelRoute,
  SetBotModelRouteResponse,
  SetBotVoiceModelRoute,
  SetBotVoiceModelRouteResponse,
  SetDefaultModelRoute,
  SetDefaultModelRouteResponse,
  SetVoiceCallModelRoute,
  SetVoiceCallModelRouteResponse,
} from '@rokbot/protocol';
import {
  applyAppearance,
  applyDocumentLocale,
  applyEffectiveTheme,
  readStoredAppearance,
  readStoredLocale,
  readSystemTheme,
  resolveLanguage,
  saveLocale,
  SYSTEM_DARK_QUERY,
  type AppearanceMode,
  type EffectiveTheme,
  type LocaleMode,
} from '@/lib/theme';
import { loadLocalePack, type Lang } from '@/lib/i18n';
import { getDesktopBridge } from '@/transport/desktop-bridge';
import { computeHostId, HostLocalCache } from '@/storage/local-cache';
import {
  api,
  type ActivityInboxItem,
  type ActivityInboxStatus,
  type PairParams,
  type TransportAccount,
} from '@/transport';
import type { HostConnectionState, SoundName } from '@/transport/desktop-bridge';
import { clearBotDetailCache, setActiveDetailCacheScope } from '@/lib/bot-detail-cache';
import { clearLinkFaviconCache } from '@/lib/link-favicon';
import { clearMediaCacheForScope, setActiveMediaCacheScope } from '@/lib/media-cache';
import { useTtsStore } from '@/lib/tts-player';
import { stopActiveVoiceReplay } from '@/lib/voice-replay';
import { resetChatRuntime, useChatStore } from './chat-store';
import { useOutboxStore } from './outbox-store';
import { resetRosterRuntime, useRosterStore } from './roster-store';
import { isRealtimeSyncActive, startRealtimeSync, stopRealtimeSync, syncUnreadBadge } from './sse-coordinator';
import { navigateUrlForRoute, useUiStore } from './ui-store';

export interface DiskPressureState {
  level?: string;
  freeBytes?: number;
  totalBytes?: number;
  active?: boolean;
  isLow?: boolean;
}

export function sanitizeDiskPressure(raw: unknown): DiskPressureState | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.active === false || obj.isLow === false) return null;
  const rawLevel = typeof obj.level === 'string'
    ? obj.level
    : typeof obj.severity === 'string'
      ? obj.severity
      : typeof obj.state === 'string'
        ? obj.state
        : '';
  const level = rawLevel.trim().toLowerCase();
  if (level !== 'warn' && level !== 'warning' && level !== 'critical') {
    return null;
  }
  const toBytes = (val: unknown, mult = 1): number =>
    typeof val === 'number' && Number.isFinite(val) && val > 0 ? val * mult : 0;
  const freeBytes =
    toBytes(obj.freeBytes) ||
    toBytes(obj.availableBytes) ||
    toBytes(obj.diskFreeBytes) ||
    toBytes(obj.freeMb, 1024 * 1024) ||
    toBytes(obj.availableMb, 1024 * 1024);
  const totalBytes =
    toBytes(obj.totalBytes) ||
    toBytes(obj.diskTotalBytes) ||
    toBytes(obj.totalMb, 1024 * 1024);
  if (freeBytes <= 0 && totalBytes <= 0) return null;
  return { level, freeBytes, totalBytes };
}

export interface TrayAlert {
  id: string;
  title?: string;
  message?: string;
  level?: string;
}

export interface SavedAccount extends TransportAccount {
  lastUsedAt?: number;
  lastUsedAtMs?: number;
  avatarDataUrl?: string | null;
}

export const SAVED_ACCOUNTS_STORAGE_KEY = 'rokbot.savedAccounts';

export interface NotificationReadWatermark {
  lastNotificationReadAt: number;
  lastNotificationId: string | null;
}

function notifWatermarkKey(hostId?: string | null): string {
  return `rb:${hostId || 'default'}:notifWatermark`;
}

function localNotifEnabledKey(hostId?: string | null): string {
  return `rokbot.notifications.enabled:${hostId || 'default'}`;
}

export function readLocalNotificationsEnabled(hostId?: string | null): boolean | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(localNotifEnabledKey(hostId));
    if (raw === '1' || raw === 'true') return true;
    if (raw === '0' || raw === 'false') return false;
    return null;
  } catch {
    return null;
  }
}

export function writeLocalNotificationsEnabled(hostId: string | null | undefined, enabled: boolean): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(localNotifEnabledKey(hostId), enabled ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

export function resolveNotificationsEnabled(
  settings: Partial<HostSettings> | null | undefined,
  hostId?: string | null,
): boolean {
  if (typeof settings?.notifications?.isEnabled === 'boolean') {
    return settings.notifications.isEnabled;
  }
  const ext = settings as Record<string, unknown> | null | undefined;
  if (typeof ext?.notificationsEnabled === 'boolean') {
    return ext.notificationsEnabled;
  }
  const local = readLocalNotificationsEnabled(hostId);
  if (local !== null) return local;
  return true;
}

export function readNotificationWatermark(hostId?: string | null): NotificationReadWatermark {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { lastNotificationReadAt: 0, lastNotificationId: null };
    }
    const raw = window.localStorage.getItem(notifWatermarkKey(hostId));
    if (!raw) return { lastNotificationReadAt: 0, lastNotificationId: null };
    const parsed = JSON.parse(raw) as Partial<NotificationReadWatermark>;
    return {
      lastNotificationReadAt:
        typeof parsed.lastNotificationReadAt === 'number' && Number.isFinite(parsed.lastNotificationReadAt)
          ? parsed.lastNotificationReadAt
          : 0,
      lastNotificationId: typeof parsed.lastNotificationId === 'string' ? parsed.lastNotificationId : null,
    };
  } catch {
    return { lastNotificationReadAt: 0, lastNotificationId: null };
  }
}

function writeNotificationWatermark(hostId: string | null | undefined, watermark: NotificationReadWatermark): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(notifWatermarkKey(hostId), JSON.stringify(watermark));
    }
  } catch {
    // ignore storage errors
  }
}

function dedupeNotifications(items: NotificationItem[]): NotificationItem[] {
  const seen = new Set<string>();
  const out: NotificationItem[] = [];
  for (const item of items) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out.slice(0, 100);
}

function resolveNotifAgentId(n: { agentId?: string; deepLink?: string }): string | null {
  if (n.agentId) return n.agentId;
  const m = n.deepLink ? /agent\/([^/?#]+)/.exec(n.deepLink) : null;
  return m ? decodeURIComponent(m[1]!) : null;
}

function isCoveredByWatermark(n: NotificationItem, wm: NotificationReadWatermark): boolean {
  if (wm.lastNotificationId && n.id === wm.lastNotificationId) return true;
  const createdMs = Date.parse(n.createdAt);
  if (wm.lastNotificationReadAt > 0 && Number.isFinite(createdMs) && createdMs <= wm.lastNotificationReadAt) {
    return true;
  }
  return false;
}

export function normalizeAccountHostUrl(hostUrl: string): string {
  return (hostUrl || '').trim().replace(/\/+$/, '').toLowerCase();
}

export function accountDedupeKey(acc: Pick<TransportAccount, 'gatewayUrl' | 'user'>): string {
  const normHost = normalizeAccountHostUrl(acc.gatewayUrl);
  const normUser = (acc.user?.username ?? '').trim().toLowerCase();
  return `${normHost}::${normUser}`;
}

function accountRecencyMs(acc: Partial<SavedAccount> & { pairedAt?: number }): number {
  return acc.lastUsedAtMs ?? acc.lastUsedAt ?? acc.pairedAt ?? 0;
}

export function dedupeAccountsByHostAndUser<T extends TransportAccount & Partial<SavedAccount>>(
  accounts: T[],
  preferId?: string | null,
): T[] {
  const sorted = [...accounts].sort((a, b) => {
    if (preferId) {
      if (a.id === preferId && b.id !== preferId) return -1;
      if (b.id === preferId && a.id !== preferId) return 1;
    }
    return accountRecencyMs(b) - accountRecencyMs(a);
  });
  const seen = new Set<string>();
  const result: T[] = [];
  for (const acc of sorted) {
    const key = accountDedupeKey(acc);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(acc);
  }
  return result;
}

export function readSavedAccountsFromStorage(): SavedAccount[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(SAVED_ACCOUNTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const deduped = dedupeAccountsByHostAndUser(parsed as SavedAccount[]);
    if (deduped.length !== parsed.length) {
      writeSavedAccountsToStorage(deduped);
    }
    return deduped;
  } catch {
    return [];
  }
}

function writeSavedAccountsToStorage(accounts: SavedAccount[], preferId?: string | null): SavedAccount[] {
  const deduped = dedupeAccountsByHostAndUser(accounts, preferId);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(SAVED_ACCOUNTS_STORAGE_KEY, JSON.stringify(deduped));
    }
  } catch {
    // ignore storage errors
  }
  return deduped;
}

function mergeSavedAccounts(
  transportAccounts: TransportAccount[],
  existingSaved: SavedAccount[],
  activeId?: string | null,
  activeProfile?: { displayName?: string; avatarDataUrl?: string | null },
): SavedAccount[] {
  const dedupedExisting = dedupeAccountsByHostAndUser(existingSaved, activeId);
  const prevById = new Map(dedupedExisting.map((a) => [a.id, a]));
  const prevByKey = new Map(dedupedExisting.map((a) => [accountDedupeKey(a), a]));
  const now = Date.now();
  const merged = transportAccounts.map((acc) => {
    const prev = prevById.get(acc.id) ?? prevByKey.get(accountDedupeKey(acc));
    const isActive = Boolean(activeId && acc.id === activeId);
    const ts = isActive ? now : (prev?.lastUsedAtMs ?? prev?.lastUsedAt ?? acc.pairedAt);
    return {
      ...prev,
      ...acc,
      label: isActive && activeProfile?.displayName ? activeProfile.displayName : acc.label,
      avatarDataUrl: isActive && activeProfile?.avatarDataUrl !== undefined
        ? activeProfile.avatarDataUrl
        : prev?.avatarDataUrl ?? null,
      lastUsedAt: ts,
      lastUsedAtMs: ts,
    };
  });
  return writeSavedAccountsToStorage(merged, activeId);
}

export interface VoiceCallNudge {
  agentId: string;
  callId?: string;
  reason?: string;
  label?: string;
  receivedAtMs: number;
}

export interface IncomingVoiceCallState {
  callId: string;
  agentId: string;
  agentName?: string;
  agentTitle?: string;
  avatarColor?: string;
  avatarShape?: string;
  avatarStyle?: string;
  avatarUrl?: string | null;
  reason?: string;
  openingLine?: string;
  urgent?: boolean;
  createdAtMs: number;
  expiresAtMs: number;
}

interface SessionState {
  initialized: boolean;
  authenticated: boolean;
  /** True once this runtime has actually held a live authenticated session (login or stream open). */
  hadSession: boolean;
  accounts: TransportAccount[];
  savedAccounts: SavedAccount[];
  activeAccount: TransportAccount | null;
  hostId: string | null;
  cache: HostLocalCache | null;
  sessionGeneration: number;

  appearance: AppearanceMode;
  systemTheme: EffectiveTheme;
  localeMode: LocaleMode;
  lang: Lang;
  localePackVersion: number;
  soundId: SoundName;
  playNotificationSound: boolean;
  hapticsEnabled: boolean;

  routeType: 'direct' | 'relay' | null;
  needsModel: boolean;
  canConfigureModel: boolean;
  hostVersion: string | null;
  connectionState: HostConnectionState['state'];
  isInitialConnecting: boolean;
  boxDiskPressure: DiskPressureState | null;
  trays: TrayAlert[];

  hostSettings: HostSettings;
  modelSummary: ModelSummaryResponse | null;
  modelSummaryRevision: number;
  profile: { displayName?: string; avatarDataUrl?: string | null };
  notifications: NotificationItem[];
  unreadNotificationCount: number;
  unreadNotificationIds: string[];
  activityInbox: ActivityInboxItem[];
  activityInboxUnreadCount: number;
  voiceCallNudge: VoiceCallNudge | null;
  incomingCall: IncomingVoiceCallState | null;

  markSessionActive: () => void;
  markNotificationRead: (id: string) => void;
  clearNotifications: () => Promise<void>;
  setNotificationsEnabled: (enabled: boolean) => Promise<void>;
  loadActivityInbox: (opts?: {
    status?: ActivityInboxStatus | 'unresolved';
    agentId?: string;
    limit?: number;
  }) => Promise<ActivityInboxItem[]>;
  markAllActivityInboxRead: () => Promise<void>;
  setActivityInboxState: (
    itemId: string,
    state: ActivityInboxStatus,
    resolution?: string,
  ) => Promise<void>;
  rerunAutomationFromCard: (automationId: string, activityItemId?: string) => Promise<void>;
  setVoiceCallNudge: (nudge: Omit<VoiceCallNudge, 'receivedAtMs'> | null) => void;
  setIncomingCall: (call: IncomingVoiceCallState | null) => void;
  clearIncomingCall: (callId?: string) => void;
  dismissVoiceCallNudge: () => void;
  hydrateSavedAccounts: () => SavedAccount[];
  initSession: () => Promise<TransportAccount | null>;
  pair: (params: PairParams) => Promise<TransportAccount>;
  login: (params: PairParams) => Promise<TransportAccount>;
  switchAccount: (id: string) => Promise<void>;
  removeAccount: (id: string) => Promise<void>;
  logout: (revokeOnHost?: boolean) => Promise<void>;
  refreshHostContext: () => Promise<void>;
  loadModelSummary: () => Promise<ModelSummaryResponse | null>;
  setModelSummaryLocal: (summary: ModelSummaryResponse | null) => void;
  switchBotModelRoute: (agentId: string, body: SetBotModelRoute) => Promise<SetBotModelRouteResponse>;
  switchBotVoiceModelRoute: (agentId: string, body: SetBotVoiceModelRoute) => Promise<SetBotVoiceModelRouteResponse>;
  switchVoiceCallModelRoute: (body: SetVoiceCallModelRoute) => Promise<SetVoiceCallModelRouteResponse>;
  switchDefaultModelRoute: (body: SetDefaultModelRoute) => Promise<SetDefaultModelRouteResponse>;
  updateHostSettings: (
    patch: Partial<HostSettings> & { localToolPermissionMachineId?: string },
  ) => Promise<void>;
  setAppearance: (mode: AppearanceMode) => void;
  setLocaleMode: (mode: LocaleMode) => void;
  setSoundId: (id: SoundName) => void;
  setPlayNotificationSound: (enabled: boolean) => void;
  setHapticsEnabled: (enabled: boolean) => void;
  setConnectionState: (
    state: HostConnectionState['state'],
    opts?: { isInitialConnecting?: boolean },
  ) => void;
  setBoxDiskPressure: (p: DiskPressureState | null) => void;
  setHostSettingsLocal: (s: HostSettings) => void;
  pushNotification: (n: NotificationItem) => void;
  clearUnreadNotifications: () => void;
  clearAgentNotifications: (agentId: string, agentName?: string) => void;
  dismissTray: (id: string) => Promise<void>;
}

const DEFAULT_SETTINGS: HostSettings = {
  pinnedAgentIds: [],
  sidebarSections: [],
  notifications: { isEnabled: true },
  playNotificationSound: true,
  botColorInChatEnabled: false,
  streamingReplies: false,
  localToolPermission: 'ask',
  highRiskCommandApprovalEnabled: true,
};

const workspaceCacheCleaners = new Set<() => void>();

export function registerWorkspaceCacheCleaner(cleaner: () => void): void {
  workspaceCacheCleaners.add(cleaner);
}

/**
 * Atomic multi-account workspace reset: stops live SSE, clears in-memory chat/roster/notification
 * state so zero messages leak across accounts, rehydrates host-scoped caches (roster sections,
 * listArrangement, drafts, outbox), and restarts SSE if active or requested.
 */
export function resetWorkspaceForAccountSwitch(opts?: {
  restartSse?: boolean;
  loadFresh?: boolean;
}): void {
  const wasSyncing = isRealtimeSyncActive();
  stopRealtimeSync();
  useTtsStore.getState().stop();
  stopActiveVoiceReplay();
  resetRosterRuntime();
  resetChatRuntime();
  clearBotDetailCache();
  clearLinkFaviconCache();
  for (const clean of workspaceCacheCleaners) {
    clean();
  }
  inFlightModelSummary = null;

  const sessionBefore = useSessionStore.getState();
  const nextScope = sessionBefore.hostId || sessionBefore.activeAccount?.id || 'default';
  setActiveDetailCacheScope(nextScope);
  setActiveMediaCacheScope(nextScope);

  const ui = useUiStore.getState();
  ui.setVoiceCallAgentId(null);
  ui.closeLightbox();
  useUiStore.setState((s) => ({
    workspaceMode: 'chat',
    activeWorkbenchTabId: null,
    mountedWorkbenchTabs: [],
    workbenchParams: {},
    stageItem: null,
    rightPanelTab: s.rightPanelTab === 'stage' ? 'detail' : s.rightPanelTab,
    computerModal: null,
    agentExchangeTarget: null,
    vncThumbnailByAgent: {},
    foreverBoxRevisionByAgent: {},
    activeContextEntryId: null,
    pendingComposerQuote: null,
    pendingJumpEntryId: null,
    settingsOpen: false,
    settingsHighlightId: null,
    usageFilterAgentId: null,
    connectorsOpen: false,
    tasksHubOpen: false,
    traysOpen: false,
    templatesOpen: false,
    pluginStudioOpen: false,
    newBotOpen: false,
    newGroupOpen: false,
    hiddenDrawerOpen: false,
    pendingIncomingCallId: null,
    appUpdateNotice: null,
    toolDrawerEntry: null,
    searchOpen: false,
    notificationsOpen: false,
    accountSwitcherOpen: false,
    pluginDrawer: null,
  }));

  useRosterStore.setState({
    agents: [],
    selectedAgentId: null,
    draftPreviews: {},
    sidebarFilter: '',
  });

  useChatStore.setState({
    entriesByAgent: {},
    nextBeforeSeqByAgent: {},
    loadingInitialByAgent: {},
    loadingOlderByAgent: {},
    unreadDividerEntryIdByAgent: {},
    optimisticByAgent: {},
    draftByAgent: {},
    multiSelectMode: false,
    selectedEntryIds: [],
  });

  useSessionStore.setState({
    notifications: [],
    unreadNotificationCount: 0,
    unreadNotificationIds: [],
    activityInbox: [],
    activityInboxUnreadCount: 0,
    voiceCallNudge: null,
    incomingCall: null,
    trays: [],
    boxDiskPressure: null,
    connectionState: 'closed',
    isInitialConnecting: false,
    modelSummary: null,
    sessionGeneration: (sessionBefore.sessionGeneration ?? 0) + 1,
  });

  syncUnreadBadge(0);

  const session = useSessionStore.getState();
  if (session.cache) {
    ui.setRightPanelOpen(session.cache.readRightPanelOpen());
  }
  useRosterStore.getState().hydrateFromCache();
  useOutboxStore.getState().hydrate();

  const shouldRestart = opts?.restartSse ?? (wasSyncing && session.authenticated);
  if (shouldRestart && session.authenticated) {
    startRealtimeSync();
  }
  if (opts?.loadFresh && session.authenticated) {
    void Promise.all([
      useSessionStore.getState().refreshHostContext(),
      useRosterStore.getState().loadAgents(),
    ]);
  }
}

let inFlightModelSummary: Promise<ModelSummaryResponse | null> | null = null;
let lastSyncedHostLocaleKey: string | null = null;

export function selectEffectiveTheme({ appearance, systemTheme }: Pick<SessionState, 'appearance' | 'systemTheme'>): EffectiveTheme {
  return appearance === 'auto' ? systemTheme : appearance;
}

export const useSessionStore = create<SessionState>((set, get) => {
  const initialAppearance = readStoredAppearance();
  const initialSystemTheme = readSystemTheme();
  applyAppearance(initialAppearance, selectEffectiveTheme({ appearance: initialAppearance, systemTheme: initialSystemTheme }));
  const initialLocale = readStoredLocale();
  const initialResolvedLang = resolveLanguage(initialLocale);
  applyDocumentLocale(initialResolvedLang);
  if (initialResolvedLang !== 'en' && initialResolvedLang !== 'zh-CN') {
    void loadLocalePack(initialResolvedLang).then((loaded) => {
      if (loaded) {
        useSessionStore.setState((s) => ({ localePackVersion: s.localePackVersion + 1 }));
      }
    });
  }

  return {
    initialized: false,
    authenticated: false,
    hadSession: false,
    accounts: [],
    savedAccounts: readSavedAccountsFromStorage(),
    activeAccount: null,
    hostId: null,
    cache: null,
    sessionGeneration: 0,

    appearance: initialAppearance,
    systemTheme: initialSystemTheme,
    localeMode: initialLocale,
    lang: initialResolvedLang,
    localePackVersion: 0,
    soundId: 'ping-1-open-blip',
    playNotificationSound: true,
    hapticsEnabled: true,

    routeType: null,
    needsModel: false,
    canConfigureModel: false,
    hostVersion: null,
    connectionState: 'closed',
    isInitialConnecting: false,
    boxDiskPressure: null,
    trays: [],

    hostSettings: DEFAULT_SETTINGS,
    modelSummary: null,
    modelSummaryRevision: 0,
    profile: {},
    notifications: [],
    unreadNotificationCount: 0,
    unreadNotificationIds: [],
    activityInbox: [],
    activityInboxUnreadCount: 0,
    voiceCallNudge: null,
    incomingCall: null,

    markSessionActive: () => set({ hadSession: true }),

    hydrateSavedAccounts: () => {
      const savedAccounts = readSavedAccountsFromStorage();
      set({ savedAccounts });
      return savedAccounts;
    },

    initSession: async () => {
      const active = await api.transport.init();
      const accounts = dedupeAccountsByHostAndUser(
        await api.transport.listAccounts(),
        active?.id ?? null,
      );
      const existingSaved = dedupeAccountsByHostAndUser(
        [...get().savedAccounts, ...readSavedAccountsFromStorage()],
        active?.id ?? null,
      );
      if (!active) {
        const savedAccounts = mergeSavedAccounts(accounts, existingSaved);
        set({
          initialized: true,
          authenticated: false,
          accounts,
          savedAccounts,
          activeAccount: null,
          hostId: null,
          cache: null,
        });
        useUiStore.getState().setRoute('login');
        return null;
      }

      const hostId = computeHostId(active.gatewayUrl, active.deviceId);
      const cache = new HostLocalCache(hostId);
      const rightOpen = cache.readRightPanelOpen();
      useUiStore.getState().setRightPanelOpen(rightOpen);

      const snap = cache.readHomeSnapshot();
      const profile = snap?.snapshot.profile ?? {};
      const savedAccounts = mergeSavedAccounts(accounts, existingSaved, active.id, profile);
      set({
        initialized: true,
        authenticated: true,
        accounts,
        savedAccounts,
        activeAccount: active,
        hostId,
        cache,
        soundId: cache.readSoundPref(),
        playNotificationSound: cache.readPlayNotificationSound(),
        hapticsEnabled: cache.readHapticsEnabled(),
        hostSettings: snap ? { ...DEFAULT_SETTINGS, ...snap.snapshot.hostSettings } : DEFAULT_SETTINGS,
        profile,
        routeType: api.transport.routeType,
      });

      useUiStore.getState().setRoute('workspace');
      useRosterStore.getState().hydrateFromCache();
      useChatStore.getState().hydrateFromCache(useRosterStore.getState().selectedAgentId);
      return active;
    },

    pair: async (params) => {
      const prevHostId = get().hostId;
      const account = await api.transport.pair(params);
      const accounts = dedupeAccountsByHostAndUser(await api.transport.listAccounts(), account.id);
      const hostId = computeHostId(account.gatewayUrl, account.deviceId);
      const cache = new HostLocalCache(hostId);
      const snap = cache.readHomeSnapshot();
      const profile = snap?.snapshot.profile ?? {};
      const savedAccounts = mergeSavedAccounts(accounts, get().savedAccounts, account.id, profile);
      set({
        initialized: true,
        authenticated: true,
        hadSession: true,
        accounts,
        savedAccounts,
        activeAccount: account,
        hostId,
        cache,
        soundId: cache.readSoundPref(),
        playNotificationSound: cache.readPlayNotificationSound(),
        hapticsEnabled: cache.readHapticsEnabled(),
        hostSettings: snap ? { ...DEFAULT_SETTINGS, ...snap.snapshot.hostSettings } : DEFAULT_SETTINGS,
        profile,
        routeType: api.transport.routeType,
      });
      if (prevHostId && prevHostId !== hostId) {
        resetWorkspaceForAccountSwitch({ restartSse: isRealtimeSyncActive(), loadFresh: true });
      }
      useUiStore.getState().setRoute('workspace');
      navigateUrlForRoute('workspace');
      return account;
    },

    login: async (params) => get().pair(params),

    switchAccount: async (id) => {
      const wasSyncing = isRealtimeSyncActive();
      const account = await api.transport.switchAccount(id);
      lastSyncedHostLocaleKey = null;
      const accounts = dedupeAccountsByHostAndUser(await api.transport.listAccounts(), account.id);
      const hostId = computeHostId(account.gatewayUrl, account.deviceId);
      const cache = new HostLocalCache(hostId);
      const snap = cache.readHomeSnapshot();
      const profile = snap?.snapshot.profile ?? {};
      const savedAccounts = mergeSavedAccounts(accounts, get().savedAccounts, account.id, profile);
      set({
        authenticated: true,
        hadSession: true,
        accounts,
        savedAccounts,
        activeAccount: account,
        hostId,
        cache,
        soundId: cache.readSoundPref(),
        playNotificationSound: cache.readPlayNotificationSound(),
        hapticsEnabled: cache.readHapticsEnabled(),
        hostSettings: snap ? { ...DEFAULT_SETTINGS, ...snap.snapshot.hostSettings } : DEFAULT_SETTINGS,
        profile,
        needsModel: false,
        canConfigureModel: false,
      });
      resetWorkspaceForAccountSwitch({ restartSse: wasSyncing || true, loadFresh: false });
      useRosterStore.getState().hydrateFromCache();
      useChatStore.getState().hydrateFromCache(useRosterStore.getState().selectedAgentId);
      useUiStore.getState().setRoute('workspace');
      navigateUrlForRoute('workspace');
      await Promise.allSettled([
        get().refreshHostContext(),
        useRosterStore.getState().loadAgents(),
      ]);
    },

    removeAccount: async (id) => {
      const wasActive = get().activeAccount?.id === id;
      const target =
        get().accounts.find((a) => a.id === id) ?? get().savedAccounts.find((a) => a.id === id);
      const removedHostId =
        target && 'gatewayUrl' in target && target.gatewayUrl && 'deviceId' in target && target.deviceId
          ? computeHostId(target.gatewayUrl, target.deviceId)
          : wasActive
            ? get().hostId
            : null;
      await api.transport.removeAccount(id);
      if (removedHostId) {
        try {
          new HostLocalCache(removedHostId).clearAll();
        } catch {
          // ignore storage errors
        }
        void clearMediaCacheForScope(removedHostId);
      }
      let rawAccounts = await api.transport.listAccounts();
      if (target) {
        const targetKey = accountDedupeKey(target);
        const dups = rawAccounts.filter((a) => accountDedupeKey(a) === targetKey);
        for (const dup of dups) {
          await api.transport.removeAccount(dup.id);
        }
        if (dups.length > 0) {
          rawAccounts = await api.transport.listAccounts();
        }
      }
      const next = await api.transport.getActiveAccount();
      const accounts = dedupeAccountsByHostAndUser(rawAccounts, next?.id ?? null);
      const filteredSaved = get().savedAccounts.filter(
        (a) => a.id !== id && (!target || accountDedupeKey(a) !== accountDedupeKey(target)),
      );
      const savedAccounts = mergeSavedAccounts(accounts, filteredSaved, next?.id ?? null);
      if (!next) {
        set({
          authenticated: false,
          hadSession: false,
          accounts,
          savedAccounts,
          activeAccount: null,
          hostId: null,
          cache: null,
        });
        resetWorkspaceForAccountSwitch({ restartSse: false });
        useUiStore.getState().setRoute('login');
        navigateUrlForRoute('login');
      } else if (wasActive) {
        await get().switchAccount(next.id);
      } else {
        set({ accounts, savedAccounts });
      }
    },

    logout: async (revokeOnHost = false) => {
      const current = get().activeAccount;
      if (revokeOnHost) {
        try {
          await api.revokeDevice();
        } catch {
          // ignore
        }
      } else if (api.transport.mode === 'browser') {
        try {
          await api.webLogout();
        } catch {
          // ignore
        }
      }
      if (current) {
        await get().removeAccount(current.id);
      } else {
        set({ authenticated: false, hadSession: false, activeAccount: null, hostId: null, cache: null });
        resetWorkspaceForAccountSwitch({ restartSse: false });
        useUiStore.getState().setRoute('login');
        navigateUrlForRoute('login');
      }
    },

    refreshHostContext: async () => {
      if (!get().authenticated) return;
      const expectedAccountId = get().activeAccount?.id ?? null;
      const [statusRes, settingsRes, profileRes, notifRes, traysRes, modelSummaryRes, activityRes] =
        await Promise.allSettled([
          api.localStatus(),
          api.getHostSettings(),
          api.getProfile(),
          api.getNotifications(),
          api.getTrays(),
          api.getModelSummary(),
          typeof api.getActivityInbox === 'function' ? api.getActivityInbox() : Promise.resolve(null),
        ]);

      if ((get().activeAccount?.id ?? null) !== expectedAccountId) return;

      set((s) => {
        const rawProf = profileRes.status === 'fulfilled' ? profileRes.value : s.profile;
        const statusUser = statusRes.status === 'fulfilled' ? (statusRes.value as { user?: { id?: string; username?: string; displayName?: string; role?: string } }).user : undefined;
        const nextProfile = {
          ...rawProf,
          displayName: rawProf.displayName || statusUser?.displayName || s.activeAccount?.user?.displayName || '',
          username: (rawProf as { username?: string }).username || statusUser?.username || s.activeAccount?.user?.username,
          role: (rawProf as { role?: string }).role || statusUser?.role || s.activeAccount?.user?.role,
        };
        const updatedActiveAccount = s.activeAccount
          ? {
              ...s.activeAccount,
              label: nextProfile.displayName || s.activeAccount.label,
              user: {
                id: statusUser?.id || s.activeAccount.user?.id || '',
                username: nextProfile.username || s.activeAccount.user?.username || '',
                displayName: nextProfile.displayName || s.activeAccount.user?.displayName || '',
                role: (nextProfile.role || s.activeAccount.user?.role || 'member') as 'admin' | 'member',
              },
            }
          : null;
        const updatedAccounts = updatedActiveAccount
          ? s.accounts.map((a) => (a.id === updatedActiveAccount.id ? updatedActiveAccount : a))
          : s.accounts;
        const savedAccounts = updatedActiveAccount
          ? mergeSavedAccounts(
              updatedAccounts,
              s.savedAccounts,
              updatedActiveAccount.id,
              nextProfile,
            )
          : s.savedAccounts;
        const nextNotifications =
          notifRes.status === 'fulfilled' ? dedupeNotifications(notifRes.value) : s.notifications;
        const wm = readNotificationWatermark(s.hostId);
        const byId = new Map(nextNotifications.map((n) => [n.id, n]));
        const hydratedUnread = nextNotifications
          .filter((n) => !n.read && !isCoveredByWatermark(n, wm))
          .map((n) => n.id);
        const preservedExisting = s.unreadNotificationIds.filter((id) => {
          const item = byId.get(id);
          return Boolean(item) && !item!.read && !isCoveredByWatermark(item!, wm);
        });
        const nextUnreadIds = Array.from(new Set([...preservedExisting, ...hydratedUnread]));
        const nextModelSummary =
          modelSummaryRes.status === 'fulfilled' &&
          modelSummaryRes.value &&
          Array.isArray(modelSummaryRes.value.profiles) &&
          (modelSummaryRes.value.ok !== false || modelSummaryRes.value.profiles.length > 0 || !s.modelSummary)
            ? modelSummaryRes.value
            : s.modelSummary;
        return {
          routeType: api.transport.routeType ?? s.routeType,
          needsModel: statusRes.status === 'fulfilled' ? Boolean(statusRes.value.needsModel) : s.needsModel,
          canConfigureModel:
            statusRes.status === 'fulfilled' ? Boolean(statusRes.value.canConfigureModel) : s.canConfigureModel,
          hostVersion: statusRes.status === 'fulfilled' ? statusRes.value.hostVersion ?? s.hostVersion : s.hostVersion,
          hostSettings:
            settingsRes.status === 'fulfilled'
              ? {
                  ...settingsRes.value,
                  notifications: {
                    ...(settingsRes.value.notifications ?? {}),
                    isEnabled: resolveNotificationsEnabled(settingsRes.value, s.hostId),
                  },
                }
              : s.hostSettings,
          modelSummary: nextModelSummary,
          modelSummaryRevision:
            nextModelSummary !== s.modelSummary ? s.modelSummaryRevision + 1 : s.modelSummaryRevision,
          profile: nextProfile,
          accounts: updatedAccounts,
          activeAccount: updatedActiveAccount,
          savedAccounts,
          notifications: nextNotifications,
          unreadNotificationIds: nextUnreadIds,
          unreadNotificationCount: nextUnreadIds.length,
          ...(activityRes.status === 'fulfilled' && Array.isArray(activityRes.value)
            ? {
                activityInbox: activityRes.value,
                activityInboxUnreadCount: activityRes.value.filter((it) => it.status === 'unread').length,
              }
            : {}),
          trays: traysRes.status === 'fulfilled' && Array.isArray(traysRes.value) ? traysRes.value : s.trays,
        };
      });
      const latest = get();
      if (settingsRes.status === 'fulfilled' && latest.authenticated) {
        const currentLang = latest.lang;
        const syncKey = `${latest.hostId ?? ''}:${currentLang}`;
        if (settingsRes.value?.osLocale !== currentLang && lastSyncedHostLocaleKey !== syncKey) {
          lastSyncedHostLocaleKey = syncKey;
          void api.setHostSettings({ osLocale: currentLang }).catch(() => undefined);
        }
        const remoteStyle =
          typeof settingsRes.value?.defaultBotAvatarStyle === 'string'
            ? settingsRes.value.defaultBotAvatarStyle.trim().toLowerCase()
            : '';
        if (
          remoteStyle === 'orb' ||
          remoteStyle === 'chassis' ||
          remoteStyle === 'antenna' ||
          remoteStyle === 'visor' ||
          remoteStyle === 'pixel' ||
          remoteStyle === 'official'
        ) {
          useUiStore.getState().setDefaultBotAvatarStyle(remoteStyle);
        }
      }
      if (latest.cache) {
        const curAgents = useRosterStore.getState().agents;
        if (curAgents.length > 0) {
          latest.cache.writeHomeSnapshot({
            agents: curAgents,
            hostSettings: {
              pinnedAgentIds: latest.hostSettings.pinnedAgentIds ?? [],
              sidebarSections: latest.hostSettings.sidebarSections ?? [],
            },
            profile: {
              displayName: latest.profile.displayName,
              avatarDataUrl: latest.profile.avatarDataUrl ?? null,
            },
          });
        }
      }
    },

    loadModelSummary: async () => {
      if (inFlightModelSummary) return inFlightModelSummary;
      const capturedAccountId = get().activeAccount?.id ?? null;
      const capturedSessionGen = get().sessionGeneration ?? 0;
      const req = api
        .getModelSummary()
        .then((summary) => {
          if (
            (get().activeAccount?.id ?? null) !== capturedAccountId ||
            (get().sessionGeneration ?? 0) !== capturedSessionGen
          ) {
            return null;
          }
          if (
            summary &&
            typeof summary === 'object' &&
            Array.isArray(summary.profiles) &&
            (summary.ok !== false || summary.profiles.length > 0)
          ) {
            set((s) => ({
              modelSummary: summary,
              modelSummaryRevision: s.modelSummaryRevision + 1,
            }));
            return summary;
          }
          return null;
        })
        .catch(() => null)
        .finally(() => {
          if (inFlightModelSummary === req) {
            inFlightModelSummary = null;
          }
        });
      inFlightModelSummary = req;
      return req;
    },

    setModelSummaryLocal: (modelSummary) =>
      set((s) => ({
        modelSummary,
        modelSummaryRevision: s.modelSummaryRevision + 1,
      })),

    switchBotModelRoute: async (agentId, body) => {
      const capturedHostId = get().hostId;
      const capturedSessionGen = get().sessionGeneration ?? 0;
      const res = await api.setBotModelRoute(agentId, body);
      if (get().hostId !== capturedHostId || (get().sessionGeneration ?? 0) !== capturedSessionGen) {
        return res;
      }
      set((s) => {
        if (!s.modelSummary) return {};
        const nextBotRoutes = { ...(s.modelSummary.botRoutes ?? {}) };
        if (res.route) {
          nextBotRoutes[agentId] = res.route;
        } else if (body.profileId === null) {
          delete nextBotRoutes[agentId];
        } else if (body.profileId) {
          nextBotRoutes[agentId] = {
            profileId: body.profileId,
            effort: body.effort ?? 'default',
            fallbacks: body.fallbacks ?? [],
          };
        }
        return {
          modelSummary: {
            ...s.modelSummary,
            revision: res.revision ?? s.modelSummary.revision,
            botRoutes: nextBotRoutes,
          },
          modelSummaryRevision: s.modelSummaryRevision + 1,
        };
      });
      return res;
    },

    switchBotVoiceModelRoute: async (agentId, body) => {
      const capturedHostId = get().hostId;
      const capturedSessionGen = get().sessionGeneration ?? 0;
      const res = await api.setBotVoiceModelRoute(agentId, body);
      if (get().hostId !== capturedHostId || (get().sessionGeneration ?? 0) !== capturedSessionGen) {
        return res;
      }
      set((s) => {
        if (!s.modelSummary) return {};
        const nextBotVoiceRoutes = { ...(s.modelSummary.botVoiceRoutes ?? {}) };
        if (res.route) {
          nextBotVoiceRoutes[agentId] = res.route;
        } else if (body.profileId === null) {
          delete nextBotVoiceRoutes[agentId];
        } else if (body.profileId) {
          nextBotVoiceRoutes[agentId] = {
            profileId: body.profileId,
            effort: body.effort ?? 'default',
          };
        }
        return {
          modelSummary: {
            ...s.modelSummary,
            revision: res.revision ?? s.modelSummary.revision,
            botVoiceRoutes: nextBotVoiceRoutes,
          },
          modelSummaryRevision: s.modelSummaryRevision + 1,
        };
      });
      return res;
    },

    switchVoiceCallModelRoute: async (body) => {
      const capturedHostId = get().hostId;
      const capturedSessionGen = get().sessionGeneration ?? 0;
      const res = await api.setVoiceCallModelRoute(body);
      if (get().hostId !== capturedHostId || (get().sessionGeneration ?? 0) !== capturedSessionGen) {
        return res;
      }
      set((s) => {
        if (!s.modelSummary) return {};
        return {
          modelSummary: {
            ...s.modelSummary,
            revision: res.revision ?? s.modelSummary.revision,
            voiceCallRoute: res.voiceCallRoute ?? null,
          },
          modelSummaryRevision: s.modelSummaryRevision + 1,
        };
      });
      return res;
    },

    switchDefaultModelRoute: async (body) => {
      const capturedHostId = get().hostId;
      const capturedSessionGen = get().sessionGeneration ?? 0;
      const res = await api.setDefaultModelRoute(body);
      if (get().hostId !== capturedHostId || (get().sessionGeneration ?? 0) !== capturedSessionGen) {
        return res;
      }
      set((s) => {
        if (!s.modelSummary) return {};
        return {
          modelSummary: {
            ...s.modelSummary,
            revision: res.revision ?? s.modelSummary.revision,
            defaultRoute: res.defaultRoute ?? null,
          },
          modelSummaryRevision: s.modelSummaryRevision + 1,
        };
      });
      return res;
    },

    updateHostSettings: async (patch) => {
      const capturedHostId = get().hostId;
      const capturedSessionGen = get().sessionGeneration ?? 0;
      const requestedNotifEnabled = patch.notifications?.isEnabled;
      const isPerMachinePermPatch = Boolean(patch.localToolPermissionMachineId);
      const before = get().hostSettings;
      if (requestedNotifEnabled !== undefined && !isPerMachinePermPatch) {
        writeLocalNotificationsEnabled(capturedHostId, requestedNotifEnabled);
        set({
          hostSettings: {
            ...before,
            ...patch,
            notifications: { ...before.notifications, ...patch.notifications, isEnabled: requestedNotifEnabled },
          },
        });
      }
      const updated = await api.setHostSettings(patch);
      if (get().hostId !== capturedHostId || (get().sessionGeneration ?? 0) !== capturedSessionGen) {
        return;
      }
      const nextSettings: HostSettings =
        requestedNotifEnabled !== undefined && updated?.notifications?.isEnabled !== requestedNotifEnabled
          ? {
              ...updated,
              notifications: {
                ...(updated?.notifications ?? {}),
                isEnabled: requestedNotifEnabled,
              },
            }
          : updated;
      set({ hostSettings: nextSettings });
    },

    setAppearance: (appearance) => {
      const systemTheme = readSystemTheme();
      applyAppearance(appearance, selectEffectiveTheme({ appearance, systemTheme }));
      set({ appearance, systemTheme });
    },

    setLocaleMode: (localeMode) => {
      saveLocale(localeMode);
      const nextLang = resolveLanguage(localeMode);
      applyDocumentLocale(nextLang);
      set({ localeMode, lang: nextLang });
      void getDesktopBridge()?.app?.setLanguage?.(localeMode === 'auto' ? 'auto' : nextLang);
      if (get().authenticated) {
        lastSyncedHostLocaleKey = `${get().hostId ?? ''}:${nextLang}`;
        void api.setHostSettings({ osLocale: nextLang }).catch(() => undefined);
      }
      void loadLocalePack(nextLang).then((loaded) => {
        if (loaded) {
          set((s) => ({ localePackVersion: s.localePackVersion + 1 }));
        }
      });
    },

    setSoundId: (soundId) => {
      get().cache?.writeSoundPref(soundId);
      set({ soundId });
    },

    setPlayNotificationSound: (playNotificationSound) => {
      get().cache?.writePlayNotificationSound(playNotificationSound);
      set({ playNotificationSound });
      if (get().authenticated) {
        void get().updateHostSettings({ playNotificationSound }).catch(() => undefined);
      }
    },

    setHapticsEnabled: (hapticsEnabled) => {
      get().cache?.writeHapticsEnabled(hapticsEnabled);
      set({ hapticsEnabled });
    },

    setConnectionState: (connectionState, opts) =>
      set({
        connectionState,
        isInitialConnecting:
          connectionState === 'connecting' ? Boolean(opts?.isInitialConnecting) : false,
      }),
    setBoxDiskPressure: (boxDiskPressure) => set({ boxDiskPressure: sanitizeDiskPressure(boxDiskPressure) }),
    setHostSettingsLocal: (hostSettings) => set({ hostSettings }),
    pushNotification: (n) =>
      set((s) => {
        const wm = readNotificationWatermark(s.hostId);
        const alreadyKnown = s.notifications.some((x) => x.id === n.id);
        const notifications = dedupeNotifications([n, ...s.notifications]);
        if (alreadyKnown || isCoveredByWatermark(n, wm)) {
          return { notifications };
        }
        const ids = [n.id, ...s.unreadNotificationIds.filter((x) => x !== n.id)];
        return {
          notifications,
          unreadNotificationIds: ids,
          unreadNotificationCount: ids.length,
        };
      }),
    clearUnreadNotifications: () =>
      set((s) => {
        const newest = s.notifications[0];
        const maxCreated = s.notifications.reduce((acc, item) => {
          const ts = Date.parse(item.createdAt);
          return Number.isFinite(ts) && ts > acc ? ts : acc;
        }, 0);
        const prevWm = readNotificationWatermark(s.hostId);
        writeNotificationWatermark(s.hostId, {
          lastNotificationReadAt: Math.max(prevWm.lastNotificationReadAt, maxCreated, Date.now()),
          lastNotificationId: newest?.id ?? prevWm.lastNotificationId,
        });
        return { unreadNotificationCount: 0, unreadNotificationIds: [] };
      }),
    clearAgentNotifications: (agentId, agentName) =>
      set((s) => {
        const normName = typeof agentName === 'string' ? agentName.trim().toLowerCase() : '';
        const matchingIds = new Set(
          s.notifications
            .filter((n) => {
              if (resolveNotifAgentId(n) === agentId) return true;
              if (normName && typeof n.title === 'string') {
                const nt = n.title.trim().toLowerCase();
                return (
                  nt === normName ||
                  nt.startsWith(`${normName} `) ||
                  nt.startsWith(`${normName}·`) ||
                  nt.startsWith(`${normName}:`) ||
                  nt.startsWith(`${normName}-`)
                );
              }
              return false;
            })
            .map((n) => n.id),
        );
        if (matchingIds.size === 0 && s.unreadNotificationIds.length === 0 && s.unreadNotificationCount === 0) {
          return {};
        }
        const ids = s.unreadNotificationIds.filter((id) => !matchingIds.has(id));
        if (ids.length === 0 && (s.unreadNotificationIds.length > 0 || s.unreadNotificationCount > 0)) {
          const newest = s.notifications[0];
          const prevWm = readNotificationWatermark(s.hostId);
          writeNotificationWatermark(s.hostId, {
            lastNotificationReadAt: Math.max(prevWm.lastNotificationReadAt, Date.now()),
            lastNotificationId: newest?.id ?? prevWm.lastNotificationId,
          });
        }
        return {
          unreadNotificationIds: ids,
          unreadNotificationCount: ids.length,
        };
      }),
    markNotificationRead: (id) =>
      set((s) => {
        const ids = s.unreadNotificationIds.filter((x) => x !== id);
        if (ids.length === 0 && s.unreadNotificationIds.length > 0) {
          const item = s.notifications.find((n) => n.id === id);
          const itemTs = item ? Date.parse(item.createdAt) : 0;
          const prevWm = readNotificationWatermark(s.hostId);
          writeNotificationWatermark(s.hostId, {
            lastNotificationReadAt: Math.max(prevWm.lastNotificationReadAt, Number.isFinite(itemTs) ? itemTs : 0, Date.now()),
            lastNotificationId: item?.id ?? prevWm.lastNotificationId,
          });
        }
        return {
          unreadNotificationIds: ids,
          unreadNotificationCount: ids.length,
        };
      }),
    clearNotifications: async () => {
      const prev = { notifications: get().notifications, ids: get().unreadNotificationIds, count: get().unreadNotificationCount };
      set({ notifications: [], unreadNotificationCount: 0, unreadNotificationIds: [] });
      try {
        await api.clearNotifications();
      } catch (err) {
        set({
          notifications: prev.notifications,
          unreadNotificationIds: prev.ids,
          unreadNotificationCount: prev.count,
        });
        throw err;
      }
    },
    setNotificationsEnabled: async (isEnabled) => {
      const before = get().hostSettings;
      writeLocalNotificationsEnabled(get().hostId, isEnabled);
      set({ hostSettings: { ...before, notifications: { ...before.notifications, isEnabled } } });
      try {
        void getDesktopBridge()?.notify?.setPreferences?.({ enabled: isEnabled })?.catch?.(() => undefined);
      } catch {
        // ignore bridge sync error
      }
      try {
        await get().updateHostSettings({ notifications: { isEnabled } });
      } catch (err) {
        const status =
          typeof err === 'object' && err !== null && 'status' in err
            ? Number((err as { status?: unknown }).status)
            : typeof err === 'object' && err !== null && 'statusCode' in err
              ? Number((err as { statusCode?: unknown }).statusCode)
              : NaN;
        const msg = err instanceof Error ? err.message : String(err ?? '');
        const isLegacyUnsupported =
          status === 400 ||
          status === 404 ||
          status === 405 ||
          status === 501 ||
          /unknown|invalid|unsupported|not found|not implemented|页面不存在/i.test(msg);
        if (isLegacyUnsupported) {
          return;
        }
        // Keep user preference locally even on older/strict hosts, do not snap the switch back off.
        return;
      }
    },
    dismissTray: async (id) => {
      set((s) => ({ trays: s.trays.filter((t) => t.id !== id) }));
      try {
        await api.dismissTray(id);
      } catch {
        // ignore
      }
    },
    loadActivityInbox: async (opts) => {
      if (!get().authenticated) return [];
      const capturedSessionGen = get().sessionGeneration ?? 0;
      const capturedAccountId = get().activeAccount?.id ?? null;
      const items = await api.getActivityInbox(opts);
      const latest = get();
      if (
        !latest.authenticated ||
        (latest.sessionGeneration ?? 0) !== capturedSessionGen ||
        (latest.activeAccount?.id ?? null) !== capturedAccountId
      ) {
        return latest.activityInbox;
      }
      set({
        activityInbox: items,
        activityInboxUnreadCount: items.filter((it) => it.status === 'unread').length,
      });
      return items;
    },
    markAllActivityInboxRead: async () => {
      const prev = get().activityInbox;
      const prevCount = get().activityInboxUnreadCount;
      const now = Date.now();
      set({
        activityInbox: prev.map((it) =>
          it.status === 'unread' ? { ...it, status: 'read', readAtMs: it.readAtMs ?? now, updatedAtMs: now } : it,
        ),
        activityInboxUnreadCount: 0,
      });
      try {
        await api.markAllActivityInboxRead();
      } catch (err) {
        set({ activityInbox: prev, activityInboxUnreadCount: prevCount });
        throw err;
      }
    },
    setActivityInboxState: async (itemId, state, resolution) => {
      const prev = get().activityInbox;
      const prevCount = get().activityInboxUnreadCount;
      const now = Date.now();
      const next = prev.map((it) =>
        it.id === itemId
          ? {
              ...it,
              status: state,
              readAtMs: state === 'unread' ? it.readAtMs : it.readAtMs ?? now,
              resolvedAtMs: state === 'resolved' ? now : it.resolvedAtMs,
              updatedAtMs: now,
            }
          : it,
      );
      set({
        activityInbox: next,
        activityInboxUnreadCount: next.filter((it) => it.status === 'unread').length,
      });
      try {
        await api.setActivityInboxState(itemId, state, resolution);
      } catch (err) {
        set({ activityInbox: prev, activityInboxUnreadCount: prevCount });
        throw err;
      }
    },
    rerunAutomationFromCard: async (automationId, activityItemId) => {
      await api.rerunAutomationFromCard(automationId);
      if (activityItemId) {
        await get().setActivityInboxState(activityItemId, 'read').catch(() => undefined);
      }
    },
    setVoiceCallNudge: (nudge) =>
      set({
        voiceCallNudge: nudge ? { ...nudge, receivedAtMs: Date.now() } : null,
      }),
    dismissVoiceCallNudge: () => set({ voiceCallNudge: null }),
    setIncomingCall: (incomingCall) => set({ incomingCall }),
    clearIncomingCall: (callId) =>
      set((s) => {
        if (!s.incomingCall) return s;
        if (callId && s.incomingCall.callId !== callId) return s;
        return { incomingCall: null };
      }),
  };
});

const systemThemeQuery = typeof window !== 'undefined' ? window.matchMedia?.(SYSTEM_DARK_QUERY) : undefined;
const onSystemThemeChange = ({ matches }: MediaQueryListEvent) => {
  const systemTheme = matches ? 'dark' : 'light';
  if (useSessionStore.getState().appearance === 'auto') applyEffectiveTheme(systemTheme);
  useSessionStore.setState({ systemTheme });
};
systemThemeQuery?.addEventListener?.('change', onSystemThemeChange);
import.meta.hot?.dispose(() => systemThemeQuery?.removeEventListener?.('change', onSystemThemeChange));
