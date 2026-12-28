import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { ChatPane } from '@/components/chat/ChatPane';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import { HostLocalCache } from '@/storage/local-cache';

vi.mock('react-virtuoso', () => ({
  Virtuoso: React.forwardRef<
    unknown,
    { data?: unknown[]; itemContent?: (idx: number, item: unknown) => React.ReactNode }
  >(({ data = [], itemContent }, _ref) => (
    <div data-testid="mock-virtuoso">
      {data.map((item, idx) => (
        <div key={idx}>{itemContent ? itemContent(idx, item) : null}</div>
      ))}
    </div>
  )),
}));

function makeAgent(id: string, name: string, overrides: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id,
    name,
    title: '',
    description: '',
    isGroup: false,
    isRunning: false,
    isHiddenFromSidebar: false,
    hasUnread: false,
    unreadCount: 0,
    lastMessagePreview: `Preview for ${name}`,
    lastMessageAt: 1_700_000_000_000,
    ...overrides,
  } as AgentSummary;
}

function makeMsg(id: string, role: 'user' | 'assistant', content: string): TolerantTranscriptEntry {
  return {
    id,
    kind: 'message',
    role,
    content,
    timestampMs: 1_700_000_000_000,
  } as TolerantTranscriptEntry;
}

describe('r75 instant bot switch & original fluid orb', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    const cache = new HostLocalCache('host-r75');
    useSessionStore.setState({
      cache,
      lang: 'zh',
      connectionState: 'open',
    });
    useRosterStore.setState({
      agents: [makeAgent('bot-1', 'Alpha'), makeAgent('bot-2', 'Beta')],
      selectedAgentId: null,
      manualUnreadAgentIds: {},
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
    useUiStore.setState({
      defaultBotAvatarStyle: 'orb',
      mobileView: 'chat',
      rightPanelOpen: false,
    });
  });

  it('synchronously primes cached transcript on selectAgent before openChat runs', () => {
    const cache = useSessionStore.getState().cache!;
    cache.writeTranscriptTail('bot-1', [makeMsg('m1', 'assistant', 'Cached greeting')]);

    useRosterStore.getState().selectAgent('bot-1');

    const chatState = useChatStore.getState();
    expect(useRosterStore.getState().selectedAgentId).toBe('bot-1');
    expect(chatState.loadingInitialByAgent['bot-1']).toBe(false);
    expect(chatState.entriesByAgent['bot-1']?.length).toBe(1);
    expect((chatState.entriesByAgent['bot-1']?.[0] as { content?: string })?.content).toBe(
      'Cached greeting',
    );
  });

  it('deduplicates in-flight prefetchChat with openChat and does not mark unread bots read on prefetch', async () => {
    useRosterStore.setState({
      agents: [
        makeAgent('bot-pf', 'Prefetcher', { hasUnread: true, unreadCount: 2 }),
      ],
      selectedAgentId: null,
    });

    let resolveWindow!: (v: { entries: TolerantTranscriptEntry[]; nextBeforeSeq: number | null }) => void;
    const windowSpy = vi.spyOn(api, 'getAgentTranscriptWindow').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveWindow = resolve;
        }),
    );
    const openWindowSpy = vi.spyOn(api, 'openAgentWindowed');
    const markReadSpy = vi.spyOn(api, 'markAgentRead').mockResolvedValue({ ok: true } as never);
    const markViewedSpy = vi.spyOn(api, 'markAgentViewed').mockResolvedValue({ ok: true } as never);

    const pPrefetch = useChatStore.getState().prefetchChat('bot-pf');
    const pOpen = useChatStore.getState().openChat('bot-pf');

    // Only one HTTP request even though prefetch and open overlapped, and prefetch uses read-only window RPC
    expect(windowSpy).toHaveBeenCalledTimes(1);
    expect(openWindowSpy).not.toHaveBeenCalled();
    // Prefetch itself hasn't marked read before completion
    expect(markReadSpy).not.toHaveBeenCalled();

    resolveWindow({
      entries: [makeMsg('pf-1', 'assistant', 'Warm reply')],
      nextBeforeSeq: null,
    });
    await Promise.all([pPrefetch, pOpen]);

    expect(useChatStore.getState().entriesByAgent['bot-pf']?.length).toBe(1);
    expect(markReadSpy).toHaveBeenCalledTimes(1);
    expect(markViewedSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps visited bots mounted in stable DOM order with a single active transcript-list testid', async () => {
    vi.spyOn(api, 'openAgentWindowed').mockImplementation(async ({ id }) => ({
      entries: [makeMsg(`${id}-m1`, 'assistant', `Hello from ${id}`)],
      nextBeforeSeq: null,
    }));

    useChatStore.setState({
      entriesByAgent: {
        'bot-1': [makeMsg('b1-m1', 'assistant', 'Hello from bot-1')],
        'bot-2': [makeMsg('b2-m1', 'assistant', 'Hello from bot-2')],
      },
      loadingInitialByAgent: {
        'bot-1': false,
        'bot-2': false,
      },
    });
    useRosterStore.setState({ selectedAgentId: 'bot-1' });

    const { container, rerender } = render(<ChatPane />);
    expect(screen.getAllByTestId('transcript-list')).toHaveLength(1);
    const firstPaneNode = container.querySelector('[data-keepalive-agent="bot-1"]');
    expect(firstPaneNode).toHaveAttribute('data-keepalive-active', 'true');

    await act(async () => {
      useRosterStore.getState().selectAgent('bot-2');
      rerender(<ChatPane />);
    });

    expect(screen.getAllByTestId('transcript-list')).toHaveLength(1);
    expect(container.querySelector('[data-keepalive-agent="bot-1"]')).toBe(firstPaneNode);
    expect(firstPaneNode).toHaveAttribute('data-keepalive-active', 'false');
    expect(firstPaneNode?.className).toContain('invisible');
    expect(container.querySelector('[data-keepalive-agent="bot-2"]')).toHaveAttribute(
      'data-keepalive-active',
      'true',
    );
    expect(container.querySelector('[data-testid="transcript-list-cached-bot-1"]')).toBeTruthy();

    await act(async () => {
      useRosterStore.getState().selectAgent('bot-1');
      rerender(<ChatPane />);
    });

    const panes = Array.from(container.querySelectorAll('[data-keepalive-agent]')).map((el) =>
      el.getAttribute('data-keepalive-agent'),
    );
    expect(panes).toEqual(['bot-1', 'bot-2']);
    expect(container.querySelector('[data-keepalive-agent="bot-1"]')).toBe(firstPaneNode);
    expect(firstPaneNode).toHaveAttribute('data-keepalive-active', 'true');
  });

  it('renders original fluid orb elliptical orbiting satellite with bright accent color down to small sizes', () => {
    const colored = render(
      <RokBotLivingAvatar
        id="orb-blue"
        name="Orb Blue"
        avatarStyle="orb"
        avatarColor="#1084FE"
        size={48}
      />,
    );
    const blueSvg = colored.container.querySelector('svg');
    expect(blueSvg?.getAttribute('style')).toContain('overflow: visible');
    const blueOrbit = colored.container.querySelector('g[transform="translate(50 50) scale(1 0.88)"]');
    expect(blueOrbit).toBeTruthy();
    const blueDot = blueOrbit?.querySelector('circle');
    expect(blueDot?.getAttribute('cx')).toBe('44');
    expect(blueDot?.getAttribute('cy')).toBe('0');
    expect(blueDot?.getAttribute('r')).toBe('4.6');
    expect(blueDot?.getAttribute('fill')?.toLowerCase()).toBe('#96c9ff');

    const dark = render(
      <RokBotLivingAvatar
        id="orb-dark"
        name="Orb Dark"
        avatarStyle="orb"
        avatarColor="#18181B"
        size={24}
      />,
    );
    const darkDot = dark.container.querySelector('g[transform="translate(50 50) scale(1 0.88)"] circle');
    expect(darkDot).toBeTruthy();
    expect(darkDot?.getAttribute('fill')?.toUpperCase()).toBe('#38BDF8');

    const wrapper = dark.container.querySelector('[data-testid="living-avatar-orb"]');
    expect(wrapper?.className).toContain('overflow-visible');
  });
});
