import React from 'react';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  Info,
  Lightbulb,
  Loader2,
  Minus,
  ShieldAlert,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react';
import { bi } from '@/lib/i18n';
import { getSafeHttpUrl } from '@/lib/url-safety';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

export type CardTone =
  | 'neutral'
  | 'info'
  | 'tip'
  | 'important'
  | 'success'
  | 'warning'
  | 'danger'
  | 'caution';

export interface CardMetricItem {
  label: string;
  value: string | number;
  delta?: string;
  trend?: 'up' | 'down' | 'flat';
  unit?: string;
}

export interface CardFactItem {
  label: string;
  value: string | number | boolean;
}

export interface CardActionItem {
  label: string;
  url?: string;
  prompt?: string;
  style?: 'primary' | 'secondary' | 'ghost';
}

export type CardBulletItem = string | { label?: string; text: string; icon?: string };

export interface CardStepItem {
  title: string;
  detail?: string;
  status?: 'done' | 'active' | 'pending' | 'warning' | 'error' | 'skipped';
  meta?: string;
  duration?: string;
}

export interface SummaryCardData {
  badge?: string;
  tone?: CardTone;
  headline?: string;
  body?: string;
  metrics?: CardMetricItem[];
  bullets?: CardBulletItem[];
  facts?: CardFactItem[];
  tags?: string[];
  footer?: string;
  actions?: CardActionItem[];
}

export interface ComparisonOption {
  id?: string;
  name: string;
  subtitle?: string;
  badge?: string;
  recommended?: boolean;
  price?: string | number;
  score?: string | number;
  pros?: string[];
  cons?: string[];
  attributes?: Record<string, string | number | boolean>;
}

export interface ComparisonCriteriaRow {
  key: string;
  label: string;
  values: Array<string | number | boolean | null> | Record<string, string | number | boolean | null>;
}

export interface ComparisonCardData {
  options?: ComparisonOption[];
  criteria?: ComparisonCriteriaRow[];
  verdict?: string;
  tags?: string[];
}

export interface StepsCardData {
  progressPct?: number;
  currentStep?: number;
  totalSteps?: number;
  steps?: CardStepItem[];
  footer?: string;
}

export interface CalloutCardData {
  tone?: CardTone;
  badge?: string;
  body?: string;
  facts?: CardFactItem[];
  tags?: string[];
  actionLabel?: string;
  actionUrl?: string;
}

export interface BentoBlockData {
  type?: string;
  title?: string;
  subtitle?: string;
  badge?: string;
  tone?: CardTone;
  content?: string;
  body?: string;
  muted?: boolean;
  ordered?: boolean;
  items?: unknown[];
}

export interface BentoCardData {
  blocks?: BentoBlockData[];
}

interface ToneVisual {
  bg: string;
  border: string;
  accentText: string;
  badgeBg: string;
  bar: string;
  Icon: React.ComponentType<{ className?: string }>;
}

function getToneVisual(tone?: CardTone): ToneVisual {
  switch (tone) {
    case 'tip':
    case 'success':
      return {
        bg: 'bg-emerald-500/[0.07] dark:bg-emerald-400/[0.09]',
        border: 'border-emerald-500/25',
        accentText: 'text-emerald-600 dark:text-emerald-300',
        badgeBg: 'bg-emerald-500/14 text-emerald-700 dark:text-emerald-300',
        bar: 'bg-emerald-500',
        Icon: tone === 'tip' ? Lightbulb : CheckCircle2,
      };
    case 'important':
      return {
        bg: 'bg-purple-500/[0.07] dark:bg-purple-400/[0.10]',
        border: 'border-purple-500/25',
        accentText: 'text-purple-600 dark:text-purple-300',
        badgeBg: 'bg-purple-500/14 text-purple-700 dark:text-purple-300',
        bar: 'bg-purple-500',
        Icon: Sparkles,
      };
    case 'warning':
      return {
        bg: 'bg-amber-500/[0.08] dark:bg-amber-400/[0.10]',
        border: 'border-amber-500/30',
        accentText: 'text-amber-600 dark:text-amber-300',
        badgeBg: 'bg-amber-500/16 text-amber-700 dark:text-amber-300',
        bar: 'bg-amber-500',
        Icon: AlertTriangle,
      };
    case 'danger':
    case 'caution':
      return {
        bg: 'bg-rose-500/[0.08] dark:bg-rose-400/[0.10]',
        border: 'border-rose-500/30',
        accentText: 'text-rose-600 dark:text-rose-300',
        badgeBg: 'bg-rose-500/16 text-rose-700 dark:text-rose-300',
        bar: 'bg-rose-500',
        Icon: ShieldAlert,
      };
    case 'info':
      return {
        bg: 'bg-blue-500/[0.07] dark:bg-blue-400/[0.10]',
        border: 'border-blue-500/25',
        accentText: 'text-blue-600 dark:text-blue-300',
        badgeBg: 'bg-blue-500/14 text-blue-700 dark:text-blue-300',
        bar: 'bg-blue-500',
        Icon: Info,
      };
    default:
      return {
        bg: 'bg-[var(--rok-bg-surface-2)]/65',
        border: 'border-[var(--rok-hairline-ring)]',
        accentText: 'text-[var(--rok-blue-accent)]',
        badgeBg: 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]',
        bar: 'bg-[var(--rok-blue-accent)]',
        Icon: Sparkles,
      };
  }
}

const MetricGrid: React.FC<{ items: CardMetricItem[] }> = ({ items }) => {
  if (!items.length) return null;
  const cols = items.length === 1 ? 'grid-cols-1' : items.length === 2 ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-3';
  return (
    <div className={`grid ${cols} gap-2`}>
      {items.slice(0, 6).map((m, idx) => {
        const trendColor =
          m.trend === 'up'
            ? 'text-emerald-600 dark:text-emerald-400'
            : m.trend === 'down'
              ? 'text-rose-600 dark:text-rose-400'
              : 'text-[var(--rok-text-muted)]';
        return (
          <div
            key={`${m.label}-${idx}`}
            className="rounded-[12px] bg-[var(--rok-bg-surface-2)]/75 border border-[var(--rok-hairline-ring)] px-3 py-2 min-w-0"
          >
            <div className="text-[11px] text-[var(--rok-text-muted)] truncate">{m.label}</div>
            <div className="mt-0.5 flex items-baseline gap-1 min-w-0">
              <span className="text-[16px] font-semibold tracking-tight tabular-nums truncate">
                {String(m.value)}
              </span>
              {m.unit && <span className="text-[11px] text-[var(--rok-text-muted)] shrink-0">{m.unit}</span>}
            </div>
            {(m.delta || m.trend) && (
              <div className={`mt-0.5 inline-flex items-center gap-0.5 text-[11px] font-medium ${trendColor}`}>
                {m.trend === 'up' ? (
                  <ArrowUpRight className="w-3 h-3" />
                ) : m.trend === 'down' ? (
                  <ArrowDownRight className="w-3 h-3" />
                ) : m.trend === 'flat' ? (
                  <Minus className="w-3 h-3" />
                ) : null}
                {m.delta && <span>{m.delta}</span>}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

const FactRows: React.FC<{ items: CardFactItem[] }> = ({ items }) => {
  const lang = useSessionStore((s) => s.lang);
  if (!items.length) return null;
  return (
    <div className="divide-y divide-[var(--rok-hairline-ring)] rounded-[12px] bg-[var(--rok-bg-surface-2)]/45 px-3">
      {items.slice(0, 10).map((f, idx) => (
        <div key={`${f.label}-${idx}`} className="py-1.5 flex items-center justify-between gap-3 text-[12px]">
          <span className="text-[var(--rok-text-muted)] truncate">{f.label}</span>
          <span className="font-medium text-[var(--rok-text-primary)] text-right break-words">
            {typeof f.value === 'boolean' ? (f.value ? bi('是', 'Yes', lang) : bi('否', 'No', lang)) : String(f.value)}
          </span>
        </div>
      ))}
    </div>
  );
};

const BulletList: React.FC<{ items: CardBulletItem[]; ordered?: boolean }> = ({ items, ordered }) => {
  if (!items.length) return null;
  return (
    <div className="space-y-1.5">
      {items.slice(0, 12).map((item, idx) => {
        const label = typeof item === 'object' ? item.label : undefined;
        const text = typeof item === 'string' ? item : item.text;
        return (
          <div key={idx} className="flex items-start gap-2 text-[12.5px] leading-snug text-[var(--rok-text-secondary)]">
            <span className="mt-[2px] text-[11px] font-semibold text-[var(--rok-blue-accent)] shrink-0 tabular-nums">
              {ordered ? `${idx + 1}.` : '•'}
            </span>
            <span className="min-w-0">
              {label && <strong className="text-[var(--rok-text-primary)] font-semibold mr-1">{label}:</strong>}
              {text}
            </span>
          </div>
        );
      })}
    </div>
  );
};

const TagRow: React.FC<{ items: string[] }> = ({ items }) => {
  if (!items.length) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {items.slice(0, 12).map((t, idx) => (
        <span
          key={`${t}-${idx}`}
          className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] border border-[var(--rok-hairline-ring)]"
        >
          {t}
        </span>
      ))}
    </div>
  );
};

const ActionRow: React.FC<{ items: CardActionItem[] }> = ({ items }) => {
  const setPendingComposerQuote = useUiStore((s) => s.setPendingComposerQuote);
  if (!items.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
      {items.slice(0, 4).map((act, idx) => {
        const safeUrl = getSafeHttpUrl(act.url);
        const cls =
          act.style === 'primary'
            ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)] font-semibold'
            : act.style === 'ghost'
              ? 'bg-transparent text-[var(--rok-blue-accent)] hover:bg-[var(--rok-bg-surface-2)] font-medium'
              : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] border border-[var(--rok-hairline-ring)] font-medium';
        if (safeUrl) {
          return (
            <a
              key={`${act.label}-${idx}`}
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={`h-7 px-3 rounded-full text-[11.5px] inline-flex items-center gap-1 transition-opacity hover:opacity-90 ${cls}`}
            >
              <span>{act.label}</span>
              <ArrowUpRight className="w-3 h-3" />
            </a>
          );
        }
        if (act.prompt) {
          return (
            <button
              key={`${act.label}-${idx}`}
              type="button"
              onClick={() => setPendingComposerQuote(act.prompt!)}
              className={`h-7 px-3 rounded-full text-[11.5px] inline-flex items-center gap-1 cursor-pointer transition-opacity hover:opacity-90 ${cls}`}
            >
              <span>{act.label}</span>
              <ArrowRight className="w-3 h-3" />
            </button>
          );
        }
        return null;
      })}
    </div>
  );
};

const StepRows: React.FC<{ items: CardStepItem[] }> = ({ items }) => (
  <div className="space-y-2.5">
    {items.slice(0, 12).map((step, idx) => {
      const isLast = idx === items.length - 1;
      const status = step.status ?? 'pending';
      const icon =
        status === 'done' ? (
          <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
        ) : status === 'active' ? (
          <Loader2 className="w-4 h-4 text-[var(--rok-blue-accent)] animate-spin shrink-0" />
        ) : status === 'warning' ? (
          <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
        ) : status === 'error' ? (
          <XCircle className="w-4 h-4 text-rose-500 shrink-0" />
        ) : status === 'skipped' ? (
          <Minus className="w-4 h-4 text-[var(--rok-text-muted)] shrink-0" />
        ) : (
          <Circle className="w-4 h-4 text-[var(--rok-text-muted)]/60 shrink-0" />
        );
      return (
        <div key={`${step.title}-${idx}`} className="flex gap-2.5">
          <div className="flex flex-col items-center">
            <div className="mt-0.5">{icon}</div>
            {!isLast && <div className="w-[1.5px] flex-1 min-h-[14px] bg-[var(--rok-hairline-ring)] my-1" />}
          </div>
          <div className="min-w-0 flex-1 pb-0.5">
            <div className="flex items-start justify-between gap-2">
              <div
                className={`text-[13px] font-medium leading-snug ${
                  status === 'skipped' ? 'line-through text-[var(--rok-text-muted)]' : 'text-[var(--rok-text-primary)]'
                }`}
              >
                {step.title}
              </div>
              {(step.duration || step.meta) && (
                <span className="inline-flex items-center gap-0.5 text-[10.5px] px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] shrink-0">
                  {step.duration && <Clock className="w-2.5 h-2.5" />}
                  {step.duration || step.meta}
                </span>
              )}
            </div>
            {step.detail && (
              <div className="mt-0.5 text-[12px] leading-snug text-[var(--rok-text-secondary)]">{step.detail}</div>
            )}
          </div>
        </div>
      );
    })}
  </div>
);

export const SummaryCard: React.FC<{
  title?: string;
  subtitle?: string;
  summary?: string;
  data: SummaryCardData;
}> = ({ title, subtitle, summary, data }) => {
  const toneVis = getToneVisual(data.tone);
  const heading = data.headline || title;
  const body = data.body || summary;
  return (
    <div
      data-testid="rich-card-summary"
      className="rok-tier-elevated rounded-[18px] p-4 w-full max-w-[460px] text-[var(--rok-text-primary)] space-y-3"
    >
      {(heading || subtitle || data.badge) && (
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            {heading && <div className="text-[14.5px] font-semibold leading-snug">{heading}</div>}
            {subtitle && <div className="mt-0.5 text-[12px] text-[var(--rok-text-muted)]">{subtitle}</div>}
          </div>
          {data.badge && (
            <span className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold shrink-0 ${toneVis.badgeBg}`}>
              {data.badge}
            </span>
          )}
        </div>
      )}
      {body && <div className="text-[13px] leading-relaxed text-[var(--rok-text-secondary)]">{body}</div>}
      {Array.isArray(data.metrics) && data.metrics.length > 0 && <MetricGrid items={data.metrics} />}
      {Array.isArray(data.bullets) && data.bullets.length > 0 && <BulletList items={data.bullets} />}
      {Array.isArray(data.facts) && data.facts.length > 0 && <FactRows items={data.facts} />}
      {Array.isArray(data.tags) && data.tags.length > 0 && <TagRow items={data.tags} />}
      {data.footer && (
        <div className="pt-2 border-t border-[var(--rok-hairline-ring)] text-[11px] text-[var(--rok-text-muted)]">
          {data.footer}
        </div>
      )}
      {Array.isArray(data.actions) && data.actions.length > 0 && <ActionRow items={data.actions} />}
    </div>
  );
};

export const ComparisonCard: React.FC<{
  title?: string;
  subtitle?: string;
  data: ComparisonCardData;
}> = ({ title, subtitle, data }) => {
  const lang = useSessionStore((s) => s.lang);
  const options = Array.isArray(data.options) ? data.options.slice(0, 4) : [];
  const criteria = Array.isArray(data.criteria) ? data.criteria.slice(0, 10) : [];

  const renderCell = (val: unknown) => {
    if (val === true) return <Check className="w-3.5 h-3.5 text-emerald-500 mx-auto" />;
    if (val === false) return <X className="w-3.5 h-3.5 text-[var(--rok-text-muted)]/70 mx-auto" />;
    if (val === null || val === undefined || val === '') return <span className="text-[var(--rok-text-muted)]">—</span>;
    return <span>{String(val)}</span>;
  };

  return (
    <div
      data-testid="rich-card-comparison"
      className="rok-tier-elevated rounded-[18px] p-4 w-full max-w-[560px] text-[var(--rok-text-primary)] space-y-3"
    >
      {(title || subtitle) && (
        <div>
          {title && <div className="text-[14.5px] font-semibold leading-snug">{title}</div>}
          {subtitle && <div className="mt-0.5 text-[12px] text-[var(--rok-text-muted)]">{subtitle}</div>}
        </div>
      )}

      {options.length > 0 && (
        <div className={`grid gap-2 ${options.length >= 2 ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1'}`}>
          {options.map((opt, idx) => (
            <div
              key={opt.id || `${opt.name}-${idx}`}
              className={`rounded-[14px] p-3 border space-y-1.5 ${
                opt.recommended
                  ? 'border-[var(--rok-blue-accent)]/60 bg-blue-500/[0.05] dark:bg-blue-400/[0.08]'
                  : 'border-[var(--rok-hairline-ring)] bg-[var(--rok-bg-surface-2)]/55'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold truncate">{opt.name}</div>
                  {opt.subtitle && <div className="text-[11px] text-[var(--rok-text-muted)]">{opt.subtitle}</div>}
                </div>
                {(opt.badge || opt.recommended) && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[var(--rok-blue-accent)]/14 text-[var(--rok-blue-accent)] shrink-0">
                    {opt.badge || bi('推荐', 'Best', lang)}
                  </span>
                )}
              </div>
              {(opt.price !== undefined || opt.score !== undefined) && (
                <div className="flex items-baseline gap-2 text-[12px]">
                  {opt.price !== undefined && <span className="font-semibold tabular-nums">{String(opt.price)}</span>}
                  {opt.score !== undefined && (
                    <span className="text-[11px] text-[var(--rok-text-muted)] tabular-nums">
                      {bi('评分', 'Score', lang)} {String(opt.score)}
                    </span>
                  )}
                </div>
              )}
              {Array.isArray(opt.pros) && opt.pros.length > 0 && (
                <div className="space-y-0.5 pt-0.5">
                  {opt.pros.slice(0, 4).map((p, i) => (
                    <div key={i} className="flex items-start gap-1.5 text-[11.5px] text-emerald-700 dark:text-emerald-300">
                      <Check className="w-3 h-3 mt-0.5 shrink-0" />
                      <span>{p}</span>
                    </div>
                  ))}
                </div>
              )}
              {Array.isArray(opt.cons) && opt.cons.length > 0 && (
                <div className="space-y-0.5">
                  {opt.cons.slice(0, 3).map((c, i) => (
                    <div key={i} className="flex items-start gap-1.5 text-[11.5px] text-[var(--rok-text-muted)]">
                      <Minus className="w-3 h-3 mt-0.5 shrink-0" />
                      <span>{c}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {criteria.length > 0 && options.length > 0 && (
        <div className="overflow-x-auto rounded-[12px] border border-[var(--rok-hairline-ring)]">
          <table className="w-full text-[11.5px] border-collapse">
            <thead>
              <tr className="bg-[var(--rok-bg-surface-2)]/80">
                <th className="text-left px-2.5 py-1.5 font-medium text-[var(--rok-text-muted)]">
                  {bi('维度', 'Criteria', lang)}
                </th>
                {options.map((opt, idx) => (
                  <th key={`${opt.name}-${idx}`} className="text-center px-2.5 py-1.5 font-semibold">
                    {opt.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--rok-hairline-ring)]">
              {criteria.map((row) => (
                <tr key={row.key}>
                  <td className="px-2.5 py-1.5 text-[var(--rok-text-secondary)]">{row.label}</td>
                  {options.map((opt, idx) => {
                    const val = Array.isArray(row.values)
                      ? row.values[idx]
                      : row.values[opt.id ?? ''] ?? row.values[opt.name];
                    return (
                      <td key={`${row.key}-${idx}`} className="px-2.5 py-1.5 text-center font-medium">
                        {renderCell(val)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data.verdict && (
        <div className="rounded-[12px] bg-[var(--rok-bg-surface-2)]/75 px-3 py-2 text-[12px] leading-relaxed text-[var(--rok-text-secondary)]">
          <strong className="text-[var(--rok-text-primary)] mr-1">{bi('结论', 'Verdict', lang)}:</strong>
          {data.verdict}
        </div>
      )}
      {Array.isArray(data.tags) && data.tags.length > 0 && <TagRow items={data.tags} />}
    </div>
  );
};

export const StepsCard: React.FC<{
  title?: string;
  subtitle?: string;
  data: StepsCardData;
}> = ({ title, subtitle, data }) => {
  const steps = Array.isArray(data.steps) ? data.steps : [];
  const doneCount = steps.filter((s) => s.status === 'done').length;
  const pct =
    typeof data.progressPct === 'number'
      ? Math.max(0, Math.min(100, Math.round(data.progressPct)))
      : steps.length > 0
        ? Math.round((doneCount / steps.length) * 100)
        : 0;
  return (
    <div
      data-testid="rich-card-steps"
      className="rok-tier-elevated rounded-[18px] p-4 w-full max-w-[440px] text-[var(--rok-text-primary)] space-y-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          {title && <div className="text-[14.5px] font-semibold leading-snug">{title}</div>}
          {subtitle && <div className="mt-0.5 text-[12px] text-[var(--rok-text-muted)]">{subtitle}</div>}
        </div>
        <span className="text-[11px] font-semibold tabular-nums px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] shrink-0">
          {pct}%
        </span>
      </div>
      <div className="h-1.5 rounded-full bg-[var(--rok-bg-surface-2)] overflow-hidden">
        <div className="h-full rounded-full bg-[var(--rok-blue-accent)] transition-all" style={{ width: `${pct}%` }} />
      </div>
      <StepRows items={steps} />
      {data.footer && (
        <div className="pt-2 border-t border-[var(--rok-hairline-ring)] text-[11px] text-[var(--rok-text-muted)]">
          {data.footer}
        </div>
      )}
    </div>
  );
};

export const CalloutCard: React.FC<{
  title?: string;
  subtitle?: string;
  data: CalloutCardData;
}> = ({ title, subtitle, data }) => {
  const vis = getToneVisual(data.tone ?? 'info');
  const Icon = vis.Icon;
  const safeUrl = getSafeHttpUrl(data.actionUrl);
  return (
    <div
      data-testid="rich-card-callout"
      className={`rounded-[16px] border ${vis.border} ${vis.bg} p-4 w-full max-w-[460px] text-[var(--rok-text-primary)] relative overflow-hidden space-y-2.5`}
    >
      <div className={`absolute left-0 top-0 bottom-0 w-1 ${vis.bar}`} aria-hidden="true" />
      <div className="flex items-start justify-between gap-2 pl-1">
        <div className="flex items-center gap-2 min-w-0">
          <Icon className={`w-4 h-4 shrink-0 ${vis.accentText}`} />
          <div className="min-w-0">
            <div className="text-[13.5px] font-semibold truncate">{title || data.badge || (data.tone ?? 'Note')}</div>
            {subtitle && <div className="text-[11.5px] text-[var(--rok-text-muted)]">{subtitle}</div>}
          </div>
        </div>
        {data.badge && title && (
          <span className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold shrink-0 ${vis.badgeBg}`}>
            {data.badge}
          </span>
        )}
      </div>
      {data.body && <div className="pl-1 text-[13px] leading-relaxed text-[var(--rok-text-secondary)]">{data.body}</div>}
      {Array.isArray(data.facts) && data.facts.length > 0 && (
        <div className="pl-1">
          <FactRows items={data.facts} />
        </div>
      )}
      {Array.isArray(data.tags) && data.tags.length > 0 && (
        <div className="pl-1">
          <TagRow items={data.tags} />
        </div>
      )}
      {safeUrl && data.actionLabel && (
        <div className="pl-1">
          <a
            href={safeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={`inline-flex items-center gap-1 text-[12px] font-semibold ${vis.accentText} hover:underline`}
          >
            <span>{data.actionLabel}</span>
            <ArrowUpRight className="w-3.5 h-3.5" />
          </a>
        </div>
      )}
    </div>
  );
};

export const BentoCard: React.FC<{
  title?: string;
  subtitle?: string;
  data: BentoCardData;
}> = ({ title, subtitle, data }) => {
  const blocks = Array.isArray(data.blocks) ? data.blocks.slice(0, 24) : [];
  return (
    <div
      data-testid="rich-card-bento"
      className="rok-tier-elevated rounded-[18px] p-4 w-full max-w-[480px] text-[var(--rok-text-primary)] space-y-3"
    >
      {(title || subtitle) && (
        <div>
          {title && <div className="text-[14.5px] font-semibold leading-snug">{title}</div>}
          {subtitle && <div className="mt-0.5 text-[12px] text-[var(--rok-text-muted)]">{subtitle}</div>}
        </div>
      )}
      {blocks.map((block, idx) => {
        const bType = String(block.type ?? '').toLowerCase();
        if (bType === 'header') {
          const vis = getToneVisual(block.tone);
          return (
            <div key={idx} className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[14px] font-semibold leading-snug">{block.title}</div>
                {block.subtitle && <div className="text-[11.5px] text-[var(--rok-text-muted)]">{block.subtitle}</div>}
              </div>
              {block.badge && (
                <span className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold shrink-0 ${vis.badgeBg}`}>
                  {block.badge}
                </span>
              )}
            </div>
          );
        }
        if (bType === 'metrics' && Array.isArray(block.items)) {
          return <MetricGrid key={idx} items={block.items as CardMetricItem[]} />;
        }
        if (bType === 'kv' && Array.isArray(block.items)) {
          return <FactRows key={idx} items={block.items as CardFactItem[]} />;
        }
        if (bType === 'list' && Array.isArray(block.items)) {
          return <BulletList key={idx} items={block.items as CardBulletItem[]} ordered={block.ordered} />;
        }
        if (bType === 'callout') {
          const vis = getToneVisual(block.tone ?? 'info');
          const Icon = vis.Icon;
          return (
            <div key={idx} className={`rounded-[12px] border ${vis.border} ${vis.bg} px-3 py-2 flex items-start gap-2`}>
              <Icon className={`w-4 h-4 mt-0.5 shrink-0 ${vis.accentText}`} />
              <div className="text-[12.5px] leading-relaxed text-[var(--rok-text-secondary)]">
                {block.title && <strong className="text-[var(--rok-text-primary)] mr-1">{block.title}:</strong>}
                {block.body ?? block.content ?? ''}
              </div>
            </div>
          );
        }
        if (bType === 'steps' && Array.isArray(block.items)) {
          return <StepRows key={idx} items={block.items as CardStepItem[]} />;
        }
        if (bType === 'tags' && Array.isArray(block.items)) {
          return <TagRow key={idx} items={block.items.map(String)} />;
        }
        if (bType === 'text') {
          return (
            <div
              key={idx}
              className={`text-[12.5px] leading-relaxed ${
                block.muted ? 'text-[var(--rok-text-muted)]' : 'text-[var(--rok-text-secondary)]'
              }`}
            >
              {block.content ?? block.body ?? ''}
            </div>
          );
        }
        if (bType === 'divider') {
          return <hr key={idx} className="border-0 border-t border-[var(--rok-hairline-ring)]" />;
        }
        if (bType === 'actions' && Array.isArray(block.items)) {
          return <ActionRow key={idx} items={block.items as CardActionItem[]} />;
        }
        return null;
      })}
    </div>
  );
};
