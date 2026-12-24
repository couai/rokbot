import React from 'react';
import { ArrowDownRight, ArrowUpRight, Briefcase, TrendingUp } from 'lucide-react';

export interface FinanceQuoteData {
  symbol?: string;
  name?: string;
  price?: number | string;
  currency?: string;
  change?: number | string;
  changePercent?: number | string;
  marketCap?: string;
  volume?: string;
  exchange?: string;
  sparkline?: number[];
  history?: number[];
}

export interface FinanceHoldingsData {
  accountName?: string;
  totalValue?: number | string;
  currency?: string;
  dayChange?: number | string;
  dayChangePercent?: number | string;
  holdings?: Array<{
    symbol: string;
    name?: string;
    shares?: number | string;
    value?: number | string;
    changePercent?: number | string;
  }>;
  items?: Array<{
    id?: string;
    label?: string;
    amount?: number | string;
    status?: string;
    date?: string;
  }>;
}

const DONUT_PALETTE = ['#2563EB', '#10B981', '#F59E0B', '#8B5CF6', '#EC4899', '#06B6D4'];

function parseAmount(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.abs(raw) : 0;
  if (typeof raw === 'string') {
    const num = Number(raw.replace(/[^0-9.-]/g, ''));
    return Number.isFinite(num) ? Math.abs(num) : 0;
  }
  return 0;
}

export const PortfolioPriceChart: React.FC<{ values: number[]; positive?: boolean }> = ({
  values,
  positive = true,
}) => {
  if (!Array.isArray(values) || values.length < 2) return null;
  const minV = Math.min(...values);
  const maxV = Math.max(...values);
  const span = maxV - minV || 1;
  const w = 240;
  const h = 44;
  const pts = values.map((v, i) => {
    const x = (i / (values.length - 1)) * w;
    const y = h - ((v - minV) / span) * (h - 8) - 4;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const stroke = positive ? '#10B981' : '#EF4444';
  const last = pts[pts.length - 1]!.split(',');
  return (
    <div data-testid="portfolio-price-chart" className="pt-1">
      <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-11 overflow-visible">
        <polyline fill="none" stroke={stroke} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" points={pts.join(' ')} />
        <circle cx={last[0]} cy={last[1]} r="3" fill={stroke} />
      </svg>
    </div>
  );
};

export const FinanceSpendingDonut: React.FC<{
  slices: Array<{ label: string; value: number }>;
}> = ({ slices }) => {
  const valid = slices.filter((s) => s.value > 0).slice(0, 6);
  const total = valid.reduce((acc, s) => acc + s.value, 0);
  if (valid.length < 2 || total <= 0) return null;
  const r = 18;
  const circ = 2 * Math.PI * r;
  let offset = 0;

  return (
    <div data-testid="finance-spending-donut" className="flex items-center gap-3 pt-1">
      <svg viewBox="0 0 48 48" className="w-12 h-12 shrink-0 -rotate-90">
        {valid.map((s, idx) => {
          const frac = s.value / total;
          const len = frac * circ;
          const seg = (
            <circle
              key={idx}
              cx="24"
              cy="24"
              r={r}
              fill="none"
              stroke={DONUT_PALETTE[idx % DONUT_PALETTE.length]}
              strokeWidth="7"
              strokeDasharray={`${len.toFixed(2)} ${circ.toFixed(2)}`}
              strokeDashoffset={(-offset).toFixed(2)}
            />
          );
          offset += len;
          return seg;
        })}
      </svg>
      <div className="flex-1 min-w-0 grid grid-cols-2 gap-x-2 gap-y-1 text-[11px]">
        {valid.map((s, idx) => {
          const pct = Math.round((s.value / total) * 100);
          return (
            <div key={idx} className="flex items-center gap-1.5 min-w-0">
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: DONUT_PALETTE[idx % DONUT_PALETTE.length] }}
              />
              <span className="truncate text-[var(--rok-text-secondary)]">{s.label}</span>
              <span className="font-mono text-[var(--rok-text-muted)] shrink-0">{pct}%</span>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export const FinanceQuoteCard: React.FC<{
  title?: string;
  subtitle?: string;
  data: FinanceQuoteData;
}> = ({ title, subtitle, data }) => {
  const symbol = data.symbol || title || 'QUOTE';
  const name = data.name || subtitle || '';
  const changeNum = Number(String(data.change ?? data.changePercent ?? '0').replace(/[^0-9.-]/g, ''));
  const isUp = !Number.isNaN(changeNum) && changeNum >= 0;

  return (
    <div
      data-testid="rich-card-finance-quote"
      className="rok-tier-elevated rounded-[18px] p-4 w-full max-w-[360px] text-[var(--rok-text-primary)] space-y-2.5"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-[15px] font-bold tracking-tight">{symbol}</span>
            {data.exchange && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] font-mono">
                {data.exchange}
              </span>
            )}
          </div>
          {name && <div className="text-[12px] text-[var(--rok-text-secondary)] truncate">{name}</div>}
        </div>
        <span
          className={`inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[11.5px] font-semibold tabular-nums ${
            isUp
              ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
              : 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
          }`}
        >
          {isUp ? <ArrowUpRight className="w-3.5 h-3.5" /> : <ArrowDownRight className="w-3.5 h-3.5" />}
          {data.changePercent !== undefined ? `${data.changePercent}` : `${data.change ?? '0'}`}
        </span>
      </div>

      <div className="text-[26px] font-bold tabular-nums tracking-tight">
        {data.currency || '$'}
        {data.price ?? '--'}
      </div>

      {Array.isArray(data.sparkline ?? data.history) && (
        <PortfolioPriceChart values={(data.sparkline ?? data.history)!} positive={isUp} />
      )}

      {(data.marketCap || data.volume) && (
        <div className="grid grid-cols-2 gap-2 pt-2 border-t border-[var(--rok-hairline-ring)] text-[11.5px] text-[var(--rok-text-secondary)]">
          {data.marketCap && (
            <div>
              <span className="text-[var(--rok-text-muted)]">MCap: </span>
              <span className="font-mono font-medium">{data.marketCap}</span>
            </div>
          )}
          {data.volume && (
            <div>
              <span className="text-[var(--rok-text-muted)]">Vol: </span>
              <span className="font-mono font-medium">{data.volume}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export const FinanceHoldingsCard: React.FC<{
  cardType: string;
  title?: string;
  subtitle?: string;
  data: FinanceHoldingsData;
}> = ({ cardType, title, subtitle, data }) => {
  const holdings = Array.isArray(data.holdings) ? data.holdings : [];
  const items = Array.isArray(data.items) ? data.items : [];
  const donutSlices =
    holdings.length >= 2
      ? holdings.map((h) => ({ label: h.symbol, value: parseAmount(h.value) }))
      : items.map((it) => ({ label: it.label || it.status || 'Entry', value: parseAmount(it.amount) }));

  return (
    <div
      data-testid={`rich-card-${cardType}`}
      className="rok-tier-elevated rounded-[18px] p-4 w-full max-w-[400px] text-[var(--rok-text-primary)] space-y-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 rounded-[10px] bg-emerald-500/12 text-emerald-600 dark:text-emerald-300 flex items-center justify-center shrink-0">
            {holdings.length > 0 ? <Briefcase className="w-4 h-4" /> : <TrendingUp className="w-4 h-4" />}
          </div>
          <div className="min-w-0">
            <div className="text-[14px] font-semibold truncate">
              {data.accountName || title || 'Portfolio'}
            </div>
            {subtitle && <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate">{subtitle}</div>}
          </div>
        </div>
        {data.totalValue !== undefined && (
          <div className="text-right shrink-0">
            <div className="text-[15px] font-bold tabular-nums">
              {data.currency || '$'}
              {data.totalValue}
            </div>
            {data.dayChangePercent !== undefined && (
              <div className="text-[11px] font-mono text-emerald-600 dark:text-emerald-400">
                {data.dayChangePercent}
              </div>
            )}
          </div>
        )}
      </div>

      <FinanceSpendingDonut slices={donutSlices} />

      {holdings.length > 0 && (
        <div className="divide-y divide-[var(--rok-hairline-ring)] border-t border-[var(--rok-hairline-ring)] pt-1">
          {holdings.slice(0, 6).map((h, i) => (
            <div key={i} className="py-1.5 flex items-center justify-between gap-2 text-[12.5px]">
              <div className="min-w-0">
                <span className="font-semibold">{h.symbol}</span>
                {h.shares !== undefined && (
                  <span className="text-[11px] text-[var(--rok-text-muted)] ml-1.5">× {h.shares}</span>
                )}
              </div>
              <div className="text-right tabular-nums shrink-0">
                <span className="font-medium">{h.value ?? '--'}</span>
                {h.changePercent !== undefined && (
                  <span className="ml-1.5 text-[11px] text-[var(--rok-text-muted)]">{h.changePercent}</span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {items.length > 0 && (
        <div className="divide-y divide-[var(--rok-hairline-ring)] border-t border-[var(--rok-hairline-ring)] pt-1">
          {items.slice(0, 6).map((it, i) => (
            <div key={it.id ?? i} className="py-1.5 flex items-center justify-between gap-2 text-[12.5px]">
              <div className="min-w-0 truncate">{it.label || it.status || 'Entry'}</div>
              <div className="font-mono font-medium shrink-0">{it.amount ?? it.date ?? ''}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
