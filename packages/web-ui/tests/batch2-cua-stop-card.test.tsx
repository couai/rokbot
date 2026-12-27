import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AgentSummary } from '@rokbot/protocol';
import { ChatPane } from '../src/components/chat/ChatPane';
import { CuaIndicatorShell } from '../src/components/workspace/CuaIndicatorShell';
import { CUA_LONG_RUNNING_THRESHOLD_MS } from '../src/lib/cua-visibility';
import { useChatStore } from '../src/stores/chat-store';
import { useRosterStore } from '../src/stores/roster-store';
import { useUiStore } from '../src/stores/ui-store';
import { api } from '../src/transport/api-client';
import { DESKTOP_BRIDGE_VERSION, type CuaDriverSnapshot } from '../src/transport/desktop-bridge';

function makeAgent(id: string, name: string, extra: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id,
    name,
    isGroup: false,
    isRunning: false,
    isComposingMessage: false,
    unreadCount: 0,
    ...extra,
  } as AgentSummary;
}

function makeCuaSnap(overrides: Partial<CuaDriverSnapshot>): CuaDriverSnapshot {
  return {
    pluginId: 'cua-driver',
    enabled: true,
    available: true,
    running: true,
    emergencyStopped: false,
    platform: 'darwin',
    machineId: 'mac-1',
    version: '2.0.0',
    mode: 'native',
    engine: 'screen-capture-kit',
    capabilities: ['cua', 'cua-v2'],
    displays: [],
    permissions: { screenRecording: 'granted', accessibility: 'granted', canPrompt: true },
    actionLogCount: 0,
    updatedAtMs: Date.now(),
    ...overrides,
  };
}

function mockSuggestions() {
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
    agentId: 'bot-a',
    requestId: 'r',
    historyId: 'h',
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  useUiStore.setState({ cuaStatus: null, cuaIndicatorEnabled: true });
  try {
    localStorage.removeItem('rokbot.cuaIndicatorEnabled');
  } catch {
    // ignore
  }
  useRosterStore.setState({ agents: [], selectedAgentId: null });
  useChatStore.setState({ entriesByAgent: {} });
  delete (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop;
});

describe('ChatPane CUA indicator visibility & scoping', () => {
  it('never renders composer stop card, delays badge until threshold, and calls emergencyStop on click', async () => {
    vi.useFakeTimers();
    mockSuggestions();

    const startedAtMs = Date.now();
    const activeSnap = makeCuaSnap({
      activeTask: {
        action: 'cua_batch',
        summary: 'Clicking submit button',
        startedAtMs,
        stepIndex: 2,
        totalSteps: 4,
        agentId: 'bot-a',
        conversationAgentId: 'bot-a',
      },
      activeTasks: [
        {
          action: 'cua_batch',
          summary: 'Clicking submit button',
          startedAtMs,
          stepIndex: 2,
          totalSteps: 4,
          agentId: 'bot-a',
          conversationAgentId: 'bot-a',
        },
      ],
    });
    const emergencyStop = vi.fn(async () => ({ ...activeSnap, running: false, emergencyStopped: true, activeTask: undefined, activeTasks: undefined }));
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      cua: { emergencyStop },
    };

    useRosterStore.setState({ agents: [makeAgent('bot-a', 'Bot A')], selectedAgentId: 'bot-a' });
    useChatStore.setState({ openChat: vi.fn().mockResolvedValue(undefined), entriesByAgent: { 'bot-a': [] } });
    useUiStore.setState({ cuaStatus: activeSnap });

    render(<ChatPane />);

    expect(screen.queryByTestId('cua-live-stop-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('chat-cua-emergency-badge')).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(CUA_LONG_RUNNING_THRESHOLD_MS - 1);
    });
    expect(screen.queryByTestId('chat-cua-emergency-badge')).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId('cua-live-stop-card')).not.toBeInTheDocument();
    const badge = screen.getByTestId('chat-cua-emergency-badge');
    expect(badge).toBeInTheDocument();
    expect(badge.className).not.toContain('animate-pulse');

    fireEvent.click(badge);
    await act(async () => {
      await Promise.resolve();
    });
    expect(emergencyStop).toHaveBeenCalledWith('chat-header');
    expect(useUiStore.getState().cuaStatus?.running).toBe(false);
    expect(screen.queryByTestId('chat-cua-emergency-badge')).not.toBeInTheDocument();
  });

  it('hides badge in other bots and scopes group chat CUA runs strictly to the group room', () => {
    vi.useFakeTimers();
    mockSuggestions();

    const longStartedAt = Date.now() - CUA_LONG_RUNNING_THRESHOLD_MS - 500;
    const task = {
      action: 'cua_act',
      summary: 'Working in group',
      startedAtMs: longStartedAt,
      agentId: 'bot-a',
      conversationAgentId: 'group-1',
    };
    const groupAgent = makeAgent('group-1', 'Team Group', { isGroup: true, memberIds: ['bot-a', 'bot-b'] });
    const botA = makeAgent('bot-a', 'Bot A');
    const botB = makeAgent('bot-b', 'Bot B');

    useRosterStore.setState({ agents: [groupAgent, botA, botB], selectedAgentId: 'bot-a' });
    useChatStore.setState({
      openChat: vi.fn().mockResolvedValue(undefined),
      entriesByAgent: { 'group-1': [], 'bot-a': [], 'bot-b': [] },
    });
    useUiStore.setState({
      cuaStatus: makeCuaSnap({ activeTask: task, activeTasks: [task] }),
    });

    const { rerender } = render(<ChatPane />);
    // Member bot DM must NOT show group chat's CUA badge
    expect(screen.queryByTestId('chat-cua-emergency-badge')).not.toBeInTheDocument();

    // Unrelated bot must NOT show badge
    useRosterStore.setState({ selectedAgentId: 'bot-b' });
    rerender(<ChatPane />);
    expect(screen.queryByTestId('chat-cua-emergency-badge')).not.toBeInTheDocument();

    // Group room itself DOES show badge
    useRosterStore.setState({ selectedAgentId: 'group-1' });
    rerender(<ChatPane />);
    expect(screen.getByTestId('chat-cua-emergency-badge')).toBeInTheDocument();
  });

  it('falls back to in-flight CUA tool call attribution when legacy Host omits agentId/conversationAgentId', () => {
    vi.useFakeTimers();
    mockSuggestions();

    const now = Date.now();
    const legacyTask = {
      action: 'cua_click',
      summary: 'Legacy click',
      startedAtMs: now - CUA_LONG_RUNNING_THRESHOLD_MS - 100,
    };

    useRosterStore.setState({
      agents: [makeAgent('bot-a', 'Bot A'), makeAgent('bot-b', 'Bot B')],
      selectedAgentId: 'bot-a',
    });
    useChatStore.setState({
      openChat: vi.fn().mockResolvedValue(undefined),
      entriesByAgent: {
        'bot-a': [
          {
            kind: 'tool-call',
            id: 'tc-1',
            toolCallId: 'tc-1',
            name: 'computer_act',
            status: 'running',
            timestampMs: now - 4000,
          } as never,
        ],
        'bot-b': [],
      },
    });
    useUiStore.setState({
      cuaStatus: makeCuaSnap({ activeTask: legacyTask }),
    });

    const { rerender } = render(<ChatPane />);
    expect(screen.getByTestId('chat-cua-emergency-badge')).toBeInTheDocument();

    useRosterStore.setState({ selectedAgentId: 'bot-b' });
    rerender(<ChatPane />);
    expect(screen.queryByTestId('chat-cua-emergency-badge')).not.toBeInTheDocument();
  });

  it('hides chat-cua-emergency-badge and CuaIndicatorShell when cuaIndicatorEnabled is false', async () => {
    vi.useFakeTimers();
    mockSuggestions();

    const longStartedAt = Date.now() - CUA_LONG_RUNNING_THRESHOLD_MS - 500;
    const task = {
      action: 'cua_act',
      summary: 'Long task',
      startedAtMs: longStartedAt,
      agentId: 'bot-a',
      conversationAgentId: 'bot-a',
    };
    const activeSnap = makeCuaSnap({ activeTask: task, activeTasks: [task] });
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      cua: {
        status: vi.fn(async () => activeSnap),
        onStatusChanged: () => () => {},
        emergencyStop: vi.fn(async () => ({ ...activeSnap, running: false })),
      },
    };

    useRosterStore.setState({ agents: [makeAgent('bot-a', 'Bot A')], selectedAgentId: 'bot-a' });
    useChatStore.setState({ openChat: vi.fn().mockResolvedValue(undefined), entriesByAgent: { 'bot-a': [] } });
    useUiStore.setState({ cuaStatus: activeSnap, cuaIndicatorEnabled: true });

    const { rerender } = render(
      <>
        <ChatPane />
        <CuaIndicatorShell />
      </>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId('chat-cua-emergency-badge')).toBeInTheDocument();
    expect(screen.getByTestId('cua-indicator-shell')).toBeInTheDocument();

    act(() => {
      useUiStore.getState().setCuaIndicatorEnabled(false);
    });
    rerender(
      <>
        <ChatPane />
        <CuaIndicatorShell />
      </>,
    );

    expect(screen.queryByTestId('chat-cua-emergency-badge')).not.toBeInTheDocument();
    expect(screen.queryByTestId('cua-indicator-shell')).not.toBeInTheDocument();

    act(() => {
      useUiStore.getState().setCuaIndicatorEnabled(true);
    });
    rerender(
      <>
        <ChatPane />
        <CuaIndicatorShell />
      </>,
    );

    expect(screen.getByTestId('chat-cua-emergency-badge')).toBeInTheDocument();
    expect(screen.getByTestId('cua-indicator-shell')).toBeInTheDocument();
  });
});

describe('Native CUA v2: CuaIndicatorShell', () => {
  it('stays hidden before threshold, shows once long-running, and calls emergencyStop on click', async () => {
    vi.useFakeTimers();
    const startedAtMs = Date.now();
    const activeSnap = makeCuaSnap({
      activeTask: {
        action: 'cua_act',
        summary: 'Click Save button',
        stepIndex: 1,
        totalSteps: 3,
        startedAtMs,
      },
    });
    const emergencyStop = vi.fn(async () => ({ ...activeSnap, running: false, activeTask: undefined }));
    (window as unknown as { rokbotDesktop?: unknown }).rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      cua: {
        status: vi.fn(async () => activeSnap),
        onStatusChanged: () => () => {},
        emergencyStop,
      },
    };

    render(<CuaIndicatorShell />);
    await act(async () => {
      await Promise.resolve();
    });

    // Hidden before threshold
    expect(screen.queryByTestId('cua-indicator-shell')).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(CUA_LONG_RUNNING_THRESHOLD_MS);
    });

    expect(screen.getByTestId('cua-indicator-shell')).toBeTruthy();
    expect(document.documentElement.classList.contains('rok-transparent-shell')).toBe(true);
    expect(screen.getByText('Click Save button')).toBeTruthy();
    expect(screen.getByText('1/3')).toBeTruthy();

    fireEvent.click(screen.getByTestId('cua-indicator-stop-btn'));
    vi.useRealTimers();
    await waitFor(() => {
      expect(emergencyStop).toHaveBeenCalledWith('indicator');
    });
  });
});
