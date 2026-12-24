import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import {
  TranscriptList,
  computeVirtuosoItemKey,
  type VirtuosoRowItem,
} from '@/components/chat/TranscriptList';
import {
  deriveTranscriptEntryKey,
  mergeTranscriptEntries,
  useChatStore,
} from '@/stores/chat-store';
import { api } from '@/transport';

vi.mock('react-virtuoso', () => {
  const ReactActual = require('react');
  return {
    Virtuoso: ReactActual.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
      const scrollToIndexMock = vi.fn();
      ReactActual.useImperativeHandle(ref, () => ({
        scrollToIndex: scrollToIndexMock,
      }));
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
              { key: renderedKeys[i] },
              itemContent(firstItemIndex + i, item),
            ),
          ),
        ),
      );
    }),
  };
});

describe('r58 duplicate image key collision, merge dedup, and scroll-up freedom', () => {
  beforeEach(() => {
    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: {},
      loadingInitialByAgent: {},
      loadingOlderByAgent: {},
      unreadDividerEntryIdByAgent: {},
      optimisticByAgent: {},
      userSentSeqByAgent: {},
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('computeVirtuosoItemKey avoids collisions when user-attachment and message share clientNonce', () => {
    const att1: VirtuosoRowItem = {
      kind: 'entry',
      entry: {
        id: 'att-1',
        kind: 'user-attachment',
        clientNonce: 'shared-nonce',
        timestampMs: 1000,
      } as TolerantTranscriptEntry,
    };
    const att2: VirtuosoRowItem = {
      kind: 'entry',
      entry: {
        id: 'att-2',
        kind: 'user-attachment',
        clientNonce: 'shared-nonce',
        timestampMs: 1001,
      } as TolerantTranscriptEntry,
    };
    const userMsg: VirtuosoRowItem = {
      kind: 'entry',
      entry: {
        id: 'msg-1',
        kind: 'message',
        role: 'user',
        content: 'see screenshot',
        clientNonce: 'shared-nonce',
        timestampMs: 1002,
      } as TolerantTranscriptEntry,
    };
    const optMsg: VirtuosoRowItem = {
      kind: 'optimistic',
      id: 'opt-shared-nonce',
      timestampMs: 1002,
      message: {
        agentId: 'bot-1',
        clientNonce: 'shared-nonce',
        prompt: 'see screenshot',
        attachmentNames: [],
        timestampMs: 1002,
        status: 'sending',
      },
    };

    const k1 = computeVirtuosoItemKey(0, att1);
    const k2 = computeVirtuosoItemKey(1, att2);
    const km = computeVirtuosoItemKey(2, userMsg);
    const ko = computeVirtuosoItemKey(3, optMsg);

    expect(k1).not.toBe(k2);
    expect(k1).not.toBe(km);
    expect(k2).not.toBe(km);
    expect(km).toBe('nonce:shared-nonce');
    expect(ko).toBe('nonce:shared-nonce');
    expect(k1).toBe('user-attachment:att-1');
    expect(k2).toBe('user-attachment:att-2');
  });

  it('deriveTranscriptEntryKey is deterministic and mergeTranscriptEntries dedupes user-attachments', () => {
    const noIdEntry = {
      kind: 'message',
      role: 'user',
      content: 'hello world',
      seq: 5,
      timestampMs: 12345,
    } as TolerantTranscriptEntry;
    expect(deriveTranscriptEntryKey(noIdEntry)).toBe(deriveTranscriptEntryKey(noIdEntry));
    expect(deriveTranscriptEntryKey(noIdEntry)).not.toBe('');

    const existing = [
      {
        id: '',
        kind: 'user-attachment',
        clientNonce: 'n-1',
        path: 'file:///tmp/shot.png',
        seq: 1,
        timestampMs: 1000,
      } as TolerantTranscriptEntry,
    ];
    const incoming = [
      {
        id: 'real-att-1',
        kind: 'user-attachment',
        clientNonce: 'n-1',
        path: '/tmp/shot.png',
        seq: 1,
        timestampMs: 1000,
      } as TolerantTranscriptEntry,
    ];

    const merged = mergeTranscriptEntries(existing, incoming, 'upsert');
    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe('real-att-1');
  });

  it('loadOlder terminates pagination when nextBeforeSeq stalls or adds no entries', async () => {
    const existing = [
      { id: 'm-1', kind: 'message', role: 'user', content: 'hi', seq: 10, timestampMs: 1000 },
    ] as TolerantTranscriptEntry[];
    useChatStore.setState({
      entriesByAgent: { 'a1': existing },
      nextBeforeSeqByAgent: { 'a1': 10 },
      loadingOlderByAgent: { 'a1': false },
    });

    vi.spyOn(api, 'getAgentTranscriptWindow').mockResolvedValueOnce({
      entries: existing,
      nextBeforeSeq: 10,
    });

    await useChatStore.getState().loadOlder('a1');
    expect(useChatStore.getState().nextBeforeSeqByAgent['a1']).toBeNull();
    expect(useChatStore.getState().loadingOlderByAgent['a1']).toBe(false);
  });

  it('renders unique Virtuoso keys even with duplicate entries sharing clientNonce and frees scroll immediately on wheel up', () => {
    const entries: TolerantTranscriptEntry[] = [
      {
        id: 'att-1',
        kind: 'user-attachment',
        clientNonce: 'dup-nonce',
        timestampMs: 1000,
        path: '/tmp/a.png',
        name: 'a.png',
      } as TolerantTranscriptEntry,
      {
        id: 'msg-1',
        kind: 'message',
        role: 'user',
        clientNonce: 'dup-nonce',
        content: 'check this',
        timestampMs: 1001,
      } as TolerantTranscriptEntry,
    ];

    useChatStore.setState({
      entriesByAgent: { 'bot-1': entries },
      loadingInitialByAgent: { 'bot-1': false },
    });

    const { rerender } = render(
      <TranscriptList
        agentId="bot-1"
        agentName="Bot 1"
        isRunning={false}
        isGroup={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    const scroller = screen.getByTestId('mock-virtuoso');
    const keys = JSON.parse(scroller.getAttribute('data-item-keys') ?? '[]') as string[];
    expect(new Set(keys).size).toBe(keys.length);

    // Wheel up near bottom: must immediately enter free mode and NOT re-pin on new message arrival
    Object.defineProperty(scroller, 'scrollTop', { value: 980, writable: true, configurable: true });
    fireEvent.wheel(scroller, { deltaY: -80 });
    fireEvent.scroll(scroller);

    const scrollTopAfterWheel = scroller.scrollTop;
    useChatStore.setState({
      entriesByAgent: {
        'bot-1': [
          ...entries,
          {
            id: 'msg-2',
            kind: 'message',
            role: 'assistant',
            content: 'new reply',
            timestampMs: 1002,
          } as TolerantTranscriptEntry,
        ],
      },
    });
    rerender(
      <TranscriptList
        agentId="bot-1"
        agentName="Bot 1"
        isRunning={false}
        isGroup={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    expect(scroller.scrollTop).toBe(scrollTopAfterWheel);
  });
});
