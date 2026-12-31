import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { VirtuosoMockContext } from 'react-virtuoso';
import type { AgentSummary, TolerantTranscriptEntry } from '@rokbot/protocol';
import { ChatPane } from '@/components/chat/ChatPane';
import { DEFAULT_SPOTLIGHT_SHORTCUT, ShortcutRecorder } from '@/components/settings/ShortcutRecorder';
import { ConnectorAuthModal } from '@/components/workspace/ConnectorAuthModal';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeAgent(id: string, name = 'TestBot'): AgentSummary {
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
  };
}

describe('Wave 37C Web UI P2 fixes', () => {
  beforeEach(() => {
    localStorage.clear();
    Element.prototype.scrollBy = vi.fn();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      accounts: [],
      activeAccount: {
        id: 'acc-1',
        gatewayUrl: 'https://host.rokbot.example',
        deviceId: 'dev-1',
        label: 'Host',
        pairedAt: 1,
        user: { id: 'u1', username: 'admin', displayName: 'Admin', role: 'admin' },
      },
      lang: 'en',
      appearance: 'light',
      cache: null,
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
    });
    useChatStore.setState({
      entriesByAgent: {},
      nextBeforeSeqByAgent: {},
      optimisticByAgent: {},
      draftByAgent: {},
      multiSelectMode: false,
      selectedEntryIds: [],
    });
    useUiStore.setState({ toasts: [], pendingJumpEntryId: null, pendingJumpSeq: 0 });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('startFresh({ hardDelete: true }) clears persisted tail cache on success', async () => {
    const writeTranscriptTail = vi.fn();
    useSessionStore.setState({
      cache: { writeTranscriptTail } as never,
    });
    const e1 = { id: 'e1', kind: 'message', role: 'user', content: 'hi', timestampMs: 1000, seq: 1 };
    useChatStore.setState({
      entriesByAgent: { 'bot-1': [e1 as TolerantTranscriptEntry] },
      nextBeforeSeqByAgent: { 'bot-1': 0 },
    });
    const freshSpy = vi
      .spyOn(api, 'startFreshConversation')
      .mockResolvedValue({ ok: true, archived: false, topicEpoch: 0 });

    await useChatStore.getState().startFresh('bot-1', { hardDelete: true });

    expect(freshSpy).toHaveBeenCalledWith('bot-1', { hardDelete: true });
    expect(useChatStore.getState().entriesByAgent['bot-1']).toEqual([]);
    expect(useChatStore.getState().nextBeforeSeqByAgent['bot-1']).toBeNull();
    expect(writeTranscriptTail).toHaveBeenCalledWith('bot-1', []);
  });

  it('deleteSingleEntry updates persisted tail cache on success', async () => {
    const writeTranscriptTail = vi.fn();
    useSessionStore.setState({
      cache: { writeTranscriptTail } as never,
    });
    const e1 = { id: 'e1', kind: 'message', role: 'user', content: 'one', timestampMs: 1000, seq: 1 };
    const e2 = { id: 'e2', kind: 'message', role: 'assistant', content: 'two', timestampMs: 2000, seq: 2 };
    useChatStore.setState({
      entriesByAgent: { 'bot-1': [e1, e2] as TolerantTranscriptEntry[] },
    });
    vi.spyOn(api, 'deleteMessages').mockResolvedValue({
      ok: true,
      agentId: 'bot-1',
      deletedIds: ['e1'],
      remainingCount: 1,
    });

    await useChatStore.getState().deleteSingleEntry('bot-1', 'e1');

    expect(useChatStore.getState().entriesByAgent['bot-1']!.map((e) => e.id)).toEqual(['e2']);
    expect(writeTranscriptTail).toHaveBeenLastCalledWith('bot-1', [e2]);
  });

  it('deleteSelected restores any IDs omitted from a partial res.deletedIds response', async () => {
    const writeTranscriptTail = vi.fn();
    useSessionStore.setState({
      cache: { writeTranscriptTail } as never,
    });
    const e1 = { id: 'e1', kind: 'message', role: 'user', content: 'one', timestampMs: 1000, seq: 1 };
    const e2 = { id: 'e2', kind: 'message', role: 'assistant', content: 'two', timestampMs: 2000, seq: 2 };
    const e3 = { id: 'e3', kind: 'message', role: 'user', content: 'three', timestampMs: 3000, seq: 3 };
    const e4 = { id: 'e4', kind: 'message', role: 'assistant', content: 'arrived', timestampMs: 4000, seq: 4 };

    let resolveDelete!: (value: { ok: boolean; agentId: string; deletedIds: string[]; remainingCount: number }) => void;
    vi.spyOn(api, 'deleteMessages').mockImplementation(
      () => new Promise((resolve) => { resolveDelete = resolve; }),
    );
    useChatStore.setState({
      entriesByAgent: { 'bot-1': [e1, e2, e3] as TolerantTranscriptEntry[] },
      selectedEntryIds: ['e1', 'e2'],
    });

    const pending = useChatStore.getState().deleteSelected('bot-1');
    expect(useChatStore.getState().entriesByAgent['bot-1']!.map((e) => e.id)).toEqual(['e3']);

    // Simulate newer entry arriving while delete request is in flight.
    useChatStore.setState((s) => ({
      entriesByAgent: { ...s.entriesByAgent, 'bot-1': [...s.entriesByAgent['bot-1']!, e4 as TolerantTranscriptEntry] },
    }));

    // Server only deleted e1 and omitted e2.
    resolveDelete({ ok: true, agentId: 'bot-1', deletedIds: ['e1'], remainingCount: 3 });
    await pending;

    const finalIds = useChatStore.getState().entriesByAgent['bot-1']!.map((e) => e.id);
    expect(finalIds).toEqual(['e2', 'e3', 'e4']);
    expect(writeTranscriptTail).toHaveBeenLastCalledWith('bot-1', [e2, e3, e4]);
  });

  it('ChatPane shows danger toast when startFresh fails (new topic and hard delete)', async () => {
    const bot = makeAgent('bot-fresh-err', 'TopicBot');
    useRosterStore.setState({ agents: [bot], selectedAgentId: 'bot-fresh-err' });
    useChatStore.setState({
      entriesByAgent: { 'bot-fresh-err': [] },
      nextBeforeSeqByAgent: { 'bot-fresh-err': null },
      loadingInitialByAgent: { 'bot-fresh-err': false },
    });

    const freshSpy = vi
      .spyOn(api, 'startFreshConversation')
      .mockRejectedValueOnce(new Error('Topic reset failed'))
      .mockRejectedValueOnce(new Error('Hard delete failed'));
    vi.spyOn(api, 'getAgentTranscriptWindow').mockResolvedValue({ entries: [], nextBeforeSeq: null });
    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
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
      lang: 'en',
      agentId: 'bot-fresh-err',
      requestId: 'req-1',
      historyId: 'hist-1',
    });
    vi.spyOn(api, 'getInlineCompletion').mockResolvedValue({
      enabled: false,
      text: '',
      completion: '',
      source: 'disabled',
      cached: false,
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ machines: [] } as never);
    vi.spyOn(api, 'getComputers').mockResolvedValue({ available: false, computers: [] });

    render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 800, itemHeight: 80 }}>
        <ChatPane />
      </VirtuosoMockContext.Provider>,
    );

    // Trigger New Topic failure
    fireEvent.click(screen.getByTestId('chat-more-btn'));
    fireEvent.click(screen.getByText('New topic'));
    fireEvent.click(screen.getByTestId('fresh-confirm-new-topic-btn'));

    await waitFor(() =>
      expect(useUiStore.getState().toasts.some((t) => t.message === 'Topic reset failed' && t.tone === 'danger')).toBe(true),
    );

    // Trigger Hard Delete failure
    fireEvent.click(screen.getByTestId('chat-more-btn'));
    fireEvent.click(screen.getByText('New topic'));
    fireEvent.click(screen.getByTestId('fresh-hard-delete-btn'));
    fireEvent.click(screen.getByTestId('fresh-hard-delete-confirm-btn'));

    await waitFor(() =>
      expect(useUiStore.getState().toasts.some((t) => t.message === 'Hard delete failed' && t.tone === 'danger')).toBe(true),
    );
    expect(freshSpy).toHaveBeenCalledTimes(2);
  });

  it('ShortcutRecorder cancels recording on window blur and outside mousedown', () => {
    const onChange = vi.fn();
    render(
      <div>
        <button type="button" data-testid="outside-btn">
          Outside
        </button>
        <ShortcutRecorder
          testId="rec-blur"
          value="Alt+Space"
          defaultValue={DEFAULT_SPOTLIGHT_SHORTCUT}
          lang="en"
          onChange={onChange}
        />
      </div>,
    );

    const recorderBtn = screen.getByTestId('rec-blur');
    fireEvent.click(recorderBtn);
    expect(recorderBtn).toHaveAttribute('aria-pressed', 'true');

    // Window blur exits recording and unregisters capture keydown listener
    fireEvent(window, new Event('blur'));
    expect(recorderBtn).toHaveAttribute('aria-pressed', 'false');

    const afterBlurEvent = new KeyboardEvent('keydown', {
      key: 'k',
      metaKey: true,
      shiftKey: true,
      cancelable: true,
    });
    window.dispatchEvent(afterBlurEvent);
    expect(afterBlurEvent.defaultPrevented).toBe(false);
    expect(onChange).not.toHaveBeenCalled();

    // Outside mousedown also exits recording
    fireEvent.click(recorderBtn);
    expect(recorderBtn).toHaveAttribute('aria-pressed', 'true');
    fireEvent.mouseDown(screen.getByTestId('outside-btn'));
    expect(recorderBtn).toHaveAttribute('aria-pressed', 'false');

    const afterOutsideEvent = new KeyboardEvent('keydown', {
      key: 'j',
      metaKey: true,
      cancelable: true,
    });
    window.dispatchEvent(afterOutsideEvent);
    expect(afterOutsideEvent.defaultPrevented).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('ConnectorAuthModal filters waitingAuthUrl, docsUrl, and tokenGuideUrl with getSafeHttpUrl', async () => {
    vi.spyOn(window, 'open').mockImplementation(
      () => ({ closed: false, close: vi.fn() }) as unknown as Window,
    );
    vi.spyOn(api, 'getConnectorOAuthStatus').mockImplementation(
      () => new Promise(() => undefined),
    );
    vi.spyOn(api, 'getConnectorOAuthApp').mockResolvedValue({
      oauthApp: null,
      defaults: {
        docsUrl: 'javascript:alert(2)',
      },
      redirectUri: 'https://host.rokbot.example/oauth/callback',
    } as never);

    // 1. Unsafe waitingAuthUrl renders no <a href>
    const unsafeWaiting = render(
      <ConnectorAuthModal
        open
        onClose={vi.fn()}
        target={{
          id: 'slack',
          name: 'Slack',
          initialAuthUrl: 'javascript:alert(1)',
          initialState: 'st-unsafe',
          setupInfo: {
            authMethods: ['oauth-app'],
            redirectUri: 'https://host.rokbot.example/oauth/callback',
            defaults: { docsUrl: 'javascript:alert(2)' },
            tokenGuideUrl: 'data:text/html,<script>alert(3)</script>',
          } as never,
        }}
      />,
    );

    expect(screen.getByTestId('connector-auth-waiting')).toBeInTheDocument();
    expect(document.querySelectorAll('a[href]')).toHaveLength(0);
    unsafeWaiting.unmount();

    // 2. Unsafe docsUrl (OAuth tab) and tokenGuideUrl (Credentials tab) never render <a href>
    const unsafeTabs = render(
      <ConnectorAuthModal
        open
        onClose={vi.fn()}
        target={{
          id: 'slack',
          name: 'Slack',
          setupInfo: {
            authMethods: ['oauth-app', 'token'],
            redirectUri: 'https://host.rokbot.example/oauth/callback',
            defaults: { docsUrl: 'javascript:alert(2)' },
            tokenGuideUrl: 'vbscript:msgbox(3)',
          } as never,
        }}
      />,
    );
    expect(document.querySelectorAll('a[href]')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('connector-auth-tab-credentials'));
    expect(document.querySelectorAll('a[href]')).toHaveLength(0);
    unsafeTabs.unmount();

    // 3. Safe https: URLs render normally
    const safeWaiting = render(
      <ConnectorAuthModal
        open
        onClose={vi.fn()}
        target={{
          id: 'slack',
          name: 'Slack',
          initialAuthUrl: 'https://slack.com/oauth/v2/authorize?client_id=123',
          initialState: 'st-safe',
        }}
      />,
    );
    const waitingLink = document.querySelector('a[href]') as HTMLAnchorElement | null;
    expect(waitingLink?.getAttribute('href')).toBe(
      'https://slack.com/oauth/v2/authorize?client_id=123',
    );
    safeWaiting.unmount();

    const safeTabs = render(
      <ConnectorAuthModal
        open
        onClose={vi.fn()}
        target={{
          id: 'slack',
          name: 'Slack',
          setupInfo: {
            authMethods: ['oauth-app', 'token'],
            redirectUri: 'https://host.rokbot.example/oauth/callback',
            defaults: { docsUrl: 'https://api.slack.com/apps' },
            tokenGuideUrl: 'https://api.slack.com/authentication/token-types',
          } as never,
        }}
      />,
    );
    expect(document.querySelector('a[href]')?.getAttribute('href')).toBe(
      'https://api.slack.com/apps',
    );
    fireEvent.click(screen.getByTestId('connector-auth-tab-credentials'));
    expect(document.querySelector('a[href]')?.getAttribute('href')).toBe(
      'https://api.slack.com/authentication/token-types',
    );
    safeTabs.unmount();
  });
});
