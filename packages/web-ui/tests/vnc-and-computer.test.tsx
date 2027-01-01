import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, HandoffTranscriptEntry, ModelRoutingConfig } from '@rokbot/protocol';
import { ChatPane } from '@/components/chat/ChatPane';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { BotScreenPreviewCard } from '@/components/computer/BotScreenPreviewCard';
import { CloudComputerModal } from '@/components/computer/CloudComputerModal';
import { deriveDomainsFromHosts, SharedBrowserStage } from '@/components/computer/SharedBrowserStage';
import { withVncQueryParams } from '@/components/computer/vnc-helpers';
import { BotDetailPanel } from '@/components/detail/BotDetailPanel';
import { ComputersSettingsPanel } from '@/components/settings/SettingsPanelsB';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { BrowserTransport } from '@/transport/browser-transport';
import { DESKTOP_BRIDGE_VERSION, type RokBotDesktopBridge } from '@/transport/desktop-bridge';
import { DesktopTransport } from '@/transport/desktop-transport';

function makeBridge(overrides?: Partial<RokBotDesktopBridge['host']>): RokBotDesktopBridge {
  return {
    version: DESKTOP_BRIDGE_VERSION,
    platform: 'darwin',
    app: { info: vi.fn(), checkForUpdates: vi.fn(), openExternal: vi.fn() },
    accounts: {
      list: vi.fn().mockResolvedValue([]),
      active: vi.fn().mockResolvedValue(null),
      pair: vi.fn(),
      switchTo: vi.fn(),
      remove: vi.fn(),
      onChanged: vi.fn(() => () => {}),
    },
    host: {
      request: vi.fn(),
      rpc: vi.fn(),
      events: vi.fn(() => () => {}),
      onConnection: vi.fn(() => () => {}),
      assetUrl: (p) => `rokbot-host://acc1${p}`,
      resolveVncUrl: vi.fn(async (p) => `https://host.example.com:8443${p}`),
      ...overrides,
    },
    notify: { show: vi.fn(), playSound: vi.fn(), setBadge: vi.fn() },
    window: { minimize: vi.fn(), toggleMaximize: vi.fn(), close: vi.fn(), onFocus: vi.fn(() => () => {}) },
    navigation: { onDeepLink: vi.fn(() => () => {}), onMenuCommand: vi.fn(() => () => {}) },
    files: { save: vi.fn() },
    exec: { run: vi.fn() },
    plugins: { list: vi.fn(), callTool: vi.fn(), runAction: vi.fn() },
    codex: { status: vi.fn() },
    canvas: { urlFor: (a, c) => `rokbot-canvas://${a}/${c}` },
  };
}

function makeBot(id = 'bot-1', name = '沙盒架构师'): AgentSummary {
  return {
    id,
    name,
    isGroup: false,
    isRunning: false,
    isComposingMessage: false,
    unreadCount: 0,
    notifyOnUpdatesEnabled: true,
    hasCustomAvatar: false,
    memberIds: [],
  } as unknown as AgentSummary;
}

describe('VNC resolution & Cloud Computer 1:1 UX', () => {
  beforeEach(() => {
    localStorage.clear();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      accounts: [],
      lang: 'zh',
      appearance: 'light',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
    });
    useRosterStore.setState({
      agents: [makeBot()],
      selectedAgentId: 'bot-1',
    });
    useUiStore.setState({
      rightPanelOpen: false,
      rightPanelTab: 'detail',
      mobileView: 'chat',
      computerModal: null,
      foreverBoxRevisionByAgent: {},
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('DesktopTransport.resolveVncUrl delegates to bridge.host.resolveVncUrl and BrowserTransport returns resolved URL', async () => {
    const resolveMock = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);
    const desktop = new DesktopTransport(makeBridge({ resolveVncUrl: resolveMock }));

    const resolved = await desktop.resolveVncUrl('/vnc/desktop/vnc.html?ticket=abc');
    expect(resolveMock).toHaveBeenCalledWith('/vnc/desktop/vnc.html?ticket=abc');
    expect(resolved).toBe('http://127.0.0.1:18990/vnc/desktop/vnc.html?ticket=abc');
    expect(resolved.startsWith('rokbot-host://')).toBe(false);

    // Absolute URL passes through untouched
    expect(await desktop.resolveVncUrl('https://host.example.com/vnc/desktop/vnc.html?ticket=t-1')).toBe(
      'https://host.example.com/vnc/desktop/vnc.html?ticket=t-1',
    );

    // Fallback when preload omits resolveVncUrl
    const fallbackDesktop = new DesktopTransport(makeBridge({ resolveVncUrl: undefined }));
    expect(await fallbackDesktop.resolveVncUrl('/vnc/desktop/vnc.html?ticket=abc')).toBe(
      'rokbot-host://acc1/vnc/desktop/vnc.html?ticket=abc',
    );

    // BrowserTransport resolves cleanly
    const browser = new BrowserTransport(vi.fn() as unknown as typeof fetch);
    expect(await browser.resolveVncUrl('/vnc/desktop/vnc.html?ticket=web-1')).toBe(
      '/vnc/desktop/vnc.html?ticket=web-1',
    );
  });

  it('BotScreenPreviewCard renders clean 12px rounded preview without noisy badge clutter and opens CloudComputerModal on click', async () => {
    const statusSpy = vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-1',
      state: 'stopped',
      vncUrl: null,
    });
    const ensureSpy = vi.spyOn(api, 'ensureForeverBox').mockResolvedValue({
      agentId: 'bot-1',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=live-99',
    });

    const resolveVncSpy = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = resolveVncSpy;

    try {
      render(<BotScreenPreviewCard agentId="bot-1" agentName="沙盒架构师" compact />);

      await waitFor(() => expect(statusSpy).toHaveBeenCalledWith('bot-1'));
      expect(screen.getByTestId('computer-preview-caption')).toHaveTextContent('沙盒架构师 的屏幕');
      expect(screen.queryByTestId('computer-preview-iframe')).not.toBeInTheDocument();
      expect(screen.getByTestId('computer-preview-start-btn')).toHaveTextContent('启动云电脑');

      await userEvent.click(screen.getByTestId('computer-preview-start-btn'));
      await waitFor(() => expect(ensureSpy).toHaveBeenCalledWith('bot-1'));

      const iframe = await screen.findByTestId('computer-preview-iframe');
      expect(resolveVncSpy).toHaveBeenCalledWith('/vnc/desktop/vnc.html?ticket=live-99');
      const src = iframe.getAttribute('src') ?? '';
      expect(src).toContain('http://127.0.0.1:18990/vnc/desktop/vnc.html');
      expect(src).toContain('ticket=live-99');
      expect(src).toContain('resize=scale');
      expect(src).toContain('autoconnect=true');
      expect(src).toContain('view_only=true');
      // 1:1 clean thumbnail without noisy running badge clutter
      expect(screen.queryByTestId('computer-preview-live-badge')).not.toBeInTheDocument();

      await userEvent.click(screen.getByTestId('computer-preview-frame'));
      expect(useUiStore.getState().computerModal).toEqual({
        agentId: 'bot-1',
        initialInteractive: false,
      });
    } finally {
      api.transport.resolveVncUrl = origResolve;
    }
  });

  it('CloudComputerModal implements 1:1 #141414 fullscreen stage, minimal top bar, Watch halo + hint, Control <-> Stop, and overflow actions', async () => {
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-1',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=main-1',
      windows: [
        { windowIndex: 0, vncUrl: '/vnc/desktop/vnc.html?ticket=win-0' },
        { windowIndex: 1, vncUrl: '/vnc/fork/vnc.html?ticket=win-1' },
      ],
    });
    const resolveVncSpy = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = resolveVncSpy;

    try {
      useUiStore.getState().openComputerModal('bot-1', { initialInteractive: false });
      render(<CloudComputerModal />);

      const modal = screen.getByTestId('cloud-computer-modal');
      expect(modal.className).toContain('bg-[#141414]');
      expect(modal.dataset.state).toBe('watch');

      // Minimal 44px top bar: ZERO title, avatar, status badge, resolution chip, or zoom buttons
      const topBar = screen.getByTestId('computer-top-bar');
      expect(topBar.textContent?.trim()).toBe('');
      expect(screen.getByTestId('computer-exit-fullscreen-btn')).toBeInTheDocument();
      expect(screen.queryByTestId('computer-resolution-chip')).not.toBeInTheDocument();
      expect(screen.queryByTestId('computer-watch-hint')).not.toBeInTheDocument();
      expect(screen.queryByTestId('computer-more-btn')).not.toBeInTheDocument();

      const iframe = (await screen.findByTestId('novnc-iframe')) as HTMLIFrameElement;
      expect(iframe.getAttribute('src')).toContain('ticket=main-1');
      expect(iframe.getAttribute('src')).toContain('resize=scale');
      expect(iframe.getAttribute('src')).toContain('autoconnect=true');
      expect(iframe.getAttribute('src')).toContain('reconnect=true');
      expect(iframe.getAttribute('src')).toContain('view_only=true');

      const postMessageMock = vi.fn();
      Object.defineProperty(iframe, 'contentWindow', {
        value: { postMessage: postMessageMock },
        configurable: true,
      });

      // Bottom pill in Watch mode
      expect(screen.getByTestId('computer-control-status')).toHaveTextContent('仅观看');
      expect(screen.getByTestId('computer-take-control-btn')).toHaveTextContent('取得控制权');
      expect(screen.getByTestId('computer-take-control-btn').getAttribute('data-halo')).toBe('false');

      // Clicking the 16:10 stage screen in Watch mode pulses 2.5s halo + inline hint
      vi.useFakeTimers();
      fireEvent.pointerDown(screen.getByTestId('computer-watch-overlay'));
      expect(screen.getByTestId('computer-take-control-btn').getAttribute('data-halo')).toBe('true');
      expect(screen.getByTestId('computer-watch-click-hint')).toHaveTextContent('取得控制权后即可点击和输入');
      act(() => {
        vi.advanceTimersByTime(2600);
      });
      expect(screen.getByTestId('computer-take-control-btn').getAttribute('data-halo')).toBe('false');
      expect(screen.queryByTestId('computer-watch-click-hint')).not.toBeInTheDocument();
      vi.useRealTimers();

      // Switch Watch -> Control ("取得控制权")
      await userEvent.click(screen.getByTestId('computer-take-control-btn'));
      expect(postMessageMock).toHaveBeenCalledWith(
        { rokbotVncCmd: 'setViewOnly', value: false },
        'http://127.0.0.1:18990',
      );
      expect(postMessageMock).toHaveBeenCalledWith(
        { rokbotVncCmd: 'focus' },
        'http://127.0.0.1:18990',
      );
      expect(modal.dataset.state).toBe('control');
      expect(screen.getByTestId('computer-control-status')).toHaveTextContent('你正在控制');
      expect(screen.getByTestId('computer-stop-control-btn')).toHaveTextContent('停止');
      expect(screen.getByTestId('computer-more-btn')).toBeInTheDocument();

      // Escape does NOT close modal while in interactive Control mode
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(useUiStore.getState().computerModal).not.toBeNull();

      // Control-mode [⋯] menu exposes Clipboard, Quick Keys, and Multi-window switcher
      await userEvent.click(screen.getByTestId('computer-more-btn'));
      expect(screen.getByTestId('computer-more-menu')).toBeInTheDocument();
      await userEvent.click(screen.getByTestId('computer-clipboard-btn'));
      await userEvent.type(screen.getByTestId('computer-clipboard-input'), 'hello rokbot');
      await userEvent.click(screen.getByTestId('computer-clipboard-send-btn'));
      expect(postMessageMock).toHaveBeenCalledWith(
        { rokbotVncCmd: 'sendClipboard', text: 'hello rokbot' },
        'http://127.0.0.1:18990',
      );

      await userEvent.click(screen.getByTestId('computer-more-btn'));
      await userEvent.click(screen.getByTestId('computer-keys-btn'));
      await userEvent.click(screen.getByTestId('computer-key-ctrl-c'));
      expect(postMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({ rokbotVncCmd: 'sendKey', key: 'Ctrl+C' }),
        'http://127.0.0.1:18990',
      );

      await userEvent.click(screen.getByTestId('computer-more-btn'));
      expect(screen.getByTestId('computer-window-switcher')).toBeInTheDocument();
      await userEvent.click(screen.getByTestId('computer-window-tab-1'));
      await waitFor(() => {
        expect(screen.getByTestId('novnc-iframe').getAttribute('src')).toContain('ticket=win-1');
      });

      // Stop Control ("停止") -> returns to Watch mode
      await userEvent.click(screen.getByTestId('computer-stop-control-btn'));
      expect(postMessageMock).toHaveBeenCalledWith(
        { rokbotVncCmd: 'setViewOnly', value: true },
        'http://127.0.0.1:18990',
      );
      expect(screen.getByTestId('computer-take-control-btn')).toBeInTheDocument();
      expect(screen.queryByTestId('computer-more-btn')).not.toBeInTheDocument();

      // Escape closes modal when back in Watch mode
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(useUiStore.getState().computerModal).toBeNull();
    } finally {
      api.transport.resolveVncUrl = origResolve;
    }
  });

  it('CloudComputerModal shows "我完成了" during active bot handoff, hands back on click, and minimizes on outside click', async () => {
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-1',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=handoff-1',
      handoff: { active: true },
    });
    const handBackSpy = vi.spyOn(api, 'handBackForeverBox').mockResolvedValue(null);
    const resolveVncSpy = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = resolveVncSpy;

    try {
      useUiStore.getState().openComputerModal('bot-1', { initialInteractive: true });
      render(<CloudComputerModal />);

      await screen.findByTestId('novnc-iframe');
      expect(screen.getByTestId('computer-control-status')).toHaveTextContent('你正在控制');
      const doneBtn = screen.getByTestId('computer-handback-btn');
      expect(doneBtn).toHaveTextContent('我完成了');

      await userEvent.click(doneBtn);
      await waitFor(() => expect(handBackSpy).toHaveBeenCalledWith('bot-1'));
      expect(useUiStore.getState().computerModal).toBeNull();

      // Reopen and verify clicking outside stage frame minimizes
      useUiStore.getState().openComputerModal('bot-1', { initialInteractive: false });
      await screen.findByTestId('novnc-iframe');
      fireEvent.mouseDown(screen.getByTestId('computer-stage'));
      expect(useUiStore.getState().computerModal).toBeNull();
    } finally {
      api.transport.resolveVncUrl = origResolve;
    }
  });

  it('BotDetailPanel omits upfront BotScreenPreviewCard on overview and renders it + actions inside detail-tab-computer ("电脑")', async () => {
    vi.spyOn(api, 'getModelConfig').mockResolvedValue({
      ok: true,
      config: { profiles: [], botRoutes: {} } as unknown as ModelRoutingConfig,
      configured: true,
      needsModel: false,
      reload: { revision: '1', status: 'applied', error: null, updatedAt: new Date().toISOString() },
      canConfigureModel: true,
    });
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-1',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=tab-77',
    });
    vi.spyOn(api, 'listCanvases').mockResolvedValue({ canvases: [] });
    const handBackSpy = vi.spyOn(api, 'handBackForeverBox').mockResolvedValue(null);
    const resolveVncSpy = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = resolveVncSpy;
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    try {
      useUiStore.setState({ rightPanelOpen: true, rightPanelTab: 'detail' });
      render(<BotDetailPanel />);

      const computerTab = screen.getByTestId('detail-tab-computer');
      expect(computerTab).toHaveTextContent('电脑');
      expect(screen.queryByTestId('detail-tab-browser')).not.toBeInTheDocument();
      expect(screen.queryByText('浏览器')).not.toBeInTheDocument();

      // Overview tab omits upfront BotScreenPreviewCard
      expect(screen.queryByTestId('bot-screen-preview-card')).not.toBeInTheDocument();

      // Switch to 电脑 tab -> renders BotScreenPreviewCard inside sub-view
      await userEvent.click(computerTab);
      expect(await screen.findByTestId('detail-computer-tab')).toBeInTheDocument();
      expect(screen.getByTestId('bot-screen-preview-card')).toBeInTheDocument();
      expect(screen.getByTestId('computer-preview-caption')).toHaveTextContent('沙盒架构师 的屏幕');
      // Round 30: Interactive Canvas & manual clipboard/node clutter removed from Computer tab
      expect(screen.queryByTestId('detail-canvas-tab')).not.toBeInTheDocument();
      expect(screen.queryByTestId('computer-clipboard-input')).not.toBeInTheDocument();
      expect(screen.queryByTestId('computer-node-switcher')).not.toBeInTheDocument();
      expect(screen.getByTestId('computer-clipboard-auto-badge')).toHaveTextContent('剪贴板自动同步');

      await screen.findByTestId('computer-preview-iframe');
      expect(screen.getByTestId('computer-open-modal-btn')).toHaveTextContent('打开云电脑');
      expect(screen.getByTestId('computer-tab-takeover-btn')).toHaveTextContent('接管控制');

      await userEvent.click(screen.getByTestId('computer-popout-btn'));
      expect(openSpy).toHaveBeenCalledWith(
        'http://127.0.0.1:18990/vnc/desktop/vnc.html?ticket=tab-77',
        '_blank',
        'noopener,noreferrer',
      );

      await userEvent.click(screen.getByTestId('computer-tab-takeover-btn'));
      expect(useUiStore.getState().computerModal).toEqual({
        agentId: 'bot-1',
        initialInteractive: true,
      });

      await userEvent.click(screen.getByTestId('computer-handback-btn'));
      await waitFor(() => expect(handBackSpy).toHaveBeenCalledWith('bot-1'));
    } finally {
      api.transport.resolveVncUrl = origResolve;
    }
  });

  it('ChatPane more menu computer button opens CloudComputerModal and TranscriptEntryCard handoff wires computer takeover', async () => {
    vi.spyOn(useChatStore.getState(), 'openChat').mockResolvedValue(undefined);
    render(<ChatPane />);

    await userEvent.click(screen.getByTestId('chat-more-btn'));
    const menuBtn = screen.getByTestId('chat-menu-computer-btn');
    await userEvent.click(menuBtn);
    expect(useUiStore.getState().computerModal).toEqual({
      agentId: 'bot-1',
      initialInteractive: false,
    });
  });

  it('TranscriptEntryCard handoff card wires handleTakeOver to openDetailTab("computer")', async () => {
    const onOpenDetailTab = vi.fn();
    const handoffEntry: HandoffTranscriptEntry = {
      id: 'h-1',
      kind: 'handoff',
      timestampMs: Date.now(),
      target: 'user',
      reason: 'Need manual captcha login',
      status: 'active',
      resolved: false,
    };

    render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{ kind: 'entry', entry: handoffEntry }}
        allEntries={[handoffEntry]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
        onOpenDetailTab={onOpenDetailTab}
      />,
    );

    expect(screen.getByTestId('handoff-card-h-1')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('handoff-takeover-h-1'));
    expect(onOpenDetailTab).toHaveBeenCalledWith('computer');
  });

  it('ComputersSettingsPanel surfaces cuaReady and boxd status badges clearly', async () => {
    vi.spyOn(api, 'getComputers').mockResolvedValue({
      available: true,
      computers: [
        {
          id: 'mac-node-1',
          label: 'Studio Mac',
          connected: true,
          platform: 'darwin',
          arch: 'arm64',
          cuaEnabled: true,
          cuaReady: true,
          capabilities: ['gui', 'exec'],
        },
        {
          id: 'boxd-primary',
          label: 'BoxD Execution Computer',
          connected: true,
          platform: 'linux',
          cuaEnabled: false,
          cuaReady: false,
          capabilities: ['gui', 'exec'],
        },
      ],
    });

    render(<ComputersSettingsPanel />);

    const macNode = await screen.findByTestId('computer-node-mac-node-1');
    expect(macNode).toHaveTextContent('Studio Mac');
    expect(macNode).toHaveTextContent('CUA 就绪');

    const boxdNode = screen.getByTestId('computer-node-boxd-primary');
    expect(boxdNode).toHaveTextContent('BoxD Execution Computer');
    expect(boxdNode).toHaveTextContent('boxd');
  });

  it('CloudComputerModal covers the iframe with a connecting overlay until the bridge reports connected', async () => {
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-1',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=main-1',
    });
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);

    try {
      useUiStore.getState().openComputerModal('bot-1', { initialInteractive: false });
      render(<CloudComputerModal />);

      const iframe = (await screen.findByTestId('novnc-iframe')) as HTMLIFrameElement;
      expect(screen.getByTestId('computer-connecting-overlay')).toBeInTheDocument();
      expect(screen.getByTestId('computer-connecting-overlay')).toHaveTextContent('正在连接远程桌面…');
      expect(screen.queryByTestId('computer-hold-frame-overlay')).not.toBeInTheDocument();

      // Pre-connect `disconnected` from the bridge must not flash the lost-connection overlay
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: { rokbotVnc: 1, phase: 'disconnected', connected: false },
          }),
        );
      });
      expect(screen.getByTestId('computer-connecting-overlay')).toBeInTheDocument();
      expect(screen.queryByTestId('computer-hold-frame-overlay')).not.toBeInTheDocument();

      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: { rokbotVnc: 1, phase: 'connected', connected: true },
          }),
        );
      });
      expect(screen.queryByTestId('computer-connecting-overlay')).not.toBeInTheDocument();
      expect(screen.queryByTestId('computer-hold-frame-overlay')).not.toBeInTheDocument();

      // After a real connection dropped, the lost-connection overlay returns as before
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: { rokbotVnc: 1, phase: 'disconnected', connected: false },
          }),
        );
      });
      expect(screen.queryByTestId('computer-connecting-overlay')).not.toBeInTheDocument();
      expect(screen.getByTestId('computer-hold-frame-overlay')).toBeInTheDocument();
    } finally {
      api.transport.resolveVncUrl = origResolve;
    }
  });

  it('CloudComputerModal drops the connecting overlay for unbridged legacy hosts after iframe load', async () => {
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-legacy-unbridged',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=legacy-1',
    });
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);

    vi.useFakeTimers();
    try {
      useUiStore.getState().openComputerModal('bot-legacy-unbridged', { initialInteractive: false });
      render(<CloudComputerModal />);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const iframe = screen.getByTestId('novnc-iframe');
      expect(screen.getByTestId('computer-connecting-overlay')).toBeInTheDocument();

      fireEvent.load(iframe);
      act(() => {
        vi.advanceTimersByTime(1600);
      });
      expect(screen.queryByTestId('computer-connecting-overlay')).not.toBeInTheDocument();
      expect(screen.queryByTestId('computer-hold-frame-overlay')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
      api.transport.resolveVncUrl = origResolve;
    }
  });

  it('CloudComputerModal falls back to the disconnected overlay when initial connect times out', async () => {
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-timeout',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=timeout-1',
    });
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);

    vi.useFakeTimers();
    try {
      useUiStore.getState().openComputerModal('bot-timeout', { initialInteractive: false });
      render(<CloudComputerModal />);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const iframe = screen.getByTestId('novnc-iframe') as HTMLIFrameElement;
      expect(iframe).toBeInTheDocument();
      expect(screen.getByTestId('computer-connecting-overlay')).toBeInTheDocument();

      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: { rokbotVnc: 1, phase: 'disconnected', connected: false },
          }),
        );
      });
      expect(screen.getByTestId('computer-connecting-overlay')).toBeInTheDocument();
      expect(screen.queryByTestId('computer-hold-frame-overlay')).not.toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(12500);
      });
      expect(screen.queryByTestId('computer-connecting-overlay')).not.toBeInTheDocument();
      expect(screen.getByTestId('computer-hold-frame-overlay')).toBeInTheDocument();

      // Subsequent pre-connect disconnected events keep the hold-frame overlay visible
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: { rokbotVnc: 1, phase: 'disconnected', connected: false },
          }),
        );
      });
      expect(screen.queryByTestId('computer-connecting-overlay')).not.toBeInTheDocument();
      expect(screen.getByTestId('computer-hold-frame-overlay')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
      api.transport.resolveVncUrl = origResolve;
    }
  });

  it('withVncQueryParams preserves leading slash on /vnc/*/websockify and repairs stripped paths', () => {
    const preserved = withVncQueryParams(
      '/vnc/fork/vnc.html?path=%2Fvnc%2Ffork%2Fwebsockify%3Ftoken%3D9%26ticket%3Dabc&ticket=abc',
      { resize: 'scale', autoconnect: 'true' },
    );
    expect(new URL(preserved, 'http://host').searchParams.get('path')).toBe('/vnc/fork/websockify?token=9&ticket=abc');

    const collapsed = withVncQueryParams('/vnc/desktop/vnc.html?path=%2F%2Fvnc%2Fdesktop%2Fwebsockify', {});
    expect(new URL(collapsed, 'http://host').searchParams.get('path')).toBe('/vnc/desktop/websockify');

    const repaired = withVncQueryParams('/vnc/fork/vnc.html?path=vnc%2Ffork%2Fwebsockify%3Ftoken%3D9', {});
    expect(new URL(repaired, 'http://host').searchParams.get('path')).toBe('/vnc/fork/websockify?token=9');

    const bare = withVncQueryParams('/vnc/desktop/vnc.html?path=websockify', {});
    expect(new URL(bare, 'http://host').searchParams.get('path')).toBe('websockify');
  });

  it('CloudComputerModal treats connected:true as connected even if phase was still disconnected', async () => {
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-phase-norm',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=norm-1',
    });
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);

    try {
      useUiStore.getState().openComputerModal('bot-phase-norm', { initialInteractive: false });
      render(<CloudComputerModal />);

      const iframe = (await screen.findByTestId('novnc-iframe')) as HTMLIFrameElement;
      expect(screen.getByTestId('computer-connecting-overlay')).toBeInTheDocument();

      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            data: { rokbotVnc: 1, phase: 'disconnected', connected: true },
          }),
        );
      });
      expect(screen.queryByTestId('computer-connecting-overlay')).not.toBeInTheDocument();
      expect(screen.queryByTestId('computer-hold-frame-overlay')).not.toBeInTheDocument();
    } finally {
      api.transport.resolveVncUrl = origResolve;
    }
  });

  it('CloudComputerModal keeps the VNC iframe mounted and connected across Shared Browser tab switches', async () => {
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-tab-switch',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=tab-1',
    });
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      ...makeBridge(),
      sharedBrowser: {
        openLogin: vi.fn().mockResolvedValue({ ok: true, url: 'https://www.google.com' }),
        extractCookies: vi.fn().mockResolvedValue({ ok: true, cookies: [] }),
        clearSession: vi.fn().mockResolvedValue(true),
      },
    };

    try {
      useUiStore.getState().openComputerModal('bot-tab-switch', { initialInteractive: false });
      render(<CloudComputerModal />);

      const iframeBefore = (await screen.findByTestId('novnc-iframe')) as HTMLIFrameElement;
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframeBefore.contentWindow,
            data: { rokbotVnc: 1, phase: 'connected', connected: true },
          }),
        );
      });
      expect(screen.queryByTestId('computer-connecting-overlay')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('computer-mode-shared-browser-btn'));
      expect(screen.getByTestId('shared-browser-stage')).toBeInTheDocument();
      expect(screen.getByTestId('novnc-iframe')).toBe(iframeBefore);

      fireEvent.click(screen.getByTestId('computer-mode-vnc-btn'));
      expect(screen.queryByTestId('shared-browser-stage')).not.toBeInTheDocument();
      expect(screen.getByTestId('novnc-iframe')).toBe(iframeBefore);
      expect(screen.queryByTestId('computer-connecting-overlay')).not.toBeInTheDocument();
      expect(screen.queryByTestId('computer-hold-frame-overlay')).not.toBeInTheDocument();
    } finally {
      delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
      api.transport.resolveVncUrl = origResolve;
    }
  });

  it('SharedBrowserStage filters private hosts, preserves multi-part public suffixes, and shows importedCookies count', async () => {
    expect(
      deriveDomainsFromHosts([
        'localhost',
        '127.0.0.1',
        '192.168.1.2',
        '10.0.0.5',
        '172.16.0.1',
        'sub.example.com.cn',
        'app.service.co.uk',
        'accounts.google.com',
      ]),
    ).toEqual([
      'sub.example.com.cn',
      'example.com.cn',
      'app.service.co.uk',
      'service.co.uk',
      'accounts.google.com',
      'google.com',
    ]);

    const extractCookies = vi.fn().mockResolvedValue({
      ok: true,
      cookies: Array.from({ length: 505 }, (_, i) => ({
        name: `c${i}`,
        value: 'v',
        domain: i === 504 ? 'www.google.com' : 'other.example.com',
        path: '/',
      })),
    });
    const importSpy = vi.spyOn(api, 'importSharedBrowserState').mockResolvedValue({
      ok: true,
      importedCookies: 42,
    });
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      ...makeBridge(),
      sharedBrowser: {
        openLogin: vi.fn(),
        extractCookies,
        clearSession: vi.fn(),
      },
    };

    try {
      render(<SharedBrowserStage agentId="bot-1" lang="zh" initialUrl="https://www.google.com" />);
      fireEvent.click(screen.getByTestId('shared-browser-sync-pill'));
      await waitFor(() => {
        expect(importSpy).toHaveBeenCalledTimes(1);
      });
      const sentPayload = importSpy.mock.calls[0]![1];
      expect(sentPayload.cookies).toHaveLength(500);
      expect(sentPayload.cookies[0]?.domain).toBe('www.google.com');
      expect(screen.getByTestId('shared-browser-sync-pill')).toHaveTextContent('已同步 42 条');
    } finally {
      delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
    }
  });

  it('CloudComputerModal and BotScreenPreviewCard surface machine-readable VNC fallback errors with actionable retry UI', async () => {
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
      agentId: 'bot-1',
      state: 'running',
      vncUrl: '/vnc/desktop/vnc.html?ticket=err-1',
    });
    const origResolve = api.transport.resolveVncUrl;
    api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);

    try {
      const { unmount } = render(<BotScreenPreviewCard agentId="bot-1" agentName="luna" compact />);
      const previewIframe = (await screen.findByTestId('computer-preview-iframe')) as HTMLIFrameElement;

      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: previewIframe.contentWindow,
            data: {
              rokbotVnc: 1,
              event: 'error',
              phase: 'error',
              connected: false,
              errorCode: 'vnc_upstream_unreachable',
              messageZh: '电脑还在启动中，或桌面服务（noVNC）暂未连上。',
              messageEn: 'Desktop stream service is temporarily unreachable.',
            },
          }),
        );
      });

      const previewErr = await screen.findByTestId('computer-preview-error');
      expect(previewErr).toHaveTextContent('桌面画面暂时连不上');
      expect(previewErr).toHaveTextContent('电脑还在启动中');
      expect(screen.getByTestId('computer-preview-retry-btn')).toBeInTheDocument();

      await userEvent.click(screen.getByTestId('computer-preview-retry-btn'));
      await waitFor(() => expect(screen.queryByTestId('computer-preview-error')).not.toBeInTheDocument());
      unmount();

      useUiStore.getState().openComputerModal('bot-1', { initialInteractive: false });
      render(<CloudComputerModal />);

      const modalIframe = (await screen.findByTestId('novnc-iframe')) as HTMLIFrameElement;
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: modalIframe.contentWindow,
            data: {
              rokbotVnc: 1,
              event: 'error',
              phase: 'error',
              connected: false,
              errorCode: 'vnc_not_configured',
              messageZh: '这台电脑还没有开启或配置桌面画面。',
              messageEn: 'Desktop streaming is not configured for this computer.',
              hintZh: '请在管理后台「执行环境」中检查 VNC / 桌面地址配置。',
              hintEn: 'Configure VNC URL in Admin Console.',
            },
          }),
        );
      });

      const overlay = await screen.findByTestId('computer-hold-frame-overlay');
      expect(overlay).toHaveTextContent('未配置电脑桌面画面');
      expect(screen.getByTestId('computer-vnc-error-detail')).toHaveTextContent('执行环境');
      expect(screen.getByTestId('computer-recover-btn')).toBeInTheDocument();
    } finally {
      api.transport.resolveVncUrl = origResolve;
    }
  });
});
