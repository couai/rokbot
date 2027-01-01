import React from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, HostSseEnvelope, TolerantTranscriptEntry } from '@rokbot/protocol';
import { injectSelectionBridge } from '@/components/canvas/CanvasViewerModal';
import {
  MarkdownContent,
  escapeNonUrlLinkReferenceDefinitions,
  extractThinkingBlocks,
  normalizeStreamingMarkdown,
} from '@/components/chat/MarkdownContent';
import { VoiceCallOverlay } from '@/components/chat/VoiceCallOverlay';
import {
  PluginSlotRenderer,
  applyPluginThemeTokens,
  clearPluginRuntimeCacheForTesting,
  resetAppliedPluginThemeTokensForTesting,
} from '@/components/plugins/PluginSlotRenderer';
import { HostLocalCache } from '@/storage/local-cache';
import { resetChatRuntime, useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { resetWorkspaceForAccountSwitch, useSessionStore } from '@/stores/session-store';
import { startRealtimeSync, stopRealtimeSync } from '@/stores/sse-coordinator';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import type { RokBotDesktopBridge } from '@/transport/desktop-bridge';
import { DesktopTransport } from '@/transport/desktop-transport';
import type { TransportAccount } from '@/transport/transport';

function makeAccount(id: string): TransportAccount {
  return {
    id,
    label: `Account ${id}`,
    gatewayUrl: `http://127.0.0.1:18990`,
    token: `tok-${id}`,
    deviceId: `dev-${id}`,
    user: { id: `u-${id}`, username: id, displayName: id, role: 'admin' },
    pairedAt: 1,
  };
}

function makeAgent(id: string, name = id): AgentSummary {
  return {
    id,
    name,
    title: 'Assistant',
    description: '',
    role: 'assistant',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    lastEntry: null,
    lastMessageId: null,
    lastMessagePreview: null,
    lastMessagePreviewSource: null,
    lastMessageAuthorId: null,
    newestEntryId: null,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAt: 0,
    lastActivityAt: 1000,
    awaitingUserResponse: null,
    notificationsEnabled: false,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    memberIds: [],
  };
}

describe('Wave 54-W security, races & streaming perf', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    clearPluginRuntimeCacheForTesting();
    resetAppliedPluginThemeTokensForTesting();

    const cache = new HostLocalCache('wave54-tests');
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hadSession: true,
      cache,
      hostId: cache.hostId,
      lang: 'en',
      appearance: 'light',
      sessionGeneration: 0,
      activeAccount: makeAccount('acc-1'),
      hostSettings: {
        mainAgentId: 'bot-a',
        pinnedAgentIds: [],
        sidebarSections: [],
        notifications: { isEnabled: false },
      } as never,
      modelSummary: null,
      trays: [],
      refreshHostContext: vi.fn().mockResolvedValue(undefined),
    });
    useRosterStore.setState({
      agents: [makeAgent('bot-a', 'Alpha'), makeAgent('bot-b', 'Beta')],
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
      voiceCallAgentId: null,
      voiceCallPhase: 'idle',
      toasts: [],
    });
    resetChatRuntime();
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
  });

  afterEach(() => {
    stopRealtimeSync();
    clearPluginRuntimeCacheForTesting();
    resetAppliedPluginThemeTokensForTesting();
    cleanup();
    vi.useRealTimers();
  });

  it('P1: DesktopTransport.subscribeEvents guards onAuthInvalid against string, null, and cross-account payloads', async () => {
    let capturedAuthCb: ((info: unknown) => void) | null = null;
    const bridge = {
      accounts: {
        active: vi.fn().mockResolvedValue({
          id: 'acc-active',
          label: 'Active',
          gatewayUrl: 'http://127.0.0.1:18990',
          user: { id: 'u1', username: 'u1', displayName: 'U1', role: 'admin' },
          pairedAt: 1,
        }),
        list: vi.fn().mockResolvedValue([]),
        pair: vi.fn(),
        switchTo: vi.fn(),
        remove: vi.fn(),
      },
      host: {
        onConnection: vi.fn(() => () => {}),
        events: vi.fn(() => () => {}),
        onAuthInvalid: vi.fn((cb: (info: unknown) => void) => {
          capturedAuthCb = cb;
          return () => {};
        }),
        request: vi.fn(),
        rpc: vi.fn(),
        assetUrl: vi.fn((p: string) => p),
      },
    } as unknown as RokBotDesktopBridge;

    const transport = new DesktopTransport(bridge);
    await transport.init();

    const onAuthError = vi.fn();
    const unsub = transport.subscribeEvents({
      onEvent: () => {},
      onAuthError,
    });

    expect(capturedAuthCb).not.toBeNull();

    // Null / string / missing-status payloads must never throw and default to 401
    capturedAuthCb!(null);
    capturedAuthCb!(undefined);
    capturedAuthCb!('acc-active');
    capturedAuthCb!({ accountId: 'acc-active', status: 403 });
    capturedAuthCb!({ status: 0 });
    expect(onAuthError.mock.calls.map((c) => c[0])).toEqual([401, 401, 401, 403, 401]);

    // Stale account invalidation must be ignored once active account is known
    onAuthError.mockClear();
    capturedAuthCb!('acc-other');
    capturedAuthCb!({ accountId: 'acc-other', status: 401 });
    expect(onAuthError).not.toHaveBeenCalled();

    unsub();
  });

  it('P1: applyPluginThemeTokens validates CSS custom properties and rejects unsafe CSS values', () => {
    applyPluginThemeTokens({
      '--rok-blue-accent': '#0EA5E9',
      '--bad;color': '#111111',
      background: 'red',
      '--inject-semi': '#fff; background: red',
      '--inject-brace': 'red } body { display: none',
      '--inject-url-lower': 'url(https://evil.example/a.png)',
      '--inject-url-upper': 'URL("https://evil.example/b.png")',
    });

    const style = document.documentElement.style;
    expect(style.getPropertyValue('--rok-blue-accent')).toBe('#0EA5E9');
    expect(style.getPropertyValue('--bad;color')).toBe('');
    expect(style.getPropertyValue('background')).toBe('');
    expect(style.getPropertyValue('--inject-semi')).toBe('');
    expect(style.getPropertyValue('--inject-brace')).toBe('');
    expect(style.getPropertyValue('--inject-url-lower')).toBe('');
    expect(style.getPropertyValue('--inject-url-upper')).toBe('');

    // accentHex fallback must also pass value validation
    applyPluginThemeTokens({ accentHex: 'url(https://evil.example/c.png)' });
    expect(style.getPropertyValue('--rok-blue-accent')).toBe('');

    applyPluginThemeTokens({ accentHex: '#2563EB' });
    expect(style.getPropertyValue('--rok-blue-accent')).toBe('#2563EB');
  });

  it('P1: PluginSlotRenderer discards late themeTokens and cache writes after account or agent switch', async () => {
    let resolveAcc1!: (val: unknown) => void;
    let resolveAcc2!: (val: unknown) => void;

    const runtimeSpy = vi
      .spyOn(api, 'getPluginRuntime')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAcc1 = resolve;
          }) as never,
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAcc2 = resolve;
          }) as never,
      );

    render(<PluginSlotRenderer slot="chat.banner" agentId="bot-a" />);
    await waitFor(() => expect(runtimeSpy).toHaveBeenCalledTimes(1));

    // Switch account before acc-1's runtime fetch resolves
    act(() => {
      useSessionStore.setState({ activeAccount: makeAccount('acc-2') });
    });
    await waitFor(() => expect(runtimeSpy).toHaveBeenCalledTimes(2));

    // acc-1 resolves late with a custom accent color -> must be discarded
    await act(async () => {
      resolveAcc1({
        ok: true,
        themeTokens: { '--rok-blue-accent': '#EF4444' },
        slots: { 'chat.banner': [] },
        plugins: [],
      });
      await Promise.resolve();
    });
    expect(document.documentElement.style.getPropertyValue('--rok-blue-accent')).toBe('');

    // acc-2 resolves while active, but first test agent-switch race on acc-2:
    act(() => {
      useRosterStore.setState({ selectedAgentId: 'bot-b' });
    });
    await act(async () => {
      resolveAcc2({
        ok: true,
        themeTokens: { '--rok-blue-accent': '#10B981' },
        slots: { 'chat.banner': [] },
        plugins: [],
      });
      await Promise.resolve();
    });
    // agentId was 'bot-a' while selectedAgentId switched to 'bot-b' -> discarded!
    expect(document.documentElement.style.getPropertyValue('--rok-blue-accent')).toBe('');

    // Switching back to acc-1 (with bot-a active again) must NOT resurrect any poisoned cache entry for acc-1
    runtimeSpy.mockResolvedValueOnce({
      ok: true,
      themeTokens: { '--rok-blue-accent': '#3B82F6' },
      slots: { 'chat.banner': [] },
      plugins: [],
    } as never);
    act(() => {
      useRosterStore.setState({ selectedAgentId: 'bot-a' });
      useSessionStore.setState({ activeAccount: makeAccount('acc-1') });
    });
    await waitFor(() => expect(runtimeSpy).toHaveBeenCalledTimes(3));
    await waitFor(() =>
      expect(document.documentElement.style.getPropertyValue('--rok-blue-accent')).toBe('#3B82F6'),
    );

    // Switching away from acc-1 immediately clears acc-1's applied theme tokens
    act(() => {
      useSessionStore.setState({ activeAccount: makeAccount('acc-3') });
    });
    expect(document.documentElement.style.getPropertyValue('--rok-blue-accent')).toBe('');
  });

  it('P1: VoiceCallOverlay disconnects both micSourceRef and micAnalyserRef inside cleanupMicNodes', async () => {
    const origWs = globalThis.WebSocket;
    const origAudioCtx = window.AudioContext;
    const origMediaDevices = navigator.mediaDevices;

    const micSourceDisconnect = vi.fn();
    const micAnalyserDisconnect = vi.fn();
    const procDisconnect = vi.fn();
    const silentGainDisconnect = vi.fn();
    const trackStop = vi.fn();

    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      constructor() {
        queueMicrotask(() => {
          this.onopen?.();
        });
      }
    }

    class MockAudioCtx {
      sampleRate = 24000;
      state = 'running';
      currentTime = 0;
      destination = {};
      close = vi.fn().mockResolvedValue(undefined);
      createMediaStreamSource = vi.fn(() => ({
        connect: vi.fn(),
        disconnect: micSourceDisconnect,
      }));
      createAnalyser = vi.fn(() => ({
        fftSize: 256,
        frequencyBinCount: 128,
        connect: vi.fn(),
        disconnect: micAnalyserDisconnect,
        getByteTimeDomainData: vi.fn((arr: Uint8Array) => arr.fill(128)),
      }));
      createScriptProcessor = vi.fn(() => ({
        onaudioprocess: null,
        connect: vi.fn(),
        disconnect: procDisconnect,
      }));
      createGain = vi.fn(() => ({
        gain: { value: 0 },
        connect: vi.fn(),
        disconnect: silentGainDisconnect,
      }));
      createBuffer = vi.fn((_ch: number, len: number) => ({
        duration: len / 24000,
        copyToChannel: vi.fn(),
      }));
      createBufferSource = vi.fn(() => ({
        buffer: null,
        onended: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
      }));
    }

    (globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWebSocket;
    window.AudioContext = MockAudioCtx as unknown as typeof AudioContext;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ stop: trackStop }],
          getAudioTracks: () => [{ enabled: true, stop: trackStop }],
        }),
        enumerateDevices: vi.fn().mockResolvedValue([]),
      },
    });

    vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({
      voices: [],
      defaults: { voiceId: '', speed: 1 },
    });
    vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
      callId: 'call-mic-leak',
      websocketUrl: 'ws://127.0.0.1/voice',
      clientSecret: 'sec-mic',
      model: 'realtime',
      expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
    } as never);

    useUiStore.setState({
      voiceCallAgentId: 'bot-a',
      voiceCallPhase: 'live',
      voiceCallElapsedSec: 0,
      voiceCallMinimized: false,
    });

    try {
      const { unmount } = render(<VoiceCallOverlay />);
      await waitFor(() => expect(micSourceDisconnect).not.toHaveBeenCalled());
      await waitFor(() => {
        expect(trackStop).not.toHaveBeenCalled();
        // Wait until ScriptProcessor was connected (meaning micSource + micAnalyser were created)
        expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalled();
      });
      await new Promise((r) => setTimeout(r, 40));

      unmount();
      expect(micSourceDisconnect).toHaveBeenCalledTimes(1);
      expect(micAnalyserDisconnect).toHaveBeenCalledTimes(1);
      expect(trackStop).toHaveBeenCalled();
    } finally {
      globalThis.WebSocket = origWs;
      window.AudioContext = origAudioCtx;
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: origMediaDevices,
      });
    }
  });

  it('P1: session-store resets inFlightModelSummary on account switch and ignores stale loadModelSummary', async () => {
    let resolveAcc1!: (v: unknown) => void;
    let resolveAcc2!: (v: unknown) => void;

    const summarySpy = vi
      .spyOn(api, 'getModelSummary')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAcc1 = resolve;
          }) as never,
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAcc2 = resolve;
          }) as never,
      );

    const p1 = useSessionStore.getState().loadModelSummary();
    expect(summarySpy).toHaveBeenCalledTimes(1);

    // Switch account & reset workspace before acc-1 resolves
    useSessionStore.setState({ activeAccount: makeAccount('acc-2') });
    resetWorkspaceForAccountSwitch({ restartSse: false, loadFresh: false });

    // Because inFlightModelSummary was reset, acc-2 starts a fresh request rather than sharing acc-1's promise
    const p2 = useSessionStore.getState().loadModelSummary();
    expect(summarySpy).toHaveBeenCalledTimes(2);

    // acc-1 resolves late -> must NOT overwrite modelSummary
    resolveAcc1({
      ok: true,
      profiles: [{ id: 'stale-acc1', label: 'Stale', provider: 'openai', model: 'gpt-4o' }],
    });
    expect(await p1).toBeNull();
    expect(useSessionStore.getState().modelSummary).toBeNull();

    // acc-2 resolves -> commits cleanly
    resolveAcc2({
      ok: true,
      profiles: [{ id: 'fresh-acc2', label: 'Fresh', provider: 'openai', model: 'gpt-5' }],
    });
    const res2 = await p2;
    expect(res2?.profiles?.[0]?.id).toBe('fresh-acc2');
    expect(useSessionStore.getState().modelSummary?.profiles?.[0]?.id).toBe('fresh-acc2');
  });

  it('P1: sse-coordinator skips committing stale getHostSettings and getTrays after account switch', async () => {
    let capturedOnEvent: ((env: HostSseEnvelope) => void) | null = null;
    const origSubscribe = api.transport.subscribeEvents;
    api.transport.subscribeEvents = vi.fn((handlers) => {
      capturedOnEvent = handlers.onEvent;
      return () => {};
    });

    let resolveHostSettings!: (v: unknown) => void;
    let resolveTrays!: (v: unknown) => void;
    vi.spyOn(api, 'getHostSettings').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveHostSettings = resolve;
        }) as never,
    );
    vi.spyOn(api, 'getTrays').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveTrays = resolve;
        }) as never,
    );

    try {
      startRealtimeSync();
      expect(capturedOnEvent).not.toBeNull();

      capturedOnEvent!({
        channel: 'host-settings',
        payload: { fields: ['updates'] },
      } as HostSseEnvelope);
      capturedOnEvent!({
        channel: 'tray',
        payload: {},
      } as HostSseEnvelope);

      // Switch account before async fetches resolve
      useSessionStore.setState({
        activeAccount: makeAccount('acc-2'),
        hostSettings: {
          mainAgentId: 'bot-b',
          pinnedAgentIds: ['bot-b'],
          sidebarSections: [],
          notifications: { isEnabled: false },
        } as never,
        trays: [],
      });

      resolveHostSettings({
        mainAgentId: 'bot-stale-acc1',
        pinnedAgentIds: ['bot-stale-acc1'],
        sidebarSections: [],
        notifications: { isEnabled: true },
      });
      resolveTrays([{ id: 'tray-stale', title: 'Stale Tray' }]);
      await Promise.resolve();
      await Promise.resolve();

      expect(useSessionStore.getState().hostSettings.mainAgentId).toBe('bot-b');
      expect(useSessionStore.getState().trays).toEqual([]);
    } finally {
      stopRealtimeSync();
      api.transport.subscribeEvents = origSubscribe;
    }
  });

  it('P1: chat-store guards deferred getAgentDraft against account/generation switch and bumps transcriptMutationSeq in applyTranscriptSnapshot', async () => {
    vi.spyOn(api, 'openAgentWindowed').mockResolvedValue({
      entries: [],
      nextBeforeSeq: null,
    } as never);
    let resolveDraft!: (v: unknown) => void;
    const draftSpy = vi.spyOn(api, 'getAgentDraft').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDraft = resolve;
        }) as never,
    );

    await useChatStore.getState().openChat('bot-a');
    await new Promise((r) => setTimeout(r, 150));
    expect(draftSpy).toHaveBeenCalledWith('bot-a');

    // Switch account & reset chat runtime while getAgentDraft is in flight
    useSessionStore.setState({ activeAccount: makeAccount('acc-2') });
    resetChatRuntime();

    resolveDraft({ text: 'stale draft from acc-1', updatedAtMs: 999 });
    await Promise.resolve();
    await Promise.resolve();
    expect(useChatStore.getState().draftByAgent['bot-a']).toBeUndefined();

    // Now test applyTranscriptSnapshot bumping transcriptMutationSeq vs stale refreshTail
    let resolveRefresh!: (v: unknown) => void;
    vi.spyOn(api, 'getAgentTranscriptWindow').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }) as never,
    );

    const refreshPromise = useChatStore.getState().refreshTail('bot-a');

    // Meanwhile SSE delivers an authoritative snapshot adding m2 and removing m1
    const m2 = {
      id: 'm2',
      kind: 'agent-message',
      seq: 2,
      timestampMs: 2000,
      content: 'snapshot message',
    } as unknown as TolerantTranscriptEntry;
    useChatStore.getState().applyTranscriptSnapshot('bot-a', [m2]);

    // Stale refreshTail resolves with older [m1] -> m2 must NOT be dropped
    resolveRefresh({
      entries: [
        {
          id: 'm1',
          kind: 'user-message',
          seq: 1,
          timestampMs: 1000,
          content: 'older message',
        },
      ],
      nextBeforeSeq: null,
    });
    await refreshPromise;

    const ids = (useChatStore.getState().entriesByAgent['bot-a'] ?? []).map((e) => e.id);
    expect(ids).toContain('m2');
  });

  it('P1: CanvasViewerModal.injectSelectionBridge targets the LAST </body> tag so JS strings containing </body> are untouched', () => {
    const html =
      '<html><body><script>const tpl = "<div></body></div>";</script><main>Hello</main></body></html>';
    const injected = injectSelectionBridge(html);

    expect(injected).toContain('const tpl = "<div></body></div>";');
    expect(injected.indexOf('rokbot-canvas-selection')).toBeGreaterThan(
      injected.indexOf('<main>Hello</main>'),
    );
    expect(injected.endsWith('</body></html>')).toBe(true);

    const upperHtml = '<HTML><BODY><p>Hi</p></BODY></HTML>';
    const upperInjected = injectSelectionBridge(upperHtml);
    expect(upperInjected).toContain('rokbot-canvas-selection');
    expect(upperInjected.endsWith('</BODY></HTML>')).toBe(true);

    const fragment = '<div>No body tag</div>';
    expect(injectSelectionBridge(fragment).endsWith('</script>')).toBe(true);
  });

  it('P2: MarkdownContent streams large multi-block markdown incrementally without O(N^2) blowup and preserves thinking/fence/ref-def semantics', () => {
    const chunkPara = (i: number) =>
      `Paragraph ${i}: The quick brown fox jumps over the lazy dog with **bold** and \`inline_${i}\` tokens.`;
    const blocks: string[] = [
      '<think>internal reasoning that must stay hidden\n\nmore hidden thoughts</think>',
      ...Array.from({ length: 40 }, (_, i) =>
        i === 6
          ? '```ts\nconst code = "fence_value";\n```'
          : i === 12
            ? '[Voice note]: [轻快]测试非链接引用'
            : chunkPara(i),
      ),
    ];
    const full = blocks.join('\n\n');
    expect(full.length).toBeGreaterThan(3500);

    // Simulate incremental token streaming in 64-char steps
    const { container, rerender } = render(<MarkdownContent content="" streaming={true} />);
    const startMs = performance.now();
    let firstFinalizedParaNode: Element | null = null;
    for (let len = 64; len <= full.length; len += 64) {
      rerender(<MarkdownContent content={full.slice(0, len)} streaming={true} />);
      if (len >= 1600 && !firstFinalizedParaNode) {
        firstFinalizedParaNode = container.querySelector('p');
      }
    }
    rerender(<MarkdownContent content={full} streaming={true} />);
    const elapsedMs = performance.now() - startMs;

    expect(firstFinalizedParaNode).not.toBeNull();
    expect(container.querySelector('p')).toBe(firstFinalizedParaNode);
    expect(container.textContent).not.toContain('internal reasoning');
    expect(container.textContent).toContain('Paragraph 0:');
    expect(container.textContent).toContain('Paragraph 39:');
    expect(container.textContent).toContain('const code = "fence_value";');
    expect(container.textContent).toContain('[Voice note]: [轻快]测试非链接引用');
    expect(elapsedMs).toBeLessThan(5000);

    // Finalize stream -> single clean render
    rerender(<MarkdownContent content={full} streaming={false} />);
    expect(container.textContent).not.toContain('internal reasoning');
    expect(container.textContent).toContain('Paragraph 39:');

    // Direct helper invariants
    expect(extractThinkingBlocks('<think>abc</think>\n\nhello', true).body).toBe('hello');
    expect(normalizeStreamingMarkdown('```js\nlet x = 1', true)).toBe('```js\nlet x = 1\n```');
    expect(escapeNonUrlLinkReferenceDefinitions('[Tag]: [Note] body')).toBe(
      '\\[Tag\\]: [Note] body',
    );
  });
});
