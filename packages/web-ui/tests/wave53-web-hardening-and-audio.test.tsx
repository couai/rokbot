import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AudioWaveformBubble,
  audioPlaybackCoordinator,
} from '@/components/chat/AudioWaveformBubble';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { clearPluginRuntimeCacheForTesting } from '@/components/plugins/PluginSlotRenderer';
import { PluginWorkbenchHub } from '@/components/plugins/PluginWorkbenchHub';
import { McpBridgeSettingsPanel } from '@/components/settings/McpBridgeSettingsPanel';
import { HostLocalCache } from '@/storage/local-cache';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import * as desktopBridgeModule from '@/transport/desktop-bridge';
import { DESKTOP_BRIDGE_VERSION } from '@/transport/desktop-bridge';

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

describe('Wave 53-W Web UI hardening & audio lifecycle fixes', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    clearPluginRuntimeCacheForTesting();
    audioPlaybackCoordinator.reset();

    const cache = new HostLocalCache('wave53-tests');
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      cache,
      hostId: cache.hostId,
      lang: 'en',
      appearance: 'light',
      activeAccount: {
        id: 'acc-admin',
        label: 'Admin',
        gatewayUrl: 'http://127.0.0.1:18990',
        token: 'tok-admin',
        deviceId: 'dev-admin',
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
        pairedAt: 1,
      } as never,
      hostSettings: {
        mainAgentId: 'bot-a',
        pinnedAgentIds: [],
        sidebarSections: [],
        notifications: { isEnabled: false },
      } as never,
      refreshHostContext: vi.fn().mockResolvedValue(undefined),
      loadModelSummary: vi.fn().mockResolvedValue(undefined),
    });
    useRosterStore.setState({
      agents: [],
      selectedAgentId: 'bot-a',
      draftPreviews: {},
      loadAgents: vi.fn().mockResolvedValue(undefined),
    });
    useUiStore.setState({
      workspaceMode: 'chat',
      mountedWorkbenchTabs: [],
      activeWorkbenchTabId: null,
      workbenchParams: {},
      pluginRuntimeRevision: 0,
      toasts: [],
    });
  });

  afterEach(() => {
    audioPlaybackCoordinator.reset();
    clearPluginRuntimeCacheForTesting();
    cleanup();
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
  });

  it('P0-2 (Desktop): workbench-external-btn & LAN port click call bridge.app.openExternal directly without window.open', async () => {
    const openExternalSpy = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      app: { openExternal: openExternalSpy },
    };
    const openSpy = vi.spyOn(window, 'open');

    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
      ok: true,
      plugins: [{ id: 'agy-remote', enabled: true }],
      workbenchTabs: [
        {
          id: 'agy-remote',
          pluginId: 'agy-remote',
          title: { zh: 'AGY', en: 'AGY' },
          icon: 'monitor',
          renderMode: 'iframe',
          uiPath: '/plugins/agy-remote/',
          order: 10,
        },
        {
          id: 'agy-lan-ports',
          pluginId: 'agy-remote',
          title: { zh: 'Ports', en: 'Ports' },
          icon: 'globe',
          renderMode: 'ports-grid',
          order: 20,
        },
      ],
    } as never);
    vi.spyOn(api, 'listAgyMachines').mockResolvedValue([
      {
        machineId: 'mac-desktop-1',
        label: 'Mac1',
        platform: 'darwin',
        hubOnline: true,
        hubPid: 1,
        hubPort: 5000,
        runningCount: 0,
        tailcatLink: null,
        lanUrl: null,
        source: 'tunnel',
        caffeinate: { enabled: false, pid: null, since: null },
      },
    ]);
    vi.spyOn(api, 'getAgyLanPorts').mockResolvedValue([{ port: 4173, title: 'Preview' }]);
    vi.spyOn(api, 'issuePluginUiTicket').mockResolvedValue({
      ok: true,
      ticket: 'desk-t1',
      uiUrl: '/plugins/agy-remote/?ticket=desk-t1',
    });
    const origResolve = api.transport.resolvePluginUiUrl;
    api.transport.resolvePluginUiUrl = vi.fn(async (raw: string) => `http://127.0.0.1:18996${raw}`);

    try {
      useUiStore.getState().openWorkbenchTab('agy-remote', { machineId: 'mac-desktop-1' });
      render(<PluginWorkbenchHub />);
      await waitFor(() => expect(screen.getByTestId('workbench-external-btn')).toBeInTheDocument());

      fireEvent.click(screen.getByTestId('workbench-external-btn'));
      await waitFor(() => expect(openExternalSpy).toHaveBeenCalledTimes(1));
      expect(openSpy).not.toHaveBeenCalled();
      expect(openExternalSpy.mock.calls[0]?.[0]).toContain(
        'http://127.0.0.1:18996/plugins/agy-remote/',
      );
      expect(openExternalSpy.mock.calls[0]?.[0]).toContain('ticket=desk-t1');

      // Switch to LAN ports tab and click port :4173
      fireEvent.click(screen.getByTestId('workbench-tab-agy-lan-ports'));
      await waitFor(() => expect(screen.getByText(':4173')).toBeInTheDocument());
      fireEvent.click(screen.getByText(':4173'));

      await waitFor(() => expect(openExternalSpy).toHaveBeenCalledTimes(2));
      expect(openSpy).not.toHaveBeenCalled();
      expect(openExternalSpy.mock.calls[1]?.[0]).toBe(
        'http://127.0.0.1:18996/plugins/agy-remote/__lan/127.0.0.1:4173/?machine=mac-desktop-1&ticket=desk-t1',
      );
    } finally {
      api.transport.resolvePluginUiUrl = origResolve;
    }
  });

  it('P0-2 (Browser): opens about:blank without noopener, clears opener = null, navigates with location.replace, and closes on error', async () => {
    const replaceSpy = vi.fn();
    const closeSpy = vi.fn();
    const fakeWin = {
      opener: window,
      location: { href: '', replace: replaceSpy },
      close: closeSpy,
    } as unknown as Window;
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => fakeWin);

    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
      ok: true,
      plugins: [{ id: 'agy-remote', enabled: true }],
      workbenchTabs: [
        {
          id: 'agy-remote',
          pluginId: 'agy-remote',
          title: { zh: 'AGY', en: 'AGY' },
          icon: 'monitor',
          renderMode: 'iframe',
          uiPath: '/plugins/agy-remote/',
        },
      ],
    } as never);
    vi.spyOn(api, 'listAgyMachines').mockResolvedValue([]);
    vi.spyOn(api, 'issuePluginUiTicket').mockResolvedValue({
      ok: true,
      ticket: 'br-t1',
      uiUrl: '/plugins/agy-remote/?ticket=br-t1',
    });
    const origResolve = api.transport.resolvePluginUiUrl;
    api.transport.resolvePluginUiUrl = vi.fn(async (raw: string) => `http://127.0.0.1:18996${raw}`);

    try {
      useUiStore.getState().openWorkbenchTab('agy-remote');
      render(<PluginWorkbenchHub />);
      await waitFor(() => expect(screen.getByTestId('workbench-external-btn')).toBeInTheDocument());

      fireEvent.click(screen.getByTestId('workbench-external-btn'));
      expect(openSpy).toHaveBeenCalledWith('about:blank', '_blank');
      expect(fakeWin.opener).toBeNull();
      await waitFor(() => expect(replaceSpy).toHaveBeenCalledTimes(1));
      expect(replaceSpy.mock.calls[0]?.[0]).toContain('http://127.0.0.1:18996/plugins/agy-remote/');
      expect(closeSpy).not.toHaveBeenCalled();

      // Reject during resolvePluginPanelUrl -> closes placeholder tab
      const errWin = {
        opener: window,
        location: { href: '', replace: vi.fn() },
        close: vi.fn(),
      } as unknown as Window;
      openSpy.mockImplementationOnce(() => errWin);
      api.transport.resolvePluginUiUrl = vi.fn().mockRejectedValueOnce(new Error('resolve failed'));
      const origAssetUrl = api.transport.assetUrl;
      api.transport.assetUrl = vi.fn(() => {
        throw new Error('asset failed');
      });
      try {
        fireEvent.click(screen.getByTestId('workbench-external-btn'));
        await waitFor(() => expect(errWin.close).toHaveBeenCalledTimes(1));
      } finally {
        api.transport.assetUrl = origAssetUrl;
      }
    } finally {
      api.transport.resolvePluginUiUrl = origResolve;
    }
  });

  it('P1-8a: selectedWbMachineId snaps to new coding-workbench param machineId and resets if previous machine disappears', async () => {
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
      ok: true,
      plugins: [{ id: 'coding-workbench', enabled: true }],
      workbenchTabs: [
        {
          id: 'coding-workbench',
          pluginId: 'coding-workbench',
          title: { zh: '编码工作台', en: 'Coding Workbench' },
          icon: 'terminal',
          renderMode: 'iframe',
          uiPath: '/plugins/coding-workbench/',
        },
      ],
    } as never);
    let currentWbList = [
      { machineId: 'machine-a', label: 'Machine A', hubOnline: true },
      { machineId: 'machine-b', label: 'Machine B', hubOnline: true },
    ];
    vi.spyOn(api, 'listWorkbenchProxyMachines').mockImplementation(async () => currentWbList as never);
    vi.spyOn(api, 'issuePluginUiTicket').mockResolvedValue({
      ok: true,
      ticket: 'wb-t1',
      uiUrl: '/plugins/coding-workbench/?ticket=wb-t1',
    });

    act(() => {
      useUiStore.getState().openWorkbenchTab('coding-workbench', { machineId: 'machine-a' });
    });
    render(<PluginWorkbenchHub />);

    await waitFor(() => {
      const iframe = screen.getByTitle('Coding Workbench') as HTMLIFrameElement;
      expect(iframe.src).toContain('machine=machine-a');
    });

    // Deep-link / handoff switches coding-workbench to Machine B
    act(() => {
      useUiStore.getState().openWorkbenchTab('coding-workbench', { machineId: 'machine-b' });
    });
    await waitFor(() => {
      const iframe = screen.getByTitle('Coding Workbench') as HTMLIFrameElement;
      expect(iframe.src).toContain('machine=machine-b');
    });

    // If Machine B is removed from wbMachines and param clears, selectedWbMachineId resets to available machine-c
    currentWbList = [{ machineId: 'machine-c', label: 'Machine C', hubOnline: true }];
    act(() => {
      useUiStore.getState().openWorkbenchTab('coding-workbench');
    });
    await waitFor(() => {
      const iframe = screen.getByTitle('Coding Workbench') as HTMLIFrameElement;
      expect(iframe.src).toContain('machine=machine-c');
    });
  });

  it('P1-7: playNext stops at end of agent playlist without falling through to global order, skips audioError, and auto-play chip never pauses buffering memo', () => {
    const playCalls: string[] = [];
    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, 'pause')
      .mockImplementation(function (this: HTMLMediaElement) {
        Object.defineProperty(this, 'paused', { value: true, configurable: true });
        this.dispatchEvent(new Event('pause'));
      });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      playCalls.push(this.getAttribute('src') ?? '');
      Object.defineProperty(this, 'paused', { value: false, configurable: true });
      this.dispatchEvent(new Event('play'));
      return Promise.resolve();
    });

    audioPlaybackCoordinator.setAutoAdvanceEnabled(true);
    render(
      <>
        <AudioWaveformBubble
          playbackId="bot-a:1"
          agentId="bot-a"
          src="/audio/a1.mp3"
          audioStatus="ready"
          name="a1.mp3"
          voiceMemo
          sortOrder={1}
          lang="en"
        />
        <AudioWaveformBubble
          playbackId="bot-a:2-err"
          agentId="bot-a"
          src="/audio/a2.mp3"
          audioStatus="ready"
          name="a2.mp3"
          voiceMemo
          sortOrder={2}
          lang="en"
        />
        <AudioWaveformBubble
          playbackId="bot-b:1"
          agentId="bot-b"
          src="/audio/b1.mp3"
          audioStatus="ready"
          name="b1.mp3"
          voiceMemo
          sortOrder={3}
          lang="en"
        />
      </>,
    );

    // Mark bot-a:2-err with audioError by dispatching an error on its <audio> after clicking play
    const playBtns = screen.getAllByTestId('audio-waveform-play-btn');
    fireEvent.click(playBtns[1]!);
    const audios = document.querySelectorAll('audio');
    act(() => {
      audios[1]!.dispatchEvent(new Event('error'));
    });
    expect(audioPlaybackCoordinator.getSessionSnapshot('bot-a:2-err').audioError).toBe(true);

    // Register playlist for bot-a containing a1 and a2-err (NOT bot-b:1)
    audioPlaybackCoordinator.updatePlaylist('bot-a', [
      { id: 'bot-a:1', agentId: 'bot-a', src: '/audio/a1.mp3', audioStatus: 'ready', sortOrder: 1 },
      { id: 'bot-a:2-err', agentId: 'bot-a', src: '/audio/a2.mp3', audioStatus: 'ready', sortOrder: 2 },
    ]);

    playCalls.length = 0;
    fireEvent.click(playBtns[0]!);
    expect(audioPlaybackCoordinator.getActiveId()).toBe('bot-a:1');

    // Ended on bot-a:1 -> skips bot-a:2-err (audioError) -> MUST stop cleanly, NOT bleed into bot-b:1 in global order
    let advanced = true;
    act(() => {
      advanced = audioPlaybackCoordinator.onPlaybackEnded('bot-a:1');
    });
    expect(advanced).toBe(false);
    expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
    expect(playCalls).toEqual(['/audio/a1.mp3']);

    // Also verify fallback order skips audioError sessions
    audioPlaybackCoordinator.reset();
    cleanup();
    playCalls.length = 0;
    audioPlaybackCoordinator.setAutoAdvanceEnabled(true);
    render(
      <>
        <AudioWaveformBubble playbackId="g-1" src="/audio/g1.mp3" audioStatus="ready" name="g1" voiceMemo sortOrder={1} lang="en" />
        <AudioWaveformBubble playbackId="g-2-err" src="/audio/g2.mp3" audioStatus="ready" name="g2" voiceMemo sortOrder={2} lang="en" />
        <AudioWaveformBubble playbackId="g-3-ok" src="/audio/g3.mp3" audioStatus="ready" name="g3" voiceMemo sortOrder={3} lang="en" />
      </>,
    );
    const gBtns = screen.getAllByTestId('audio-waveform-play-btn');
    fireEvent.click(gBtns[1]!);
    const gAudios = document.querySelectorAll('audio');
    act(() => {
      gAudios[1]!.dispatchEvent(new Event('error'));
    });
    expect(audioPlaybackCoordinator.getSessionSnapshot('g-2-err').audioError).toBe(true);
    playCalls.length = 0;
    fireEvent.click(gBtns[0]!);
    act(() => {
      audioPlaybackCoordinator.playNext('g-1');
    });
    expect(audioPlaybackCoordinator.getActiveId()).toBe('g-3-ok');
    expect(playCalls).toEqual(['/audio/g1.mp3', '/audio/g3.mp3']);

    // Verify auto-play toggle click does NOT pause a waiting/buffering memo
    audioPlaybackCoordinator.reset();
    cleanup();
    audioPlaybackCoordinator.setAutoAdvanceEnabled(false);
    render(
      <AudioWaveformBubble
        playbackId="buf-memo"
        agentId="bot-a"
        src=""
        audioStatus="synthesizing"
        name="buf.mp3"
        voiceMemo
        sortOrder={1}
        lang="en"
      />,
    );
    // Start waitingForAudio
    fireEvent.click(screen.getByTestId('audio-waveform-play-btn'));
    expect(audioPlaybackCoordinator.getSessionSnapshot('buf-memo').waitingForAudio).toBe(true);
    pauseSpy.mockClear();

    // Clicking auto-play chip enables autoAdvance WITHOUT cancelling waitingForAudio
    const autoBtn = screen.getByTestId('voice-memo-autoplay-toggle');
    fireEvent.click(autoBtn);
    expect(audioPlaybackCoordinator.getAutoAdvanceEnabled()).toBe(true);
    expect(audioPlaybackCoordinator.getSessionSnapshot('buf-memo').waitingForAudio).toBe(true);
    expect(pauseSpy).not.toHaveBeenCalled();

    // Also verify auto-play chip does NOT pause an actively buffering memo (audioBuffering === true)
    audioPlaybackCoordinator.reset();
    cleanup();
    audioPlaybackCoordinator.setAutoAdvanceEnabled(false);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => new Promise(() => undefined));
    render(
      <AudioWaveformBubble
        playbackId="stream-buf"
        agentId="bot-a"
        src="/audio/stream-buf.mp3"
        audioStatus="ready"
        name="stream-buf.mp3"
        voiceMemo
        sortOrder={1}
        lang="en"
      />,
    );
    fireEvent.click(screen.getByTestId('audio-waveform-play-btn'));
    const streamAudio = document.querySelector('audio')!;
    act(() => {
      streamAudio.dispatchEvent(new Event('waiting'));
    });
    expect(audioPlaybackCoordinator.getSessionSnapshot('stream-buf').buffering).toBe(true);
    expect(audioPlaybackCoordinator.getSessionSnapshot('stream-buf').playing).toBe(false);
    pauseSpy.mockClear();

    fireEvent.click(screen.getByTestId('voice-memo-autoplay-toggle'));
    expect(audioPlaybackCoordinator.getAutoAdvanceEnabled()).toBe(true);
    expect(audioPlaybackCoordinator.getSessionSnapshot('stream-buf').buffering).toBe(true);
    expect(pauseSpy).not.toHaveBeenCalled();
  });

  it('P1-9: MarkdownContent routes rokbot://admin/... and grokbot://admin/... links via openHostAdminUrl', () => {
    const openAdminSpy = vi
      .spyOn(desktopBridgeModule, 'openHostAdminUrl')
      .mockResolvedValue(true);

    render(
      <MarkdownContent content="[Open Media Admin](rokbot://admin/media) and [Legacy Admin](grokbot://admin/models/providers)" />,
    );

    fireEvent.click(screen.getByText('Open Media Admin'));
    expect(openAdminSpy).toHaveBeenCalledWith('http://127.0.0.1:18990', '#/media');

    fireEvent.click(screen.getByText('Legacy Admin'));
    expect(openAdminSpy).toHaveBeenCalledWith('http://127.0.0.1:18990', '#/models/providers');
  });

  it('P1-10: McpBridgeSettingsPanel disables revoke during revokingTokenId and busyTool, and prevents duplicate/concurrent revoke races', async () => {
    let resolveRevoke1!: (v: { ok: boolean; id: string }) => void;
    let resolveInstall1!: (v: { clients: unknown[] }) => void;

    const clients = [
      {
        id: 'cursor',
        name: 'Cursor',
        detected: true,
        installed: false,
        description: { zh: 'Cursor', en: 'Cursor' },
      },
    ];
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      mcpBridge: {
        detectClients: vi.fn().mockResolvedValue(clients),
        installClient: vi.fn().mockImplementation(
          () =>
            new Promise((resolve) => {
              resolveInstall1 = resolve;
            }),
        ),
        uninstallClient: vi.fn(),
      },
    };

    const initialTokens = [
      {
        id: 'tok-1',
        name: 'Token One',
        clientKind: 'custom',
        tokenPrefix: 'rok_1',
        scopes: ['read'],
        createdAtMs: Date.now(),
        lastUsedAtMs: null,
      },
      {
        id: 'tok-2',
        name: 'Token Two',
        clientKind: 'custom',
        tokenPrefix: 'rok_2',
        scopes: ['read'],
        createdAtMs: Date.now(),
        lastUsedAtMs: null,
      },
    ];
    let serverTokens = [...initialTokens];

    vi.spyOn(api, 'getMcpStatus').mockResolvedValue({
      enabled: true,
      endpointUrl: 'http://127.0.0.1:18990/mcp',
      serverName: 'rokbot',
      capabilities: { toolCount: 1, resourceCount: 0, resourceTemplateCount: 0, promptCount: 0 },
      toolDefinitions: [],
      tokensCount: 2,
    } as never);
    vi.spyOn(api, 'listMcpTokens').mockImplementation(async () => [...serverTokens] as never);
    vi.spyOn(api, 'listMcpHandoffs').mockResolvedValue([]);
    vi.spyOn(api, 'listAcpAgents').mockResolvedValue({ ok: true, canConfigure: true, agents: [] });
    vi.spyOn(api, 'createMcpToken').mockResolvedValue({
      ok: true,
      token: 'secret-new',
      endpointUrl: 'http://127.0.0.1:18990/mcp',
      record: {
        id: 'tok-new',
        name: 'cursor (Desktop)',
        clientKind: 'cursor',
        tokenPrefix: 'rok_n',
        scopes: ['read'],
        createdAtMs: Date.now(),
      },
    } as never);
    const revokeSpy = vi.spyOn(api, 'revokeMcpToken').mockImplementation(
      (id: string) =>
        new Promise((resolve) => {
          resolveRevoke1 = (v) => {
            serverTokens = serverTokens.filter((t) => t.id !== id);
            resolve(v);
          };
        }),
    );

    render(<McpBridgeSettingsPanel />);
    const revokeBtns = await screen.findAllByRole('button', { name: /Revoke/i });
    expect(revokeBtns).toHaveLength(2);

    // Click Revoke on tok-1 -> tok-1 revoke button becomes disabled immediately, tok-2 stays enabled, duplicate click ignored
    fireEvent.click(revokeBtns[0]!);
    expect(revokeBtns[0]).toBeDisabled();
    expect(revokeBtns[1]).not.toBeDisabled();
    fireEvent.click(revokeBtns[0]!);
    // Attempting concurrent revoke while revokingTokenId is active does not start a competing revoke
    fireEvent.click(revokeBtns[1]!);
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(revokeSpy).toHaveBeenCalledWith('tok-1');

    // Finish tok-1 revoke
    await act(async () => {
      resolveRevoke1({ ok: true, id: 'tok-1' });
    });
    await waitFor(() => expect(screen.queryByText('Token One')).toBeNull());
    expect(screen.getByText('Token Two')).toBeInTheDocument();

    // Start batch install (busyTool === '__all__') -> remaining revoke button becomes disabled
    const connectAllBtn = screen.getByRole('button', { name: /Connect All Detected/i });
    fireEvent.click(connectAllBtn);
    const remainingRevokeBtn = screen.getByRole('button', { name: /Revoke/i });
    await waitFor(() => expect(remainingRevokeBtn).toBeDisabled());

    await act(async () => {
      resolveInstall1({ clients: [{ ...clients[0]!, installed: true }] });
    });
    await waitFor(() => expect(remainingRevokeBtn).not.toBeDisabled());
  });
});
