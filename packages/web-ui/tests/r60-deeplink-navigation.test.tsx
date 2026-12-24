import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { applyDesktopDeepLink, resolveDeepLinkAgent } from '@/App';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useUiStore } from '@/stores/ui-store';

function makeAgent(id: string, name: string): AgentSummary {
  return {
    id,
    name,
    isActive: false,
    isRunning: false,
    hasUnread: false,
    unreadCount: 0,
    isHiddenFromSidebar: false,
  } as unknown as AgentSummary;
}

describe('R60 desktop deep-link navigation & overlay dismissal', () => {
  const agents = [
    makeAgent('bot-alpha', 'Alpha'),
    makeAgent('bot-gen', '通用 bot'),
    makeAgent('bot-short', '通用'),
  ];

  beforeEach(() => {
    useRosterStore.setState({
      agents,
      selectedAgentId: 'bot-alpha',
      manualUnreadAgentIds: {},
    });
    useChatStore.setState({
      entriesByAgent: {
        'bot-alpha': [{ id: 'e-1', kind: 'message', role: 'assistant', text: 'hi' } as never],
      },
    });
    useUiStore.setState({
      route: 'workspace',
      mobileView: 'list',
      settingsOpen: true,
      settingsSection: 'updates',
      connectorsOpen: true,
      notificationsOpen: true,
      searchOpen: true,
      pluginStudioOpen: true,
      pluginDrawer: { pluginId: 'agy-remote', title: 'AGY', url: 'https://example.com' },
      lightbox: { images: [{ id: 'i1', src: 'data:image/png;base64,a', name: 'a.png' }], index: 0 },
      computerModal: { agentId: 'bot-alpha' },
      stageItem: { id: 's1', kind: 'code', title: 'file.ts' },
      agentExchangeTarget: { agentId: 'bot-alpha', peerAgentId: 'bot-gen', peerName: '通用 bot' },
      accountSwitcherOpen: true,
      tasksHubOpen: true,
      templatesOpen: true,
      traysOpen: true,
      changelogOpen: true,
      shortcutsOpen: true,
      newBotOpen: true,
      newGroupOpen: true,
      onboardingOpen: true,
      hiddenDrawerOpen: true,
      toolDrawerEntry: { id: 't1', kind: 'tool-call' } as never,
    });
  });

  it('resolves agents by exact id, case-insensitive id, and longest separator-prefixed title', () => {
    expect(resolveDeepLinkAgent(agents, 'bot-gen')?.id).toBe('bot-gen');
    expect(resolveDeepLinkAgent(agents, 'BOT-ALPHA')?.id).toBe('bot-alpha');
    expect(resolveDeepLinkAgent(agents, '', '通用 bot · 需要处理')?.id).toBe('bot-gen');
    expect(resolveDeepLinkAgent(agents, 'system', '通用 bot needs your input')?.id).toBe('bot-gen');
  });

  it('dismisses all blocking overlays and selects target agent on agent deep link', () => {
    const actions = {
      setAppearance: vi.fn(),
      setPendingConnectLink: vi.fn(),
      setRoute: vi.fn(),
      openConnectors: vi.fn(),
      openSettings: vi.fn(),
    };

    applyDesktopDeepLink({ kind: 'agent', agentId: '', title: '通用 bot · 需要处理' }, actions);

    const ui = useUiStore.getState();
    expect(ui.settingsOpen).toBe(false);
    expect(ui.connectorsOpen).toBe(false);
    expect(ui.notificationsOpen).toBe(false);
    expect(ui.searchOpen).toBe(false);
    expect(ui.pluginStudioOpen).toBe(false);
    expect(ui.pluginDrawer).toBeNull();
    expect(ui.lightbox).toBeNull();
    expect(ui.computerModal).toBeNull();
    expect(ui.stageItem).toBeNull();
    expect(ui.agentExchangeTarget).toBeNull();
    expect(ui.accountSwitcherOpen).toBe(false);
    expect(ui.tasksHubOpen).toBe(false);
    expect(ui.templatesOpen).toBe(false);
    expect(ui.traysOpen).toBe(false);
    expect(ui.changelogOpen).toBe(false);
    expect(ui.shortcutsOpen).toBe(false);
    expect(ui.newBotOpen).toBe(false);
    expect(ui.newGroupOpen).toBe(false);
    expect(ui.onboardingOpen).toBe(false);
    expect(ui.hiddenDrawerOpen).toBe(false);
    expect(ui.toolDrawerEntry).toBeNull();
    expect(ui.route).toBe('workspace');
    expect(ui.mobileView).toBe('chat');
    expect(useRosterStore.getState().selectedAgentId).toBe('bot-gen');
  });

  it('refreshes chat tail when clicking a notification for the already-selected agent', () => {
    const refreshTailSpy = vi.fn(async () => undefined);
    useChatStore.setState({ refreshTail: refreshTailSpy });

    applyDesktopDeepLink(
      { kind: 'agent', agentId: 'bot-alpha', title: 'Alpha' },
      {
        setAppearance: vi.fn(),
        setPendingConnectLink: vi.fn(),
        setRoute: vi.fn(),
        openConnectors: vi.fn(),
        openSettings: vi.fn(),
      },
    );

    expect(useRosterStore.getState().selectedAgentId).toBe('bot-alpha');
    expect(useUiStore.getState().settingsOpen).toBe(false);
    expect(refreshTailSpy).toHaveBeenCalledWith('bot-alpha');
  });

  it('dismisses overlays and opens target settings section on settings deep link', () => {
    const openSettings = vi.fn();
    applyDesktopDeepLink(
      { kind: 'settings', anchor: 'plugins', query: {} },
      {
        setAppearance: vi.fn(),
        setPendingConnectLink: vi.fn(),
        setRoute: vi.fn(),
        openConnectors: vi.fn(),
        openSettings,
      },
    );

    expect(useUiStore.getState().lightbox).toBeNull();
    expect(useUiStore.getState().computerModal).toBeNull();
    expect(openSettings).toHaveBeenCalledWith('connectors');
  });
});
