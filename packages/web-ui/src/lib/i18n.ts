import {
  LOCALE_BY_CODE,
  isSimplifiedChinese,
  normalizeLocaleCode,
  type SupportedLocale,
} from '@rokbot/protocol';
import { resolveLanguage, type LocaleMode } from './theme';

export type Lang = SupportedLocale | 'zh';

export type LocaleDict = Record<string, string>;

const loadedPacks = new Map<SupportedLocale, LocaleDict>();
const inflightLoads = new Map<SupportedLocale, Promise<boolean>>();

// Vite lazy-loads each non-en / non-zh-CN locale pack as its own chunk
const localeGlobLoaders = import.meta.glob('./locales/*.json') as Record<
  string,
  () => Promise<{ default?: LocaleDict } | LocaleDict>
>;

function findLoaderForLocale(code: SupportedLocale) {
  return (
    localeGlobLoaders[`./locales/${code}.json`] ??
    Object.entries(localeGlobLoaders).find(([k]) => k.endsWith(`/${code}.json`))?.[1]
  );
}

export function registerLocalePack(lang: SupportedLocale | 'zh', dict: LocaleDict): void {
  const code = normalizeLocaleCode(lang);
  loadedPacks.set(code, dict);
}

export function isLocalePackLoaded(lang: SupportedLocale | 'zh'): boolean {
  const code = normalizeLocaleCode(lang);
  if (code === 'en' || code === 'zh-CN') return true;
  return loadedPacks.has(code);
}

export async function loadLocalePack(lang: SupportedLocale | 'zh'): Promise<boolean> {
  const code = normalizeLocaleCode(lang);
  if (code === 'en' || code === 'zh-CN') return true;
  if (loadedPacks.has(code)) return true;

  const existing = inflightLoads.get(code);
  if (existing) return existing;

  const loader = findLoaderForLocale(code);
  if (!loader) return false;

  const promise = loader()
    .then((mod) => {
      const dict =
        mod && typeof mod === 'object' && 'default' in mod && mod.default && typeof mod.default === 'object'
          ? (mod.default as LocaleDict)
          : (mod as LocaleDict);
      if (dict && typeof dict === 'object') {
        loadedPacks.set(code, dict);
        return true;
      }
      return false;
    })
    .catch(() => false)
    .finally(() => {
      inflightLoads.delete(code);
    });

  inflightLoads.set(code, promise);
  return promise;
}

const DYNAMIC_PATTERNS: Array<{ re: RegExp; key: string }> = [
  { re: /^Message (.+)$/, key: 'Message {0}' },
  { re: /^(.+) unread$/, key: '{0} unread' },
  { re: /^(.+)'s Screen$/, key: "{0}'s Screen" },
  { re: /^Open (.+)'s cloud computer$/, key: "Open {0}'s cloud computer" },
  { re: /^Today (.+)$/, key: 'Today {0}' },
  { re: /^Yesterday (.+)$/, key: 'Yesterday {0}' },
  { re: /^All (.+)$/, key: 'All {0}' },
  { re: /^(\d+) items$/, key: '{0} items' },
];

function lookupTranslated(dict: LocaleDict, en: string): string | undefined {
  const exact = dict[en];
  if (typeof exact === 'string' && exact.length > 0) return exact;
  for (const pat of DYNAMIC_PATTERNS) {
    const m = pat.re.exec(en);
    if (!m) continue;
    const tpl = dict[pat.key];
    if (typeof tpl === 'string' && tpl.length > 0) {
      return tpl.replace(/\{0\}/g, () => m[1] ?? '');
    }
  }
  return undefined;
}

export function bi(zh: string, en: string, lang: Lang | 'zh'): string {
  if (isSimplifiedChinese(lang)) return zh;
  const code = normalizeLocaleCode(lang);
  if (code === 'zh-CN') return zh;
  if (code === 'en') return en;
  const dict = loadedPacks.get(code);
  if (dict) {
    const hit = lookupTranslated(dict, en);
    if (hit !== undefined) return hit;
  }
  return en;
}

function getBcp47(lang: Lang | 'zh'): string {
  const code = normalizeLocaleCode(lang);
  return LOCALE_BY_CODE[code]?.bcp47 ?? 'en-US';
}

export function formatListTime(
  timestampMs: number | null | undefined,
  lang: Lang | 'zh',
  timeZone?: string,
): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return '';
  const d = new Date(timestampMs);
  const now = new Date();
  const code = normalizeLocaleCode(lang);
  const locale = getBcp47(code);
  const tzOpt = timeZone ? { timeZone } : {};

  const sameDay =
    d.toLocaleDateString('en-CA', tzOpt) === now.toLocaleDateString('en-CA', tzOpt);
  if (sameDay) {
    return d.toLocaleTimeString(locale, {
      ...tzOpt,
      hour: '2-digit',
      minute: '2-digit',
      hour12: code === 'en',
    });
  }

  const yesterday = new Date(now.getTime() - 86_400_000);
  if (d.toLocaleDateString('en-CA', tzOpt) === yesterday.toLocaleDateString('en-CA', tzOpt)) {
    return bi('昨天', 'Yesterday', code);
  }

  const diffDays = (now.getTime() - d.getTime()) / 86_400_000;
  if (diffDays >= 0 && diffDays < 7) {
    return d.toLocaleDateString(locale, { ...tzOpt, weekday: 'short' });
  }

  const sameYear = d.getFullYear() === now.getFullYear();
  if (sameYear) {
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

const MAX_DATE_FORMATTER_CACHE = 48;
const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getCachedDateTimeFormat(
  locale: string | undefined,
  variant: string,
  options: Intl.DateTimeFormatOptions,
  timeZone?: string,
): Intl.DateTimeFormat {
  const key = `${locale ?? ''}|${timeZone ?? ''}|${variant}`;
  const cached = dateFormatterCache.get(key);
  if (cached) return cached;
  const fmt = new Intl.DateTimeFormat(locale, timeZone ? { ...options, timeZone } : options);
  dateFormatterCache.set(key, fmt);
  if (dateFormatterCache.size > MAX_DATE_FORMATTER_CACHE) {
    const oldest = dateFormatterCache.keys().next().value;
    if (oldest !== undefined) dateFormatterCache.delete(oldest);
  }
  return fmt;
}

export function formatChatDividerTime(
  timestampMs: number,
  lang: Lang | 'zh',
  timeZone?: string,
): string {
  const d = new Date(timestampMs);
  const now = new Date();
  const code = normalizeLocaleCode(lang);
  const locale = getBcp47(code);
  const timeStr = getCachedDateTimeFormat(
    locale,
    code === 'en' ? 'time12' : 'time24',
    { hour: '2-digit', minute: '2-digit', hour12: code === 'en' },
    timeZone,
  ).format(d);
  const dayFmt = getCachedDateTimeFormat('en-CA', 'dayKey', { year: 'numeric', month: '2-digit', day: '2-digit' }, timeZone);
  const dayKey = dayFmt.format(d);
  const todayKey = dayFmt.format(now);
  if (dayKey === todayKey) {
    return `${bi('今天', 'Today', code)} ${timeStr}`;
  }
  const yesterdayKey = dayFmt.format(new Date(now.getTime() - 86_400_000));
  if (dayKey === yesterdayKey) {
    return `${bi('昨天', 'Yesterday', code)} ${timeStr}`;
  }
  const datePart = getCachedDateTimeFormat(locale, 'monthDay', { month: 'short', day: 'numeric' }, timeZone).format(d);
  return `${datePart} ${timeStr}`;
}

export function formatExactClock(timestampMs: number, timeZone?: string): string {
  return getCachedDateTimeFormat(
    undefined,
    'clock24',
    { hour: '2-digit', minute: '2-digit', hour12: false },
    timeZone,
  ).format(new Date(timestampMs));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function getActiveLang(mode: LocaleMode): Lang {
  return resolveLanguage(mode);
}

export {
  type InlineRichSegmentKind,
  type InlineRichSegment,
  type RichPreviewDisplaySegmentKind,
  type RichPreviewDisplaySegment,
  type PreviewMediaKind,
  type PreviewMediaBadge,
  type ParsedSidebarPreview,
  normalizeInlineRichPreview,
  parseInlineRichSegments,
  parseRichPreviewDisplaySegments,
  parseSidebarRichPreview,
  stripMarkdownForPreview,
  formatNotificationBannerBody,
} from '@rokbot/protocol';
