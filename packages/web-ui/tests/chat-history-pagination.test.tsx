import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TolerantTranscriptEntry } from '@rokbot/protocol';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { HostLocalCache } from '@/storage/local-cache';
import { resetChatRuntime, useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { api } from '@/transport';

vi.mock('react-virtuoso', () => {
  const ReactActual = require('react');
  return {
    Virtuoso: ReactActual.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
      ReactActual.useImperativeHandle(ref, () => ({ scrollToIndex: vi.fn() }));
      const data = (props.data as unknown[]) ?? [];
      const itemContent = props.itemContent as (idx: number, item: unknown) => React.ReactNode;
      const firstItemIndex = (props.firstItemIndex as number) ?? 0;
      const components = (props.components ?? {}) as {
        Header?: React.ComponentType<{ context?: unknown }>;
      };
      const Header = components.Header;
      return ReactActual.createElement(
        'div',
        { 'data-testid': 'mock-virtuoso' },
        Header ? ReactActual.createElement(Header, { context: props.context }) : null,
        data.map((item, i) =>
          ReactActual.createElement(ReactActual.Fragment, { key: i }, itemContent(firstItemIndex + i, item)),
        ),
      );
    }),
  };
});

function makeEntries(from: number, to: number): TolerantTranscriptEntry[] {
  return Array.from({ length: to - from + 1 }, (_, i) => {
    const seq = from + i;
    return {
      id: `m-${seq}`,
      seq,
      kind: 'message',
      role: seq % 2 === 1 ? 'user' : 'assistant',
      content: `Message ${seq}`,
      timestampMs: 1_700_000_000_000 + seq * 1000,
    } as TolerantTranscriptEntry;
  });
}

describe('chat history pagination regression suite (Web)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    resetChatRuntime();
    const cache = new HostLocalCache('web-pagination-test');
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hadSession: true,
      cache,
      hostId: cache.hostId,
      lang: 'zh',
      activeAccount: {
        id: 'acc-1',
        label: 'Test',
        gatewayUrl: 'http://127.0.0.1:18990',
        token: 'tok',
        deviceId: 'dev-1',
        pairedAt: 1,
        user: { id: 'u1', username: 'u1', displayName: 'User 1', role: 'admin' },
      },
      hostSettings: { streamingReplies: false } as never,
    });
    useRosterStore.setState({
      agents: [],
      selectedAgentId: 'bot-hist',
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
    });
  });

  it('paginates 260 synthetic messages continuously down to seq 1 without duplicates or gaps', async () => {
    const all = makeEntries(1, 260);
    vi.spyOn(api, 'openAgentWindowed').mockResolvedValue({
      entries: all.slice(180, 260),
      nextBeforeSeq: 181,
    });
    vi.spyOn(api, 'getAgentTranscriptWindow').mockImplementation(async ({ beforeSeq }) => {
      if (beforeSeq === 181) {
        return { entries: all.slice(100, 180), nextBeforeSeq: 101 };
      }
      if (beforeSeq === 101) {
        return { entries: all.slice(20, 100), nextBeforeSeq: 21 };
      }
      if (beforeSeq === 21) {
        return { entries: all.slice(0, 20), nextBeforeSeq: null };
      }
      return { entries: [], nextBeforeSeq: null };
    });

    await useChatStore.getState().openChat('bot-hist');
    expect(useChatStore.getState().nextBeforeSeqByAgent['bot-hist']).toBe(181);

    await act(async () => {
      await useChatStore.getState().loadOlder('bot-hist');
    });
    expect(useChatStore.getState().nextBeforeSeqByAgent['bot-hist']).toBe(101);

    await act(async () => {
      await useChatStore.getState().loadOlder('bot-hist');
    });
    expect(useChatStore.getState().nextBeforeSeqByAgent['bot-hist']).toBe(21);

    await act(async () => {
      await useChatStore.getState().loadOlder('bot-hist');
    });
    expect(useChatStore.getState().nextBeforeSeqByAgent['bot-hist']).toBeNull();
    expect(useChatStore.getState().entriesByAgent['bot-hist']?.map((e) => e.id)).toEqual(
      all.map((e) => e.id),
    );
  });

  it('continues past a hidden-only page (reasoning/thinking/tool-progress) when nextBeforeSeq advances backwards', async () => {
    const tail = makeEntries(201, 220);
    const hiddenPage: TolerantTranscriptEntry[] = Array.from({ length: 40 }, (_, i) => ({
      id: `reason-${161 + i}`,
      seq: 161 + i,
      kind: 'reasoning',
      content: 'internal thought',
      timestampMs: 1_700_000_000_000 + (161 + i) * 1000,
    })) as TolerantTranscriptEntry[];
    const olderVisible = makeEntries(1, 20);

    vi.spyOn(api, 'openAgentWindowed').mockResolvedValue({
      entries: tail,
      nextBeforeSeq: 201,
    });
    const winSpy = vi
      .spyOn(api, 'getAgentTranscriptWindow')
      .mockResolvedValueOnce({
        entries: hiddenPage,
        nextBeforeSeq: 161,
      })
      .mockResolvedValueOnce({
        entries: olderVisible,
        nextBeforeSeq: null,
      });

    await useChatStore.getState().openChat('bot-hist');
    await act(async () => {
      await useChatStore.getState().loadOlder('bot-hist');
    });

    expect(winSpy).toHaveBeenCalledTimes(2);
    expect(useChatStore.getState().entriesByAgent['bot-hist']?.map((e) => e.id)).toEqual([
      ...olderVisible.map((e) => e.id),
      ...tail.map((e) => e.id),
    ]);
    expect(useChatStore.getState().nextBeforeSeqByAgent['bot-hist']).toBeNull();
  });

  it('guards against non-advancing nextBeforeSeq to prevent infinite request loops', async () => {
    const tail = makeEntries(50, 60);
    vi.spyOn(api, 'openAgentWindowed').mockResolvedValue({
      entries: tail,
      nextBeforeSeq: 50,
    });
    const winSpy = vi.spyOn(api, 'getAgentTranscriptWindow').mockResolvedValue({
      entries: [],
      nextBeforeSeq: 55, // non-advancing (>= beforeSeq 50)
    });

    await useChatStore.getState().openChat('bot-hist');
    await act(async () => {
      await useChatStore.getState().loadOlder('bot-hist');
    });

    expect(winSpy).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().nextBeforeSeqByAgent['bot-hist']).toBeNull();
  });

  it('preserves paged history and cursor across refreshTail + new arrivals, and handles empty snapshot cleanly', async () => {
    const all = makeEntries(1, 100);
    vi.spyOn(api, 'openAgentWindowed').mockResolvedValue({
      entries: all.slice(80, 100),
      nextBeforeSeq: 81,
    });
    vi.spyOn(api, 'getAgentTranscriptWindow')
      .mockResolvedValueOnce({
        entries: all.slice(40, 80),
        nextBeforeSeq: 41,
      })
      .mockResolvedValueOnce({
        // refreshTail sees 2 new messages (101, 102)
        entries: [...all.slice(82, 100), ...makeEntries(101, 102)],
        nextBeforeSeq: 83,
      });

    await useChatStore.getState().openChat('bot-hist');
    await act(async () => {
      await useChatStore.getState().loadOlder('bot-hist');
    });
    await useChatStore.getState().refreshTail('bot-hist');

    const state = useChatStore.getState();
    expect(state.nextBeforeSeqByAgent['bot-hist']).toBe(41);
    expect(state.entriesByAgent['bot-hist']?.map((e) => e.id)).toEqual(
      makeEntries(41, 102).map((e) => e.id),
    );

    // Empty snapshot (e.g. hard delete) resets nextBeforeSeqByAgent to null
    useChatStore.getState().applyTranscriptSnapshot('bot-hist', []);
    expect(useChatStore.getState().nextBeforeSeqByAgent['bot-hist']).toBeNull();

    // Snapshot with explicit nextBeforeSeq updates cursor accurately
    useChatStore.getState().applyTranscriptSnapshot('bot-hist', makeEntries(81, 100), 81);
    expect(useChatStore.getState().nextBeforeSeqByAgent['bot-hist']).toBe(81);
  });

  it('surfaces olderErrorByAgent on network failure without losing cursor and retries cleanly on tap', async () => {
    const tail = makeEntries(81, 100);
    const older = makeEntries(1, 80);
    vi.spyOn(api, 'openAgentWindowed').mockResolvedValue({
      entries: tail,
      nextBeforeSeq: 81,
    });
    const winSpy = vi
      .spyOn(api, 'getAgentTranscriptWindow')
      .mockRejectedValueOnce(new Error('network timeout'))
      .mockResolvedValueOnce({
        entries: older,
        nextBeforeSeq: null,
      });

    await useChatStore.getState().openChat('bot-hist');
    render(
      <TranscriptList
        agentId="bot-hist"
        agentName="HistBot"
        isGroup={false}
        isActive
        isRunning={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    await act(async () => {
      await useChatStore.getState().loadOlder('bot-hist');
    });
    expect(useChatStore.getState().nextBeforeSeqByAgent['bot-hist']).toBe(81);
    expect(useChatStore.getState().olderErrorByAgent['bot-hist']).toContain('network timeout');

    const retryBtn = await screen.findByTestId('chat-load-older-retry');
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(useChatStore.getState().nextBeforeSeqByAgent['bot-hist']).toBeNull();
    });
    expect(winSpy).toHaveBeenCalledTimes(2);
    expect(useChatStore.getState().olderErrorByAgent['bot-hist']).toBeNull();
    expect(useChatStore.getState().entriesByAgent['bot-hist']?.map((e) => e.id)).toEqual(
      makeEntries(1, 100).map((e) => e.id),
    );
  });
});
