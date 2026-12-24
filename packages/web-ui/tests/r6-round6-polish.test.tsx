import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { Composer } from '@/components/chat/Composer';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { sanitizeDiskPressure, useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

const scrollToIndexSpy = vi.fn();
let latestVirtuosoProps: {
  firstItemIndex?: number;
  rangeChanged?: (range: { startIndex: number; endIndex: number }) => void;
} = {};

vi.mock('react-virtuoso', () => ({
  Virtuoso: React.forwardRef(
    (
      props: {
        data?: unknown[];
        firstItemIndex?: number;
        rangeChanged?: (range: { startIndex: number; endIndex: number }) => void;
        itemContent?: (index: number, item: unknown) => React.ReactNode;
        className?: string;
        scrollerRef?: (el: HTMLElement | Window | null) => void;
      },
      ref: React.Ref<{ scrollToIndex: typeof scrollToIndexSpy }>,
    ) => {
      latestVirtuosoProps = {
        firstItemIndex: props.firstItemIndex,
        rangeChanged: props.rangeChanged,
      };
      React.useImperativeHandle(ref, () => ({
        scrollToIndex: scrollToIndexSpy,
      }));
      const base = props.firstItemIndex ?? 0;
      return (
        <div
          data-testid="mock-virtuoso"
          ref={(el) => {
            props.scrollerRef?.(el);
          }}
          className={props.className}
        >
          {(props.data ?? []).map((item, idx) => (
            <React.Fragment key={idx}>{props.itemContent?.(base + idx, item)}</React.Fragment>
          ))}
        </div>
      );
    },
  ),
}));

function makeAgent(id: string, name: string, patch: Partial<AgentSummary> = {}): AgentSummary {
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
    ...patch,
  };
}

function makeMessage(id: string, seq: number, text: string): TolerantTranscriptEntry {
  return {
    id,
    seq,
    kind: 'message',
    role: seq % 2 === 1 ? 'user' : 'assistant',
    content: text,
    timestampMs: 1_700_000_000_000 + seq * 1000,
  };
}

describe('Round 6 Track B Polish (B1, B2)', () => {
  beforeEach(() => {
    localStorage.clear();
    scrollToIndexSpy.mockClear();
    latestVirtuosoProps = {};
    vi.restoreAllMocks();

    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-r6',
      lang: 'en',
      appearance: 'light',
      connectionState: 'open',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
    });
    useRosterStore.setState({ agents: [], selectedAgentId: null });
    useUiStore.setState({
      toasts: [],
      pendingJumpEntryId: null,
      composerSuggestionsVisible: false,
    });
    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: {},
      loadingInitialByAgent: {},
      loadingOlderByAgent: {},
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
  });

  it('B1: shows top "Jump to unread" pill when unread divider is above visibleRange, scrolls + highlights on click, and resets on agent change', async () => {
    const botA = makeAgent('bot-a', 'Alpha');
    const botB = makeAgent('bot-b', 'Beta');
    const entriesA = [
      makeMessage('a-1', 1, 'First'),
      makeMessage('a-2', 2, 'First unread'),
      makeMessage('a-3', 3, 'Third'),
      makeMessage('a-4', 4, 'Fourth'),
    ];
    const entriesB = [
      makeMessage('b-1', 1, 'B one'),
      makeMessage('b-2', 2, 'B unread'),
      makeMessage('b-3', 3, 'B three'),
    ];

    useRosterStore.setState({ agents: [botA, botB], selectedAgentId: 'bot-a' });
    useChatStore.setState({
      entriesByAgent: { 'bot-a': entriesA, 'bot-b': entriesB },
      unreadDividerEntryIdByAgent: { 'bot-a': 'a-2', 'bot-b': 'b-1' },
    });

    const { rerender } = render(
      <TranscriptList agentId="bot-a" isGroup={false} onOpenToolDrawer={vi.fn()} />,
    );

    // Before rangeChanged fires, pill is hidden.
    expect(screen.queryByTestId('chat-jump-unread-btn')).toBeNull();

    const baseIndex = latestVirtuosoProps.firstItemIndex ?? 0;
    expect(baseIndex).toBeGreaterThan(0);

    // When visibleRange starts at index 2 (past unreadDividerIdx === 1), pill renders.
    act(() => {
      latestVirtuosoProps.rangeChanged?.({
        startIndex: baseIndex + 2,
        endIndex: baseIndex + 3,
      });
    });

    const jumpBtn = screen.getByTestId('chat-jump-unread-btn');
    expect(jumpBtn).toHaveTextContent('Jump to unread');

    await userEvent.click(jumpBtn);
    expect(scrollToIndexSpy).toHaveBeenCalledWith({
      index: 1,
      align: 'center',
      behavior: 'smooth',
    });
    expect(screen.getByTestId('transcript-entry-a-2')).toHaveAttribute('data-highlighted', 'true');

    // Scrolling back up so divider index 1 is visible hides the pill.
    act(() => {
      latestVirtuosoProps.rangeChanged?.({
        startIndex: baseIndex + 1,
        endIndex: baseIndex + 3,
      });
    });
    expect(screen.queryByTestId('chat-jump-unread-btn')).toBeNull();

    // Move range below divider again, then switch agentId -> visibleRange resets cleanly.
    act(() => {
      latestVirtuosoProps.rangeChanged?.({
        startIndex: baseIndex + 2,
        endIndex: baseIndex + 3,
      });
    });
    expect(screen.getByTestId('chat-jump-unread-btn')).toBeInTheDocument();

    rerender(<TranscriptList agentId="bot-b" isGroup={false} onOpenToolDrawer={vi.fn()} />);
    expect(screen.queryByTestId('chat-jump-unread-btn')).toBeNull();
  });

  it('B2a: displays "@ to mention" placeholder in group chat composer and standard placeholder in 1-on-1 chat', () => {
    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      frequentSuggestions: [],
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'en',
      agentId: 'grp-1',
      requestId: 'r-1',
      historyId: 'h-1',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });

    const groupBot = makeAgent('grp-1', 'Design Squad', {
      isGroup: true,
      memberIds: ['bot-1', 'bot-2'],
    });
    const soloBot = makeAgent('bot-1', 'Alpha', { isGroup: false });

    useRosterStore.setState({ agents: [groupBot, soloBot], selectedAgentId: 'grp-1' });
    const { rerender } = render(<Composer agent={groupBot} />);
    expect(screen.getByTestId('composer-input')).toHaveAttribute(
      'placeholder',
      'Message Design Squad · @ to mention',
    );

    rerender(<Composer agent={soloBot} />);
    expect(screen.getByTestId('composer-input')).toHaveAttribute('placeholder', 'Message Alpha');
  });

  it('R8: ignores empty or 0-MB disk pressure telemetry and suppresses unread divider on already-read chats', async () => {
    expect(sanitizeDiskPressure(null)).toBeNull();
    expect(sanitizeDiskPressure({})).toBeNull();
    expect(sanitizeDiskPressure({ level: 'warn', freeBytes: 0, totalBytes: 0 })).toBeNull();
    expect(sanitizeDiskPressure({ level: 'ok', freeBytes: 1024, totalBytes: 2048 })).toBeNull();
    expect(sanitizeDiskPressure({ level: 'warn', active: false, freeBytes: 1024, totalBytes: 2048 })).toBeNull();
    expect(sanitizeDiskPressure({ level: 'critical', freeBytes: 512 * 1024 * 1024, totalBytes: 10 * 1024 * 1024 * 1024 })).toEqual({
      level: 'critical',
      freeBytes: 512 * 1024 * 1024,
      totalBytes: 10 * 1024 * 1024 * 1024,
    });

    vi.spyOn(api, 'openAgentWindowed').mockResolvedValue({
      entries: [
        {
          id: 'msg-older',
          kind: 'message',
          role: 'assistant',
          content: 'Already read reply',
          timestampMs: 5000,
        },
      ],
      nextBeforeSeq: null,
    });
    vi.spyOn(api, 'markAgentRead').mockResolvedValue(null as never);
    vi.spyOn(api, 'markAgentViewed').mockResolvedValue(null as never);

    useRosterStore.setState({
      agents: [
        makeAgent('bot-read', 'ReadBot', { hasUnread: false, unreadCount: 0, lastViewedAt: 1000 }),
      ],
    });
    await useChatStore.getState().openChat('bot-read');
    expect(useChatStore.getState().unreadDividerEntryIdByAgent['bot-read']).toBeNull();
  });

  it('Round 9: WeatherCard toggles °C/°F, FinanceHoldingsCard renders donut, XPostCard renders quote/media, StageViewerPane renders Mermaid SVG, and 5-point VNC probe validates pixels', async () => {
    const { WeatherCard } = await import('@/components/chat/cards/WeatherCard');
    const { FinanceHoldingsCard } = await import('@/components/chat/cards/FinanceCards');
    const { XPostCard } = await import('@/components/chat/cards/XPostCard');
    const { StageViewerPane } = await import('@/components/stage/StageViewers');
    const { hasFivePointFirstPaint } = await import('@/components/computer/vnc-helpers');

    const { rerender } = render(
      React.createElement(WeatherCard, {
        title: 'Hangzhou',
        data: {
          location: 'Hangzhou',
          condition: '中雨',
          temp: 5,
          high: 6,
          low: 3,
          unit: 'C',
          forecast: [
            { day: 'Sat', condition: 'Rain', high: 7, low: 2 },
            { day: 'Sun', condition: 'Clear', high: 10, low: 4 },
          ],
        },
      }),
    );
    expect(screen.getByTestId('weather-unit-toggle')).toHaveTextContent('°C');
    fireEvent.click(screen.getByTestId('weather-unit-toggle'));
    expect(screen.getByTestId('weather-unit-toggle')).toHaveTextContent('°F');
    expect(screen.getByTestId('rich-card-weather')).toHaveTextContent('41');

    rerender(
      React.createElement(FinanceHoldingsCard, {
        cardType: 'finance-holdings',
        title: 'Core Portfolio',
        data: {
          holdings: [
            { symbol: 'NVDA', value: 6000 },
            { symbol: 'AAPL', value: 4000 },
          ],
        },
      }),
    );
    expect(screen.getByTestId('finance-spending-donut')).toBeInTheDocument();

    rerender(
      React.createElement(XPostCard, {
        cardType: 'x-post',
        data: {
          authorName: 'RokBot',
          handle: '@rokbot',
          text: 'Hello world',
          quotedPost: { authorName: 'Origin', handle: 'origin', text: 'Quoted content' },
          media: [{ url: 'https://example.com/a.png' }],
        },
      }),
    );
    expect(screen.getByTestId('rich-card-x-post')).toHaveTextContent('Quoted content');

    rerender(
      React.createElement(StageViewerPane, {
        item: {
          id: 'm1',
          kind: 'mermaid',
          title: 'Arch Flow',
          content: 'flowchart LR\nA[Host] --> B[Client]',
        },
      }),
    );
    expect(screen.getByTestId('stage-mermaid-svg').innerHTML).toContain('<svg');

    expect(
      hasFivePointFirstPaint([
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
      ]),
    ).toBe(false);
    expect(
      hasFivePointFirstPaint([
        [20, 40, 80, 255],
        [200, 210, 220, 255],
        [20, 40, 80, 255],
        [20, 40, 80, 255],
        [255, 255, 255, 255],
      ]),
    ).toBe(true);
  });

  it('R10: HiddenCallButton renders callee avatar and NotificationsDrawer keeps unread badges when opened', async () => {
    const { HiddenCallButton } = await import('@/components/chat/VoiceCallOverlay');
    const { NotificationsDrawer } = await import('@/components/workspace/NotificationsDrawer');
    vi.spyOn(api, 'getActivityInbox').mockResolvedValue([] as never);
    const markAllSpy = vi.spyOn(api, 'markNotificationsReadAll').mockResolvedValue({ ok: true } as never);

    useRosterStore.setState({
      agents: [
        {
          id: 'main',
          name: 'RokBot',
          avatarShape: 'blob',
          avatarColor: '#2563EB',
          createdAtMs: 1,
          updatedAtMs: 1,
        } as AgentSummary,
      ],
    });
    useUiStore.setState({
      voiceCallAgentId: 'main',
      voiceCallElapsedSec: 12,
      voiceCallPhase: 'live',
      notificationsOpen: true,
    });
    useSessionStore.setState({
      notifications: [
        {
          id: 'n1',
          agentId: 'main',
          title: 'Ping',
          body: 'Unread ping body',
          createdAtMs: 1000,
        } as never,
      ],
      unreadNotificationIds: ['n1'],
      unreadNotificationCount: 1,
    });

    render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(HiddenCallButton, null),
        React.createElement(NotificationsDrawer, null),
      ),
    );

    const callBtn = screen.getByTestId('hidden-call-button');
    expect(callBtn).toHaveAttribute('title', expect.stringContaining('RokBot'));
    expect(screen.getByText('Ping')).toBeInTheDocument();
    expect(useSessionStore.getState().unreadNotificationIds).toContain('n1');
    expect(markAllSpy).not.toHaveBeenCalled();

    useUiStore.setState({ voiceCallAgentId: null, notificationsOpen: false });
  });

  it('R11: legacy host 404 fallbacks for getModelSummary, getModelConfig, searchMessages, searchMedia', async () => {
    const { TransportError } = await import('@/transport/transport');
    const reqSpy = vi.spyOn(api.transport, 'request').mockRejectedValue(new TransportError('Not Found', 404));
    const rpcSpy = vi.spyOn(api.transport, 'rpc').mockRejectedValue(new TransportError('Not Found', 404));

    const summary = await api.getModelSummary();
    expect(summary.ok).toBe(false);
    expect(summary.profiles).toEqual([]);

    const cfg = await api.getModelConfig();
    expect(cfg.ok).toBe(false);
    expect(cfg.configured).toBe(false);

    const msgs = await api.searchMessages('hello');
    expect(msgs.ok).toBe(false);
    expect(msgs.items).toEqual([]);

    const media = await api.searchMedia({ query: 'chart' });
    expect(media.items).toEqual([]);

    reqSpy.mockRestore();
    rpcSpy.mockRestore();
  });

  it('R12: WeatherCard renders low~high headline temperature instead of -- when currentTemp is omitted', async () => {
    const { WeatherCard } = await import('@/components/chat/cards/WeatherCard');
    render(
      React.createElement(WeatherCard, {
        data: {
          location: 'Hangzhou',
          condition: 'Light Rain',
          high: 6,
          low: 3,
          unit: 'C',
        },
      }),
    );
    expect(screen.getByTestId('rich-card-weather')).toHaveTextContent('3~6°C');
  });
});
