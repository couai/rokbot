import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { Composer } from '@/components/chat/Composer';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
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

describe('Challenger R6 Web Probes (B1, B2)', () => {
  beforeEach(() => {
    localStorage.clear();
    scrollToIndexSpy.mockClear();
    latestVirtuosoProps = {};
    vi.restoreAllMocks();

    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-challenger-r6',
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

  it('B1: handles Virtuoso firstItemIndex = 100_000 boundaries (startIndex 100_005 -> shown, 100_002 -> hidden, 100_001 -> hidden) and prepend shifts', async () => {
    const bot = makeAgent('bot-virt', 'VirtBot');
    const entries = [
      makeMessage('m-1', 10, 'One'),
      makeMessage('m-2', 11, 'Two'),
      makeMessage('m-3', 12, 'Unread starts here'), // unreadDividerIdx = 2
      makeMessage('m-4', 13, 'Four'),
      makeMessage('m-5', 14, 'Five'),
      makeMessage('m-6', 15, 'Six'),
      makeMessage('m-7', 16, 'Seven'),
    ];

    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-virt' });
    useChatStore.setState({
      entriesByAgent: { 'bot-virt': entries },
      unreadDividerEntryIdByAgent: { 'bot-virt': 'm-3' },
    });

    render(<TranscriptList agentId="bot-virt" isGroup={false} onOpenToolDrawer={vi.fn()} />);

    expect(latestVirtuosoProps.firstItemIndex).toBe(100_000);
    expect(screen.queryByTestId('chat-jump-unread-btn')).toBeNull();

    // rangeChanged startIndex = 100_005 -> normalized 5 > unreadDividerIdx (2) -> pill appears
    act(() => {
      latestVirtuosoProps.rangeChanged?.({ startIndex: 100_005, endIndex: 100_006 });
    });
    const pill = screen.getByTestId('chat-jump-unread-btn');
    expect(pill).toBeInTheDocument();

    // Clicking pill scrolls to 0-based unreadDividerIdx === 2 (NOT 100_002) and highlights m-3
    await userEvent.click(pill);
    expect(scrollToIndexSpy).toHaveBeenCalledWith({
      index: 2,
      align: 'center',
      behavior: 'smooth',
    });
    expect(screen.getByTestId('transcript-entry-m-3')).toHaveAttribute('data-highlighted', 'true');
    expect(screen.getByTestId('chat-jump-to-bottom')).toBeInTheDocument();

    // Boundary: startIndex = 100_003 (normalized 3 > 2) -> still shown
    act(() => {
      latestVirtuosoProps.rangeChanged?.({ startIndex: 100_003, endIndex: 100_006 });
    });
    expect(screen.getByTestId('chat-jump-unread-btn')).toBeInTheDocument();

    // Exact boundary: startIndex = 100_002 (normalized 2 === unreadDividerIdx) -> hidden
    act(() => {
      latestVirtuosoProps.rangeChanged?.({ startIndex: 100_002, endIndex: 100_006 });
    });
    expect(screen.queryByTestId('chat-jump-unread-btn')).toBeNull();

    // Above boundary: startIndex = 100_001 (normalized 1 < 2) -> hidden
    act(() => {
      latestVirtuosoProps.rangeChanged?.({ startIndex: 100_001, endIndex: 100_006 });
    });
    expect(screen.queryByTestId('chat-jump-unread-btn')).toBeNull();

    // Prepend 2 older entries -> firstItemIndex shifts to 99_998, unreadDividerIdx shifts to 4
    act(() => {
      useChatStore.setState({
        entriesByAgent: {
          'bot-virt': [makeMessage('m-0a', 8, 'Older A'), makeMessage('m-0b', 9, 'Older B'), ...entries],
        },
      });
    });
    expect(latestVirtuosoProps.firstItemIndex).toBe(99_998);

    // rangeChanged startIndex = 100_003 -> normalized 100_003 - 99_998 = 5 > 4 -> pill appears
    act(() => {
      latestVirtuosoProps.rangeChanged?.({ startIndex: 100_003, endIndex: 100_008 });
    });
    expect(screen.getByTestId('chat-jump-unread-btn')).toBeInTheDocument();

    // rangeChanged startIndex = 100_002 -> normalized 100_002 - 99_998 = 4 === unreadDividerIdx -> pill disappears
    act(() => {
      latestVirtuosoProps.rangeChanged?.({ startIndex: 100_002, endIndex: 100_008 });
    });
    expect(screen.queryByTestId('chat-jump-unread-btn')).toBeNull();
  });

  it('B2: renders localized group mention placeholder in both inline and expanded Composer, and omits it for 1-on-1 bots', async () => {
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
      lang: 'zh',
      agentId: 'grp-zh',
      requestId: 'r-zh',
      historyId: 'h-zh',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });

    useSessionStore.setState({ lang: 'zh' });
    const groupBot = makeAgent('grp-zh', '研发群', { isGroup: true, memberIds: ['b1', 'b2'] });
    const soloBot = makeAgent('b1', '小助手', { isGroup: false });
    useRosterStore.setState({ agents: [groupBot, soloBot], selectedAgentId: 'grp-zh' });

    const { rerender } = render(<Composer agent={groupBot} />);
    expect(screen.getByTestId('composer-input')).toHaveAttribute(
      'placeholder',
      '给 研发群 发消息 · @ 提及成员',
    );

    // Populate 4 lines so the fullscreen expand toggle appears, then open expanded editor
    act(() => {
      useChatStore.getState().setDraftText('grp-zh', 'line1\nline2\nline3\nline4');
    });
    await userEvent.click(screen.getByTestId('composer-expand-btn'));
    expect(screen.getByTestId('composer-fullscreen-input')).toHaveAttribute(
      'placeholder',
      '给 研发群 发消息 · @ 提及成员',
    );

    rerender(<Composer agent={soloBot} />);
    expect(screen.getByTestId('composer-input')).toHaveAttribute('placeholder', '给 小助手 发消息');
  });
});
