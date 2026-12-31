import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { mergeWindowWithLoadedHistory, useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';

let virtuosoMounts = 0;
vi.mock('react-virtuoso', () => {
  const ReactActual = require('react');
  return {
    Virtuoso: ReactActual.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
      ReactActual.useEffect(() => {
        virtuosoMounts += 1;
      }, []);
      ReactActual.useImperativeHandle(ref, () => ({ scrollToIndex: vi.fn() }));
      const data = (props.data as unknown[]) ?? [];
      const itemContent = props.itemContent as (idx: number, item: unknown) => React.ReactNode;
      const firstItemIndex = (props.firstItemIndex as number) ?? 0;
      return ReactActual.createElement(
        'div',
        { 'data-testid': 'mock-virtuoso', 'data-first-index': String(firstItemIndex) },
        data.map((item, i) =>
          ReactActual.createElement(ReactActual.Fragment, { key: i }, itemContent(firstItemIndex + i, item)),
        ),
      );
    }),
  };
});

function makeMsg(seq: number, id = `m-${seq}`): TolerantTranscriptEntry {
  return {
    id,
    seq,
    kind: 'message',
    role: 'user',
    content: `msg ${seq}`,
    timestampMs: 1_700_000_000_000 + seq * 1000,
  } as TolerantTranscriptEntry;
}

describe('chat switch keep-alive & Virtuoso safety', () => {
  beforeEach(() => {
    virtuosoMounts = 0;
    useRosterStore.setState({
      agents: [],
      selectedAgentId: 'bot-a',
    });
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

  it('mergeWindowWithLoadedHistory preserves older loaded pages when overlapping tail arrives', () => {
    const prev = Array.from({ length: 120 }, (_, i) => makeMsg(i + 1));
    const tail = Array.from({ length: 80 }, (_, i) => makeMsg(i + 41));
    const merged = mergeWindowWithLoadedHistory(prev, tail, 1, 41);
    expect(merged.entries).toHaveLength(120);
    expect(merged.nextBeforeSeq).toBe(1);
    expect(merged.entries[0]?.seq).toBe(1);
    expect(merged.entries[119]?.seq).toBe(120);

    // Exhausted pagination (prevNextBeforeSeq === null) must stay null instead of
    // reverting to incomingNextBeforeSeq when overlapping tail is refreshed.
    const exhausted = mergeWindowWithLoadedHistory(prev, tail, null, 41);
    expect(exhausted.entries).toHaveLength(120);
    expect(exhausted.nextBeforeSeq).toBeNull();
  });

  it('mergeWindowWithLoadedHistory replaces cleanly on fresh conversation or rollback (no overlap)', () => {
    const prev = Array.from({ length: 40 }, (_, i) => makeMsg(i + 1, `old-${i + 1}`));
    const fresh = [makeMsg(200, 'new-1'), makeMsg(201, 'new-2')];
    const replaced = mergeWindowWithLoadedHistory(prev, fresh, 1, null);
    expect(replaced.entries).toHaveLength(2);
    expect(replaced.nextBeforeSeq).toBeNull();
    expect(replaced.entries[0]?.id).toBe('new-1');
  });

  it('mergeWindowWithLoadedHistory preserves newer SSE entries and updates during in-flight refresh', () => {
    const prev = [
      makeMsg(1, 'm-1'),
      { ...makeMsg(2, 'm-2'), content: 'voice-ready', isStreaming: false } as TolerantTranscriptEntry,
      makeMsg(3, 'm-3-sse'),
      makeMsg(4, 'm-4-old-deleted'),
    ];
    const staleTail = [
      makeMsg(1, 'm-1'),
      { ...makeMsg(2, 'm-2'), content: 'voice-synthesizing', isStreaming: false } as TolerantTranscriptEntry,
      makeMsg(5, 'm-5-removed-mid-fetch'),
    ];
    const merged = mergeWindowWithLoadedHistory(prev, staleTail, null, null, {
      fetchStartRev: 10,
      entryRevs: new Map([
        ['m-1', 1],
        ['m-2', 11],
        ['m-3-sse', 12],
        ['m-4-old-deleted', 2],
      ]),
      removedRevs: new Map([['m-5-removed-mid-fetch', 13]]),
    });
    expect(merged.entries.map((e) => e.id)).toEqual(['m-1', 'm-2', 'm-3-sse']);
    expect((merged.entries[1] as { content?: string }).content).toBe('voice-ready');
  });

  it('applyTranscriptRemoved flushes buffered SSE appends before deleting', () => {
    const chat = useChatStore.getState();
    chat.queueStreamingEntry('bot-flush', 'appended', makeMsg(1, 'queued-1'));
    chat.applyTranscriptRemoved('bot-flush', ['queued-1']);
    expect(useChatStore.getState().entriesByAgent['bot-flush']).toEqual([]);
  });

  it('remounts Virtuoso cleanly if firstItemIndex ever increases and shows skeleton while backfilling tool-only tail', async () => {
    const initialEntries = [makeMsg(1), makeMsg(2), makeMsg(3)];
    useChatStore.setState({
      entriesByAgent: { 'bot-a': initialEntries },
      nextBeforeSeqByAgent: { 'bot-a': null },
      loadingInitialByAgent: { 'bot-a': false },
    });

    const { rerender, queryByText } = render(
      <TranscriptList
        agentId="bot-a"
        isGroup={false}
        isActive
        onOpenToolDrawer={vi.fn()}
      />,
    );
    expect(virtuosoMounts).toBe(1);

    // Prepend 2 older items -> firstItemIndex drops 100000 -> 99998 (same Virtuoso mount)
    act(() => {
      useChatStore.setState({
        entriesByAgent: { 'bot-a': [makeMsg(-1), makeMsg(0), ...initialEntries] },
      });
    });
    expect(virtuosoMounts).toBe(1);

    // Simulate conversation reset / truncation -> firstItemIndex jumps 99998 -> 100000 -> MUST remount Virtuoso
    act(() => {
      useChatStore.setState({
        entriesByAgent: { 'bot-a': [makeMsg(10), makeMsg(11)] },
      });
    });
    await waitFor(() => {
      expect(virtuosoMounts).toBe(2);
    });

    // Tool-only tail with nextBeforeSeq != null must NOT flash empty state text
    act(() => {
      useChatStore.setState({
        entriesByAgent: {
          'bot-b': [
            {
              id: 'tc-only',
              seq: 50,
              kind: 'tool-call',
              toolCallId: 'c1',
              name: 'box_exec',
              input: {},
              status: 'done',
              timestampMs: 1_700_000_050_000,
            } as TolerantTranscriptEntry,
          ],
        },
        nextBeforeSeqByAgent: { 'bot-b': 50 },
        loadingInitialByAgent: { 'bot-b': false },
        loadingOlderByAgent: { 'bot-b': true },
      });
    });
    rerender(
      <TranscriptList
        agentId="bot-b"
        isGroup={false}
        isActive
        onOpenToolDrawer={vi.fn()}
      />,
    );
    expect(queryByText('发送一条消息开始对话')).toBeNull();
  });
});
