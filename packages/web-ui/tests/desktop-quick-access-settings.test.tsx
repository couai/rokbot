import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsModal } from '@/components/settings/SettingsModal';
import { AccountSettingsPanel, DesktopQuickAccessSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { ComputersSettingsPanel, NativeComputerControlSettingsPanel } from '@/components/settings/SettingsPanelsB';
import { DesktopMountShell } from '@/components/workspace/DesktopMountShell';
import { SpotlightShell } from '@/components/workspace/SpotlightShell';
import { DESKTOP_BRIDGE_VERSION, type DesktopSpotlightPrefs } from '@/transport/desktop-bridge';
import { ShortcutsDialog } from '@/components/workspace/ShortcutsDialog';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

if (typeof window !== 'undefined' && typeof window.PointerEvent === 'undefined') {
  class PolyfillPointerEvent extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 1;
      this.pointerType = params.pointerType ?? 'mouse';
    }
  }
  (window as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent =
    PolyfillPointerEvent as unknown as typeof PointerEvent;
}

describe('Desktop Quick Access settings, hold-to-pick, and Voice Call in Spotlight', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
    window.localStorage.clear();

    useSessionStore.setState({
      lang: 'zh',
      profile: { displayName: 'Tester', avatarDataUrl: null },
      accounts: [],
      activeAccount: { id: 'acc-1', label: 'Local', gatewayUrl: 'http://127.0.0.1:18080', user: { role: 'admin' } },
      hostSettings: { mainAgentId: 'bot-1', pinnedAgentIds: [] },
      refreshHostContext: vi.fn().mockResolvedValue(undefined),
      loadModelSummary: vi.fn().mockResolvedValue(undefined),
      updateHostSettings: vi.fn().mockResolvedValue(undefined),
    } as never);

    useRosterStore.setState({
      agents: [
        { id: 'bot-1', name: 'Alpha', avatarColor: '#1680f3', avatarShape: 'circle', isGroup: false },
        { id: 'bot-2', name: 'Beta', avatarColor: '#e52f8b', avatarShape: 'diamond', isGroup: false },
      ] as never,
      loadAgents: vi.fn().mockResolvedValue(undefined),
      selectAgent: vi.fn(),
    } as never);

    useChatStore.setState({
      entriesByAgent: {},
      draftByAgent: {},
      openChat: vi.fn().mockResolvedValue(undefined),
      refreshTail: vi.fn().mockResolvedValue(undefined),
    } as never);

    useUiStore.setState({
      settingsOpen: true,
      settingsSection: 'account',
      settingsHighlightId: null,
      voiceCallAgentId: null,
      lightbox: null,
    } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
  });

  it('shows top-level Desktop Quick Access menu on Desktop, hides it on Web, and moves controls out of AccountSettingsPanel', async () => {
    // 1. Web: nav item hidden
    const { unmount } = render(<SettingsModal />);
    expect(screen.queryByTestId('settings-nav-desktop-quick-access')).toBeNull();
    unmount();

    // 2. Desktop: nav item shown and separate toggles work
    let currentPrefs: DesktopSpotlightPrefs = {
      shortcut: 'Alt+Space',
      cursorFollow: false,
      autoPickOnShortcut: true,
      autoPickOnFloatingButton: false,
      holdPickKey: 'Alt',
    };
    const setPrefs = vi.fn(async (patch: Partial<DesktopSpotlightPrefs>) => {
      currentPrefs = { ...currentPrefs, ...patch };
      return currentPrefs;
    });
    const getPrefs = vi.fn(async () => currentPrefs);

    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'darwin',
      app: {
        getRuntimePreferences: vi.fn().mockResolvedValue({ spellCheckEnabled: true, hardwareAccelerationEnabled: true }),
        getOpenAtLogin: vi.fn().mockResolvedValue(false),
      },
      spotlight: {
        getPrefs,
        setPrefs,
      },
      desktopMount: {
        getState: vi.fn().mockResolvedValue({ visible: false }),
        show: vi.fn().mockResolvedValue({ visible: true }),
        hide: vi.fn().mockResolvedValue({ visible: false }),
        onStateChanged: () => () => undefined,
      },
      window: {
        toggleSpotlight: vi.fn().mockResolvedValue(true),
      },
    };

    // AccountSettingsPanel should no longer contain Quick Access section
    const { unmount: unmountAccount } = render(<AccountSettingsPanel />);
    expect(screen.queryByTestId('settings-desktop-quick-access-section')).toBeNull();
    unmountAccount();

    render(<SettingsModal />);
    const navBtn = await screen.findByTestId('settings-nav-desktop-quick-access');
    fireEvent.click(navBtn);

    expect(await screen.findByTestId('settings-panel-desktop-quick-access')).toBeTruthy();
    const shortcutSwitch = await screen.findByTestId('quick-ask-auto-pick-shortcut-switch');
    const floatingSwitch = await screen.findByTestId('quick-ask-auto-pick-floating-switch');
    await waitFor(() => {
      expect(getPrefs).toHaveBeenCalled();
    });

    expect(shortcutSwitch.getAttribute('aria-checked')).toBe('true');
    expect(floatingSwitch.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(shortcutSwitch);
    await waitFor(() => {
      expect(setPrefs).toHaveBeenCalledWith({ autoPickOnShortcut: false });
    });

    fireEvent.click(floatingSwitch);
    await waitFor(() => {
      expect(setPrefs).toHaveBeenCalledWith({ autoPickOnFloatingButton: true });
    });
  });

  it('DesktopMountShell sends trigger=floating-button on normal click and startPick=true on Alt+Click', async () => {
    const openWithBot = vi.fn().mockResolvedValue(true);
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'darwin',
      spotlight: {
        getPrefs: vi.fn().mockResolvedValue({
          shortcut: 'Alt+Space',
          cursorFollow: false,
          autoPickOnShortcut: true,
          autoPickOnFloatingButton: false,
          holdPickKey: 'Alt',
        }),
        setPrefs: vi.fn(),
        openWithBot,
      },
      desktopMount: {
        getState: vi.fn().mockResolvedValue({ visible: true, agentId: 'bot-1' }),
        show: vi.fn(),
        hide: vi.fn(),
        setIgnoreMouse: vi.fn().mockResolvedValue(undefined),
        resize: vi.fn().mockResolvedValue({ horizontalAlign: 'right', verticalAlign: 'bottom' }),
        dragStart: vi.fn().mockResolvedValue(undefined),
        dragMove: vi.fn(),
        dragEnd: vi.fn().mockResolvedValue(undefined),
        setAgent: vi.fn(),
        onStateChanged: () => () => undefined,
        onDismissMenu: () => () => undefined,
      },
      callBar: {
        getState: vi.fn().mockResolvedValue({ visible: false }),
        onStateChanged: () => () => undefined,
        onAction: () => () => undefined,
      },
    };

    render(<DesktopMountShell />);
    const orbBtn = await screen.findByTestId('desktop-mount-avatar-btn');

    fireEvent.click(orbBtn);
    expect(openWithBot).toHaveBeenLastCalledWith('bot-1', { trigger: 'floating-button' });

    fireEvent.click(orbBtn, { altKey: true });
    expect(openWithBot).toHaveBeenLastCalledWith('bot-1', {
      trigger: 'floating-button',
      startPick: true,
    });
  });

  it('SpotlightShell triggers Screen Pick on 300ms Alt hold, cancels on early release or combo, and opens Voice Call from + menu', async () => {
    const startPick = vi.fn().mockResolvedValue({ active: true });
    const stopPick = vi.fn().mockResolvedValue({ active: false });
    const resize = vi.fn().mockResolvedValue(undefined);
    const setIgnoreMouse = vi.fn().mockResolvedValue(undefined);

    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'darwin',
      spotlight: {
        getPrefs: vi.fn().mockResolvedValue({
          shortcut: 'Alt+Space',
          cursorFollow: false,
          autoPickOnShortcut: true,
          autoPickOnFloatingButton: false,
          holdPickKey: 'Alt',
        }),
        setPrefs: vi.fn(),
        resize,
        setIgnoreMouse,
      },
      screenPick: {
        start: startPick,
        stop: stopPick,
        setBot: vi.fn().mockResolvedValue(undefined),
        getState: vi.fn().mockResolvedValue({ active: false, voiceActive: false, bot: null, hover: null, selections: [], pointer: null }),
        onStateChanged: () => () => undefined,
        onPicked: () => () => undefined,
        onUnpicked: () => () => undefined,
        onTabSwitch: () => () => undefined,
      },
      callBar: {
        getState: vi.fn().mockResolvedValue({ visible: false }),
        show: vi.fn().mockResolvedValue(undefined),
        hide: vi.fn().mockResolvedValue(undefined),
        updateState: vi.fn().mockResolvedValue(undefined),
        onStateChanged: () => () => undefined,
        onAction: () => () => undefined,
      },
      voice: {
        captureScreenFrame: vi.fn().mockResolvedValue({ ok: false, images: [], frameCount: 0, capturedAtMs: 0 }),
        resetVisionSession: vi.fn().mockResolvedValue(undefined),
      },
    };

    vi.useFakeTimers();
    render(<SpotlightShell />);

    // Flush initial effect promises
    await act(async () => {
      await Promise.resolve();
    });

    // 1. Short tap Alt (<300ms) -> cancelled
    fireEvent.keyDown(window, { key: 'Alt', altKey: true });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    fireEvent.keyUp(window, { key: 'Alt', altKey: false });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(startPick).not.toHaveBeenCalled();

    // 2. Combo Alt+A -> cancelled
    fireEvent.keyDown(window, { key: 'Alt', altKey: true });
    fireEvent.keyDown(window, { key: 'a', altKey: true });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(startPick).not.toHaveBeenCalled();
    fireEvent.keyUp(window, { key: 'Alt', altKey: false });

    // 3. Hold Alt >= 300ms -> starts Screen Pick
    fireEvent.keyDown(window, { key: 'Alt', altKey: true });
    act(() => {
      vi.advanceTimersByTime(320);
    });
    expect(startPick).toHaveBeenCalledTimes(1);
    fireEvent.keyUp(window, { key: 'Alt', altKey: false });

    // 4. Click + -> 语音通话 mounts VoiceCallOverlay inside SpotlightShell & locks interactive resize
    vi.useRealTimers();
    const plusBtn = await screen.findByTestId('composer-attach-btn');
    fireEvent.click(plusBtn);
    const voiceBtn = await screen.findByTestId('composer-voice-call-btn');
    fireEvent.click(voiceBtn);

    expect(await screen.findByTestId('voice-call-overlay')).toBeTruthy();
    expect(setIgnoreMouse).toHaveBeenCalledWith(false);
    expect(resize).toHaveBeenCalledWith(500, 600);
  });

  it('exposes Native Computer Control as a standalone always-on Settings section and syncs cuaIndicatorEnabled', async () => {
    const setCuaIndicatorEnabled = vi.fn().mockResolvedValue({
      spellCheckEnabled: true,
      hardwareAccelerationEnabled: true,
      cuaIndicatorEnabled: false,
    });
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'darwin',
      app: {
        setCuaIndicatorEnabled,
        getRuntimePreferences: vi.fn().mockResolvedValue({
          spellCheckEnabled: true,
          hardwareAccelerationEnabled: true,
          cuaIndicatorEnabled: true,
        }),
        getOpenAtLogin: vi.fn().mockResolvedValue(false),
      },
      codex: {
        status: vi.fn().mockResolvedValue({ available: false }),
      },
      cua: {
        status: vi.fn().mockResolvedValue({
          pluginId: 'cua-driver',
          enabled: true,
          available: true,
          running: false,
          emergencyStopped: false,
          platform: 'darwin',
          machineId: 'mac-1',
          version: '2.0.0',
          capabilities: [],
          permissions: { accessibility: 'granted', screenRecording: 'granted', canPrompt: false },
          displays: [],
          actionLogCount: 0,
          updatedAtMs: Date.now(),
        }),
        onStatusChanged: () => () => {},
      },
    };
    useUiStore.setState({ settingsOpen: true, settingsSection: 'account', cuaIndicatorEnabled: true });

    try {
      const { unmount: unmountModal } = render(<SettingsModal />);
      const extGroup = screen.getByTestId('settings-group-extensions');
      const navItem = extGroup.querySelector('[data-testid="settings-nav-computer-control"]');
      expect(navItem).toBeTruthy();
      fireEvent.click(navItem!);

      expect(await screen.findByTestId('settings-panel-computer-control')).toBeTruthy();
      expect(screen.getByTestId('computer-control-always-on-badge')).toBeTruthy();
      expect(screen.queryByTestId('computers-cua-global-switch')).toBeNull();
      expect(screen.queryByTestId('cua-driver-switch')).toBeNull();

      const indicatorSwitch = await screen.findByTestId('computer-control-cua-indicator-switch');
      expect(indicatorSwitch.getAttribute('aria-checked')).toBe('true');

      fireEvent.click(indicatorSwitch);
      expect(useUiStore.getState().cuaIndicatorEnabled).toBe(false);
      expect(setCuaIndicatorEnabled).toHaveBeenCalledWith(false);
      unmountModal();

      const { unmount: unmountQa } = render(<DesktopQuickAccessSettingsPanel />);
      const qaSwitch = await screen.findByTestId('cua-indicator-toggle-switch');
      expect(qaSwitch.getAttribute('aria-checked')).toBe('false');
      fireEvent.click(qaSwitch);
      expect(useUiStore.getState().cuaIndicatorEnabled).toBe(true);
      expect(setCuaIndicatorEnabled).toHaveBeenCalledWith(true);
      unmountQa();

      const { unmount: unmountPanel } = render(<NativeComputerControlSettingsPanel />);
      expect(await screen.findByTestId('computer-control-always-on-badge')).toBeTruthy();
      unmountPanel();

      render(<ComputersSettingsPanel />);
      expect(await screen.findByTestId('settings-panel-computers')).toBeTruthy();
      expect(screen.queryByTestId('computers-cua-control-card')).toBeNull();
      expect(screen.queryByTestId('computers-cua-global-switch')).toBeNull();
    } finally {
      useUiStore.setState({ cuaIndicatorEnabled: true, settingsOpen: false });
      try {
        localStorage.removeItem('rokbot.cuaIndicatorEnabled');
      } catch {
        // ignore
      }
    }
  });

  it('supports clearing Quick Ask shortcut to "暂未配置" while keeping Try Now usable, and configuring/clearing CUA emergency stop shortcut without hardcoded text', async () => {
    let currentPrefs: DesktopSpotlightPrefs = {
      shortcut: 'Alt+Space',
      cursorFollow: false,
      autoPickOnShortcut: true,
      autoPickOnFloatingButton: false,
      holdPickKey: 'Alt',
      registered: true,
    };
    let currentCuaShortcut = 'CmdOrCtrl+Shift+.';
    const setPrefs = vi.fn(async (patch: Partial<DesktopSpotlightPrefs>) => {
      currentPrefs = { ...currentPrefs, ...patch };
      return currentPrefs;
    });
    const setEmergencyStopShortcut = vi.fn(async (shortcut: string) => {
      currentCuaShortcut = shortcut.trim();
      return { shortcut: currentCuaShortcut, registered: Boolean(currentCuaShortcut) };
    });
    const toggleSpotlight = vi.fn().mockResolvedValue(true);

    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      platform: 'darwin',
      app: {
        getRuntimePreferences: vi.fn().mockResolvedValue({
          spellCheckEnabled: true,
          hardwareAccelerationEnabled: true,
          cuaIndicatorEnabled: true,
        }),
        getOpenAtLogin: vi.fn().mockResolvedValue(false),
      },
      spotlight: {
        getPrefs: vi.fn(async () => currentPrefs),
        setPrefs,
      },
      window: {
        toggleSpotlight,
      },
      cua: {
        status: vi.fn().mockResolvedValue({
          pluginId: 'cua-driver',
          enabled: true,
          available: true,
          running: false,
          emergencyStopped: false,
          platform: 'darwin',
          machineId: 'mac-1',
          version: '2.0.0',
          capabilities: [],
          permissions: { accessibility: 'granted', screenRecording: 'granted', canPrompt: false },
          displays: [],
          actionLogCount: 0,
          updatedAtMs: Date.now(),
        }),
        onStatusChanged: () => () => {},
        getEmergencyStopShortcut: vi.fn(async () => ({
          shortcut: currentCuaShortcut,
          registered: Boolean(currentCuaShortcut),
        })),
        setEmergencyStopShortcut,
      },
    };

    useUiStore.setState({
      spotlightShortcut: 'Alt+Space',
      cuaEmergencyStopShortcut: 'CmdOrCtrl+Shift+.',
      shortcutsOpen: false,
    });

    // 1. Quick Ask panel: clear shortcut -> shows 暂未配置, Try Now still works
    const { unmount: unmountQa } = render(<DesktopQuickAccessSettingsPanel />);
    await waitFor(() => {
      expect(screen.getByTestId('quick-ask-shortcut-recorder-clear')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('quick-ask-shortcut-recorder-clear'));
    await waitFor(() => {
      expect(setPrefs).toHaveBeenCalledWith({ shortcut: '' });
      expect(screen.getByTestId('quick-ask-shortcut-recorder').textContent).toContain('暂未配置');
    });
    fireEvent.click(screen.getByTestId('quick-ask-try-btn'));
    expect(toggleSpotlight).toHaveBeenCalledTimes(1);
    unmountQa();

    // 2. Native Computer Control panel: shows CUA shortcut recorder, rejects conflict with Quick Ask, allows editing & clearing
    useUiStore.setState({ spotlightShortcut: 'Alt+Space', cuaEmergencyStopShortcut: 'CmdOrCtrl+Shift+.' });
    const { unmount: unmountCua } = render(<NativeComputerControlSettingsPanel />);
    const cuaCard = await screen.findByTestId('computer-control-status-card');
    expect(cuaCard.textContent).not.toContain('⌘/Ctrl+Shift+.');
    expect(cuaCard.textContent).toContain('⌘+⇧+.');

    // Recording Alt+Space conflicts with Quick Ask
    fireEvent.click(screen.getByTestId('cua-emergency-stop-shortcut-recorder'));
    fireEvent.keyDown(window, { key: ' ', code: 'Space', altKey: true });
    expect(setEmergencyStopShortcut).not.toHaveBeenCalled();
    expect(screen.getByTestId('cua-emergency-stop-shortcut-recorder-conflict')).toBeTruthy();

    // Change to Cmd+Alt+.
    fireEvent.keyDown(window, { key: '.', code: 'Period', metaKey: true, altKey: true });
    await waitFor(() => {
      expect(setEmergencyStopShortcut).toHaveBeenCalledWith('CmdOrCtrl+Alt+.');
      expect(useUiStore.getState().cuaEmergencyStopShortcut).toBe('CmdOrCtrl+Alt+.');
    });

    // Clear CUA shortcut -> shows 暂未配置 and removes shortcut from card descriptions
    fireEvent.click(screen.getByTestId('cua-emergency-stop-shortcut-recorder-clear'));
    await waitFor(() => {
      expect(setEmergencyStopShortcut).toHaveBeenCalledWith('');
      expect(useUiStore.getState().cuaEmergencyStopShortcut).toBe('');
      expect(screen.getByTestId('cua-emergency-stop-shortcut-recorder').textContent).toContain('暂未配置');
      expect(screen.getByTestId('computer-control-status-card').textContent).toContain('未配置全局急停快捷键');
    });
    unmountCua();

    // 3. ShortcutsDialog reflects cleared state as 暂未配置
    useUiStore.setState({ shortcutsOpen: true, spotlightShortcut: '', cuaEmergencyStopShortcut: '' });
    render(<ShortcutsDialog />);
    const dialog = screen.getByTestId('shortcuts-dialog');
    expect(dialog.textContent).toContain('暂未配置');
  });
});
