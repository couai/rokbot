import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeContextBreakdown } from '@/lib/usage-palette';
import { ContextWindowVisualizer } from '@/components/usage/UsageCharts';
import {
  clearBotDetailCache,
  detailCacheKeys,
  fetchWithSwr,
  getBotDetailCacheValue,
  getDetailScrollTop,
  invalidateAgentDetailCache,
  setDetailScrollTop,
} from '@/lib/bot-detail-cache';

describe('Context Window normalization & treemap bounds', () => {
  it('filters remainingTokens/meta keys and merges duplicate semantic categories', () => {
    const normalized = normalizeContextBreakdown([
      ['remainingTokens', 548028],
      ['conversation', 264199],
      ['会话内容', 642],
      ['toolResults', 219514],
      ['tool_results', 100],
      ['工具结果', 50],
      ['system', 9384],
      ['系统提示词', 1000],
      ['tools', 7451],
      ['工具', 200],
      ['totalTokens', 1048576],
    ]);

    expect(normalized.map(([k]) => k)).toEqual([
      'conversation',
      'toolResults',
      'system',
      'tools',
    ]);
    expect(normalized[0]?.[1]).toBe(264841);
    expect(normalized[1]?.[1]).toBe(219664);
    expect(normalized[2]?.[1]).toBe(10384);
    expect(normalized[3]?.[1]).toBe(7651);
  });

  it('caps treemap tiles to 5 and uses overflow-hidden on container', () => {
    const entries: Array<[string, number]> = [
      ['conversation', 260000],
      ['toolResults', 200000],
      ['system', 12000],
      ['tools', 9000],
      ['memory', 4000],
      ['reasoning', 3000],
      ['attachments', 2000],
      ['custom_extra', 1000],
      ['remainingTokens', 500000],
    ];
    render(
      <ContextWindowVisualizer
        breakdownEntries={entries}
        usedTokens={491000}
        totalTokens={1000000}
        thresholdTokens={786000}
        mode="treemap"
        lang="zh"
      />,
    );

    const treemap = screen.getByTestId('context-treemap');
    expect(treemap.className).toContain('overflow-hidden');
    const tiles = treemap.querySelectorAll('[data-context-tile]');
    expect(tiles.length).toBeLessThanOrEqual(5);
    expect(tiles.length).toBe(5);
    expect(treemap.querySelector('[data-context-tile="remainingTokens"]')).toBeNull();
    expect(treemap.querySelector('[data-context-tile="other"]')).not.toBeNull();
  });
});

describe('Bot Detail SWR cache & scroll position store', () => {
  beforeEach(() => {
    clearBotDetailCache();
  });

  it('deduplicates in-flight fetches and reuses fresh cached values', async () => {
    const key = detailCacheKeys.contextDetail('bot-1');
    const fetcher = vi.fn(async () => ({ usedTokens: 1234 }));

    const [a, b] = await Promise.all([
      fetchWithSwr(key, fetcher),
      fetchWithSwr(key, fetcher),
    ]);
    expect(a).toEqual({ usedTokens: 1234 });
    expect(b).toEqual({ usedTokens: 1234 });
    expect(fetcher).toHaveBeenCalledTimes(1);

    const c = await fetchWithSwr(key, fetcher);
    expect(c).toEqual({ usedTokens: 1234 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(getBotDetailCacheValue(key)).toEqual({ usedTokens: 1234 });

    invalidateAgentDetailCache('bot-1');
    expect(getBotDetailCacheValue(key)).toBeUndefined();
  });

  it('saves and restores scrollTop independently per agent and viewKey', () => {
    setDetailScrollTop('bot-1', 'overview', 420);
    setDetailScrollTop('bot-1', 'tab:tools', 180);
    setDetailScrollTop('bot-2', 'overview', 90);

    expect(getDetailScrollTop('bot-1', 'overview')).toBe(420);
    expect(getDetailScrollTop('bot-1', 'tab:tools')).toBe(180);
    expect(getDetailScrollTop('bot-2', 'overview')).toBe(90);
    expect(getDetailScrollTop('bot-1', 'sub:context')).toBe(0);
  });
});
