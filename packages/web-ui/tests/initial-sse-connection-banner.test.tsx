import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { ChatPane } from '@/components/chat/ChatPane';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import {
  INITIAL_CONNECT_GRACE_MS,
  startRealtimeSync,
  stopRealtimeSync,
} from '@/stores/sse-coordinator';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import type { HostConnectionState } from '@/transport/desktop-bridge';

function makeAgent(id: string, name: string): AgentSummary {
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
  };
}

describe('Initial SSE connection banner (Issue #547)', () => {
  let emitConnection: ((status: HostConnectionState) => void) | null = null;
  let loadAgentsSpy: ReturnType<typeof vi.fn>;
  let refreshTailSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    emitConnection = null;
    loadAgentsSpy = vi.fn().mockResolvedValue(undefined);
    refreshTailSpy = vi.fn().mockResolvedValue(undefined);

    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      value: true,
    });

    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: false,
      aiEnabled: false,
      quickPhrases: [],
      aiSuggestions: [],
      suggestions: [],
      items: [],
      source: 'disabled',
      cached: false,
      lang: 'zh-CN',
      agentId: 'b1',
      requestId: 'r',
      historyId: 'h',
    });
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ ok: true, machines: [] });
    vi.spyOn(api, 'getActiveIncomingCall').mockResolvedValue({ call: null });
    vi.spyOn(api.transport, 'subscribeEvents').mockImplementation((handlers) => {
      emitConnection = (status) => handlers.onConnection?.(status);
      return () => {
        emitConnection = null;
      };
    });

    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hadSession: false,
      hostId: 'host-sse',
      lang: 'zh-CN',
      appearance: 'light',
      connectionState: 'closed',
      isInitialConnecting: false,
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
      cache: null,
      loadModelSummary: vi.fn().mockResolvedValue(null),
      loadActivityInbox: vi.fn().mockResolvedValue([]),
    });
    useRosterStore.setState({
      agents: [makeAgent('b1', 'TestBot')],
      selectedAgentId: 'b1',
      listArrangement: 'official',
      loadAgents: loadAgentsSpy,
    });
    useChatStore.setState({
      openChat: vi.fn().mockResolvedValue(undefined),
      refreshTail: refreshTailSpy,
      entriesByAgent: {},
    });
    useUiStore.setState({
      toasts: [],
      pendingJumpEntryId: null,
      settingsOpen: false,
      connectorsOpen: false,
      searchOpen: false,
      voiceCallAgentId: null,
      lightbox: null,
    });
  });

  afterEach(() => {
    stopRealtimeSync();
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('hides the reconnecting banner during normal initial handshake (including 500ms delay) and skips spurious reconnect reload', () => {
    render(<ChatPane />);
    act(() => {
      startRealtimeSync();
      emitConnection!({ stream: 'events', state: 'connecting' });
    });

    expect(useSessionStore.getState().connectionState).toBe('connecting');
    expect(useSessionStore.getState().isInitialConnecting).toBe(true);
    expect(screen.queryByTestId('chat-connection-banner')).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.queryByTestId('chat-connection-banner')).not.toBeInTheDocument();

    act(() => {
      emitConnection!({ stream: 'events', state: 'open' });
    });
    expect(useSessionStore.getState().connectionState).toBe('open');
    expect(useSessionStore.getState().isInitialConnecting).toBe(false);
    expect(screen.queryByTestId('chat-connection-banner')).not.toBeInTheDocument();
    expect(loadAgentsSpy).not.toHaveBeenCalled();
    expect(refreshTailSpy).not.toHaveBeenCalled();
  });

  it('shows the reconnecting banner if initial handshake stalls past INITIAL_CONNECT_GRACE_MS', () => {
    render(<ChatPane />);
    act(() => {
      startRealtimeSync();
      emitConnection!({ stream: 'events', state: 'connecting' });
    });

    act(() => {
      vi.advanceTimersByTime(INITIAL_CONNECT_GRACE_MS - 1);
    });
    expect(screen.queryByTestId('chat-connection-banner')).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(useSessionStore.getState().isInitialConnecting).toBe(false);
    expect(screen.getByTestId('chat-connection-banner')).toBeInTheDocument();
    expect(screen.getByTestId('chat-connection-retry')).toBeInTheDocument();

    act(() => {
      emitConnection!({ stream: 'events', state: 'open' });
    });
    expect(screen.queryByTestId('chat-connection-banner')).not.toBeInTheDocument();
  });

  it('shows the banner immediately when initial connect fails and retries (retryInMs present)', () => {
    render(<ChatPane />);
    act(() => {
      startRealtimeSync();
      emitConnection!({ stream: 'events', state: 'connecting', retryInMs: 1000 });
    });

    expect(useSessionStore.getState().isInitialConnecting).toBe(false);
    expect(screen.getByTestId('chat-connection-banner')).toBeInTheDocument();
  });

  it('shows the banner immediately on disconnect after an established stream and triggers reconnect reload on reopen', () => {
    render(<ChatPane />);
    act(() => {
      startRealtimeSync();
      emitConnection!({ stream: 'events', state: 'connecting' });
      emitConnection!({ stream: 'events', state: 'open' });
    });
    expect(screen.queryByTestId('chat-connection-banner')).not.toBeInTheDocument();

    act(() => {
      emitConnection!({ stream: 'events', state: 'connecting' });
    });
    expect(useSessionStore.getState().isInitialConnecting).toBe(false);
    expect(screen.getByTestId('chat-connection-banner')).toBeInTheDocument();

    act(() => {
      emitConnection!({ stream: 'events', state: 'open' });
    });
    expect(screen.queryByTestId('chat-connection-banner')).not.toBeInTheDocument();
    expect(loadAgentsSpy).toHaveBeenCalledTimes(1);
    expect(refreshTailSpy).toHaveBeenCalledWith('b1');
  });

  it('shows the banner immediately when the browser goes offline during initial handshake', () => {
    render(<ChatPane />);
    act(() => {
      startRealtimeSync();
      emitConnection!({ stream: 'events', state: 'connecting' });
    });
    expect(screen.queryByTestId('chat-connection-banner')).not.toBeInTheDocument();

    act(() => {
      Object.defineProperty(window.navigator, 'onLine', {
        configurable: true,
        value: false,
      });
      window.dispatchEvent(new Event('offline'));
    });
    expect(screen.getByTestId('chat-connection-banner')).toBeInTheDocument();
  });

  it('cancels the pending initial connect grace timer on stopRealtimeSync()', () => {
    act(() => {
      startRealtimeSync();
      emitConnection!({ stream: 'events', state: 'connecting' });
    });
    expect(useSessionStore.getState().isInitialConnecting).toBe(true);

    act(() => {
      stopRealtimeSync();
      vi.advanceTimersByTime(INITIAL_CONNECT_GRACE_MS + 1000);
    });
    expect(useSessionStore.getState().isInitialConnecting).toBe(true);
  });
});
