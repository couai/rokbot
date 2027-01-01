import React, { useContext } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { CloudComputerModal } from '@/components/computer/CloudComputerModal';
import { VoiceCallOverlay } from '@/components/chat/VoiceCallOverlay';
import { AvatarPhotoCropperModal } from '@/components/detail/AvatarPhotoCropperModal';
import { BotActivityRow } from '@/components/chat/BotActivityRow';
import { ActivityRowContext, TranscriptList } from '@/components/chat/TranscriptList';
import { audioPlaybackCoordinator } from '@/components/chat/AudioWaveformBubble';
import * as TranscriptEntryCardMod from '@/components/chat/TranscriptEntryCard';
import { HostLocalCache } from '@/storage/local-cache';
import { resetChatRuntime, useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

const observedActivityRowProps: unknown[] = [];
const voiceMemoExtractCallArgs: Array<ReadonlyArray<unknown>> = [];

vi.mock('react-virtuoso', () => {
  const ReactActual = require('react');
  const ContextProbe = ReactActual.memo(() => {
    const val = useContext(ActivityRowContext);
    observedActivityRowProps.push(val);
    return null;
  });
  return {
    Virtuoso: ReactActual.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
      ReactActual.useImperativeHandle(ref, () => ({
        scrollToIndex: vi.fn(),
      }));
      const scrollerRef = props.scrollerRef as ((el: HTMLElement | null) => void) | undefined;
      const scrollerRefLatest = ReactActual.useRef(scrollerRef);
      scrollerRefLatest.current = scrollerRef;
      const stableDivRef = ReactActual.useCallback((el: HTMLDivElement | null) => {
        if (el && !el.dataset.mockInitialized) {
          el.dataset.mockInitialized = '1';
          Object.defineProperty(el, 'scrollHeight', { value: 1500, writable: true, configurable: true });
          Object.defineProperty(el, 'clientHeight', { value: 500, writable: true, configurable: true });
          el.scrollTo = vi.fn();
        }
        scrollerRefLatest.current?.(el);
      }, []);
      const data = (props.data as unknown[]) ?? [];
      const itemContent = props.itemContent as (idx: number, item: unknown) => React.ReactNode;
      const firstItemIndex = (props.firstItemIndex as number) ?? 0;
      const computeItemKey = props.computeItemKey as
        | ((idx: number, item: unknown) => string)
        | undefined;
      return ReactActual.createElement(
        'div',
        { 'data-testid': 'mock-virtuoso', ref: stableDivRef },
        ReactActual.createElement(ContextProbe, null),
        ReactActual.createElement(
          'div',
          { 'data-testid': 'virtuoso-item-list' },
          data.map((item, i) =>
            ReactActual.createElement(
              ReactActual.Fragment,
              { key: computeItemKey ? computeItemKey(firstItemIndex + i, item) : i },
              itemContent(firstItemIndex + i, item),
            ),
          ),
        ),
      );
    }),
  };
});

vi.mock('@/components/chat/TranscriptEntryCard', async () => {
  const actual = await vi.importActual<typeof import('@/components/chat/TranscriptEntryCard')>(
    '@/components/chat/TranscriptEntryCard',
  );
  return {
    ...actual,
    extractVoiceMemoPlaylistItems: (
      agentId: string,
      rows: ReadonlyArray<TranscriptEntryCardMod.RenderRowItem>,
    ) => {
      voiceMemoExtractCallArgs.push(rows);
      return actual.extractVoiceMemoPlaylistItems(agentId, rows);
    },
  };
});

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

describe('Wave 60 Web UI security hardening & perf fixes', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    observedActivityRowProps.length = 0;
    voiceMemoExtractCallArgs.length = 0;
    const cache = new HostLocalCache('wave60-tests');
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hadSession: true,
      cache,
      hostId: cache.hostId,
      lang: 'en',
      appearance: 'light',
      connectionState: 'open',
      hostSettings: {
        pinnedAgentIds: [],
        sidebarSections: [],
        streamingReplies: true,
      } as never,
    });
    useRosterStore.setState({
      agents: [makeAgent('bot-w60', 'Wave60Bot')],
      selectedAgentId: 'bot-w60',
    });
    useUiStore.setState({
      computerModal: null,
      foreverBoxRevisionByAgent: {},
      toasts: [],
      voiceCallAgentId: null,
      voiceCallPhase: 'idle',
      streamingReplies: true,
      composerSuggestionsVisible: false,
      cuaStatus: null,
      cuaIndicatorEnabled: true,
      pendingJumpEntryId: null,
    });
    resetChatRuntime();
    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: {},
      loadingInitialByAgent: { 'bot-w60': false },
      loadingOlderByAgent: { 'bot-w60': false },
      unreadDividerEntryIdByAgent: {},
      optimisticByAgent: {},
      userSentSeqByAgent: {},
      draftByAgent: {},
      multiSelectMode: false,
      selectedEntryIds: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  describe('1. P1 #6: CloudComputerModal exact targetOrigin on postMessage', () => {
    it('uses derived origin from stageVncSrc, never "*", and rejects foreign event.origin', async () => {
      vi.spyOn(api, 'getComputers').mockResolvedValue({ available: true, computers: [] });
      vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
        agentId: 'bot-w60',
        state: 'running',
        vncUrl: '/vnc/desktop/vnc.html?ticket=t-w60',
      });
      const origResolve = api.transport.resolveVncUrl;
      api.transport.resolveVncUrl = vi.fn(async (p: string) => `http://127.0.0.1:18990${p}`);
      const readTextMock = vi.fn().mockResolvedValue('secret-clipboard-token');
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { readText: readTextMock, writeText: vi.fn().mockResolvedValue(undefined) },
      });

      try {
        useUiStore.getState().openComputerModal('bot-w60', { initialInteractive: false });
        render(<CloudComputerModal />);

        const iframe = (await screen.findByTestId('novnc-iframe')) as HTMLIFrameElement;
        const postMessageMock = vi.fn();
        const fakeWin = { postMessage: postMessageMock };
        Object.defineProperty(iframe, 'contentWindow', {
          configurable: true,
          value: fakeWin,
        });

        // Foreign origin must be ignored even if event.source === iframe.contentWindow
        act(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              origin: 'https://evil.example',
              source: fakeWin as unknown as Window,
              data: { rokbotVnc: 1, phase: 'connected', connected: true },
            }),
          );
        });
        expect(screen.getByTestId('computer-connecting-overlay')).toBeInTheDocument();
        expect(postMessageMock).not.toHaveBeenCalled();

        // Matching origin completes handshake and sends clipboard only to exact origin
        act(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              origin: 'http://127.0.0.1:18990',
              source: fakeWin as unknown as Window,
              data: { rokbotVnc: 1, phase: 'connected', connected: true, viewOnly: true },
            }),
          );
        });

        await waitFor(() => {
          expect(postMessageMock).toHaveBeenCalledWith(
            { rokbotVncCmd: 'sendClipboard', text: 'secret-clipboard-token' },
            'http://127.0.0.1:18990',
          );
        });
        for (const call of postMessageMock.mock.calls) {
          expect(call[1]).toBe('http://127.0.0.1:18990');
          expect(call[1]).not.toBe('*');
        }
      } finally {
        api.transport.resolveVncUrl = origResolve;
      }
    });

    it('never posts sensitive clipboard data to "*" when origin is opaque "null", falling back only to verified non-null handshake origin', async () => {
      vi.spyOn(api, 'getComputers').mockResolvedValue({ available: true, computers: [] });
      vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({
        agentId: 'bot-w60',
        state: 'running',
        vncUrl: 'data:text/html,opaque-vnc',
      });
      const origResolve = api.transport.resolveVncUrl;
      api.transport.resolveVncUrl = vi.fn(async (p: string) => p);
      const readTextMock = vi.fn().mockResolvedValue('top-secret-paste');
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { readText: readTextMock, writeText: vi.fn().mockResolvedValue(undefined) },
      });

      try {
        useUiStore.getState().openComputerModal('bot-w60', { initialInteractive: true });
        render(<CloudComputerModal />);

        const iframe = (await screen.findByTestId('novnc-iframe')) as HTMLIFrameElement;
        const postMessageMock = vi.fn();
        const fakeWin = { postMessage: postMessageMock };
        Object.defineProperty(iframe, 'contentWindow', {
          configurable: true,
          value: fakeWin,
        });

        // Trigger onLoad while origin is still unresolved/opaque -> must NOT postMessage to '*'
        fireEvent.load(iframe);
        expect(postMessageMock).not.toHaveBeenCalled();

        // Handshake with opaque 'null' origin -> must NOT post clipboard to '*'
        act(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              origin: 'null',
              source: fakeWin as unknown as Window,
              data: { rokbotVnc: 1, phase: 'connected', connected: true },
            }),
          );
        });
        await Promise.resolve();
        expect(postMessageMock).not.toHaveBeenCalled();

        // Handshake with verified concrete origin captures it as fallback targetOrigin
        act(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              origin: 'https://vnc-fallback.rokbot.example',
              source: fakeWin as unknown as Window,
              data: { rokbotVnc: 1, phase: 'connected', connected: true },
            }),
          );
        });
        act(() => {
          window.dispatchEvent(new Event('focus'));
        });

        await waitFor(() => {
          expect(postMessageMock).toHaveBeenCalledWith(
            { rokbotVncCmd: 'sendClipboard', text: 'top-secret-paste' },
            'https://vnc-fallback.rokbot.example',
          );
        });
        for (const call of postMessageMock.mock.calls) {
          expect(call[1]).toBe('https://vnc-fallback.rokbot.example');
        }
      } finally {
        api.transport.resolveVncUrl = origResolve;
      }
    });
  });

  describe('2. P2 #7: VoiceCallOverlay disconnects speakerAnalyserRef on reconnect & unmount', () => {
    it('calls speakerAnalyser.disconnect() in cleanupAttemptResources (reconnect) and on unmount', async () => {
      const origWs = globalThis.WebSocket;
      const origAudioCtx = window.AudioContext;
      const origMediaDevices = navigator.mediaDevices;

      const speakerDisconnects: ReturnType<typeof vi.fn>[] = [];
      const wsInstances: Array<{
        readyState: number;
        onopen: (() => void) | null;
        onmessage: ((ev: { data: string }) => void) | null;
        onerror: (() => void) | null;
        onclose: ((ev: { code: number; reason: string }) => void) | null;
        close: ReturnType<typeof vi.fn>;
      }> = [];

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
          wsInstances.push(this);
          queueMicrotask(() => {
            this.onopen?.();
          });
        }
      }

      const sharedDest = { kind: 'destination' };
      class MockAudioCtx {
        sampleRate = 24000;
        state = 'running';
        currentTime = 0;
        destination = sharedDest;
        close = vi.fn().mockResolvedValue(undefined);
        createMediaStreamSource = vi.fn(() => ({
          connect: vi.fn(),
          disconnect: vi.fn(),
        }));
        createAnalyser = vi.fn(() => {
          const disconnectFn = vi.fn();
          const node = {
            fftSize: 256,
            frequencyBinCount: 128,
            connect: vi.fn((dest: unknown) => {
              if (dest === sharedDest) {
                speakerDisconnects.push(disconnectFn);
              }
            }),
            disconnect: disconnectFn,
            getByteTimeDomainData: vi.fn((arr: Uint8Array) => arr.fill(128)),
          };
          return node;
        });
        createScriptProcessor = vi.fn(() => ({
          onaudioprocess: null,
          connect: vi.fn(),
          disconnect: vi.fn(),
        }));
        createGain = vi.fn(() => ({
          gain: { value: 0 },
          connect: vi.fn(),
          disconnect: vi.fn(),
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
            getTracks: () => [{ stop: vi.fn() }],
            getAudioTracks: () => [{ enabled: true, stop: vi.fn() }],
          }),
          enumerateDevices: vi.fn().mockResolvedValue([]),
        },
      });

      vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({
        voices: [],
        defaults: { voiceId: '', speed: 1 },
      });
      vi.spyOn(api, 'createVoiceSession').mockResolvedValue({
        callId: 'call-spk-analyser',
        websocketUrl: 'ws://127.0.0.1/voice',
        clientSecret: 'sec-spk',
        model: 'realtime',
        expiresAtUnixSeconds: Math.floor(Date.now() / 1000) + 60,
      } as never);

      useUiStore.setState({
        voiceCallAgentId: 'bot-w60',
        voiceCallPhase: 'live',
        voiceCallElapsedSec: 0,
        voiceCallMinimized: false,
      });

      try {
        const { unmount } = render(<VoiceCallOverlay />);
        await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(1));
        const ws1 = wsInstances[0]!;
        await waitFor(() => expect(ws1.onmessage).toBeTypeOf('function'));

        // Deliver an audio delta so ensureSpeakerAnalyser connects speakerAnalyserRef to ctx.destination
        act(() => {
          ws1.onmessage?.({
            data: JSON.stringify({
              type: 'response.audio.delta',
              response_id: 'resp-1',
              delta: btoa('\x01\x00\x02\x00'),
            }),
          });
        });

        await waitFor(() => expect(speakerDisconnects.length).toBe(1));
        expect(speakerDisconnects[0]).not.toHaveBeenCalled();

        // Trigger abnormal close -> scheduleReconnect -> cleanupAttemptResources
        act(() => {
          ws1.onclose?.({ code: 1006, reason: 'network drop' });
        });
        expect(speakerDisconnects[0]).toHaveBeenCalledTimes(1);

        // Wait for reconnect attempt, deliver another audio delta, then unmount
        await waitFor(() => expect(wsInstances.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
        const ws2 = wsInstances[1]!;
        await waitFor(() => expect(ws2.onmessage).toBeTypeOf('function'));
        act(() => {
          ws2.onmessage?.({
            data: JSON.stringify({
              type: 'response.audio.delta',
              response_id: 'resp-2',
              delta: btoa('\x03\x00\x04\x00'),
            }),
          });
        });
        await waitFor(() => expect(speakerDisconnects.length).toBe(2));
        expect(speakerDisconnects[1]).not.toHaveBeenCalled();

        unmount();
        expect(speakerDisconnects[1]).toHaveBeenCalledTimes(1);
      } finally {
        globalThis.WebSocket = origWs;
        window.AudioContext = origAudioCtx;
        Object.defineProperty(navigator, 'mediaDevices', {
          configurable: true,
          value: origMediaDevices,
        });
      }
    });
  });

  describe('3. P2 #8: AvatarPhotoCropperModal abort/unmount guard on remote fallback fetch', () => {
    it('passes AbortSignal to fetch, aborts on unmount, and revokes any late object URL', async () => {
      let capturedSignal: AbortSignal | undefined;
      let resolveFetch!: (val: { ok: boolean; blob: () => Promise<Blob> }) => void;
      const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<{ ok: boolean; blob: () => Promise<Blob> }>((resolve) => {
          resolveFetch = resolve;
        });
      });
      vi.stubGlobal('fetch', fetchMock);

      const createObjUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:late-avatar');
      const revokeObjUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const { unmount } = render(
        <AvatarPhotoCropperModal
          open
          file={null}
          initialSrc="https://cdn.example.com/unmounted.png"
          lang="en"
          onClose={vi.fn()}
          onSave={vi.fn()}
        />,
      );

      const img = screen.getByTestId('avatar-cropper-image');
      fireEvent.error(img);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(false);

      // Unmount while fetch is still in flight
      unmount();
      expect(capturedSignal?.aborted).toBe(true);

      // Even if a non-aborting mock fetch resolves later, object URL must be immediately revoked
      await act(async () => {
        resolveFetch({
          ok: true,
          blob: async () => new Blob(['png'], { type: 'image/png' }),
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(createObjUrlSpy).toHaveBeenCalledTimes(1);
      expect(revokeObjUrlSpy).toHaveBeenCalledWith('blob:late-avatar');
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('aborts in-flight fetch and revokes late blob URL when initialSrc is superseded or modal closes', async () => {
      const signals: AbortSignal[] = [];
      const resolvers: Array<(val: { ok: boolean; blob: () => Promise<Blob> }) => void> = [];
      const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise<{ ok: boolean; blob: () => Promise<Blob> }>((resolve) => {
          resolvers.push(resolve);
        });
      });
      vi.stubGlobal('fetch', fetchMock);

      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:superseded-avatar');
      const revokeObjUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

      const { rerender } = render(
        <AvatarPhotoCropperModal
          open
          file={null}
          initialSrc="https://cdn.example.com/first.png"
          lang="en"
          onClose={vi.fn()}
          onSave={vi.fn()}
        />,
      );

      fireEvent.error(screen.getByTestId('avatar-cropper-image'));
      expect(signals[0]?.aborted).toBe(false);

      // Supersede initialSrc before first fetch completes
      rerender(
        <AvatarPhotoCropperModal
          open
          file={null}
          initialSrc="https://cdn.example.com/second.png"
          lang="en"
          onClose={vi.fn()}
          onSave={vi.fn()}
        />,
      );
      expect(signals[0]?.aborted).toBe(true);
      expect(screen.getByTestId('avatar-cropper-image')).toHaveAttribute(
        'src',
        'https://cdn.example.com/second.png',
      );

      // Resolve superseded first fetch -> must immediately revoke without overwriting second src
      await act(async () => {
        resolvers[0]?.({
          ok: true,
          blob: async () => new Blob(['old'], { type: 'image/png' }),
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(revokeObjUrlSpy).toHaveBeenCalledWith('blob:superseded-avatar');
      expect(screen.getByTestId('avatar-cropper-image')).toHaveAttribute(
        'src',
        'https://cdn.example.com/second.png',
      );

      // Trigger second fetch then close modal (open=false) -> aborts second signal too
      fireEvent.error(screen.getByTestId('avatar-cropper-image'));
      expect(signals[1]?.aborted).toBe(false);
      rerender(
        <AvatarPhotoCropperModal
          open={false}
          file={null}
          initialSrc="https://cdn.example.com/second.png"
          lang="en"
          onClose={vi.fn()}
          onSave={vi.fn()}
        />,
      );
      expect(signals[1]?.aborted).toBe(true);
    });
  });

  describe('4. P2 #9: BotActivityRow stale async loadProjection race', () => {
    it('discards stale projection when agentId changes while api.getSessionProjection is in flight', async () => {
      let resolveA!: (v: unknown) => void;
      let resolveB!: (v: unknown) => void;
      const getProjSpy = vi.spyOn(api, 'getSessionProjection').mockImplementation((aid: string) => {
        if (aid === 'bot-a') {
          return new Promise((r) => {
            resolveA = r;
          }) as never;
        }
        return new Promise((r) => {
          resolveB = r;
        }) as never;
      });

      const activeProgress = { runningWorkers: 1, workersPreview: [] };
      const { rerender } = render(
        <BotActivityRow
          agentId="bot-a"
          agentName="BotA"
          entries={[]}
          isRunning
          activeProgress={activeProgress}
          lang="en"
          immediate
        />,
      );

      fireEvent.click(screen.getByTestId('chat-activity-expand-toggle'));
      await waitFor(() => expect(getProjSpy).toHaveBeenCalledWith('bot-a'));

      // Switch to bot-b while bot-a's projection request is still pending
      rerender(
        <BotActivityRow
          agentId="bot-b"
          agentName="BotB"
          entries={[]}
          isRunning
          activeProgress={activeProgress}
          lang="en"
          immediate
        />,
      );
      await waitFor(() => expect(getProjSpy).toHaveBeenCalledWith('bot-b'));

      // Resolve bot-a AFTER switching to bot-b -> must be discarded
      await act(async () => {
        resolveA({
          ok: true,
          projection: {
            version: 1,
            agentId: 'bot-a',
            generatedAtMs: Date.now(),
            status: { isRunning: true, awaitingUserResponse: null },
            plan: null,
            goal: null,
            workingState: { touchedFiles: [], verifications: [] },
            activeSubagents: [{ id: 'stale-sub', prompt: 'STALE_BOT_A_WORKER', status: 'running' }],
            activeCronJobs: [],
          },
        });
        await Promise.resolve();
      });
      expect(screen.queryByText('STALE_BOT_A_WORKER')).not.toBeInTheDocument();

      // Resolve bot-b -> must render bot-b's fresh projection
      await act(async () => {
        resolveB({
          ok: true,
          projection: {
            version: 1,
            agentId: 'bot-b',
            generatedAtMs: Date.now(),
            status: { isRunning: true, awaitingUserResponse: null },
            plan: null,
            goal: null,
            workingState: { touchedFiles: [], verifications: [] },
            activeSubagents: [{ id: 'fresh-sub', prompt: 'FRESH_BOT_B_WORKER', status: 'running' }],
            activeCronJobs: [],
          },
        });
        await Promise.resolve();
      });
      expect(screen.getByText('FRESH_BOT_B_WORKER')).toBeInTheDocument();
    });

    it('discards stale projection when activity ends while api.getSessionProjection is in flight', async () => {
      let resolveProj!: (v: unknown) => void;
      vi.spyOn(api, 'getSessionProjection').mockImplementation(
        () =>
          new Promise((r) => {
            resolveProj = r;
          }) as never,
      );

      const activeProgress = { runningWorkers: 1, workersPreview: [] };
      const { rerender } = render(
        <BotActivityRow
          agentId="bot-end"
          agentName="BotEnd"
          entries={[]}
          isRunning
          activeProgress={activeProgress}
          lang="en"
          immediate
        />,
      );

      fireEvent.click(screen.getByTestId('chat-activity-expand-toggle'));
      await waitFor(() => expect(resolveProj).toBeTypeOf('function'));

      // Activity ends -> calls setProjection(null) and bumps projectionEpochRef
      rerender(
        <BotActivityRow
          agentId="bot-end"
          agentName="BotEnd"
          entries={[]}
          isRunning={false}
          activeProgress={null}
          lang="en"
          immediate
        />,
      );

      // Late resolution arrives after activity ended -> must be discarded
      await act(async () => {
        resolveProj({
          ok: true,
          projection: {
            version: 1,
            agentId: 'bot-end',
            generatedAtMs: Date.now(),
            status: { isRunning: true, awaitingUserResponse: null },
            plan: null,
            goal: null,
            workingState: { touchedFiles: [], verifications: [] },
            activeSubagents: [{ id: 'late-sub', prompt: 'LATE_AFTER_END_WORKER', status: 'running' }],
            activeCronJobs: [],
          },
        });
        await Promise.resolve();
      });

      expect(screen.queryByText('LATE_AFTER_END_WORKER')).not.toBeInTheDocument();
    });
  });

  describe('5. P2 #10: TranscriptList voiceMemoPlaylist & activityRowProps stability during streaming', () => {
    it('does not rescan historical rows for voiceMemoPlaylist or invalidate activityRowProps on streaming token deltas', () => {
      const updatePlaylistSpy = vi.spyOn(audioPlaybackCoordinator, 'updatePlaylist');

      const h1: TolerantTranscriptEntry = {
        id: 'hist-user-1',
        seq: 1,
        kind: 'message',
        role: 'user',
        content: 'Play voice memo',
        timestampMs: 1000,
      };
      const hVoice = {
        id: 'hist-voice-2',
        seq: 2,
        kind: 'send-message',
        voiceMemo: true,
        timestampMs: 2000,
        message: {
          role: 'assistant',
          voiceMemo: true,
          attachments: [
            {
              kind: 'audio',
              name: 'memo.mp3',
              url: '/files/memo.mp3',
              mimeType: 'audio/mpeg',
              durationMs: 4200,
            },
          ],
        },
      } as unknown as TolerantTranscriptEntry;
      const tail1: TolerantTranscriptEntry = {
        id: 'stream-tail-3',
        seq: 3,
        kind: 'message',
        role: 'assistant',
        content: 'Hello',
        isStreaming: true,
        timestampMs: 3000,
      } as TolerantTranscriptEntry;

      useChatStore.setState({
        entriesByAgent: { 'bot-w60': [h1, hVoice, tail1] },
      });

      render(
        <TranscriptList
          agentId="bot-w60"
          agentName="Wave60Bot"
          isRunning
          isGroup={false}
          isActive
          onOpenToolDrawer={vi.fn()}
        />,
      );

      expect(updatePlaylistSpy).toHaveBeenCalledTimes(1);
      expect(observedActivityRowProps.length).toBeGreaterThanOrEqual(1);
      const initialActivityProps = observedActivityRowProps[observedActivityRowProps.length - 1];
      const extractCallsAfterMount = voiceMemoExtractCallArgs.length;

      // Flush 5 streaming text token deltas on the tail entry
      for (let i = 1; i <= 5; i += 1) {
        act(() => {
          useChatStore.setState({
            entriesByAgent: {
              'bot-w60': [
                h1,
                hVoice,
                {
                  ...tail1,
                  content: `Hello ${'token '.repeat(i)}`,
                } as TolerantTranscriptEntry,
              ],
            },
          });
        });
      }

      // 1) updatePlaylist must NOT be called again during text streaming token deltas
      expect(updatePlaylistSpy).toHaveBeenCalledTimes(1);
      // 2) Every extractVoiceMemoPlaylistItems call during streaming only inspected the 1-element [streamingTailRow], never all historical rows
      const deltaCalls = voiceMemoExtractCallArgs.slice(extractCallsAfterMount);
      expect(deltaCalls.length).toBe(5);
      for (const rowsArg of deltaCalls) {
        expect(rowsArg).toHaveLength(1);
      }
      // 3) activityRowProps reference must stay identical across all streaming token deltas
      expect(observedActivityRowProps[observedActivityRowProps.length - 1]).toBe(initialActivityProps);

      // Now verify a streaming tail carrying a voice memo IS appended to voiceMemoPlaylist
      const streamingVoiceTail = {
        id: 'stream-voice-tail',
        seq: 4,
        kind: 'send-message',
        voiceMemo: true,
        isStreaming: true,
        timestampMs: 4000,
        message: {
          role: 'assistant',
          voiceMemo: true,
          attachments: [
            {
              kind: 'audio',
              name: 'live-memo.ogg',
              url: '/files/live-memo.ogg',
              mimeType: 'audio/ogg',
              audioStatus: 'streaming',
              durationMs: 1200,
            },
          ],
        },
      } as unknown as TolerantTranscriptEntry;

      act(() => {
        useChatStore.setState({
          entriesByAgent: {
            'bot-w60': [h1, hVoice, streamingVoiceTail],
          },
        });
      });

      expect(updatePlaylistSpy).toHaveBeenCalledTimes(2);
      const latestPlaylist = updatePlaylistSpy.mock.calls[1]![1];
      expect(latestPlaylist).toHaveLength(2);
      expect(latestPlaylist[1]?.id).toContain('stream-voice-tail');
    });
  });
});
