import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Loader2, RefreshCw, X } from 'lucide-react';
import { isNewerSemver, WEB_UI_VERSION } from '@/lib/app-version';
import { bi, formatBytes } from '@/lib/i18n';
import { useChatStore } from '@/stores/chat-store';
import { useOutboxStore } from '@/stores/outbox-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { startRealtimeSync, stopRealtimeSync, syncUnreadBadge } from '@/stores/sse-coordinator';
import { useUiStore, type SettingsAnchor } from '@/stores/ui-store';
import { api } from '@/transport';
import { getDesktopBridge, isMacDesktopFrameless, openHostAdminUrl } from '@/transport/desktop-bridge';
import { ChatPane } from '@/components/chat/ChatPane';
import { IncomingCallModal } from '@/components/chat/IncomingCallModal';
import { LightboxModal } from '@/components/chat/LightboxModal';
import {
  HiddenCallButton,
  VoiceCallFeedbackSheet,
  VoiceCallHostContext,
} from '@/components/chat/VoiceCallOverlay';
import { AccountSwitcherModal } from '@/components/common/AccountSwitcherModal';
import { hasOpenModal } from '@/components/common/Modal';
import { isOnboardingCompleted, OnboardingTour } from '@/components/common/OnboardingTour';
import { BotDetailPanel } from '@/components/detail/BotDetailPanel';
import { PluginSandboxedDrawer } from '@/components/plugins/PluginSlotRenderer';
import { PluginWorkbenchHub } from '@/components/plugins/PluginWorkbenchHub';
import { ChangelogModal } from '@/components/settings/ChangelogModal';
import { StageViewerPane } from '@/components/stage/StageViewers';
import { NewBotDialog } from './NewBotDialog';
import { NewGroupDialog } from './NewGroupDialog';
import { NotificationsDrawer } from './NotificationsDrawer';
import { SearchDialog } from './SearchDialog';
import { ShortcutsDialog } from './ShortcutsDialog';
import { Sidebar } from './Sidebar';
import { TasksThreadsHubModal } from './TasksThreadsHubModal';
import { TemplatesModal } from './TemplatesModal';
import { TraysDrawer } from './TraysDrawer';

const LazySettingsModal = lazy(() =>
  import('@/components/settings/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);
const LazyCloudComputerModal = lazy(() =>
  import('@/components/computer/CloudComputerModal').then((m) => ({
    default: m.CloudComputerModal,
  })),
);
const LazyConnectorsModal = lazy(() =>
  import('./ConnectorsModal').then((m) => ({ default: m.ConnectorsModal })),
);
const LazyPluginStudioModal = lazy(() =>
  import('@/components/plugins/PluginStudioModal').then((m) => ({ default: m.PluginStudioModal })),
);

export function mapDeepLinkAnchor(anchor: string): SettingsAnchor {
  const a = anchor.toLowerCase();
  if (a.includes('usage') || a === 'billing' || a === 'plan') return 'usage';
  if (a.includes('model')) return 'models';
  if (a.includes('suggestion')) return 'suggestions';
  if (a.includes('proactive')) return 'proactive';
  if (a.includes('migrate')) return 'migrate';
  if (a.includes('update')) return 'updates';
  if (a === 'about') return 'about';
  if (
    a.includes('quick-access') ||
    a.includes('quick-ask') ||
    a.includes('spotlight') ||
    a.includes('floating')
  ) {
    return 'desktop-quick-access';
  }
  if (a.includes('cua') || a.includes('computer-control') || a.includes('native-cua')) return 'computer-control';
  if (a.includes('computer') || a.includes('desktop') || a.includes('execution')) return 'computers';
  if (a.includes('plugin')) return 'plugins';
  if (a.includes('mcp-bridge')) return 'mcp-bridge';
  if (a.includes('connector') || a.includes('connected-app') || a.includes('mcp')) return 'connectors';
  if (a.includes('review')) return 'autoreview';
  if (a.includes('vault') || a.includes('secret')) return 'vault';
  if (a.includes('memory')) return 'memory';
  if (a.includes('appearance') || a.includes('notification') || a.includes('sound')) return 'appearance';
  if (a.includes('diagnostic')) return 'diagnostics';
  return 'account';
}

function useWindowWidth(): number {
  const [w, setW] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  );
  useEffect(() => {
    let rafId = 0;
    const onResize = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const next = window.innerWidth;
        setW((prev) => (prev === next ? prev : next));
      });
    };
    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      window.removeEventListener('resize', onResize);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, []);
  return w;
}

export function hasOpenOverlay(
  ui: Pick<
    ReturnType<typeof useUiStore.getState>,
    | 'settingsOpen'
    | 'connectorsOpen'
    | 'computerModal'
    | 'pluginStudioOpen'
    | 'newBotOpen'
    | 'newGroupOpen'
    | 'searchOpen'
    | 'shortcutsOpen'
    | 'traysOpen'
    | 'tasksHubOpen'
    | 'templatesOpen'
    | 'notificationsOpen'
    | 'accountSwitcherOpen'
    | 'onboardingOpen'
    | 'changelogOpen'
    | 'hiddenDrawerOpen'
    | 'pluginDrawer'
    | 'lightbox'
    | 'agentExchangeTarget'
    | 'pendingIncomingCallId'
    | 'voiceCallFeedback'
    | 'toolDrawerEntry'
  >,
  opts?: { ignoreShortcuts?: boolean },
): boolean {
  if (
    ui.settingsOpen ||
    ui.connectorsOpen ||
    Boolean(ui.computerModal) ||
    ui.pluginStudioOpen ||
    ui.newBotOpen ||
    ui.newGroupOpen ||
    ui.searchOpen ||
    (!opts?.ignoreShortcuts && ui.shortcutsOpen) ||
    ui.traysOpen ||
    ui.tasksHubOpen ||
    ui.templatesOpen ||
    ui.notificationsOpen ||
    ui.accountSwitcherOpen ||
    ui.onboardingOpen ||
    ui.changelogOpen ||
    ui.hiddenDrawerOpen ||
    Boolean(ui.pluginDrawer) ||
    Boolean(ui.lightbox) ||
    Boolean(ui.agentExchangeTarget) ||
    Boolean(ui.pendingIncomingCallId) ||
    Boolean(ui.voiceCallFeedback) ||
    Boolean(ui.toolDrawerEntry) ||
    hasOpenModal()
  ) {
    return true;
  }
  if (typeof document !== 'undefined') {
    const selector = opts?.ignoreShortcuts
      ? '[aria-modal="true"]:not([data-testid="shortcuts-dialog"])'
      : '[aria-modal="true"]';
    if (document.querySelector(selector)) {
      return true;
    }
  }
  return false;
}

export const WorkspacePage: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const boxDiskPressure = useSessionStore((s) => s.boxDiskPressure);
  const trays = useSessionStore((s) => s.trays);
  const dismissTray = useSessionStore((s) => s.dismissTray);
  const refreshHostContext = useSessionStore((s) => s.refreshHostContext);
  const cache = useSessionStore((s) => s.cache);
  const botColorInChatEnabled = useSessionStore(
    (s) => Boolean(s.hostSettings.botColorInChatEnabled),
  );

  const selectedAgentId = useRosterStore((s) => s.selectedAgentId);
  const selectAgent = useRosterStore((s) => s.selectAgent);
  const hydrateFromCache = useRosterStore((s) => s.hydrateFromCache);
  const loadAgents = useRosterStore((s) => s.loadAgents);

  const mobileView = useUiStore((s) => s.mobileView);
  const setMobileView = useUiStore((s) => s.setMobileView);
  const rightPanelOpen = useUiStore((s) => s.rightPanelOpen);
  const workspaceMode = useUiStore((s) => s.workspaceMode);
  const setRightPanelOpen = useUiStore((s) => s.setRightPanelOpen);
  const toggleRightPanel = useUiStore((s) => s.toggleRightPanel);
  const rightPanelTab = useUiStore((s) => s.rightPanelTab);
  const rightPanelWidth = useUiStore((s) => s.rightPanelWidth);
  const setRightPanelWidth = useUiStore((s) => s.setRightPanelWidth);
  const stageItem = useUiStore((s) => s.stageItem);
  const closeStageItem = useUiStore((s) => s.closeStageItem);
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useUiStore((s) => s.setSidebarCollapsed);
  const toggleSidebarCollapsed = useUiStore((s) => s.toggleSidebarCollapsed);
  const setSidebarWidth = useUiStore((s) => s.setSidebarWidth);
  const setShortcutsOpen = useUiStore((s) => s.setShortcutsOpen);
  const openSettings = useUiStore((s) => s.openSettings);
  const settingsOpen = useUiStore((s) => s.settingsOpen);
  const changelogOpen = useUiStore((s) => s.changelogOpen);
  const connectorsOpen = useUiStore((s) => s.connectorsOpen);
  const computerModal = useUiStore((s) => s.computerModal);
  const pluginStudioOpen = useUiStore((s) => s.pluginStudioOpen);
  const voiceCallAgentId = useUiStore((s) => s.voiceCallAgentId);
  const setNewBotOpen = useUiStore((s) => s.setNewBotOpen);
  const setNewGroupOpen = useUiStore((s) => s.setNewGroupOpen);
  const setSearchOpen = useUiStore((s) => s.setSearchOpen);
  const newBotOpen = useUiStore((s) => s.newBotOpen);
  const newGroupOpen = useUiStore((s) => s.newGroupOpen);
  const searchOpen = useUiStore((s) => s.searchOpen);
  const shortcutsOpen = useUiStore((s) => s.shortcutsOpen);
  const traysOpen = useUiStore((s) => s.traysOpen);
  const tasksHubOpen = useUiStore((s) => s.tasksHubOpen);
  const templatesOpen = useUiStore((s) => s.templatesOpen);
  const notificationsOpen = useUiStore((s) => s.notificationsOpen);
  const accountSwitcherOpen = useUiStore((s) => s.accountSwitcherOpen);
  const onboardingOpen = useUiStore((s) => s.onboardingOpen);
  const lightboxOpen = useUiStore((s) => Boolean(s.lightbox));
  const setOnboardingOpen = useUiStore((s) => s.setOnboardingOpen);
  const setAppUpdateNotice = useUiStore((s) => s.setAppUpdateNotice);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const authenticated = useSessionStore((s) => s.authenticated);

  // Preload SettingsModal chunk during idle time so opening Settings is instant
  useEffect(() => {
    const id = window.setTimeout(() => {
      void import('@/components/settings/SettingsModal');
    }, 600);
    return () => window.clearTimeout(id);
  }, []);

  // Auto-open interactive first-install onboarding tour once per account
  useEffect(() => {
    if (!authenticated || !activeAccount?.id) return;
    if (typeof navigator !== 'undefined' && navigator.webdriver) return;
    if (isOnboardingCompleted(activeAccount.id)) return;
    const t = window.setTimeout(() => {
      setOnboardingOpen(true);
    }, 450);
    return () => window.clearTimeout(t);
  }, [authenticated, activeAccount?.id, setOnboardingOpen]);

  const width = useWindowWidth();
  const isCompact = width < 600;
  const isExpanded = width >= 1024;

  const [swipeDragPx, setSwipeDragPx] = useState(0);
  const [isSwipingHorizontal, setIsSwipingHorizontal] = useState(false);
  const [ptrPhase, setPtrPhase] = useState<'idle' | 'pulling' | 'ready' | 'refreshing'>('idle');
  const ptrPhaseRef = useRef<'idle' | 'pulling' | 'ready' | 'refreshing'>('idle');
  const listPaneRef = useRef<HTMLDivElement>(null);
  const ptrListWrapRef = useRef<HTMLDivElement>(null);
  const listScrollerRef = useRef<HTMLElement | null>(null);
  const mobileGestureRef = useRef<{
    mode: 'none' | 'edge-back' | 'edge-detail' | 'ptr';
    startX: number;
    startY: number;
    containerWidth: number;
    lastDx: number;
    lastPtrPull: number;
  }>({ mode: 'none', startX: 0, startY: 0, containerWidth: 375, lastDx: 0, lastPtrPull: 0 });
  const updatePtrPhase = (next: 'idle' | 'pulling' | 'ready' | 'refreshing') => {
    if (ptrPhaseRef.current === next) return;
    ptrPhaseRef.current = next;
    setPtrPhase(next);
  };

  useEffect(() => {
    setSwipeDragPx(0);
    setIsSwipingHorizontal(false);
  }, [mobileView]);

  // Persist right panel state
  useEffect(() => {
    cache?.writeRightPanelOpen(rightPanelOpen);
  }, [cache, rightPanelOpen]);

  // Inform desktop bridge which agent is actively viewed for NotificationDecider suppression
  useEffect(() => {
    const winBridge = (
      typeof window !== 'undefined'
        ? (window.rokbot?.window as
            | { setViewingAgent?: (id: string | null) => void | Promise<void> }
            | undefined)
        : undefined
    );
    try {
      void winBridge?.setViewingAgent?.(selectedAgentId ?? null);
    } catch {
      // ignore
    }
  }, [selectedAgentId]);

  // Initial load + SSE realtime sync (idempotent instant hydration -> silent background refresh)
  useEffect(() => {
    let cancelled = false;
    let prewarmTimer: number | null = null;
    if (useRosterStore.getState().agents.length === 0) {
      hydrateFromCache();
    }
    useChatStore.getState().hydrateFromCache(useRosterStore.getState().selectedAgentId);
    useOutboxStore.getState().hydrate();
    void Promise.all([refreshHostContext(), loadAgents()]).then(() => {
      if (cancelled) return;
      prewarmTimer = window.setTimeout(() => {
        if (cancelled) return;
        const roster = useRosterStore.getState();
        const chat = useChatStore.getState();
        const pinnedSet = new Set(useSessionStore.getState().hostSettings.pinnedAgentIds ?? []);
        const currentSelectedId = roster.selectedAgentId;
        const candidates = roster.agents.filter(
          (a) =>
            !a.isHiddenFromSidebar &&
            a.id !== currentSelectedId &&
            !(chat.entriesByAgent[a.id] && chat.entriesByAgent[a.id]!.length > 0),
        );
        const priorityOf = (a: (typeof candidates)[number]) => {
          if (a.hasUnread || (a.unreadCount ?? 0) > 0) return 0;
          if (pinnedSet.has(a.id)) return 1;
          return 2;
        };
        const ordered = [...candidates]
          .sort((a, b) => {
            const pDiff = priorityOf(a) - priorityOf(b);
            if (pDiff !== 0) return pDiff;
            const aTs = a.lastMessageAt ?? a.lastActivityAt ?? a.updatedAtMs ?? a.updatedAt ?? 0;
            const bTs = b.lastMessageAt ?? b.lastActivityAt ?? b.updatedAtMs ?? b.updatedAt ?? 0;
            return bTs - aTs;
          })
          .slice(0, 6);
        let cursor = 0;
        const worker = async () => {
          while (!cancelled && cursor < ordered.length) {
            const next = ordered[cursor++];
            if (next) {
              await useChatStore.getState().prefetchChat(next.id);
            }
          }
        };
        void worker();
        void worker();
      }, 600);
    });
    const unsubSse = startRealtimeSync();

    const onVisibility = () => {
      if (typeof document !== 'undefined') {
        void api.setWindowFocused(!document.hidden).catch(() => undefined);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      cancelled = true;
      if (prewarmTimer !== null) {
        window.clearTimeout(prewarmTimer);
      }
      document.removeEventListener('visibilitychange', onVisibility);
      unsubSse();
      stopRealtimeSync();
    };
  }, [hydrateFromCache, loadAgents, refreshHostContext]);

  // Surface pending local CUA / computer approval requests in an always-on-top floating desktop card
  useEffect(() => {
    const bridge = getDesktopBridge();
    const fa = bridge?.floatingApproval;
    if (!fa) return;
    let lastShownEntryId: string | null = null;
    const syncPending = () => {
      const chatState = useChatStore.getState();
      const rosterState = useRosterStore.getState();
      let found: {
        agentId: string;
        entryId: string;
        requestId?: string;
        approvalType: string;
        title?: string;
        subtitle?: string;
        detail?: string;
        caution?: string;
      } | null = null;
      for (const [aid, list] of Object.entries(chatState.entriesByAgent)) {
        for (let i = list.length - 1; i >= 0; i -= 1) {
          const item = list[i] as Record<string, unknown> | undefined;
          if (!item) continue;
          const kind = String(item.kind ?? '');
          const status = String(item.status ?? '');
          const approvalType = String(item.approvalType ?? '').toLowerCase();
          const isComputerApproval =
            kind === 'approval' &&
            status === 'pending' &&
            (approvalType.includes('computer') ||
              approvalType.includes('cua') ||
              approvalType.includes('local') ||
              approvalType.includes('shell') ||
              approvalType.includes('exec'));
          if (isComputerApproval) {
            found = {
              agentId: aid,
              entryId: String(item.id ?? ''),
              ...(typeof item.requestId === 'string' ? { requestId: item.requestId } : {}),
              approvalType: String(item.approvalType ?? 'computer'),
              ...(typeof item.title === 'string' ? { title: item.title } : {}),
              ...(typeof item.subtitle === 'string' ? { subtitle: item.subtitle } : {}),
              ...(typeof item.detail === 'string'
                ? { detail: item.detail }
                : typeof item.command === 'string'
                  ? { detail: item.command }
                  : {}),
              ...(typeof item.caution === 'string' ? { caution: item.caution } : {}),
            };
            break;
          }
        }
        if (found) break;
      }
      const unfocused = typeof document !== 'undefined' ? !document.hasFocus() || document.hidden : false;
      const cuaRunning = Boolean(useUiStore.getState().cuaStatus?.running);
      if (found && (unfocused || cuaRunning)) {
        if (lastShownEntryId !== found.entryId) {
          lastShownEntryId = found.entryId;
          const ag = rosterState.agents.find((a) => a.id === found!.agentId);
          void fa
            .show({
              agentId: found.agentId,
              agentName: ag?.name,
              avatarColor: ag?.avatarColor,
              avatarShape: ag?.avatarShape,
              avatarStyle: ag?.avatarStyle,
              avatarUrl: ag?.avatarUrl ?? undefined,
              entryId: found.entryId,
              requestId: found.requestId,
              approvalType: found.approvalType,
              title: found.title,
              subtitle: found.subtitle,
              detail: found.detail,
              caution: found.caution,
            })
            .catch(() => undefined);
        }
      } else if (lastShownEntryId !== null && !found) {
        lastShownEntryId = null;
        void fa.hide().catch(() => undefined);
      }
    };
    const unsubChat = useChatStore.subscribe((state, prevState) => {
      if (state.entriesByAgent === prevState.entriesByAgent) return;
      syncPending();
    });
    const unsubResolved = fa.onResolved(() => {
      lastShownEntryId = null;
      void useChatStore.getState().refreshTail(useRosterStore.getState().selectedAgentId || '');
    });
    window.addEventListener('blur', syncPending);
    syncPending();
    return () => {
      unsubChat();
      unsubResolved();
      window.removeEventListener('blur', syncPending);
    };
  }, []);

  // Quiet background update check on session mount (Electron + Web)
  useEffect(() => {
    const bridge = getDesktopBridge();
    const detectedPlatform =
      bridge?.platform === 'win32'
        ? 'win'
        : bridge?.platform === 'linux'
          ? 'linux'
          : bridge
            ? 'mac'
            : 'web';
    let unsubUpdater: (() => void) | undefined;
    const syncDesktopUpdate = (st: {
      available?: boolean;
      currentVersion?: string;
      latestVersion?: string;
      notes?: string;
      notesZh?: string;
      notesEn?: string;
      notesByLocale?: Record<string, string>;
      downloadUrl?: string;
    }) => {
      const hasNewer =
        Boolean(st.available) &&
        Boolean(st.latestVersion) &&
        st.latestVersion !== st.currentVersion;
      if (hasNewer && st.latestVersion) {
        setAppUpdateNotice({
          platform: detectedPlatform,
          versionName: st.latestVersion,
          releaseNotes: st.notes,
          ...(st.notesZh ? { releaseNotesZh: st.notesZh } : {}),
          ...(st.notesEn ? { releaseNotesEn: st.notesEn } : {}),
          ...(st.notesByLocale ? { releaseNotesByLocale: st.notesByLocale } : {}),
          downloadUrl: st.downloadUrl,
          source: 'auto-check',
        });
      } else {
        setAppUpdateNotice(null);
      }
    };
    if (bridge?.updater) {
      unsubUpdater = bridge.updater.onStateChanged?.(syncDesktopUpdate);
    }
    const timer = window.setTimeout(() => {
      if (bridge?.updater?.check) {
        void bridge.updater
          .check()
          .then(syncDesktopUpdate)
          .catch(() => undefined);
      } else {
        void api
          .getUpdatesManifest('web')
          .then((manifest) => {
            const ver =
              manifest && typeof manifest.version === 'string'
                ? manifest.version.trim()
                : manifest && typeof manifest.versionName === 'string'
                  ? manifest.versionName.trim()
                  : '';
            if (!ver || !isNewerSemver(ver, WEB_UI_VERSION)) return;
            const rawByLocale = manifest?.releaseNotesByLocale;
            const notesByLocale =
              rawByLocale && typeof rawByLocale === 'object' && !Array.isArray(rawByLocale)
                ? (rawByLocale as Record<string, string>)
                : undefined;
            setAppUpdateNotice({
              platform: 'web',
              versionName: ver,
              releaseNotes:
                typeof manifest?.releaseNotes === 'string'
                  ? manifest.releaseNotes
                  : typeof manifest?.notes === 'string'
                    ? manifest.notes
                    : undefined,
              ...(typeof manifest?.releaseNotesZh === 'string' && manifest.releaseNotesZh.trim()
                ? { releaseNotesZh: manifest.releaseNotesZh.trim() }
                : {}),
              ...(typeof manifest?.releaseNotesEn === 'string' && manifest.releaseNotesEn.trim()
                ? { releaseNotesEn: manifest.releaseNotesEn.trim() }
                : {}),
              ...(notesByLocale ? { releaseNotesByLocale: notesByLocale } : {}),
              downloadUrl:
                typeof manifest?.downloadUrl === 'string'
                  ? manifest.downloadUrl
                  : typeof manifest?.url === 'string'
                    ? manifest.url
                    : undefined,
              source: 'auto-check',
            });
          })
          .catch(() => undefined);
      }
    }, 3000);
    return () => {
      window.clearTimeout(timer);
      unsubUpdater?.();
    };
  }, [setAppUpdateNotice]);

  // Sync UI language to desktop tray/menu
  useEffect(() => {
    const bridge = getDesktopBridge();
    void bridge?.app?.setLanguage?.(lang)?.catch?.(() => undefined);
  }, [lang]);

  // Desktop menu commands and window focus (deep links are handled at App root)
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;

    const unsubMenu = bridge.navigation.onMenuCommand((cmd) => {
      if (cmd === 'new-bot') setNewBotOpen(true);
      else if (cmd === 'new-group') setNewGroupOpen(true);
      else if (cmd === 'search') setSearchOpen(true);
      else if (cmd === 'settings') openSettings('account');
      else if (cmd === 'shortcuts') setShortcutsOpen(true);
      else if (cmd === 'toggle-right-panel') toggleRightPanel();
      else if (cmd === 'open-host-admin') {
        void openHostAdminUrl(activeAccount?.gatewayUrl);
      } else if (cmd === 'cua-emergency-stop') {
        useUiStore
          .getState()
          .pushToast(bi('CUA 已紧急停止', 'CUA emergency stop triggered', lang), 'warning');
      } else if (cmd === 'stop-run' && selectedAgentId) {
        void useChatStore.getState().interruptRun(selectedAgentId);
      } else if (cmd === 'prev-chat' || cmd === 'next-chat') {
        const list = useRosterStore.getState().agents.filter((a) => !a.isHiddenFromSidebar);
        if (list.length === 0) return;
        const idx = list.findIndex((a) => a.id === useRosterStore.getState().selectedAgentId);
        const delta = cmd === 'prev-chat' ? -1 : 1;
        const next = list[(idx + delta + list.length) % list.length];
        if (next) selectAgent(next.id);
      }
    });

    const unsubSwipe = bridge.navigation.onSwipe?.((direction) => {
      if (direction === 'right') {
        if (isCompact) setMobileView('list');
      } else if (direction === 'left' && isCompact && selectedAgentId) {
        setMobileView('detail');
      }
    });

    const unsubAppCmd = bridge.navigation.onAppCommand?.((command) => {
      const list = useRosterStore.getState().agents.filter((a) => !a.isHiddenFromSidebar);
      if (list.length === 0) return;
      const idx = list.findIndex((a) => a.id === useRosterStore.getState().selectedAgentId);
      const delta = command === 'browser-backward' ? -1 : 1;
      const next = list[(idx + delta + list.length) % list.length];
      if (next) selectAgent(next.id);
    });

    const unsubWinFocus = bridge.window.onFocus((focused) => {
      void api.setWindowFocused(focused).catch(() => undefined);
      if (focused) {
        bridge.window.setViewingAgent?.(useRosterStore.getState().selectedAgentId ?? null);
        syncUnreadBadge();
      }
    });

    return () => {
      unsubMenu();
      unsubSwipe?.();
      unsubAppCmd?.();
      unsubWinFocus();
    };
  }, [activeAccount?.gatewayUrl, isCompact, lang, openSettings, selectAgent, selectedAgentId, setMobileView, setNewBotOpen, setNewGroupOpen, setSearchOpen, toggleRightPanel]);

  // Keyboard shortcuts (UX_SPEC §8.2 + Wave 3 sand.* shortcuts)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const ui = useUiStore.getState();
      if (e.key === 'Escape' && ui.shortcutsOpen && !hasOpenOverlay(ui, { ignoreShortcuts: true })) {
        e.preventDefault();
        ui.setShortcutsOpen(false);
        return;
      }
      if (hasOpenOverlay(ui)) return;

      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        if (e.shiftKey) setNewGroupOpen(true);
        else setNewBotOpen(true);
        return;
      }
      if (mod && e.key.toLowerCase() === 'b' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        toggleSidebarCollapsed();
        return;
      }
      if (mod && e.key === '/' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setShortcutsOpen(true);
        return;
      }
      if (mod && e.key === '\\' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        toggleRightPanel();
        return;
      }
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen(true);
        return;
      }
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'l') {
        const activeTag = document.activeElement?.tagName.toLowerCase();
        const rawSelection =
          activeTag === 'input' || activeTag === 'textarea'
            ? ''
            : window.getSelection()?.toString().trim() ?? '';
        e.preventDefault();
        window.dispatchEvent(
          new CustomEvent('rokbot:focus-composer', {
            detail: { quoteText: rawSelection || undefined },
          }),
        );
        return;
      }
      if (mod && e.key === ',') {
        e.preventDefault();
        openSettings('account');
        return;
      }
      if (mod && e.key === '.') {
        e.preventDefault();
        if (selectedAgentId) void useChatStore.getState().interruptRun(selectedAgentId);
        return;
      }
      if (mod && (e.key === '[' || e.key === ']')) {
        e.preventDefault();
        const visible = useRosterStore.getState().agents.filter((a) => !a.isHiddenFromSidebar);
        if (visible.length === 0) return;
        const idx = visible.findIndex((a) => a.id === selectedAgentId);
        const step = e.key === '[' ? -1 : 1;
        const next = visible[(idx + step + visible.length) % visible.length];
        if (next) selectAgent(next.id);
        return;
      }
      if (e.key === 'Escape') {
        const ui = useUiStore.getState();
        if (ui.shortcutsOpen) {
          ui.setShortcutsOpen(false);
          return;
        }
        const chat = useChatStore.getState();
        if (chat.multiSelectMode) {
          chat.exitMultiSelect();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [openSettings, selectAgent, selectedAgentId, setNewBotOpen, setNewGroupOpen, setSearchOpen, setShortcutsOpen, toggleRightPanel, toggleSidebarCollapsed]);

  // Sidebar resize handle & Right Stage resize handle (enforcing min chat width 424px)
  const MIN_SIDEBAR_WIDTH = 220;
  const MAX_SIDEBAR_WIDTH = 360;
  const MIN_CHAT_WIDTH = 424;
  const maxAllowedSidebarWidth = Math.max(
    MIN_SIDEBAR_WIDTH,
    Math.min(MAX_SIDEBAR_WIDTH, width - MIN_CHAT_WIDTH),
  );
  const effectiveSidebarWidth = sidebarCollapsed
    ? 88
    : Math.min(sidebarWidth, maxAllowedSidebarWidth);
  const maxAllowedRightWidth = Math.max(300, width - effectiveSidebarWidth - MIN_CHAT_WIDTH);
  const clampedRightPanelWidth = Math.min(rightPanelWidth, maxAllowedRightWidth);

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const COLLAPSE_THRESHOLD = 175;
    const EXPAND_MIN_WIDTH = MIN_SIDEBAR_WIDTH;
    const startX = e.clientX;
    let currentlyCollapsed = useUiStore.getState().sidebarCollapsed;
    const startW = currentlyCollapsed ? 88 : effectiveSidebarWidth;
    let latestX = startX;
    let rafId = 0;
    const flush = () => {
      rafId = 0;
      const candidate = startW + (latestX - startX);
      const maxAllowed = Math.max(
        EXPAND_MIN_WIDTH,
        Math.min(MAX_SIDEBAR_WIDTH, window.innerWidth - MIN_CHAT_WIDTH),
      );
      if (!currentlyCollapsed && candidate < COLLAPSE_THRESHOLD) {
        currentlyCollapsed = true;
        setSidebarCollapsed(true);
      } else if (currentlyCollapsed && candidate >= COLLAPSE_THRESHOLD) {
        currentlyCollapsed = false;
        setSidebarCollapsed(false);
        setSidebarWidth(Math.min(Math.max(EXPAND_MIN_WIDTH, candidate), maxAllowed));
      } else if (!currentlyCollapsed) {
        setSidebarWidth(Math.min(candidate, maxAllowed));
      }
    };
    const onMove = (ev: MouseEvent) => {
      latestX = ev.clientX;
      const candidate = startW + (latestX - startX);
      const crossesThreshold =
        (!currentlyCollapsed && candidate < COLLAPSE_THRESHOLD) ||
        (currentlyCollapsed && candidate >= COLLAPSE_THRESHOLD);
      if (crossesThreshold) {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        flush();
      } else if (!rafId) {
        rafId = requestAnimationFrame(flush);
      }
    };
    const onUp = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        flush();
      }
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const startRightResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = clampedRightPanelWidth;
    let latestX = startX;
    let rafId = 0;
    const flush = () => {
      rafId = 0;
      const candidate = startW - (latestX - startX);
      const maxAllowed = Math.max(300, window.innerWidth - effectiveSidebarWidth - 424);
      setRightPanelWidth(Math.min(candidate, maxAllowed));
    };
    const onMove = (ev: MouseEvent) => {
      latestX = ev.clientX;
      if (!rafId) rafId = requestAnimationFrame(flush);
    };
    const onUp = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        flush();
      }
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <VoiceCallHostContext.Provider value={true}>
    <div
      data-testid="workspace-page"
      data-bot-color-in-chat={botColorInChatEnabled ? '1' : '0'}
      className="relative h-full w-full flex flex-col bg-[var(--rok-bg-paper)] text-[var(--rok-text-primary)] overflow-hidden"
    >
      {/* Global disk pressure & tray banners */}
      {boxDiskPressure && ((boxDiskPressure.totalBytes ?? 0) > 0 || (boxDiskPressure.freeBytes ?? 0) > 0) && (
        <div
          data-testid="disk-pressure-banner"
          className={`px-4 py-1.5 bg-[var(--rok-warning)]/15 border-b border-[var(--rok-warning)]/30 text-xs flex items-center justify-center gap-2 text-[var(--rok-warning)] font-medium ${
            isMacDesktopFrameless() ? 'pl-[82px]' : ''
          }`}
        >
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>
            {bi('容器磁盘空间不足', 'Box disk space low', lang)}
            {boxDiskPressure.freeBytes !== undefined && boxDiskPressure.freeBytes > 0
              ? ` (${formatBytes(boxDiskPressure.freeBytes)} free)`
              : ''}
          </span>
        </div>
      )}

      {/* Update notices render subtly in the Sidebar bottom-left download badge */}

      {trays.slice(0, 1).map((t) => {
        const trayRecord = t as { id: string; title?: string; body?: string; message?: string };
        const detail = trayRecord.body || trayRecord.message || '';
        const line = trayRecord.title && detail ? `${trayRecord.title} — ${detail}` : trayRecord.title || detail;
        return (
          <div
            key={trayRecord.id}
            data-testid="top-tray-banner"
            className={`px-4 py-1.5 bg-[var(--rok-bg-header)] border-b border-[var(--rok-border)] text-xs flex items-center justify-between gap-2 ${
              isMacDesktopFrameless() ? 'pl-[82px]' : ''
            }`}
          >
            <span className="truncate font-medium">{line}</span>
            <button
              type="button"
              onClick={() => void dismissTray(trayRecord.id)}
              className="text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}

      {/* Main layout columns */}
      <div className="flex-1 min-h-0 flex relative overflow-hidden">
        {isCompact ? (() => {
          const cw = Math.max(width, 320);
          const backRatio =
            isSwipingHorizontal && swipeDragPx > 0 ? Math.min(1, swipeDragPx / cw) : 0;
          const paneMotionCls = `rok-mobile-pane${isSwipingHorizontal ? ' rok-mobile-pane-dragging' : ''}`;

          const listTransform =
            mobileView === 'list'
              ? isSwipingHorizontal
                ? 'translate3d(0, 0, 0)'
                : undefined
              : mobileView === 'chat' && backRatio > 0
                ? `translate3d(${(-30 * (1 - backRatio)).toFixed(2)}%, 0, 0)`
                : 'translate3d(-30%, 0, 0)';

          const chatTransform =
            mobileView === 'list'
              ? 'translate3d(100%, 0, 0)'
              : mobileView === 'chat'
                ? isSwipingHorizontal && swipeDragPx > 0
                  ? `translate3d(${swipeDragPx}px, 0, 0)`
                  : isSwipingHorizontal && swipeDragPx < 0
                    ? `translate3d(${(swipeDragPx * 0.3).toFixed(1)}px, 0, 0)`
                    : undefined
                : backRatio > 0
                  ? `translate3d(${(-30 * (1 - backRatio)).toFixed(2)}%, 0, 0)`
                  : 'translate3d(-30%, 0, 0)';

          const detailTransform =
            mobileView === 'detail'
              ? isSwipingHorizontal && swipeDragPx > 0
                ? `translate3d(${swipeDragPx}px, 0, 0)`
                : 'translate3d(0, 0, 0)'
              : mobileView === 'chat' && isSwipingHorizontal && swipeDragPx < 0
                ? `translate3d(calc(100% + ${swipeDragPx}px), 0, 0)`
                : 'translate3d(100%, 0, 0)';

          const handleCompactTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
            const touch = e.touches[0];
            if (!touch) return;
            const rectW = e.currentTarget.clientWidth || cw;
            if (mobileView !== 'list' && touch.clientX <= 24) {
              mobileGestureRef.current = {
                mode: 'edge-back',
                startX: touch.clientX,
                startY: touch.clientY,
                containerWidth: rectW,
                lastDx: 0,
                lastPtrPull: 0,
              };
            } else if (mobileView === 'chat' && selectedAgentId && touch.clientX >= rectW - 24) {
              mobileGestureRef.current = {
                mode: 'edge-detail',
                startX: touch.clientX,
                startY: touch.clientY,
                containerWidth: rectW,
                lastDx: 0,
                lastPtrPull: 0,
              };
            } else if (mobileView === 'list' && ptrPhaseRef.current !== 'refreshing') {
              let scroller = listScrollerRef.current;
              if (!scroller || !scroller.isConnected) {
                scroller =
                  listPaneRef.current?.querySelector<HTMLElement>('.rok-sidebar-scroller') ??
                  listPaneRef.current?.querySelector<HTMLElement>('.overflow-y-auto') ??
                  null;
                listScrollerRef.current = scroller;
              }
              if (!scroller || scroller.scrollTop <= 0) {
                mobileGestureRef.current = {
                  mode: 'ptr',
                  startX: touch.clientX,
                  startY: touch.clientY,
                  containerWidth: rectW,
                  lastDx: 0,
                  lastPtrPull: 0,
                };
              }
            }
          };

          const handleCompactTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
            const g = mobileGestureRef.current;
            if (g.mode === 'none') return;
            const touch = e.touches[0];
            if (!touch) return;
            const dx = touch.clientX - g.startX;
            const dy = touch.clientY - g.startY;
            if (g.mode === 'edge-back') {
              if (dx > 6 && dx > Math.abs(dy) * 0.8) {
                const clamped = Math.min(g.containerWidth, Math.max(0, dx));
                g.lastDx = clamped;
                setIsSwipingHorizontal(true);
                setSwipeDragPx(clamped);
              }
            } else if (g.mode === 'edge-detail') {
              if (dx < -6 && Math.abs(dx) > Math.abs(dy) * 0.8) {
                const clamped = Math.max(-g.containerWidth, Math.min(0, dx));
                g.lastDx = clamped;
                setIsSwipingHorizontal(true);
                setSwipeDragPx(clamped);
              }
            } else if (g.mode === 'ptr') {
              if (dy < -4) {
                g.mode = 'none';
                g.lastPtrPull = 0;
                if (ptrListWrapRef.current) {
                  ptrListWrapRef.current.style.transform = '';
                }
                updatePtrPhase('idle');
                return;
              }
              if (dy > 8 && dy > Math.abs(dx) * 1.2) {
                const pull = Math.min(84, Math.round(dy * 0.5));
                g.lastPtrPull = pull;
                if (ptrListWrapRef.current) {
                  ptrListWrapRef.current.style.transform = `translate3d(0, ${Math.min(44, pull * 0.55).toFixed(1)}px, 0)`;
                }
                updatePtrPhase(pull >= 48 ? 'ready' : 'pulling');
              }
            }
          };

          const handleCompactTouchEnd = () => {
            const { mode, lastDx, lastPtrPull } = mobileGestureRef.current;
            mobileGestureRef.current.mode = 'none';
            if (mode === 'edge-back') {
              if (lastDx >= 64) {
                setMobileView(mobileView === 'detail' ? 'chat' : 'list');
              }
              setIsSwipingHorizontal(false);
              setSwipeDragPx(0);
            } else if (mode === 'edge-detail') {
              if (lastDx <= -64 && selectedAgentId) {
                setMobileView('detail');
              }
              setIsSwipingHorizontal(false);
              setSwipeDragPx(0);
            } else if (mode === 'ptr') {
              if (lastPtrPull >= 48 && ptrPhaseRef.current !== 'refreshing') {
                updatePtrPhase('refreshing');
                if (ptrListWrapRef.current) {
                  ptrListWrapRef.current.style.transform = 'translate3d(0, 44px, 0)';
                }
                void Promise.all([refreshHostContext(), loadAgents()]).finally(() => {
                  if (ptrListWrapRef.current) {
                    ptrListWrapRef.current.style.transform = '';
                  }
                  updatePtrPhase('idle');
                });
              } else {
                if (ptrListWrapRef.current) {
                  ptrListWrapRef.current.style.transform = '';
                }
                updatePtrPhase('idle');
              }
            }
          };

          return (
            <div
              data-testid="mobile-nav-container"
              data-mobile-view={mobileView}
              className="relative w-full h-full overflow-hidden"
              onTouchStart={handleCompactTouchStart}
              onTouchMove={handleCompactTouchMove}
              onTouchEnd={handleCompactTouchEnd}
              onTouchCancel={handleCompactTouchEnd}
            >
              {/* List pane */}
              <div
                ref={listPaneRef}
                data-testid="mobile-pane-list"
                data-active={mobileView === 'list' ? 'true' : 'false'}
                aria-hidden={mobileView !== 'list' || undefined}
                style={{
                  transform: listTransform,
                  contentVisibility: !isSwipingHorizontal && mobileView !== 'list' ? 'hidden' : undefined,
                }}
                className={`absolute inset-0 z-10 w-full h-full bg-[var(--rok-bg-paper)] ${paneMotionCls} ${
                  mobileView !== 'list' ? 'pointer-events-none' : ''
                }`}
              >
                {ptrPhase !== 'idle' && (
                  <div
                    data-testid="mobile-ptr-indicator"
                    className="absolute top-0 left-0 right-0 h-11 z-20 pointer-events-none flex items-center justify-center gap-1.5 text-[12px] font-medium text-[var(--rok-text-muted)] bg-[var(--rok-bg-surface-2)]/90 border-b border-[var(--rok-border-subtle)]"
                  >
                    {ptrPhase === 'refreshing' ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--rok-blue-accent)]" />
                        <span>{bi('正在刷新…', 'Refreshing…', lang)}</span>
                      </>
                    ) : (
                      <>
                        <RefreshCw
                          className={`w-3.5 h-3.5 transition-transform ${
                            ptrPhase === 'ready' ? 'rotate-180 text-[var(--rok-blue-accent)]' : ''
                          }`}
                        />
                        <span>
                          {ptrPhase === 'ready'
                            ? bi('释放刷新', 'Release to refresh', lang)
                            : bi('下拉刷新', 'Pull to refresh', lang)}
                        </span>
                      </>
                    )}
                  </div>
                )}
                <div ref={ptrListWrapRef} className="w-full h-full">
                  <Sidebar isCompact />
                </div>
              </div>

              {/* Chat pane */}
              {(selectedAgentId || mobileView === 'chat' || mobileView === 'detail') && (
                <div
                  data-testid="mobile-pane-chat"
                  data-active={mobileView === 'chat' ? 'true' : 'false'}
                  aria-hidden={mobileView !== 'chat' || undefined}
                  style={{
                    transform: chatTransform,
                    contentVisibility: !isSwipingHorizontal && mobileView !== 'chat' ? 'hidden' : undefined,
                  }}
                  className={`absolute inset-0 z-20 w-full h-full flex flex-col bg-[var(--rok-bg-paper)] ${
                    isSwipingHorizontal || mobileView !== 'chat'
                      ? 'shadow-[-8px_0_24px_rgba(0,0,0,0.08)]'
                      : ''
                  } ${paneMotionCls} ${
                    mobileView !== 'chat' ? 'pointer-events-none' : ''
                  }`}
                >
                  <ChatPane isCompact />
                </div>
              )}

              {/* Detail pane */}
              {(selectedAgentId || mobileView === 'detail') && (
                <div
                  data-testid="mobile-pane-detail"
                  data-active={mobileView === 'detail' ? 'true' : 'false'}
                  aria-hidden={mobileView !== 'detail' || undefined}
                  style={{
                    transform: detailTransform,
                    contentVisibility: !isSwipingHorizontal && mobileView !== 'detail' ? 'hidden' : undefined,
                  }}
                  className={`absolute inset-0 z-30 w-full h-full bg-[var(--rok-bg-paper)] shadow-[-8px_0_24px_rgba(0,0,0,0.1)] ${paneMotionCls} ${
                    mobileView !== 'detail' ? 'pointer-events-none' : ''
                  }`}
                >
                  <BotDetailPanel isCompact isVisible={mobileView === 'detail'} />
                </div>
              )}

              {/* 24px left-edge swipe back affordance zone */}
              {mobileView !== 'list' && (
                <div
                  data-testid="mobile-edge-back-zone"
                  aria-hidden="true"
                  className="absolute left-0 top-0 bottom-0 w-[24px] z-40 pointer-events-none"
                />
              )}

              {/* Compact / mobile full-screen workbench hub overlay */}
              {workspaceMode === 'workbench' && (
                <div
                  data-testid="mobile-workbench-overlay"
                  className="fixed inset-0 z-35 flex flex-col bg-[var(--rok-bg-paper)]"
                >
                  <PluginWorkbenchHub />
                </div>
              )}
            </div>
          );
        })() : (
          <>
            <div data-testid="sidebar-pane" style={{ width: effectiveSidebarWidth }} className="h-full shrink-0">
              <Sidebar />
            </div>
            <div
              data-testid="sidebar-resize-handle"
              role="separator"
              aria-orientation="vertical"
              aria-label={bi('拖拽调整侧边栏宽度，拖窄自动收起', 'Drag to resize sidebar; drag narrow to collapse', lang)}
              title={bi('拖拽调整宽度，拖窄自动收起（双击切换）', 'Drag to resize; drag narrow to collapse (double-click to toggle)', lang)}
              onMouseDown={startResize}
              onDoubleClick={() => toggleSidebarCollapsed()}
              className="w-1.5 -ml-[1px] cursor-col-resize hover:bg-[var(--rok-blue-accent)]/35 active:bg-[var(--rok-blue-accent)]/55 transition-colors shrink-0 z-20"
            />

            <div
              data-testid="workspace-chat-column"
              className={`flex-1 ${isExpanded ? 'min-w-[424px]' : 'min-w-0'} h-full flex relative`}
            >
              <div className={`flex-1 min-w-0 h-full flex ${workspaceMode === 'workbench' ? 'hidden' : 'flex'}`}>
                <ChatPane />
              </div>
              <PluginWorkbenchHub />
            </div>

            {rightPanelOpen && selectedAgentId && (
              isExpanded ? (
                <>
                  <div
                    data-testid="right-stage-resize-handle"
                    onMouseDown={startRightResize}
                    className="w-1 cursor-col-resize hover:bg-[var(--rok-blue-accent)]/40 transition-colors shrink-0"
                  />
                  <div
                    data-testid="right-stage-pane"
                    style={{ width: clampedRightPanelWidth }}
                    className="h-full shrink-0 border-l border-[var(--rok-border-subtle)]"
                  >
                    {stageItem && rightPanelTab === 'stage' ? (
                      <StageViewerPane item={stageItem} onClose={closeStageItem} />
                    ) : (
                      <BotDetailPanel />
                    )}
                  </div>
                </>
              ) : (
                <div
                  className="fixed inset-0 z-40 bg-black/30 flex justify-end"
                  onClick={() => setRightPanelOpen(false)}
                >
                  <div
                    data-testid="right-stage-pane"
                    className="w-[360px] max-w-[90vw] h-[calc(100%-16px)] m-2 rounded-[16px] border border-[var(--rok-border-subtle)] shadow-[var(--rok-shadow-popover)] overflow-hidden"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {stageItem && rightPanelTab === 'stage' ? (
                      <StageViewerPane item={stageItem} onClose={closeStageItem} />
                    ) : (
                      <BotDetailPanel />
                    )}
                  </div>
                </div>
              )
            )}
          </>
        )}
      </div>

      {/* Modals & overlays */}
      {voiceCallAgentId && ((isCompact && mobileView !== 'chat') || !selectedAgentId) && (
        <div className="rok-titlebar-no-drag pointer-events-none fixed top-2.5 left-1/2 -translate-x-1/2 z-40">
          <HiddenCallButton />
        </div>
      )}
      <VoiceCallFeedbackSheet />
      <IncomingCallModal />
      {newBotOpen && <NewBotDialog />}
      {newGroupOpen && <NewGroupDialog />}
      {searchOpen && <SearchDialog />}
      {shortcutsOpen && <ShortcutsDialog />}
      {traysOpen && <TraysDrawer />}
      {tasksHubOpen && <TasksThreadsHubModal />}
      {templatesOpen && <TemplatesModal />}
      {notificationsOpen && <NotificationsDrawer />}
      {accountSwitcherOpen && <AccountSwitcherModal />}
      {onboardingOpen && <OnboardingTour />}
      {changelogOpen && <ChangelogModal />}
      <PluginSandboxedDrawer />
      {lightboxOpen && <LightboxModal />}
      <Suspense fallback={null}>
        {settingsOpen && <LazySettingsModal />}
        {connectorsOpen && <LazyConnectorsModal />}
        {computerModal && <LazyCloudComputerModal />}
        {pluginStudioOpen && <LazyPluginStudioModal />}
      </Suspense>
    </div>
    </VoiceCallHostContext.Provider>
  );
};
