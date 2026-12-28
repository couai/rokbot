import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TraysDrawer } from '@/components/workspace/TraysDrawer';
import { TemplatesModal } from '@/components/workspace/TemplatesModal';
import { Sidebar } from '@/components/workspace/Sidebar';
import { BotToolsSubTab } from '@/components/detail/BotDetailSubTabs';
import { api, resetTransportForTesting } from '@/transport';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { clearBotDetailCache } from '@/lib/bot-detail-cache';

describe('Side-branch audit follow-up fixes (Web UI)', () => {
  beforeEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
    clearBotDetailCache();

    useSessionStore.setState({
      authenticated: true,
      lang: 'en',
      activeAccount: {
        id: 'acc-1',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-1',
        label: 'Host',
        pairedAt: 1,
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
      },
      hostSettings: {
        mainAgentId: 'bot-1',
        pinnedAgentIds: [],
        sidebarSections: [{ id: 'sec-1', name: 'Work', title: 'Work', agentIds: ['bot-1'] }],
        notifications: { isEnabled: true },
      },
      trays: [],
      boxDiskPressure: null,
    });

    useRosterStore.setState({
      agents: [
        {
          id: 'bot-1',
          name: 'Alpha',
          title: '',
          description: '',
          avatarColor: '#EA580C',
          isGroup: false,
          isRunning: false,
          isComposingMessage: false,
          isHiddenFromSidebar: false,
          hasUnread: false,
          unreadCount: 0,
        } as never,
      ],
      selectedAgentId: 'bot-1',
      listArrangement: 'official',
    });

    useUiStore.setState({
      traysOpen: false,
      templatesOpen: false,
      sidebarCollapsed: false,
    });

    resetTransportForTesting({
      mode: 'browser',
      lastEventId: undefined,
      routeType: 'direct',
      init: vi.fn(async () => null),
      listAccounts: vi.fn(async () => []),
      getActiveAccount: vi.fn(async () => null),
      pair: vi.fn(),
      switchAccount: vi.fn(),
      removeAccount: vi.fn(),
      setAdminPassword: vi.fn(),
      request: vi.fn(async () => ({ status: 200, headers: {}, data: {} as never })),
      rpc: vi.fn(async () => ({} as never)),
      subscribeEvents: vi.fn(() => () => undefined),
      assetUrl: (p) => p,
      saveFile: vi.fn(async () => null),
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('adds p-4 body padding to TraysDrawer, TemplatesModal, and Sidebar hidden-bots-drawer', async () => {
    useUiStore.setState({ traysOpen: true });
    render(<TraysDrawer />);
    expect(screen.getByTestId('trays-drawer').className).toContain('p-4');
    cleanup();

    useUiStore.setState({ templatesOpen: true });
    render(<TemplatesModal />);
    expect(screen.getByTestId('templates-modal').className).toContain('p-4');
    cleanup();

    useRosterStore.setState({
      agents: [
        {
          id: 'bot-hidden',
          name: 'HiddenBot',
          title: '',
          description: '',
          avatarColor: '#2563EB',
          isGroup: false,
          isRunning: false,
          isComposingMessage: false,
          isHiddenFromSidebar: true,
          hasUnread: false,
          unreadCount: 0,
        } as never,
      ],
    });
    render(<Sidebar />);
    const hiddenBtn = await screen.findByTestId('sidebar-hidden-bots-btn');
    fireEvent.click(hiddenBtn);
    expect(screen.getByTestId('hidden-bots-drawer').className).toContain('p-4');
  });

  it('anchors sidebar section menu inside the relative section header with top-full/bottom-full positioning', async () => {
    render(<Sidebar />);
    const moreBtn = await screen.findByTestId('sidebar-section-more-sec-1');
    fireEvent.click(moreBtn);
    const menu = await screen.findByTestId('sidebar-section-menu-sec-1');
    expect(menu.className).toContain('top-full');
    expect(menu.className).not.toContain('top-8');
    // Parent element is the relative section header wrapper, not the outer <section> containing child bot rows.
    const parent = menu.parentElement!;
    expect(parent.tagName).toBe('DIV');
    expect(parent.className).toContain('relative');
    expect(parent.contains(moreBtn)).toBe(true);
  });

  it('clears child CUA overrides and legacy cua-driver with explicit inherit when changing parent computer level', async () => {
    vi.spyOn(api, 'listConnectors').mockResolvedValue([]);
    vi.spyOn(api, 'getBotToolPermissions').mockResolvedValue({
      agentId: 'bot-1',
      defaultLevel: 'deny',
      connectors: { computer: 'allow', 'cua-driver': 'allow' },
      tools: { computer_observe: 'allow', computer_act: 'allow' },
    });
    const updateSpy = vi.spyOn(api, 'updateBotToolPermissions').mockResolvedValue({
      agentId: 'bot-1',
      defaultLevel: 'deny',
      connectors: { computer: 'ask' },
      tools: {},
    });

    render(<BotToolsSubTab agentId="bot-1" />);
    const row = await screen.findByTestId('bot-connector-perm-computer');
    const askBtn = Array.from(row.querySelectorAll('button')).find((b) => b.textContent === 'Ask')!;
    fireEvent.click(askBtn);

    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    expect(updateSpy).toHaveBeenCalledWith('bot-1', {
      connectors: { computer: 'ask', 'cua-driver': 'inherit' },
      tools: { computer_observe: 'inherit', computer_act: 'inherit' },
    });
  });

  it('sends explicit inherit when clearing a single child tool override in BotToolsSubTab', async () => {
    vi.spyOn(api, 'listConnectors').mockResolvedValue([]);
    vi.spyOn(api, 'getBotToolPermissions').mockResolvedValue({
      agentId: 'bot-1',
      defaultLevel: 'ask',
      connectors: { computer: 'allow' },
      tools: { computer_observe: 'deny' },
    });
    const updateSpy = vi.spyOn(api, 'updateBotToolPermissions').mockResolvedValue({
      agentId: 'bot-1',
      defaultLevel: 'ask',
      connectors: { computer: 'allow' },
      tools: {},
    });

    render(<BotToolsSubTab agentId="bot-1" />);
    const toolGroup = await screen.findByTestId('bot-tool-overrides-computer');
    const trigger = toolGroup.querySelector('button')!;
    fireEvent.click(trigger);
    const inheritOpt = await screen.findByRole('option', { name: /Inherit/i });
    fireEvent.click(inheritOpt);

    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    expect(updateSpy).toHaveBeenCalledWith('bot-1', {
      tools: { computer_observe: 'inherit' },
    });
  });
});
