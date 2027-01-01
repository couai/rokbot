import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { audioPlaybackCoordinator } from '@/components/chat/AudioWaveformBubble';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { SpotlightShell } from '@/components/workspace/SpotlightShell';
import { HostLocalCache } from '@/storage/local-cache';
import { resetChatRuntime, useChatStore } from '@/stores/chat-store';
import { useOutboxStore } from '@/stores/outbox-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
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

function makeAgent(id: string, name: string): AgentSummary {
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
  };
}

function makeVoiceMemoEntry(id: string, seq: number, url: string): TolerantTranscriptEntry {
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
        url,
        mimeType: 'audio/mpeg',
        durationMs: 5000,
        audioStatus: 'ready',
      },
    ],
  } as unknown as TolerantTranscriptEntry;
}

describe('Wave 48 Web UI audio playback stop lifecycle (#747/#748)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    audioPlaybackCoordinator.reset();
    resetChatRuntime();

    const cache = new HostLocalCache('wave48-audio-tests');
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      cache,
      hostId: cache.hostId,
      lang: 'en',
      appearance: 'light',
      hostSettings: { mainAgentId: 'bot-a', pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } } as never,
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
      openChat: vi.fn().mockResolvedValue(undefined),
    });
    useOutboxStore.setState({ items: [], pendingKeys: new Set() });
  });

  afterEach(() => {
    audioPlaybackCoordinator.reset();
    resetChatRuntime();
    cleanup();
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
  });

  it('stops agent playback and clears active state when TranscriptList is deactivated (keep-alive bot switch)', () => {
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
    const updatePlaylistSpy = vi.spyOn(audioPlaybackCoordinator, 'updatePlaylist');

    useChatStore.setState({
      entriesByAgent: {
        'bot-a': [makeVoiceMemoEntry('vm-a1', 1, '/audio/vm-a1.mp3')],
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

    const playBtn = screen.getByTestId('audio-waveform-play-btn');
    fireEvent.click(playBtn);

    const activeId = audioPlaybackCoordinator.getActiveId();
    expect(activeId).toBeTruthy();
    expect(audioPlaybackCoordinator.getSessionSnapshot(activeId!).playing).toBe(true);

    updatePlaylistSpy.mockClear();
    stopAgentSpy.mockClear();
    pauseSpy.mockClear();

    // Simulate keep-alive deactivation when switching from bot-a to bot-b
    rerender(
      <TranscriptList
        agentId="bot-a"
        isGroup={false}
        isActive={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    expect(stopAgentSpy).toHaveBeenCalledWith('bot-a');
    expect(pauseSpy).toHaveBeenCalled();
    expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
    expect(audioPlaybackCoordinator.getSessionSnapshot(activeId!).playing).toBe(false);

    // Subsequent transcript updates while inactive must not repopulate playlist
    act(() => {
      useChatStore.setState({
        entriesByAgent: {
          'bot-a': [
            makeVoiceMemoEntry('vm-a1', 1, '/audio/vm-a1.mp3'),
            makeVoiceMemoEntry('vm-a2', 2, '/audio/vm-a2.mp3'),
          ],
        },
      });
    });
    expect(updatePlaylistSpy).not.toHaveBeenCalled();

    // Re-activating bot-a restores playlist updates
    rerender(
      <TranscriptList
        agentId="bot-a"
        isGroup={false}
        isActive={true}
        onOpenToolDrawer={vi.fn()}
      />,
    );
    expect(updatePlaylistSpy).toHaveBeenCalledWith(
      'bot-a',
      expect.arrayContaining([
        expect.objectContaining({ id: 'bot-a:vm-a1:0', agentId: 'bot-a' }),
        expect.objectContaining({ id: 'bot-a:vm-a2:0', agentId: 'bot-a' }),
      ]),
    );
  });

  it('calls stopAgent and clearPlaylist in TranscriptList unmount cleanup', () => {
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
    const clearPlaylistSpy = vi.spyOn(audioPlaybackCoordinator, 'clearPlaylist');

    useChatStore.setState({
      entriesByAgent: {
        'bot-a': [makeVoiceMemoEntry('vm-a1', 1, '/audio/vm-a1.mp3')],
      },
    });

    const { unmount } = render(
      <TranscriptList
        agentId="bot-a"
        isGroup={false}
        isActive={true}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('audio-waveform-play-btn'));
    const activeId = audioPlaybackCoordinator.getActiveId();
    expect(activeId).toBeTruthy();

    stopAgentSpy.mockClear();
    clearPlaylistSpy.mockClear();
    pauseSpy.mockClear();

    unmount();

    expect(stopAgentSpy).toHaveBeenCalledWith('bot-a');
    expect(clearPlaylistSpy).toHaveBeenCalledWith('bot-a');
    expect(pauseSpy).toHaveBeenCalled();
    expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
  });

  it('unmounts/remounts TranscriptList and stops previous bot audio when switching agents in SpotlightShell', async () => {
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
    const clearPlaylistSpy = vi.spyOn(audioPlaybackCoordinator, 'clearPlaylist');

    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      window: {
        hideSpotlight: vi.fn().mockResolvedValue(undefined),
        openPopout: vi.fn().mockResolvedValue(true),
      },
      spotlight: {
        getPrefs: vi.fn().mockResolvedValue({ shortcut: 'CmdOrCtrl+Shift+Space', cursorFollow: false }),
        setPrefs: vi.fn(),
        resize: vi.fn().mockResolvedValue(undefined),
        dragStart: vi.fn().mockResolvedValue({ x: 0, y: 0 }),
        dragMove: vi.fn(),
        dragEnd: vi.fn().mockResolvedValue(undefined),
        setIgnoreMouse: vi.fn().mockResolvedValue(undefined),
      },
    };

    vi.spyOn(api, 'sendPrompt').mockResolvedValue({ accepted: true } as never);

    useChatStore.setState({
      entriesByAgent: {
        'bot-a': [makeVoiceMemoEntry('vm-a1', 1, '/audio/vm-a1.mp3')],
        'bot-b': [makeVoiceMemoEntry('vm-b1', 1, '/audio/vm-b1.mp3')],
      },
    });

    render(<SpotlightShell />);

    // Send a prompt to expand transcript in SpotlightShell
    const input = await screen.findByTestId('composer-input');
    fireEvent.change(input, { target: { value: 'hello' } });
    fireEvent.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('spotlight-transcript')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('audio-waveform-play-btn'));
    const activeBefore = audioPlaybackCoordinator.getActiveId();
    expect(activeBefore).toContain('bot-a:');

    stopAgentSpy.mockClear();
    clearPlaylistSpy.mockClear();
    pauseSpy.mockClear();

    // Switch target bot via SpotlightShell inline picker
    fireEvent.click(screen.getByTestId('spotlight-agent-select'));
    await waitFor(() => {
      expect(screen.getByTestId('spotlight-agent-picker')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('option', { name: /Beta/ }));

    await waitFor(() => {
      expect(stopAgentSpy).toHaveBeenCalledWith('bot-a');
      expect(clearPlaylistSpy).toHaveBeenCalledWith('bot-a');
    });
    expect(pauseSpy).toHaveBeenCalled();
    expect(audioPlaybackCoordinator.getActiveId()).toBeNull();
  });
});
