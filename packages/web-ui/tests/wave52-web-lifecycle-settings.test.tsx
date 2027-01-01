import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import {
  AudioWaveformBubble,
  audioPlaybackCoordinator,
} from '@/components/chat/AudioWaveformBubble';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { PluginWorkbenchHub } from '@/components/plugins/PluginWorkbenchHub';
import { McpBridgeSettingsPanel } from '@/components/settings/McpBridgeSettingsPanel';
import { UsageSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { HostLocalCache } from '@/storage/local-cache';
import { resetChatRuntime, useChatStore } from '@/stores/chat-store';
import { useOutboxStore } from '@/stores/outbox-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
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

vi.mock('@/stores/sse-coordinator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/sse-coordinator')>();
  return {
    ...actual,
    startRealtimeSync: vi.fn(() => () => undefined),
    stopRealtimeSync: vi.fn(),
  };
});

vi.mock('react-virtuoso', () => {
  const ReactActual = require('react');
  return {
    Virtuoso: ReactActual.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
      ReactActual.useImperativeHandle(ref, () => ({ scrollToIndex: vi.fn() }));
      const scrollerRef = props.scrollerRef as ((el: HTMLElement | null) => void) | undefined;
      const data = (props.data as unknown[]) ?? [];
      const itemContent = props.itemContent as (idx: number, item: unknown) => React.ReactNode;
      const computeItemKey = props.computeItemKey as ((idx: number, item: unknown) => string) | undefined;
      const firstItemIndex = (props.firstItemIndex as number) ?? 0;
      const renderedKeys = data.map((item, i) =>
        computeItemKey ? computeItemKey(firstItemIndex + i, item) : String(i),
      );
      return ReactActual.createElement(
        'div',
        {
          'data-testid': 'mock-virtuoso',
          'data-item-keys': JSON.stringify(renderedKeys),
          ref: (el: HTMLDivElement | null) => {
            if (el) {
              if (!Object.getOwnPropertyDescriptor(el, 'scrollHeight')) {
                Object.defineProperty(el, 'scrollHeight', { value: 1600, writable: true, configurable: true });
              }
              if (!Object.getOwnPropertyDescriptor(el, 'clientHeight')) {
                Object.defineProperty(el, 'clientHeight', { value: 500, writable: true, configurable: true });
              }
              if (!Object.getOwnPropertyDescriptor(el, 'scrollTop')) {
                Object.defineProperty(el, 'scrollTop', { value: 1100, writable: true, configurable: true });
              }
              el.scrollTo = vi.fn();
            }
            scrollerRef?.(el);
          },
        },
        ReactActual.createElement(
          'div',
          { 'data-testid': 'virtuoso-item-list' },
          data.map((item, i) =>
            ReactActual.createElement(
              ReactActual.Fragment,
              { key: renderedKeys[i] },
              itemContent(firstItemIndex + i, item),
            ),
          ),
        ),
      );
    }),
  };
});

describe('Wave 52-W Web UI lifecycle & settings fixes', () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    audioPlaybackCoordinator.reset();
    resetChatRuntime();

    const cache = new HostLocalCache('wave52-tests');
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
    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: { 'bot-a': null },
      loadingInitialByAgent: { 'bot-a': false },
      openingWindowByAgent: { 'bot-a': false },
      loadingOlderByAgent: { 'bot-a': false },
      unreadDividerEntryIdByAgent: {},
      optimisticByAgent: {},
      userSentSeqByAgent: {},
      openChat: vi.fn().mockResolvedValue(undefined),
    });
    useOutboxStore.setState({ items: [], pendingKeys: new Set() });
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
    globalThis.ResizeObserver = originalResizeObserver;
    audioPlaybackCoordinator.reset();
    resetChatRuntime();
    cleanup();
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
  });

  it('P1-4: AudioPlaybackCoordinator.playNext skips failed/empty off-screen memos to reach the next playable memo and clears activeId when none left', () => {
    const playCalls: string[] = [];
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      playCalls.push(this.getAttribute('src') ?? '');
      Object.defineProperty(this, 'paused', { value: false, configurable: true });
      this.dispatchEvent(new Event('play'));
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      Object.defineProperty(this, 'paused', { value: true, configurable: true });
      this.dispatchEvent(new Event('pause'));
    });

    audioPlaybackCoordinator.setAutoAdvanceEnabled(true);

    // Mount first bubble; items 2..4 are off-screen in the agent playlist
    render(
      <AudioWaveformBubble
        playbackId="bot-a:m1:0"
        agentId="bot-a"
        src="/audio/m1.mp3"
        audioStatus="ready"
        name="m1.mp3"
        voiceMemo
        sortOrder={1}
        lang="en"
      />,
    );

    audioPlaybackCoordinator.updatePlaylist('bot-a', [
      { id: 'bot-a:m1:0', agentId: 'bot-a', src: '/audio/m1.mp3', audioStatus: 'ready', sortOrder: 1 },
      { id: 'bot-a:m2-failed:0', agentId: 'bot-a', src: '', audioStatus: 'failed', sortOrder: 2 },
      { id: 'bot-a:m3-empty:0', agentId: 'bot-a', src: '', audioStatus: 'ready', sortOrder: 3 },
      { id: 'bot-a:m4-ok:0', agentId: 'bot-a', src: '/audio/m4.mp3', audioStatus: 'ready', sortOrder: 4 },
      { id: 'bot-a:m5-failed:0', agentId: 'bot-a', src: '', audioStatus: 'failed', sortOrder: 5 },
    ]);

    fireEvent.click(screen.getByTestId('audio-waveform-play-btn'));
    expect(audioPlaybackCoordinator.getActiveId()).toBe('bot-a:m1:0');

    // m1 ends -> skips m2-failed and m3-empty -> plays off-screen m4-ok
    const m1Audio = document.querySelector('audio')!;
    act(() => {
      Object.defineProperty(m1Audio, 'paused', { value: true, configurable: true });
      m1Audio.dispatchEvent(new Event('ended'));
    });
    expect(playCalls).toEqual(['/audio/m1.mp3', '/audio/m4.mp3']);
    expect(audioPlaybackCoordinator.getActiveId()).toBe('bot-a:m4-ok:0');

    // m4 ends -> only m5-failed remains -> deactivates activeId cleanly instead of stalling
    let advancedAfterM4 = false;
    act(() => {
      advancedAfterM4 = audioPlaybackCoordinator.onPlaybackEnded('bot-a:m4-ok:0');
    });
    expect(advancedAfterM4).toBe(false);
    expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
    expect(playCalls).toEqual(['/audio/m1.mp3', '/audio/m4.mp3']);
  });

  it('P1-4 fallback order: playNext skips mounted failed/empty bubbles in order and clears activeId when none left', () => {
    const playCalls: string[] = [];
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      playCalls.push(this.getAttribute('src') ?? '');
      Object.defineProperty(this, 'paused', { value: false, configurable: true });
      this.dispatchEvent(new Event('play'));
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      Object.defineProperty(this, 'paused', { value: true, configurable: true });
      this.dispatchEvent(new Event('pause'));
    });

    audioPlaybackCoordinator.setAutoAdvanceEnabled(true);
    render(
      <>
        <AudioWaveformBubble playbackId="ord-1" src="/audio/o1.mp3" audioStatus="ready" name="o1.mp3" voiceMemo sortOrder={1} lang="en" />
        <AudioWaveformBubble playbackId="ord-2-fail" src="" audioStatus="failed" name="o2.mp3" voiceMemo sortOrder={2} lang="en" />
        <AudioWaveformBubble playbackId="ord-3-empty" src="" audioStatus="ready" name="o3.mp3" voiceMemo sortOrder={3} lang="en" />
        <AudioWaveformBubble playbackId="ord-4-ok" src="/audio/o4.mp3" audioStatus="ready" name="o4.mp3" voiceMemo sortOrder={4} lang="en" />
      </>,
    );

    const playBtns = screen.getAllByTestId('audio-waveform-play-btn');
    fireEvent.click(playBtns[0]!);
    expect(audioPlaybackCoordinator.getActiveId()).toBe('ord-1');

    let advanced = false;
    act(() => {
      advanced = audioPlaybackCoordinator.playNext('ord-1');
    });
    expect(advanced).toBe(true);
    expect(audioPlaybackCoordinator.getActiveId()).toBe('ord-4-ok');
    expect(playCalls).toEqual(['/audio/o1.mp3', '/audio/o4.mp3']);

    let afterLast = true;
    act(() => {
      afterLast = audioPlaybackCoordinator.playNext('ord-4-ok');
    });
    expect(afterLast).toBe(false);
    expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
  });

  it('P1-5: TranscriptList downward wheel does not suppress ResizeObserver bottom pinning, while upward wheel does', () => {
    const observers: Array<{ cb: ResizeObserverCallback; targets: Element[] }> = [];
    globalThis.ResizeObserver = class MockResizeObserver {
      private cb: ResizeObserverCallback;
      private targets: Element[] = [];
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        observers.push({ cb, targets: this.targets });
      }
      observe(target: Element) {
        this.targets.push(target);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        cb(performance.now());
        return 1;
      });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    const entries: TolerantTranscriptEntry[] = [
      {
        id: 'm1',
        seq: 1,
        kind: 'message',
        role: 'assistant',
        content: 'Streaming message',
        timestampMs: 1_700_000_001_000,
      } as TolerantTranscriptEntry,
    ];
    useChatStore.setState({
      entriesByAgent: { 'bot-a': entries },
      loadingInitialByAgent: { 'bot-a': false },
    });

    render(
      <TranscriptList
        agentId="bot-a"
        agentName="Bot A"
        isRunning
        isGroup={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    const scroller = screen.getByTestId('mock-virtuoso');
    const listEl = screen.getByTestId('virtuoso-item-list');
    const listObserver = observers.find((o) => o.targets.includes(listEl));
    expect(listObserver).toBeTruthy();

    // Downward wheel while pinned at bottom -> streaming growth grows scrollHeight -> must STILL pin to new bottom
    fireEvent.wheel(scroller, { deltaY: 120 });
    Object.defineProperty(scroller, 'scrollHeight', { value: 1850, writable: true, configurable: true });
    act(() => {
      listObserver!.cb([], {} as ResizeObserver);
    });
    expect(scroller.scrollTop).toBe(1350);

    // Upward wheel -> enters free scroll and suppresses ResizeObserver bottom pinning
    Object.defineProperty(scroller, 'scrollTop', { value: 1200, writable: true, configurable: true });
    fireEvent.wheel(scroller, { deltaY: -120 });
    Object.defineProperty(scroller, 'scrollHeight', { value: 2100, writable: true, configurable: true });
    act(() => {
      listObserver!.cb([], {} as ResizeObserver);
    });
    expect(scroller.scrollTop).toBe(1200);
    rafSpy.mockRestore();
  });

  it('P1-6: PluginWorkbenchHub popout uses selectedWbMachineId for coding-workbench and opens about:blank synchronously before ticket resolution', async () => {
    const popoutSpy = vi.fn().mockResolvedValue(true);
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      window: { openWorkbenchPopout: popoutSpy },
    };

    const replaceSpy = vi.fn();
    const fakeWin = { opener: window, location: { href: '', replace: replaceSpy }, close: vi.fn() } as unknown as Window;
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => fakeWin);

    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
      plugins: [
        { id: 'agy-remote', enabled: true },
        { id: 'coding-workbench', enabled: true },
      ],
      workbenchTabs: [
        {
          id: 'agy-remote',
          pluginId: 'agy-remote',
          title: { zh: 'Antigravity 远程', en: 'Antigravity Remote' },
          icon: 'monitor',
          renderMode: 'iframe',
          uiPath: '/plugins/agy-remote/',
        },
        {
          id: 'coding-workbench',
          pluginId: 'coding-workbench',
          title: { zh: '编码工作台', en: 'Coding Workbench' },
          icon: 'terminal',
          renderMode: 'iframe',
          uiPath: '/plugins/coding-workbench/',
        },
      ],
      chatActions: [],
      stageViewers: [],
      detailTabs: [],
      settingsPanels: [],
      connectors: [],
    } as never);
    vi.spyOn(api, 'listAgyMachines').mockResolvedValue([
      { machineId: 'agy-mac', label: 'AgyMac', platform: 'darwin', hubOnline: true, hubPid: 1, hubPort: 5000, runningCount: 0, tailcatLink: null, lanUrl: null, source: 'tunnel', caffeinate: { enabled: false, pid: null, since: null } },
    ]);
    vi.spyOn(api, 'listWorkbenchProxyMachines').mockResolvedValue([
      { machineId: 'wb-mac-2', label: 'WBMac2', hubOnline: true },
    ] as never);

    let resolveTicket!: (v: { ok: boolean; ticket: string; uiUrl: string }) => void;
    vi.spyOn(api, 'issuePluginUiTicket').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveTicket = resolve;
        }),
    );
    const origResolve = api.transport.resolvePluginUiUrl;
    api.transport.resolvePluginUiUrl = vi.fn(async (raw: string) => `http://127.0.0.1:18996${raw}`);

    try {
      useUiStore.getState().openWorkbenchTab('coding-workbench');
      render(<PluginWorkbenchHub />);

      await waitFor(() => expect(screen.getByTestId('workbench-popout-btn')).toBeInTheDocument());
      await waitFor(() => expect(screen.getByTestId('workbench-codex-machine-select')).toBeInTheDocument());

      // Resolve initial iframe ticket first
      act(() => {
        resolveTicket({
          ok: true,
          ticket: 'init-wb-t1',
          uiUrl: '/plugins/coding-workbench/?ticket=init-wb-t1',
        });
      });

      // Popout for coding-workbench must pass selectedWbMachineId ('wb-mac-2'), not agy selectedMachineId ('agy-mac')
      fireEvent.click(screen.getByTestId('workbench-popout-btn'));
      expect(popoutSpy).toHaveBeenCalledWith(
        'coding-workbench',
        expect.objectContaining({ machineId: 'wb-mac-2' }),
      );

      // Re-open workbench and verify synchronous about:blank placeholder on external open
      act(() => {
        useUiStore.getState().openWorkbenchTab('coding-workbench');
      });
      let resolveExtTicket!: (v: { ok: boolean; ticket: string; uiUrl: string }) => void;
      vi.spyOn(api, 'issuePluginUiTicket').mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveExtTicket = resolve;
          }),
      );

      fireEvent.click(screen.getByTestId('workbench-external-btn'));
      // Synchronously opened BEFORE ticket promise resolves, without 'noopener' (which forces window.open to return null)
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(openSpy).toHaveBeenCalledWith('about:blank', '_blank');
      expect(fakeWin.opener).toBeNull();
      expect(replaceSpy).not.toHaveBeenCalled();

      act(() => {
        resolveExtTicket({
          ok: true,
          ticket: 'ext-wb-t2',
          uiUrl: '/plugins/coding-workbench/?ticket=ext-wb-t2',
        });
      });
      await waitFor(() => expect(replaceSpy).toHaveBeenCalledTimes(1));
      const extUrl = replaceSpy.mock.calls[0]?.[0] as string;
      expect(extUrl).toContain('http://127.0.0.1:18996/plugins/coding-workbench/');
      expect(extUrl).toContain('machine=wb-mac-2');
      expect(extUrl).toContain('ticket=ext-wb-t2');

      // Invalid/unsafe resolved URL closes placeholder window instead of leaking about:blank
      const fakeBadWin = { opener: window, location: { href: '', replace: vi.fn() }, close: vi.fn() } as unknown as Window;
      openSpy.mockImplementationOnce(() => fakeBadWin);
      vi.spyOn(api, 'issuePluginUiTicket').mockResolvedValueOnce({
        ok: true,
        ticket: 'bad',
        uiUrl: 'javascript:alert(1)',
      });
      fireEvent.click(screen.getByTestId('workbench-external-btn'));
      await waitFor(() => expect(fakeBadWin.close).toHaveBeenCalledTimes(1));
    } finally {
      api.transport.resolvePluginUiUrl = origResolve;
    }
  });

  it('P1-7: McpBridgeSettingsPanel preserves busyTool === "__all__" during batch install and revokes orphaned token when installClient throws', async () => {
    let resolveFirstInstall!: (v: { clients: unknown[] }) => void;
    let rejectSecondInstall!: (err: Error) => void;
    let installCallCount = 0;

    const installClientSpy = vi.fn().mockImplementation(() => {
      installCallCount += 1;
      if (installCallCount === 1) {
        return new Promise((resolve) => {
          resolveFirstInstall = resolve;
        });
      }
      return new Promise((_, reject) => {
        rejectSecondInstall = reject;
      });
    });

    const initialClients = [
      {
        id: 'cursor',
        name: 'Cursor',
        detected: true,
        installed: false,
        description: { zh: 'Cursor', en: 'Cursor' },
      },
      {
        id: 'claude-code',
        name: 'Claude Code',
        detected: true,
        installed: false,
        description: { zh: 'Claude Code', en: 'Claude Code' },
      },
    ];

    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      mcpBridge: {
        detectClients: vi.fn().mockResolvedValue(initialClients),
        installClient: installClientSpy,
        uninstallClient: vi.fn(),
      },
    };

    vi.spyOn(api, 'getMcpStatus').mockResolvedValue({
      enabled: true,
      endpointUrl: 'http://127.0.0.1:18990/mcp',
      serverName: 'rokbot',
      capabilities: { toolCount: 2, resourceCount: 0, resourceTemplateCount: 0, promptCount: 0 },
      toolDefinitions: [],
      tokensCount: 0,
    } as never);
    const listTokensSpy = vi
      .spyOn(api, 'listMcpTokens')
      .mockResolvedValue([
        {
          id: 'tok-existing',
          name: 'Existing',
          clientKind: 'custom',
          tokenPrefix: 'rok_',
          scopes: ['chat:read'],
          createdAtMs: Date.now(),
          lastUsedAtMs: null,
        } as never,
      ]);
    vi.spyOn(api, 'listMcpHandoffs').mockResolvedValue([]);
    vi.spyOn(api, 'listAcpAgents').mockResolvedValue({ ok: true, canConfigure: true, agents: [] });

    let tokenSeq = 0;
    vi.spyOn(api, 'createMcpToken').mockImplementation(async (opts) => {
      tokenSeq += 1;
      return {
        ok: true,
        token: `secret-${tokenSeq}`,
        endpointUrl: 'http://127.0.0.1:18990/mcp',
        record: {
          id: `tok-${tokenSeq}`,
          name: opts.name,
          clientKind: opts.clientKind ?? 'custom',
          tokenPrefix: 'rok_',
          scopes: opts.scopes ?? [],
          createdAtMs: Date.now(),
        },
      } as never;
    });
    const revokeSpy = vi.spyOn(api, 'revokeMcpToken').mockResolvedValue({ ok: true } as never);

    render(<McpBridgeSettingsPanel />);
    const connectAllBtn = await screen.findByRole('button', { name: /Connect All Detected/i });

    fireEvent.click(connectAllBtn);
    await waitFor(() => expect(installClientSpy).toHaveBeenCalledTimes(1));
    expect(connectAllBtn).toBeDisabled();

    // Resolve first tool -> batch must KEEP busyTool === '__all__' (Connect All + per-tool buttons stay disabled!)
    await act(async () => {
      resolveFirstInstall({
        clients: [
          { ...initialClients[0]!, installed: true },
          initialClients[1]!,
        ],
      });
    });

    await waitFor(() => expect(installClientSpy).toHaveBeenCalledTimes(2));
    expect(connectAllBtn).toBeDisabled();
    for (const btn of screen.getAllByRole('button', { name: /Install|Update/i })) {
      expect(btn).toBeDisabled();
    }

    // Second tool throws -> orphaned token tok-2 MUST be revoked and token list refreshed
    listTokensSpy.mockClear();
    await act(async () => {
      rejectSecondInstall(new Error('Disk write failed'));
    });

    await waitFor(() => expect(revokeSpy).toHaveBeenCalledWith('tok-2'));
    expect(revokeSpy).not.toHaveBeenCalledWith('tok-1');
    expect(listTokensSpy).toHaveBeenCalled();
    await waitFor(() => expect(connectAllBtn).not.toBeDisabled());
  });

  it('Perf-10: UsageSettingsPanel sorts numeric 0 metric ahead of null metric', async () => {
    vi.spyOn(api, 'getUsageReport').mockResolvedValue({
      ok: true,
      canViewAllUsers: false,
      scope: 'self',
      totals: { total: 300, input: 200, output: 100, requests: 2 },
      options: {},
      dimensions: {
        model: [
          {
            key: 'null-latency-model',
            label: 'Null Latency Model',
            total: 200,
            requests: 1,
            avgDurationMs: null,
            share: 0.67,
          },
          {
            key: 'zero-latency-model',
            label: 'Zero Latency Model',
            total: 100,
            requests: 1,
            avgDurationMs: 0,
            share: 0.33,
          },
        ],
        provider: [],
        profile: [],
        kind: [],
        agent: [],
        user: [],
      },
      buckets: [],
      requests: { items: [], total: 0 },
    } as never);

    render(<UsageSettingsPanel />);
    await waitFor(() => expect(screen.getAllByText('Null Latency Model').length).toBeGreaterThan(0));

    // Initially sorted by 'total': Null Latency Model (200) is before Zero Latency Model (100)
    const initialButtons = screen
      .getAllByRole('button')
      .filter((b) => b.textContent === 'Null Latency Model' || b.textContent === 'Zero Latency Model');
    expect(initialButtons.map((b) => b.textContent)).toEqual([
      'Null Latency Model',
      'Zero Latency Model',
    ]);

    // Switch sort to avgDurationMs (Latency): 0 must sort above null (-1)
    fireEvent.click(screen.getByText('Sort: Tokens'));
    fireEvent.click(await screen.findByText('Sort: Latency'));

    await waitFor(() => {
      const sortedButtons = screen
        .getAllByRole('button')
        .filter((b) => b.textContent === 'Null Latency Model' || b.textContent === 'Zero Latency Model');
      expect(sortedButtons.map((b) => b.textContent)).toEqual([
        'Zero Latency Model',
        'Null Latency Model',
      ]);
    });
  });
});
