import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { Composer } from '@/components/chat/Composer';
import { BotDetailPanel } from '@/components/detail/BotDetailPanel';
import { NewBotDialog } from '@/components/workspace/NewBotDialog';
import { Sidebar } from '@/components/workspace/Sidebar';
import { COMPOSER_FOCUS_EVENT, isDesktopFocusEnvironment, requestComposerFocus } from '@/lib/desktop-focus';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeBot(id: string, name: string): AgentSummary {
  return {
    id,
    name,
    title: '',
    description: '',
    isGroup: false,
    isRunning: false,
    isComposingMessage: false,
    unreadCount: 0,
    notifyOnUpdatesEnabled: true,
    hasCustomAvatar: false,
    memberIds: [],
  } as unknown as AgentSummary;
}

describe('r69 auto-focus UX across desktop and dialogs', () => {
  const bot1 = makeBot('bot-1', 'Alpha');
  const bot2 = makeBot('bot-2', 'Beta');

  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1280 });
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((q: string) => ({
        matches: q.includes('pointer: fine'),
        media: q,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    useSessionStore.setState({ lang: 'zh-CN', authenticated: true } as never);
    useRosterStore.setState({
      agents: [bot1, bot2],
      selectedAgentId: bot1.id,
      pinnedIds: [],
      sidebarSections: [],
      sidebarFilter: '',
      listArrangement: 'grouped',
      collapsedSections: {},
      draftPreviews: {},
      offline: false,
      snapshotStale: false,
    } as never);
    useChatStore.setState({
      entriesByAgent: { [bot1.id]: [], [bot2.id]: [] },
      draftsByAgent: {},
      loadingByAgent: {},
      hasMoreByAgent: {},
    } as never);
    useUiStore.setState({
      newBotOpen: false,
      newGroupOpen: false,
      settingsOpen: false,
      searchOpen: false,
      connectorsOpen: false,
      shortcutsOpen: false,
      traysOpen: false,
      tasksHubOpen: false,
      templatesOpen: false,
      accountSwitcherOpen: false,
      onboardingOpen: false,
      changelogOpen: false,
      lightbox: null,
      computerModal: null,
      voiceCallAgentId: null,
      rightPanelOpen: true,
      rightPanelTab: 'detail',
    } as never);

    vi.spyOn(api, 'getSuggestions').mockResolvedValue({ suggestions: [], phrases: [], frequent: [] } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('detects desktop vs mobile focus environments properly', () => {
    expect(isDesktopFocusEnvironment()).toBe(true);
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 390 });
    expect(isDesktopFocusEnvironment()).toBe(false);
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1280 });
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((q: string) => ({
        matches: q.includes('pointer: coarse'),
        media: q,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    expect(isDesktopFocusEnvironment()).toBe(false);
  });

  it('auto-focuses new-bot name input every time NewBotDialog opens', async () => {
    render(<NewBotDialog />);
    act(() => {
      useUiStore.getState().setNewBotOpen(true);
    });
    const firstInput = await screen.findByTestId('new-bot-name-input');
    await waitFor(() => expect(document.activeElement).toBe(firstInput));

    act(() => {
      useUiStore.getState().setNewBotOpen(false);
    });
    await waitFor(() => expect(screen.queryByTestId('new-bot-name-input')).toBeNull());

    act(() => {
      useUiStore.getState().setNewBotOpen(true);
    });
    const secondInput = await screen.findByTestId('new-bot-name-input');
    await waitFor(() => expect(document.activeElement).toBe(secondInput));
  });

  it('auto-focuses Composer on desktop when switching Bots or clicking a Bot (including same Bot)', async () => {
    const { rerender } = render(
      <div>
        <Sidebar />
        <Composer agent={bot1} />
      </div>,
    );
    const textarea = screen.getByTestId('composer-input');
    await waitFor(() => expect(document.activeElement).toBe(textarea));

    (textarea as HTMLTextAreaElement).blur();
    expect(document.activeElement).not.toBe(textarea);

    // Clicking the already-selected Bot still dispatches COMPOSER_FOCUS_EVENT on desktop
    const spy = vi.fn();
    window.addEventListener(COMPOSER_FOCUS_EVENT, spy);
    fireEvent.click(screen.getByTestId('sidebar-agent-bot-1'));
    expect(spy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(document.activeElement).toBe(textarea));
    window.removeEventListener(COMPOSER_FOCUS_EVENT, spy);

    // Switching to another Bot re-focuses Composer
    (textarea as HTMLTextAreaElement).blur();
    rerender(
      <div>
        <Sidebar />
        <Composer agent={bot2} />
      </div>,
    );
    await waitFor(() => expect(document.activeElement).toBe(textarea));
  });

  it('does NOT auto-focus Composer on compact mobile viewport', async () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 390 });
    render(<Composer agent={bot1} />);
    const textarea = screen.getByTestId('composer-input');
    act(() => {
      requestComposerFocus();
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(document.activeElement).not.toBe(textarea);
  });

  it('does NOT steal focus from an open blocking modal when switching Bots', async () => {
    const { rerender } = render(
      <div>
        <NewBotDialog />
        <Composer agent={bot1} />
      </div>,
    );
    act(() => {
      useUiStore.getState().setNewBotOpen(true);
    });
    const modalInput = await screen.findByTestId('new-bot-name-input');
    await waitFor(() => expect(document.activeElement).toBe(modalInput));

    rerender(
      <div>
        <NewBotDialog />
        <Composer agent={bot2} />
      </div>,
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(document.activeElement).toBe(modalInput);
  });

  it('auto-focuses name input when opening Edit Profile in BotDetailPanel', async () => {
    render(<BotDetailPanel />);
    fireEvent.click(screen.getByTestId('detail-edit-btn'));
    await waitFor(() => {
      const inputs = document.querySelectorAll('[role="dialog"] input[type="text"]');
      expect(inputs.length).toBeGreaterThan(0);
      expect(document.activeElement).toBe(inputs[0]);
    });
  });
});
