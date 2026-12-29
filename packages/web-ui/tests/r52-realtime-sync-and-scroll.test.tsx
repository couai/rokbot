import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import {
  BotActivityRow,
  evaluateBotActivity,
  hasVisibleStreamingMessage,
  inferActiveTranscriptRun,
} from '@/components/chat/BotActivityRow';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { syncRosterFromTranscriptEntry, useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';

vi.mock('react-virtuoso', () => {
  const ReactActual = require('react');
  return {
    Virtuoso: ReactActual.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
      const followOutputVal =
        typeof props.followOutput === 'function' ? props.followOutput(true) : props.followOutput;
      ReactActual.useImperativeHandle(ref, () => ({
        scrollToIndex: vi.fn(),
      }));
      const scrollerRef = props.scrollerRef as ((el: HTMLElement | null) => void) | undefined;
      const data = (props.data as unknown[]) ?? [];
      const itemContent = props.itemContent as (idx: number, item: unknown) => React.ReactNode;
      const firstItemIndex = (props.firstItemIndex as number) ?? 0;
      return ReactActual.createElement(
        'div',
        {
          'data-testid': 'mock-virtuoso',
          'data-follow-output': String(followOutputVal),
          ref: (el: HTMLDivElement | null) => {
            if (el) {
              Object.defineProperty(el, 'scrollHeight', { value: 1200, configurable: true });
              Object.defineProperty(el, 'clientHeight', { value: 500, configurable: true });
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
              { key: i },
              itemContent(firstItemIndex + i, item),
            ),
          ),
        ),
      );
    }),
  };
});

function makeAgent(overrides: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id: 'strata-manage',
    name: 'strata manage',
    title: '',
    description: '',
    role: 'assistant',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    isActive: true,
    isRunning: false,
    isComposingMessage: false,
    lastEntry: { kind: 'text', text: '#307 已合并进 main (eea2ce3…' },
    lastMessageId: 'old-1',
    lastMessagePreview: '#307 已合并进 main (eea2ce3…',
    lastMessagePreviewSource: 'assistant',
    lastMessageAuthorId: 'strata-manage',
    lastMessageAt: 1_700_000_000_000,
    newestEntryId: 'old-1',
    hasUnread: false,
    unreadCount: 0,
    lastViewedAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    awaitingUserResponse: null,
    notificationsEnabled: true,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    memberIds: [],
    ...overrides,
  };
}

describe('r52 realtime roster sync, living bot activity, and scroll behavior', () => {
  beforeEach(() => {
    useRosterStore.setState({
      agents: [makeAgent()],
      selectedAgentId: 'strata-manage',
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

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('syncRosterFromTranscriptEntry updates BOTH lastEntry and lastMessagePreview plus isRunning transitions', () => {
    syncRosterFromTranscriptEntry(
      'strata-manage',
      { id: 't-start', kind: 'turn-started', timestampMs: 1_700_000_010_000 } as TolerantTranscriptEntry,
      { isViewed: true, eventType: 'appended' },
    );
    expect(useRosterStore.getState().agents[0]?.isRunning).toBe(true);

    syncRosterFromTranscriptEntry(
      'strata-manage',
      {
        id: 'm-new',
        kind: 'message',
        role: 'assistant',
        content: '好，开始发 v0.2.71 (NemoChonk 目录支持)',
        timestampMs: 1_700_000_020_000,
      } as TolerantTranscriptEntry,
      { isViewed: true, eventType: 'appended' },
    );

    const updated = useRosterStore.getState().agents[0]!;
    expect(updated.lastMessagePreview).toContain('好，开始发 v0.2.71');
    expect(updated.lastEntry).toEqual({
      kind: 'text',
      text: '好，开始发 v0.2.71 (NemoChonk 目录支持)',
    });
    expect(updated.lastMessageId).toBe('m-new');
    expect(updated.lastMessageAt).toBe(1_700_000_020_000);
    expect(updated.hasUnread).toBe(false);

    syncRosterFromTranscriptEntry(
      'strata-manage',
      { id: 't-end', kind: 'turn-ended', timestampMs: 1_700_000_030_000 } as TolerantTranscriptEntry,
      { isViewed: true, eventType: 'appended' },
    );
    expect(useRosterStore.getState().agents[0]?.isRunning).toBe(false);
  });

  it('does NOT let streaming reasoning suppress BotActivityRow', () => {
    const entries: TolerantTranscriptEntry[] = [
      { id: 'u1', kind: 'message', role: 'user', content: '帮我发新版', timestampMs: Date.now() },
      { id: 'a1', kind: 'message', role: 'assistant', content: '好，开始发 v0.2.71', timestampMs: Date.now() },
      { id: 'r1', kind: 'reasoning', content: 'checking git status...', isStreaming: true, timestampMs: Date.now() },
    ] as TolerantTranscriptEntry[];

    expect(hasVisibleStreamingMessage(entries)).toBe(false);
    expect(inferActiveTranscriptRun(entries)).toBe(true);
    const evalRes = evaluateBotActivity({ entries, isRunning: false });
    expect(evalRes.active).toBe(false);
    const evalRun = evaluateBotActivity({ entries, isRunning: true });
    expect(evalRun.active).toBe(true);
    expect(evalRun.state).toBe('thinking');
  });

  it('infers active run from unclosed tool-call after an interim assistant message and clears on turn-ended', () => {
    const now = Date.now();
    const runningEntries = [
      { id: 'u1', kind: 'message', role: 'user', content: '帮我发新版', timestampMs: now - 2000 },
      { id: 'a1', kind: 'message', role: 'assistant', content: '好，开始发 v0.2.71', timestampMs: now - 1500 },
      { id: 'tc1', kind: 'tool-call', toolCallId: 'c1', name: 'run_command', status: 'running', timestampMs: now - 1000 },
    ] as TolerantTranscriptEntry[];

    expect(inferActiveTranscriptRun(runningEntries, now)).toBe(true);

    const endedEntries = [
      ...runningEntries,
      { id: 'te1', kind: 'turn-ended', status: 'ok', timestampMs: now },
    ] as TolerantTranscriptEntry[];

    expect(inferActiveTranscriptRun(endedEntries, now)).toBe(false);
  });

  it('mounts BotActivityRow immediately on frame 1 when isRunning is true', () => {
    render(
      <BotActivityRow
        agentId="strata-manage"
        agentName="strata manage"
        avatarStyle="official"
        entries={[]}
        isRunning
        lang="zh"
      />,
    );
    expect(screen.getByTestId('chat-progress-indicator')).toBeTruthy();
  });

  it('disables Virtuoso followOutput conflict and renders bottom activity row for inferred running tool-call', async () => {
    const now = Date.now();
    useChatStore.setState({
      entriesByAgent: {
        'strata-manage': [
          { id: 'u1', kind: 'message', role: 'user', content: '帮我发新版', timestampMs: now - 2000 },
          { id: 'a1', kind: 'message', role: 'assistant', content: '好，开始发 v0.2.71', timestampMs: now - 1000 },
          { id: 'tc1', kind: 'tool-call', toolCallId: 'c1', name: 'bash', status: 'running', timestampMs: now - 500 },
        ] as TolerantTranscriptEntry[],
      },
      loadingInitialByAgent: { 'strata-manage': false },
    });

    render(
      <TranscriptList
        agentId="strata-manage"
        agentName="strata manage"
        isRunning={false}
        isGroup={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    const mockVirtuoso = screen.getByTestId('mock-virtuoso');
    expect(mockVirtuoso.getAttribute('data-follow-output')).toBe('false');
    expect(screen.getByTestId('chat-progress-indicator')).toBeTruthy();

    // Simulate user scrolling up far from bottom, then clicking jump-to-bottom: must NOT use smooth scrollTo
    Object.defineProperty(mockVirtuoso, 'scrollTop', { value: 100, writable: true, configurable: true });
    fireEvent.wheel(mockVirtuoso, { deltaY: -120 });
    fireEvent.scroll(mockVirtuoso);
    const jumpBtn = await screen.findByTestId('chat-jump-to-bottom');
    fireEvent.click(jumpBtn);
    expect(mockVirtuoso.scrollTo).not.toHaveBeenCalled();
  });
});
