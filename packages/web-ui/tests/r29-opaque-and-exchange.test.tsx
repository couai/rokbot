import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { AgentExchangeDrawer } from '@/components/chat/AgentExchangeDrawer';
import { MessagePopover } from '@/components/chat/MessagePopover';
import { Sidebar } from '@/components/workspace/Sidebar';
import { api } from '@/transport';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

function makeAgent(id: string, name: string, patch?: Partial<AgentSummary>): AgentSummary {
  return {
    id,
    name,
    isGroup: false,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastMessageTimestampMs: 1_700_000_000_000,
    lastMessagePreview: 'Hi',
    ...patch,
  } as AgentSummary;
}

describe('Round 29: 100% opaque context menus, bell right-click mark-all-read, upstream sand-exchange-sheet', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useUiStore.setState({
      agentExchangeTarget: null,
      notificationsOpen: false,
      toasts: [],
    });
    useSessionStore.setState({
      lang: 'zh',
      unreadNotificationCount: 3,
      unreadNotificationIds: ['n-1', 'n-2', 'n-3'],
    });
    useRosterStore.setState({
      agents: [
        makeAgent('bot-self', 'RokBot', { hasUnread: true, unreadCount: 2 }),
        makeAgent('bot-peer', 'Researcher', { hasUnread: false, unreadCount: 0 }),
      ],
      selectedAgentId: 'bot-self',
      sidebarFilter: '',
    });
  });

  it('defines 100% solid opaque .rok-pop-glass and .rok-menu-opaque with zero translucency', () => {
    const css = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/app.css'),
      'utf8',
    );
    const blockMatch = css.match(/\.rok-pop-glass,\s*\.rok-menu-opaque\s*\{([^}]+)\}/);
    expect(blockMatch).not.toBeNull();
    const block = blockMatch![1]!;
    expect(block).toContain('backdrop-filter: none');
    expect(block).toContain('var(--rok-bg-card-opaque, var(--rok-bg-card))');
    expect(block).not.toContain('color-mix');
    expect(block).not.toMatch(/rgba\([^)]*,\s*0\.9/);

    expect(css).toContain('@keyframes rok-exchange-sheet-in');
    expect(css).toContain('@keyframes rok-exchange-sheet-out');
    expect(css).toContain('@keyframes rok-exchange-footer-in');
    expect(css).toContain('@keyframes rok-exchange-footer-out');
  });

  it('renders MessagePopover reaction bar and action menu with .rok-menu-opaque', () => {
    render(
      <MessagePopover
        anchor={{ left: 100, top: 100, right: 220, bottom: 132, width: 120, height: 32 }}
        activeEmojis={[]}
        actions={[
          { id: 'reply', label: '回复', icon: <span />, onSelect: vi.fn() },
          { id: 'copy', label: '复制', icon: <span />, onSelect: vi.fn() },
        ]}
        onReact={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByTestId('reaction-bar').className).toContain('rok-menu-opaque');
    expect(screen.getByTestId('message-action-menu').className).toContain('rok-menu-opaque');
  });

  it('removes inline mark-all-read from Sidebar top-left and provides it via opaque bell right-click menu', async () => {
    const markAllSpy = vi.spyOn(api.transport, 'request').mockResolvedValue({
      status: 200,
      headers: {},
      data: { ok: true, cleared: 1 },
    });

    render(<Sidebar />);

    // No crowded inline mark-all-read button in top-left header
    expect(screen.queryByTestId('sidebar-mark-all-read')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-bell-context-menu')).not.toBeInTheDocument();

    // Right-click the bell icon opens the opaque context menu with Mark all read + Notifications
    const bellBtn = screen.getByTestId('sidebar-notifications-btn');
    fireEvent.contextMenu(bellBtn, { clientX: 120, clientY: 36 });

    const menu = await screen.findByTestId('sidebar-bell-context-menu');
    expect(menu.className).toContain('rok-menu-opaque');
    expect(screen.getByTestId('sidebar-bell-open-notifications')).toHaveTextContent('通知中心');

    const markAllItem = screen.getByTestId('sidebar-mark-all-read');
    expect(markAllItem).toHaveTextContent('全部已读');
    expect(markAllItem).toHaveTextContent('1');

    fireEvent.click(markAllItem);
    await waitFor(() => {
      expect(markAllSpy).toHaveBeenCalledWith(
        expect.objectContaining({ method: 'POST', path: '/local/agents/read-all' }),
      );
    });
    expect(screen.queryByTestId('sidebar-bell-context-menu')).not.toBeInTheDocument();

    // Right-click again and open Notifications
    fireEvent.contextMenu(bellBtn, { clientX: 120, clientY: 36 });
    fireEvent.click(await screen.findByTestId('sidebar-bell-open-notifications'));
    expect(useUiStore.getState().notificationsOpen).toBe(true);
  });

  it('renders AgentExchangeDrawer as upstream sand-exchange-sheet with chat bubbles, close pill, empty state, and show-earlier', async () => {
    const baseMs = 1_700_000_000_000;
    const entries: TolerantTranscriptEntry[] = [
      {
        id: 'ex-1',
        kind: 'send-message',
        role: 'assistant',
        content: '帮我查一下 **杭州** 天气',
        fromAgent: { id: 'bot-self', name: 'RokBot' },
        toAgent: { id: 'bot-peer', name: 'Researcher' },
        timestampMs: baseMs,
      } as unknown as TolerantTranscriptEntry,
      {
        id: 'ex-2',
        kind: 'agent-message',
        role: 'user',
        content: '已查到：小雨转阴',
        fromAgent: { id: 'bot-peer', name: 'Researcher' },
        toAgent: { id: 'bot-self', name: 'RokBot' },
        timestampMs: baseMs + 60_000,
      } as unknown as TolerantTranscriptEntry,
    ];
    vi.spyOn(api, 'getAgentExchange').mockResolvedValue({ entries });
    const onClose = vi.fn();

    const { rerender } = render(
      <AgentExchangeDrawer
        target={{ agentId: 'bot-self', peerAgentId: 'bot-peer', peerName: 'Researcher' }}
        onClose={onClose}
      />,
    );

    const sheet = await screen.findByTestId('agent-exchange-drawer');
    expect(sheet).toHaveAttribute('role', 'dialog');
    expect(await screen.findByTestId('agent-exchange-item-ex-1')).toHaveAttribute(
      'data-exchange-side',
      'self',
    );
    expect(screen.getByTestId('agent-exchange-item-ex-2')).toHaveAttribute(
      'data-exchange-side',
      'peer',
    );
    expect(screen.getByTestId('agent-exchange-readonly-footer')).toHaveTextContent('关闭聊天');
    expect(screen.queryByTestId('agent-exchange-show-earlier')).not.toBeInTheDocument();

    // Clicking floating Close chat pill triggers graceful close
    await userEvent.click(screen.getByTestId('agent-exchange-close'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    // Empty state copy matches upstream
    vi.spyOn(api, 'getAgentExchange').mockResolvedValue({ entries: [] });
    rerender(
      <AgentExchangeDrawer
        target={{ agentId: 'bot-self', peerAgentId: 'bot-empty', peerName: 'EmptyBot' }}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByTestId('agent-exchange-empty')).toHaveTextContent('此智能体暂无消息');

    // Show earlier appears when entries.length >= 50
    const fifty: TolerantTranscriptEntry[] = Array.from({ length: 50 }, (_, i) => ({
      id: `m-${i}`,
      kind: 'agent-message',
      role: 'user',
      content: `msg ${i}`,
      fromAgent: { id: 'bot-peer', name: 'Researcher' },
      timestampMs: baseMs + i * 1000,
    })) as unknown as TolerantTranscriptEntry[];
    vi.spyOn(api, 'getAgentExchange').mockResolvedValue({ entries: fifty });
    rerender(
      <AgentExchangeDrawer
        target={{ agentId: 'bot-self', peerAgentId: 'bot-many', peerName: 'ManyBot' }}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByTestId('agent-exchange-show-earlier')).toHaveTextContent(
      '显示更早消息',
    );
  });

  it('constrains wide Markdown tables inside AgentExchangeDrawer bubbles so horizontal scroll stays inside .rok-table-wrap', async () => {
    const mdTable = [
      '| Col 1 | Col 2 | Col 3 | Col 4 | Col 5 |',
      '| --- | --- | --- | --- | --- |',
      '| Value 1 | Value 2 | Value 3 | Value 4 | Value 5 |',
    ].join('\n');
    const entries: TolerantTranscriptEntry[] = [
      {
        id: 'ex-tbl-1',
        kind: 'agent-message',
        role: 'assistant',
        content: mdTable,
        fromAgent: { id: 'bot-peer', name: 'Researcher' },
        toAgent: { id: 'bot-self', name: 'RokBot' },
        timestampMs: 1_700_000_000_000,
      } as unknown as TolerantTranscriptEntry,
    ];
    vi.spyOn(api, 'getAgentExchange').mockResolvedValue({ entries });

    render(
      <AgentExchangeDrawer
        target={{ agentId: 'bot-self', peerAgentId: 'bot-peer', peerName: 'Researcher' }}
        onClose={vi.fn()}
      />,
    );

    const item = await screen.findByTestId('agent-exchange-item-ex-tbl-1');
    expect(item.className).toContain('w-full');
    expect(item.className).toContain('min-w-0');

    const tableWrap = item.querySelector('.rok-table-wrap') as HTMLElement;
    expect(tableWrap).toBeTruthy();

    const row = tableWrap.closest('.flex.items-end.gap-2') as HTMLElement;
    expect(row).toBeTruthy();
    expect(row.className).toContain('w-full');
    expect(row.className).toContain('min-w-0');

    const bubble = tableWrap.closest('.rounded-\\[18px\\]') as HTMLElement;
    expect(bubble).toBeTruthy();
    expect(bubble.className).toContain('min-w-0');
  });

  it('shows jump-to-bottom pill in AgentExchangeDrawer after scrolling up >= 340px and scrolls back down cleanly', async () => {
    const baseMs = 1_700_000_000_000;
    const entries: TolerantTranscriptEntry[] = Array.from({ length: 12 }, (_, i) => ({
      id: `ex-scroll-${i}`,
      kind: i % 2 === 0 ? 'send-message' : 'agent-message',
      role: i % 2 === 0 ? 'assistant' : 'user',
      content: `Exchange message ${i}`,
      fromAgent:
        i % 2 === 0
          ? { id: 'bot-self', name: 'RokBot' }
          : { id: 'bot-peer', name: 'Researcher' },
      toAgent:
        i % 2 === 0
          ? { id: 'bot-peer', name: 'Researcher' }
          : { id: 'bot-self', name: 'RokBot' },
      timestampMs: baseMs + i * 1000,
    })) as unknown as TolerantTranscriptEntry[];
    vi.spyOn(api, 'getAgentExchange').mockResolvedValue({ entries });

    const { rerender } = render(
      <AgentExchangeDrawer
        target={{ agentId: 'bot-self', peerAgentId: 'bot-peer-scroll', peerName: 'Researcher' }}
        onClose={vi.fn()}
      />,
    );

    await screen.findByTestId('agent-exchange-item-ex-scroll-0');
    const scroller = screen.getByRole('log');

    let mockScrollTop = 1100;
    Object.defineProperty(scroller, 'scrollHeight', { value: 1600, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 500, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => mockScrollTop,
      set: (v: number) => {
        mockScrollTop = v;
      },
      configurable: true,
    });
    const scrollToMock = vi.fn(({ top }: { top?: number }) => {
      if (typeof top === 'number') mockScrollTop = top;
    });
    Object.defineProperty(scroller, 'scrollTo', {
      value: scrollToMock,
      configurable: true,
    });

    // Hidden initially at bottom
    fireEvent.scroll(scroller);
    expect(screen.queryByTestId('agent-exchange-jump-to-bottom')).not.toBeInTheDocument();

    // Small upward scroll (< 340px) keeps it hidden
    mockScrollTop = 900; // dist = 200 < 340
    fireEvent.scroll(scroller);
    expect(screen.queryByTestId('agent-exchange-jump-to-bottom')).not.toBeInTheDocument();

    // Larger upward scroll (>= 340px) shows pill with zh label
    mockScrollTop = 600; // dist = 500 >= 340
    fireEvent.scroll(scroller);
    const zhBtn = await screen.findByTestId('agent-exchange-jump-to-bottom');
    expect(zhBtn).toHaveTextContent('回到底部');

    // Clicking within 2400px uses smooth scrollTo and hides button
    await userEvent.click(zhBtn);
    expect(scrollToMock).toHaveBeenCalledWith({ top: 1600, behavior: 'smooth' });
    expect(screen.queryByTestId('agent-exchange-jump-to-bottom')).not.toBeInTheDocument();

    // Switch language to en and test distant jump (> 2400px) uses direct scrollTop
    useSessionStore.setState({ lang: 'en' });
    Object.defineProperty(scroller, 'scrollHeight', { value: 4000, configurable: true });
    scrollToMock.mockClear();
    mockScrollTop = 500; // dist = 3000 > 2400
    fireEvent.scroll(scroller);
    const enBtn = await screen.findByTestId('agent-exchange-jump-to-bottom');
    expect(enBtn).toHaveTextContent('Jump to latest');

    await userEvent.click(enBtn);
    expect(scrollToMock).not.toHaveBeenCalled();
    expect(mockScrollTop).toBe(4000);
    expect(screen.queryByTestId('agent-exchange-jump-to-bottom')).not.toBeInTheDocument();

    // Switching target resets visibility back to hidden
    mockScrollTop = 500;
    fireEvent.scroll(scroller);
    expect(await screen.findByTestId('agent-exchange-jump-to-bottom')).toBeInTheDocument();

    rerender(
      <AgentExchangeDrawer
        target={{ agentId: 'bot-self', peerAgentId: 'bot-peer-other', peerName: 'OtherBot' }}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(screen.queryByTestId('agent-exchange-jump-to-bottom')).not.toBeInTheDocument(),
    );
  });
});
