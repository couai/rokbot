import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { MarkdownContent } from '@/components/chat/MarkdownContent';
import { XPostCard } from '@/components/chat/cards/XPostCard';
import { TranscriptList, computeNextPrependedCount } from '@/components/chat/TranscriptList';
import { HostLocalCache } from '@/storage/local-cache';
import { resetChatRuntime, useChatStore } from '@/stores/chat-store';
import { useOutboxStore } from '@/stores/outbox-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { api, TransportError } from '@/transport';

let virtuosoMounts = 0;
let lastVirtuosoPropsByTestId: Array<{ isActiveTestTag?: string; increaseViewportBy: unknown; firstItemIndex: number }> = [];

vi.mock('react-virtuoso', () => {
  const ReactActual = require('react');
  return {
    Virtuoso: ReactActual.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
      ReactActual.useEffect(() => {
        virtuosoMounts += 1;
      }, []);
      ReactActual.useImperativeHandle(ref, () => ({ scrollToIndex: vi.fn() }));
      lastVirtuosoPropsByTestId.push({
        increaseViewportBy: props.increaseViewportBy,
        firstItemIndex: (props.firstItemIndex as number) ?? 0,
      });
      const data = (props.data as unknown[]) ?? [];
      const itemContent = props.itemContent as (idx: number, item: unknown) => React.ReactNode;
      const firstItemIndex = (props.firstItemIndex as number) ?? 0;
      return ReactActual.createElement(
        'div',
        {
          'data-testid': 'mock-virtuoso',
          'data-first-index': String(firstItemIndex),
          'data-overscan': JSON.stringify(props.increaseViewportBy ?? null),
        },
        data.map((item, i) =>
          ReactActual.createElement(ReactActual.Fragment, { key: i }, itemContent(firstItemIndex + i, item)),
        ),
      );
    }),
  };
});

function makeAgent(id: string, name: string, patch: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id,
    name,
    title: 'Assistant',
    description: '',
    role: 'assistant',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    isActive: true,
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

function makeMsg(seq: number, id = `m-${seq}`, patch: Record<string, unknown> = {}): TolerantTranscriptEntry {
  return {
    id,
    seq,
    kind: 'message',
    role: 'user',
    content: `msg ${seq}`,
    timestampMs: 1_700_000_000_000 + seq * 1000,
    ...patch,
  } as TolerantTranscriptEntry;
}

describe('Wave 39C Web UI P1 fixes', () => {
  beforeEach(() => {
    localStorage.clear();
    virtuosoMounts = 0;
    lastVirtuosoPropsByTestId = [];
    const cache = new HostLocalCache('wave39-tests');
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      cache,
      hostId: cache.hostId,
      lang: 'en',
      appearance: 'light',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
    });
    useRosterStore.setState({
      agents: [makeAgent('bot-a', 'Alpha')],
      selectedAgentId: 'bot-a',
      draftPreviews: {},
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
    });
    useOutboxStore.setState({
      items: [],
      processing: false,
      pendingReconnectRetry: false,
      pendingKeys: new Set(),
    });
  });

  afterEach(() => {
    cleanup();
    resetChatRuntime();
    for (const item of useOutboxStore.getState().items) {
      useOutboxStore.getState().discardItem(item.id);
    }
    vi.restoreAllMocks();
  });

  it('P1 #5: MarkdownContent openLinkFromMenu validates URLs with getSafeHttpUrl and XPostCard filters unsafe media URLs', () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

    // Unrecognized rokbot:// link passes mdUrlTransform, returns false from routeInAppDeepLink,
    // and must NOT be passed to window.open from the context menu.
    const { rerender } = render(
      <MarkdownContent content="[Unknown InApp](rokbot://unrecognized-route/test)" />,
    );
    const inAppLink = screen.getByTestId('inapp-deep-link');
    fireEvent.contextMenu(inAppLink, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByTestId('markdown-link-menu-open'));
    expect(openSpy).not.toHaveBeenCalled();

    // Safe https:// web link opens cleanly with noopener,noreferrer.
    rerender(<MarkdownContent content="[Safe Docs](https://rokbot.ai/docs)" />);
    const webLink = screen.getByText('Safe Docs').closest('a')!;
    fireEvent.contextMenu(webLink, { clientX: 20, clientY: 20 });
    fireEvent.click(screen.getByTestId('markdown-link-menu-open'));
    expect(openSpy).toHaveBeenCalledWith('https://rokbot.ai/docs', '_blank', 'noopener,noreferrer');

    // XPostCard filters unsafe media/image URLs while keeping http(s) and safe relative `/` paths.
    const { container } = render(
      <XPostCard
        cardType="x-post"
        data={{
          authorName: 'Alice',
          handle: 'alice',
          text: 'Check media',
          url: 'javascript:alert(1)',
          media: [
            { url: 'javascript:alert(1)' },
            { url: 'data:text/html,<script>alert(1)</script>' },
            { url: '//evil.example/tracker.png' },
            { url: 'https://pbs.twimg.com/media/valid.jpg' },
          ],
          images: ['vbscript:msgbox(1)', '/api/files/local-shot.png', '/\\evil.example/bad.png'],
        }}
      />,
    );

    expect(container.querySelector('a[aria-label="Open on X"]')).toBeNull();
    const imgs = Array.from(container.querySelectorAll('img')).map((img) => img.getAttribute('src'));
    expect(imgs).toEqual(['https://pbs.twimg.com/media/valid.jpg', '/api/files/local-shot.png']);
  });

  it('P1 #10: openChat and refreshTail reconcile optimisticByAgent against matching server entries by clientNonce', async () => {
    const opt = {
      clientNonce: 'nonce-rec-1',
      agentId: 'bot-a',
      prompt: 'hello server',
      attachmentNames: [],
      timestampMs: 1000,
      status: 'admitted' as const,
    };
    const serverEntry = makeMsg(1, 'srv-1', { content: 'hello server', clientNonce: 'nonce-rec-1' });

    useChatStore.setState({
      entriesByAgent: { 'bot-a': [] },
      optimisticByAgent: { 'bot-a': [opt] },
    });

    vi.spyOn(api, 'openAgentWindowed').mockResolvedValue({
      entries: [serverEntry],
      nextBeforeSeq: null,
    });
    await useChatStore.getState().openChat('bot-a');
    expect(useChatStore.getState().optimisticByAgent['bot-a']).toEqual([]);
    expect(useChatStore.getState().entriesByAgent['bot-a']?.map((e) => e.id)).toEqual(['srv-1']);

    // Even when entriesByAgent already matches the fetched server window (unchanged === true),
    // refreshTail must still reconcile stale optimistic entries with matching clientNonce.
    useChatStore.setState({
      optimisticByAgent: { 'bot-a': [{ ...opt, clientNonce: 'nonce-rec-1' }] },
    });
    vi.spyOn(api, 'getAgentTranscriptWindow').mockResolvedValue({
      entries: [serverEntry],
      nextBeforeSeq: null,
    });
    await useChatStore.getState().refreshTail('bot-a');
    expect(useChatStore.getState().optimisticByAgent['bot-a']).toEqual([]);
  });

  it('P1 #10: retryAllOnReconnect queues pendingReconnectRetry while processing and drains multiple items FIFO per agent', async () => {
    let resolveFirstProbe!: (val: { accepted: boolean }) => void;
    const firstProbePromise = new Promise<{ accepted: boolean }>((r) => {
      resolveFirstProbe = r;
    });

    const statusSpy = vi
      .spyOn(api, 'promptAcceptanceStatus')
      .mockImplementation(async (nonce) => {
        if (nonce === 'n-due') return firstProbePromise;
        return { accepted: false };
      });
    const sendSpy = vi.spyOn(api, 'sendPrompt').mockResolvedValue({ accepted: true });

    // Item 1 (due now) on bot-a, Item 2 (future backoff) on bot-a, Item 3 (future backoff) on bot-b
    useOutboxStore.setState({
      items: [
        {
          id: 'outbox-bot-a:n-due',
          agentId: 'bot-a',
          clientNonce: 'n-due',
          prompt: 'first',
          attachmentPaths: [],
          attachmentNames: [],
          attempts: 1,
          nextAttemptAt: Date.now() - 1000,
          createdAt: 100,
        },
        {
          id: 'outbox-bot-a:n-later',
          agentId: 'bot-a',
          clientNonce: 'n-later',
          prompt: 'second',
          attachmentPaths: [],
          attachmentNames: [],
          attempts: 1,
          nextAttemptAt: Date.now() + 60_000,
          createdAt: 200,
        },
        {
          id: 'outbox-bot-b:n-b1',
          agentId: 'bot-b',
          clientNonce: 'n-b1',
          prompt: 'beta',
          attachmentPaths: [],
          attachmentNames: [],
          attempts: 1,
          nextAttemptAt: Date.now() + 60_000,
          createdAt: 150,
        },
      ],
    });

    const dueRun = useOutboxStore.getState().retryDue();
    expect(useOutboxStore.getState().processing).toBe(true);

    // Reconnect fires while retryDue is awaiting the first item's status probe.
    const reconnectRun = useOutboxStore.getState().retryAllOnReconnect();
    expect(useOutboxStore.getState().pendingReconnectRetry).toBe(true);

    resolveFirstProbe({ accepted: true });
    await Promise.all([dueRun, reconnectRun]);

    expect(useOutboxStore.getState().processing).toBe(false);
    expect(useOutboxStore.getState().pendingReconnectRetry).toBe(false);
    expect(useOutboxStore.getState().items).toEqual([]);
    expect(statusSpy).toHaveBeenCalledWith('n-due', 'bot-a');
    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(sendSpy.mock.calls.map(([req]) => req.clientNonce)).toEqual(['n-b1', 'n-later']);
  });

  it('P1 #10: editing a failed draft discards the superseded failed outbox item so reconnect does not duplicate it', async () => {
    vi.spyOn(api, 'clearAgentDraft').mockResolvedValue(undefined);
    vi.spyOn(api, 'saveAgentDraft').mockResolvedValue(undefined);
    vi.spyOn(api, 'promptAcceptanceStatus').mockResolvedValue({ accepted: false });
    const postSpy = vi
      .spyOn(api, 'sendPrompt')
      .mockRejectedValueOnce(new TransportError('Unavailable', 503))
      .mockResolvedValue({ accepted: true });

    const chat = useChatStore.getState();
    chat.setDraftText('bot-a', 'initial failed text');
    expect(await chat.sendMessage('bot-a')).toBe(false);
    expect(useOutboxStore.getState().items).toHaveLength(1);
    const failedNonce = useOutboxStore.getState().items[0]!.clientNonce;

    // Editing the failed draft must discard the orphaned failed outbox item and clear clientNonce.
    chat.setDraftText('bot-a', 'edited text');
    expect(useOutboxStore.getState().items).toHaveLength(0);
    expect(useChatStore.getState().getDraft('bot-a').clientNonce).toBeUndefined();

    // Sending the edited draft allocates a new nonce and only sends once.
    expect(await chat.sendMessage('bot-a')).toBe(true);
    expect(postSpy).toHaveBeenCalledTimes(2);
    expect(postSpy.mock.calls[1]![0].clientNonce).not.toBe(failedNonce);
    expect(postSpy.mock.calls[1]![0].prompt).toBe('edited text');

    // Reconnect retry has nothing stale left to send.
    await useOutboxStore.getState().retryAllOnReconnect();
    expect(postSpy).toHaveBeenCalledTimes(2);
  });

  it('P1 #12: MarkdownContent does not re-render @mention messages on non-identity roster updates, and updates on name/avatar changes', () => {
    const alice = makeAgent('a1', 'Alice', { avatarColor: '#111111', isRunning: false });
    useRosterStore.setState({ agents: [alice] });

    const mapSpy = vi.spyOn(Array.prototype, 'map');
    const renderSpy = vi.fn();
    const Wrapper: React.FC<{ content: string }> = ({ content }) => {
      renderSpy();
      return <MarkdownContent content={content} />;
    };

    render(<Wrapper content="Ping @Alice please" />);
    expect(renderSpy).toHaveBeenCalledTimes(1);
    mapSpy.mockClear();

    // Non-identity roster update (isRunning, unreadCount, lastMessageAt) must NOT re-render MarkdownContent
    // or run .map() inside the selector.
    act(() => {
      useRosterStore.setState({
        agents: [{ ...alice, isRunning: true, unreadCount: 3, lastMessageAt: 999_999 }],
      });
    });
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(mapSpy).not.toHaveBeenCalled();

    // Changing visual identity (name) must propagate cleanly.
    act(() => {
      useRosterStore.setState({
        agents: [{ ...alice, name: 'Alicia' }],
      });
    });
    expect(screen.getByText('Ping @Alice please')).toBeInTheDocument();
  });

  it('P1 #13: collapsing an expanded topic divider preserves monotonic firstItemIndex without remounting Virtuoso, and inactive keep-alive uses zero overscan', async () => {
    const entries: TolerantTranscriptEntry[] = [
      makeMsg(1, 'old-1', { content: 'Old 1' }),
      makeMsg(2, 'old-2', { content: 'Old 2' }),
      {
        id: 'div-1',
        seq: 3,
        kind: 'topic-divider',
        epoch: 1,
        previousEpoch: 0,
        carrySummary: false,
        timestampMs: 1_700_000_003_000,
      } as TolerantTranscriptEntry,
      makeMsg(4, 'new-1', { content: 'New 1' }),
    ];
    useChatStore.setState({
      entriesByAgent: { 'bot-a': entries },
      nextBeforeSeqByAgent: { 'bot-a': null },
      loadingInitialByAgent: { 'bot-a': false },
    });

    const { rerender } = render(
      <TranscriptList
        agentId="bot-a"
        isGroup={false}
        isActive={true}
        onOpenToolDrawer={vi.fn()}
      />,
    );
    expect(virtuosoMounts).toBe(1);
    expect(screen.getByTestId('mock-virtuoso')).toHaveAttribute('data-first-index', '100000');
    expect(screen.getByTestId('mock-virtuoso')).toHaveAttribute(
      'data-overscan',
      JSON.stringify({ top: 1200, bottom: 1000 }),
    );

    // Expand earlier topic -> prependedCount increases by 2 -> firstItemIndex becomes 99998 (same Virtuoso mount)
    fireEvent.click(screen.getByTestId('topic-divider-toggle-div-1'));
    await waitFor(() => expect(screen.getByText('Old 1')).toBeInTheDocument());
    expect(screen.getByTestId('mock-virtuoso')).toHaveAttribute('data-first-index', '99998');
    expect(virtuosoMounts).toBe(1);

    // Collapse topic back -> surviving rows overlap, so firstItemIndex stays monotonic (99998) and Virtuoso does NOT remount!
    fireEvent.click(screen.getByTestId('topic-divider-toggle-div-1'));
    await waitFor(() => expect(screen.queryByText('Old 1')).not.toBeInTheDocument());
    expect(screen.getByTestId('mock-virtuoso')).toHaveAttribute('data-first-index', '99998');
    expect(virtuosoMounts).toBe(1);

    // Inactive keep-alive pane drops Virtuoso overscan to { top: 0, bottom: 0 }
    rerender(
      <TranscriptList
        agentId="bot-a"
        isGroup={false}
        isActive={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );
    expect(screen.getByTestId('mock-virtuoso')).toHaveAttribute(
      'data-overscan',
      JSON.stringify({ top: 0, bottom: 0 }),
    );

    // Direct unit check on computeNextPrependedCount: overlapping shrink preserves prependedCount, disjoint reset drops to 0.
    const expanded = computeNextPrependedCount(
      { firstId: 'div-1', count: 2, prependedCount: 0, rowIds: new Set(['div-1', 'new-1']) },
      [{ id: 'old-1' }, { id: 'old-2' }, { id: 'div-1' }, { id: 'new-1' }],
    );
    expect(expanded.prependedCount).toBe(2);
    const collapsed = computeNextPrependedCount(expanded, [{ id: 'div-1' }, { id: 'new-1' }]);
    expect(collapsed.prependedCount).toBe(2);
    const disjointReset = computeNextPrependedCount(expanded, [{ id: 'fresh-1' }, { id: 'fresh-2' }]);
    expect(disjointReset.prependedCount).toBe(0);
  });
});
