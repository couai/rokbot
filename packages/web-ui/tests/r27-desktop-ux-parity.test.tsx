import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, ModelSummaryResponse, UsageReportResponse } from '@rokbot/protocol';
import { BotDetailPanel } from '@/components/detail/BotDetailPanel';
import { ProactiveSettingsPanel } from '@/components/settings/SettingsPanelsB';
import { CanvasViewerModal } from '@/components/canvas/CanvasViewerModal';
import { Composer } from '@/components/chat/Composer';
import { BotActivityRow, evaluateBotActivity } from '@/components/chat/BotActivityRow';
import { useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';

function makeAgent(id = 'bot-r27', name = 'Alpha'): AgentSummary {
  return {
    id,
    name,
    isGroup: false,
    isRunning: false,
    isComposingMessage: false,
    unreadCount: 0,
    hasUnread: false,
    notifyOnUpdatesEnabled: true,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
  } as AgentSummary;
}

describe('Round 27 Desktop & Web UX Parity', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    useSessionStore.setState({
      initialized: true,
      authenticated: true,
      hostId: 'host-r27',
      lang: 'zh',
      appearance: 'light',
      connectionState: 'open',
      hostSettings: { pinnedAgentIds: [], sidebarSections: [], notifications: { isEnabled: false } },
      modelSummary: {
        ok: true,
        revision: '1',
        defaultRoute: { profileId: 'p-1', effort: 'default', fallbacks: [] },
        botRoutes: {},
        profiles: [
          {
            id: 'p-1',
            name: 'Claude',
            providerId: 'anthropic',
            providerName: 'Anthropic',
            model: 'claude-sonnet-4',
            authType: 'oauth',
            efforts: ['default', 'low', 'medium', 'high'],
          },
        ],
        canEditDefaultRoute: true,
      } satisfies ModelSummaryResponse,
    });
    useRosterStore.setState({ agents: [makeAgent()], selectedAgentId: 'bot-r27' });
    useUiStore.setState({
      rightPanelOpen: true,
      rightPanelTab: 'detail',
      toasts: [],
      taskProgressRevision: 0,
      composerSuggestionsVisible: false,
      suggestionsDisplayStyle: 'popover',
    });
    useChatStore.setState({
      entriesByAgent: { 'bot-r27': [] },
      draftByAgent: {},
      optimisticByAgent: {},
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('BotActivityRow uses zero graceMs for immediate living Bot motion', () => {
    const res = evaluateBotActivity({
      entries: [],
      isRunning: true,
      runStartedAtMs: Date.now(),
      nowMs: Date.now(),
    });
    expect(res.active).toBe(true);
    expect(res.graceMs).toBe(0);

    const reasoningRes = evaluateBotActivity({
      entries: [{ id: 'r1', kind: 'reasoning', content: 'thinking…', timestampMs: Date.now() }],
      isRunning: true,
      runStartedAtMs: Date.now(),
      nowMs: Date.now(),
    });
    expect(reasoningRes.state).toBe('thinking');
    expect(reasoningRes.graceMs).toBe(0);

    render(<BotActivityRow agentId="bot-r27" agentName="Alpha" entries={[]} isRunning lang="zh" />);
    expect(screen.getByTestId('chat-progress-indicator')).toBeInTheDocument();
  });

  it('ProactiveSettingsPanel reads settings.defaults.enabled, sends { defaults }, and renders structured history', async () => {
    const getSpy = vi.spyOn(api, 'getProactiveSettings').mockResolvedValue({
      ok: true,
      settings: {
        defaults: {
          enabled: true,
          mode: 'full',
          personaAdapt: true,
          quietHours: { enabled: true, start: '22:30', end: '08:00' },
          maxDailyPerBot: 3,
          minIntervalMinutes: 60,
        },
        bots: {},
      },
      bots: [
        {
          agentId: 'bot-r27',
          name: 'Alpha',
          persona: { labelZh: '执行助理', labelEn: 'Executive' },
          effective: { mode: 'full', maxDaily: 3 },
          state: { dailySentCount: 1 },
        },
      ],
    });
    const updateSpy = vi.spyOn(api, 'updateProactiveSettings').mockResolvedValue({
      ok: true,
      settings: {
        defaults: {
          enabled: false,
          mode: 'full',
          personaAdapt: true,
          quietHours: { enabled: true, start: '22:30', end: '08:00' },
          maxDailyPerBot: 3,
          minIntervalMinutes: 60,
        },
        bots: {},
      },
      bots: [],
    });
    vi.spyOn(api, 'getProactiveHistory').mockResolvedValue({
      items: [
        {
          agentId: 'bot-r27',
          botName: 'Alpha',
          trigger: 'manual',
          decision: 'sent',
          preview: '主动提醒测试消息',
          atMs: 1_797_687_848_011,
        },
      ],
    });

    render(<ProactiveSettingsPanel />);
    const toggle = await screen.findByTestId('proactive-master-switch');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('主动提醒测试消息')).toBeInTheDocument();
    expect(screen.queryByText(/"botName"/)).not.toBeInTheDocument();

    await userEvent.click(toggle);
    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledWith({ defaults: { enabled: false } });
    });
    expect(getSpy).toHaveBeenCalledTimes(1);
  });

  it('BotDetailPanel removes avatar picker from Model, scopes Usage to agentId, and opens Context detail', async () => {
    vi.spyOn(api, 'getContextDetail').mockResolvedValue({
      agentId: 'bot-r27',
      usedTokens: 12000,
      contextWindowTokens: 128000,
      breakdown: { system: 1000, user: 4000, assistant: 7000 },
      compaction: { entryCount: 42, lastCompactedAtMs: null },
    } as never);
    const usageSpy = vi.spyOn(api, 'getUsageReport').mockResolvedValue({
      ok: true,
      filters: { agent: 'bot-r27' },
      totals: { requests: 8, input: 10000, output: 2000, total: 12000, cached: 3000, reasoning: 500 },
      dimensions: { model: [{ key: 'claude-sonnet-4', label: 'claude-sonnet-4', total: 12000, requests: 8 }] },
      buckets: [{ date: '2026-12-19', total: 12000 }],
      items: [{ id: 'u1', model: 'claude-sonnet-4', input: 1200, output: 300 }],
    } as unknown as UsageReportResponse);

    render(<BotDetailPanel />);
    await waitFor(() => {
      expect(usageSpy).toHaveBeenCalledWith(expect.objectContaining({ agent: 'bot-r27', range: 'today' }));
    });

    // Model view omits appearance picker
    await userEvent.click(screen.getByTestId('detail-nav-model'));
    expect(screen.getByTestId('detail-model-subview')).toBeInTheDocument();
    expect(screen.queryByTestId('detail-avatar-style-picker')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('detail-subview-back-btn'));

    // Usage view switches range per-bot
    await userEvent.click(screen.getByTestId('detail-nav-usage'));
    expect(screen.getByTestId('detail-usage-subview')).toBeInTheDocument();
    expect(screen.getByTitle('12,000')).toHaveTextContent('12K');
    await userEvent.click(screen.getByTestId('detail-usage-range-30d'));
    await waitFor(() => {
      expect(usageSpy).toHaveBeenCalledWith(expect.objectContaining({ agent: 'bot-r27', range: '30d' }));
    });
    await userEvent.click(screen.getByTestId('detail-subview-back-btn'));

    // Context Window card opens detailed inspector
    await userEvent.click(screen.getByTestId('detail-nav-context'));
    expect(screen.getByTestId('detail-context-subview')).toBeInTheDocument();
    expect(screen.getAllByText('系统提示词').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('助手回复').length).toBeGreaterThanOrEqual(1);
  });

  it('CanvasViewerModal opens official Share popover, toggles public visibility, and exposes copy link', async () => {
    vi.spyOn(api, 'getCanvas').mockResolvedValue({
      canvas: {
        id: 'cnv-r27',
        agentId: 'bot-r27',
        title: 'Weather Dashboard',
        visibility: 'private',
        appUrl: '/canvas/app/cnv-r27',
        publicUrl: null,
        html: '<div>Weather</div>',
        version: 2,
      } as never,
    });
    const visSpy = vi.spyOn(api, 'setCanvasVisibility').mockResolvedValue({
      canvas: {
        id: 'cnv-r27',
        agentId: 'bot-r27',
        title: 'Weather Dashboard',
        visibility: 'public',
        appUrl: '/canvas/app/cnv-r27',
        publicUrl: '/canvas/tok-r27-public',
      } as never,
    });

    render(<CanvasViewerModal open canvasId="cnv-r27" initialTitle="Weather Dashboard" onClose={() => undefined} />);
    await screen.findByTestId('canvas-preview-iframe');

    await userEvent.click(screen.getByTestId('canvas-share-btn'));
    expect(screen.getByTestId('canvas-share-popover')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('canvas-share-tier-public'));
    await waitFor(() => {
      expect(visSpy).toHaveBeenCalledWith('cnv-r27', 'public');
    });
    expect(await screen.findByTestId('canvas-copy-link-btn')).toBeInTheDocument();
  });

  it('Composer suggestions popover renders scrollable select list and supports keyboard navigation and selection', async () => {
    vi.spyOn(api, 'getSuggestions').mockResolvedValue({
      enabled: true,
      quickPhrases: [{ id: '1', text: 'Summarize our status update quickly' }],
      aiSuggestions: [
        'Check latest logs and report errors',
        'Generate a concise meeting recap',
        'Review pending tasks for today',
      ],
    } as never);
    vi.spyOn(api, 'listPlugins').mockResolvedValue({ machines: [] } as never);

    render(<Composer agent={makeAgent()} />);
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;
    fireEvent.focus(input);

    const bar = await screen.findByTestId('suggestions-bar');
    expect(bar).toHaveAttribute('data-suggestions-style', 'popover');
    expect(bar).toHaveAttribute('role', 'listbox');

    const list = await screen.findByTestId('suggestions-select-list');
    expect(list.className).toContain('overflow-y-auto');
    expect(list.querySelectorAll('[role="option"]')).toHaveLength(4);

    // AI suggestions appear ahead of quick phrases or quick phrases appear alongside; navigate by ArrowDown/ArrowUp
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const firstOption = screen.getByTestId('suggestion-chip-0');
    expect(firstOption).toHaveAttribute('data-suggestion-highlighted', 'true');
    expect(firstOption).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const secondOption = screen.getByTestId('suggestion-chip-1');
    expect(secondOption).toHaveAttribute('data-suggestion-highlighted', 'true');
    expect(firstOption).not.toHaveAttribute('data-suggestion-highlighted', 'true');

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(firstOption).toHaveAttribute('data-suggestion-highlighted', 'true');

    // Navigate to an AI suggestion option and press Enter to fill draft
    const aiOption = list.querySelector('[data-suggestion-type="ai"]') as HTMLElement;
    const aiIdx = Number(aiOption.getAttribute('data-testid')?.replace('suggestion-chip-', ''));
    for (let i = 0; i < aiIdx; i += 1) {
      fireEvent.keyDown(input, { key: 'ArrowDown' });
    }
    expect(aiOption).toHaveAttribute('data-suggestion-highlighted', 'true');
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(input.value).toBe('Check latest logs and report errors');
    });
    expect(screen.getByTestId('suggestions-undo-btn')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('suggestions-dismiss-btn'));
    expect(screen.queryByTestId('suggestions-bar')).not.toBeInTheDocument();
  });
});
