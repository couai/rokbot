import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { RokBotSwitch } from '@/components/common/RokBotSwitch';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { NewBotDialog } from '@/components/workspace/NewBotDialog';
import { NewGroupDialog } from '@/components/workspace/NewGroupDialog';
import { SearchDialog, jumpToTranscriptEntry } from '@/components/workspace/SearchDialog';
import { Sidebar } from '@/components/workspace/Sidebar';
import { WorkspacePage } from '@/components/workspace/WorkspacePage';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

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

const scrollToIndexSpy = vi.fn();

vi.mock('react-virtuoso', () => ({
  Virtuoso: React.forwardRef(
    (
      props: {
        data?: unknown[];
        firstItemIndex?: number;
        itemContent?: (index: number, item: unknown) => React.ReactNode;
        className?: string;
      },
      ref: React.Ref<{ scrollToIndex: typeof scrollToIndexSpy }>,
    ) => {
      React.useImperativeHandle(ref, () => ({
        scrollToIndex: scrollToIndexSpy,
      }));
      const base = props.firstItemIndex ?? 0;
      return (
        <div data-testid="mock-virtuoso" className={props.className}>
          {(props.data ?? []).map((item, idx) => (
            <React.Fragment key={idx}>
              {props.itemContent?.(base + idx, item)}
            </React.Fragment>
          ))}
        </div>
      );
    },
  ),
}));

function makeAgent(id: string, name: string, patch: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id,
    name,
    title: 'Assistant',
    description: '',
    role: 'assistant',
    createdAtMs: 1000,
    updatedAtMs: 1000,
    isActive: false,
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

describe('Phase B Parity (Domain 5 + RokBotSwitch)', () => {
  beforeEach(() => {
    localStorage.clear();
    scrollToIndexSpy.mockClear();
    vi.restoreAllMocks();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-pb',
      lang: 'en',
      appearance: 'light',
      connectionState: 'open',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
      cache: null,
    });
    useRosterStore.setState({
      agents: [],
      selectedAgentId: null,
      listArrangement: 'official',
      sidebarFilter: '',
      collapsedSections: { pending: false, running: false, unread: false, read: false, custom: {} },
    });
    useUiStore.setState({
      toasts: [],
      pendingJumpEntryId: null,
      settingsOpen: false,
      connectorsOpen: false,
      searchOpen: false,
      newBotOpen: false,
      newGroupOpen: false,
      notificationsOpen: false,
      voiceCallAgentId: null,
      lightbox: null,
      rightPanelOpen: true,
      rightPanelTab: 'detail',
      mobileView: 'list',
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
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('1. SearchDialog deep jump uses setPendingJumpEntryId without CustomEvent, paginates TranscriptList & pulses target', async () => {
    const bot1 = makeAgent('bot-1', 'Alpha');
    const bot2 = makeAgent('bot-2', 'Beta');
    useRosterStore.setState({ agents: [bot1, bot2], selectedAgentId: 'bot-1' });

    const jumpEventSpy = vi.fn();
    window.addEventListener('rokbot:jump-to-entry', jumpEventSpy);

    jumpToTranscriptEntry('bot-2', 'entry-old-42');
    expect(useRosterStore.getState().selectedAgentId).toBe('bot-2');
    expect(useUiStore.getState().pendingJumpEntryId).toBe('entry-old-42');
    expect(jumpEventSpy).not.toHaveBeenCalled();
    window.removeEventListener('rokbot:jump-to-entry', jumpEventSpy);

    // TranscriptList paginates older pages until entry-old-42 is loaded, then scrolls centered & highlights
    const page0Entry: TolerantTranscriptEntry = {
      id: 'entry-new-100',
      seq: 100,
      kind: 'message',
      role: 'assistant',
      content: 'Latest message',
      timestampMs: 3000,
    };
    const page1Entry: TolerantTranscriptEntry = {
      id: 'entry-mid-70',
      seq: 70,
      kind: 'message',
      role: 'assistant',
      content: 'Middle message',
      timestampMs: 2000,
    };
    const targetEntry: TolerantTranscriptEntry = {
      id: 'entry-old-42',
      seq: 42,
      kind: 'message',
      role: 'assistant',
      content: 'Deep jump target',
      timestampMs: 1000,
    };

    const windowSpy = vi
      .spyOn(api, 'getAgentTranscriptWindow')
      .mockResolvedValueOnce({ entries: [page1Entry], nextBeforeSeq: 60 })
      .mockResolvedValueOnce({ entries: [targetEntry], nextBeforeSeq: null });

    useChatStore.setState({
      entriesByAgent: { 'bot-2': [page0Entry] },
      nextBeforeSeqByAgent: { 'bot-2': 90 },
    });

    render(
      <TranscriptList
        agentId="bot-2"
        isGroup={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(windowSpy).toHaveBeenCalledTimes(2);
      expect(scrollToIndexSpy).toHaveBeenCalledWith(
        expect.objectContaining({ index: 0, align: 'center', behavior: 'smooth' }),
      );
    });

    const targetNode = screen.getByTestId('transcript-entry-entry-old-42');
    expect(targetNode).toHaveAttribute('data-highlighted', 'true');
    expect(targetNode.className).toContain('rok-anchor-highlight');
    expect(useUiStore.getState().pendingJumpEntryId).toBeNull();
  });

  it('2. SearchDialog exposes Bots/Group chats/Routines tabs, includes Files & Routines in All, wires Search older..., clear ×, rok-spring-pop, and font-semibold highlight', async () => {
    const bot = makeAgent('b1', 'Atlas Bot', { title: 'Research' });
    const grp = makeAgent('g1', 'Launch Squad', { isGroup: true, memberIds: ['b1'], title: 'Ship team' });
    useRosterStore.setState({ agents: [bot, grp], selectedAgentId: 'b1' });
    useUiStore.setState({ searchOpen: true });

    const searchMsgsSpy = vi
      .spyOn(api, 'searchMessages')
      .mockResolvedValueOnce({
        ok: true,
        bots: [],
        matches: [{ agentId: 'b1', entryId: 'm-1', snippet: 'Launch checklist ready', timestampMs: 1000 }],
        items: [{ agentId: 'b1', entryId: 'm-1', snippet: 'Launch checklist ready', timestampMs: 1000 }],
        coverage: { kind: 'resumable', continuation: 'cur-older-1' },
      })
      .mockResolvedValueOnce({
        ok: true,
        bots: [],
        matches: [{ agentId: 'b1', entryId: 'm-0', snippet: 'Older Launch notes', timestampMs: 500 }],
        items: [{ agentId: 'b1', entryId: 'm-0', snippet: 'Older Launch notes', timestampMs: 500 }],
        coverage: { kind: 'complete' },
      });

    vi.spyOn(api, 'searchMedia').mockResolvedValue({
      items: [
        {
          agentId: 'b1',
          entryId: 'f-1',
          path: '/tmp/launch-plan.pdf',
          fileName: 'launch-plan.pdf',
          mimeType: 'application/pdf',
          kind: 'file',
          timestampMs: 900,
        },
      ],
    });

    vi.spyOn(api, 'getAgentAutomations').mockImplementation(async (id) =>
      id === 'b1'
        ? [
            {
              id: 'rt-1',
              agentId: 'b1',
              name: 'Launch Daily Sync',
              prompt: 'Check launch blockers',
              enabled: true,
              triggerType: 'cron',
              schedule: { kind: 'cron', cron: '0 9 * * *' },
            },
          ]
        : [],
    );

    render(<SearchDialog />);

    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('rok-spring-pop');

    // Scope tabs present
    expect(screen.getByTestId('search-tab-all')).toBeInTheDocument();
    expect(screen.getByTestId('search-tab-bots')).toBeInTheDocument();
    expect(screen.getByTestId('search-tab-groups')).toBeInTheDocument();
    expect(screen.getByTestId('search-tab-messages')).toBeInTheDocument();
    expect(screen.getByTestId('search-tab-files')).toBeInTheDocument();
    expect(screen.getByTestId('search-tab-routines')).toBeInTheDocument();

    // Type query in All tab -> shows Bots & Groups, Messages, Files, Routines + font-semibold highlight (no <mark>)
    const input = screen.getByTestId('search-dialog-input');
    await userEvent.type(input, 'Launch');

    await waitFor(() => {
      expect(screen.getByTestId('search-msg-hit-m-1')).toBeInTheDocument();
      expect(screen.getByTestId('search-all-files-section')).toBeInTheDocument();
      expect(screen.getByTestId('search-all-routines-section')).toBeInTheDocument();
    });

    // No <mark> box; font-semibold span highlight instead
    expect(dialog.querySelector('mark')).toBeNull();
    const hitSnippet = screen.getByTestId('search-msg-hit-m-1').querySelector('p span.font-semibold');
    expect(hitSnippet).toHaveTextContent('Launch');

    // "Search older..." continuation pagination
    const loadOlderBtn = screen.getByTestId('search-messages-load-more');
    expect(loadOlderBtn).toHaveTextContent('Search older...');
    await userEvent.click(loadOlderBtn);
    await waitFor(() => {
      expect(searchMsgsSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: 'Launch', cursor: 'cur-older-1' }),
      );
      expect(screen.getByTestId('search-msg-hit-m-0')).toBeInTheDocument();
    });

    // Bots tab filters single bots only; Group chats tab filters groups only
    await userEvent.click(screen.getByTestId('search-tab-bots'));
    expect(screen.queryByTestId('search-bot-hit-g1')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('search-tab-groups'));
    expect(screen.getByTestId('search-bot-hit-g1')).toBeInTheDocument();
    expect(screen.queryByTestId('search-bot-hit-b1')).not.toBeInTheDocument();

    // Routines tab clicking jumps to bot routines sub-tab
    await userEvent.click(screen.getByTestId('search-tab-routines'));
    await waitFor(() => expect(screen.getByTestId('search-routine-hit-rt-1')).toBeInTheDocument());

    // Explicit × clear button clears query
    await userEvent.click(screen.getByTestId('search-clear-btn'));
    expect((input as HTMLInputElement).value).toBe('');

    await userEvent.click(screen.getByTestId('search-routine-hit-rt-1'));
    expect(useRosterStore.getState().selectedAgentId).toBe('b1');
    expect(useUiStore.getState().rightPanelTab).toBe('routines');
    expect(useUiStore.getState().searchOpen).toBe(false);
  });

  it('3. Sidebar + popover click-outside/Escape, 104px pinned tile slots, TypingDots, and context menu spring/Escape/clamp', async () => {
    const pinnedOne = makeAgent('p1', 'PinnedRunning', { isRunning: true });
    const rowRunning = makeAgent('r1', 'WorkerRunning', { isRunning: true });
    const rowIdle = makeAgent('i1', 'IdleBot');

    useSessionStore.setState({
      hostSettings: {
        pinnedAgentIds: ['p1'],
        sidebarSections: [
          { id: 's1', name: 'Sec A', title: 'Sec A', agentIds: [], collapsed: false },
          { id: 's2', name: 'Sec B', title: 'Sec B', agentIds: [], collapsed: false },
        ],
        notifications: { isEnabled: false },
      },
    });
    useRosterStore.setState({
      agents: [pinnedOne, rowRunning, rowIdle],
      selectedAgentId: 'p1',
      listArrangement: 'official',
    });

    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 400 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 500 });

    render(<Sidebar />);

    // 1 pinned tile locked to centered 104px max-width slot (not 1fr stretching 100%)
    const grid = screen.getByTestId('sidebar-pinned-grid');
    expect(grid).toHaveStyle({ gridTemplateColumns: 'repeat(1, minmax(0, 104px))' });
    expect(grid.className).toContain('justify-center');
    expect(screen.getByTestId('sidebar-agent-p1').className).toContain('max-w-[104px]');

    // Working living state indicator on running/pinned-running bots (not idle)
    expect(screen.getByTestId('sidebar-agent-r1').querySelector('[data-living-state="working"]')).toBeTruthy();
    expect(screen.getByTestId('sidebar-agent-p1').querySelector('[data-living-state="working"]')).toBeTruthy();
    expect(screen.getByTestId('sidebar-agent-i1').querySelector('[data-living-state="idle"]')).toBeTruthy();
    expect(screen.getByTestId('sidebar-agent-i1').querySelector('[data-living-state="working"]')).toBeNull();

    // '+' popover uses rok-spring-pop, does NOT close on mouseLeave, closes on click-outside and Escape
    await userEvent.click(screen.getByTestId('sidebar-new-btn'));
    const dropdown = screen.getByTestId('sidebar-new-dropdown');
    expect(dropdown.className).toContain('rok-spring-pop');
    fireEvent.mouseLeave(dropdown);
    expect(screen.getByTestId('sidebar-new-dropdown')).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('sidebar-new-dropdown')).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId('sidebar-new-btn'));
    expect(screen.getByTestId('sidebar-new-dropdown')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('sidebar-new-dropdown')).not.toBeInTheDocument();

    // Context menu near bottom-right: rok-pop-spring + viewport clamp when Move to Group opens + Escape exit
    fireEvent.contextMenu(screen.getByTestId('sidebar-agent-i1'), { clientX: 390, clientY: 490 });
    const ctxMenu = screen.getByTestId('sidebar-context-menu');
    expect(ctxMenu.className).toContain('rok-pop-spring');
    const initialTop = parseFloat(ctxMenu.style.top);
    expect(initialTop).toBeLessThanOrEqual(500 - 240 - 8);

    await userEvent.click(screen.getByTestId('sidebar-menu-move-group'));
    expect(screen.getByTestId('sidebar-menu-move-group-list')).toBeInTheDocument();
    const expandedTop = parseFloat(screen.getByTestId('sidebar-context-menu').style.top);
    expect(expandedTop).toBeLessThan(initialTop);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('sidebar-context-menu')).toHaveAttribute('data-state', 'closing');
    expect(screen.getByTestId('sidebar-context-menu').className).toContain('rok-pop-spring-exit');
    await waitFor(() =>
      expect(screen.queryByTestId('sidebar-context-menu')).not.toBeInTheDocument(),
    );
  });

  it('4. NewGroupDialog enforces >=2 members, searchable list, 2-step ChannelAvatarPreview, Skip/Create CTA, and saving lock on NewBotDialog & NewGroupDialog', async () => {
    const b1 = makeAgent('b1', 'Coder');
    const b2 = makeAgent('b2', 'Reviewer');
    const b3 = makeAgent('b3', 'Designer');
    useRosterStore.setState({ agents: [b1, b2, b3] });

    let resolveCreateGroup!: (val: AgentSummary) => void;
    vi.spyOn(useRosterStore.getState(), 'createGroup').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreateGroup = resolve;
        }),
    );

    useUiStore.setState({ newGroupOpen: true });
    render(<NewGroupDialog />);

    // Next disabled until >= 2 bots selected
    const nextBtn = screen.getByTestId('new-group-next-btn');
    expect(nextBtn).toBeDisabled();
    await userEvent.click(screen.getByTestId('new-group-member-b1'));
    expect(nextBtn).toBeDisabled();

    // Search member list
    await userEvent.type(screen.getByTestId('new-group-member-search'), 'Review');
    expect(screen.getByTestId('new-group-member-b2')).toBeInTheDocument();
    expect(screen.queryByTestId('new-group-member-b3')).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId('new-group-member-b2'));
    expect(nextBtn).toBeEnabled();

    // Step 2: ChannelAvatarPreview + Skip vs Create CTA
    await userEvent.click(nextBtn);
    expect(screen.getByTestId('new-group-avatar-preview')).toBeInTheDocument();
    const submitBtn = screen.getByTestId('new-group-submit-btn');
    expect(submitBtn).toHaveTextContent('Skip');

    await userEvent.type(screen.getByTestId('new-group-name-input'), 'Core Eng');
    expect(submitBtn).toHaveTextContent('Create');

    // Submit & lock closing while saving === true
    await userEvent.click(submitBtn);
    expect(screen.getByTestId('new-group-dialog-close')).toBeDisabled();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.mouseDown(screen.getByTestId('new-group-dialog'));
    expect(useUiStore.getState().newGroupOpen).toBe(true);

    await act(async () => {
      resolveCreateGroup(makeAgent('g-new', 'Core Eng', { isGroup: true, memberIds: ['b1', 'b2'] }));
    });
    await waitFor(() => expect(useUiStore.getState().newGroupOpen).toBe(false));
    cleanup();

    // NewBotDialog also locks closing while saving === true
    let resolveCreateBot!: (val: AgentSummary) => void;
    vi.spyOn(useRosterStore.getState(), 'createBot').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreateBot = resolve;
        }),
    );
    useUiStore.setState({ newBotOpen: true });
    render(<NewBotDialog />);

    await userEvent.type(screen.getByTestId('new-bot-name-input'), 'WriterBot');
    await userEvent.click(screen.getByTestId('new-bot-submit-btn'));
    expect(screen.getByTestId('new-bot-dialog-close')).toBeDisabled();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.mouseDown(screen.getByTestId('new-bot-dialog'));
    expect(useUiStore.getState().newBotOpen).toBe(true);

    await act(async () => {
      resolveCreateBot(makeAgent('b-new', 'WriterBot'));
    });
    await waitFor(() => expect(useUiStore.getState().newBotOpen).toBe(false));
  });

  it('5. Compact mobile (<600px) renders 240ms slide + -30% parallax transitions, 24px left-edge swipe back, and PTR refresh', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const bot = makeAgent('m1', 'MobileBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'm1' });
    useChatStore.setState({
      entriesByAgent: { m1: [] },
      openChat: vi.fn().mockResolvedValue(undefined),
    });
    const loadAgentsSpy = vi.spyOn(api, 'listAgents').mockResolvedValue([bot]);
    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      frequentSuggestions: [],
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'en',
      agentId: 'm1',
      requestId: 'r',
      historyId: 'h',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });

    useUiStore.setState({ mobileView: 'detail' });
    render(<WorkspacePage />);

    const nav = screen.getByTestId('mobile-nav-container');
    const listPane = screen.getByTestId('mobile-pane-list');
    const chatPane = screen.getByTestId('mobile-pane-chat');
    const detailPane = screen.getByTestId('mobile-pane-detail');

    expect(listPane.className).toContain('rok-mobile-pane');
    expect(chatPane.style.transform).toBe('translate3d(-30%, 0, 0)');
    expect(detailPane.style.transform).toBe('translate3d(0, 0, 0)');

    // 24px left-edge swipe back: detail -> chat
    fireEvent.touchStart(nav, { touches: [{ clientX: 12, clientY: 200 }] });
    fireEvent.touchMove(nav, { touches: [{ clientX: 110, clientY: 204 }] });
    fireEvent.touchEnd(nav);
    expect(useUiStore.getState().mobileView).toBe('chat');

    // 24px left-edge swipe back: chat -> list
    fireEvent.touchStart(nav, { touches: [{ clientX: 10, clientY: 200 }] });
    fireEvent.touchMove(nav, { touches: [{ clientX: 120, clientY: 202 }] });
    fireEvent.touchEnd(nav);
    expect(useUiStore.getState().mobileView).toBe('list');

    // Pull-to-refresh in list view
    loadAgentsSpy.mockClear();
    fireEvent.touchStart(nav, { touches: [{ clientX: 180, clientY: 80 }] });
    fireEvent.touchMove(nav, { touches: [{ clientX: 182, clientY: 200 }] });
    expect(screen.getByTestId('mobile-ptr-indicator')).toHaveTextContent('Release to refresh');
    fireEvent.touchEnd(nav);
    await waitFor(() => expect(loadAgentsSpy).toHaveBeenCalled());
  });

  it('6. RokBotSwitch supports pointer horizontal drag-to-toggle, thumb stretch on press/drag, and optional Bot hue tint', async () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <RokBotSwitch
        checked={false}
        onChange={onChange}
        tintColor="#8B5CF6"
        testId="phaseb-switch"
      />,
    );

    const sw = screen.getByTestId('phaseb-switch');
    const thumb = screen.getByTestId('phaseb-switch-thumb');
    expect(thumb).toHaveStyle({ width: '20px' });

    // Press stretches thumb to 26px
    fireEvent.pointerDown(sw, { pointerId: 1, clientX: 10, button: 0, pointerType: 'mouse' });
    expect(sw).toHaveAttribute('data-pressed', 'true');
    expect(thumb).toHaveStyle({ width: '26px' });

    // Drag right across threshold toggles ON cleanly without double-firing on trailing click
    fireEvent.pointerMove(sw, { pointerId: 1, clientX: 34 });
    expect(sw).toHaveAttribute('data-dragging', 'true');
    fireEvent.pointerUp(sw, { pointerId: 1, clientX: 34 });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(true);

    // Rerender checked=true -> uses custom Bot hue tint on track
    rerender(
      <RokBotSwitch
        checked
        onChange={onChange}
        tintColor="#8B5CF6"
        testId="phaseb-switch"
      />,
    );
    expect(sw).toHaveStyle({ backgroundColor: '#8B5CF6' });
  });
});
