import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AgentSummary } from '@rokbot/protocol';

const sseSpies = vi.hoisted(() => ({
  unsubRealtime: vi.fn(),
  startRealtimeSync: vi.fn(),
  stopRealtimeSync: vi.fn(),
}));

vi.mock('@/stores/sse-coordinator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/sse-coordinator')>();
  return {
    ...actual,
    startRealtimeSync: sseSpies.startRealtimeSync,
    stopRealtimeSync: sseSpies.stopRealtimeSync,
  };
});

import { Sidebar } from '@/components/workspace/Sidebar';
import { SpotlightShell } from '@/components/workspace/SpotlightShell';
import { TeachBarShell } from '@/components/workspace/TeachBarShell';
import { TemplatesModal } from '@/components/workspace/TemplatesModal';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { DESKTOP_BRIDGE_VERSION } from '@/transport/desktop-bridge';

if (typeof window !== 'undefined' && typeof window.PointerEvent === 'undefined') {
  class PolyfillPointerEvent extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 1;
      this.pointerType = params.pointerType ?? 'mouse';
    }
  }
  (window as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent =
    PolyfillPointerEvent as unknown as typeof PointerEvent;
}

function makeAgent(id: string, name: string, overrides: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id,
    name,
    title: '',
    description: '',
    role: 'assistant',
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    isActive: false,
    isRunning: false,
    isComposingMessage: false,
    lastEntry: null,
    lastMessageId: null,
    lastMessagePreview: null,
    lastMessagePreviewSource: null,
    lastMessageAuthorId: null,
    lastMessageAt: 1_700_000_000_000,
    newestEntryId: null,
    hasUnread: false,
    unreadCount: 0,
    lastViewedAt: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    awaitingUserResponse: null,
    notificationsEnabled: false,
    notifyOnUpdatesEnabled: true,
    isHiddenFromSidebar: false,
    origin: 'user',
    isGroup: false,
    memberIds: [],
    ...overrides,
  };
}

describe('Wave 40C Web UI workspace hygiene fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    sseSpies.startRealtimeSync.mockImplementation(() => sseSpies.unsubRealtime);

    vi.stubGlobal(
      'requestAnimationFrame',
      ((cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      }) as typeof requestAnimationFrame,
    );
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      lang: 'en',
      appearance: 'light',
      hostSettings: { mainAgentId: 'bot-1', pinnedAgentIds: [], sidebarSections: [] } as never,
      refreshHostContext: vi.fn().mockResolvedValue(undefined),
      loadModelSummary: vi.fn().mockResolvedValue(undefined),
    });
    useRosterStore.setState({
      agents: [makeAgent('bot-1', 'Alpha'), makeAgent('bot-2', 'Beta')],
      selectedAgentId: 'bot-1',
      loadAgents: vi.fn().mockResolvedValue(undefined),
      listArrangement: 'official',
      sidebarFilter: '',
    });
    useUiStore.setState({
      templatesOpen: false,
      lightbox: null,
      voiceCallAgentId: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
  });

  it('SpotlightShell does not tear down SSE or refetch context when toggling Bot picker, and still focuses composer on window focus only when picker is closed', async () => {
    const refreshHostContext = vi.fn().mockResolvedValue(undefined);
    const loadModelSummary = vi.fn().mockResolvedValue(undefined);
    const loadAgents = vi.fn().mockResolvedValue(undefined);
    useSessionStore.setState({ refreshHostContext, loadModelSummary });
    useRosterStore.setState({ loadAgents });

    const { unmount } = render(<SpotlightShell />);

    await waitFor(() => {
      expect(sseSpies.startRealtimeSync).toHaveBeenCalledTimes(1);
    });
    expect(refreshHostContext).toHaveBeenCalledTimes(1);
    expect(loadAgents).toHaveBeenCalledTimes(1);
    expect(loadModelSummary).toHaveBeenCalledTimes(1);
    expect(sseSpies.stopRealtimeSync).not.toHaveBeenCalled();

    const composerInput = (await screen.findByTestId('composer-input')) as HTMLTextAreaElement;
    const focusSpy = vi.spyOn(composerInput, 'focus');

    // Window focus while picker is closed focuses composer
    fireEvent(window, new Event('focus'));
    expect(focusSpy).toHaveBeenCalledTimes(1);

    // Toggle Bot picker open -> SSE must stay connected and no refetch occurs
    const agentSelectBtn = screen.getByTestId('spotlight-agent-select');
    fireEvent.click(agentSelectBtn);
    expect(screen.getByTestId('spotlight-agent-picker')).toBeInTheDocument();
    expect(sseSpies.startRealtimeSync).toHaveBeenCalledTimes(1);
    expect(sseSpies.unsubRealtime).not.toHaveBeenCalled();
    expect(sseSpies.stopRealtimeSync).not.toHaveBeenCalled();
    expect(refreshHostContext).toHaveBeenCalledTimes(1);
    expect(loadAgents).toHaveBeenCalledTimes(1);
    expect(loadModelSummary).toHaveBeenCalledTimes(1);

    // Window focus while picker is open must NOT steal focus to composer
    focusSpy.mockClear();
    fireEvent(window, new Event('focus'));
    expect(focusSpy).not.toHaveBeenCalled();

    // Toggle Bot picker closed -> SSE still stays connected; window focus focuses composer again
    fireEvent.click(agentSelectBtn);
    expect(screen.queryByTestId('spotlight-agent-picker')).not.toBeInTheDocument();
    expect(sseSpies.startRealtimeSync).toHaveBeenCalledTimes(1);
    expect(sseSpies.unsubRealtime).not.toHaveBeenCalled();
    expect(sseSpies.stopRealtimeSync).not.toHaveBeenCalled();

    fireEvent(window, new Event('focus'));
    expect(focusSpy).toHaveBeenCalledTimes(1);

    unmount();
    expect(sseSpies.unsubRealtime).toHaveBeenCalledTimes(1);
    expect(sseSpies.stopRealtimeSync).toHaveBeenCalledTimes(1);
  });

  it('TeachBarShell handles onPointerCancel consistently with onPointerUp by resetting dragging state and invoking dragBarEnd', async () => {
    const setBarInteractive = vi.fn().mockResolvedValue(undefined);
    const dragBarStart = vi.fn().mockResolvedValue(undefined);
    const dragBarMove = vi.fn();
    const dragBarEnd = vi.fn().mockResolvedValue(undefined);

    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      teach: {
        getBarState: vi.fn().mockResolvedValue({ visible: true, elapsedSec: 5, framesCount: 1 }),
        onBarStateChanged: () => () => undefined,
        setBarInteractive,
        dragBarStart,
        dragBarMove,
        dragBarEnd,
        sendBarAction: vi.fn().mockResolvedValue(undefined),
      },
    };

    render(<TeachBarShell />);
    const shell = await screen.findByTestId('teach-bar-shell');
    const pill = shell.firstElementChild as HTMLElement;
    expect(pill).toBeTruthy();

    fireEvent.pointerDown(pill, { button: 0, pointerId: 1 });
    expect(dragBarStart).toHaveBeenCalledTimes(1);

    // pointerLeave during active drag keeps bar interactive
    setBarInteractive.mockClear();
    fireEvent.pointerLeave(pill);
    expect(setBarInteractive).not.toHaveBeenCalled();

    // pointerCancel ends the drag and resets draggingRef
    fireEvent.pointerCancel(pill, { pointerId: 1 });
    expect(dragBarEnd).toHaveBeenCalledTimes(1);

    // Subsequent pointerCancel is a no-op because draggingRef was reset
    fireEvent.pointerCancel(pill, { pointerId: 1 });
    expect(dragBarEnd).toHaveBeenCalledTimes(1);

    // pointerLeave after pointerCancel restores click-through
    fireEvent.pointerLeave(pill);
    expect(setBarInteractive).toHaveBeenCalledWith(false);
  });

  it('TemplatesModal does not re-fetch listTemplates when agents array reference updates', async () => {
    const listTemplatesSpy = vi.spyOn(api, 'listTemplates').mockResolvedValue({
      ok: true,
      templates: [{ id: 'tpl-1', name: 'Helper', description: 'desc', instructions: 'hi' } as never],
    });

    useRosterStore.setState({
      agents: [],
      selectedAgentId: null,
    });
    useUiStore.setState({ templatesOpen: true });

    render(<TemplatesModal />);
    await waitFor(() => {
      expect(screen.getByTestId('template-item-tpl-1')).toBeInTheDocument();
    });
    expect(listTemplatesSpy).toHaveBeenCalledTimes(1);

    // Simulate roster-store updates (new agents array references) while modal stays open
    await act(async () => {
      useRosterStore.setState({
        agents: [makeAgent('bot-1', 'Alpha')],
      });
    });
    await act(async () => {
      useRosterStore.setState({
        agents: [makeAgent('bot-1', 'Alpha', { isRunning: true }), makeAgent('bot-2', 'Beta')],
      });
    });

    expect(listTemplatesSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('template-export-submit-btn')).not.toBeDisabled();
  });

  it('Sidebar popout window.open includes noopener,noreferrer', async () => {
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    useRosterStore.setState({
      agents: [makeAgent('bot-pop', 'PopBot')],
      selectedAgentId: 'bot-pop',
    });

    render(<Sidebar />);
    fireEvent.contextMenu(screen.getByTestId('sidebar-agent-bot-pop'), { clientX: 40, clientY: 40 });
    const popoutBtn = await screen.findByTestId('sidebar-menu-popout');
    fireEvent.click(popoutBtn);

    expect(openSpy).toHaveBeenCalledWith(
      '?popout=1&agentId=bot-pop',
      '_blank',
      'width=520,height=720,noopener,noreferrer',
    );
  });
});
