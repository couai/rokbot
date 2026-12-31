import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { VirtuosoMockContext } from 'react-virtuoso';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { ChatPane } from '@/components/chat/ChatPane';
import { TranscriptList } from '@/components/chat/TranscriptList';
import { useChatStore } from '@/stores/chat-store';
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
    isActive: true,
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

describe('Issue #726 UI: topic-divider collapsing, soft-archive modal, carrySummary, and /fresh', () => {
  beforeEach(() => {
    localStorage.clear();
    Element.prototype.scrollBy = vi.fn();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      accounts: [],
      activeAccount: {
        id: 'acc-admin',
        gatewayUrl: 'http://127.0.0.1:18990',
        deviceId: 'dev-1',
        label: 'Admin',
        pairedAt: 1,
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
      },
      lang: 'zh',
      appearance: 'light',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
    });
    useUiStore.setState({ pendingJumpEntryId: null, pendingJumpSeq: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('collapses archived topic entries before topic-divider by default and expands/collapses on toggle', async () => {
    const entries: TolerantTranscriptEntry[] = [
      { id: 'old-1', seq: 1, kind: 'message', role: 'user', content: 'Old archived question', timestampMs: 1000 },
      { id: 'old-2', seq: 2, kind: 'send-message', message: { type: 'text', content: 'Old archived answer' }, timestampMs: 2000 },
      { id: 'div-1', seq: 3, kind: 'topic-divider', epoch: 1, previousEpoch: 0, carrySummary: true, timestampMs: 3000 } as TolerantTranscriptEntry,
      { id: 'new-1', seq: 4, kind: 'message', role: 'user', content: 'New active question', timestampMs: 4000 },
    ];
    useChatStore.setState((s) => ({
      entriesByAgent: { ...s.entriesByAgent, main: entries },
      nextBeforeSeqByAgent: { ...s.nextBeforeSeqByAgent, main: null },
      loadingInitialByAgent: { ...s.loadingInitialByAgent, main: false },
    }));

    render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 800, itemHeight: 80 }}>
        <TranscriptList
          agentId="main"
          agentName="Main"
          isGroup={false}
          isRunning={false}
          isComposingMessage={false}
          isActive={true}
          onOpenToolDrawer={vi.fn()}
        />
      </VirtuosoMockContext.Provider>,
    );

    // Current topic + divider are visible; archived entries are collapsed by default.
    expect(await screen.findByTestId('topic-divider-div-1')).toBeInTheDocument();
    expect(screen.getByText('已携带摘要')).toBeInTheDocument();
    expect(screen.getByText('New active question')).toBeInTheDocument();
    expect(screen.queryByText('Old archived question')).not.toBeInTheDocument();

    // Expand earlier topic.
    const toggleBtn = screen.getByTestId('topic-divider-toggle-div-1');
    expect(toggleBtn).toHaveTextContent('展开旧话题 (2)');
    fireEvent.click(toggleBtn);
    await waitFor(() => expect(screen.getByText('Old archived question')).toBeInTheDocument());
    expect(screen.getByText('Old archived answer')).toBeInTheDocument();

    // Collapse back.
    fireEvent.click(screen.getByTestId('topic-divider-toggle-div-1'));
    await waitFor(() => expect(screen.queryByText('Old archived question')).not.toBeInTheDocument());
  });

  it('opens new-topic modal from ChatPane menu and /fresh command, supporting carrySummary and explicit hard delete', async () => {
    const bot = makeAgent('bot-726', 'TopicBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-726' });
    useChatStore.setState((s) => ({
      entriesByAgent: { ...s.entriesByAgent, 'bot-726': [] },
      nextBeforeSeqByAgent: { ...s.nextBeforeSeqByAgent, 'bot-726': null },
      loadingInitialByAgent: { ...s.loadingInitialByAgent, 'bot-726': false },
    }));
    useUiStore.setState({ pendingJumpEntryId: null });

    const freshSpy = vi
      .spyOn(api, 'startFreshConversation')
      .mockResolvedValue({ ok: true, archived: true, topicEpoch: 1 });
    const tailSpy = vi
      .spyOn(api, 'getAgentTranscriptWindow')
      .mockResolvedValue({ entries: [], nextBeforeSeq: null });
    const sugSpy = vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      learningEnabled: false,
      localCompletionEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      frequentSuggestions: [],
      completionCandidates: [],
      suggestions: [],
      items: [],
      source: 'model',
      cached: false,
      lang: 'zh',
      agentId: 'bot-726',
      requestId: 'req-726',
      historyId: 'hist-726',
    });
    const compInlineSpy = vi.spyOn(api, 'getInlineCompletion').mockResolvedValue({
      enabled: false,
      text: '',
      completion: '',
      source: 'disabled',
      cached: false,
    });
    const plugSpy = vi.spyOn(api, 'listPlugins').mockResolvedValue({ machines: [] } as never);
    const compSpy = vi.spyOn(api, 'getComputers').mockResolvedValue({ available: false, computers: [] });

    render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 800, itemHeight: 80 }}>
        <ChatPane />
      </VirtuosoMockContext.Provider>,
    );

    // Open menu -> click 开新话题
    fireEvent.click(screen.getByTestId('chat-more-btn'));
    fireEvent.click(screen.getByText('开新话题'));

    expect(screen.getByText('开启新话题？')).toBeInTheDocument();
    expect(screen.getByText(/保留在时间线中/)).toBeInTheDocument();

    // Toggle carrySummary checkbox and confirm
    fireEvent.click(screen.getByTestId('fresh-carry-summary-checkbox'));
    fireEvent.click(screen.getByTestId('fresh-confirm-new-topic-btn'));

    await waitFor(() =>
      expect(freshSpy).toHaveBeenCalledWith('bot-726', { carrySummary: true }),
    );

    // Explicit hard delete uses two-step confirmation
    fireEvent.click(screen.getByTestId('chat-more-btn'));
    fireEvent.click(screen.getByText('开新话题'));
    fireEvent.click(screen.getByTestId('fresh-hard-delete-btn'));
    fireEvent.click(screen.getByTestId('fresh-hard-delete-confirm-btn'));

    await waitFor(() =>
      expect(freshSpy).toHaveBeenCalledWith('bot-726', { hardDelete: true }),
    );

    // Typing /fresh and clicking slash option in ChatPane's Composer opens the new-topic modal
    const compInput = screen.getByTestId('composer-input');
    fireEvent.change(compInput, { target: { value: '/fresh' } });
    const freshOption = await screen.findByTestId('composer-slash-option-fresh');
    fireEvent.click(freshOption);
    expect(await screen.findByText('开启新话题？')).toBeInTheDocument();

    freshSpy.mockRestore();
    tailSpy.mockRestore();
    sugSpy.mockRestore();
    compInlineSpy.mockRestore();
    plugSpy.mockRestore();
    compSpy.mockRestore();
  });

  it('expands collapsed topic segment when clicking a quote-reply to an archived entry and keeps it expanded after highlight clears', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const entries: TolerantTranscriptEntry[] = [
      { id: 'old-1', seq: 1, kind: 'message', role: 'user', content: 'Archived target message', timestampMs: 1000 },
      { id: 'old-2', seq: 2, kind: 'send-message', message: { type: 'text', content: 'Archived reply' }, timestampMs: 2000 },
      { id: 'div-1', seq: 3, kind: 'topic-divider', epoch: 1, previousEpoch: 0, carrySummary: true, timestampMs: 3000 } as TolerantTranscriptEntry,
      {
        id: 'new-1',
        seq: 4,
        kind: 'message',
        role: 'user',
        content: 'Follow-up quoting archived entry',
        replyTo: 'old-1',
        timestampMs: 4000,
      } as TolerantTranscriptEntry,
    ];
    useChatStore.setState((s) => ({
      entriesByAgent: { ...s.entriesByAgent, main: entries },
      nextBeforeSeqByAgent: { ...s.nextBeforeSeqByAgent, main: null },
      loadingInitialByAgent: { ...s.loadingInitialByAgent, main: false },
    }));

    render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 800, itemHeight: 80 }}>
        <TranscriptList
          agentId="main"
          agentName="Main"
          isGroup={false}
          isRunning={false}
          isComposingMessage={false}
          isActive={true}
          onOpenToolDrawer={vi.fn()}
        />
      </VirtuosoMockContext.Provider>,
    );

    expect(await screen.findByTestId('topic-divider-div-1')).toBeInTheDocument();
    expect(screen.queryByTestId('transcript-entry-old-1')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('reply-quote-new-1'));

    await waitFor(() => {
      expect(screen.getByTestId('transcript-entry-old-1')).toBeInTheDocument();
    });
    expect(screen.getByTestId('transcript-entry-old-1')).toHaveAttribute('data-highlighted', 'true');
    expect(screen.getByTestId('topic-divider-div-1')).not.toHaveAttribute('data-highlighted', 'true');
    expect(screen.getByTestId('topic-divider-toggle-div-1')).toHaveTextContent('收起旧话题');
    expect(useUiStore.getState().pendingJumpEntryId).toBeNull();

    // After the 1500ms highlight timer clears, the topic must remain expanded.
    await act(async () => {
      vi.advanceTimersByTime(1600);
    });
    expect(screen.getByTestId('transcript-entry-old-1')).not.toHaveAttribute('data-highlighted');
    expect(screen.getByTestId('transcript-entry-old-1')).toBeInTheDocument();
    expect(screen.getByTestId('topic-divider-toggle-div-1')).toHaveTextContent('收起旧话题');
  });

  it('persists topic expansion when pendingJumpEntryId jumps to a collapsed entry or tool-result -> tool-media', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const entries: TolerantTranscriptEntry[] = [
      { id: 'old-msg', seq: 1, kind: 'message', role: 'user', content: 'Archived prompt', timestampMs: 1000 },
      { id: 'tc-shot', seq: 2, kind: 'tool-call', toolCallId: 'tc-shot', name: 'screenshot', timestampMs: 1500 } as TolerantTranscriptEntry,
      {
        id: 'tr-shot',
        seq: 3,
        kind: 'tool-result',
        toolCallId: 'tc-shot',
        output: { dataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
        timestampMs: 1600,
      } as TolerantTranscriptEntry,
      { id: 'div-shot', seq: 4, kind: 'topic-divider', epoch: 1, previousEpoch: 0, carrySummary: false, timestampMs: 2000 } as TolerantTranscriptEntry,
      { id: 'cur-msg', seq: 5, kind: 'message', role: 'user', content: 'Current message', timestampMs: 3000 },
    ];
    useChatStore.setState((s) => ({
      entriesByAgent: { ...s.entriesByAgent, 'bot-jump-726': entries },
      nextBeforeSeqByAgent: { ...s.nextBeforeSeqByAgent, 'bot-jump-726': null },
      loadingInitialByAgent: { ...s.loadingInitialByAgent, 'bot-jump-726': false },
    }));

    render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 800, itemHeight: 80 }}>
        <TranscriptList
          agentId="bot-jump-726"
          agentName="JumpBot"
          isGroup={false}
          isRunning={false}
          isComposingMessage={false}
          isActive={true}
          onOpenToolDrawer={vi.fn()}
        />
      </VirtuosoMockContext.Provider>,
    );

    expect(await screen.findByTestId('topic-divider-div-shot')).toBeInTheDocument();
    expect(screen.queryByText('Archived prompt')).not.toBeInTheDocument();

    act(() => {
      useUiStore.getState().setPendingJumpEntryId('tr-shot');
    });

    await waitFor(() => {
      expect(screen.getByTestId('tool-screenshot-tc-shot')).toBeInTheDocument();
      expect(screen.getByText('Archived prompt')).toBeInTheDocument();
    });
    expect(screen.getByTestId('topic-divider-toggle-div-shot')).toHaveTextContent('收起旧话题');
    expect(useUiStore.getState().pendingJumpEntryId).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1600);
    });
    expect(screen.getByTestId('tool-screenshot-tc-shot')).toBeInTheDocument();
    expect(screen.getByText('Archived prompt')).toBeInTheDocument();
    expect(screen.getByTestId('topic-divider-toggle-div-shot')).toHaveTextContent('收起旧话题');
  });
});
