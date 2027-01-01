import { create } from 'zustand';
import type { BotAvatarStyleId } from '@rokbot/design-tokens';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import type { CuaDriverSnapshot } from '@/transport/desktop-bridge';
import { getDesktopBridge } from '@/transport/desktop-bridge';

export type AppRoute = 'login' | 'workspace';
export type MobileView = 'list' | 'chat' | 'detail';
export type RightPanelTab =
  | 'detail'
  | 'files'
  | 'tools'
  | 'skills'
  | 'routines'
  | 'notifications'
  | 'memory'
  | 'browser'
  | 'computer'
  | 'canvas'
  | 'library'
  | 'context'
  | 'stage';

export type StageViewerKind =
  | 'diff'
  | 'docx'
  | 'xlsx'
  | 'pdf'
  | 'markdown'
  | 'canvas'
  | 'mermaid'
  | 'svg'
  | 'code'
  | 'link'
  | 'page'
  | 'file';

export interface StageItem {
  id: string;
  kind: StageViewerKind;
  title: string;
  subtitle?: string;
  agentId?: string;
  content?: string;
  url?: string;
  path?: string;
  base64?: string;
  fileName?: string;
  mimeType?: string;
  language?: string;
  diffOld?: string;
  diffNew?: string;
}

export type ConnectorsTab = 'catalog' | 'cua' | 'accounts' | 'permissions' | 'gateways';

export type SettingsAnchor =
  | 'account'
  | 'desktop-quick-access'
  | 'models'
  | 'usage'
  | 'appearance'
  | 'notifications'
  | 'autoreview'
  | 'vault'
  | 'plugins'
  | 'connectors'
  | 'mcp-bridge'
  | 'computer-control'
  | 'coding-workbench'
  | 'suggestions'
  | 'proactive'
  | 'computers'
  | 'memory'
  | 'migrate'
  | 'diagnostics'
  | 'updates'
  | 'about';

export interface ToastItem {
  id: string;
  message: string;
  tone: 'info' | 'success' | 'warning' | 'danger';
  action?: { label: string; onClick: () => void };
}

export interface LightboxImageItem {
  id: string;
  src: string;
  name: string;
  path?: string;
  kind?: 'image' | 'video';
  caption?: string;
  posterUrl?: string;
  agentId?: string;
}

export interface LightboxState {
  images: LightboxImageItem[];
  index: number;
  selectMode?: boolean;
}

export type VoiceCallPhase = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'ending' | 'failed';

export interface VoiceCallFeedbackState {
  agentId: string;
  agentName: string;
  callId: string;
  durationSec: number;
}

export interface AgentExchangeTarget {
  agentId: string;
  peerAgentId: string;
  peerName: string;
  peerAvatar?: string;
}

export interface ComputerModalState {
  agentId: string;
  initialInteractive?: boolean;
  windowIndex?: number;
}

export interface AppUpdateNotice {
  platform: string;
  versionName: string;
  versionCode?: number;
  releaseNotes?: string;
  releaseNotesZh?: string;
  releaseNotesEn?: string;
  releaseNotesByLocale?: Record<string, string>;
  downloadUrl?: string;
  deltaCount?: number;
  dismissed?: boolean;
  source: 'push' | 'auto-check';
}

export interface WorkbenchTabParams {
  machineId?: string;
  conversationId?: string;
  projectId?: string;
  subPath?: string;
  query?: Record<string, string>;
  navNonce?: number;
  prompt?: string;
  handoffId?: string;
  promptNonce?: number;
}

export interface PendingTemplateImport {
  id?: string;
  token?: string;
  url?: string;
  data?: string;
}

interface UiState {
  route: AppRoute;
  mobileView: MobileView;
  workspaceMode: 'chat' | 'workbench';
  activeWorkbenchTabId: string | null;
  mountedWorkbenchTabs: string[];
  workbenchParams: Record<string, WorkbenchTabParams>;
  rightPanelOpen: boolean;
  rightPanelTab: RightPanelTab;
  rightPanelWidth: number;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  stageItem: StageItem | null;
  pendingComposerQuote: string | null;
  shortcutsOpen: boolean;
  traysOpen: boolean;
  tasksHubOpen: boolean;
  templatesOpen: boolean;
  hiddenDrawerOpen: boolean;
  skillsReviewRevision: number;
  taskProgressRevision: number;
  updatesRevision: number;
  appUpdateNotice: AppUpdateNotice | null;
  settingsOpen: boolean;
  settingsSection: SettingsAnchor;
  settingsHighlightId: string | null;
  settingsHighlightSeq: number;
  usageFilterAgentId: string | null;
  connectorsOpen: boolean;
  connectorsTab: ConnectorsTab;
  cuaStatus: CuaDriverSnapshot | null;
  cuaIndicatorEnabled: boolean;
  spotlightShortcut: string;
  cuaEmergencyStopShortcut: string;
  pendingConnectLink: {
    url: string;
    username?: string;
    password?: string;
    auto?: boolean;
    tab?: string;
    theme?: 'light' | 'dark';
  } | null;
  pendingTemplateImport: PendingTemplateImport | null;
  newBotOpen: boolean;
  newGroupOpen: boolean;
  searchOpen: boolean;
  notificationsOpen: boolean;
  accountSwitcherOpen: boolean;
  pluginStudioOpen: boolean;
  onboardingOpen: boolean;
  changelogOpen: boolean;
  pluginRuntimeRevision: number;
  pluginDrawer: { pluginId: string; title: string; url: string } | null;
  voiceCallAgentId: string | null;
  voiceCallPhase: VoiceCallPhase;
  voiceCallElapsedSec: number;
  voiceCallMinimized: boolean;
  voiceCallFeedback: VoiceCallFeedbackState | null;
  pendingIncomingCallId: string | null;
  pendingJumpEntryId: string | null;
  pendingJumpSeq: number;
  composerSuggestionsVisible: boolean;
  suggestionsDisplayStyle: 'popover' | 'strip';
  /** Master switch from host suggestions settings (`enabled`). */
  suggestionsEnabled: boolean;
  /** Host setting `runningChipsEnabled`: show the quick-actions bar while a bot is running. */
  runningChipsEnabled: boolean;
  botColorInChatEnabled: boolean;
  streamingReplies: boolean;
  defaultBotAvatarStyle: BotAvatarStyleId;
  lightbox: LightboxState | null;
  computerModal: ComputerModalState | null;
  agentExchangeTarget: AgentExchangeTarget | null;
  activeContextEntryId: string | null;
  foreverBoxRevisionByAgent: Record<string, number>;
  vncThumbnailByAgent: Record<string, { dataUrl: string; updatedAtMs: number }>;
  vncExitShortcut: string;
  toolDrawerEntry: TolerantTranscriptEntry | null;
  toasts: ToastItem[];

  setRoute: (route: AppRoute) => void;
  setMobileView: (view: MobileView) => void;
  openWorkbenchTab: (tabId: string, params?: Omit<WorkbenchTabParams, 'promptNonce'>) => void;
  closeWorkbench: () => void;
  setRightPanelOpen: (open: boolean) => void;
  toggleRightPanel: () => void;
  setRightPanelTab: (tab: RightPanelTab) => void;
  setRightPanelWidth: (width: number) => void;
  setSidebarWidth: (width: number) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleSidebarCollapsed: () => void;
  openStageItem: (item: StageItem) => void;
  closeStageItem: () => void;
  setPendingComposerQuote: (quote: string | null) => void;
  setShortcutsOpen: (open: boolean) => void;
  setTraysOpen: (open: boolean) => void;
  setTasksHubOpen: (open: boolean) => void;
  setTemplatesOpen: (open: boolean) => void;
  setHiddenDrawerOpen: (open: boolean) => void;
  bumpSkillsReviewRevision: () => void;
  bumpTaskProgressRevision: () => void;
  bumpUpdatesRevision: () => void;
  setAppUpdateNotice: (notice: AppUpdateNotice | null) => void;
  dismissAppUpdateNotice: () => void;
  openSettings: (section?: SettingsAnchor, highlightItemId?: string | null) => void;
  clearSettingsHighlight: () => void;
  setUsageFilterAgentId: (agentId: string | null) => void;
  openFullUsage: (agentId?: string | null) => void;
  closeSettings: () => void;
  openConnectors: (tab?: ConnectorsTab) => void;
  closeConnectors: () => void;
  setCuaStatus: (status: CuaDriverSnapshot | null) => void;
  setCuaIndicatorEnabled: (enabled: boolean) => void;
  setSpotlightShortcut: (shortcut: string) => void;
  setCuaEmergencyStopShortcut: (shortcut: string) => void;
  setPendingConnectLink: (link: UiState['pendingConnectLink']) => void;
  setPendingTemplateImport: (pending: PendingTemplateImport | null) => void;
  setNewBotOpen: (open: boolean) => void;
  setNewGroupOpen: (open: boolean) => void;
  setSearchOpen: (open: boolean) => void;
  setNotificationsOpen: (open: boolean) => void;
  setAccountSwitcherOpen: (open: boolean) => void;
  setPluginStudioOpen: (open: boolean) => void;
  setOnboardingOpen: (open: boolean) => void;
  setChangelogOpen: (open: boolean) => void;
  bumpPluginRuntimeRevision: () => void;
  setPluginDrawer: (drawer: { pluginId: string; title: string; url: string } | null) => void;
  setVoiceCallAgentId: (agentId: string | null) => void;
  setPendingIncomingCallId: (callId: string | null) => void;
  setVoiceCallMeta: (
    patch: Partial<{
      voiceCallPhase: VoiceCallPhase;
      voiceCallElapsedSec: number;
      voiceCallMinimized: boolean;
    }>,
  ) => void;
  setVoiceCallFeedback: (feedback: VoiceCallFeedbackState | null) => void;
  setPendingJumpEntryId: (entryId: string | null) => void;
  setComposerSuggestionsVisible: (visible: boolean) => void;
  setSuggestionsDisplayStyle: (style: 'popover' | 'strip') => void;
  setSuggestionsEnabled: (enabled: boolean) => void;
  setRunningChipsEnabled: (enabled: boolean) => void;
  setBotColorInChatEnabled: (enabled: boolean) => void;
  setStreamingReplies: (enabled: boolean) => void;
  setDefaultBotAvatarStyle: (style: BotAvatarStyleId) => void;
  openLightbox: (images: LightboxImageItem[], index?: number, opts?: { selectMode?: boolean }) => void;
  closeLightbox: () => void;
  openComputerModal: (
    agentId: string,
    opts?: { initialInteractive?: boolean; windowIndex?: number },
  ) => void;
  closeComputerModal: () => void;
  openAgentExchange: (target: AgentExchangeTarget) => void;
  closeAgentExchange: () => void;
  setActiveContextEntryId: (entryId: string | null) => void;
  bumpForeverBoxRevision: (agentId: string) => void;
  setVncThumbnail: (agentId: string, dataUrl: string) => void;
  setVncExitShortcut: (shortcut: string) => void;
  setToolDrawerEntry: (entry: TolerantTranscriptEntry | null) => void;
  dismissOverlaysForNavigation: () => void;
  pushToast: (
    message: string,
    tone?: ToastItem['tone'],
    opts?: { durationMs?: number; action?: { label: string; onClick: () => void } },
  ) => void;
  dismissToast: (id: string) => void;
}

const DEFAULT_AVATAR_STYLE_STORAGE_KEY = 'rokbot.defaultAvatarStyle';
const VALID_AVATAR_STYLES = new Set<BotAvatarStyleId>([
  'orb',
  'chassis',
  'antenna',
  'visor',
  'pixel',
  'official',
]);

function readStoredDefaultBotAvatarStyle(): BotAvatarStyleId {
  try {
    const v = localStorage.getItem(DEFAULT_AVATAR_STYLE_STORAGE_KEY)?.trim().toLowerCase();
    if (v && VALID_AVATAR_STYLES.has(v as BotAvatarStyleId)) {
      return v as BotAvatarStyleId;
    }
  } catch {
    // ignore storage errors
  }
  return 'orb';
}

const toastTimers = new Map<string, ReturnType<typeof setTimeout>>();

function readStoredBotColorInChat(): boolean {
  try {
    const v = localStorage.getItem('rokbot.botColorInChat');
    return v === '1' || v === 'true';
  } catch {
    return false;
  }
}

function readStoredBoolFlag(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    if (v === null) return fallback;
    return v === '1' || v === 'true';
  } catch {
    return fallback;
  }
}

const DEFAULT_VNC_EXIT_SHORTCUT = 'Ctrl+Shift+Escape';

const DEFAULT_CUA_EMERGENCY_STOP_SHORTCUT = 'CmdOrCtrl+Shift+.';
const DEFAULT_SPOTLIGHT_SHORTCUT_VALUE =
  typeof navigator !== 'undefined' && /Linux/i.test(navigator.userAgent || '')
    ? 'Control+Alt+Space'
    : 'Alt+Space';

function readInitialSpotlightShortcut(): string {
  const fromBoot = getDesktopBridge()?.bootSnapshot?.preferences?.spotlightShortcut;
  return typeof fromBoot === 'string' ? fromBoot : DEFAULT_SPOTLIGHT_SHORTCUT_VALUE;
}

function readInitialCuaEmergencyStopShortcut(): string {
  const fromBoot = getDesktopBridge()?.bootSnapshot?.preferences?.cuaEmergencyStopShortcut;
  return typeof fromBoot === 'string' ? fromBoot : DEFAULT_CUA_EMERGENCY_STOP_SHORTCUT;
}

function readStoredCuaIndicatorEnabled(): boolean {
  const fromBoot = getDesktopBridge()?.bootSnapshot?.preferences?.runtime?.cuaIndicatorEnabled;
  if (typeof fromBoot === 'boolean') {
    return fromBoot;
  }
  try {
    const v = localStorage.getItem('rokbot.cuaIndicatorEnabled');
    return v !== '0';
  } catch {
    return true;
  }
}

function readStoredVncExitShortcut(): string {
  try {
    const v = localStorage.getItem('rokbot.vncExitShortcut')?.trim();
    return v || DEFAULT_VNC_EXIT_SHORTCUT;
  } catch {
    return DEFAULT_VNC_EXIT_SHORTCUT;
  }
}

function readStoredSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem('rokbot.sidebarCollapsed') === '1';
  } catch {
    return false;
  }
}

export const useUiStore = create<UiState>((set, get) => ({
  route: 'login',
  mobileView: 'list',
  workspaceMode: 'chat',
  activeWorkbenchTabId: null,
  mountedWorkbenchTabs: [],
  workbenchParams: {},
  rightPanelOpen: false,
  rightPanelTab: 'detail',
  rightPanelWidth: 340,
  sidebarWidth: 280,
  sidebarCollapsed: readStoredSidebarCollapsed(),
  stageItem: null,
  pendingComposerQuote: null,
  shortcutsOpen: false,
  traysOpen: false,
  tasksHubOpen: false,
  templatesOpen: false,
  hiddenDrawerOpen: false,
  skillsReviewRevision: 0,
  taskProgressRevision: 0,
  updatesRevision: 0,
  appUpdateNotice: null,
  settingsOpen: false,
  settingsSection: 'account',
  settingsHighlightId: null,
  settingsHighlightSeq: 0,
  usageFilterAgentId: null,
  connectorsOpen: false,
  connectorsTab: 'catalog',
  cuaStatus: null,
  cuaIndicatorEnabled: readStoredCuaIndicatorEnabled(),
  spotlightShortcut: readInitialSpotlightShortcut(),
  cuaEmergencyStopShortcut: readInitialCuaEmergencyStopShortcut(),
  pendingConnectLink: null,
  pendingTemplateImport: null,
  newBotOpen: false,
  newGroupOpen: false,
  searchOpen: false,
  notificationsOpen: false,
  accountSwitcherOpen: false,
  pluginStudioOpen: false,
  onboardingOpen: false,
  changelogOpen: false,
  pluginRuntimeRevision: 0,
  pluginDrawer: null,
  voiceCallAgentId: null,
  voiceCallPhase: 'idle',
  voiceCallElapsedSec: 0,
  voiceCallMinimized: false,
  voiceCallFeedback: null,
  pendingIncomingCallId: null,
  pendingJumpEntryId: null,
  pendingJumpSeq: 0,
  composerSuggestionsVisible: false,
  suggestionsDisplayStyle: (() => {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem('rokbot.suggestionsDisplayStyle');
        return localStorage.getItem('rokbot.suggestionsDisplayStyle.v2') === 'popover'
          ? 'popover'
          : 'strip';
      }
      return 'strip';
    } catch {
      return 'strip';
    }
  })(),
  suggestionsEnabled: readStoredBoolFlag('rokbot.suggestionsEnabled', true),
  runningChipsEnabled: readStoredBoolFlag('rokbot.runningChipsEnabled', true),
  botColorInChatEnabled: readStoredBotColorInChat(),
  streamingReplies: (() => {
    try {
      return typeof localStorage !== 'undefined' && localStorage.getItem('rokbot.streamingReplies') === '1';
    } catch {
      return false;
    }
  })(),
  defaultBotAvatarStyle: readStoredDefaultBotAvatarStyle(),
  lightbox: null,
  computerModal: null,
  agentExchangeTarget: null,
  activeContextEntryId: null,
  foreverBoxRevisionByAgent: {},
  vncThumbnailByAgent: {},
  vncExitShortcut: readStoredVncExitShortcut(),
  toolDrawerEntry: null,
  toasts: [],

  setRoute: (route) => set({ route }),
  setMobileView: (mobileView) => set({ mobileView }),
  openWorkbenchTab: (tabId, params) =>
    set((s) => {
      const nextMounted = s.mountedWorkbenchTabs.includes(tabId)
        ? s.mountedWorkbenchTabs
        : [...s.mountedWorkbenchTabs, tabId];
      const prevParams = s.workbenchParams[tabId] ?? {};
      const hasNavUpdate =
        params !== undefined &&
        (params.conversationId !== undefined ||
          params.projectId !== undefined ||
          params.subPath !== undefined ||
          params.query !== undefined);
      const nextParams: WorkbenchTabParams = {
        ...prevParams,
        ...(params?.machineId !== undefined ? { machineId: params.machineId } : {}),
        ...(params?.conversationId !== undefined
          ? { conversationId: params.conversationId || undefined }
          : {}),
        ...(params?.projectId !== undefined
          ? { projectId: params.projectId || undefined }
          : {}),
        ...(params?.subPath !== undefined ? { subPath: params.subPath || undefined } : {}),
        ...(params?.query !== undefined ? { query: params.query } : {}),
        ...(hasNavUpdate ? { navNonce: Date.now() } : {}),
        ...(params?.handoffId !== undefined ? { handoffId: params.handoffId || undefined } : {}),
        ...(params?.prompt !== undefined || params?.handoffId !== undefined
          ? { ...(params?.prompt !== undefined ? { prompt: params.prompt } : {}), promptNonce: Date.now() }
          : {}),
      };
      return {
        workspaceMode: 'workbench',
        activeWorkbenchTabId: tabId,
        mountedWorkbenchTabs: nextMounted,
        workbenchParams: { ...s.workbenchParams, [tabId]: nextParams },
        settingsOpen: false,
      };
    }),
  closeWorkbench: () => set({ workspaceMode: 'chat' }),
  setRightPanelOpen: (rightPanelOpen) => set({ rightPanelOpen }),
  toggleRightPanel: () =>
    set((s) => ({
      rightPanelOpen: !s.rightPanelOpen,
      ...(!s.rightPanelOpen ? { rightPanelTab: 'detail' as const } : {}),
    })),
  setRightPanelTab: (rightPanelTab) => set({ rightPanelTab, rightPanelOpen: true }),
  setRightPanelWidth: (width) => set({ rightPanelWidth: Math.min(680, Math.max(300, width)) }),
  setSidebarWidth: (width) => set({ sidebarWidth: Math.min(360, Math.max(220, width)) }),
  setSidebarCollapsed: (sidebarCollapsed) => {
    try {
      localStorage.setItem('rokbot.sidebarCollapsed', sidebarCollapsed ? '1' : '0');
    } catch {
      // ignore
    }
    set({ sidebarCollapsed });
  },
  toggleSidebarCollapsed: () =>
    set((s) => {
      const next = !s.sidebarCollapsed;
      try {
        localStorage.setItem('rokbot.sidebarCollapsed', next ? '1' : '0');
      } catch {
        // ignore
      }
      return { sidebarCollapsed: next };
    }),
  openStageItem: (stageItem) => set({ stageItem, rightPanelTab: 'stage', rightPanelOpen: true }),
  closeStageItem: () =>
    set((s) => ({
      stageItem: null,
      rightPanelTab: s.rightPanelTab === 'stage' ? 'detail' : s.rightPanelTab,
    })),
  setPendingComposerQuote: (pendingComposerQuote) => set({ pendingComposerQuote }),
  setShortcutsOpen: (shortcutsOpen) => set({ shortcutsOpen }),
  setTraysOpen: (traysOpen) => set({ traysOpen }),
  setTasksHubOpen: (tasksHubOpen) => set({ tasksHubOpen }),
  setTemplatesOpen: (templatesOpen) =>
    set(templatesOpen ? { templatesOpen } : { templatesOpen: false, pendingTemplateImport: null }),
  setHiddenDrawerOpen: (hiddenDrawerOpen) => set({ hiddenDrawerOpen }),
  bumpSkillsReviewRevision: () =>
    set((s) => ({ skillsReviewRevision: s.skillsReviewRevision + 1 })),
  bumpTaskProgressRevision: () =>
    set((s) => ({ taskProgressRevision: s.taskProgressRevision + 1 })),
  bumpUpdatesRevision: () =>
    set((s) => ({ updatesRevision: s.updatesRevision + 1 })),
  setAppUpdateNotice: (appUpdateNotice) => set({ appUpdateNotice }),
  dismissAppUpdateNotice: () =>
    set((s) =>
      s.appUpdateNotice ? { appUpdateNotice: { ...s.appUpdateNotice, dismissed: true } } : s,
    ),
  openSettings: (section = 'account', highlightItemId = null) =>
    set((s) => ({
      settingsOpen: true,
      settingsSection: section,
      settingsHighlightId: highlightItemId || null,
      ...(highlightItemId ? { settingsHighlightSeq: s.settingsHighlightSeq + 1 } : {}),
    })),
  clearSettingsHighlight: () => set({ settingsHighlightId: null }),
  setUsageFilterAgentId: (usageFilterAgentId) => set({ usageFilterAgentId }),
  openFullUsage: (agentId = null) =>
    set({
      usageFilterAgentId: agentId ?? null,
      settingsSection: 'usage',
      settingsHighlightId: null,
      settingsOpen: true,
    }),
  closeSettings: () => set({ settingsOpen: false, settingsHighlightId: null }),
  openConnectors: (tab = 'catalog') =>
    tab === 'cua'
      ? set({
          connectorsOpen: false,
          settingsSection: 'computer-control',
          settingsOpen: true,
        })
      : set({ connectorsOpen: true, connectorsTab: tab }),
  closeConnectors: () => set({ connectorsOpen: false }),
  setCuaStatus: (cuaStatus) => set({ cuaStatus }),
  setCuaIndicatorEnabled: (enabled) => {
    try {
      localStorage.setItem('rokbot.cuaIndicatorEnabled', enabled ? '1' : '0');
    } catch {
      // ignore storage errors
    }
    set({ cuaIndicatorEnabled: enabled });
  },
  setSpotlightShortcut: (spotlightShortcut) => set({ spotlightShortcut }),
  setCuaEmergencyStopShortcut: (cuaEmergencyStopShortcut) => set({ cuaEmergencyStopShortcut }),
  setPendingConnectLink: (pendingConnectLink) => set({ pendingConnectLink }),
  setPendingTemplateImport: (pendingTemplateImport) => set({ pendingTemplateImport }),
  setNewBotOpen: (newBotOpen) => set({ newBotOpen }),
  setNewGroupOpen: (newGroupOpen) => set({ newGroupOpen }),
  setSearchOpen: (searchOpen) => set({ searchOpen }),
  setNotificationsOpen: (notificationsOpen) => set({ notificationsOpen }),
  setAccountSwitcherOpen: (accountSwitcherOpen) => set({ accountSwitcherOpen }),
  setPluginStudioOpen: (pluginStudioOpen) => set({ pluginStudioOpen }),
  setOnboardingOpen: (onboardingOpen) => set({ onboardingOpen }),
  setChangelogOpen: (changelogOpen) => set({ changelogOpen }),
  bumpPluginRuntimeRevision: () =>
    set((s) => ({ pluginRuntimeRevision: s.pluginRuntimeRevision + 1 })),
  setPluginDrawer: (pluginDrawer) => set({ pluginDrawer }),
  setVoiceCallAgentId: (voiceCallAgentId) =>
    set((s) => ({
      voiceCallAgentId,
      ...(voiceCallAgentId === null
        ? { voiceCallPhase: 'idle', voiceCallElapsedSec: 0, voiceCallMinimized: false }
        : {
            voiceCallPhase: s.voiceCallAgentId === voiceCallAgentId ? s.voiceCallPhase : 'connecting',
            voiceCallElapsedSec: s.voiceCallAgentId === voiceCallAgentId ? s.voiceCallElapsedSec : 0,
            voiceCallMinimized: false,
            voiceCallFeedback: null,
          }),
    })),
  setVoiceCallMeta: (patch) => set(patch),
  setVoiceCallFeedback: (voiceCallFeedback) => set({ voiceCallFeedback }),
  setPendingIncomingCallId: (pendingIncomingCallId) => set({ pendingIncomingCallId }),
  setPendingJumpEntryId: (pendingJumpEntryId) =>
    set((s) => ({
      pendingJumpEntryId,
      ...(pendingJumpEntryId ? { pendingJumpSeq: s.pendingJumpSeq + 1 } : {}),
    })),
  setComposerSuggestionsVisible: (composerSuggestionsVisible) => set({ composerSuggestionsVisible }),
  setSuggestionsDisplayStyle: (suggestionsDisplayStyle) => {
    try {
      localStorage.removeItem('rokbot.suggestionsDisplayStyle');
      localStorage.setItem('rokbot.suggestionsDisplayStyle.v2', suggestionsDisplayStyle);
    } catch {
      // ignore
    }
    set({ suggestionsDisplayStyle });
  },
  setSuggestionsEnabled: (suggestionsEnabled) => {
    try {
      localStorage.setItem('rokbot.suggestionsEnabled', suggestionsEnabled ? '1' : '0');
    } catch {
      // ignore
    }
    set({ suggestionsEnabled });
  },
  setRunningChipsEnabled: (runningChipsEnabled) => {
    try {
      localStorage.setItem('rokbot.runningChipsEnabled', runningChipsEnabled ? '1' : '0');
    } catch {
      // ignore
    }
    set({ runningChipsEnabled });
  },
  setBotColorInChatEnabled: (botColorInChatEnabled) => {
    try {
      localStorage.setItem('rokbot.botColorInChat', botColorInChatEnabled ? '1' : '0');
    } catch {
      // ignore
    }
    set({ botColorInChatEnabled });
  },
  setStreamingReplies: (streamingReplies) => {
    try {
      localStorage.setItem('rokbot.streamingReplies', streamingReplies ? '1' : '0');
    } catch {
      // ignore
    }
    set({ streamingReplies });
  },
  setDefaultBotAvatarStyle: (defaultBotAvatarStyle) => {
    try {
      localStorage.setItem(DEFAULT_AVATAR_STYLE_STORAGE_KEY, defaultBotAvatarStyle);
    } catch {
      // ignore storage errors
    }
    set({ defaultBotAvatarStyle });
  },
  openLightbox: (images, index = 0, opts) =>
    set({
      lightbox: {
        images,
        index,
        ...(opts?.selectMode !== undefined ? { selectMode: opts.selectMode } : {}),
      },
    }),
  closeLightbox: () => set({ lightbox: null }),
  openComputerModal: (agentId, opts) =>
    set({
      computerModal: {
        agentId,
        ...(opts?.initialInteractive !== undefined
          ? { initialInteractive: opts.initialInteractive }
          : {}),
        ...(opts?.windowIndex !== undefined ? { windowIndex: opts.windowIndex } : {}),
      },
    }),
  closeComputerModal: () => set({ computerModal: null }),
  openAgentExchange: (agentExchangeTarget) => set({ agentExchangeTarget }),
  closeAgentExchange: () => set({ agentExchangeTarget: null }),
  setActiveContextEntryId: (activeContextEntryId) => set({ activeContextEntryId }),
  bumpForeverBoxRevision: (agentId) =>
    set((s) => ({
      foreverBoxRevisionByAgent: {
        ...s.foreverBoxRevisionByAgent,
        [agentId]: (s.foreverBoxRevisionByAgent[agentId] ?? 0) + 1,
      },
    })),
  setVncThumbnail: (agentId, dataUrl) => {
    if (!agentId || !dataUrl || !dataUrl.startsWith('data:image/')) return;
    set((s) => ({
      vncThumbnailByAgent: {
        ...s.vncThumbnailByAgent,
        [agentId]: { dataUrl, updatedAtMs: Date.now() },
      },
    }));
  },
  setVncExitShortcut: (shortcut) => {
    const clean = shortcut.trim() || DEFAULT_VNC_EXIT_SHORTCUT;
    try {
      localStorage.setItem('rokbot.vncExitShortcut', clean);
    } catch {
      // ignore storage errors
    }
    set({ vncExitShortcut: clean });
  },
  setToolDrawerEntry: (toolDrawerEntry) => set({ toolDrawerEntry }),
  dismissOverlaysForNavigation: () =>
    set({
      workspaceMode: 'chat',
      settingsOpen: false,
      settingsHighlightId: null,
      connectorsOpen: false,
      notificationsOpen: false,
      lightbox: null,
      computerModal: null,
      stageItem: null,
      agentExchangeTarget: null,
      searchOpen: false,
      pluginStudioOpen: false,
      pluginDrawer: null,
      accountSwitcherOpen: false,
      tasksHubOpen: false,
      templatesOpen: false,
      pendingTemplateImport: null,
      traysOpen: false,
      changelogOpen: false,
      shortcutsOpen: false,
      newBotOpen: false,
      newGroupOpen: false,
      onboardingOpen: false,
      hiddenDrawerOpen: false,
      toolDrawerEntry: null,
    }),
  pushToast: (message, tone = 'info', opts) => {
    const durationMs = opts?.durationMs && opts.durationMs > 0 ? opts.durationMs : 3500;
    const action = opts?.action;
    const existing = get().toasts.find((t) => t.message === message && t.tone === tone);
    if (existing) {
      const oldTimer = toastTimers.get(existing.id);
      if (oldTimer) clearTimeout(oldTimer);
      const nextTimer = setTimeout(() => {
        toastTimers.delete(existing.id);
        set((s) => ({ toasts: s.toasts.filter((t) => t.id !== existing.id) }));
      }, durationMs);
      toastTimers.set(existing.id, nextTimer);
      set((s) => ({
        toasts: [
          ...s.toasts.filter((t) => t.id !== existing.id),
          { id: existing.id, message, tone, ...(action ? { action } : {}) },
        ],
      }));
      return;
    }
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    set((s) => ({ toasts: [...s.toasts.slice(-4), { id, message, tone, ...(action ? { action } : {}) }] }));
    const timer = setTimeout(() => {
      toastTimers.delete(id);
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, durationMs);
    toastTimers.set(id, timer);
  },
  dismissToast: (id) => {
    const timer = toastTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      toastTimers.delete(id);
    }
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },
}));

export function navigateUrlForRoute(route: AppRoute): void {
  if (typeof window === 'undefined') return;
  const pathname = window.location.pathname;
  const isBrowserWeb = pathname.startsWith('/web');
  if (isBrowserWeb) {
    const target = route === 'login' ? '/web/login' : '/web/';
    if (pathname !== target) {
      window.history.pushState(null, '', target);
    }
  } else {
    const targetHash = route === 'login' ? '#/login' : '#/';
    if (window.location.hash !== targetHash) {
      window.location.hash = targetHash;
    }
  }
}
