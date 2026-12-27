import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary } from '@rokbot/protocol';
import { BotDetailPanel } from '@/components/detail/BotDetailPanel';
import { UsageSettingsPanel } from '@/components/settings/SettingsPanelsA';
import { formatKindLabel } from '@/lib/usage-palette';
import { api } from '@/transport/api-client';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

function makeAgent(id: string, name: string): AgentSummary {
  return {
    id,
    name,
    role: 'assistant',
    isGroup: false,
    isRunning: false,
    isComposingMessage: false,
    hasUnread: false,
    unreadCount: 0,
    lastActivityAtMs: Date.now(),
  } as unknown as AgentSummary;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('BotDetailPanel multi-context inspector & legacy slimming', () => {
  it('renders legacy tool slim card and worker context rows and dispatches slim/compact/reset APIs', async () => {
    const bot = makeAgent('bot-ctx-1', 'Monitor Bot');
    useSessionStore.setState({ lang: 'zh' });
    useRosterStore.setState({ agents: [bot], selectedAgentId: bot.id });
    useUiStore.setState({ rightPanelOpen: true, rightPanelTab: 'detail' });

    vi.spyOn(api, 'getModelConfig').mockResolvedValue({
      providers: [],
      profiles: [],
      defaultRoute: { profileId: 'default', effort: 'default', fallbacks: [] },
      botRoutes: {},
    } as never);
    vi.spyOn(api, 'setAgentAvatarStyle').mockResolvedValue({ ...bot, avatarStyle: 'orb' } as never);
    vi.spyOn(api, 'getForeverBoxStatus').mockResolvedValue({ mode: 'none', state: 'disabled' } as never);
    vi.spyOn(api, 'getContextDetail').mockResolvedValue({
      agentId: bot.id,
      usedTokens: 42_000,
      contextWindowTokens: 128_000,
      remainingTokens: 86_000,
      breakdown: { system: 4_000, conversation: 8_000, toolResults: 30_000 },
      compaction: {
        lastCompactedAtMs: null,
        entryCount: 120,
        thresholdTokens: 96_000,
        workerPolicy: {
          resumeThresholdPercent: 70,
          stepThresholdPercent: 78,
          idleCompactionEnabled: true,
          overflowRetryEnabled: true,
        },
      },
      aggregate: {
        mainUsagePercent: 33,
        mainHealth: 'ok',
        workerCount: 1,
        activeWorkerCount: 0,
        stickyWorkerCount: 1,
        maxWorkerUsagePercent: 79,
        maxUsagePercent: 79,
        totalUsedTokens: 60_000,
        overallHealth: 'warn',
        highestWorkerId: 'sub-sticky-1',
      },
      legacyToolBloat: {
        toolEntries: 48,
        totalEntries: 120,
        toolTokens: 30_000,
        conversationTokens: 8_000,
        toolSharePercent: 79,
        recommendSlim: true,
      },
      stickyWorkerId: 'sub-sticky-1',
      selectedWorkerId: 'sub-sticky-1',
      workerItems: [
        { id: 'w-item-1', category: 'conversation', label: 'user', tokens: 1200, preview: 'Benchmark details' },
      ],
      workers: [
        {
          subagentId: 'sub-sticky-1',
          subagentType: 'generalPurpose',
          status: 'done',
          isSticky: true,
          model: 'codex/gpt-6.3-astra',
          usedTokens: 18_000,
          contextWindowTokens: 200_000,
          remainingTokens: 182_000,
          usagePercent: 79,
          health: 'warn',
          source: 'live',
          inFlight: false,
          stepsCompleted: 5,
          messageCount: 14,
          promptPreview: 'Benchmark TTS latency across routes',
          promptCache: { cacheReadTokens: 14_000, cacheWriteTokens: 0, hitRatio: 0.78 },
          breakdown: { system: 2_000, conversation: 16_000 },
          usageTotals: { requests: 3, inputTokens: 15_000, outputTokens: 3_000, cachedTokens: 11_000, totalTokens: 18_000, costUsd: 0.042 },
          startedAtMs: Date.now() - 60_000,
          endedAtMs: Date.now() - 10_000,
          updatedAtMs: Date.now() - 10_000,
        },
      ],
    });

    const slimSpy = vi.spyOn(api, 'slimContext').mockResolvedValue({ ok: true, slimmed: true, savedTokens: 24_000 });
    const compactSpy = vi.spyOn(api, 'compactContext').mockResolvedValue({ ok: true });
    const cmpWorkerSpy = vi.spyOn(api, 'compactWorkerContext').mockResolvedValue({ ok: true, compacted: true });
    const resetWorkerSpy = vi.spyOn(api, 'resetWorkerContext').mockResolvedValue({ ok: true, resetSubagentId: 'sub-sticky-1' });

    render(<BotDetailPanel />);

    // Outer card shows worker badge
    await waitFor(() => expect(screen.getByTestId('detail-context-worker-badge')).toBeInTheDocument());
    expect(screen.getByTestId('detail-context-worker-badge').textContent).toContain('+1 子线程');
    expect(screen.getByTestId('detail-context-worker-badge').textContent).toContain('79%');

    await userEvent.click(screen.getByTestId('detail-nav-context'));
    await waitFor(() => expect(screen.getByTestId('detail-context-slim-card')).toBeInTheDocument());
    expect(screen.getByTestId('context-aggregate-bar')).toBeInTheDocument();
    expect(screen.getByTestId('context-worker-policy')).toBeInTheDocument();
    expect(screen.getByTestId('detail-context-slim-card').textContent).toContain('48');
    expect(screen.getByTestId('detail-context-slim-card').textContent).toContain('79%');

    // Thread switcher switches to worker and displays workerItems
    await userEvent.click(screen.getByTestId('context-thread-tab-sub-sticky-1'));
    await waitFor(() => expect(api.getContextDetail).toHaveBeenCalledWith(bot.id, true, 'sub-sticky-1'));
    await waitFor(() => expect(screen.getByTestId('context-worker-items-card')).toBeInTheDocument());

    // Scoped compaction menu
    await userEvent.click(screen.getByTestId('compact-scope-menu-btn'));
    await userEvent.click(screen.getByTestId('compact-scope-workers'));
    await waitFor(() => expect(compactSpy).toHaveBeenCalledWith(bot.id, true, 'workers', undefined));

    // Switch back to main to verify slim card button
    await userEvent.click(screen.getByTestId('context-thread-tab-main'));
    await waitFor(() => expect(screen.getByTestId('detail-context-slim-btn')).toBeInTheDocument());

    expect(screen.getByTestId('detail-worker-contexts-card')).toBeInTheDocument();
    expect(screen.getByTestId('worker-sticky-badge-sub-sticky-1')).toHaveTextContent('Sticky');
    expect(screen.getByTestId('worker-context-row-sub-sticky-1').textContent).toContain('codex/gpt-6.3-astra');
    expect(screen.getByTestId('worker-context-row-sub-sticky-1').textContent).toContain('cache 78%');

    await userEvent.click(screen.getByTestId('detail-context-slim-btn'));
    await waitFor(() => expect(slimSpy).toHaveBeenCalledWith(bot.id));

    await userEvent.click(screen.getByTestId('worker-compact-btn-sub-sticky-1'));
    await waitFor(() => expect(cmpWorkerSpy).toHaveBeenCalledWith(bot.id, 'sub-sticky-1'));

    await userEvent.click(screen.getByTestId('worker-reset-btn-sub-sticky-1'));
    await waitFor(() => expect(resetWorkerSpy).toHaveBeenCalledWith(bot.id, 'sub-sticky-1'));
  });

  it('formats unified and new architecture usage scene labels in ZH and EN', () => {
    expect(formatKindLabel('chat', 'zh')).toBe('主线程对话');
    expect(formatKindLabel('chat', 'en')).toBe('Main Chat');
    expect(formatKindLabel('summary', 'zh')).toBe('压缩摘要');
    expect(formatKindLabel('compaction', 'en')).toBe('Compaction');
    expect(formatKindLabel('subagent', 'zh')).toBe('工作子线程');
    expect(formatKindLabel('subagent', 'en')).toBe('Worker');
    expect(formatKindLabel('decision', 'zh')).toBe('智能决策');
    expect(formatKindLabel('classifier', 'en')).toBe('Decision');
    expect(formatKindLabel('sidecar', 'zh')).toBe('旁路快回复');
    expect(formatKindLabel('sidecar', 'en')).toBe('Quick Sidecar');
    expect(formatKindLabel('review', 'zh')).toBe('自动审查');
  });

  it('renders roleBreakdown cards in UsageSettingsPanel and toggles role filter', async () => {
    useSessionStore.setState({ lang: 'zh' });
    const usageSpy = vi.spyOn(api, 'getUsageReport').mockResolvedValue({
      version: 2,
      timeZone: 'UTC',
      generatedAt: new Date().toISOString(),
      today: '2026-12-28',
      range: { id: 'today', from: '2026-12-28', to: '2026-12-28', days: 1, unit: 'hour' },
      previous: null,
      filters: {},
      priced: false,
      currency: 'USD',
      totals: {
        requests: 2,
        input: 3000,
        output: 500,
        cached: 1200,
        cacheWrite: 0,
        reasoning: 0,
        total: 3500,
        failed: 0,
        cancelled: 0,
        statusRecorded: 2,
        durationRecorded: 2,
        ttftRecorded: 0,
        avgDurationMs: 600,
        p50DurationMs: 600,
        p95DurationMs: 900,
        avgTtftMs: null,
        p50TtftMs: null,
        outputTokensPerSec: null,
        totalTokensPerSec: null,
        failureRate: 0,
        cacheHitRate: 0.4,
        cost: null,
        costRecorded: 0,
      },
      previousTotals: null,
      changes: null,
      series: [],
      buckets: [],
      dimensions: { model: [], provider: [], profile: [], kind: [], agent: [], user: [] },
      roleBreakdown: [
        {
          role: 'main',
          labelZh: '前台主线程',
          labelEn: 'Main Thread',
          share: 0.34,
          requests: 1,
          input: 1000,
          output: 200,
          cached: 800,
          cacheWrite: 0,
          reasoning: 0,
          total: 1200,
          failed: 0,
          cancelled: 0,
          statusRecorded: 1,
          durationRecorded: 1,
          ttftRecorded: 0,
          avgDurationMs: 300,
          p50DurationMs: 300,
          p95DurationMs: 300,
          avgTtftMs: null,
          p50TtftMs: null,
          outputTokensPerSec: null,
          totalTokensPerSec: null,
          failureRate: 0,
          cacheHitRate: 0.8,
          cost: null,
          costRecorded: 0,
        },
        {
          role: 'worker',
          labelZh: '工作子线程',
          labelEn: 'Workers',
          share: 0.66,
          requests: 1,
          input: 2000,
          output: 300,
          cached: 400,
          cacheWrite: 0,
          reasoning: 0,
          total: 2300,
          failed: 0,
          cancelled: 0,
          statusRecorded: 1,
          durationRecorded: 1,
          ttftRecorded: 0,
          avgDurationMs: 900,
          p50DurationMs: 900,
          p95DurationMs: 900,
          avgTtftMs: null,
          p50TtftMs: null,
          outputTokensPerSec: null,
          totalTokensPerSec: null,
          failureRate: 0,
          cacheHitRate: 0.2,
          cost: null,
          costRecorded: 0,
        },
      ],
      options: {},
      recorded: { rows: 2, agent: 2, duration: 2, status: 2, profile: 2 },
      requests: {
        total: 1,
        offset: 0,
        limit: 20,
        items: [
          {
            id: 'req-1',
            at: new Date().toISOString(),
            kind: 'subagent',
            role: 'worker',
            subagentId: 'sub-worker-42-xyz',
            model: 'worker-gpt',
            agentId: 'bot-1',
            agent: 'Monitor Bot',
            userId: null,
            user: null,
            profileId: null,
            profile: null,
            providerId: null,
            provider: null,
            effort: null,
            input: 2000,
            output: 300,
            cached: 400,
            cacheWrite: 0,
            reasoning: 0,
            total: 2300,
            durationMs: 900,
            ttftMs: null,
            generationMs: null,
            cacheHitRate: 0.2,
            outputTokensPerSec: null,
            totalTokensPerSec: null,
            status: 'ok',
            error: null,
            cost: null,
            requestId: null,
          },
        ],
      },
    });

    render(<UsageSettingsPanel />);
    await waitFor(() => expect(screen.getByTestId('usage-role-breakdown')).toBeInTheDocument());
    expect(screen.getByTestId('usage-role-card-main').textContent).toContain('80%');
    expect(screen.getByTestId('usage-role-card-worker').textContent).toContain('20%');
    expect(screen.getByTestId('usage-request-subagent-tag')).toHaveTextContent('#sub-work');

    await userEvent.click(screen.getByTestId('usage-role-card-worker'));
    await waitFor(() =>
      expect(usageSpy).toHaveBeenCalledWith(expect.objectContaining({ role: 'worker' })),
    );
  });
});
