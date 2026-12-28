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

export type InlineRichSegmentKind = 'text' | 'bold' | 'italic' | 'code' | 'strike';

export interface InlineRichSegment {
  kind: InlineRichSegmentKind;
  text: string;
}

export type RichPreviewDisplaySegmentKind = InlineRichSegmentKind | 'tag';

export interface RichPreviewDisplaySegment {
  kind: RichPreviewDisplaySegmentKind;
  text: string;
}

export type PreviewMediaKind = 'voice' | 'voice-call' | 'image' | 'video' | 'file';

export interface PreviewMediaBadge {
  kind: PreviewMediaKind;
  count?: number;
}

export interface ParsedSidebarPreview {
  mediaBadge?: PreviewMediaBadge;
  toneTags: string[];
  text: string;
}

const PREVIEW_PROSODY_WORDS =
  'whisper|whispering|soft|softly|gentle|gently|happy|cheerful|excited|laugh|laughing|chuckle|chuckling|giggle|sigh|sighing|sad|angry|calm|serious|nervous|surprised|sarcastic|playful|tired|warm|warmly|pause|break|gasp|sob|yawn|hum|singing';

const LEADING_VOICE_PREFIX_RE =
  /^\[(?:voice\s*note|voice\s*memo|voice|audio|语音|语音条|语音消息)\](?:\s*[×x]\s*(\d+))?\s*[:：]?\s*/i;
const LEADING_VOICE_CALL_PREFIX_RE =
  /^\[(?:voice\s*call(?:\s*receipt)?|语音通话)(?:\s*[:：]\s*([^\]]+))?\]\s*[:：]?\s*/i;
const LEADING_IMAGE_PREFIX_RE =
  /^\[(?:image|photo|图片)\](?:\s*[×x]\s*(\d+))?\s*[:：]?\s*/i;
const LEADING_VIDEO_PREFIX_RE =
  /^\[(?:video|视频)\](?:\s*[×x]\s*(\d+))?\s*[:：]?\s*/i;
const LEADING_FILE_PREFIX_RE =
  /^\[(?:file|attachment|文件|附件)\](?:\s*[×x]\s*(\d+))?\s*[:：]?\s*/i;

const LEADING_TONE_TAG_RE = new RegExp(
  `^(?:\\[([\\u4e00-\\u9fff]{1,6})\\](?!\\()|\\[(${PREVIEW_PROSODY_WORDS})\\](?!\\()|\\((${PREVIEW_PROSODY_WORDS})\\))\\s*`,
  'i',
);

const INLINE_TONE_TAG_RE = new RegExp(
  `\\[([\\u4e00-\\u9fff]{1,6})\\](?!\\()|\\[(${PREVIEW_PROSODY_WORDS})\\](?!\\()|\\((${PREVIEW_PROSODY_WORDS})\\)`,
  'gi',
);

function mapRawAttachmentKindToPreview(rawKind: string | undefined): PreviewMediaKind {
  const k = (rawKind ?? '').toLowerCase();
  if (k === 'audio' || k === 'voice' || k === 'voice-memo' || k === 'voice_memo') return 'voice';
  if (k === 'voice-call' || k === 'voice_call') return 'voice-call';
  if (k === 'image' || k === 'photo') return 'image';
  if (k === 'video') return 'video';
  return 'file';
}

function parseLeadingMediaPrefix(raw: string): { badge?: PreviewMediaBadge; rest: string } {
  const trimmed = raw.trimStart();
  let m: RegExpExecArray | null;

  if ((m = LEADING_VOICE_CALL_PREFIX_RE.exec(trimmed))) {
    const innerSummary = m[1]?.trim() ?? '';
    const trailing = trimmed.slice(m[0].length).trimStart();
    const rest = innerSummary && trailing ? `${innerSummary} ${trailing}` : innerSummary || trailing;
    return { badge: { kind: 'voice-call' }, rest };
  }
  if ((m = LEADING_VOICE_PREFIX_RE.exec(trimmed))) {
    const count = m[1] ? Number(m[1]) : undefined;
    return {
      badge: { kind: 'voice', ...(count && count > 1 ? { count } : {}) },
      rest: trimmed.slice(m[0].length),
    };
  }
  if ((m = LEADING_IMAGE_PREFIX_RE.exec(trimmed))) {
    const count = m[1] ? Number(m[1]) : undefined;
    return {
      badge: { kind: 'image', ...(count && count > 1 ? { count } : {}) },
      rest: trimmed.slice(m[0].length),
    };
  }
  if ((m = LEADING_VIDEO_PREFIX_RE.exec(trimmed))) {
    const count = m[1] ? Number(m[1]) : undefined;
    return {
      badge: { kind: 'video', ...(count && count > 1 ? { count } : {}) },
      rest: trimmed.slice(m[0].length),
    };
  }
  if ((m = LEADING_FILE_PREFIX_RE.exec(trimmed))) {
    const count = m[1] ? Number(m[1]) : undefined;
    return {
      badge: { kind: 'file', ...(count && count > 1 ? { count } : {}) },
      rest: trimmed.slice(m[0].length),
    };
  }
  return { rest: raw };
}

function extractLeadingToneTags(raw: string, max = 2): { toneTags: string[]; rest: string } {
  const toneTags: string[] = [];
  let rest = raw.trimStart();
  while (toneTags.length < max) {
    const m = LEADING_TONE_TAG_RE.exec(rest);
    if (!m) break;
    const tag = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!tag) break;
    toneTags.push(tag);
    rest = rest.slice(m[0].length).trimStart();
  }
  return { toneTags, rest };
}

function balanceSingleAsterisk(input: string): string {
  // Ignore pairs belonging to ** or *** tokens; only balance standalone single * delimiters.
  const positions: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    if (input[i] !== '*') continue;
    const prev = input[i - 1];
    const next = input[i + 1];
    if (prev === '*' || next === '*') continue;
    positions.push(i);
  }
  if (positions.length % 2 !== 1) return input;
  const lastIdx = positions[positions.length - 1]!;
  const prevChar = input[lastIdx - 1];
  const nextChar = input[lastIdx + 1];
  // Avoid mangling arithmetic like `2 * 3`
  if ((!prevChar || /\s/.test(prevChar)) && (!nextChar || /\s/.test(nextChar))) {
    return input;
  }
  if (lastIdx === input.length - 1) {
    return input.slice(0, -1).trimEnd();
  }
  if ((!prevChar || /\s/.test(prevChar)) && nextChar && !/\s/.test(nextChar)) {
    return `${input}*`;
  }
  return input;
}

/**
 * Normalizes block-level Markdown & truncated markers for single-line Bot list previews
 * while preserving inline formatting (`**bold**`, `*italic*`, `` `code` ``, `~~strike~~`).
 */
export function normalizeInlineRichPreview(raw: string | null | undefined): string {
  if (!raw) return '';
  let text = raw
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?|```/g, ' '))
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\n]*$/g, '$1')
    .replace(/(^|\n)\s*\|?(?:\s*:?-+:?\s*\|)+\s*(?=\n|$)/g, ' ')
    .replace(/\s+\|\s+/g, ' ')
    .replace(/(^|\n)\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/g, '$1')
    .replace(/\*\*\*([^*\n]+?)\*\*\*/g, '**$1**')
    .replace(/\s+/g, ' ')
    .trim();

  const balanceToken = (input: string, marker: string) => {
    const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const count = (input.match(new RegExp(escaped, 'g')) || []).length;
    if (count % 2 === 1) {
      if (input.endsWith(marker)) {
        return input.slice(0, -marker.length).trimEnd();
      }
      return `${input}${marker}`;
    }
    return input;
  };
  text = balanceToken(text, '`');
  text = balanceToken(text, '**');
  text = balanceToken(text, '__');
  text = balanceToken(text, '~~');
  text = balanceSingleAsterisk(text);
  return text.trim();
}

/** Parses normalized single-line Markdown into inline styled segments for Bot list previews. */
export function parseInlineRichSegments(raw: string | null | undefined): InlineRichSegment[] {
  const clean = normalizeInlineRichPreview(raw);
  if (!clean) return [];
  const out: InlineRichSegment[] = [];
  const re =
    /(`[^`\n]+`|\*\*[^*\n]+?\*\*|__[^_\n]+?__|~~[^~\n]+?~~|\*[^*\n]+?\*|(?<!\w)_[^_\n]+?_(?!\w))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    if (m.index > last) {
      out.push({ kind: 'text', text: clean.slice(last, m.index) });
    }
    const token = m[0];
    if (token.startsWith('`') && token.endsWith('`') && token.length >= 2) {
      out.push({ kind: 'code', text: token.slice(1, -1) });
    } else if (
      (token.startsWith('**') && token.endsWith('**')) ||
      (token.startsWith('__') && token.endsWith('__'))
    ) {
      out.push({ kind: 'bold', text: token.slice(2, -2) });
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      out.push({ kind: 'strike', text: token.slice(2, -2) });
    } else if (
      (token.startsWith('*') && token.endsWith('*')) ||
      (token.startsWith('_') && token.endsWith('_'))
    ) {
      out.push({ kind: 'italic', text: token.slice(1, -1) });
    } else {
      out.push({ kind: 'text', text: token });
    }
    last = m.index + token.length;
  }
  if (last < clean.length) {
    out.push({ kind: 'text', text: clean.slice(last) });
  }
  return out;
}

/** Splits inline rich segments further by turning mid-sentence TTS prosody tags into subtle `tag` pills. */
export function parseRichPreviewDisplaySegments(raw: string | null | undefined): RichPreviewDisplaySegment[] {
  const base = parseInlineRichSegments(raw);
  if (base.length === 0) return [];
  const out: RichPreviewDisplaySegment[] = [];
  for (const seg of base) {
    if (seg.kind !== 'text') {
      out.push(seg);
      continue;
    }
    INLINE_TONE_TAG_RE.lastIndex = 0;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = INLINE_TONE_TAG_RE.exec(seg.text)) !== null) {
      if (m.index > last) {
        out.push({ kind: 'text', text: seg.text.slice(last, m.index) });
      }
      const label = (m[1] ?? m[2] ?? m[3] ?? '').trim();
      if (label) {
        out.push({ kind: 'tag', text: label });
      } else {
        out.push({ kind: 'text', text: m[0] });
      }
      last = m.index + m[0].length;
    }
    if (last < seg.text.length) {
      out.push({ kind: 'text', text: seg.text.slice(last) });
    }
  }
  return out;
}

/**
 * Parses a conversation-list preview into structured media badge, leading TTS prosody tags,
 * and normalized inline-markdown body text.
 */
export function parseSidebarRichPreview(input: {
  text?: string | null;
  lastEntry?:
    | { kind: 'text'; text: string }
    | { kind: 'attachment'; count: number; kinds: Array<{ kind: string; count: number }> }
    | null;
  lastMessagePreview?: string | null;
}): ParsedSidebarPreview {
  let mediaBadge: PreviewMediaBadge | undefined;
  let candidate = '';

  if (input.lastEntry?.kind === 'attachment') {
    const firstKind = input.lastEntry.kinds[0]?.kind;
    const count = input.lastEntry.count;
    mediaBadge = {
      kind: mapRawAttachmentKindToPreview(firstKind),
      ...(count > 1 ? { count } : {}),
    };
    const rawPreview = (input.lastMessagePreview ?? input.text ?? '').trim();
    if (rawPreview) {
      const stripped = parseLeadingMediaPrefix(rawPreview);
      candidate = stripped.rest.trim();
    }
  } else {
    const raw =
      (input.lastEntry?.kind === 'text' ? input.lastEntry.text : undefined) ??
      input.text ??
      input.lastMessagePreview ??
      '';
    const stripped = parseLeadingMediaPrefix(raw);
    if (stripped.badge) {
      mediaBadge = stripped.badge;
    }
    candidate = stripped.rest;
  }

  const normalizedPre = candidate.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, ' ').trimStart();
  const { toneTags, rest } = extractLeadingToneTags(normalizedPre, 2);
  const text = normalizeInlineRichPreview(rest);

  return {
    ...(mediaBadge ? { mediaBadge } : {}),
    toneTags,
    text,
  };
}

/** Strips common Markdown delimiters, think tags, and raw voice/prosody brackets for plain-text snippets. */
export function stripMarkdownForPreview(raw: string | null | undefined): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?|```/g, ' '))
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\n]*$/g, '$1');
  const mediaStripped = parseLeadingMediaPrefix(cleaned).rest;
  return mediaStripped
    .replace(INLINE_TONE_TAG_RE, ' ')
    .replace(/(^|\s)[>#*-]+(?=\s)/g, '$1')
    .replace(/(\*\*|__|\*|~~)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
