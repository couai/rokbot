import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentSummary } from '@rokbot/protocol';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import { BotDetailPanel } from '@/components/detail/BotDetailPanel';
import { UsageSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { NewBotDialog } from '@/components/workspace/NewBotDialog';
import { Sidebar } from '@/components/workspace/Sidebar';
import { api } from '@/transport';
import { useRosterStore, classifyAgentGroup } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { clearBotDetailCache } from '@/lib/bot-detail-cache';
import {
  CONTEXT_CATEGORY_COLORS,
  USAGE_COMPOSITION_COLORS,
  contextHealthColor,
  formatCacheHitPct,
  formatTokenShort,
  resolveRequestCacheHitRate,
  resolveRequestOutputTps,
} from '@/lib/usage-palette';

const BOT_A = {
  id: 'bot-a',
  name: 'RokBot',
  title: 'Assistant',
  description: 'Helper',
  isGroup: false,
  isRunning: false,
  isComposingMessage: false,
  hasUnread: false,
  unreadCount: 0,
  lastViewedAt: 1000,
  lastMessageAt: 900,
  lastMessagePreview: 'Hello world',
  lastMessageAuthorId: 'bot-a',
  avatarStyle: 'orb',
  avatarShape: 'blob',
  avatarColor: '#1084FE',
} as unknown as AgentSummary;

const SAMPLE_USAGE_REPORT = {
  ok: true,
  version: 2,
  timeZone: 'Asia/Shanghai',
  today: '2026-12-19',
  generatedAt: '2026-12-19T12:00:00.000Z',
  range: { id: 'today', from: '2026-12-19', to: '2026-12-19', days: 1, unit: 'hour' },
  filters: { agent: 'bot-a' },
  totals: {
    requests: 12,
    input: 8000,
    output: 3200,
    total: 11200,
    cached: 4000,
    cacheWrite: 500,
    reasoning: 800,
    cacheHitRate: 0.5,
    avgDurationMs: 1240,
    avgTtftMs: 380,
    failed: 1,
    failureRate: 0.083,
  },
  changes: {
    requests: 0.2,
    totalTokens: 0.15,
    inputTokens: 0.12,
    outputTokens: 0.22,
  },
  series: ['gpt-5', 'claude-sonnet-4'],
  buckets: [
    {
      start: '2026-12-19T10:00:00.000Z',
      input: 3000,
      output: 1200,
      total: 4200,
      cached: 1500,
      requests: 5,
      failed: 0,
      models: [{ model: 'gpt-5', total: 4200, input: 3000, output: 1200, requests: 5 }],
    },
    {
      start: '2026-12-19T11:00:00.000Z',
      input: 5000,
      output: 2000,
      total: 7000,
      cached: 2500,
      requests: 7,
      failed: 1,
      models: [{ model: 'claude-sonnet-4', total: 7000, input: 5000, output: 2000, requests: 7 }],
    },
  ],
  dimensions: {
    model: [
      { key: 'claude-sonnet-4', label: 'claude-sonnet-4', total: 7000, input: 5000, output: 2000, requests: 7, share: 0.625 },
      { key: 'gpt-5', label: 'gpt-5', total: 4200, input: 3000, output: 1200, requests: 5, share: 0.375 },
    ],
    kind: [{ key: 'chat', label: 'chat', total: 11200, input: 8000, output: 3200, requests: 12, share: 1 }],
    agent: [{ key: 'bot-a', label: 'RokBot', total: 11200, input: 8000, output: 3200, requests: 12, share: 1 }],
  },
  items: [
    {
      id: 'u1',
      at: '2026-12-19T11:30:00.000Z',
      kind: 'chat',
      model: 'claude-sonnet-4',
      agent: 'RokBot',
      input: 5000,
      output: 2000,
      cached: 2500,
      durationMs: 1240,
      status: 'ok',
    },
  ],
};

describe('Round 28: Colorful Usage & Context, Fluid Orb, Shapes & Silky Chat', () => {
  beforeEach(() => {
    useSessionStore.setState({ lang: 'zh', authenticated: true });
    useRosterStore.setState({
      agents: [BOT_A],
      selectedAgentId: 'bot-a',
      manualUnreadAgentIds: {},
      listArrangement: 'lastMessage',
    });
    useUiStore.setState({
      rightPanelOpen: true,
      rightPanelTab: 'detail',
      settingsOpen: false,
      settingsSection: 'account',
      usageFilterAgentId: null,
      newBotOpen: false,
    });
    vi.spyOn(api, 'getUsageReport').mockResolvedValue(SAMPLE_USAGE_REPORT as never);
    vi.spyOn(api, 'getContextDetail').mockResolvedValue({
      agentId: 'bot-a',
      usedTokens: 48000,
      contextWindowTokens: 128000,
      remainingTokens: 80000,
      breakdown: {
        system: 8000,
        tools: 12000,
        toolResults: 10000,
        conversation: 18000,
      },
      compaction: { entryCount: 24, thresholdTokens: 96000 },
    } as never);
    vi.spyOn(api, 'markAgentRead').mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('defaults Bot Detail Usage to today, uses colorful semantic palette, and opens full usage stats in one click', async () => {
    render(<BotDetailPanel />);

    await waitFor(() => {
      expect(api.getUsageReport).toHaveBeenCalledWith(
        expect.objectContaining({ range: 'today', agent: 'bot-a' }),
      );
    });

    fireEvent.click(screen.getByTestId('detail-nav-usage'));
    await waitFor(() => {
      expect(screen.getByTestId('detail-usage-subview')).toBeTruthy();
    });

    // Today range active by default
    expect(screen.getByTestId('detail-usage-range-today').className).toContain('shadow-xs');
    expect(screen.getByTestId('usage-composition-bar')).toBeTruthy();
    const html = screen.getByTestId('detail-usage-subview').innerHTML;
    expect(html.toLowerCase()).toContain(USAGE_COMPOSITION_COLORS.uncachedInput.toLowerCase());
    expect(html.toLowerCase()).toContain(USAGE_COMPOSITION_COLORS.cacheRead.toLowerCase());
    expect(html.toLowerCase()).toContain(USAGE_COMPOSITION_COLORS.output.toLowerCase());

    // One-click full usage button opens Settings -> usage
    fireEvent.click(screen.getByTestId('detail-usage-open-full-btn'));
    expect(useUiStore.getState().settingsOpen).toBe(true);
    expect(useUiStore.getState().settingsSection).toBe('usage');
  });

  it('renders colorful Context Window Treemap, switches to 100-cell Grid, and uses health color', async () => {
    render(<BotDetailPanel />);
    await waitFor(() => {
      expect(screen.getByTestId('detail-nav-context')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('detail-nav-context'));
    await waitFor(() => {
      expect(screen.getByTestId('context-treemap')).toBeTruthy();
    });

    const treemapHtml = screen.getByTestId('context-treemap').innerHTML;
    expect(treemapHtml.toLowerCase()).toContain('rgb(147, 51, 234)');
    expect(CONTEXT_CATEGORY_COLORS.system!.solid).toBe('#9333EA');
    expect(contextHealthColor(38)).toBe('#1BAF7A');
    expect(contextHealthColor(75)).toBe('#EDA100');
    expect(contextHealthColor(92)).toBe('#E5484D');

    fireEvent.click(screen.getByTestId('context-mode-grid'));
    expect(screen.getByTestId('context-grid')).toBeTruthy();
  });

  it('defaults UsageSettingsPanel to today with Bot filter and colorful stacked chart', async () => {
    render(<UsageSettingsPanel />);
    await waitFor(() => {
      expect(api.getUsageReport).toHaveBeenCalledWith(expect.objectContaining({ range: 'today' }));
    });
    expect(screen.getByTestId('usage-agent-filter')).toBeTruthy();
    expect(screen.getByTestId('usage-svg-chart')).toBeTruthy();
    expect(screen.getByTestId('usage-composition-bar')).toBeTruthy();
  });

  it('renders abbreviated I/O tokens, cache hit rate, TTFT, and token speed in UsageSettingsPanel request log and BotDetailPanel recent calls', async () => {
    expect(formatTokenShort(999_950)).toBe('1M');
    expect(formatTokenShort(1_250_000_000)).toBe('1.3B');
    expect(resolveRequestCacheHitRate({ cached: 780, input: 1000 })).toBe(0.78);
    expect(resolveRequestCacheHitRate({ cached: 0, input: 0 })).toBeNull();
    expect(formatCacheHitPct(0.004)).toBe('0.4%');
    expect(formatCacheHitPct(0.78)).toBe('78%');
    expect(formatCacheHitPct(0)).toBe('0%');
    expect(formatCacheHitPct(null)).toBe('—');
    expect(resolveRequestOutputTps({ output: 120, generationMs: 1, durationMs: 1200 })).toBe(100);
    expect(resolveRequestOutputTps({ output: 426, generationMs: 5, durationMs: 7800, outputTokensPerSec: null })).toBeNull();
    expect(resolveRequestOutputTps({ output: 1065, reasoning: 943, generationMs: 10, durationMs: 5051 })).toBe(24.2);
    expect(resolveRequestOutputTps({ output: 426, generationMs: 5, durationMs: null })).toBeNull();
    expect(resolveRequestOutputTps({ output: 500, reasoning: 500, generationMs: 2000, durationMs: 3000 })).toBeNull();
    expect(resolveRequestOutputTps({ output: 200, generationMs: 50, durationMs: 2000 })).toBe(100);

    vi.spyOn(api, 'getUsageReport').mockResolvedValue({
      ...SAMPLE_USAGE_REPORT,
      requests: {
        total: 3,
        offset: 0,
        limit: 20,
        items: [
          {
            id: 'req-server-metrics',
            at: '2026-12-19T11:30:00.000Z',
            kind: 'chat',
            model: 'claude-sonnet-4',
            agent: 'RokBot',
            input: 128_400,
            output: 3_860,
            cached: 100_152,
            durationMs: 73_600,
            ttftMs: 250,
            generationMs: 73_350,
            cacheHitRate: 0.78,
            outputTokensPerSec: 52.6,
            status: 'ok',
          },
          {
            id: 'req-fallback-metrics',
            at: '2026-12-19T11:25:00.000Z',
            kind: 'chat',
            model: 'gpt-5',
            agent: 'RokBot',
            input: 10_000,
            output: 200,
            cached: 5_000,
            durationMs: 2_000,
            ttftMs: 0,
            generationMs: 2_000,
            status: 'ok',
          },
          {
            id: 'req-unrecorded',
            at: '2026-12-19T11:20:00.000Z',
            kind: 'chat',
            model: 'gpt-5',
            agent: 'RokBot',
            input: 0,
            output: 0,
            cached: 0,
            durationMs: null,
            ttftMs: null,
            generationMs: null,
            status: 'ok',
          },
        ],
      },
    } as never);

    const { unmount } = render(<UsageSettingsPanel />);
    await waitFor(() => {
      expect(screen.getAllByTestId('usage-request-row')).toHaveLength(3);
    });
    const rows = screen.getAllByTestId('usage-request-row');
    expect(rows[0]!.querySelector('[data-testid="usage-request-input"]')?.textContent).toBe('128K↑');
    expect(rows[0]!.querySelector('[data-testid="usage-request-input"]')?.getAttribute('title')).toBe('128,400 tokens');
    expect(rows[0]!.querySelector('[data-testid="usage-request-output"]')?.textContent).toBe('3.9K↓');
    expect(rows[0]!.querySelector('[data-testid="usage-request-output"]')?.getAttribute('title')).toBe('3,860 tokens');
    expect(rows[0]!.querySelector('[data-testid="usage-request-cache-hit"]')?.textContent).toContain('缓存 78%');
    expect(rows[0]!.querySelector('[data-testid="usage-request-ttft"]')?.textContent).toContain('首字 250ms');
    expect(rows[0]!.querySelector('[data-testid="usage-request-speed"]')?.textContent).toContain('速度 52.6 tok/s');

    // Fallback calculation + 0ms TTFT handling
    expect(rows[1]!.querySelector('[data-testid="usage-request-cache-hit"]')?.textContent).toContain('缓存 50%');
    expect(rows[1]!.querySelector('[data-testid="usage-request-ttft"]')?.textContent).toContain('首字 0ms');
    expect(rows[1]!.querySelector('[data-testid="usage-request-speed"]')?.textContent).toContain('速度 100 tok/s');

    // Unrecorded displays em-dash
    expect(rows[2]!.querySelector('[data-testid="usage-request-cache-hit"]')?.textContent).toContain('缓存 —');
    expect(rows[2]!.querySelector('[data-testid="usage-request-ttft"]')?.textContent).toContain('首字 —');
    expect(rows[2]!.querySelector('[data-testid="usage-request-speed"]')?.textContent).toContain('速度 —');
    unmount();

    clearBotDetailCache();
    // BotDetailPanel recent calls also displays abbreviated tokens + cache hit + TTFT + speed
    render(<BotDetailPanel />);
    fireEvent.click(screen.getByTestId('detail-nav-usage'));
    await waitFor(() => {
      const detailText = screen.getByTestId('detail-usage-subview').textContent ?? '';
      expect(detailText).toContain('128K↑');
      expect(detailText).toContain('3.9K↓');
      expect(detailText).toContain('缓存 78%');
      expect(detailText).toContain('首字 250ms');
      expect(detailText).toContain('速度 52.6 tok/s');
    });
  });

  it('renders matte Fluid Orb matching official color (zero glare/specular/core glow), single orbiting dot, and 20 borderless halo shapes', () => {
    const { container } = render(
      <RokBotLivingAvatar id="orb-test" name="Orb" avatarStyle="orb" avatarShape="blob" avatarColor="#1084FE" size={48} />,
    );
    const { container: officialContainer } = render(
      <RokBotLivingAvatar id="off-test" name="Official" avatarStyle="official" avatarShape="blob" avatarColor="#1084FE" size={48} />,
    );
    expect(container.querySelector('.rok-living-breathe-idle')).toBeTruthy();
    expect(container.querySelector('.rok-orb-core-drift')).toBeNull();
    expect(container.querySelector('.rok-orb-specular')).toBeNull();
    expect(container.querySelector('.rok-orb-satellite')).toBeTruthy();
    expect(container.querySelector('.rok-orb-satellite-2')).toBeNull();
    expect(container.querySelector('.rok-orb-satellite-3')).toBeNull();
    expect(container.querySelector('path[fill="#1084FE"]')).toBeTruthy();
    expect(officialContainer.querySelector('path[fill="#1084FE"]')).toBeTruthy();

    // Even when idleAnimated={false} (e.g. Sidebar / Transcript rows), Fluid Orb still shows its single clean orbiting dot
    const { container: staticOrb } = render(
      <RokBotLivingAvatar id="orb-static-row" name="Orb" avatarStyle="orb" avatarShape="blob" avatarColor="#1084FE" size={38} idleAnimated={false} />,
    );
    expect(staticOrb.querySelector('.rok-orb-core-drift')).toBeNull();
    expect(staticOrb.querySelector('.rok-orb-specular')).toBeNull();
    expect(staticOrb.querySelector('.rok-orb-satellite')).toBeTruthy();
    expect(staticOrb.querySelector('.rok-orb-satellite-2')).toBeNull();
    expect(staticOrb.querySelector('.rok-orb-satellite-3')).toBeNull();

    useUiStore.setState({ newBotOpen: true });
    render(<NewBotDialog />);
    const grid = screen.getByTestId('new-bot-shapes');
    expect(grid.querySelectorAll('button').length).toBe(20);
    const firstBtn = grid.querySelector('button')!;
    expect(firstBtn.className).toContain('rounded-full');
    expect(firstBtn.className).not.toContain('border ');
    // Idle hero preview must NOT force thinking dots
    expect(screen.getByTestId('new-bot-avatar-preview').querySelector('[data-testid="living-face-thinking"]')).toBeNull();
  });

  it('hides empty 待处理 group in Sidebar and clears unread for actively viewed conversation even with clock skew', () => {
    render(<Sidebar />);
    expect(screen.queryByTestId('sidebar-group-pending')).toBeNull();

    // Add a pending Bot -> pending group should appear
    act(() => {
      useRosterStore.getState().upsertAgent({
        ...BOT_A,
        id: 'bot-pending',
        name: 'PendingBot',
        pendingAction: { kind: 'approval', id: 'apr-1' } as never,
      });
    });
    expect(screen.getByTestId('sidebar-group-pending')).toBeTruthy();

    // Active conversation clock skew: lastMessageAt in future must still classify as read
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const futureTs = Date.now() + 120_000;
    useRosterStore.getState().replaceAgents([
      {
        ...BOT_A,
        hasUnread: true,
        unreadCount: 5,
        lastMessageAt: futureTs,
        lastViewedAt: 1000,
        lastMessageAuthorId: 'bot-a',
      },
    ]);
    const activeAfter = useRosterStore.getState().agents.find((a) => a.id === 'bot-a')!;
    expect(activeAfter.hasUnread).toBe(false);
    expect(activeAfter.unreadCount).toBe(0);
    expect(classifyAgentGroup(activeAfter)).toBe('read');
  });

  it('keeps app.css Fluid Orb idle animation, opaque context menu, calm scrollbar, and natural streaming height', () => {
    const css = fs.readFileSync(
      path.resolve(__dirname, '../src/styles/app.css'),
      'utf8',
    );
    expect(css).toMatch(/\.rok-living-breathe-idle\s*\{[^}]*animation:\s*rok-orb-breathe-idle/s);
    expect(css).toMatch(/\.rok-menu-opaque\s*\{[^}]*backdrop-filter:\s*none/s);
    expect(css).toMatch(/\.rok-transcript-scroller\s*\{[^}]*overflow-anchor:\s*none/s);
    expect(css).toMatch(/\.rok-scrolling\s*\{[^}]*scrollbar-color:/s);
  });
});
