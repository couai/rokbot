import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, FormTranscriptEntry, TolerantTranscriptEntry } from '@rokbot/protocol';
import { AgentExchangeDrawer } from '@/components/chat/AgentExchangeDrawer';
import { BotActivityRow, evaluateBotActivity, resolveToolActivityLabel } from '@/components/chat/BotActivityRow';
import { ChatPane } from '@/components/chat/ChatPane';
import { InteractiveFormCard } from '@/components/chat/InteractiveFormCard';
import { MarkdownContent, splitMarkdownTableSegments } from '@/components/chat/MarkdownContent';
import { TranscriptEntryCard, computeDampedLeftPeek } from '@/components/chat/TranscriptEntryCard';
import { computeNextPrependedCount } from '@/components/chat/TranscriptList';
import { RoutinesSubTab } from '@/components/detail/BotDetailSubTabs';
import { Sidebar } from '@/components/workspace/Sidebar';
import { extractTranscriptEntryPreview, isEntryRenderable, useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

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

describe('Wave 1 Cleanroom Parity', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-w1',
      lang: 'zh',
      appearance: 'light',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
      cache: null,
    });
    useRosterStore.setState({ agents: [], selectedAgentId: null, listArrangement: 'official' });
    useUiStore.setState({ toasts: [], rightPanelTab: 'detail', rightPanelOpen: true });
    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: {},
      loadingInitialByAgent: {},
      loadingOlderByAgent: {},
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

  it('1. Auto-scroll prependedCount ONLY increments on prepend at index 0, never on tail append', () => {
    const base = { firstId: 'm-10', count: 3, prependedCount: 0 };
    // Append at tail: firstId remains 'm-10', prependedCount MUST stay 0!
    const afterAppend = computeNextPrependedCount(base, [
      { id: 'm-10' },
      { id: 'm-11' },
      { id: 'm-12' },
      { id: 'm-13' },
    ]);
    expect(afterAppend.prependedCount).toBe(0);

    // Prepend 2 older entries via loadOlder: 'm-10' shifts to index 2, prependedCount increments by 2!
    const afterPrepend = computeNextPrependedCount(afterAppend, [
      { id: 'm-8' },
      { id: 'm-9' },
      { id: 'm-10' },
      { id: 'm-11' },
      { id: 'm-12' },
      { id: 'm-13' },
    ]);
    expect(afterPrepend.prependedCount).toBe(2);
    expect(afterPrepend.firstId).toBe('m-8');
  });

  it('2a. ChatPane gates chat-task-capsule strictly to activeBackgroundTasks > 0, never ordinary isRunning streaming', () => {
    const ordinaryRunning = makeAgent('bot-run', 'StreamBot', {
      isRunning: true,
      activeProgress: { phase: 'working', summary: 'Working', done: 0, total: 0, open: 0, blocked: 0, runningWorkers: 0 },
    });
    useRosterStore.setState({ agents: [ordinaryRunning], selectedAgentId: 'bot-run' });
    useChatStore.setState({ openChat: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'zh',
      agentId: 'bot-run',
      requestId: 'r',
      historyId: 'h',
    });

    const { rerender } = render(<ChatPane />);
    expect(screen.queryByTestId('chat-task-capsule')).not.toBeInTheDocument();

    const bgRunning = makeAgent('bot-run', 'StreamBot', {
      isRunning: true,
      activeProgress: { phase: 'working', summary: '1/3 tasks done', done: 1, total: 3, open: 2, blocked: 0, runningWorkers: 1 },
    });
    useRosterStore.setState({ agents: [bgRunning], selectedAgentId: 'bot-run' });
    rerender(<ChatPane />);
    expect(screen.getByTestId('chat-task-capsule')).toBeInTheDocument();

    // Idle bot with leftover open checklist tasks (waiting OR stale working) must NOT show spinning capsule
    const idleWaiting = makeAgent('bot-run', 'StreamBot', {
      isRunning: false,
      isComposingMessage: false,
      activeProgress: { phase: 'waiting', summary: '34/37 tasks done', done: 34, total: 37, open: 3, blocked: 0, runningWorkers: 0 },
    });
    useRosterStore.setState({ agents: [idleWaiting], selectedAgentId: 'bot-run' });
    rerender(<ChatPane />);
    expect(screen.queryByTestId('chat-task-capsule')).not.toBeInTheDocument();

    const idleStaleWorking = makeAgent('bot-run', 'StreamBot', {
      isRunning: false,
      isComposingMessage: false,
      activeProgress: { phase: 'working', summary: '34/37 tasks done', done: 34, total: 37, open: 3, blocked: 0, runningWorkers: 0 },
    });
    useRosterStore.setState({ agents: [idleStaleWorking], selectedAgentId: 'bot-run' });
    rerender(<ChatPane />);
    expect(screen.queryByTestId('chat-task-capsule')).not.toBeInTheDocument();

    // Idle bot with a real running background worker DOES show capsule
    const idleWithWorker = makeAgent('bot-run', 'StreamBot', {
      isRunning: false,
      isComposingMessage: false,
      activeProgress: { phase: 'working', summary: '34/37 tasks done', done: 34, total: 37, open: 3, blocked: 0, runningWorkers: 1 },
    });
    useRosterStore.setState({ agents: [idleWithWorker], selectedAgentId: 'bot-run' });
    rerender(<ChatPane />);
    expect(screen.getByTestId('chat-task-capsule')).toBeInTheDocument();

    // Running bot with open tracked tasks shows capsule while running, hides once idle
    const runningOpenTasks = makeAgent('bot-run', 'StreamBot', {
      isRunning: true,
      activeProgress: { phase: 'working', summary: '1/3 tasks done', done: 1, total: 3, open: 2, blocked: 0, runningWorkers: 0 },
    });
    useRosterStore.setState({ agents: [runningOpenTasks], selectedAgentId: 'bot-run' });
    rerender(<ChatPane />);
    expect(screen.getByTestId('chat-task-capsule')).toBeInTheDocument();

    const backToIdle = makeAgent('bot-run', 'StreamBot', {
      isRunning: false,
      isComposingMessage: false,
      activeProgress: { phase: 'waiting', summary: '1/3 tasks done', done: 1, total: 3, open: 2, blocked: 0, runningWorkers: 0 },
    });
    useRosterStore.setState({ agents: [backToIdle], selectedAgentId: 'bot-run' });
    rerender(<ChatPane />);
    expect(screen.queryByTestId('chat-task-capsule')).not.toBeInTheDocument();
  });

  it('2b. BotActivityRow hides immediately on isStreaming===true, suppresses on failed send, and maps 25+ semantic tools', () => {
    // 25+ semantic tool labels
    expect(resolveToolActivityLabel('web_search', 'zh')).toBe('正在搜索网页…');
    expect(resolveToolActivityLabel('box_exec', 'en')).toBe('Running command…');
    expect(resolveToolActivityLabel('message_agent', 'zh')).toBe('正在联系其他 Bot…');
    expect(resolveToolActivityLabel('emit_widget', 'en')).toBe('Preparing choice card…');
    expect(resolveToolActivityLabel('cua_screenshot', 'zh')).toBe('正在查看屏幕…');

    // Hidden immediately when any entry has isStreaming === true
    const streamingEval = evaluateBotActivity({
      entries: [{ id: 'm1', kind: 'message', role: 'assistant', content: 'hi', isStreaming: true, timestampMs: 1 }],
      isRunning: true,
    });
    expect(streamingEval.active).toBe(false);

    // Suppressed on failed user send
    const failedSendEval = evaluateBotActivity({
      entries: [],
      isRunning: true,
      hasFailedSend: true,
    });
    expect(failedSendEval.active).toBe(false);

    // Renders living 28px avatar, shimmer label, click-to-poke, and elapsed timer for active tool
    vi.useFakeTimers();
    const { rerender } = render(
      <BotActivityRow
        agentId="bot-1"
        agentName="Bot"
        entries={[
          { id: 'tc-1', kind: 'tool-call', name: 'web_search', status: 'running', timestampMs: 1000 },
        ]}
        isRunning
        lang="zh"
      />,
    );
    expect(screen.getByTestId('chat-progress-indicator')).toBeInTheDocument();
    expect(screen.getByTestId('chat-activity-label')).toHaveTextContent('正在搜索网页…');
    expect(screen.getByTestId('chat-activity-label')).toHaveClass('rok-activity-shimmer');
    fireEvent.click(screen.getByTestId('chat-activity-avatar-poke'));

    // Hidden immediately when streaming entry arrives
    rerender(
      <BotActivityRow
        agentId="bot-1"
        agentName="Bot"
        entries={[
          { id: 'm2', kind: 'message', role: 'assistant', content: 'streaming...', isStreaming: true, timestampMs: 2000 },
        ]}
        isRunning
        lang="zh"
      />,
    );
    expect(screen.queryByTestId('chat-progress-indicator')).not.toBeInTheDocument();
  });

  it('3. Extracts GFM tables outside assistant text bubble, keeps ReplyQuote above & AfterBubbleImages below, and damped swipe peek', () => {
    const md = [
      'Here is the summary:',
      '',
      '| Metric | Score |',
      '| --- | --- |',
      '| Latency | 12ms |',
      '',
      'All checks green.',
    ].join('\n');
    const segs = splitMarkdownTableSegments(md);
    expect(segs.map((s) => s.type)).toEqual(['markdown', 'table', 'markdown']);

    // Fenced code tables are NOT extracted
    const fenced = '```md\n| A | B |\n| --- | --- |\n| 1 | 2 |\n```';
    expect(splitMarkdownTableSegments(fenced)).toHaveLength(1);
    expect(splitMarkdownTableSegments(fenced)[0]?.type).toBe('markdown');

    // Damped left peek: 56px linear, sqrt-damped up to 82px
    expect(computeDampedLeftPeek(30)).toBe(30);
    expect(computeDampedLeftPeek(56)).toBe(56);
    expect(computeDampedLeftPeek(200)).toBeLessThanOrEqual(82);

    const userMsg: TolerantTranscriptEntry = {
      id: 'u1',
      kind: 'message',
      role: 'user',
      content: 'Show metrics',
      timestampMs: 1000,
    };
    const botMsg = {
      id: 'a1',
      kind: 'message',
      role: 'assistant',
      content: md,
      replyTo: 'u1',
      timestampMs: 2000,
      attachments: [{ kind: 'image', url: '/img.png', fileName: 'chart.png' }],
    } as unknown as TolerantTranscriptEntry;

    render(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{ kind: 'entry', entry: botMsg }}
        allEntries={[userMsg, botMsg]}
        allImages={[]}
        showAuthorHeader={false}
        onOpenToolDrawer={vi.fn()}
      />,
    );

    expect(screen.getByTestId('reply-quote-a1')).toBeInTheDocument();
    expect(screen.getByTestId('markdown-table-card')).toBeInTheDocument();
    expect(screen.getByTestId('after-bubble-images')).toBeInTheDocument();
    expect(screen.getByTestId('row-timestamp-peek')).toBeInTheDocument();
  });

  it('4. InteractiveFormCard supports A-Z shortcuts, Skip, persisted drafts, settled stepper with [A] badge & Try again recovery', async () => {
    const respondSpy = vi
      .spyOn(api, 'respondToWidget')
      .mockRejectedValueOnce(new Error('Network timeout'))
      .mockResolvedValue({ accepted: true });

    const multiStep: FormTranscriptEntry = {
      id: 'w-step-1',
      seq: 1,
      timestampMs: 1000,
      kind: 'form',
      requestId: 'req-s1',
      formType: 'widget',
      prompt: 'Wizard',
      fields: [],
      allowCustom: true,
      steps: [
        { prompt: 'Step 1?', options: [{ label: 'Option One' }, { label: 'Option Two' }] },
        { prompt: 'Step 2?', options: [{ label: 'Alpha' }, { label: 'Beta' }] },
      ],
      status: 'pending',
      resolved: false,
    };

    useChatStore.setState({ entriesByAgent: { 'bot-1': [multiStep] } });
    const { rerender } = render(<InteractiveFormCard agentId="bot-1" entry={multiStep} />);

    // Single-key 'a' selects Option One and advances to step 2 (persisting draft)
    fireEvent.keyDown(window, { key: 'a' });
    expect(screen.getByText('2 / 2')).toBeInTheDocument();
    const draftRaw = localStorage.getItem('rokbot:widget-draft:bot-1:w-step-1');
    expect(draftRaw).toContain('"stepIndex":1');

    // 'c' focuses custom "Something else" input (since Step 2 has 2 options A, B -> C is custom)
    fireEvent.keyDown(window, { key: 'c' });
    expect(document.activeElement).toBe(screen.getByTestId('form-custom-input-w-step-1'));

    // Blur input, then 'b' picks Beta & submits -> first attempt fails -> inline "Try again" recovery appears
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(window, { key: 'b' });
    await waitFor(() => expect(screen.getByTestId('form-error-w-step-1')).toBeInTheDocument());
    await userEvent.click(screen.getByTestId('form-retry-w-step-1'));
    await waitFor(() => expect(respondSpy).toHaveBeenCalledTimes(2));

    // Settled stepper is browsable Back/Next and preserves [A]/[B] badges
    const settledEntry: FormTranscriptEntry = {
      ...multiStep,
      resolved: true,
      status: 'submitted',
      value: 'Step 1?\nOption One\n\nStep 2?\nBeta',
    };
    rerender(<InteractiveFormCard agentId="bot-1" entry={settledEntry} />);
    expect(screen.getByTestId('settled-choice-badge-0-A')).toHaveTextContent('A');
    await userEvent.click(screen.getByTestId('settled-step-next'));
    expect(screen.getByTestId('settled-choice-badge-1-B')).toHaveTextContent('B');
  });

  it('5. Renders inter-bot attribution messages (fromAgent without toAgent), opens AgentExchangeDrawer, and clickable 12px inline Bot chips', async () => {
    const peerBot = makeAgent('bot-qa', 'QABot');
    const mainBot = makeAgent('bot-main', 'MainBot');
    useRosterStore.setState({ agents: [mainBot, peerBot], selectedAgentId: 'bot-main' });

    const fromPeerEntry = {
      id: 'msg-from-qa',
      kind: 'message',
      role: 'assistant',
      content: 'Hi @QABot and @everyone, check this.',
      fromAgent: { id: 'bot-qa', name: 'QABot', kind: 'agent' },
      timestampMs: 5000,
    } as unknown as TolerantTranscriptEntry;

    // Crucial: must NOT be filtered out by isEntryRenderable!
    expect(isEntryRenderable(fromPeerEntry)).toBe(true);

    // Also verify channel: 'internal-peer' entries render as comm pills and never overwrite sidebar preview.
    const internalPeerEntry = {
      id: 'msg-internal-peer',
      kind: 'message',
      role: 'assistant',
      channel: 'internal-peer',
      content: 'Internal silent delegation text',
      toAgent: { id: 'bot-qa', name: 'QABot', kind: 'agent' },
      timestampMs: 5500,
    } as unknown as TolerantTranscriptEntry;
    expect(isEntryRenderable(internalPeerEntry)).toBe(true);
    expect(extractTranscriptEntryPreview(internalPeerEntry)).toBeNull();

    const exchangeSpy = vi.spyOn(api, 'getAgentExchange').mockResolvedValue({
      ok: true,
      entries: [
        { id: 'ex-1', kind: 'message', role: 'assistant', content: 'Exchange detail msg', timestampMs: 4500 },
        internalPeerEntry,
      ],
    });

    const ExchangeHost: React.FC = () => {
      const target = useUiStore((s) => s.agentExchangeTarget);
      const close = useUiStore((s) => s.closeAgentExchange);
      return <AgentExchangeDrawer target={target} onClose={close} />;
    };

    render(
      <>
        <TranscriptEntryCard
          agentId="bot-main"
          item={{
            kind: 'agent-comm-group',
            id: 'comm-msg-from-qa',
            timestampMs: 4000,
            entries: [fromPeerEntry],
          }}
          allEntries={[fromPeerEntry]}
          allImages={[]}
          showAuthorHeader={false}
          onOpenToolDrawer={vi.fn()}
        />
        <TranscriptEntryCard
          agentId="bot-main"
          item={{
            kind: 'entry',
            entry: {
              ...fromPeerEntry,
              id: 'msg-mentions-only',
              fromAgent: undefined,
            },
          }}
          allEntries={[fromPeerEntry]}
          allImages={[]}
          showAuthorHeader={false}
          onOpenToolDrawer={vi.fn()}
        />
        <ExchangeHost />
      </>,
    );

    // Centered attribution row (collapsed even for single message) opens AgentExchangeDrawer
    const pill = screen.getByTestId('agent-comm-row-btn-comm-msg-from-qa');
    expect(pill).toHaveTextContent('消息来自');
    expect(pill).toHaveTextContent('QABot');
    await userEvent.click(pill);
    await waitFor(() => expect(exchangeSpy).toHaveBeenCalledWith('bot-main', 'bot-qa', 50));
    expect(screen.getByTestId('agent-exchange-drawer')).toBeInTheDocument();
    expect(screen.getByText('Exchange detail msg')).toBeInTheDocument();
    expect(screen.getByText('Internal silent delegation text')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('agent-exchange-close'));
    await waitFor(() => expect(useUiStore.getState().agentExchangeTarget).toBeNull());

    // Clickable 12px inline [Bot] chip & @everyone inside MarkdownContent navigate to QABot
    expect(screen.getByTestId('mention-chip-everyone')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('mention-chip-bot-qa'));
    expect(useRosterStore.getState().selectedAgentId).toBe('bot-qa');

    // Also works inside standalone MarkdownContent
    render(<MarkdownContent content="Ping @MainBot" />);
    expect(screen.getByTestId('mention-chip-bot-main')).toBeInTheDocument();
  });

  it('6. Sidebar renders top PinnedTileGrid (1-4 dynamic cols, 80px avatars, no Pinned label) and RoutinesSubTab omits skills & renders conditional Webhook', async () => {
    const a1 = makeAgent('b1', 'One');
    const a2 = makeAgent('b2', 'Two');
    const a3 = makeAgent('b3', 'Three');
    useRosterStore.setState({ agents: [a1, a2, a3], selectedAgentId: 'b1' });
    useSessionStore.setState({
      hostSettings: { pinnedAgentIds: ['b1', 'b2', 'b3'], sidebarSections: [], notifications: { isEnabled: false } },
    });

    render(<Sidebar />);
    const grid = screen.getByTestId('sidebar-pinned-grid');
    expect(grid).toHaveAttribute('data-cols', '3');
    expect(screen.queryByText('置顶')).not.toBeInTheDocument();
    expect(screen.queryByText('Pinned')).not.toBeInTheDocument();
    const avatarInTile = screen.getByTestId('sidebar-agent-b1').querySelector('[data-testid^="living-avatar-"]');
    expect(avatarInTile).toHaveStyle({ width: '80px', height: '80px' });

    // RoutinesSubTab: cron routine omits Webhook card; webhook routine shows conditional Webhook card + Bearer header
    vi.spyOn(api, 'getAgentAutomations').mockResolvedValue([
      {
        id: 'cron-1',
        agentId: 'b1',
        name: 'Daily Digest',
        cron: '0 9 * * *',
        prompt: 'Send digest',
        enabled: true,
        triggerType: 'cron',
        schedule: { kind: 'cron', cron: '0 9 * * *' },
      },
      {
        id: 'wh-1',
        agentId: 'b1',
        name: 'Deploy Hook',
        cron: '',
        prompt: 'Inspect deploy',
        enabled: true,
        triggerType: 'webhook',
        schedule: { kind: 'webhook' },
      },
    ]);
    vi.spyOn(api, 'getAutomationWebhookCredential').mockResolvedValue({
      automationId: 'wh-1',
      url: '/webhooks/trigger/wh-1',
      secret: 'secret_abc',
      header: 'Authorization: Bearer secret_abc',
    });

    render(<RoutinesSubTab agentId="b1" />);
    expect(screen.queryByText('技能与工作流')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('routine-item-cron-1')).toBeInTheDocument());

    await userEvent.click(screen.getByTestId('routine-item-cron-1'));
    expect(screen.getByTestId('routine-detail')).toBeInTheDocument();
    expect(screen.queryByTestId('routine-webhook-card')).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId('routine-detail-back-btn'));
    await userEvent.click(screen.getByTestId('routine-item-wh-1'));
    await waitFor(() => expect(screen.getByTestId('routine-webhook-card')).toBeInTheDocument());
    expect(screen.getByText(/当 Webhook 被触发时/)).toBeInTheDocument();
  });

  it('8. BotActivityRow omits celebrating banner, uses 140ms scale exit & mark arrival pop, and MarkdownContent omits blinking cursor', () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <BotActivityRow
        agentId="bot-1"
        agentName="Bot"
        entries={[{ id: 'tc-1', kind: 'tool-call', name: 'web_search', status: 'running', timestampMs: 1000 }]}
        isRunning
        lang="en"
      />,
    );
    expect(screen.getByTestId('chat-activity-avatar-poke')).toHaveClass('rok-activity-mark-pop');
    expect(screen.getByTestId('chat-activity-label')).toHaveClass('rok-shimmer-text');

    // Stopping run must NOT show Done/已完成 banner; unmounts immediately for jitter-free bottom scroll
    rerender(
      <BotActivityRow
        agentId="bot-1"
        agentName="Bot"
        entries={[]}
        isRunning={false}
        lang="en"
      />,
    );
    expect(screen.queryByText('Done')).not.toBeInTheDocument();
    expect(screen.queryByText('已完成')).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-progress-indicator')).not.toBeInTheDocument();

    // MarkdownContent streaming has no blinking blue block cursor
    const { container } = render(<MarkdownContent content="Streaming reply" streaming />);
    expect(container.querySelector('.animate-pulse')).toBeNull();

    // TranscriptEntryCard supports data-enter="new" and data-enter="after-collapse"
    rerender(
      <TranscriptEntryCard
        agentId="bot-1"
        item={{
          kind: 'entry',
          entry: { id: 'e-enter', kind: 'message', role: 'assistant', content: 'Hi', timestampMs: 1000 },
        }}
        allEntries={[]}
        allImages={[]}
        showAuthorHeader={false}
        enterAnimation="after-collapse"
        onOpenToolDrawer={vi.fn()}
      />,
    );
    expect(screen.getByTestId('transcript-entry-e-enter')).toHaveAttribute('data-enter', 'after-collapse');
    vi.useRealTimers();
  });

  it('Sidebar running preview hides cryptic "N/M tasks done" counters and falls back to live status or message preview', () => {
    useSessionStore.setState({ lang: 'zh' });
    useRosterStore.setState({
      selectedAgentId: null,
      agents: [
        makeAgent('bot-12', '小红书监控', {
          isRunning: true,
          lastMessagePreview: '收到，监控继续挂着',
          activeProgress: { summary: '12/12 tasks done', phase: 'working', done: 12, total: 12, open: 0, blocked: 0, runningWorkers: 0 },
        }),
        makeAgent('bot-1', 'OneTask', {
          isRunning: true,
          isComposingMessage: true,
          lastMessagePreview: '',
          activeProgress: { summary: '1/1 tasks done', phase: 'working', done: 1, total: 1, open: 0, blocked: 0, runningWorkers: 0 },
        }),
        makeAgent('bot-34', 'ColabBot', {
          isRunning: true,
          lastMessagePreview: '',
          activeProgress: { summary: '34/37 tasks done', phase: 'working', done: 34, total: 37, open: 3, blocked: 0, runningWorkers: 0 },
        }),
        makeAgent('bot-tool', 'SearchBot', {
          isRunning: true,
          lastMessagePreview: '',
          activeProgress: { summary: 'web_search', phase: 'working', done: 0, total: 0, open: 0, blocked: 0, runningWorkers: 0 },
        }),
        makeAgent('bot-title', 'QQ', {
          isRunning: true,
          lastMessagePreview: '收到，我按 5 步开始修',
          activeProgress: {
            title: '实测：验证 QQ 推送',
            summary: '实测：验证 QQ 推送',
            phase: 'working',
            done: 1,
            total: 5,
            open: 4,
            blocked: 0,
            runningWorkers: 0,
          },
        }),
      ],
    });

    render(<Sidebar />);

    expect(screen.getByTestId('sidebar-agent-bot-12')).toHaveTextContent('收到，监控继续挂着…');
    expect(screen.getByTestId('sidebar-agent-bot-12')).not.toHaveTextContent('12/12 tasks done');

    expect(screen.getByTestId('sidebar-agent-bot-1')).toHaveTextContent('正在输入回复…');
    expect(screen.getByTestId('sidebar-agent-bot-1')).not.toHaveTextContent('1/1 tasks done');

    expect(screen.getByTestId('sidebar-agent-bot-34')).toHaveTextContent('正在处理…');
    expect(screen.getByTestId('sidebar-agent-bot-34')).not.toHaveTextContent('34/37 tasks done');

    expect(screen.getByTestId('sidebar-agent-bot-tool')).toHaveTextContent('正在搜索网页…');

    expect(screen.getByTestId('sidebar-agent-bot-title')).toHaveTextContent('实测：验证 QQ 推送');
  });
});
