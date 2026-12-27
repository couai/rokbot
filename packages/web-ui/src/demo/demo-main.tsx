import React from 'react';
import { createRoot } from 'react-dom/client';
import type { DemoLang } from './demo-fixtures';

const params = new URLSearchParams(window.location.search);
const initialLang: DemoLang = /^en/i.test(params.get('lang') || '') ? 'en' : 'zh-CN';
const initialTheme: 'light' | 'dark' =
  params.get('theme') === 'dark'
    ? 'dark'
    : params.get('theme') === 'light'
      ? 'light'
      : typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light';
const viewMode = params.get('view') === 'mobile' ? 'mobile' : 'desktop';
const initialBot = params.get('bot') || 'nova';
const initialMobileViewParam = params.get('mobileView');
const initialMobileView: 'list' | 'chat' | 'detail' =
  initialMobileViewParam === 'list' || initialMobileViewParam === 'detail'
    ? initialMobileViewParam
    : 'chat';
const initialRightPanel = params.get('rightPanel') === '1';
const initialAction = params.get('action') || '';

// Seed localStorage & DOM theme BEFORE importing any @rokbot/web-ui store modules (zero FOUC)
try {
  localStorage.setItem('rb:global:locale', initialLang);
  localStorage.setItem('rb:global:appearance', initialTheme);
  localStorage.setItem('rokbot.onboarding.done:demo-account', '1');
  localStorage.setItem('rokbot.defaultAvatarStyle', 'orb');
  localStorage.setItem('rokbot.streamingReplies', '1');
  localStorage.setItem('rokbot.listArrangement', 'lastMessage');
} catch {
  // ignore storage errors
}

const rootEl = document.documentElement;
rootEl.setAttribute('data-theme', initialTheme);
rootEl.classList.toggle('dark', initialTheme === 'dark');
rootEl.style.colorScheme = initialTheme;
rootEl.style.backgroundColor = initialTheme === 'dark' ? '#141414' : '#FCFCFC';
rootEl.lang = initialLang;

async function boot() {
  const [
    ,
    { installAutoHideScrollbars },
    { resetTransportForTesting },
    { DemoTransport },
    { installDemoDesktopBridge },
    { Demo20Overlays },
    { Demo030Overlays, createDemo030Controller },
    { useSessionStore },
    { useRosterStore },
    { useUiStore },
    { useChatStore },
    { App },
  ] = await Promise.all([
    import('@/styles/app.css'),
    import('@/lib/auto-hide-scrollbars'),
    import('@/transport'),
    import('./DemoTransport'),
    import('./demo-desktop-bridge'),
    import('./Demo20Overlays'),
    import('./Demo030Overlays'),
    import('@/stores/session-store'),
    import('@/stores/roster-store'),
    import('@/stores/ui-store'),
    import('@/stores/chat-store'),
    import('@/App'),
  ]);

  installAutoHideScrollbars();

  const demoTransport = new DemoTransport({
    lang: initialLang,
    theme: initialTheme,
  });
  resetTransportForTesting(demoTransport);

  const demo030Controller = createDemo030Controller();

  const desktopBridgeController =
    viewMode === 'desktop'
      ? installDemoDesktopBridge(demoTransport, { lang: initialLang })
      : null;

  useSessionStore.setState({
    appearance: initialTheme,
    localeMode: initialLang,
    lang: initialLang,
  });
  useRosterStore.setState({
    selectedAgentId: initialBot,
  });
  useUiStore.setState({
    rightPanelOpen: viewMode === 'desktop' ? initialRightPanel : false,
    mobileView: viewMode === 'mobile' ? initialMobileView : 'chat',
    workspaceMode: 'chat',
  });

  const initialOpenPanel = params.get('openPanel');

  const mount = document.getElementById('root');
  if (mount) {
    createRoot(mount).render(
      <React.StrictMode>
        <App />
        {desktopBridgeController && <Demo20Overlays bridgeController={desktopBridgeController} />}
        <Demo030Overlays
          controller={demo030Controller}
          transport={demoTransport}
          viewMode={viewMode}
        />
      </React.StrictMode>,
    );
  }

  const runAction = (action: string) => {
    const ui = useUiStore.getState();
    const roster = useRosterStore.getState();
    const chat = useChatStore.getState();
    if (!action) return;

    if (action === 'canvas-annotate') {
      demo030Controller.closeAll();
      desktopBridgeController?.triggerOverlayCommand('close-overlays');
      desktopBridgeController?.stopDemoCuaTask('action-switch');
      ui.dismissOverlaysForNavigation();
      roster.selectAgent('nova');
      void chat.openChat('nova');
      if (viewMode === 'mobile') {
        ui.setMobileView('chat');
      }
      window.setTimeout(() => {
        window.dispatchEvent(
          new CustomEvent('rokbot:open-canvas', { detail: { canvasId: 'cnv-demo-usage' } }),
        );
        window.setTimeout(() => {
          const btn = document.querySelector<HTMLButtonElement>('[data-testid="canvas-annotate-toggle-btn"]');
          const panel = document.querySelector('[data-testid="canvas-annotations-panel"]');
          if (btn && !panel) btn.click();
        }, 260);
      }, 120);
      return;
    }

    if (action === 'point-and-ask') {
      demo030Controller.closeAll();
      desktopBridgeController?.stopDemoCuaTask('action-switch');
      ui.dismissOverlaysForNavigation();
      roster.selectAgent('nova');
      void chat.openChat('nova');
      if (viewMode === 'mobile') {
        ui.setMobileView('chat');
      } else {
        desktopBridgeController?.triggerOverlayCommand('point-and-ask');
      }
      return;
    }

    if (action === 'call-bar') {
      demo030Controller.closeAll();
      desktopBridgeController?.stopDemoCuaTask('action-switch');
      ui.dismissOverlaysForNavigation();
      roster.selectAgent('echo');
      void chat.openChat('echo');
      if (viewMode === 'mobile') {
        ui.setMobileView('chat');
      } else {
        desktopBridgeController?.triggerOverlayCommand('call-bar');
      }
      return;
    }

    if (action === 'cua-stop') {
      demo030Controller.closeAll();
      desktopBridgeController?.triggerOverlayCommand('close-overlays');
      ui.dismissOverlaysForNavigation();
      roster.selectAgent('atlas');
      void chat.openChat('atlas');
      if (viewMode === 'mobile') {
        ui.setMobileView('chat');
      } else {
        desktopBridgeController?.startDemoCuaTask(useSessionStore.getState().lang === 'en' ? 'en' : 'zh-CN');
      }
      return;
    }

    if (action === 'routines') {
      demo030Controller.closeAll();
      desktopBridgeController?.triggerOverlayCommand('close-overlays');
      desktopBridgeController?.stopDemoCuaTask('action-switch');
      ui.dismissOverlaysForNavigation();
      roster.selectAgent('nova');
      void chat.openChat('nova');
      if (viewMode === 'mobile') {
        ui.setMobileView('detail');
      } else {
        ui.setRightPanelOpen(true);
        ui.setRightPanelTab('routines');
      }
      return;
    }

    if (action === 'workbench') {
      demo030Controller.closeAll();
      desktopBridgeController?.triggerOverlayCommand('close-overlays');
      desktopBridgeController?.stopDemoCuaTask('action-switch');
      ui.dismissOverlaysForNavigation();
      roster.selectAgent('forge');
      void chat.openChat('forge');
      ui.openWorkbenchTab('agy-remote');
      return;
    }

    if (action === 'squad') {
      demo030Controller.closeAll();
      desktopBridgeController?.triggerOverlayCommand('close-overlays');
      desktopBridgeController?.stopDemoCuaTask('action-switch');
      ui.dismissOverlaysForNavigation();
      roster.selectAgent('squad');
      void chat.openChat('squad');
      if (viewMode === 'mobile') {
        ui.setMobileView('chat');
      }
      return;
    }

    if (action === 'incoming-call') {
      desktopBridgeController?.triggerOverlayCommand('close-overlays');
      desktopBridgeController?.stopDemoCuaTask('action-switch');
      ui.dismissOverlaysForNavigation();
      roster.selectAgent('echo');
      void chat.openChat('echo');
      if (viewMode === 'mobile') {
        ui.setMobileView('chat');
      }
      demo030Controller.openScenario('incoming-call');
      return;
    }

    if (action === 'dual-brain') {
      desktopBridgeController?.triggerOverlayCommand('close-overlays');
      desktopBridgeController?.stopDemoCuaTask('action-switch');
      ui.dismissOverlaysForNavigation();
      roster.selectAgent('nova');
      void chat.openChat('nova');
      if (viewMode === 'mobile') {
        ui.setMobileView('chat');
      }
      demo030Controller.openScenario('dual-brain');
      return;
    }

    if (action === 'teach-demo') {
      desktopBridgeController?.triggerOverlayCommand('close-overlays');
      desktopBridgeController?.stopDemoCuaTask('action-switch');
      ui.dismissOverlaysForNavigation();
      roster.selectAgent('nova');
      void chat.openChat('nova');
      if (viewMode === 'mobile') {
        ui.setMobileView('chat');
      }
      demo030Controller.openScenario('teach-demo');
      return;
    }

    if (action === 'multi-context') {
      desktopBridgeController?.triggerOverlayCommand('close-overlays');
      desktopBridgeController?.stopDemoCuaTask('action-switch');
      ui.dismissOverlaysForNavigation();
      roster.selectAgent('nova');
      void chat.openChat('nova');
      if (viewMode === 'mobile') {
        ui.setMobileView('chat');
      }
      demo030Controller.openScenario('multi-context');
      return;
    }

    if (action === 'settings-search') {
      demo030Controller.closeAll();
      desktopBridgeController?.triggerOverlayCommand('close-overlays');
      desktopBridgeController?.stopDemoCuaTask('action-switch');
      ui.dismissOverlaysForNavigation();
      ui.openSettings('appearance');
    }
  };

  if (initialAction) {
    window.setTimeout(() => runAction(initialAction), 650);
  }

  if (initialOpenPanel) {
    window.setTimeout(() => {
      const ui = useUiStore.getState();
      if (initialOpenPanel === 'context') {
        ui.setRightPanelOpen(true);
        ui.setRightPanelTab('context');
      } else if (initialOpenPanel === 'usage') {
        ui.openSettings('usage');
      } else if (initialOpenPanel === 'proactive') {
        ui.openSettings('proactive');
      } else if (initialOpenPanel === 'computer') {
        ui.openComputerModal('atlas', { initialInteractive: false });
      } else if (initialOpenPanel === 'workbench') {
        ui.openWorkbenchTab('agy-remote');
      } else if (initialOpenPanel === 'voice-demo') {
        useRosterStore.getState().selectAgent('echo');
        ui.setVoiceCallAgentId('echo');
        ui.setVoiceCallMeta({
          voiceCallPhase: 'live',
          voiceCallElapsedSec: 77,
          voiceCallMinimized: false,
        });
      }
    }, 650);
  }

  // Keep parent website informed when user navigates Mobile panes inside the real Web UI
  if (viewMode === 'mobile') {
    let lastMobileView = useUiStore.getState().mobileView;
    useUiStore.subscribe((state) => {
      if (state.mobileView !== lastMobileView) {
        lastMobileView = state.mobileView;
        try {
          window.parent?.postMessage(
            { type: 'rokbot-demo:mobile-view-changed', view: lastMobileView },
            window.location.origin,
          );
        } catch {
          // ignore cross-origin guard
        }
      }
    });
  }

  // Same-origin controller for parent landing page toolbar
  window.addEventListener('message', (event: MessageEvent) => {
    if (event.origin !== window.location.origin) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data.type !== 'string') return;

    switch (data.type) {
      case 'rokbot-demo:set-theme': {
        const nextTheme = data.theme === 'dark' ? 'dark' : 'light';
        demoTransport.setTheme(nextTheme);
        useSessionStore.getState().setAppearance(nextTheme);
        break;
      }
      case 'rokbot-demo:set-lang': {
        const nextLang: DemoLang = data.lang === 'en' ? 'en' : 'zh-CN';
        demoTransport.setLang(nextLang);
        desktopBridgeController?.setLang(nextLang);
        useSessionStore.getState().setLocaleMode(nextLang);
        break;
      }
      case 'rokbot-demo:trigger-action': {
        if (typeof data.action === 'string') {
          runAction(data.action);
        }
        break;
      }
      case 'rokbot-demo:select-scenario': {
        const action = typeof data.action === 'string' ? data.action : '';
        if (action) {
          runAction(action);
          break;
        }
        const botId = typeof data.bot === 'string' ? data.bot : 'nova';
        const mode = data.workspaceMode === 'workbench' ? 'workbench' : 'chat';
        const ui = useUiStore.getState();
        demo030Controller.closeAll();
        desktopBridgeController?.triggerOverlayCommand('close-overlays');
        desktopBridgeController?.stopDemoCuaTask('scenario-switch');
        ui.dismissOverlaysForNavigation();
        useRosterStore.getState().selectAgent(botId);
        void useChatStore.getState().openChat(botId);
        if (mode === 'workbench') {
          ui.openWorkbenchTab('agy-remote');
        } else if (viewMode === 'mobile') {
          ui.setMobileView(
            data.mobileView === 'list' || data.mobileView === 'detail' ? data.mobileView : 'chat',
          );
        }
        break;
      }
      case 'rokbot-demo:set-mobile-view': {
        if (data.view === 'list' || data.view === 'chat' || data.view === 'detail') {
          const ui = useUiStore.getState();
          ui.dismissOverlaysForNavigation();
          ui.setMobileView(data.view);
        }
        break;
      }
      case 'rokbot-demo:open-panel': {
        const ui = useUiStore.getState();
        if (data.panel === 'settings') {
          ui.openSettings('account');
        } else if (data.panel === 'usage') {
          ui.openSettings('usage');
        } else if (data.panel === 'proactive') {
          ui.openSettings('proactive');
        } else if (data.panel === 'context') {
          if (viewMode === 'mobile') ui.setMobileView('detail');
          else {
            ui.setRightPanelOpen(true);
            ui.setRightPanelTab('context');
          }
        } else if (data.panel === 'voice-demo') {
          useRosterStore.getState().selectAgent('echo');
          ui.setVoiceCallAgentId('echo');
          ui.setVoiceCallMeta({
            voiceCallPhase: 'live',
            voiceCallElapsedSec: 77,
            voiceCallMinimized: false,
          });
        } else if (data.panel === 'computer') {
          ui.openComputerModal(typeof data.bot === 'string' ? data.bot : 'atlas');
        } else if (data.panel === 'detail') {
          if (viewMode === 'mobile') ui.setMobileView('detail');
          else ui.setRightPanelOpen(Boolean(data.open ?? true));
        } else if (data.panel === 'workbench') {
          ui.openWorkbenchTab('agy-remote');
        }
        break;
      }
      case 'rokbot-demo:reset': {
        demo030Controller.closeAll();
        desktopBridgeController?.triggerOverlayCommand('close-overlays');
        desktopBridgeController?.stopDemoCuaTask('reset');
        desktopBridgeController?.setMountState({ visible: true });
        demoTransport.reset({ broadcast: false });
        const ui = useUiStore.getState();
        ui.dismissOverlaysForNavigation();
        void useSessionStore.getState().refreshHostContext();
        void useRosterStore.getState().loadAgents().then(() => {
          useRosterStore.getState().selectAgent('nova');
          void useChatStore.getState().openChat('nova');
          if (viewMode === 'mobile') {
            ui.setMobileView('list');
          }
        });
        break;
      }
      default:
        break;
    }
  });

  try {
    window.parent?.postMessage({ type: 'rokbot-demo:ready', view: viewMode }, window.location.origin);
  } catch {
    // ignore
  }
}

void boot();
