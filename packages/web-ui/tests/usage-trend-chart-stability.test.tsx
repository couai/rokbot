import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  StageWaterfallChart,
  UsageStackedTrendChart,
  type StageWaterfallItem,
  type UsageBucketLike,
} from '@/components/usage/UsageCharts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SAMPLE_BUCKETS: UsageBucketLike[] = [
  {
    start: '2026-12-28T00:00:00Z',
    input: 0,
    output: 0,
    cached: 0,
    reasoning: 0,
    total: 0,
    requests: 0,
  },
  {
    start: '2026-12-28T01:00:00Z',
    input: 120_000,
    output: 45_678,
    cached: 98_765,
    reasoning: 12_345,
    total: 165_678,
    requests: 14,
  },
  {
    start: '2026-12-28T02:00:00Z',
    input: 3_000,
    output: 500,
    cached: 1_000,
    reasoning: 0,
    total: 3_500,
    requests: 2,
  },
  {
    start: '2026-12-28T03:00:00Z',
    input: 500,
    output: 100,
    cached: 0,
    reasoning: 0,
    total: 600,
    requests: 1,
  },
];

describe('UsageStackedTrendChart hover/scrub stability', () => {
  it('renders a fixed-height non-wrapping readout slot on mount while keeping tooltip unmounted until hover', () => {
    render(
      <UsageStackedTrendChart
        buckets={SAMPLE_BUCKETS}
        unit="hour"
        mode="type"
        onModeChange={() => {}}
        lang="zh"
      />,
    );

    const slot = screen.getByTestId('usage-scrub-tooltip-slot');
    expect(slot).toBeInTheDocument();
    expect(slot.className).toContain('h-12');
    expect(slot.className).toContain('shrink-0');
    expect(slot.className).toContain('overflow-hidden');
    expect(screen.queryByTestId('usage-scrub-tooltip')).not.toBeInTheDocument();
    expect(slot).toHaveTextContent('悬停或拖动下方柱状图查看各时段明细');
  });

  it('keeps the exact same readout slot DOM node and avoids flex-wrap when scrubbing across 0-token and high-token reasoning buckets', () => {
    render(
      <UsageStackedTrendChart
        buckets={SAMPLE_BUCKETS}
        unit="hour"
        mode="type"
        onModeChange={() => {}}
        lang="zh"
      />,
    );

    const svg = screen.getByTestId('usage-svg-chart');
    const slotBefore = screen.getByTestId('usage-scrub-tooltip-slot');

    // Hover 0 tok bucket
    fireEvent.pointerEnter(screen.getByTestId('usage-bar-0').closest('[data-bar-index]')!);
    expect(screen.getByTestId('usage-scrub-tooltip-slot')).toBe(slotBefore);
    const tipZero = screen.getByTestId('usage-scrub-tooltip');
    expect(tipZero).toHaveTextContent('2026-12-28 00:00');
    expect(tipZero).toHaveTextContent('0 tok');
    expect(tipZero.innerHTML).not.toContain('flex-wrap');
    expect(tipZero.querySelector('.whitespace-nowrap')).toBeTruthy();
    expect(tipZero.querySelector('.truncate')).toBeTruthy();

    // Hover large bucket with reasoning > 0
    fireEvent.pointerEnter(screen.getByTestId('usage-bar-1').closest('[data-bar-index]')!);
    expect(screen.getByTestId('usage-scrub-tooltip-slot')).toBe(slotBefore);
    const tipHigh = screen.getByTestId('usage-scrub-tooltip');
    expect(tipHigh).toHaveTextContent('2026-12-28 01:00');
    expect(tipHigh).toHaveTextContent('165,678 tok');
    expect(tipHigh).toHaveTextContent('推 12,345');
    expect(tipHigh.innerHTML).not.toContain('flex-wrap');
    const detailLine = tipHigh.querySelector('[title*="推 12,345"]');
    expect(detailLine?.className).toContain('truncate');
    expect(detailLine?.className).toContain('whitespace-nowrap');

    // Back to 0 tok bucket
    fireEvent.pointerEnter(screen.getByTestId('usage-bar-0').closest('[data-bar-index]')!);
    expect(screen.getByTestId('usage-scrub-tooltip-slot')).toBe(slotBefore);
    expect(screen.getByTestId('usage-scrub-tooltip')).toHaveTextContent('0 tok');

    // Leave SVG -> tooltip unmounts, slot stays mounted with idle hint
    fireEvent.pointerLeave(svg);
    expect(screen.getByTestId('usage-scrub-tooltip-slot')).toBe(slotBefore);
    expect(screen.queryByTestId('usage-scrub-tooltip')).not.toBeInTheDocument();
    expect(slotBefore).toHaveTextContent('悬停或拖动下方柱状图查看各时段明细');
  });

  it('accounts for SVG xMidYMid meet letterboxing when resolving column index from pointerMove', () => {
    render(
      <UsageStackedTrendChart
        buckets={SAMPLE_BUCKETS}
        unit="hour"
        mode="type"
        onModeChange={() => {}}
        lang="zh"
      />,
    );

    const svg = screen.getByTestId('usage-svg-chart');
    // For non-compact 4 buckets: colW = 28, svgW = max(280, 4*28) = 280, svgH = 10 + 112 + 22 = 144.
    // With rect 600x144: scale = 1, renderedW = 280, offsetX = (600 - 280) / 2 = 160.
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 600,
      bottom: 144,
      width: 600,
      height: 144,
      toJSON: () => ({}),
    });

    // clientX = 160 + 28 * 2 + 10 = 226 -> svgX = 66 -> bucket index 2.
    // (A naive linear width formula floor(226 / 600 * 4) would return 1 instead of 2.)
    const moveEvent = new MouseEvent('pointermove', { bubbles: true, clientX: 226 });
    Object.defineProperty(moveEvent, 'pointerType', { value: 'mouse' });
    fireEvent(svg, moveEvent);
    const tip = screen.getByTestId('usage-scrub-tooltip');
    expect(tip).toHaveTextContent('2026-12-28 02:00');
    expect(tip).toHaveTextContent('3,500 tok');
  });

  it('renders StageWaterfallChart distinguishing write-only cache from read-reported hit rate without showing 0%', () => {
    const items: StageWaterfallItem[] = [
      {
        id: 'step-write-only',
        scenario: 'chat',
        model: 'claude-sonnet',
        tokens: {
          cacheRead: null,
          cacheWrite: 1200,
          cacheReadReported: false,
          cacheWriteReported: true,
          cacheHitRate: null,
        },
        stagesMs: {
          promptAssemblyMs: 10,
          firstEventMs: 80,
          firstVisibleTextMs: 90,
          ttftMs: 90,
          reasoningMs: null,
          generationMs: 120,
          toolExecutionMs: null,
          totalDurationMs: 210,
        },
      },
      {
        id: 'step-read-hit',
        scenario: 'chat',
        model: 'claude-sonnet',
        tokens: {
          cacheRead: 750,
          cacheWrite: 0,
          cacheReadReported: true,
          cacheWriteReported: true,
          cacheHitRate: 0.75,
        },
        stagesMs: {
          promptAssemblyMs: 8,
          firstEventMs: 40,
          firstVisibleTextMs: 45,
          ttftMs: 45,
          reasoningMs: null,
          generationMs: 80,
          toolExecutionMs: null,
          totalDurationMs: 125,
        },
      },
    ];

    render(<StageWaterfallChart items={items} lang="zh" />);
    const chart = screen.getByTestId('diagnostics-waterfall-chart');
    expect(chart).toHaveTextContent('R:— · W:1200');
    expect(chart).toHaveTextContent('R:75%');
    expect(chart).not.toHaveTextContent('R:0%');
  });
});
