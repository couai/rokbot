import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { ChatPane } from '@/components/chat/ChatPane';
import {
  TranscriptList,
  findJumpTargetInTranscript,
  type VirtuosoRowItem,
} from '@/components/chat/TranscriptList';
import { jumpToTranscriptEntry } from '@/components/workspace/SearchDialog';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

const scrollToIndexSpy = vi.fn();
let lastVirtuosoProps: Record<string, unknown> | null = null;

vi.mock('react-virtuoso', () => {
  const ReactActual = require('react');
  return {
    Virtuoso: ReactActual.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
      lastVirtuosoProps = props;
      ReactActual.useImperativeHandle(ref, () => ({
        scrollToIndex: scrollToIndexSpy,
      }));
      const scrollerRef = props.scrollerRef as ((el: HTMLElement | null) => void) | undefined;
      const data = (props.data as unknown[]) ?? [];
      const itemContent = props.itemContent as (idx: number, item: unknown) => React.ReactNode;
      const computeItemKey = props.computeItemKey as ((idx: number, item: unknown) => string) | undefined;
      const firstItemIndex = (props.firstItemIndex as number) ?? 0;
      return ReactActual.createElement(
        'div',
        {
          'data-testid': 'mock-virtuoso',
          ref: (el: HTMLDivElement | null) => {
            if (el) {
              Object.defineProperty(el, 'scrollHeight', { value: 1600, configurable: true });
              Object.defineProperty(el, 'clientHeight', { value: 500, configurable: true });
              Object.defineProperty(el, 'scrollTop', { value: 1100, writable: true, configurable: true });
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
              { key: computeItemKey ? computeItemKey(firstItemIndex + i, item) : String(i) },
              itemContent(firstItemIndex + i, item),
            ),
          ),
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
    isGroup: false,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastActivityAt: Date.now(),
    lastViewedAt: Date.now(),
  } as AgentSummary;
}

describe('r80 search jump reliability', () => {
  beforeEach(() => {
    scrollToIndexSpy.mockClear();
    lastVirtuosoProps = null;
    useSessionStore.setState({ lang: 'zh', authenticated: true });
    useRosterStore.setState({ agents: [], selectedAgentId: null });
    useUiStore.setState({
      workspaceMode: 'chat',
      agentExchangeTarget: null,
      pendingJumpEntryId: null,
      pendingJumpSeq: 0,
    });
    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: {},
      loadingInitialByAgent: {},
      openingWindowByAgent: {},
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
    vi.restoreAllMocks();
  });

  it('preserves pendingJumpEntryId while cached bot awaits openAgentWindowed metadata, then paginates and jumps', async () => {
    const latest: TolerantTranscriptEntry = {
      id: 'new-100',
      seq: 100,
      kind: 'message',
      role: 'assistant',
      content: 'Latest cached reply',
      timestampMs: 2000,
    };
    const oldHit: TolerantTranscriptEntry = {
      id: 'old-hit',
      seq: 42,
      kind: 'message',
      role: 'assistant',
      content: 'Exact needle match',
      timestampMs: 1000,
    };

    const windowSpy = vi
      .spyOn(api, 'getAgentTranscriptWindow')
      .mockResolvedValueOnce({ entries: [oldHit], nextBeforeSeq: null });

    useChatStore.setState({
      entriesByAgent: { 'bot-cached': [latest] },
      nextBeforeSeqByAgent: {}, // NOT populated yet by openChat
      loadingInitialByAgent: { 'bot-cached': false },
      openingWindowByAgent: { 'bot-cached': true },
    });
    useUiStore.getState().setPendingJumpEntryId('old-hit');

    render(
      <TranscriptList
        agentId="bot-cached"
        isGroup={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    // Must NOT wipe pendingJumpEntryId while openAgentWindowed is still in flight
    await act(async () => {
      await Promise.resolve();
    });
    expect(useUiStore.getState().pendingJumpEntryId).toBe('old-hit');
    expect(windowSpy).not.toHaveBeenCalled();

    // Once openChat finishes and sets nextBeforeSeq + openingWindow=false, pagination & jump complete
    act(() => {
      useChatStore.setState({
        nextBeforeSeqByAgent: { 'bot-cached': 90 },
        openingWindowByAgent: { 'bot-cached': false },
      });
    });

    await waitFor(() => {
      expect(windowSpy).toHaveBeenCalledTimes(1);
      expect(scrollToIndexSpy).toHaveBeenCalledWith({
        index: 0,
        align: 'center',
        behavior: 'smooth',
      });
    });
    expect(screen.getByTestId('transcript-entry-old-hit')).toHaveAttribute('data-highlighted', 'true');
    expect(useUiStore.getState().pendingJumpEntryId).toBeNull();
  });

  it('protects jump scroll against immediate atBottomStateChange(true) and keep-alive reactivation bottom-pin', async () => {
    const entries: TolerantTranscriptEntry[] = [
      { id: 'm1', seq: 1, kind: 'message', role: 'user', content: 'First', timestampMs: 1000 },
      { id: 'm2', seq: 2, kind: 'message', role: 'assistant', content: 'Second', timestampMs: 2000 },
      { id: 'm3', seq: 3, kind: 'message', role: 'assistant', content: 'Third', timestampMs: 3000 },
    ];
    useChatStore.setState({
      entriesByAgent: { 'bot-jump': entries },
      nextBeforeSeqByAgent: { 'bot-jump': null },
      loadingInitialByAgent: { 'bot-jump': false },
    });
    useUiStore.getState().setPendingJumpEntryId('m1');

    const { rerender } = render(
      <TranscriptList
        agentId="bot-jump"
        isGroup={false}
        isActive={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    scrollToIndexSpy.mockClear();

    // Become active with pendingJumpEntryId -> must jump centered to m1, NEVER scrollToBottom
    rerender(
      <TranscriptList
        agentId="bot-jump"
        isGroup={false}
        isActive={true}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(scrollToIndexSpy).toHaveBeenCalledWith({
        index: 0,
        align: 'center',
        behavior: 'smooth',
      });
    });
    expect(scrollToIndexSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ index: 2, align: 'end' }),
    );

    // Firing atBottomStateChange(true) during jump protection must NOT snap back to pinned-bottom
    const atBottomStateChange = lastVirtuosoProps?.atBottomStateChange as
      | ((bottom: boolean) => void)
      | undefined;
    expect(typeof atBottomStateChange).toBe('function');
    act(() => {
      atBottomStateChange?.(true);
    });
    const scroller = screen.getByTestId('mock-virtuoso');
    expect(scroller).toBeInTheDocument();
    expect(screen.getByTestId('transcript-entry-m1')).toHaveAttribute('data-highlighted', 'true');
  });

  it('jumpToTranscriptEntry exits workbench and exchange drawer and bumps pendingJumpSeq on repeat clicks', () => {
    useRosterStore.setState({ agents: [makeAgent('b1', 'Bot1')], selectedAgentId: 'b1' });
    useUiStore.setState({
      workspaceMode: 'workbench',
      agentExchangeTarget: { agentId: 'b1', peerAgentId: 'b2', peerName: 'Bot2' } as never,
      pendingJumpEntryId: null,
      pendingJumpSeq: 0,
    });

    jumpToTranscriptEntry('b1', 'entry-9');
    expect(useUiStore.getState().workspaceMode).toBe('chat');
    expect(useUiStore.getState().agentExchangeTarget).toBeNull();
    expect(useUiStore.getState().pendingJumpEntryId).toBe('entry-9');
    expect(useUiStore.getState().pendingJumpSeq).toBe(1);

    // Clicking the same entry again must still bump pendingJumpSeq
    useUiStore.getState().setPendingJumpEntryId(null);
    jumpToTranscriptEntry('b1', 'entry-9');
    expect(useUiStore.getState().pendingJumpSeq).toBe(2);
  });

  it('in-chat ChatFindBar does not re-search or reset findIndex when entries change', async () => {
    vi.useFakeTimers();
    try {
      const bot = makeAgent('bot-find', 'Finder');
      useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-find' });
      useChatStore.setState({
        entriesByAgent: {
          'bot-find': [
            { id: 'h2', seq: 20, kind: 'message', role: 'assistant', content: 'needle 2', timestampMs: 2000 },
          ],
        },
        nextBeforeSeqByAgent: { 'bot-find': 10 },
        loadingInitialByAgent: { 'bot-find': false },
        openChat: vi.fn().mockResolvedValue(undefined),
      });
      vi.spyOn(api, 'getSuggestions').mockResolvedValue({
        enabled: false,
        aiEnabled: false,
        quickPhrases: [],
        aiSuggestions: [],
        suggestions: [],
        items: [],
        source: 'disabled',
        cached: false,
        lang: 'zh',
        agentId: 'bot-find',
        requestId: 'r1',
        historyId: 'h1',
      });
      vi.spyOn(api, 'getVoiceOptions').mockResolvedValue({
        voices: [],
        defaults: { voiceId: '', speed: 1 },
      });
      const searchSpy = vi.spyOn(api, 'searchConversation').mockResolvedValue({
        ok: true,
        query: 'needle',
        items: [
          { entryId: 'h2', snippet: 'needle 2', timestampMs: 2000 },
          { entryId: 'h1', snippet: 'needle 1', timestampMs: 1000 },
        ],
        matches: [],
      });

      render(<ChatPane />);
      fireEvent.click(screen.getByTestId('chat-search-btn'));
      fireEvent.change(screen.getByTestId('chat-find-input'), { target: { value: 'needle' } });

      await act(async () => {
        vi.advanceTimersByTime(250);
        await Promise.resolve();
      });
      expect(searchSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('chat-find-count')).toHaveTextContent('1/2');

      // Step to hit #2
      fireEvent.click(screen.getByTestId('chat-find-next'));
      expect(screen.getByTestId('chat-find-count')).toHaveTextContent('2/2');
      expect(useUiStore.getState().pendingJumpEntryId).toBe('h1');

      // Prepend older entries (as loadOlder does) -> must NOT re-run searchConversation or reset to 1/2
      act(() => {
        useChatStore.setState({
          entriesByAgent: {
            'bot-find': [
              { id: 'h1', seq: 10, kind: 'message', role: 'assistant', content: 'needle 1', timestampMs: 1000 },
              { id: 'h2', seq: 20, kind: 'message', role: 'assistant', content: 'needle 2', timestampMs: 2000 },
            ],
          },
          nextBeforeSeqByAgent: { 'bot-find': null },
        });
      });

      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
      });

      expect(searchSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('chat-find-count')).toHaveTextContent('2/2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('findJumpTargetInTranscript falls back to nearest visible row for hidden tool-result entries', () => {
    const entries: TolerantTranscriptEntry[] = [
      { id: 'm1', seq: 1, kind: 'message', role: 'user', content: 'Run tool', timestampMs: 1000 },
      { id: 'tr-hidden', seq: 2, kind: 'tool-result', toolCallId: 'tc-1', output: 'ok', timestampMs: 1001 } as TolerantTranscriptEntry,
      { id: 'm2', seq: 3, kind: 'message', role: 'assistant', content: 'Done!', timestampMs: 1002 },
    ];
    const renderItems: VirtuosoRowItem[] = [
      { kind: 'entry', entry: entries[0]! },
      { kind: 'entry', entry: entries[2]! },
    ];

    expect(findJumpTargetInTranscript(renderItems, entries, 'tr-hidden')).toEqual({
      index: 1,
      highlightId: 'm2',
    });
  });
});
