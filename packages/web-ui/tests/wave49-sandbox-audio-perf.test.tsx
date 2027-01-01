import React, { Profiler } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import {
  buildSandboxedHtmlSrcDoc,
  STRICT_HTML_SANDBOX_CSP,
} from '@/components/chat/AttachmentPreview';
import {
  AudioWaveformBubble,
  audioPlaybackCoordinator,
} from '@/components/chat/AudioWaveformBubble';
import { Composer } from '@/components/chat/Composer';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { StageViewerPane } from '@/components/stage/StageViewers';
import { SpotlightShell } from '@/components/workspace/SpotlightShell';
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
      const data = (props.data as unknown[]) ?? [];
      const itemContent = props.itemContent as (idx: number, item: unknown) => React.ReactNode;
      const firstItemIndex = (props.firstItemIndex as number) ?? 0;
      return ReactActual.createElement(
        'div',
        { 'data-testid': 'mock-virtuoso' },
        data.map((item, i) =>
          ReactActual.createElement(ReactActual.Fragment, { key: i }, itemContent(firstItemIndex + i, item)),
        ),
      );
    }),
  };
});

function makeAgent(id: string, name: string, overrides: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id,
    name,
    title: 'Assistant',
    description: '',
    role: 'assistant',
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    isActive: true,
    isRunning: false,
    isComposingMessage: false,
    lastEntry: null,
    lastMessageId: null,
    lastMessagePreview: null,
    lastMessagePreviewSource: null,
    lastMessageAuthorId: null,
    lastMessageAt: 1_700_000_000_000,
    newestEntryId: null,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAt: 0,
    lastActivityAt: 1_700_000_000_000,
    awaitingUserResponse: null,
    notificationsEnabled: false,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    memberIds: [],
    avatarColor: '#3b82f6',
    ...overrides,
  };
}

function makeVoiceMemoEntry(
  id: string,
  seq: number,
  opts: { url?: string; liveStreamUrl?: string; audioStatus?: 'synthesizing' | 'ready' | 'failed' },
): TolerantTranscriptEntry {
  return {
    id,
    seq,
    kind: 'message',
    role: 'assistant',
    content: 'Voice memo response',
    timestampMs: 1_700_000_000_000 + seq * 1000,
    voiceMemo: true,
    attachments: [
      {
        kind: 'audio',
        name: `${id}.mp3`,
        path: `audio/${id}.mp3`,
        url: opts.url ?? '',
        liveStreamUrl: opts.liveStreamUrl,
        mimeType: 'audio/mpeg',
        durationMs: 5000,
        audioStatus: opts.audioStatus ?? 'ready',
      },
    ],
  } as unknown as TolerantTranscriptEntry;
}

describe('Wave 49 Web UI sandbox, audio lifecycle, and streaming perf', () => {
  let originalVisibilityDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    audioPlaybackCoordinator.reset();
    resetChatRuntime();
    originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');

    const cache = new HostLocalCache('wave49-tests');
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      cache,
      hostId: cache.hostId,
      lang: 'en',
      appearance: 'light',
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
      agents: [makeAgent('bot-a', 'Alpha'), makeAgent('bot-b', 'Beta')],
      selectedAgentId: 'bot-a',
      draftPreviews: {},
      loadAgents: vi.fn().mockResolvedValue(undefined),
    });
    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: { 'bot-a': null, 'bot-b': null },
      loadingInitialByAgent: { 'bot-a': false, 'bot-b': false },
      openingWindowByAgent: { 'bot-a': false, 'bot-b': false },
      loadingOlderByAgent: { 'bot-a': false, 'bot-b': false },
      unreadDividerEntryIdByAgent: {},
      optimisticByAgent: {},
      userSentSeqByAgent: {},
      draftByAgent: {},
      openChat: vi.fn().mockResolvedValue(undefined),
    });
    useOutboxStore.setState({ items: [], pendingKeys: new Set() });
    useUiStore.setState({
      lightbox: null,
      voiceCallAgentId: null,
      suggestionsEnabled: false,
      runningChipsEnabled: false,
    });
  });

  afterEach(() => {
    if (originalVisibilityDescriptor) {
      Object.defineProperty(document, 'visibilityState', originalVisibilityDescriptor);
    } else {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    }
    audioPlaybackCoordinator.reset();
    resetChatRuntime();
    cleanup();
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
  });

  describe('P0-5: HTML preview sandbox CSP & WebRTC wipe bypass defense', () => {
    it('places CSP + WebRTC wipe in real <head> even when <!-- <head> --> comment or <script>/<style> spoof tags precede it, and strips untrusted <base>/CSP meta', () => {
      const commentSpoof =
        '<!-- <head> --><base href="https://evil.example/"><meta http-equiv="Content-Security-Policy" content="default-src *"><html><head><script>window.__EVIL__=1;</script></head><body><p>Body</p></body></html>';
      const outComment = buildSandboxedHtmlSrcDoc(commentSpoof, 'dark');
      const parsedComment = new DOMParser().parseFromString(outComment, 'text/html');
      const cspMetas = parsedComment.head.querySelectorAll('meta[http-equiv="Content-Security-Policy"]');
      expect(cspMetas).toHaveLength(1);
      expect(cspMetas[0]?.getAttribute('content')).toBe(STRICT_HTML_SANDBOX_CSP);
      expect(parsedComment.querySelectorAll('base')).toHaveLength(0);
      const headChildren = Array.from(parsedComment.head.children);
      const cspIdx = headChildren.indexOf(cspMetas[0]!);
      const wipeIdx = headChildren.findIndex((el) => el.tagName === 'SCRIPT' && el.textContent?.includes('RTCPeerConnection'));
      const evilIdx = headChildren.findIndex((el) => el.tagName === 'SCRIPT' && el.textContent?.includes('__EVIL__'));
      expect(cspIdx).toBe(0);
      expect(wipeIdx).toBeGreaterThan(cspIdx);
      expect(evilIdx).toBeGreaterThan(wipeIdx);

      const scriptSpoof =
        "<script>var x='<head>';</script><style>/* <head> */</style><div>App</div>";
      const outScript = buildSandboxedHtmlSrcDoc(scriptSpoof, 'light');
      const parsedScript = new DOMParser().parseFromString(outScript, 'text/html');
      const scriptCsp = parsedScript.head.querySelectorAll('meta[http-equiv="Content-Security-Policy"]');
      expect(scriptCsp).toHaveLength(1);
      expect(scriptCsp[0]?.getAttribute('content')).toBe(STRICT_HTML_SANDBOX_CSP);
      const scripts = Array.from(parsedScript.querySelectorAll('script')).map((s) => s.textContent ?? '');
      expect(scripts.some((t) => t.includes("var x='<head>';"))).toBe(true);
      expect(scripts.some((t) => t.includes('RTCPeerConnection'))).toBe(true);
    });

    it('StageViewerPane enforces STAGE_SANDBOX_CSP in real <head> despite <!-- <head> --> comment and strips <base>/conflicting CSP meta', () => {
      const spoofedStageHtml =
        '<!-- <head> --><base href="https://evil.example/"><meta http-equiv="Content-Security-Policy" content="default-src *"><html><head><style>body{color:red}</style></head><body><p>Stage</p></body></html>';
      render(
        <StageViewerPane
          item={{
            id: 'stage-spoof-1',
            kind: 'canvas',
            title: 'Spoofed HTML',
            language: 'html',
            content: spoofedStageHtml,
          }}
        />,
      );
      const iframe = screen.getByTestId('stage-html-sandbox-iframe') as HTMLIFrameElement;
      expect(iframe.getAttribute('sandbox')).toBe('');
      const srcDoc = iframe.getAttribute('srcdoc') ?? '';
      const parsed = new DOMParser().parseFromString(srcDoc, 'text/html');
      const metas = parsed.head.querySelectorAll('meta[http-equiv="Content-Security-Policy"]');
      expect(metas).toHaveLength(1);
      expect(metas[0]?.getAttribute('content')).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; img-src data:;",
      );
      expect(parsed.querySelectorAll('base')).toHaveLength(0);
    });
  });

  describe('P1-3: Keep-alive SSE audio auto-play & Spotlight visibility gating', () => {
    it('stopAgent clears sawPendingAudio, shouldReplayFinalized, and pinnedLiveSrc so background SSE arrivals never auto-play', () => {
      const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
      vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);

      audioPlaybackCoordinator.setAutoAdvanceEnabled(true);

      const { rerender } = render(
        <AudioWaveformBubble
          playbackId="bot-a:m-pend:0"
          agentId="bot-a"
          src=""
          liveStreamUrl="/audio/live.mp3"
          audioStatus="synthesizing"
          name="memo.mp3"
          voiceMemo
          lang="en"
        />,
      );

      // Live stream auto-claimed on active render
      expect(playSpy).toHaveBeenCalledTimes(1);
      expect(audioPlaybackCoordinator.getSessionSnapshot('bot-a:m-pend:0').pinnedLiveSrc).toBe(
        '/audio/live.mp3',
      );

      playSpy.mockClear();

      // Stopping agent clears pinnedLiveSrc, sawPendingAudio, shouldReplayFinalized
      act(() => {
        audioPlaybackCoordinator.stopAgent('bot-a');
      });
      expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
      expect(audioPlaybackCoordinator.getSessionSnapshot('bot-a:m-pend:0').pinnedLiveSrc).toBeNull();

      // Subsequent SSE update delivers finalized src -> must NOT auto-play
      rerender(
        <AudioWaveformBubble
          playbackId="bot-a:m-pend:0"
          agentId="bot-a"
          src="/audio/finalized.mp3"
          audioStatus="ready"
          name="memo.mp3"
          voiceMemo
          lang="en"
        />,
      );

      expect(playSpy).not.toHaveBeenCalled();
      expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
    });

    it('inactive keep-alive TranscriptList gates applySourceTransitions auto-claim for new SSE voice memos', () => {
      const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
      vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);

      audioPlaybackCoordinator.setAutoAdvanceEnabled(true);
      useChatStore.setState({
        entriesByAgent: {
          'bot-a': [makeVoiceMemoEntry('vm-1', 1, { url: '/audio/vm-1.mp3', audioStatus: 'ready' })],
        },
      });

      const { rerender } = render(
        <TranscriptList
          agentId="bot-a"
          isGroup={false}
          isActive={true}
          onOpenToolDrawer={vi.fn()}
        />,
      );

      // Switch tab away -> keep-alive TranscriptList becomes inactive
      rerender(
        <TranscriptList
          agentId="bot-a"
          isGroup={false}
          isActive={false}
          onOpenToolDrawer={vi.fn()}
        />,
      );
      playSpy.mockClear();

      // Background SSE delivers a new synthesizing voice memo with liveStreamUrl, then finalizes it
      act(() => {
        useChatStore.setState({
          entriesByAgent: {
            'bot-a': [
              makeVoiceMemoEntry('vm-1', 1, { url: '/audio/vm-1.mp3', audioStatus: 'ready' }),
              makeVoiceMemoEntry('vm-2', 2, {
                liveStreamUrl: '/audio/vm-2-live.mp3',
                audioStatus: 'synthesizing',
              }),
            ],
          },
        });
      });

      expect(playSpy).not.toHaveBeenCalled();
      expect(audioPlaybackCoordinator.getActiveId()).toBeNull();

      act(() => {
        useChatStore.setState({
          entriesByAgent: {
            'bot-a': [
              makeVoiceMemoEntry('vm-1', 1, { url: '/audio/vm-1.mp3', audioStatus: 'ready' }),
              makeVoiceMemoEntry('vm-2', 2, { url: '/audio/vm-2-ready.mp3', audioStatus: 'ready' }),
            ],
          },
        });
      });

      expect(playSpy).not.toHaveBeenCalled();
      expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
    });

    it('SpotlightShell tracks document visibility so hiding Spotlight stops active audio', async () => {
      vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
        Object.defineProperty(this, 'paused', { value: false, configurable: true });
        this.dispatchEvent(new Event('play'));
        return Promise.resolve();
      });
      const pauseSpy = vi
        .spyOn(HTMLMediaElement.prototype, 'pause')
        .mockImplementation(function (this: HTMLMediaElement) {
          Object.defineProperty(this, 'paused', { value: true, configurable: true });
          this.dispatchEvent(new Event('pause'));
        });
      const stopAgentSpy = vi.spyOn(audioPlaybackCoordinator, 'stopAgent');

      (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
        version: DESKTOP_BRIDGE_VERSION,
        window: { hideSpotlight: vi.fn().mockResolvedValue(undefined) },
        spotlight: {
          getPrefs: vi.fn().mockResolvedValue({ holdPickKey: 'Alt' }),
          resize: vi.fn().mockResolvedValue(undefined),
          setIgnoreMouse: vi.fn().mockResolvedValue(undefined),
        },
      };
      vi.spyOn(api, 'sendPrompt').mockResolvedValue({ accepted: true } as never);

      useChatStore.setState({
        entriesByAgent: {
          'bot-a': [makeVoiceMemoEntry('vm-spot-1', 1, { url: '/audio/spot-1.mp3' })],
        },
      });

      render(<SpotlightShell />);

      // Expand transcript via composer send
      const input = await screen.findByTestId('composer-input');
      fireEvent.change(input, { target: { value: 'hello' } });
      fireEvent.click(screen.getByTestId('composer-send-btn'));
      await waitFor(() => {
        expect(screen.getByTestId('spotlight-transcript')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId('audio-waveform-play-btn'));
      expect(audioPlaybackCoordinator.getActiveId()).toContain('bot-a:');

      stopAgentSpy.mockClear();
      pauseSpy.mockClear();

      // Simulate Spotlight window becoming hidden
      act(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });

      await waitFor(() => {
        expect(stopAgentSpy).toHaveBeenCalledWith('bot-a');
      });
      expect(pauseSpy).toHaveBeenCalled();
      expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
    });
  });

  describe('Perf: Spotlight IPC listener stability & TranscriptEntryCard/Composer selector stability', () => {
    it('SpotlightShell subscribes to screenPick/spotlight IPC listeners once across 400ms roster ticks and cycles bots via ref', async () => {
      const onStateChanged = vi.fn(() => vi.fn());
      const onPicked = vi.fn(() => vi.fn());
      const onUnpicked = vi.fn(() => vi.fn());
      let tabCb: ((delta: 1 | -1) => void) | null = null;
      const onTabSwitch = vi.fn((cb: (delta: 1 | -1) => void) => {
        tabCb = cb;
        return vi.fn();
      });
      const onFocusAgent = vi.fn(() => vi.fn());
      const getState = vi.fn().mockResolvedValue({ active: false });
      const setBot = vi.fn().mockResolvedValue(undefined);

      (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
        version: DESKTOP_BRIDGE_VERSION,
        spotlight: {
          getPrefs: vi.fn().mockResolvedValue({ holdPickKey: 'Alt' }),
          resize: vi.fn().mockResolvedValue(undefined),
          setIgnoreMouse: vi.fn().mockResolvedValue(undefined),
          onFocusAgent,
        },
        screenPick: {
          getState,
          setBot,
          onStateChanged,
          onPicked,
          onUnpicked,
          onTabSwitch,
        },
      };

      render(<SpotlightShell />);

      await waitFor(() => {
        expect(getState).toHaveBeenCalledTimes(1);
      });
      expect(onStateChanged).toHaveBeenCalledTimes(1);
      expect(onPicked).toHaveBeenCalledTimes(1);
      expect(onUnpicked).toHaveBeenCalledTimes(1);
      expect(onTabSwitch).toHaveBeenCalledTimes(1);
      expect(onFocusAgent).toHaveBeenCalledTimes(1);

      // Simulate 5 SSE roster/activeProgress ticks updating agents array references
      for (let i = 1; i <= 5; i += 1) {
        act(() => {
          useRosterStore.setState({
            agents: [
              makeAgent('bot-a', 'Alpha', {
                isRunning: true,
                activeProgress: { step: i } as never,
                lastActivityAt: 1_700_000_000_000 + i * 400,
              }),
              makeAgent('bot-b', 'Beta', {
                lastActivityAt: 1_700_000_000_000 + i * 400,
              }),
            ],
          });
        });
      }

      // Listeners and getState must NOT churn
      expect(getState).toHaveBeenCalledTimes(1);
      expect(onStateChanged).toHaveBeenCalledTimes(1);
      expect(onPicked).toHaveBeenCalledTimes(1);
      expect(onUnpicked).toHaveBeenCalledTimes(1);
      expect(onTabSwitch).toHaveBeenCalledTimes(1);
      expect(onFocusAgent).toHaveBeenCalledTimes(1);

      // Triggering tab switch via ref still switches to Beta
      act(() => {
        tabCb?.(1);
      });
      await waitFor(() => {
        expect(screen.getByTestId('spotlight-agent-select')).toHaveTextContent('Beta');
      });
    });

    it('TranscriptEntryCard does not re-render when 400ms roster ticks update non-avatar fields', () => {
      const renderSpy = vi.fn();
      const entry = {
        id: 'grp-msg-1',
        seq: 1,
        kind: 'message',
        role: 'assistant',
        content: 'Group reply',
        timestampMs: 1_700_000_000_000,
        author: { id: 'bot-a', name: 'Alpha' },
        fromAgent: { id: 'bot-b', name: 'Beta' },
      } as unknown as TolerantTranscriptEntry;

      const onOpenToolDrawer = vi.fn();

      render(
        <Profiler id="card-prof" onRender={renderSpy}>
          <TranscriptEntryCard
            agentId="grp-1"
            item={{ kind: 'entry', entry }}
            isGroup={true}
            showAuthorHeader={true}
            onOpenToolDrawer={onOpenToolDrawer}
          />
        </Profiler>,
      );

      const baselineRenders = renderSpy.mock.calls.length;
      expect(baselineRenders).toBeGreaterThanOrEqual(1);

      // Simulate 4 roster ticks mutating isRunning / activeProgress / lastActivityAt
      for (let i = 1; i <= 4; i += 1) {
        act(() => {
          useRosterStore.setState({
            agents: [
              makeAgent('bot-a', 'Alpha', {
                isRunning: i % 2 === 0,
                activeProgress: { label: `step-${i}` } as never,
                lastActivityAt: 1_700_000_000_000 + i * 400,
              }),
              makeAgent('bot-b', 'Beta', {
                isRunning: true,
                lastActivityAt: 1_700_000_000_000 + i * 400,
              }),
            ],
          });
        });
      }

      expect(renderSpy).toHaveBeenCalledTimes(baselineRenders);
    });

    it('Composer skips re-renders on roster ticks without @ and during streaming deltas, while still supporting @ mentions', async () => {
      const renderSpy = vi.fn();
      const agentA = makeAgent('bot-a', 'Alpha');

      useChatStore.setState({
        entriesByAgent: {
          'bot-a': [
            {
              id: 'stream-1',
              seq: 1,
              kind: 'message',
              role: 'assistant',
              content: 'Hello',
              isStreaming: true,
              timestampMs: 1_700_000_000_000,
            } as TolerantTranscriptEntry,
          ],
        },
      });

      render(
        <Profiler id="composer-prof" onRender={renderSpy}>
          <Composer agent={agentA} />
        </Profiler>,
      );

      const baselineRenders = renderSpy.mock.calls.length;

      // 1. Roster ticks (400ms activeProgress updates) without @ in draft -> 0 extra renders
      for (let i = 1; i <= 4; i += 1) {
        act(() => {
          useRosterStore.setState({
            agents: [
              makeAgent('bot-a', 'Alpha', {
                isRunning: true,
                activeProgress: { step: i } as never,
                lastActivityAt: 1_700_000_000_000 + i * 400,
              }),
              makeAgent('bot-b', 'Beta', {
                lastActivityAt: 1_700_000_000_000 + i * 400,
              }),
            ],
          });
        });
      }
      expect(renderSpy).toHaveBeenCalledTimes(baselineRenders);

      // 2. Streaming token deltas on bot-a and background bot-b -> 0 extra renders
      for (let i = 1; i <= 4; i += 1) {
        act(() => {
          useChatStore.setState((prev) => ({
            entriesByAgent: {
              ...prev.entriesByAgent,
              'bot-a': [
                {
                  id: 'stream-1',
                  seq: 1,
                  kind: 'message',
                  role: 'assistant',
                  content: `Hello ${'tok '.repeat(i)}`,
                  isStreaming: true,
                  timestampMs: 1_700_000_000_000,
                } as TolerantTranscriptEntry,
              ],
              'bot-b': [
                {
                  id: `bg-${i}`,
                  seq: i,
                  kind: 'message',
                  role: 'assistant',
                  content: `Background ${i}`,
                  timestampMs: 1_700_000_000_000 + i * 100,
                } as TolerantTranscriptEntry,
              ],
            },
          }));
        });
      }
      expect(renderSpy).toHaveBeenCalledTimes(baselineRenders);

      // 3. Typing '@' opens mention popup using roster agents
      const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: '@', selectionStart: 1, selectionEnd: 1 } });
      await waitFor(() => {
        expect(screen.getByTestId('composer-mention-menu')).toBeInTheDocument();
        expect(screen.getByTestId('composer-mention-option-bot-b')).toHaveTextContent('Beta');
      });
    });
  });
});
