import React, { useEffect, useRef } from 'react';
import { Loader2 } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { openPluginDeepLink } from '@/lib/plugin-deeplink';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { resetWorkspaceForAccountSwitch, useSessionStore } from '@/stores/session-store';
import { useUiStore, type SettingsAnchor } from '@/stores/ui-store';
import type { AgentSummary } from '@rokbot/protocol';
import { DesktopMountShell } from '@/components/workspace/DesktopMountShell';
import { CallBarShell } from '@/components/workspace/CallBarShell';
import { TeachBarShell } from '@/components/workspace/TeachBarShell';
import { TeachAnnotateShell } from '@/components/workspace/TeachAnnotateShell';
import { CuaIndicatorShell } from '@/components/workspace/CuaIndicatorShell';
import { ScreenPickOverlayShell } from '@/components/workspace/ScreenPickOverlayShell';
import { FloatingApprovalShell } from '@/components/workspace/FloatingApprovalShell';

const TITLE_PREFIX_SEPS = new Set([' ', '·', ':', '：', '-', '—']);

export function resolveDeepLinkAgent(
  agents: readonly AgentSummary[],
  agentId?: string,
  title?: string,
): AgentSummary | undefined {
  const cleanId = typeof agentId === 'string' ? agentId.trim() : '';
  if (cleanId && cleanId.toLowerCase() !== 'system') {
    const exact = agents.find((a) => a.id === cleanId);
    if (exact) return exact;
    const lowerId = cleanId.toLowerCase();
    const ci = agents.find((a) => a.id.toLowerCase() === lowerId);
    if (ci) return ci;
  }
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  if (cleanTitle) {
    const exactName = agents.find((a) => (a.name || '').trim() === cleanTitle);
    if (exactName) return exactName;
    const lowerTitle = cleanTitle.toLowerCase();
    const ciName = agents.find((a) => (a.name || '').trim().toLowerCase() === lowerTitle);
    if (ciName) return ciName;
    let best: AgentSummary | undefined;
    let bestLen = 0;
    for (const a of agents) {
      const normName = (a.name || '').trim().toLowerCase();
      if (!normName || normName.length <= bestLen) continue;
      if (lowerTitle.startsWith(normName) && lowerTitle.length > normName.length) {
        if (TITLE_PREFIX_SEPS.has(lowerTitle[normName.length]!)) {
          best = a;
          bestLen = normName.length;
        }
      }
    }
    if (best) return best;
  }
  return undefined;
}

export function applyDesktopDeepLink(
  link: Parameters<Parameters<NonNullable<ReturnType<typeof getDesktopBridge>>['navigation']['onDeepLink']>[0]>[0],
  actions: {
    setAppearance: (mode: 'light' | 'dark') => void;
    setPendingConnectLink: (link: ReturnType<typeof useUiStore.getState>['pendingConnectLink']) => void;
    setRoute: (route: 'login' | 'workspace') => void;
    openConnectors: (tab?: 'catalog' | 'cua' | 'accounts' | 'permissions') => void;
    openSettings: (section?: SettingsAnchor) => void;
  },
): void {
  if (link.kind === 'connect') {
    if (link.theme) actions.setAppearance(link.theme);
    actions.setPendingConnectLink(link);
    if (link.auto && link.password) {
      void useSessionStore
        .getState()
        .pair({
          gatewayUrl: link.url,
          username: link.username || 'admin',
          password: link.password,
        })
        .then(async () => {
          actions.setPendingConnectLink(null);
          await Promise.all([
            useSessionStore.getState().refreshHostContext(),
            useRosterStore.getState().loadAgents(),
          ]);
          if (link.tab === 'connectors') actions.openConnectors('catalog');
          else if (link.tab === 'settings') actions.openSettings('account' as SettingsAnchor);
        })
        .catch(() => {
          actions.setRoute('login');
        });
    } else {
      actions.setRoute('login');
    }
  } else if (link.kind === 'agent') {
    const ui = useUiStore.getState();
    ui.dismissOverlaysForNavigation();
    ui.setRoute('workspace');
    ui.setMobileView('chat');
    const roster = useRosterStore.getState();
    const match = resolveDeepLinkAgent(roster.agents, link.agentId, link.title);
    if (match) {
      const wasSame = roster.selectedAgentId === match.id;
      roster.selectAgent(match.id);
      if (wasSame) {
        const chat = useChatStore.getState();
        const existingEntries = chat.entriesByAgent[match.id];
        if (!existingEntries || existingEntries.length === 0) {
          void chat.openChat(match.id);
        } else {
          void chat.refreshTail(match.id);
        }
      }
    } else {
      if (link.agentId && link.agentId.toLowerCase() !== 'system') {
        roster.selectAgent(link.agentId);
      }
      void roster.loadAgents().then(() => {
        const latest = useRosterStore.getState();
        const resolved = resolveDeepLinkAgent(latest.agents, link.agentId, link.title);
        if (resolved) {
          const wasSame = latest.selectedAgentId === resolved.id;
          latest.selectAgent(resolved.id);
          if (wasSame) {
            const chat = useChatStore.getState();
            const existingEntries = chat.entriesByAgent[resolved.id];
            if (!existingEntries || existingEntries.length === 0) {
              void chat.openChat(resolved.id);
            } else {
              void chat.refreshTail(resolved.id);
            }
          }
        }
      });
    }
  } else if (link.kind === 'plugin') {
    const ui = useUiStore.getState();
    ui.dismissOverlaysForNavigation();
    ui.setRoute('workspace');
    openPluginDeepLink({
      pluginId: link.pluginId,
      tabId: link.tabId,
      conversationId: link.conversationId,
      machineId: link.machineId,
      query: link.query,
    });
  } else if (link.kind === 'settings') {
    const ui = useUiStore.getState();
    ui.dismissOverlaysForNavigation();
    ui.setRoute('workspace');
    actions.openSettings(mapDeepLinkAnchor(link.anchor));
  } else if (link.kind === 'oauth-callback') {
    const ok = !link.error && link.status !== 'error';
    window.dispatchEvent(
      new CustomEvent('rokbot:oauth-callback', {
        detail: {
          ...link,
          ok,
        },
      }),
    );
    if (link.error) {
      useUiStore.getState().pushToast(link.error, 'danger');
    } else {
      window.dispatchEvent(new CustomEvent('rokbot:connectors-updated', { detail: { connectorId: link.connectorId } }));
      useUiStore.getState().pushToast('OAuth connected', 'success');
    }
  } else if (link.kind === 'template-import') {
    window.dispatchEvent(new CustomEvent('rokbot:template-import', { detail: link }));
  }
}
import { computeHostId, HostLocalCache } from '@/storage/local-cache';
import { getBootSnapshot, getDesktopBridge } from '@/transport/desktop-bridge';
import { ToastHost } from '@/components/common/ToastHost';
import { GlobalCanvasViewerHost } from '@/components/canvas/CanvasViewerModal';
import { RokBotLivingLogo } from '@/components/common/LivingLogo';
import { LoginPage, parseConnectDeepLink } from '@/components/login/LoginPage';
import { PopoutChatShell } from '@/components/workspace/PopoutChatShell';
import { PopoutWorkbenchShell } from '@/components/workspace/PopoutWorkbenchShell';
import { SpotlightShell } from '@/components/workspace/SpotlightShell';
import { mapDeepLinkAnchor, WorkspacePage } from '@/components/workspace/WorkspacePage';

export const App: React.FC = () => {
  const initialized = useSessionStore((s) => s.initialized);
  const authenticated = useSessionStore((s) => s.authenticated);
  const localePackVersion = useSessionStore((s) => s.localePackVersion);
  void localePackVersion;
  const initSession = useSessionStore((s) => s.initSession);
  const setAppearance = useSessionStore((s) => s.setAppearance);
  const route = useUiStore((s) => s.route);
  const setRoute = useUiStore((s) => s.setRoute);
  const openConnectors = useUiStore((s) => s.openConnectors);
  const openSettings = useUiStore((s) => s.openSettings);
  const setCuaStatus = useUiStore((s) => s.setCuaStatus);
  const setPendingConnectLink = useUiStore((s) => s.setPendingConnectLink);
  const updateToastShownRef = useRef(false);

  useEffect(() => {
    if (updateToastShownRef.current) return;
    const justUpdated = getBootSnapshot()?.justUpdated;
    if (!justUpdated?.toVersion) return;
    updateToastShownRef.current = true;
    const cleanVer = justUpdated.toVersion.replace(/^v/i, '');
    const lang = useSessionStore.getState().lang;
    useUiStore.getState().pushToast(
      bi(`已成功更新至 v${cleanVer}`, `Updated to v${cleanVer}`, lang),
      'success',
    );
  }, []);

  useEffect(() => {
    void initSession().then((acc) => {
      const p = window.location.pathname;
      const h = window.location.hash;
      const params = new URLSearchParams(window.location.search);
      const connectUri = params.get('connect') ? parseConnectDeepLink(params.get('connect')!) : null;
      if (connectUri?.theme) {
        setAppearance(connectUri.theme);
      }
      if (params.get('connect') || params.get('url')) {
        setRoute('login');
        return;
      }
      if (!acc) return;
      if (p.endsWith('/login') || h === '#/login') {
        setRoute('login');
      } else if (params.get('tab') === 'connectors') {
        openConnectors('catalog');
      } else if (params.get('tab') === 'settings') {
        openSettings('account');
      }
    });
  }, [initSession, openConnectors, openSettings, setAppearance, setRoute]);

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;

    const handleDeepLink = (link: Parameters<Parameters<typeof bridge.navigation.onDeepLink>[0]>[0]) => {
      applyDesktopDeepLink(link, {
        setAppearance,
        setPendingConnectLink,
        setRoute,
        openConnectors,
        openSettings,
      });
    };

    const unsubDeep = bridge.navigation.onDeepLink(handleDeepLink);
    void bridge.navigation.consumePendingDeepLink?.().then((pending) => {
      if (pending) handleDeepLink(pending);
    });

    let unsubCua: (() => void) | undefined;
    let unsubCuaShortcut: (() => void) | undefined;
    let unsubSpotlightPrefs: (() => void) | undefined;
    if (bridge.cua) {
      void bridge.cua.status().then(setCuaStatus).catch(() => undefined);
      unsubCua = bridge.cua.onStatusChanged((snap) => setCuaStatus(snap));
      if (bridge.cua.getEmergencyStopShortcut) {
        void bridge.cua
          .getEmergencyStopShortcut()
          .then((st) => {
            if (typeof st?.shortcut === 'string') {
              useUiStore.getState().setCuaEmergencyStopShortcut(st.shortcut);
            }
          })
          .catch(() => undefined);
      }
      unsubCuaShortcut = bridge.cua.onEmergencyStopShortcutChanged?.((st) => {
        if (typeof st?.shortcut === 'string') {
          useUiStore.getState().setCuaEmergencyStopShortcut(st.shortcut);
        }
      });
    }
    if (bridge.spotlight?.getPrefs) {
      void bridge.spotlight
        .getPrefs()
        .then((prefs) => {
          if (typeof prefs?.shortcut === 'string') {
            useUiStore.getState().setSpotlightShortcut(prefs.shortcut);
          }
        })
        .catch(() => undefined);
      unsubSpotlightPrefs = bridge.spotlight.onPrefsChanged?.((prefs) => {
        if (typeof prefs?.shortcut === 'string') {
          useUiStore.getState().setSpotlightShortcut(prefs.shortcut);
        }
      });
    }

    let unsubRuntimePrefs: (() => void) | undefined;
    if (bridge.app?.getRuntimePreferences) {
      void bridge.app
        .getRuntimePreferences()
        .then((prefs) => {
          if (typeof prefs?.cuaIndicatorEnabled === 'boolean') {
            useUiStore.getState().setCuaIndicatorEnabled(prefs.cuaIndicatorEnabled);
          }
        })
        .catch(() => undefined);
    }
    unsubRuntimePrefs = bridge.app?.onRuntimePreferencesChanged?.((prefs) => {
      if (typeof prefs?.cuaIndicatorEnabled === 'boolean') {
        useUiStore.getState().setCuaIndicatorEnabled(prefs.cuaIndicatorEnabled);
      }
    });

    const unsubAccounts = bridge.accounts?.onChanged?.((active) => {
      const cur = useSessionStore.getState().activeAccount;
      if (!active) {
        useSessionStore.setState({
          authenticated: false,
          hadSession: false,
          activeAccount: null,
          hostId: null,
          cache: null,
        });
        resetWorkspaceForAccountSwitch({ restartSse: false });
        setRoute('login');
        return;
      }
      if (cur && cur.id === active.id) return;
      const hostId = computeHostId(active.gatewayUrl, active.deviceId);
      const cache = new HostLocalCache(hostId);
      void bridge.accounts.list().then((accounts) => {
        useSessionStore.setState({
          authenticated: true,
          hadSession: true,
          accounts,
          activeAccount: active,
          hostId,
          cache,
          soundId: cache.readSoundPref(),
          playNotificationSound: cache.readPlayNotificationSound(),
          hapticsEnabled: cache.readHapticsEnabled(),
        });
        resetWorkspaceForAccountSwitch({ loadFresh: true });
        setRoute('workspace');
      }).catch(() => undefined);
    });

    const unsubDownload = bridge.files?.onDownloadEvent?.((ev) => {
      const curLang = useSessionStore.getState().lang;
      const toast = useUiStore.getState().pushToast;
      if (ev.state === 'completed') {
        toast(
          bi(`已下载：${ev.fileName}`, `Downloaded: ${ev.fileName}`, curLang),
          'success',
          {
            durationMs: 6500,
            ...(ev.savePath && bridge.files.showInFolder
              ? {
                  action: {
                    label: bi('打开文件夹', 'Show in Folder', curLang),
                    onClick: () => {
                      void bridge.files.showInFolder?.(ev.savePath!);
                    },
                  },
                }
              : {}),
          },
        );
      } else if (ev.state === 'interrupted') {
        toast(bi(`下载失败：${ev.fileName}`, `Download failed: ${ev.fileName}`, curLang), 'danger');
      }
    });

    return () => {
      unsubDeep();
      unsubCua?.();
      unsubCuaShortcut?.();
      unsubSpotlightPrefs?.();
      unsubRuntimePrefs?.();
      unsubAccounts?.();
      unsubDownload?.();
    };
  }, [openConnectors, openSettings, setAppearance, setCuaStatus, setPendingConnectLink, setRoute]);

  useEffect(() => {
    const syncFromUrl = () => {
      const p = window.location.pathname;
      const h = window.location.hash;
      if (p.endsWith('/login') || h === '#/login') {
        setRoute('login');
      } else if (useSessionStore.getState().authenticated) {
        setRoute('workspace');
      }
    };
    window.addEventListener('popstate', syncFromUrl);
    window.addEventListener('hashchange', syncFromUrl);
    return () => {
      window.removeEventListener('popstate', syncFromUrl);
      window.removeEventListener('hashchange', syncFromUrl);
    };
  }, [setRoute]);

  React.useEffect(() => {
    const p = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('theme') : null;
    if (p === 'dark' || p === 'light') {
      document.documentElement.dataset.theme = p;
      document.documentElement.classList.toggle('dark', p === 'dark');
    }
  }, []);

  const searchParams =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
  const boot = getBootSnapshot();
  const isSpotlightShell =
    searchParams?.get('spotlight') === '1' || boot?.windowRole === 'spotlight';
  const isDesktopMountShell =
    searchParams?.get('desktopMount') === '1' || boot?.windowRole === 'desktop-mount';
  const isCallBarShell =
    searchParams?.get('callBar') === '1' || boot?.windowRole === 'call-bar';
  const isTeachBarShell =
    searchParams?.get('teachBar') === '1' || boot?.windowRole === 'teach-bar';
  const isTeachAnnotateShell =
    searchParams?.get('teachAnnotate') === '1' || boot?.windowRole === 'teach-annotate';
  const isCuaIndicatorShell =
    searchParams?.get('cuaIndicator') === '1' || boot?.windowRole === 'cua-indicator';
  const isScreenPickOverlayShell =
    searchParams?.get('screenPickOverlay') === '1' || boot?.windowRole === 'screen-pick-overlay';
  const isFloatingApprovalShell =
    searchParams?.get('floatingApproval') === '1' || boot?.windowRole === 'floating-approval';
  const isTransparentShell =
    isDesktopMountShell || isCallBarShell || isTeachBarShell || isTeachAnnotateShell || isSpotlightShell || isCuaIndicatorShell || isScreenPickOverlayShell || isFloatingApprovalShell;
  const isPopoutShell =
    searchParams?.get('popout') === '1' || boot?.windowRole === 'popout';
  const popoutAgentId =
    searchParams?.get('agentId') || boot?.popoutAgentId || '';
  const isWorkbenchPopoutShell =
    searchParams?.get('workbenchPopout') === '1' || boot?.windowRole === 'workbench-popout';
  const popoutWorkbenchTabId =
    searchParams?.get('tabId') || boot?.popoutWorkbenchTabId || 'coding-workbench';
  const popoutWorkbenchTitle =
    searchParams?.get('title') || boot?.popoutWorkbenchTitle || undefined;
  const popoutWorkbenchMachineId =
    searchParams?.get('machineId') || undefined;

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (isTransparentShell) {
      document.documentElement.classList.add('rok-transparent-shell');
    } else {
      document.documentElement.classList.remove('rok-transparent-shell');
    }
  }, [isTransparentShell]);

  if (!initialized) {
    if (isTransparentShell) {
      return <div className="h-full w-full bg-transparent" />;
    }
    return (
      <div className="h-full w-full flex flex-col items-center justify-center gap-3 bg-[var(--rok-bg-paper)] text-[var(--rok-text-muted)]">
        <RokBotLivingLogo state="connecting" size={52} />
        <Loader2 className="w-4 h-4 animate-spin opacity-60" />
      </div>
    );
  }

  if ((route === 'login' || !authenticated) && (isDesktopMountShell || isCallBarShell || isTeachBarShell || isTeachAnnotateShell || isCuaIndicatorShell || isScreenPickOverlayShell || isFloatingApprovalShell)) {
    return null;
  }

  return (
    <>
      {route === 'login' || !authenticated ? (
        <LoginPage />
      ) : isTeachAnnotateShell ? (
        <TeachAnnotateShell />
      ) : isTeachBarShell ? (
        <TeachBarShell />
      ) : isScreenPickOverlayShell ? (
        <ScreenPickOverlayShell />
      ) : isFloatingApprovalShell ? (
        <FloatingApprovalShell />
      ) : isCuaIndicatorShell ? (
        <CuaIndicatorShell />
      ) : isDesktopMountShell ? (
        <DesktopMountShell />
      ) : isCallBarShell ? (
        <CallBarShell />
      ) : isSpotlightShell ? (
        <SpotlightShell />
      ) : isWorkbenchPopoutShell ? (
        <PopoutWorkbenchShell
          tabId={popoutWorkbenchTabId}
          initialTitle={popoutWorkbenchTitle}
          initialMachineId={popoutWorkbenchMachineId}
        />
      ) : isPopoutShell && popoutAgentId ? (
        <PopoutChatShell agentId={popoutAgentId} />
      ) : (
        <WorkspacePage />
      )}
      <GlobalCanvasViewerHost />
      <ToastHost />
    </>
  );
};

export default App;
