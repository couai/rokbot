import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { Sidebar } from '@/components/workspace/Sidebar';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';

function makeAgent(partial: Partial<AgentSummary> & { id: string; name: string }): AgentSummary {
  return {
    isActive: false,
    isRunning: false,
    hasUnread: false,
    unreadCount: 0,
    isHiddenFromSidebar: false,
    lastMessageAt: 1000,
    lastViewedAt: 1000,
    ...partial,
  } as unknown as AgentSummary;
}

describe('R61 pinned bots stay visible in read/unread (lastMessage) sidebar mode', () => {
  const agents = [
    makeAgent({ id: 'pin-1', name: 'ikun 总管', hasUnread: true, unreadCount: 2, lastMessageAt: 3000 }),
    makeAgent({ id: 'pin-2', name: '通用 bot', hasUnread: false, lastMessageAt: 2000, lastViewedAt: 2000 }),
    makeAgent({ id: 'row-unread', name: '未读助手', hasUnread: true, unreadCount: 1, lastMessageAt: 2500, lastViewedAt: 1000 }),
    makeAgent({ id: 'row-read', name: '已读助手', hasUnread: false, lastMessageAt: 1500, lastViewedAt: 2000 }),
  ];

  beforeEach(() => {
    useSessionStore.setState({
      lang: 'zh-CN',
      hostSettings: {
        pinnedAgentIds: ['pin-1', 'pin-2'],
        sidebarSections: [],
      } as never,
    });
    useRosterStore.setState({
      agents,
      selectedAgentId: 'row-read',
      listArrangement: 'official',
      sidebarFilter: '',
      collapsedSections: {
        pending: false,
        running: false,
        unread: false,
        read: false,
        custom: {},
      },
      manualUnreadAgentIds: {},
      draftPreviews: {},
      offline: false,
      snapshotStale: false,
    });
  });

  it('keeps pinned grid visible at top in both official and lastMessage modes without duplicating into status groups', () => {
    render(<Sidebar />);

    // Initially official mode: pinned grid has both pinned bots
    const pinnedOfficial = screen.getByTestId('sidebar-pinned-grid');
    expect(within(pinnedOfficial).getByText('ikun 总管')).toBeInTheDocument();
    expect(within(pinnedOfficial).getByText('通用 bot')).toBeInTheDocument();

    // Toggle to read/unread status grouping mode ('lastMessage')
    const toggleBtn = screen.getByTestId('sidebar-notifications-btn');
    fireEvent.click(toggleBtn);
    expect(useRosterStore.getState().listArrangement).toBe('lastMessage');

    // Top pinned grid MUST still be visible with both pinned bots
    const pinnedGrouped = screen.getByTestId('sidebar-pinned-grid');
    expect(within(pinnedGrouped).getByText('ikun 总管')).toBeInTheDocument();
    expect(within(pinnedGrouped).getByText('通用 bot')).toBeInTheDocument();

    // Pinned bots MUST NOT be duplicated inside status groups, while unpinned bots appear there
    const unreadGroup = screen.getByTestId('sidebar-group-unread');
    expect(within(unreadGroup).getByText('未读助手')).toBeInTheDocument();
    expect(within(unreadGroup).queryByText('ikun 总管')).not.toBeInTheDocument();

    const readGroup = screen.getByTestId('sidebar-group-read');
    expect(within(readGroup).getByText('已读助手')).toBeInTheDocument();
    expect(within(readGroup).queryByText('通用 bot')).not.toBeInTheDocument();

    // Toggle back to official mode: pinned grid still intact
    fireEvent.click(toggleBtn);
    expect(useRosterStore.getState().listArrangement).toBe('official');
    const pinnedBack = screen.getByTestId('sidebar-pinned-grid');
    expect(within(pinnedBack).getByText('ikun 总管')).toBeInTheDocument();
    expect(within(pinnedBack).getByText('通用 bot')).toBeInTheDocument();
  });

  it('filters pinned grid consistently in lastMessage mode', () => {
    useRosterStore.setState({ listArrangement: 'lastMessage', sidebarFilter: '总管' });
    render(<Sidebar />);

    const pinned = screen.getByTestId('sidebar-pinned-grid');
    expect(within(pinned).getByText('ikun 总管')).toBeInTheDocument();
    expect(within(pinned).queryByText('通用 bot')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-group-unread')).not.toBeInTheDocument();
    expect(screen.queryByTestId('sidebar-group-read')).not.toBeInTheDocument();
  });
});
