import { isSimplifiedChinese, type SupportedLocale } from '@rokbot/protocol';
import { bi } from './i18n';

/**
 * Semantic colorful palettes and formatting helpers for Usage & Context Window views,
 * matching Android `UsageModel.java` (`usage-charts.css --rok-usage-c0..c7`) and
 * `BotContextChartView.java` (Magpie category palette).
 */

/** Light theme 8-slot usage series palette (`c0` = Other models, `c1..c7` = ranked series). */
export const USAGE_SERIES_LIGHT = [
  '#A9A8A2', // c0 Other
  '#2A78D6', // c1 Blue (Uncached input)
  '#EB6834', // c2 Coral Orange (Output)
  '#1BAF7A', // c3 Emerald (Cache read)
  '#EDA100', // c4 Amber Gold
  '#E87BA4', // c5 Rose Pink
  '#008300', // c6 Forest Green
  '#6250D6', // c7 Indigo Purple (Reasoning)
] as const;

/** Dark theme 8-slot usage series palette (`c0` = Other models, `c1..c7` = ranked series). */
export const USAGE_SERIES_DARK = [
  '#6B6A65',
  '#3987E5',
  '#D95926',
  '#199E70',
  '#C98500',
  '#D55181',
  '#008300',
  '#9085E9',
] as const;

export const USAGE_COMPOSITION_COLORS = {
  uncachedInput: '#2A78D6',
  cacheRead: '#1BAF7A',
  output: '#EB6834',
  reasoning: '#6250D6',
  failed: '#E5484D',
} as const;

export function usageSeriesColor(index: number, dark = false): string {
  const palette = dark ? USAGE_SERIES_DARK : USAGE_SERIES_LIGHT;
  if (index <= 0) return palette[0];
  const slot = ((index - 1) % 7) + 1;
  return palette[slot]!;
}

export interface ContextCategoryStyle {
  stroke: string;
  fill: string;
  solid: string;
  zh: string;
  en: string;
}

export const CONTEXT_CATEGORY_COLORS: Record<string, ContextCategoryStyle> = {
  system: {
    stroke: '#9333EA',
    fill: 'rgba(147, 51, 234, 0.16)',
    solid: '#9333EA',
    zh: '系统提示词',
    en: 'System Prompt',
  },
  instructions: {
    stroke: '#7C3AED',
    fill: 'rgba(124, 58, 237, 0.15)',
    solid: '#7C3AED',
    zh: '指令与人设',
    en: 'Instructions',
  },
  memory: {
    stroke: '#0D9488',
    fill: 'rgba(13, 148, 136, 0.15)',
    solid: '#0D9488',
    zh: '持久记忆',
    en: 'Memory',
  },
  tools: {
    stroke: '#0284C7',
    fill: 'rgba(14, 165, 233, 0.16)',
    solid: '#0284C7',
    zh: '工具',
    en: 'Tools',
  },
  toolResults: {
    stroke: '#EA580C',
    fill: 'rgba(234, 88, 12, 0.17)',
    solid: '#EA580C',
    zh: '工具结果',
    en: 'Tool Results',
  },
  tool_results: {
    stroke: '#EA580C',
    fill: 'rgba(234, 88, 12, 0.17)',
    solid: '#EA580C',
    zh: '工具结果',
    en: 'Tool Results',
  },
  conversation: {
    stroke: '#4F46E5',
    fill: 'rgba(79, 70, 229, 0.16)',
    solid: '#4F46E5',
    zh: '会话内容',
    en: 'Conversation',
  },
  user: {
    stroke: '#4F46E5',
    fill: 'rgba(79, 70, 229, 0.16)',
    solid: '#4F46E5',
    zh: '用户消息',
    en: 'User Messages',
  },
  assistant: {
    stroke: '#2563EB',
    fill: 'rgba(37, 99, 235, 0.15)',
    solid: '#2563EB',
    zh: '助手回复',
    en: 'Assistant Replies',
  },
  reasoning: {
    stroke: '#D97706',
    fill: 'rgba(217, 119, 6, 0.16)',
    solid: '#D97706',
    zh: '推理过程',
    en: 'Reasoning',
  },
  attachments: {
    stroke: '#E11D48',
    fill: 'rgba(225, 29, 72, 0.15)',
    solid: '#E11D48',
    zh: '附件',
    en: 'Attachments',
  },
  other: {
    stroke: '#64748B',
    fill: 'rgba(100, 116, 139, 0.14)',
    solid: '#64748B',
    zh: '其他',
    en: 'Other',
  },
};

const CONTEXT_EXCLUDED_KEYS = new Set([
  'remaining',
  'remainingtokens',
  'remainingwindow',
  'remainingcontext',
  'free',
  'freetokens',
  'freewindow',
  'freecontext',
  'available',
  'availabletokens',
  'availablecontext',
  'unused',
  'unusedtokens',
  'unusedcontext',
  'left',
  'spare',
  'total',
  'totaltokens',
  'limit',
  'max',
  'maxtokens',
  'maxcontexttokens',
  'window',
  'contextwindow',
  'contextwindowtokens',
  'used',
  'usedtokens',
  'capacity',
]);

function canonicalContextCategoryKey(rawKey: string): string | null {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  const compact = trimmed.toLowerCase().replace(/[\s_-]+/g, '');
  if (CONTEXT_EXCLUDED_KEYS.has(compact)) return null;
  if (
    trimmed === '剩余' ||
    trimmed === '可用' ||
    trimmed === '上限' ||
    trimmed === '空闲' ||
    trimmed === '未用' ||
    trimmed === '总计' ||
    trimmed === '窗口上限'
  ) return null;

  if (
    compact === 'toolresults' ||
    compact === 'toolresult' ||
    compact === 'tooloutput' ||
    compact === 'tooloutputs' ||
    trimmed === '工具结果'
  ) {
    return 'toolResults';
  }
  if (
    compact === 'tools' ||
    compact === 'tool' ||
    compact === 'tooldefs' ||
    compact === 'tooldefinitions' ||
    compact === 'toolschemas' ||
    trimmed === '工具'
  ) {
    return 'tools';
  }
  if (
    compact === 'system' ||
    compact === 'systemprompt' ||
    compact === 'systemmessages' ||
    trimmed === '系统提示词'
  ) {
    return 'system';
  }
  if (
    compact === 'instructions' ||
    compact === 'instruction' ||
    compact === 'persona' ||
    trimmed === '指令与人设'
  ) {
    return 'instructions';
  }
  if (compact === 'memory' || compact === 'memories' || trimmed === '持久记忆') {
    return 'memory';
  }
  if (
    compact === 'conversation' ||
    compact === 'messages' ||
    compact === 'history' ||
    compact === 'chat' ||
    compact === 'dialog' ||
    trimmed === '会话内容'
  ) {
    return 'conversation';
  }
  if (compact === 'user' || compact === 'usermessages' || trimmed === '用户消息') {
    return 'user';
  }
  if (compact === 'assistant' || compact === 'assistantmessages' || trimmed === '助手回复') {
    return 'assistant';
  }
  if (compact === 'reasoning' || compact === 'thinking' || trimmed === '推理过程') {
    return 'reasoning';
  }
  if (compact === 'attachments' || compact === 'attachment' || trimmed === '附件') {
    return 'attachments';
  }
  if (compact === 'other' || trimmed === '其他') {
    return 'other';
  }
  return trimmed;
}

/**
 * Strips non-category meta keys (e.g. `remainingTokens`, `total`), merges duplicate
 * semantic categories (e.g. `tool_results` + `toolResults` + `工具结果`), and sorts
 * positive token counts descending.
 */
export function normalizeContextBreakdown(
  raw: Record<string, number> | Array<[string, number]> | null | undefined,
): Array<[string, number]> {
  if (!raw) return [];
  const entries: Array<[string, number]> = Array.isArray(raw) ? raw : Object.entries(raw);
  const merged = new Map<string, number>();
  for (const [k, v] of entries) {
    const val = Number(v);
    if (!Number.isFinite(val) || val <= 0) continue;
    const canonical = canonicalContextCategoryKey(String(k));
    if (!canonical) continue;
    merged.set(canonical, (merged.get(canonical) ?? 0) + val);
  }
  return Array.from(merged.entries()).sort((a, b) => b[1] - a[1]);
}

const CONTEXT_FALLBACK_ORDER: ContextCategoryStyle[] = [
  CONTEXT_CATEGORY_COLORS.system!,
  CONTEXT_CATEGORY_COLORS.tools!,
  CONTEXT_CATEGORY_COLORS.toolResults!,
  CONTEXT_CATEGORY_COLORS.conversation!,
  CONTEXT_CATEGORY_COLORS.memory!,
  CONTEXT_CATEGORY_COLORS.reasoning!,
  CONTEXT_CATEGORY_COLORS.attachments!,
];

export function resolveContextCategoryStyle(key: string, fallbackIndex = 0): ContextCategoryStyle {
  const direct = CONTEXT_CATEGORY_COLORS[key];
  if (direct) return direct;
  const lower = key.toLowerCase();
  if (CONTEXT_CATEGORY_COLORS[lower]) return CONTEXT_CATEGORY_COLORS[lower]!;
  if (lower.includes('tool') && lower.includes('result')) return CONTEXT_CATEGORY_COLORS.toolResults!;
  if (lower.includes('tool')) return CONTEXT_CATEGORY_COLORS.tools!;
  if (lower.includes('sys')) return CONTEXT_CATEGORY_COLORS.system!;
  if (lower.includes('mem')) return CONTEXT_CATEGORY_COLORS.memory!;
  if (lower.includes('instruct')) return CONTEXT_CATEGORY_COLORS.instructions!;
  if (lower.includes('reason')) return CONTEXT_CATEGORY_COLORS.reasoning!;
  if (lower.includes('attach')) return CONTEXT_CATEGORY_COLORS.attachments!;
  if (lower.includes('conv')) return CONTEXT_CATEGORY_COLORS.conversation!;
  if (lower.includes('user')) return CONTEXT_CATEGORY_COLORS.user!;
  if (lower.includes('assist')) return CONTEXT_CATEGORY_COLORS.assistant!;
  const fb = CONTEXT_FALLBACK_ORDER[fallbackIndex % CONTEXT_FALLBACK_ORDER.length]!;
  return { ...fb, zh: key, en: key };
}

export function contextHealthColor(pct: number): string {
  if (pct > 85) return '#E5484D';
  if (pct >= 65) return '#EDA100';
  return '#1BAF7A';
}

export function formatCompactCount(n: number, lang: SupportedLocale | 'zh'): string {
  const abs = Math.abs(n);
  if (!Number.isFinite(n)) return '0';
  if (abs < 1000) return Math.round(n).toLocaleString();
  if (isSimplifiedChinese(lang) || lang === 'zh-TW') {
    if (abs >= 100_000_000) return `${(n / 100_000_000).toFixed(2).replace(/\.?0+$/, '')}${lang === 'zh-TW' ? '億' : '亿'}`;
    if (abs >= 10_000) return `${(n / 10_000).toFixed(abs >= 1_000_000 ? 0 : 1).replace(/\.0$/, '')}${lang === 'zh-TW' ? '萬' : '万'}`;
    return Math.round(n).toLocaleString();
  }
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2).replace(/\.?0+$/, '')}B`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(abs >= 100_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
  return `${(n / 1_000).toFixed(abs >= 100_000 ? 0 : 1).replace(/\.0$/, '')}K`;
}

/** Compact K/M/B abbreviation for context window and request token readouts (e.g. 500548 -> 501K, 1048576 -> 1M, 9100 -> 9.1K). */
export function formatTokenShort(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  const abs = Math.abs(n);
  if (abs < 1000) return String(Math.round(n));
  if (abs >= 999_500_000) {
    const val = n / 1_000_000_000;
    return val >= 10 ? `${Math.round(val)}B` : `${val.toFixed(1).replace(/\.0$/, '')}B`;
  }
  if (abs >= 999_500) {
    const mib = abs / 1_048_576;
    if (mib >= 1 && Math.abs(mib - Math.round(mib)) < 0.005) {
      return `${Math.round(n / 1_048_576)}M`;
    }
    const val = n / 1_000_000;
    return val >= 10 ? `${Math.round(val)}M` : `${val.toFixed(1).replace(/\.0$/, '')}M`;
  }
  const val = n / 1_000;
  return val >= 100 ? `${Math.round(val)}K` : `${val.toFixed(1).replace(/\.0$/, '')}K`;
}

export function resolveRequestCacheHitRate(item: {
  cacheHitRate?: unknown;
  cached?: unknown;
  input?: unknown;
}): number | null {
  if (typeof item.cacheHitRate === 'number' && Number.isFinite(item.cacheHitRate) && item.cacheHitRate >= 0) {
    return Math.min(1, item.cacheHitRate);
  }
  const input = Number(item.input ?? 0);
  const cached = Number(item.cached ?? 0);
  if (Number.isFinite(input) && input > 0 && Number.isFinite(cached) && cached >= 0) {
    return Math.min(1, Math.max(0, cached / input));
  }
  return null;
}

export function formatCacheHitPct(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate) || rate < 0) return '—';
  const pct = rate * 100;
  if (pct <= 0) return '0%';
  if (pct < 1) return `${pct.toFixed(1)}%`;
  return `${Math.round(pct)}%`;
}

export function resolveRequestOutputTps(item: {
  outputTokensPerSec?: unknown;
  output?: unknown;
  reasoning?: unknown;
  generationMs?: unknown;
  durationMs?: unknown;
}): number | null {
  if (item.outputTokensPerSec !== undefined) {
    return typeof item.outputTokensPerSec === 'number' &&
      Number.isFinite(item.outputTokensPerSec) &&
      item.outputTokensPerSec > 0
      ? item.outputTokensPerSec
      : null;
  }
  const rawOutput = Number(item.output ?? 0);
  const rawReasoning = Number(item.reasoning ?? 0);
  const visibleOutput = Math.max(
    0,
    (Number.isFinite(rawOutput) ? rawOutput : 0) -
      (Number.isFinite(rawReasoning) && rawReasoning > 0 ? rawReasoning : 0),
  );
  if (visibleOutput <= 0) return null;
  const genMs =
    typeof item.generationMs === 'number' && Number.isFinite(item.generationMs) && item.generationMs > 0
      ? item.generationMs
      : null;
  const durMs =
    typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs > 0
      ? item.durationMs
      : null;
  const minValidGenMs = durMs !== null ? Math.max(50, 0.05 * durMs) : 50;
  const effMs = genMs !== null && genMs >= minValidGenMs ? genMs : durMs;
  if (effMs === null || effMs <= 0) return null;
  return Math.round((visibleOutput / (effMs / 1000)) * 10) / 10;
}

export function formatLatencyMs(ms?: number | null): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2).replace(/\.?0+$/, '')}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m${secs}s`;
}

export function formatDeltaPct(delta?: number | null): string | null {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) return null;
  const pct = Math.round(delta * 1000) / 10;
  if (pct === 0) return '0%';
  return `${pct > 0 ? '+' : ''}${pct.toFixed(Math.abs(pct) >= 10 ? 0 : 1).replace(/\.0$/, '')}%`;
}

export function formatBucketTick(start: string, unit?: string): string {
  if (!start) return '';
  if (unit === 'month') {
    if (/^\d{4}-\d{2}/.test(start)) {
      return start.slice(0, 7);
    }
    return start.slice(0, 7);
  }
  if (unit === 'hour' || start.includes('T')) {
    const tIdx = start.indexOf('T');
    if (tIdx >= 0 && start.length >= tIdx + 3) {
      return `${start.slice(tIdx + 1, tIdx + 3)}:00`;
    }
    const d = new Date(start);
    if (!Number.isNaN(d.getTime())) {
      return `${String(d.getHours()).padStart(2, '0')}:00`;
    }
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(start)) {
    return start.slice(5, 10);
  }
  return start.slice(0, 6);
}

export function formatSpeedTps(tps?: number | null): string {
  if (tps === null || tps === undefined || !Number.isFinite(tps) || tps <= 0) return '—';
  return `${tps >= 100 ? Math.round(tps) : tps.toFixed(1)} tok/s`;
}

export function formatKindLabel(kind: string, lang: SupportedLocale | 'zh'): string {
  const k = (kind || 'chat').toLowerCase();
  switch (k) {
    case 'chat':
      return bi('主线程对话', 'Main Chat', lang);
    case 'voice':
    case 'voice-call':
    case 'voice_call':
      return bi('语音', 'Voice', lang);
    case 'suggestions':
    case 'suggestion':
      return bi('建议', 'Suggest', lang);
    case 'compaction':
    case 'compact':
    case 'summary':
      return bi('压缩摘要', 'Compaction', lang);
    case 'automation':
    case 'routine':
    case 'cron':
      return bi('例行', 'Routine', lang);
    case 'proactive':
      return bi('主动', 'Proactive', lang);
    case 'title':
      return bi('标题', 'Title', lang);
    case 'image':
      return bi('生图', 'Image', lang);
    case 'subagent':
    case 'worker':
      return bi('工作子线程', 'Worker', lang);
    case 'decision':
    case 'classifier':
    case 'routing':
      return bi('智能决策', 'Decision', lang);
    case 'sidecar':
      return bi('旁路快回复', 'Quick Sidecar', lang);
    case 'memory':
      return bi('记忆', 'Memory', lang);
    case 'review':
      return bi('自动审查', 'Auto Review', lang);
    default:
      return kind || bi('其他', 'Other', lang);
  }
}

export function formatClockTime(isoOrMs?: string | number | null): string {
  if (!isoOrMs) return '';
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
