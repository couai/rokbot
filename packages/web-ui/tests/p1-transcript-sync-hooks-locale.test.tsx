import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { BotActivityRow } from '@/components/chat/BotActivityRow';
import { ChatPane } from '@/components/chat/ChatPane';
import { buildRunningSuggestionChips } from '@/components/chat/Composer';
import { TranscriptEntryCard } from '@/components/chat/TranscriptEntryCard';
import { NotificationsSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { ConnectorAuthModal } from '@/components/workspace/ConnectorAuthModal';
import { mapDeepLinkAnchor } from '@/components/workspace/WorkspacePage';
import { areTranscriptEntriesEquivalent, useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeAgent(id: string, name: string, overrides: Partial<AgentSummary> = {}): AgentSummary {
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
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
  useSessionStore.setState({
    initialized: true,
    authenticated: true,
    hostId: 'host-p1-test',
    lang: 'zh-CN',
    appearance: 'light',
    hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
  });
  useUiStore.setState({
    voiceCallAgentId: null,
    toasts: [],
    activeContextEntryId: null,
  });
  useChatStore.setState({
    entriesByAgent: {},
    draftByAgent: {},
    multiSelectMode: false,
    selectedEntryIds: [],
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('1. areTranscriptEntriesEquivalent in-place sync updates', () => {
  it('detects voice memo attachment audioStatus, url/path, durationMs, audioError, and transcript updates', () => {
    const base = {
      id: 'vm-1',
      kind: 'send-message',
      seq: 10,
      timestampMs: 1000,
      voiceMemo: true,
      message: {
        type: 'voice-memo',
        content: '你好世界',
        attachments: [
          {
            kind: 'audio',
            name: 'memo.mp3',
            audioStatus: 'synthesizing',
          },
        ],
      },
    } as unknown as TolerantTranscriptEntry;

    const clonedSame = JSON.parse(JSON.stringify(base)) as TolerantTranscriptEntry;
    expect(areTranscriptEntriesEquivalent([base], [clonedSame])).toBe(true);

    const ready = {
      ...base,
      message: {
        ...(base as { message: Record<string, unknown> }).message,
        attachments: [
          {
            kind: 'audio',
            name: 'memo.mp3',
            path: '/tmp/memo.mp3',
            url: '/api/attachments/memo.mp3',
            durationMs: 3200,
            audioStatus: 'ready',
          },
        ],
      },
    } as unknown as TolerantTranscriptEntry;
    expect(areTranscriptEntriesEquivalent([base], [ready])).toBe(false);

    const failed = {
      ...base,
      message: {
        ...(base as { message: Record<string, unknown> }).message,
        attachments: [
          {
            kind: 'audio',
            name: 'memo.mp3',
            audioStatus: 'failed',
            audioError: 'TTS quota exceeded',
          },
        ],
      },
    } as unknown as TolerantTranscriptEntry;
    expect(areTranscriptEntriesEquivalent([base], [failed])).toBe(false);

    const transcriptUpdated = {
      ...ready,
      message: {
        ...(ready as { message: Record<string, unknown> }).message,
        attachments: [
          {
            kind: 'audio',
            name: 'memo.mp3',
            path: '/tmp/memo.mp3',
            url: '/api/attachments/memo.mp3',
            durationMs: 3200,
            audioStatus: 'ready',
            transcript: '更新后的转写',
          },
        ],
      },
    } as unknown as TolerantTranscriptEntry;
    expect(areTranscriptEntriesEquivalent([ready], [transcriptUpdated])).toBe(false);
  });

  it('detects post-call voice-call summary and turns length updates', () => {
    const before = {
      id: 'vc-1',
      kind: 'voice-call',
      seq: 11,
      timestampMs: 2000,
      call: {
        callId: 'call-1',
        turns: [{ role: 'user', text: 'hi' }],
      },
    } as unknown as TolerantTranscriptEntry;

    const withSummary = {
      ...before,
      call: {
        callId: 'call-1',
        summary: 'Discussed Q4 roadmap',
        turns: [{ role: 'user', text: 'hi' }],
      },
    } as unknown as TolerantTranscriptEntry;
    expect(areTranscriptEntriesEquivalent([before], [withSummary])).toBe(false);

    const withMoreTurns = {
      ...before,
      call: {
        callId: 'call-1',
        turns: [
          { role: 'user', text: 'hi' },
          { role: 'assistant', text: 'hello' },
        ],
      },
    } as unknown as TolerantTranscriptEntry;
    expect(areTranscriptEntriesEquivalent([before], [withMoreTurns])).toBe(false);
    expect(
      areTranscriptEntriesEquivalent(
        [withSummary],
        [JSON.parse(JSON.stringify(withSummary)) as TolerantTranscriptEntry],
      ),
    ).toBe(true);
  });

  it('detects replyTo, editedAtMs, resolved/resolution/value, and reaction count/emoji/user mutations', () => {
    const msg = {
      id: 'm-1',
      kind: 'message',
      seq: 1,
      timestampMs: 100,
      role: 'user',
      content: 'hello',
      reactions: { '👍': ['u1'] },
    } as unknown as TolerantTranscriptEntry;

    // Same key count, swapped emoji
    expect(
      areTranscriptEntriesEquivalent([msg], [{ ...msg, reactions: { '❤️': ['u1'] } } as never]),
    ).toBe(false);
    // Same key count, increased reactor count
    expect(
      areTranscriptEntriesEquivalent([msg], [{ ...msg, reactions: { '👍': ['u1', 'u2'] } } as never]),
    ).toBe(false);
    // Same key count, different user
    expect(
      areTranscriptEntriesEquivalent([msg], [{ ...msg, reactions: { '👍': ['u2'] } } as never]),
    ).toBe(false);
    // Legacy numeric count mutation
    const numRxn = { ...msg, reactions: { '👍': 1 }, myReactions: ['👍'] } as never;
    expect(
      areTranscriptEntriesEquivalent([numRxn], [{ ...msg, reactions: { '👍': 2 }, myReactions: ['👍'] } as never]),
    ).toBe(false);
    expect(
      areTranscriptEntriesEquivalent([numRxn], [{ ...msg, reactions: { '👍': 1 }, myReactions: [] } as never]),
    ).toBe(false);
    // Reordered identical user list remains equivalent
    expect(
      areTranscriptEntriesEquivalent(
        [{ ...msg, reactions: { '👍': ['u1', 'u2'] } } as never],
        [{ ...msg, reactions: { '👍': ['u2', 'u1'] } } as never],
      ),
    ).toBe(true);

    // replyTo / editedAtMs
    expect(areTranscriptEntriesEquivalent([msg], [{ ...msg, replyTo: 'm-0' } as never])).toBe(false);
    expect(areTranscriptEntriesEquivalent([msg], [{ ...msg, editedAtMs: 500 } as never])).toBe(false);

    // Form resolved / resolution / value
    const form = {
      id: 'f-1',
      kind: 'form',
      seq: 2,
      timestampMs: 200,
      resolved: false,
    } as unknown as TolerantTranscriptEntry;
    const formResolved = {
      ...form,
      resolved: true,
      resolution: { choice: 'A' },
      value: 'A',
    } as unknown as TolerantTranscriptEntry;
    expect(areTranscriptEntriesEquivalent([form], [formResolved])).toBe(false);
    expect(
      areTranscriptEntriesEquivalent([formResolved], [{ ...formResolved, resolution: { choice: 'B' } } as never]),
    ).toBe(false);
    expect(
      areTranscriptEntriesEquivalent([formResolved], [{ ...formResolved, value: 'B' } as never]),
    ).toBe(false);
  });
});

describe('2. TranscriptEntryCard Rules-of-Hooks branch transitions', () => {
  it('transitions cleanly between voice-call-receipt, routine-suggestion, and standard send-message with the same key', () => {
    const agent = makeAgent('bot-hooks', 'HooksBot');
    useRosterStore.setState({ agents: [agent], selectedAgentId: agent.id });

    const voiceReceiptEntry = {
      id: 'shared-entry-1',
      kind: 'send-message',
      seq: 1,
      timestampMs: 1000,
      message: {
        type: 'voice-call-receipt',
        callId: 'call-99',
        durationSec: 42,
        summary: 'Call summary text',
        turns: [{ role: 'user', text: 'Hello on voice' }],
      },
    } as unknown as TolerantTranscriptEntry;

    const standardSendMessage = {
      id: 'shared-entry-1',
      kind: 'send-message',
      seq: 1,
      timestampMs: 1000,
      message: {
        type: 'text',
        content: 'Standard assistant message bubble',
      },
    } as unknown as TolerantTranscriptEntry;

    const routineSuggestionEntry = {
      id: 'shared-entry-1',
      kind: 'send-message',
      seq: 1,
      timestampMs: 1000,
      message: {
        type: 'routine-suggestion',
        name: 'Daily Digest',
        cron: '0 9 * * *',
        prompt: 'Summarize updates every morning',
      },
    } as unknown as TolerantTranscriptEntry;

    const noop = vi.fn();
    const { rerender } = render(
      <TranscriptEntryCard
        key="shared-entry-1"
        agentId={agent.id}
        item={{ kind: 'entry', entry: voiceReceiptEntry }}
        showAuthorHeader={false}
        onOpenToolDrawer={noop}
      />,
    );

    // Voice call receipt -> standard message bubble (previously crashed with React Error #310)
    rerender(
      <TranscriptEntryCard
        key="shared-entry-1"
        agentId={agent.id}
        item={{ kind: 'entry', entry: standardSendMessage }}
        showAuthorHeader={false}
        onOpenToolDrawer={noop}
      />,
    );
    expect(screen.getByText('Standard assistant message bubble')).toBeInTheDocument();

    // Standard message bubble -> routine suggestion card -> back to standard message bubble
    rerender(
      <TranscriptEntryCard
        key="shared-entry-1"
        agentId={agent.id}
        item={{ kind: 'entry', entry: routineSuggestionEntry }}
        showAuthorHeader={false}
        onOpenToolDrawer={noop}
      />,
    );
    expect(screen.getByText('Daily Digest')).toBeInTheDocument();

    rerender(
      <TranscriptEntryCard
        key="shared-entry-1"
        agentId={agent.id}
        item={{ kind: 'entry', entry: standardSendMessage }}
        showAuthorHeader={false}
        onOpenToolDrawer={noop}
      />,
    );
    expect(screen.getByText('Standard assistant message bubble')).toBeInTheDocument();

    // Back to voice-call-receipt
    rerender(
      <TranscriptEntryCard
        key="shared-entry-1"
        agentId={agent.id}
        item={{ kind: 'entry', entry: voiceReceiptEntry }}
        showAuthorHeader={false}
        onOpenToolDrawer={noop}
      />,
    );
    expect(screen.queryByText('Standard assistant message bubble')).not.toBeInTheDocument();
  });
});

describe('3. zh-CN runtime locale support (no dead lang === "zh" checks)', () => {
  it('returns Chinese running suggestion chips for both zh-CN and zh', () => {
    const expected = ['进展如何', '换个快办法', '先给目前结论', '停一下'];
    expect(buildRunningSuggestionChips('zh-CN').map((c) => c.text)).toEqual(expected);
    expect(buildRunningSuggestionChips('zh').map((c) => c.text)).toEqual(expected);
    expect(buildRunningSuggestionChips('en').map((c) => c.text)).toEqual([
      'Progress update',
      'Try a faster way',
      'Share current findings',
      'Stop',
    ]);
  });

  it('prefixes background worker activity snippet with 正在 under zh-CN', () => {
    render(
      <BotActivityRow
        agentId="bot-zh"
        agentName="Bot"
        entries={[]}
        isRunning={false}
        lang="zh-CN"
        immediate
        activeProgress={{
          runningWorkers: 1,
          workersPreview: [{ id: 'w-1', activity: '整理会议纪要' }],
        }}
      />,
    );

    expect(screen.getByText('正在整理会议纪要…')).toBeInTheDocument();
  });

  it('renders localized labelZh for ConnectorAuthModal credential fields under zh-CN', () => {
    useSessionStore.setState({ lang: 'zh-CN' });

    render(
      <ConnectorAuthModal
        open
        onClose={vi.fn()}
        target={{
          id: 'custom-conn',
          name: 'Custom App',
          catalogItem: {
            id: 'custom-conn',
            name: 'Custom App',
            category: 'productivity',
            connectionMode: 'token',
            authFields: [
              {
                key: 'apiKey',
                label: 'API Key',
                labelZh: '接口密钥',
                type: 'password',
                required: true,
              },
            ],
          } as never,
        }}
      />,
    );

    expect(screen.getByText('接口密钥 *')).toBeInTheDocument();
  });
});

describe('4. MicrophoneSettingsSection.startMicTest unmount and re-entry cleanup', () => {
  it('stops acquired MediaStream tracks and avoids leaking AudioContext/RAF when unmounted while getUserMedia is pending', async () => {
    const origMediaDevices = navigator.mediaDevices;
    const origAudioCtx = (window as unknown as { AudioContext?: unknown }).AudioContext;
    const origRaf = window.requestAnimationFrame;

    let resolveStream!: (s: MediaStream) => void;
    const getUserMedia = vi.fn(
      () =>
        new Promise<MediaStream>((resolve) => {
          resolveStream = resolve;
        }),
    );
    const enumerateDevices = vi.fn().mockResolvedValue([]);

    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia,
        enumerateDevices,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
    });

    const audioCtxConstructed = vi.fn();
    class SpyAudioContext {
      state = 'running';
      close = vi.fn().mockResolvedValue(undefined);
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
      createAnalyser = vi.fn(() => ({
        fftSize: 512,
        getFloatTimeDomainData: vi.fn(),
      }));
      constructor() {
        audioCtxConstructed();
      }
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = SpyAudioContext;
    const rafSpy = vi.fn(() => 1);
    window.requestAnimationFrame = rafSpy;

    const trackStop = vi.fn();
    const fakeStream = {
      getTracks: () => [{ stop: trackStop, label: 'USB Mic' }],
      getAudioTracks: () => [{ stop: trackStop, label: 'USB Mic' }],
    } as unknown as MediaStream;

    try {
      const { unmount } = render(<NotificationsSettingsPanel />);
      fireEvent.click(screen.getByTestId('settings-mic-test-btn'));
      expect(getUserMedia).toHaveBeenCalledTimes(1);

      // Unmount while acquireMicStream is still pending
      unmount();

      await act(async () => {
        resolveStream(fakeStream);
        await Promise.resolve();
      });

      expect(trackStop).toHaveBeenCalledTimes(1);
      expect(audioCtxConstructed).not.toHaveBeenCalled();
      expect(rafSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(navigator, 'mediaDevices', {
        value: origMediaDevices,
        configurable: true,
      });
      (window as unknown as { AudioContext?: unknown }).AudioContext = origAudioCtx;
      window.requestAnimationFrame = origRaf;
    }
  });

  it('stops superseded stream when a second mic test starts before the first getUserMedia resolves', async () => {
    const origMediaDevices = navigator.mediaDevices;
    const origAudioCtx = (window as unknown as { AudioContext?: unknown }).AudioContext;
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;

    const resolvers: Array<(s: MediaStream) => void> = [];
    const getUserMedia = vi.fn(
      () =>
        new Promise<MediaStream>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const enumerateDevices = vi.fn().mockResolvedValue([]);

    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia,
        enumerateDevices,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
    });

    const closeFns: Array<ReturnType<typeof vi.fn>> = [];
    class SpyAudioContext {
      state = 'running';
      close = vi.fn().mockResolvedValue(undefined);
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
      createAnalyser = vi.fn(() => ({
        fftSize: 512,
        getFloatTimeDomainData: vi.fn(),
      }));
      constructor() {
        closeFns.push(this.close);
      }
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = SpyAudioContext;
    window.requestAnimationFrame = vi.fn(() => 42);
    window.cancelAnimationFrame = vi.fn();

    const firstStop = vi.fn();
    const secondStop = vi.fn();
    const stream1 = {
      getTracks: () => [{ stop: firstStop, label: 'Mic 1' }],
      getAudioTracks: () => [{ stop: firstStop, label: 'Mic 1' }],
    } as unknown as MediaStream;
    const stream2 = {
      getTracks: () => [{ stop: secondStop, label: 'Mic 2' }],
      getAudioTracks: () => [{ stop: secondStop, label: 'Mic 2' }],
    } as unknown as MediaStream;

    try {
      const { unmount } = render(<NotificationsSettingsPanel />);
      const btn = screen.getByTestId('settings-mic-test-btn');

      // Start first test, then trigger a second start while first is still pending
      fireEvent.click(btn);
      fireEvent.click(btn);
      expect(getUserMedia).toHaveBeenCalledTimes(2);

      // Resolve superseded first stream — must be stopped immediately without opening AudioContext
      await act(async () => {
        resolvers[0]!(stream1);
        await Promise.resolve();
      });
      expect(firstStop).toHaveBeenCalledTimes(1);
      expect(closeFns).toHaveLength(0);

      // Resolve active second stream — starts active test
      await act(async () => {
        resolvers[1]!(stream2);
        await Promise.resolve();
      });
      await waitFor(() => expect(screen.getByTestId('settings-mic-level-bar')).toBeInTheDocument());
      expect(secondStop).not.toHaveBeenCalled();
      expect(closeFns).toHaveLength(1);

      unmount();
      expect(secondStop).toHaveBeenCalledTimes(1);
      expect(closeFns[0]).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(navigator, 'mediaDevices', {
        value: origMediaDevices,
        configurable: true,
      });
      (window as unknown as { AudioContext?: unknown }).AudioContext = origAudioCtx;
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
    }
  });
});

describe('5. Deep-link mcp-bridge routing and Group chat More menu voice-call gating', () => {
  it('routes mcp-bridge deep links to mcp-bridge while keeping mcp/connectors mapped to connectors', () => {
    expect(mapDeepLinkAnchor('mcp-bridge')).toBe('mcp-bridge');
    expect(mapDeepLinkAnchor('MCP-Bridge')).toBe('mcp-bridge');
    expect(mapDeepLinkAnchor('mcp')).toBe('connectors');
    expect(mapDeepLinkAnchor('connectors')).toBe('connectors');
    expect(mapDeepLinkAnchor('connected-apps')).toBe('connectors');
  });

  it('hides 1:1 Voice call in ChatPane More menu for group chats and shows it for 1:1 bots', () => {
    vi.spyOn(api, 'getSuggestions').mockResolvedValue({ enabled: false } as never);
    const origOpenChat = useChatStore.getState().openChat;
    const origRefreshTail = useChatStore.getState().refreshTail;
    useChatStore.setState({
      openChat: vi.fn(async () => undefined),
      refreshTail: vi.fn(async () => undefined),
    });

    const groupAgent = makeAgent('grp-1', 'Design Squad', {
      isGroup: true,
      memberIds: ['bot-a', 'bot-b'],
    });
    const soloAgent = makeAgent('bot-a', 'Solo Bot', { isGroup: false });

    useRosterStore.setState({
      agents: [groupAgent, soloAgent],
      selectedAgentId: groupAgent.id,
    });

    try {
      const { rerender } = render(<ChatPane />);
      expect(screen.queryByTestId('chat-header-phone-btn')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('chat-more-btn'));
      expect(screen.getByTestId('chat-more-menu')).toBeInTheDocument();
      expect(screen.queryByTestId('chat-voice-btn')).not.toBeInTheDocument();

      // Switch to 1:1 bot: both header phone button and More menu Voice call item are shown
      act(() => {
        useRosterStore.setState({ selectedAgentId: soloAgent.id });
      });
      rerender(<ChatPane />);
      expect(screen.getByTestId('chat-header-phone-btn')).toBeInTheDocument();

      // Ensure menu is open for solo agent
      if (!screen.queryByTestId('chat-more-menu')) {
        fireEvent.click(screen.getByTestId('chat-more-btn'));
      }
      expect(screen.getByTestId('chat-voice-btn')).toBeInTheDocument();
    } finally {
      useChatStore.setState({
        openChat: origOpenChat,
        refreshTail: origRefreshTail,
      });
    }
  });
});
