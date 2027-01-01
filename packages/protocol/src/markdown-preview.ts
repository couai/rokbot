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

const UNDERSCORE_WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

function isValidUnderscoreOpener(input: string, index: number, len: 1 | 2): boolean {
  const prev = input[index - 1];
  const next = input[index + len];
  if (prev && UNDERSCORE_WORD_CHAR_RE.test(prev)) return false;
  if (!next || /\s|_/.test(next)) return false;
  return true;
}

function isValidUnderscoreCloser(input: string, index: number, len: 1 | 2): boolean {
  const prev = input[index - 1];
  const next = input[index + len];
  if (!prev || /\s|_/.test(prev)) return false;
  if (next && UNDERSCORE_WORD_CHAR_RE.test(next)) return false;
  return true;
}

function balanceDoubleUnderscore(input: string): string {
  let open = false;
  let openIdx = -1;
  for (let i = 0; i < input.length; i += 1) {
    if (input[i] !== '_') continue;
    let runEnd = i;
    while (runEnd < input.length && input[runEnd] === '_') runEnd += 1;
    if (runEnd - i === 2) {
      if (!open && isValidUnderscoreOpener(input, i, 2)) {
        open = true;
        openIdx = i;
      } else if (open && isValidUnderscoreCloser(input, i, 2)) {
        open = false;
        openIdx = -1;
      }
    }
    i = runEnd - 1;
  }
  if (!open) return input;
  if (openIdx === input.length - 2) {
    return input.slice(0, -2).trimEnd();
  }
  return `${input}__`;
}

const BALANCE_BACKTICK_RE = /`/g;
const BALANCE_BOLD_RE = /\*\*/g;
const BALANCE_STRIKE_RE = /~~/g;
const PREVIEW_CACHE_LIMIT = 512;
const displaySegmentsCache = new Map<string, RichPreviewDisplaySegment[]>();
const sidebarRichPreviewCache = new Map<string, ParsedSidebarPreview>();

function lruGet<T>(map: Map<string, T>, key: string): T | undefined {
  const hit = map.get(key);
  if (hit === undefined) return undefined;
  map.delete(key);
  map.set(key, hit);
  return hit;
}

function lruSet<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > PREVIEW_CACHE_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function balanceTokenWithRegex(input: string, marker: string, re: RegExp): string {
  const count = (input.match(re) || []).length;
  if (count % 2 === 1) {
    if (input.endsWith(marker)) {
      return input.slice(0, -marker.length).trimEnd();
    }
    return `${input}${marker}`;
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
    .replace(/!\[([^\]]*)\]\([^)\n]*$/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\n]*$/g, '$1')
    .replace(/(^|\n)\s*\|?(?:\s*:?-+:?\s*\|)+\s*(?=\n|$)/g, ' ')
    .replace(/\s+\|\s+/g, ' ')
    .replace(/(^|\n)\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/g, '$1')
    .replace(/\*\*\*([^*\n]+?)\*\*\*/g, '**$1**')
    .replace(/\s+/g, ' ')
    .trim();

  text = balanceTokenWithRegex(text, '`', BALANCE_BACKTICK_RE);
  text = balanceTokenWithRegex(text, '**', BALANCE_BOLD_RE);
  text = balanceDoubleUnderscore(text);
  text = balanceTokenWithRegex(text, '~~', BALANCE_STRIKE_RE);
  text = balanceSingleAsterisk(text);
  return text.trim();
}

/** Parses normalized single-line Markdown into inline styled segments for Bot list previews. */
export function parseInlineRichSegments(
  raw: string | null | undefined,
  alreadyNormalized = false,
): InlineRichSegment[] {
  const clean = alreadyNormalized ? (raw ?? '') : normalizeInlineRichPreview(raw);
  if (!clean) return [];
  const out: InlineRichSegment[] = [];
  let plainStart = 0;
  let i = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      out.push({ kind: 'text', text: clean.slice(plainStart, end) });
    }
  };

  const findClosing = (from: number, marker: string, mode?: 'singleStar' | 1 | 2): number => {
    let idx = from;
    while (idx <= clean.length - marker.length) {
      if (clean[idx] === '\n') return -1;
      if (clean.startsWith(marker, idx)) {
        if (mode === 1 || mode === 2) {
          if (
            clean[idx - 1] !== '_' &&
            clean[idx + mode] !== '_' &&
            isValidUnderscoreCloser(clean, idx, mode)
          ) {
            return idx;
          }
        } else if (mode === 'singleStar') {
          if (clean[idx - 1] !== '*' && clean[idx + 1] !== '*') {
            return idx;
          }
        } else {
          return idx;
        }
      }
      idx += 1;
    }
    return -1;
  };

  while (i < clean.length) {
    const ch = clean[i]!;
    if (ch === '`') {
      const close = clean.indexOf('`', i + 1);
      if (close > i + 1) {
        flushPlain(i);
        out.push({ kind: 'code', text: clean.slice(i + 1, close) });
        i = close + 1;
        plainStart = i;
        continue;
      }
    } else if (clean.startsWith('**', i)) {
      const close = findClosing(i + 2, '**');
      if (close > i + 2) {
        flushPlain(i);
        out.push({ kind: 'bold', text: clean.slice(i + 2, close) });
        i = close + 2;
        plainStart = i;
        continue;
      }
    } else if (
      clean.startsWith('__', i) &&
      clean[i - 1] !== '_' &&
      clean[i + 2] !== '_' &&
      isValidUnderscoreOpener(clean, i, 2)
    ) {
      const close = findClosing(i + 2, '__', 2);
      if (close > i + 2) {
        flushPlain(i);
        out.push({ kind: 'bold', text: clean.slice(i + 2, close) });
        i = close + 2;
        plainStart = i;
        continue;
      }
    } else if (clean.startsWith('~~', i)) {
      const close = findClosing(i + 2, '~~');
      if (close > i + 2) {
        flushPlain(i);
        out.push({ kind: 'strike', text: clean.slice(i + 2, close) });
        i = close + 2;
        plainStart = i;
        continue;
      }
    } else if (ch === '*' && clean[i - 1] !== '*' && clean[i + 1] !== '*') {
      const close = findClosing(i + 1, '*', 'singleStar');
      if (close > i + 1) {
        flushPlain(i);
        out.push({ kind: 'italic', text: clean.slice(i + 1, close) });
        i = close + 1;
        plainStart = i;
        continue;
      }
    } else if (
      ch === '_' &&
      clean[i - 1] !== '_' &&
      clean[i + 1] !== '_' &&
      isValidUnderscoreOpener(clean, i, 1)
    ) {
      const close = findClosing(i + 1, '_', 1);
      if (close > i + 1) {
        flushPlain(i);
        out.push({ kind: 'italic', text: clean.slice(i + 1, close) });
        i = close + 1;
        plainStart = i;
        continue;
      }
    }
    i += 1;
  }
  flushPlain(clean.length);
  return out;
}

/** Splits inline rich segments further by turning mid-sentence TTS prosody tags into subtle `tag` pills. */
export function parseRichPreviewDisplaySegments(
  raw: string | null | undefined,
  alreadyNormalized = false,
): RichPreviewDisplaySegment[] {
  if (!raw) return [];
  const cacheKey = `${alreadyNormalized ? '1' : '0'}:${raw}`;
  const cached = lruGet(displaySegmentsCache, cacheKey);
  if (cached) return cached;
  const base = parseInlineRichSegments(raw, alreadyNormalized);
  if (base.length === 0) {
    lruSet(displaySegmentsCache, cacheKey, base);
    return base;
  }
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
  lruSet(displaySegmentsCache, cacheKey, out);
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
  const entryKey =
    input.lastEntry?.kind === 'attachment'
      ? `a:${input.lastEntry.count}:${input.lastEntry.kinds.map((k) => `${k.kind}=${k.count}`).join(',')}`
      : input.lastEntry?.kind === 'text'
        ? `t:${input.lastEntry.text}`
        : 'n';
  const cacheKey = `${entryKey}\u0000${input.text ?? ''}\u0000${input.lastMessagePreview ?? ''}`;
  const cached = lruGet(sidebarRichPreviewCache, cacheKey);
  if (cached) return cached;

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

  const result: ParsedSidebarPreview = {
    ...(mediaBadge ? { mediaBadge } : {}),
    toneTags,
    text,
  };
  lruSet(sidebarRichPreviewCache, cacheKey, result);
  return result;
}

/** Strips common Markdown delimiters, think tags, and raw voice/prosody brackets for plain-text snippets. */
export function stripMarkdownForPreview(raw: string | null | undefined): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?|```/g, ' '))
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)\n]*$/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\n]*$/g, '$1');
  const mediaStripped = parseLeadingMediaPrefix(cleaned).rest
    .replace(INLINE_TONE_TAG_RE, ' ')
    .replace(/(^|\n)[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+[.)][ \t]+)/g, '$1');
  return parseInlineRichSegments(mediaStripped)
    .map((seg) => seg.text)
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Formats notification body text for plain-text system notification banners
 * (Web Notification API, Desktop toasts/OS alerts, APNs/FCM push payloads).
 * Strips Markdown syntax cleanly (including half-truncated markers) and falls back safely.
 */
export function formatNotificationBannerBody(
  raw: string | null | undefined,
  fallback = '',
): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    const stripped = stripMarkdownForPreview(raw);
    if (stripped) return stripped;
    const withoutThink = raw
      .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return withoutThink || fallback;
  } catch {
    return raw.replace(/\s+/g, ' ').trim() || fallback;
  }
}
