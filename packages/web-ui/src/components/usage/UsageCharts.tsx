import React, { useMemo, useRef, useState } from 'react';
import { Activity } from 'lucide-react';
import { bi } from '@/lib/i18n';
import {
  USAGE_COMPOSITION_COLORS,
  contextHealthColor,
  formatBucketTick,
  formatCompactCount,
  formatTokenShort,
  normalizeContextBreakdown,
  resolveContextCategoryStyle,
  usageSeriesColor,
} from '@/lib/usage-palette';

export type UsageTrendMode = 'type' | 'model' | 'requests';

export interface UsageBucketLike {
  start?: string;
  date?: string;
  label?: string;
  input?: number;
  output?: number;
  total?: number;
  cached?: number;
  reasoning?: number;
  requests?: number;
  failed?: number;
  models?: Array<{ model?: string; total?: number; input?: number; output?: number; requests?: number }>;
}

export interface TokenCompositionBarProps {
  input: number;
  output: number;
  cached: number;
  reasoning: number;
  cacheWrite?: number;
  lang: import('@/lib/i18n').Lang;
  compact?: boolean;
}

export const TokenCompositionBar: React.FC<TokenCompositionBarProps> = ({
  input,
  output,
  cached,
  reasoning,
  cacheWrite = 0,
  lang,
  compact = false,
}) => {
  const uncachedInput = Math.max(0, input - Math.min(cached, input));
  const safeCached = Math.max(0, cached);
  const safeReasoning = Math.max(0, Math.min(reasoning, output > 0 ? output : reasoning));
  const nonReasoningOutput = Math.max(0, output - safeReasoning);
  const rawTotal = uncachedInput + safeCached + nonReasoningOutput + safeReasoning;
  const total = Math.max(1, rawTotal);

  const parts = [
    {
      key: 'uncached',
      label: bi('未命中输入', 'Uncached input', lang),
      value: uncachedInput,
      color: USAGE_COMPOSITION_COLORS.uncachedInput,
    },
    {
      key: 'cached',
      label: bi('缓存命中', 'Cache read', lang),
      value: safeCached,
      color: USAGE_COMPOSITION_COLORS.cacheRead,
    },
    {
      key: 'output',
      label: bi('输出', 'Output', lang),
      value: nonReasoningOutput,
      color: USAGE_COMPOSITION_COLORS.output,
    },
    {
      key: 'reasoning',
      label: bi('推理', 'Reasoning', lang),
      value: safeReasoning,
      color: USAGE_COMPOSITION_COLORS.reasoning,
    },
  ];

  return (
    <div
      data-testid="usage-composition-card"
      className={`${compact ? 'p-3.5' : 'p-4'} rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2.5`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] font-semibold text-[var(--rok-text-secondary)]">
          {bi('Token 构成', 'Token Composition', lang)}
        </span>
        <span
          data-testid="usage-composition-total"
          title={`${rawTotal.toLocaleString()} tokens`}
          className="text-[11px] font-mono tabular-nums text-[var(--rok-text-muted)]"
        >
          {formatCompactCount(rawTotal, lang)} tokens
        </span>
      </div>

      <div
        data-testid="usage-composition-bar"
        className="h-3 rounded-full overflow-hidden flex gap-[1.5px] bg-[var(--rok-bg-surface-2)]"
      >
        {parts.map((p) => {
          if (p.value <= 0) return null;
          return (
            <div
              key={p.key}
              data-composition-part={p.key}
              title={`${p.label}: ${p.value.toLocaleString()} (${Math.round((p.value / total) * 100)}%)`}
              className="h-full transition-all duration-300"
              style={{
                width: `${Math.max(1.5, (p.value / total) * 100)}%`,
                backgroundColor: p.color,
              }}
            />
          );
        })}
      </div>

      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 pt-0.5">
        {parts.map((p) => {
          const share = rawTotal > 0 ? Math.round((p.value / total) * 100) : 0;
          return (
            <div key={p.key} className="flex items-center justify-between gap-1.5 min-w-0 text-[11.5px]">
              <span className="inline-flex items-center gap-1.5 min-w-0 text-[var(--rok-text-secondary)]">
                <span
                  className="w-2.5 h-2.5 rounded-[3px] shrink-0"
                  style={{ backgroundColor: p.color }}
                />
                <span className="truncate">{p.label}</span>
              </span>
              <span className="font-mono tabular-nums shrink-0 text-[var(--rok-text-primary)] font-medium">
                {formatCompactCount(p.value, lang)}
                <span className="text-[var(--rok-text-muted)] font-normal ml-1">{share}%</span>
              </span>
            </div>
          );
        })}
      </div>

      {cacheWrite > 0 && (
        <div className="text-[11px] text-[var(--rok-text-muted)] pt-0.5">
          {bi(
            `另有缓存写入 ${cacheWrite.toLocaleString()} Token（已计入输入）`,
            `Cache write ${cacheWrite.toLocaleString()} tokens (included in input)`,
            lang,
          )}
        </div>
      )}
    </div>
  );
};

export interface UsageDonutItem {
  key: string;
  label: string;
  value: number;
  color: string;
}

export const UsageDonutChart: React.FC<{
  items: UsageDonutItem[];
  totalLabel: string;
  centerSub?: string;
  onSelect?: (key: string) => void;
}> = ({ items, totalLabel, centerSub, onSelect }) => {
  const total = Math.max(1, items.reduce((acc, it) => acc + Math.max(0, it.value), 0));
  const r = 42;
  const strokeW = 14;
  const circ = 2 * Math.PI * r;
  let offset = 0;

  return (
    <div className="flex items-center gap-4">
      <div className="relative w-28 h-28 shrink-0">
        <svg viewBox="0 0 112 112" className="w-full h-full -rotate-90">
          <circle cx={56} cy={56} r={r} fill="none" stroke="var(--rok-bg-surface-2)" strokeWidth={strokeW} />
          {items.map((it) => {
            const val = Math.max(0, it.value);
            if (val <= 0) return null;
            const len = (val / total) * circ;
            const el = (
              <circle
                key={it.key}
                cx={56}
                cy={56}
                r={r}
                fill="none"
                stroke={it.color}
                strokeWidth={strokeW}
                strokeDasharray={`${Math.max(1, len)} ${circ}`}
                strokeDashoffset={-offset}
                className={onSelect ? 'cursor-pointer transition-opacity hover:opacity-80' : ''}
                onClick={onSelect ? () => onSelect(it.key) : undefined}
              />
            );
            offset += len;
            return el;
          })}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
          <span className="text-[13px] font-bold font-mono tabular-nums text-[var(--rok-text-primary)] leading-tight">
            {totalLabel}
          </span>
          {centerSub && (
            <span className="text-[9.5px] text-[var(--rok-text-muted)] mt-0.5">{centerSub}</span>
          )}
        </div>
      </div>
      <div className="flex-1 min-w-0 space-y-1.5">
        {items.slice(0, 6).map((it) => {
          const pct = Math.round((Math.max(0, it.value) / total) * 100);
          return (
            <button
              key={it.key}
              type="button"
              onClick={onSelect ? () => onSelect(it.key) : undefined}
              className="w-full flex items-center justify-between gap-2 text-[11.5px] text-left hover:opacity-80 cursor-pointer"
            >
              <span className="inline-flex items-center gap-1.5 min-w-0">
                <span className="w-2.5 h-2.5 rounded-[3px] shrink-0" style={{ backgroundColor: it.color }} />
                <span className="truncate text-[var(--rok-text-secondary)]">{it.label}</span>
              </span>
              <span className="font-mono tabular-nums text-[var(--rok-text-primary)] shrink-0">
                {pct}%
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
};

export interface UsageStackedTrendChartProps {
  buckets: UsageBucketLike[];
  unit?: string;
  series?: string[];
  mode: UsageTrendMode;
  onModeChange: (mode: UsageTrendMode) => void;
  lang: import('@/lib/i18n').Lang;
  compact?: boolean;
  chartTestId?: string;
  tooltipTestId?: string;
  barTestIdPrefix?: string;
}

export const UsageStackedTrendChart: React.FC<UsageStackedTrendChartProps> = ({
  buckets,
  unit,
  series = [],
  mode,
  onModeChange,
  lang,
  compact = false,
  chartTestId = 'usage-svg-chart',
  tooltipTestId = 'usage-scrub-tooltip',
  barTestIdPrefix = 'usage-bar-',
}) => {
  const [activeBarIdx, setActiveBarIdx] = useState<number | null>(null);
  const [scrubbing, setScrubbing] = useState(false);
  const svgRef = useRef<SVGSVGElement>(null);

  const visibleBuckets = useMemo(
    () => (compact && buckets.length > 24 ? buckets.slice(-24) : buckets),
    [buckets, compact],
  );

  const seriesIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    series.forEach((m, idx) => map.set(m, idx + 1));
    return map;
  }, [series]);

  const maxVal = useMemo(() => {
    if (visibleBuckets.length === 0) return 1;
    let m = 0;
    for (const b of visibleBuckets) {
      const val =
        mode === 'requests'
          ? Number(b.requests ?? 0)
          : Number(b.total ?? Number(b.input ?? 0) + Number(b.output ?? 0));
      if (val > m) m = val;
    }
    return Math.max(1, m);
  }, [visibleBuckets, mode]);

  const colW = compact ? 22 : 28;
  const barW = compact ? 14 : 18;
  const plotTop = 10;
  const plotH = compact ? 86 : 112;
  const svgW = Math.max(compact ? 220 : 280, visibleBuckets.length * colW);
  const svgH = plotTop + plotH + 22;

  const resolveBarIndexFromPointer = (clientX: number, target?: EventTarget | null): number | null => {
    if (visibleBuckets.length === 0) return null;
    if (target instanceof Element) {
      const barAttr = target.closest('[data-bar-index]')?.getAttribute('data-bar-index');
      if (barAttr !== null && barAttr !== undefined) {
        const parsed = Number(barAttr);
        if (Number.isInteger(parsed) && parsed >= 0 && parsed < visibleBuckets.length) {
          return parsed;
        }
      }
    }
    if (!Number.isFinite(clientX)) return null;
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return null;
    if (rect.height > 0) {
      const scale = Math.min(rect.width / svgW, rect.height / svgH);
      if (scale > 0) {
        const renderedW = svgW * scale;
        const offsetX = (rect.width - renderedW) / 2;
        const svgX = (clientX - rect.left - offsetX) / scale;
        const idx = Math.floor(svgX / colW);
        return Math.max(0, Math.min(visibleBuckets.length - 1, idx));
      }
    }
    const relX = Math.max(0, Math.min(rect.width - 1, clientX - rect.left));
    const idx = Math.floor((relX / rect.width) * visibleBuckets.length);
    return Math.max(0, Math.min(visibleBuckets.length - 1, idx));
  };

  const activeBucket =
    activeBarIdx !== null && activeBarIdx >= 0 && activeBarIdx < visibleBuckets.length
      ? visibleBuckets[activeBarIdx]!
      : null;

  const activeBucketLabel = activeBucket
    ? (() => {
        const raw = activeBucket.start ?? activeBucket.date ?? activeBucket.label ?? '';
        if (unit === 'month') return raw.slice(0, 7);
        if (unit === 'hour' || raw.includes('T')) return `${raw.slice(0, 10)} ${formatBucketTick(raw, unit)}`;
        return raw.slice(0, 10);
      })()
    : '';
  const activeBucketPrimaryText = activeBucket
    ? mode === 'requests'
      ? `${Number(activeBucket.requests ?? 0).toLocaleString()} ${bi('次', 'reqs', lang)}`
      : `${Number(activeBucket.total ?? Number(activeBucket.input ?? 0) + Number(activeBucket.output ?? 0)).toLocaleString()} tok`
    : '';
  const activeBucketDetailText = activeBucket
    ? [
        `${bi('入', 'In', lang)} ${Number(activeBucket.input ?? 0).toLocaleString()}`,
        `${bi('缓', 'Cache', lang)} ${Number(activeBucket.cached ?? 0).toLocaleString()}`,
        `${bi('出', 'Out', lang)} ${Number(activeBucket.output ?? 0).toLocaleString()}`,
        ...(Number(activeBucket.reasoning ?? 0) > 0
          ? [`${bi('推', 'Reason', lang)} ${Number(activeBucket.reasoning ?? 0).toLocaleString()}`]
          : []),
      ].join(' · ')
    : '';

  const labelStep =
    visibleBuckets.length > 16 ? 4 : visibleBuckets.length > 10 ? 2 : 1;

  const legendItems = useMemo(() => {
    if (mode === 'type') {
      return [
        { label: bi('缓存命中', 'Cache read', lang), color: USAGE_COMPOSITION_COLORS.cacheRead },
        { label: bi('未命中输入', 'Uncached input', lang), color: USAGE_COMPOSITION_COLORS.uncachedInput },
        { label: bi('输出', 'Output', lang), color: USAGE_COMPOSITION_COLORS.output },
      ];
    }
    if (mode === 'requests') {
      return [
        { label: bi('成功', 'Succeeded', lang), color: USAGE_COMPOSITION_COLORS.uncachedInput },
        { label: bi('失败', 'Failed', lang), color: USAGE_COMPOSITION_COLORS.failed },
      ];
    }
    const items = series.slice(0, 6).map((m, idx) => ({
      label: m,
      color: usageSeriesColor(idx + 1),
    }));
    if (items.length === 0) {
      items.push({ label: bi('全部模型', 'All models', lang), color: usageSeriesColor(1) });
    }
    return items;
  }, [mode, series, lang]);

  return (
    <div
      className={`${compact ? 'p-3.5' : 'p-4'} rounded-[16px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] space-y-2.5`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--rok-text-secondary)]">
          <Activity className="w-3.5 h-3.5 text-[#2A78D6]" />
          <span>
            {bi('趋势', 'Trend', lang)}
            {unit === 'hour'
              ? bi(' · 每小时', ' · Hourly', lang)
              : unit === 'month'
                ? bi(' · 每月', ' · Monthly', lang)
                : bi(' · 每天', ' · Daily', lang)}
          </span>
        </div>

        <div className="inline-flex p-0.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] gap-0.5">
          {(
            [
              { id: 'type', zh: '按类型', en: 'Type' },
              { id: 'model', zh: '按模型', en: 'Model' },
              { id: 'requests', zh: '请求数', en: 'Reqs' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              data-testid={`usage-trend-mode-${tab.id}`}
              onClick={() => {
                onModeChange(tab.id);
                setActiveBarIdx(null);
              }}
              className={`h-6 px-2 rounded-[8px] text-[10.5px] font-semibold cursor-pointer transition ${
                mode === tab.id
                  ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                  : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
              }`}
            >
              {bi(tab.zh, tab.en, lang)}
            </button>
          ))}
        </div>
      </div>

      {visibleBuckets.length === 0 ? (
        <div className="py-7 text-center text-[12px] text-[var(--rok-text-muted)]">
          {bi('暂无趋势数据', 'No trend data yet', lang)}
        </div>
      ) : (
        <>
          <div
            data-testid={`${tooltipTestId}-slot`}
            className={`h-12 shrink-0 overflow-hidden px-2.5 rounded-[10px] border text-[11px] font-mono tabular-nums flex flex-col justify-center gap-0.5 transition-colors ${
              activeBucket
                ? 'bg-[var(--rok-bg-surface-2)] border-[var(--rok-border-subtle)]'
                : 'bg-[var(--rok-bg-surface-2)]/55 border-[var(--rok-border-subtle)]/75'
            }`}
          >
            {activeBucket ? (
              <div
                data-testid={tooltipTestId}
                className="min-w-0 flex flex-col justify-center gap-0.5"
              >
                <div className="flex items-center justify-between gap-2 h-[18px] leading-[18px] min-w-0">
                  <span className="font-semibold text-[var(--rok-text-primary)] truncate">
                    {activeBucketLabel}
                  </span>
                  <span className="text-[var(--rok-text-primary)] font-bold shrink-0 whitespace-nowrap">
                    {activeBucketPrimaryText}
                  </span>
                </div>
                <div
                  title={activeBucketDetailText}
                  className="h-[18px] leading-[18px] text-[var(--rok-text-muted)] truncate whitespace-nowrap"
                >
                  {activeBucketDetailText}
                </div>
              </div>
            ) : (
              <div className="h-[18px] leading-[18px] font-sans text-[11px] text-[var(--rok-text-muted)] truncate select-none">
                {bi('悬停或拖动下方柱状图查看各时段明细', 'Hover or drag bars below for bucket details', lang)}
              </div>
            )}
          </div>

          <svg
            ref={svgRef}
            data-testid={chartTestId}
            viewBox={`0 0 ${svgW} ${svgH}`}
            className={`w-full ${compact ? 'h-28' : 'h-36'} touch-none select-none cursor-crosshair`}
          onPointerDown={(e) => {
            setScrubbing(true);
            const idx = resolveBarIndexFromPointer(e.clientX, e.target);
            if (idx !== null) setActiveBarIdx(idx);
          }}
          onPointerMove={(e) => {
            const idx = resolveBarIndexFromPointer(e.clientX, e.target);
            if (idx !== null && (scrubbing || e.pointerType === 'mouse')) {
              setActiveBarIdx(idx);
            }
          }}
          onPointerUp={() => setScrubbing(false)}
          onPointerCancel={() => setScrubbing(false)}
          onPointerLeave={() => {
            setScrubbing(false);
            setActiveBarIdx(null);
          }}
        >
          {/* Subtle horizontal guide lines */}
          {[0, 0.5, 1].map((frac) => {
            const y = Math.round(plotTop + plotH * (1 - frac)) + 0.5;
            return (
              <line
                key={frac}
                x1={0}
                y1={y}
                x2={svgW}
                y2={y}
                stroke="var(--rok-border-subtle)"
                strokeWidth="1"
              />
            );
          })}

          {visibleBuckets.map((pt, i) => {
            const x = i * colW + (colW - barW) / 2;
            const isActive = activeBarIdx === i;
            const tickRaw = pt.start ?? pt.date ?? pt.label ?? '';
            const tickText = formatBucketTick(tickRaw, unit);
            const showLabel = i % labelStep === 0 || i === visibleBuckets.length - 1;

            const segments: Array<{ value: number; color: string }> = [];
            if (mode === 'requests') {
              const req = Number(pt.requests ?? 0);
              const failed = Math.min(req, Number(pt.failed ?? 0));
              const ok = Math.max(0, req - failed);
              if (ok > 0) segments.push({ value: ok, color: USAGE_COMPOSITION_COLORS.uncachedInput });
              if (failed > 0) segments.push({ value: failed, color: USAGE_COMPOSITION_COLORS.failed });
            } else if (mode === 'type') {
              const cached = Math.max(0, Number(pt.cached ?? 0));
              const uncached = Math.max(0, Number(pt.input ?? 0) - cached);
              const out = Math.max(0, Number(pt.output ?? 0));
              if (cached > 0) segments.push({ value: cached, color: USAGE_COMPOSITION_COLORS.cacheRead });
              if (uncached > 0) segments.push({ value: uncached, color: USAGE_COMPOSITION_COLORS.uncachedInput });
              if (out > 0) segments.push({ value: out, color: USAGE_COMPOSITION_COLORS.output });
              if (segments.length === 0 && Number(pt.total ?? 0) > 0) {
                segments.push({ value: Number(pt.total ?? 0), color: USAGE_COMPOSITION_COLORS.uncachedInput });
              }
            } else {
              const models = pt.models ?? [];
              if (models.length > 0) {
                for (const m of models) {
                  const v = Number(m.total ?? Number(m.input ?? 0) + Number(m.output ?? 0));
                  if (v <= 0) continue;
                  const sIdx = seriesIndexMap.get(m.model ?? '') ?? 0;
                  segments.push({ value: v, color: usageSeriesColor(sIdx) });
                }
              } else {
                const v = Number(pt.total ?? Number(pt.input ?? 0) + Number(pt.output ?? 0));
                if (v > 0) segments.push({ value: v, color: usageSeriesColor(1) });
              }
            }

            const totalVal = segments.reduce((acc, s) => acc + s.value, 0);
            const baselineY = plotTop + plotH;
            let cursorY = baselineY;
            const totalBarPx = totalVal > 0 ? Math.max(4, (totalVal / maxVal) * plotH) : 0;

            return (
              <g
                key={`${tickRaw}-${i}`}
                data-bar-index={i}
                onMouseEnter={() => setActiveBarIdx(i)}
                onPointerEnter={() => setActiveBarIdx(i)}
              >
                {isActive && (
                  <rect
                    x={i * colW + 1}
                    y={plotTop - 2}
                    width={colW - 2}
                    height={plotH + 4}
                    rx={4}
                    fill="var(--rok-bg-surface-2)"
                    opacity={0.7}
                    pointerEvents="none"
                  />
                )}

                {totalVal === 0 ? (
                  <rect
                    data-testid={`${barTestIdPrefix}${i}`}
                    x={x}
                    y={baselineY - 2}
                    width={barW}
                    height={2}
                    rx={1}
                    fill="var(--rok-border)"
                    opacity={0.65}
                  />
                ) : (
                  segments.map((seg, sIdx) => {
                    const segH = Math.max(2, (seg.value / totalVal) * totalBarPx);
                    const y = cursorY - segH;
                    cursorY = y - (sIdx < segments.length - 1 ? 1.5 : 0);
                    const isTop = sIdx === segments.length - 1;
                    return (
                      <rect
                        key={sIdx}
                        data-testid={isTop ? `${barTestIdPrefix}${i}` : undefined}
                        x={x}
                        y={Math.max(plotTop, y)}
                        width={barW}
                        height={Math.max(2, Math.min(segH, baselineY - Math.max(plotTop, y)))}
                        rx={isTop ? 3.5 : 1.5}
                        fill={seg.color}
                        opacity={activeBarIdx === null || isActive ? 1 : 0.42}
                      />
                    );
                  })
                )}

                <rect x={i * colW} y={0} width={colW} height={svgH} fill="transparent" />

                {showLabel && (
                  <text
                    x={x + barW / 2}
                    y={svgH - 6}
                    textAnchor="middle"
                    fontSize={compact ? '7.5' : '8.5'}
                    fill={isActive ? 'var(--rok-text-primary)' : 'var(--rok-text-muted)'}
                    fontWeight={isActive ? '700' : '400'}
                    pointerEvents="none"
                  >
                    {tickText}
                  </text>
                )}
              </g>
            );
          })}
          </svg>
        </>
      )}

      {/* Colorful legend */}
      <div className="flex flex-wrap gap-x-3 gap-y-1 pt-0.5 text-[10.5px] text-[var(--rok-text-muted)]">
        {legendItems.map((it) => (
          <span key={it.label} className="inline-flex items-center gap-1 min-w-0 max-w-[160px]">
            <span
              className="w-2 h-2 rounded-[2.5px] shrink-0"
              style={{ backgroundColor: it.color }}
            />
            <span className="truncate font-mono">{it.label}</span>
          </span>
        ))}
      </div>
    </div>
  );
};

export interface ContextWindowVisualizerProps {
  breakdownEntries: Array<[string, number]>;
  usedTokens: number;
  totalTokens: number;
  thresholdTokens?: number | null;
  mode: 'treemap' | 'grid';
  lang: import('@/lib/i18n').Lang;
}

export const ContextWindowVisualizer: React.FC<ContextWindowVisualizerProps> = ({
  breakdownEntries,
  usedTokens,
  totalTokens,
  thresholdTokens,
  mode,
  lang,
}) => {
  const safeTotal = Math.max(1, totalTokens, usedTokens);
  const remaining = Math.max(0, safeTotal - usedTokens);
  const usedPct = Math.min(100, Math.round((usedTokens / safeTotal) * 100));
  const healthColor = contextHealthColor(usedPct);

  const styledEntries = useMemo(() => {
    const normalized = normalizeContextBreakdown(breakdownEntries);
    return normalized.map(([k, v], idx) => ({
      key: k,
      value: v,
      style: resolveContextCategoryStyle(k, idx),
    }));
  }, [breakdownEntries]);

  // Cap treemap tiles to top 5 so cramped boxes never overflow vertically over the progress bar.
  const treemapEntries = useMemo(() => {
    if (styledEntries.length <= 5) return styledEntries;
    const top = styledEntries.slice(0, 4);
    const otherValue = styledEntries.slice(4).reduce((acc, e) => acc + e.value, 0);
    if (otherValue <= 0) return top;
    return [
      ...top,
      {
        key: 'other',
        value: otherValue,
        style: resolveContextCategoryStyle('other', 4),
      },
    ];
  }, [styledEntries]);

  const breakdownSum = Math.max(1, treemapEntries.reduce((acc, e) => acc + e.value, 0));
  const usedWidthPct =
    usedTokens <= 0 ? 0 : remaining <= 0 ? 100 : Math.max(36, Math.min(82, usedPct));

  // Build 100 grid cells proportionally matching BotContextChartView.java
  const gridCells = useMemo(() => {
    const cells: string[] = [];
    for (const item of styledEntries) {
      const count = Math.max(1, Math.round((item.value / safeTotal) * 100));
      for (let i = 0; i < count && cells.length < 100; i += 1) {
        cells.push(item.style.solid);
      }
    }
    while (cells.length < 100) {
      cells.push('');
    }
    return cells;
  }, [styledEntries, safeTotal]);

  const thPct =
    thresholdTokens && thresholdTokens > 0
      ? Math.min(100, Math.max(2, (thresholdTokens / safeTotal) * 100))
      : null;

  return (
    <div data-testid="context-visualizer" className="space-y-3">
      {mode === 'treemap' ? (
        <div
          data-testid="context-treemap"
          className="h-[164px] w-full flex gap-1.5 overflow-hidden"
        >
          {usedWidthPct > 0 && treemapEntries.length > 0 && (
            <div
              className="flex flex-col gap-1 h-full min-w-0 overflow-hidden"
              style={{ width: `${usedWidthPct}%` }}
            >
              {treemapEntries.map((item) => {
                const shareOfUsed = (item.value / breakdownSum) * 100;
                const tallEnough = shareOfUsed >= 18;
                return (
                  <div
                    key={item.key}
                    data-context-tile={item.key}
                    title={`${bi(item.style.zh, item.style.en, lang)}: ${item.value.toLocaleString()}`}
                    style={{
                      flex: `${Math.max(12, shareOfUsed)} 1 0%`,
                      backgroundColor: item.style.fill,
                      borderColor: item.style.stroke,
                    }}
                    className="min-h-0 rounded-[10px] border-[1.5px] px-2 py-0.5 flex items-center justify-between gap-1 overflow-hidden"
                  >
                    <span
                      className="text-[11px] font-semibold truncate"
                      style={{ color: item.style.stroke }}
                    >
                      {bi(item.style.zh, item.style.en, lang)}
                    </span>
                    {tallEnough && (
                      <span
                        className="text-[10.5px] font-mono font-semibold tabular-nums shrink-0"
                        style={{ color: item.style.stroke }}
                      >
                        {formatTokenShort(item.value)}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {remaining > 0 && (
            <div
              style={{
                flex: 1,
                backgroundImage:
                  'repeating-linear-gradient(-45deg, transparent, transparent 6px, rgba(128,128,128,0.08) 6px, rgba(128,128,128,0.08) 8px)',
              }}
              className="h-full min-w-0 rounded-[10px] border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)]/55 flex flex-col items-center justify-center p-2 text-center"
            >
              <span className="text-[11px] font-semibold text-[var(--rok-text-muted)]">
                {bi('剩余', 'Free', lang)}
              </span>
              <span className="text-[11.5px] font-mono font-semibold tabular-nums text-[var(--rok-text-secondary)] mt-0.5" title={remaining.toLocaleString()}>
                {formatTokenShort(remaining)}
              </span>
            </div>
          )}
        </div>
      ) : (
        <div
          data-testid="context-grid"
          className="grid grid-cols-10 gap-1 p-1 rounded-[12px] bg-[var(--rok-bg-surface-2)]/40"
        >
          {gridCells.map((color, idx) => (
            <div
              key={idx}
              className="aspect-square rounded-[3.5px] transition-colors"
              style={{
                backgroundColor: color || 'var(--rok-bg-surface-2)',
                opacity: color ? 0.92 : 0.7,
              }}
            />
          ))}
        </div>
      )}

      {/* Bottom compaction threshold progress bar */}
      <div className="space-y-1.5 pt-0.5">
        <div className="relative h-2 rounded-full bg-[var(--rok-bg-surface-2)]">
          <div
            data-testid="context-health-bar"
            className="h-full rounded-full transition-all duration-300"
            style={{ width: `${Math.max(usedTokens > 0 ? 2 : 0, usedPct)}%`, backgroundColor: healthColor }}
          />
          {thPct !== null && (
            <div
              style={{ left: `${thPct}%` }}
              className="absolute -top-1 -bottom-1 w-[2.5px] -translate-x-1/2 rounded-full bg-[#E5484D]"
              title={bi(`压缩阈值 ${thresholdTokens?.toLocaleString()}`, `Threshold ${thresholdTokens?.toLocaleString()}`, lang)}
            />
          )}
        </div>
        <div className="flex items-center justify-between text-[10.5px] text-[var(--rok-text-muted)]">
          <span className="font-mono tabular-nums" style={{ color: healthColor }}>
            {usedPct}% {bi('已占用', 'used', lang)}
          </span>
          {thPct !== null && thresholdTokens && (
            <span className="font-mono tabular-nums text-[#E5484D]" title={thresholdTokens.toLocaleString()}>
              {bi('阈值 ', 'Threshold ', lang)}
              {formatTokenShort(thresholdTokens)}
            </span>
          )}
        </div>
      </div>
    </div>
  );
};

export interface StageWaterfallItem {
  id: string;
  scenario: string | null;
  model: string | null;
  prefixStatus?: string | null;
  changedBlocks?: string[];
  tokens?: {
    cacheRead?: number | null;
    cacheWrite?: number | null;
    cacheReadReported?: boolean | null;
    cacheWriteReported?: boolean | null;
    cacheHitRate?: number | null;
  };
  stagesMs: {
    promptAssemblyMs: number | null;
    firstEventMs: number | null;
    firstVisibleTextMs: number | null;
    ttftMs: number | null;
    reasoningMs: number | null;
    generationMs: number | null;
    toolExecutionMs: number | null;
    totalDurationMs: number | null;
  };
}

const WATERFALL_STAGES = [
  { key: 'promptAssemblyMs', zh: '提示组装', en: 'Prompt', color: '#64748B' },
  { key: 'firstEventMs', zh: '首事件', en: 'First', color: '#2563EB' },
  { key: 'reasoningMs', zh: '思考', en: 'Reason', color: '#7C3AED' },
  { key: 'generationMs', zh: '可见生成', en: 'Gen', color: '#10B981' },
  { key: 'toolExecutionMs', zh: '工具执行', en: 'Tools', color: '#EA580C' },
] as const;

export const StageWaterfallChart: React.FC<{
  items: StageWaterfallItem[];
  lang: import('@/lib/i18n').Lang;
}> = ({ items, lang }) => {
  const maxTotal = Math.max(
    1,
    ...items.map((it) => it.stagesMs.totalDurationMs ?? 0),
  );
  const fmtNullMs = (v: number | null) => (v === null ? '—' : `${Math.round(v)}ms`);

  return (
    <div data-testid="diagnostics-waterfall-chart" className="space-y-2.5">
      <div className="flex flex-wrap gap-3 text-[10.5px] text-[var(--rok-text-muted)]">
        {WATERFALL_STAGES.map((st) => (
          <span key={st.key} className="inline-flex items-center gap-1">
            <span className="w-2 h-2 rounded-[2px]" style={{ backgroundColor: st.color }} />
            <span>{bi(st.zh, st.en, lang)}</span>
          </span>
        ))}
      </div>
      {items.length === 0 ? (
        <div className="py-4 text-center text-xs text-[var(--rok-text-muted)]">
          {bi('暂无阶段耗时样本', 'No stage waterfall samples yet', lang)}
        </div>
      ) : (
        <div className="space-y-2">
          {items.slice(0, 12).map((item) => {
            const tot = item.stagesMs.totalDurationMs ?? 0;
            const scaleTotal = Math.max(1, maxTotal);
            const tk = item.tokens;
            const readBadge =
              tk?.cacheReadReported === true && tk.cacheHitRate != null
                ? `R:${Math.round(tk.cacheHitRate * 100)}%`
                : tk?.cacheWriteReported === true && tk.cacheWrite != null
                  ? `R:— · W:${tk.cacheWrite}`
                  : null;
            return (
              <div key={item.id} className="space-y-1 text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono truncate text-[var(--rok-text-primary)]">
                    {item.scenario ?? '—'} · {item.model ?? '—'}
                    {readBadge ? (
                      <span className="ml-1.5 text-[10px] text-[var(--rok-text-muted)]">{readBadge}</span>
                    ) : null}
                  </span>
                  <span className="font-mono tabular-nums text-[var(--rok-text-muted)] shrink-0">
                    First {fmtNullMs(item.stagesMs.firstEventMs)} · Vis {fmtNullMs(item.stagesMs.firstVisibleTextMs)} · Tot {fmtNullMs(item.stagesMs.totalDurationMs)}
                  </span>
                </div>
                <div className="h-2.5 w-full rounded-full bg-[var(--rok-bg-surface-2)] overflow-hidden flex gap-[1px]">
                  {WATERFALL_STAGES.map((st) => {
                    const val = item.stagesMs[st.key];
                    if (val === null || val <= 0) return null;
                    const pct = Math.max(1.5, (val / Math.max(scaleTotal, tot)) * 100);
                    return (
                      <div
                        key={st.key}
                        title={`${bi(st.zh, st.en, lang)}: ${val}ms`}
                        style={{ width: `${pct}%`, backgroundColor: st.color }}
                        className="h-full"
                      />
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export interface DiagnosticsTrendPoint {
  id: string;
  label: string;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  cacheHitRate: number | null;
}

export const DiagnosticsTrendChart: React.FC<{
  points: DiagnosticsTrendPoint[];
  lang: import('@/lib/i18n').Lang;
}> = ({ points, lang }) => {
  const valid = points.slice(-16);
  const maxMs = Math.max(
    1,
    ...valid.map((p) => Math.max(p.ttftP50Ms ?? 0, p.ttftP95Ms ?? 0)),
  );

  if (valid.length === 0) {
    return (
      <div data-testid="diagnostics-trend-chart" className="py-4 text-center text-xs text-[var(--rok-text-muted)]">
        {bi('暂无基准趋势样本', 'No benchmark trend samples yet', lang)}
      </div>
    );
  }

  return (
    <div data-testid="diagnostics-trend-chart" className="space-y-2">
      <div className="flex items-end gap-1.5 h-24 pt-2">
        {valid.map((pt) => {
          const p50 = pt.ttftP50Ms;
          const p95 = pt.ttftP95Ms;
          const h50 = p50 !== null ? Math.max(6, Math.round((p50 / maxMs) * 100)) : 4;
          const h95 = p95 !== null ? Math.max(6, Math.round((p95 / maxMs) * 100)) : 4;
          return (
            <div
              key={pt.id}
              title={`${pt.label} | TTFT P50=${p50 ?? '—'}ms P95=${p95 ?? '—'}ms | Cache=${pt.cacheHitRate !== null ? `${Math.round(pt.cacheHitRate * 100)}%` : '—'}`}
              className="flex-1 min-w-[8px] h-full flex items-end gap-[2px]"
            >
              <div
                className="flex-1 rounded-t-[3px] bg-[#2563EB]"
                style={{ height: `${h50}%`, opacity: p50 === null ? 0.25 : 0.9 }}
              />
              <div
                className="flex-1 rounded-t-[3px] bg-[#7C3AED]"
                style={{ height: `${h95}%`, opacity: p95 === null ? 0.25 : 0.65 }}
              />
            </div>
          );
        })}
      </div>
      <div className="flex items-center justify-between text-[10.5px] text-[var(--rok-text-muted)]">
        <span>{bi('蓝: TTFT P50 · 紫: TTFT P95', 'Blue: TTFT P50 · Purple: TTFT P95', lang)}</span>
        <span className="font-mono">{valid.length} runs</span>
      </div>
    </div>
  );
};
