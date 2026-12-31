import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { ChatPane } from '@/components/chat/ChatPane';
import { Composer } from '@/components/chat/Composer';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import * as desktopBridge from '@/transport/desktop-bridge';

const entryRenderCounts = new Map<string, number>();

const slotRenderCounts = new Map<string, number>();

vi.mock('@/components/plugins/PluginSlotRenderer', async () => {
  const actual = await vi.importActual<typeof import('@/components/plugins/PluginSlotRenderer')>(
    '@/components/plugins/PluginSlotRenderer',
  );
  const ReactActual = require('react');
  return {
    ...actual,
    PluginSlotRenderer: (props: React.ComponentProps<typeof actual.PluginSlotRenderer>) => {
      slotRenderCounts.set(props.slot, (slotRenderCounts.get(props.slot) ?? 0) + 1);
      return ReactActual.createElement(actual.PluginSlotRenderer, props);
    },
  };
});

vi.mock('react-virtuoso', () => {
  const ReactActual = require('react');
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
        {
          'data-testid': 'mock-virtuoso',
          ref: stableDivRef,
        },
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
  const ReactActual = require('react');
  const WrappedCard = ReactActual.memo((props: React.ComponentProps<typeof actual.TranscriptEntryCard>) => {
    const id =
      props.item.kind === 'entry'
        ? (props.item.entry.id ?? 'unknown')
        : props.item.id;
    entryRenderCounts.set(id, (entryRenderCounts.get(id) ?? 0) + 1);
    return ReactActual.createElement(actual.TranscriptEntryCard, props);
  });
  return {
    ...actual,
    TranscriptEntryCard: WrappedCard,
  };
});

function makeAgent(id: string): AgentSummary {
  return {
    id,
    name: 'PerfBot',
    title: 'Assistant',
    isGroup: false,
    isRunning: true,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastActivityAt: 1000,
    lastViewedAt: 1000,
  } as AgentSummary;
}

describe('Wave 25A streaming render hot path', () => {
  beforeEach(() => {
    entryRenderCounts.clear();
    slotRenderCounts.clear();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      lang: 'en',
      appearance: 'light',
      connectionState: 'open',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], streamingReplies: true },
    });
    useRosterStore.setState({
      selectedAgentId: 'bot-perf',
      agents: [makeAgent('bot-perf')],
    });
    useUiStore.setState({
      streamingReplies: true,
      pendingJumpEntryId: null,
      cuaStatus: null,
      cuaIndicatorEnabled: true,
      composerSuggestionsVisible: false,
      toasts: [],
    });
    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: {},
      loadingInitialByAgent: { 'bot-perf': false },
      loadingOlderByAgent: { 'bot-perf': false },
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

  it('splits historical completed entries from active streaming tail so token deltas do not re-render completed rows', () => {
    const h1: TolerantTranscriptEntry = {
      id: 'hist-1',
      seq: 1,
      kind: 'message',
      role: 'user',
      content: 'First historical message',
      timestampMs: 1000,
    };
    const h2: TolerantTranscriptEntry = {
      id: 'hist-2',
      seq: 2,
      kind: 'message',
      role: 'assistant',
      content: 'Second historical message',
      timestampMs: 2000,
    };
    const tail1: TolerantTranscriptEntry = {
      id: 'stream-tail',
      seq: 3,
      kind: 'message',
      role: 'assistant',
      content: 'Hello',
      isStreaming: true,
      timestampMs: 3000,
    } as TolerantTranscriptEntry;

    useChatStore.setState({
      entriesByAgent: { 'bot-perf': [h1, h2, tail1] },
    });

    render(
      <TranscriptList
        agentId="bot-perf"
        agentName="PerfBot"
        isRunning
        isGroup={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    expect(entryRenderCounts.get('hist-1')).toBe(1);
    expect(entryRenderCounts.get('hist-2')).toBe(1);
    expect(entryRenderCounts.get('stream-tail')).toBe(1);

    // Emit 5 streaming token deltas updating ONLY the tail entry
    for (let i = 1; i <= 5; i += 1) {
      act(() => {
        useChatStore.setState({
          entriesByAgent: {
            'bot-perf': [
              h1,
              h2,
              {
                ...tail1,
                content: `Hello ${'world '.repeat(i)}`,
              } as TolerantTranscriptEntry,
            ],
          },
        });
      });
    }

    // Completed historical entries must NOT re-render during streaming token deltas
    expect(entryRenderCounts.get('hist-1')).toBe(1);
    expect(entryRenderCounts.get('hist-2')).toBe(1);
    expect(entryRenderCounts.get('stream-tail')).toBe(6);
  });

  it('uses a single rAF step instead of a 900ms rAF polling loop when streaming tail grows', () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const h1: TolerantTranscriptEntry = {
      id: 'h1',
      seq: 1,
      kind: 'message',
      role: 'user',
      content: 'Hi',
      timestampMs: 1000,
    };
    const tail: TolerantTranscriptEntry = {
      id: 'tail-1',
      seq: 2,
      kind: 'message',
      role: 'assistant',
      content: 'Start',
      isStreaming: true,
      timestampMs: 2000,
    } as TolerantTranscriptEntry;

    useChatStore.setState({ entriesByAgent: { 'bot-perf': [h1, tail] } });

    render(
      <TranscriptList
        agentId="bot-perf"
        agentName="PerfBot"
        isRunning
        isGroup={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    // Drain initial mount rAFs
    act(() => {
      let guard = 0;
      while (rafQueue.length > 0 && guard < 20) {
        guard += 1;
        const fn = rafQueue.shift()!;
        fn(performance.now());
      }
    });

    const scroller = screen.getByTestId('mock-virtuoso');
    Object.defineProperty(scroller, 'scrollHeight', { value: 1800, writable: true, configurable: true });

    const rafCallsBeforeDelta = (window.requestAnimationFrame as unknown as ReturnType<typeof vi.fn>).mock.calls.length;

    act(() => {
      useChatStore.setState({
        entriesByAgent: {
          'bot-perf': [
            h1,
            { ...tail, content: 'Start\nMore lines\nEven more lines' } as TolerantTranscriptEntry,
          ],
        },
      });
    });

    const rafCallsAfterDelta = (window.requestAnimationFrame as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(rafCallsAfterDelta - rafCallsBeforeDelta).toBeLessThanOrEqual(1);

    // Running that single rAF callback must NOT re-enqueue another polling frame
    act(() => {
      const fn = rafQueue.shift();
      if (fn) fn(performance.now());
    });
    expect(rafQueue.length).toBe(0);
    expect(scroller.scrollTop).toBe(1300);

    // Scrolling up into free mode preserves user scroll position on subsequent token deltas
    Object.defineProperty(scroller, 'scrollTop', { value: 400, writable: true, configurable: true });
    fireEvent.wheel(scroller, { deltaY: -100 });
    fireEvent.scroll(scroller);

    act(() => {
      useChatStore.setState({
        entriesByAgent: {
          'bot-perf': [
            h1,
            { ...tail, content: 'Start\nMore lines\nEven more lines\nFinal' } as TolerantTranscriptEntry,
          ],
        },
      });
    });
    expect(scroller.scrollTop).toBe(400);
  });

  it('keeps ChatPane and Composer free of re-renders on streaming token deltas', () => {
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
      agentId: 'bot-perf',
      requestId: 'r1',
      historyId: 'h1',
    });
    vi.spyOn(api, 'getPluginRuntime').mockResolvedValue({
      ok: true,
      themeTokens: {},
      slots: {
        'home.banner': [],
        'chat.banner': [],
        'chat.header.actions': [],
        'chat.composer.actions': [],
        'chat.message.actions': [],
        'botDetail.sections': [],
        'computer.node.card': [],
        'settings.panel': [],
        'workspace.workbench': [],
        'message.card': [],
      },
      workbenchTabs: [],
      slashCommands: [],
      tools: [],
      plugins: [],
    });

    const h1: TolerantTranscriptEntry = {
      id: 'cp-h1',
      seq: 1,
      kind: 'message',
      role: 'user',
      content: 'Prompt',
      timestampMs: 1000,
    };
    const tail: TolerantTranscriptEntry = {
      id: 'cp-tail',
      seq: 2,
      kind: 'message',
      role: 'assistant',
      content: 'Token 1',
      isStreaming: true,
      timestampMs: 2000,
    } as TolerantTranscriptEntry;

    useChatStore.setState({
      entriesByAgent: { 'bot-perf': [h1, tail] },
      openChat: vi.fn().mockResolvedValue(undefined),
    });

    const agent = makeAgent('bot-perf');
    const getDesktopBridgeSpy = vi.spyOn(desktopBridge, 'getDesktopBridge');

    const { rerender } = render(
      <>
        <ChatPane />
        <Composer agent={agent} />
      </>,
    );

    const baseChatPaneRenders = getDesktopBridgeSpy.mock.calls.length;
    const baseComposerSlotRenders = slotRenderCounts.get('chat.composer.actions') ?? 0;
    expect(baseComposerSlotRenders).toBeGreaterThan(0);

    // Streaming token deltas update entriesByAgent[bot-perf] with same tail id
    for (let i = 2; i <= 6; i += 1) {
      act(() => {
        useChatStore.setState({
          entriesByAgent: {
            'bot-perf': [
              h1,
              {
                ...tail,
                content: `Token ${i}`,
              } as TolerantTranscriptEntry,
            ],
          },
        });
      });
    }

    // ChatPaneInner and Composer must NOT re-render on streaming token deltas
    expect(getDesktopBridgeSpy.mock.calls.length).toBe(baseChatPaneRenders);
    expect(slotRenderCounts.get('chat.composer.actions')).toBe(baseComposerSlotRenders);

    // React.memo on Composer also skips re-renders when parent re-renders with identical props
    rerender(
      <>
        <ChatPane />
        <Composer agent={agent} />
      </>,
    );
    expect(slotRenderCounts.get('chat.composer.actions')).toBe(baseComposerSlotRenders);
  });
});
