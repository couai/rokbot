import 'katex/dist/katex.min.css';
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Globe,
  Info,
  Lightbulb,
  Link2,
  ListOrdered,
  Maximize2,
  MessageSquare,
  Reply,
  ShieldAlert,
  Sparkles,
  WrapText,
} from 'lucide-react';
import { parseRokBotInAppUri, type AgentSummary } from '@rokbot/protocol';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi } from '@/lib/i18n';
import { getSafeHttpUrl } from '@/lib/url-safety';
import {
  clearLinkFaviconCacheForTesting,
  getSafeOrigin,
  seedOriginFavicon,
  useVerifiedFavicon,
} from '@/lib/link-favicon';
import {
  copyImageSrcToClipboard,
  downloadMediaFromUrl,
  useMediaTouchLongPress,
} from '@/lib/media-actions';
import {
  appendThumbnailWidthParam,
  computeConstrainedImageBox,
  getCachedMediaDims,
  isImageSrcLoaded,
  markImageSrcLoaded,
  setCachedMediaDims,
} from '@/lib/media-cache';
import { MediaContextMenu } from './MediaContextMenu';
import { dispatchRokBotOAuthCallbackUrl } from '@/lib/oauth-flow';
import {
  buildActivePluginDeepLinkRules,
  isPluginScopedLink,
  matchActivePluginDeepLink,
  openPluginDeepLink,
  type ActivePluginDeepLinkRule,
} from '@/lib/plugin-deeplink';
import { usePluginRuntime } from '@/components/plugins/PluginSlotRenderer';
import { useViewportMediaVisible } from '@/lib/viewport-lazy';
import { useRosterStore } from '@/stores/roster-store';
import {
  registerWorkspaceCacheCleaner,
  selectEffectiveTheme,
  useSessionStore,
} from '@/stores/session-store';
import { useUiStore, type RightPanelTab, type SettingsAnchor } from '@/stores/ui-store';
import { api } from '@/transport/api-client';
import { openHostAdminUrl } from '@/transport/desktop-bridge';
import { Modal } from '@/components/common/Modal';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import { renderTextWithBotChips } from './InlineBotChip';

type ShikiHighlighter = {
  codeToHtml: (code: string, options: { lang: string; theme: string }) => string;
  getLoadedLanguages: () => string[];
  loadLanguage: (lang: string) => Promise<void>;
};

const LANG_ALIASES: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  py3: 'python',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  fish: 'bash',
  console: 'bash',
  yml: 'yaml',
  md: 'markdown',
  rs: 'rust',
  kt: 'kotlin',
  kts: 'kotlin',
  rb: 'ruby',
  cs: 'csharp',
  'c#': 'csharp',
  'c++': 'cpp',
  cc: 'cpp',
  hpp: 'cpp',
  h: 'c',
  objc: 'objective-c',
  dockerfile: 'docker',
  jsonc: 'json',
  json5: 'json',
  golang: 'go',
  txt: 'text',
  plaintext: 'text',
};

export function normalizeCodeLanguage(raw: string): string {
  const cleaned = raw.toLowerCase().trim();
  if (!cleaned) return 'text';
  return LANG_ALIASES[cleaned] ?? cleaned;
}

interface MarkdownFenceState {
  char: string;
  len: number;
}

function stepMarkdownFenceState(trimmed: string, fence: MarkdownFenceState): boolean {
  if (!fence.char) {
    const openFence = /^(```+|~~~+)/.exec(trimmed);
    if (openFence) {
      const marker = openFence[1]![0]!;
      const info = trimmed.slice(openFence[1]!.length);
      if (marker !== '`' || !info.includes('`')) {
        fence.char = marker;
        fence.len = openFence[1]!.length;
        return true;
      }
    }
    return false;
  }
  const closeRe = fence.char === '`' ? /^(`+)\s*$/ : /^(~+)\s*$/;
  const closeFence = closeRe.exec(trimmed);
  if (closeFence && closeFence[1]!.length >= fence.len) {
    fence.char = '';
    fence.len = 0;
  }
  return true;
}

/** Closes any unclosed fenced code block during live streaming so syntax highlighting stays clean. */
export function normalizeStreamingMarkdown(content: string, streaming: boolean): string {
  if (!streaming || !content) return content;
  const fence: MarkdownFenceState = { char: '', len: 0 };
  const n = content.length;
  let lineStart = 0;
  while (lineStart <= n) {
    const nlIdx = content.indexOf('\n', lineStart);
    const lineEnd = nlIdx < 0 ? n : nlIdx;
    // Fast-path: fences start with up to 3 spaces/tabs followed by ``` or ~~~ (unless closing an open fence)
    if (fence.char || content.includes('```', lineStart) || content.includes('~~~', lineStart)) {
      const trimmed = content.slice(lineStart, lineEnd).trim();
      stepMarkdownFenceState(trimmed, fence);
    }
    if (nlIdx < 0) break;
    lineStart = nlIdx + 1;
  }
  if (fence.char && fence.len >= 3) {
    return `${content}\n${fence.char.repeat(fence.len)}`;
  }
  return content;
}

export interface ExtractedThinking {
  thinkingBlocks: Array<{ text: string; isStreamingOpen: boolean }>;
  body: string;
}

const THINK_XML_TAGS = [
  'think',
  'thinking',
  'thought',
  'reasoning',
  'antthinking',
  'inner_monologue',
  'reflection',
  'scratchpad',
] as const;

const THINK_SPECIAL_DELIMITERS: ReadonlyArray<readonly [string, string]> = [
  ['<|thought|>', '<|/thought|>'],
  ['<|think|>', '<|/think|>'],
  ['<|begin_of_thought|>', '<|end_of_thought|>'],
];

const MAX_THINK_OPEN_TAG_LEN = 64;

function isThinkAttrWs(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

function matchThinkOpenTag(raw: string, start: number): { end: number; closeTag: string } | null {
  const lower = raw.slice(start, start + MAX_THINK_OPEN_TAG_LEN).toLowerCase();
  for (const [open, close] of THINK_SPECIAL_DELIMITERS) {
    if (lower.startsWith(open)) {
      return { end: start + open.length, closeTag: close };
    }
  }
  if (lower[0] !== '<' || lower[1] === '/') return null;
  for (const tag of THINK_XML_TAGS) {
    const prefix = `<${tag}`;
    if (!lower.startsWith(prefix)) continue;
    const afterCh = lower[prefix.length];
    if (afterCh === '>') {
      return { end: start + prefix.length + 1, closeTag: `</${tag}>` };
    }
    if (!afterCh || !isThinkAttrWs(afterCh)) continue;
    for (let p = prefix.length + 1; p < lower.length; p += 1) {
      const c = lower[p]!;
      if (c === '<') return null;
      if (c === '>') {
        return { end: start + p + 1, closeTag: `</${tag}>` };
      }
    }
    return null;
  }
  return null;
}

function matchThinkCloseTag(raw: string, start: number): { end: number; closeTag: string } | null {
  const lower = raw.slice(start, start + MAX_THINK_OPEN_TAG_LEN).toLowerCase();
  for (const [, close] of THINK_SPECIAL_DELIMITERS) {
    if (lower.startsWith(close)) return { end: start + close.length, closeTag: close };
  }
  if (!lower.startsWith('</')) return null;
  for (const tag of THINK_XML_TAGS) {
    const stem = `</${tag}`;
    if (!lower.startsWith(stem)) continue;
    let p = stem.length;
    while (p < lower.length && isThinkAttrWs(lower[p]!)) p += 1;
    if (lower[p] === '>') return { end: start + p + 1, closeTag: `</${tag}>` };
  }
  return null;
}

const THINK_ANY_TAG_RE =
  /<\/?(?:think|thinking|thought|reasoning|antthinking|inner_monologue|reflection|scratchpad)(?:[\s>]|$)|<\|(?:\/?thought|\/?think|begin_of_thought|end_of_thought)\|>/i;
const THINK_CLOSE_TAG_RE =
  /<\/(?:think|thinking|thought|reasoning|antthinking|inner_monologue|reflection|scratchpad)(?:[\s>]|$)|<\|(?:\/thought|\/think|end_of_thought)\|>/i;

function findThinkCloseTag(
  rawLower: string,
  fromIndex: number,
  closeTag: string,
): { start: number; end: number } | null {
  if (closeTag.startsWith('<|')) {
    const idx = rawLower.indexOf(closeTag, fromIndex);
    return idx >= 0 ? { start: idx, end: idx + closeTag.length } : null;
  }
  const stem = closeTag.slice(0, -1);
  let searchFrom = fromIndex;
  while (searchFrom < rawLower.length) {
    const idx = rawLower.indexOf(stem, searchFrom);
    if (idx < 0) return null;
    let p = idx + stem.length;
    while (p < rawLower.length && isThinkAttrWs(rawLower[p]!)) p += 1;
    if (rawLower[p] === '>') return { start: idx, end: p + 1 };
    searchFrom = idx + 1;
  }
  return null;
}

/**
 * Strips `<think>`, `<thinking>`, `<thought>`, `<reasoning>`, `<antThinking>`,
 * `<inner_monologue>`, `<reflection>`, `<scratchpad>`, optional attributes, and
 * `<|thought|>`, `<|think|>`, `<|begin_of_thought|>` blocks (including unclosed
 * streaming blocks and prefill-opened orphan leading closing tags) outside Markdown
 * code fences and inline code spans.
 */
export function stripThinkingTags(raw: string): string {
  if (!raw || !raw.includes('<') || !THINK_ANY_TAG_RE.test(raw)) return raw;
  const outParts: string[] = [];
  let lastCopied = 0;
  let i = 0;
  const n = raw.length;
  let rawLower: string | null = null;
  const fence: MarkdownFenceState = { char: '', len: 0 };
  let inlineBackticks = 0;
  let atLineStart = true;
  let seenClosedBlock = false;
  let outEndsWithNewline = true;

  const appendSlice = (start: number, end: number) => {
    if (end <= start) return;
    outParts.push(raw.slice(start, end));
    const lastCh = raw[end - 1];
    outEndsWithNewline = lastCh === '\n' || lastCh === '\r';
  };

  while (i < n) {
    if (atLineStart) {
      let ws = i;
      while (ws < n && (raw[ws] === ' ' || raw[ws] === '\t') && ws - i < 3) ws += 1;
      if (ws < n && (raw[ws] === '`' || raw[ws] === '~')) {
        const fc = raw[ws]!;
        let fe = ws;
        while (fe < n && raw[fe] === fc) fe += 1;
        const flen = fe - ws;
        if (flen >= 3) {
          const nlIdx = raw.indexOf('\n', fe);
          const lineEnd = nlIdx < 0 ? n : nlIdx + 1;
          if (!fence.char) {
            fence.char = fc;
            fence.len = flen;
            inlineBackticks = 0;
          } else if (fence.char === fc && flen >= fence.len && !raw.slice(fe, lineEnd).trim()) {
            fence.char = '';
            fence.len = 0;
          }
          i = lineEnd;
          atLineStart = true;
          outEndsWithNewline = true;
          continue;
        }
      }
    }

    const ch = raw[i]!;
    if (fence.char) {
      const nlIdx = raw.indexOf('\n', i);
      const lineEnd = nlIdx < 0 ? n : nlIdx + 1;
      i = lineEnd;
      atLineStart = true;
      outEndsWithNewline = true;
      continue;
    }

    if (ch === '`') {
      let end = i;
      while (end < n && raw[end] === '`') end += 1;
      const count = end - i;
      if (inlineBackticks === 0) inlineBackticks = count;
      else if (inlineBackticks === count) inlineBackticks = 0;
      atLineStart = false;
      outEndsWithNewline = false;
      i = end;
      continue;
    }

    if (inlineBackticks === 0 && ch === '<') {
      const openMatch = matchThinkOpenTag(raw, i);
      if (openMatch) {
        appendSlice(lastCopied, i);
        if (rawLower === null) rawLower = raw.toLowerCase();
        const closeMatch = findThinkCloseTag(rawLower, openMatch.end, openMatch.closeTag);
        if (closeMatch) {
          seenClosedBlock = true;
          let nextIdx = closeMatch.end;
          const isOutEmpty = outParts.length === 0;
          while (nextIdx < n && isThinkAttrWs(raw[nextIdx]!)) {
            if (!isOutEmpty && !outEndsWithNewline) break;
            nextIdx += 1;
          }
          lastCopied = nextIdx;
          i = nextIdx;
          atLineStart = isOutEmpty || outEndsWithNewline;
        } else {
          lastCopied = n;
          i = n;
        }
        continue;
      }
      const closeMatch = matchThinkCloseTag(raw, i);
      if (closeMatch !== null) {
        appendSlice(lastCopied, i);
        let nextIdx = closeMatch.end;
        if (!seenClosedBlock) {
          outParts.length = 0;
          outEndsWithNewline = true;
          seenClosedBlock = true;
          fence.char = '';
          fence.len = 0;
          inlineBackticks = 0;
          while (nextIdx < n && isThinkAttrWs(raw[nextIdx]!)) {
            nextIdx += 1;
          }
          atLineStart = true;
        }
        lastCopied = nextIdx;
        i = nextIdx;
        continue;
      }
    }

    atLineStart = ch === '\n' || ch === '\r';
    outEndsWithNewline = atLineStart;
    i += 1;
  }

  appendSlice(lastCopied, n);
  const out = outParts.join('');
  return out.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
}

/** Strips internal thinking/reasoning blocks outside code fences and inline code (never renders accordions in chat). */
export function extractThinkingBlocks(content: string, _streaming: boolean): ExtractedThinking {
  return { thinkingBlocks: [], body: stripThinkingTags(content) };
}

export interface MarkdownSegment {
  type: 'markdown' | 'table';
  content: string;
}

const GFM_TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$|^\s*\|\s*:?-{3,}:?\s*\|\s*$/;

/**
 * Splits markdown into prose segments and standalone GFM table segments (ignoring fenced code blocks)
 * so tables can be extracted outside the assistant text bubble into standalone TableCard containers.
 */
export function splitMarkdownTableSegments(markdown: string): MarkdownSegment[] {
  if (!markdown || !markdown.includes('|')) {
    return markdown ? [{ type: 'markdown', content: markdown }] : [];
  }

  const lines = markdown.split('\n');
  const segments: MarkdownSegment[] = [];
  let proseBuf: string[] = [];
  let inFence = false;
  let fenceMarker = '';
  let fenceLen = 0;

  const flushProse = () => {
    const joined = proseBuf.join('\n').trim();
    if (joined) segments.push({ type: 'markdown', content: joined });
    proseBuf = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!inFence) {
      const openFence = /^(```+|~~~+)/.exec(trimmed);
      if (openFence) {
        const marker = openFence[1]![0]!;
        const info = trimmed.slice(openFence[1]!.length);
        if (marker !== '`' || !info.includes('`')) {
          inFence = true;
          fenceMarker = marker;
          fenceLen = openFence[1]!.length;
          proseBuf.push(line);
          continue;
        }
      }
    } else {
      const closeRe = fenceMarker === '`' ? /^(`+)\s*$/ : /^(~+)\s*$/;
      const closeFence = closeRe.exec(trimmed);
      if (closeFence && closeFence[1]!.length >= fenceLen) {
        inFence = false;
        fenceMarker = '';
        fenceLen = 0;
      }
      proseBuf.push(line);
      continue;
    }

    const nextLine = i + 1 < lines.length ? lines[i + 1]! : '';
    if (line.includes('|') && GFM_TABLE_SEP_RE.test(nextLine)) {
      flushProse();
      const tableLines = [line, nextLine];
      let j = i + 2;
      while (j < lines.length) {
        const row = lines[j]!;
        if (!row.trim() || !row.includes('|')) break;
        if (/^\s*(?:```|~~~)/.test(row)) break;
        tableLines.push(row);
        j += 1;
      }
      segments.push({ type: 'table', content: tableLines.join('\n') });
      i = j - 1;
      continue;
    }

    proseBuf.push(line);
  }

  flushProse();
  return segments;
}

export type MarkdownBubbleSegment =
  | MarkdownSegment
  | { type: 'image'; alt: string; src: string };

const STANDALONE_MD_IMAGE_RE = /^\s*!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)\s*$/;

/**
 * Splits markdown into prose segments, standalone GFM table segments, and standalone image
 * segments (ignoring fenced code blocks) so tables and standalone images can render outside
 * the assistant text bubble with independent context menus / long-press actions.
 */
export function splitMarkdownBubbleSegments(markdown: string): MarkdownBubbleSegment[] {
  const baseSegments = splitMarkdownTableSegments(markdown);
  const out: MarkdownBubbleSegment[] = [];

  for (const seg of baseSegments) {
    if (seg.type !== 'markdown') {
      out.push(seg);
      continue;
    }
    const lines = seg.content.split('\n');
    let proseBuf: string[] = [];
    let inFence = false;
    let fenceMarker = '';
    let fenceLen = 0;

    const flushProse = () => {
      const joined = proseBuf.join('\n').trim();
      if (joined) out.push({ type: 'markdown', content: joined });
      proseBuf = [];
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (!inFence) {
        const openFence = /^(```+|~~~+)/.exec(trimmed);
        if (openFence) {
          const marker = openFence[1]![0]!;
          const info = trimmed.slice(openFence[1]!.length);
          if (marker !== '`' || !info.includes('`')) {
            inFence = true;
            fenceMarker = marker;
            fenceLen = openFence[1]!.length;
            proseBuf.push(line);
            continue;
          }
        }
      } else {
        const closeRe = fenceMarker === '`' ? /^(`+)\s*$/ : /^(~+)\s*$/;
        const closeFence = closeRe.exec(trimmed);
        if (closeFence && closeFence[1]!.length >= fenceLen) {
          inFence = false;
          fenceMarker = '';
          fenceLen = 0;
        }
        proseBuf.push(line);
        continue;
      }

      const imgMatch = STANDALONE_MD_IMAGE_RE.exec(line);
      if (imgMatch) {
        flushProse();
        out.push({
          type: 'image',
          alt: imgMatch[1] || 'Image',
          src: imgMatch[2]!,
        });
        continue;
      }

      proseBuf.push(line);
    }

    flushProse();
  }

  return out;
}

let highlighterPromise: Promise<ShikiHighlighter | null> | null = null;

export function getHighlighter(): Promise<ShikiHighlighter | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  if (!highlighterPromise) {
    highlighterPromise = import('shiki')
      .then((mod) =>
        mod.createHighlighter({
          themes: ['github-light', 'github-dark'],
          langs: [
            'typescript',
            'javascript',
            'tsx',
            'jsx',
            'json',
            'bash',
            'python',
            'markdown',
            'css',
            'html',
            'yaml',
            'sql',
            'go',
            'rust',
            'swift',
            'kotlin',
          ],
        }) as unknown as ShikiHighlighter,
      )
      .catch(() => null);
  }
  return highlighterPromise;
}

const MAX_SHIKI_CACHE = 256;
const shikiHtmlCache = new Map<string, string>();

function shikiCacheKey(
  code: string,
  normLang: string,
  theme: 'github-light' | 'github-dark',
): string {
  return `${theme}|${normLang}|${code.length}|${code}`;
}

export function getCachedHighlightedHtml(
  code: string,
  language: string,
  theme: 'github-light' | 'github-dark',
): string | null {
  const normLang = normalizeCodeLanguage(language);
  if (normLang === 'text' || code.length > 24_000) return null;
  const key = shikiCacheKey(code, normLang, theme);
  const hit = shikiHtmlCache.get(key);
  if (hit !== undefined) {
    // Refresh LRU order
    shikiHtmlCache.delete(key);
    shikiHtmlCache.set(key, hit);
    return hit;
  }
  return null;
}

function isCoarseTouchDevice(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(hover: none) and (pointer: coarse)')?.matches)
  );
}

export async function highlightCodeToHtml(
  code: string,
  language: string,
  theme: 'github-light' | 'github-dark',
): Promise<string | null> {
  const normLang = normalizeCodeLanguage(language);
  if (normLang === 'text') return null;
  const cached = getCachedHighlightedHtml(code, normLang, theme);
  if (cached !== null) return cached;
  const hl = await getHighlighter();
  if (!hl) return null;
  try {
    if (!hl.getLoadedLanguages().includes(normLang)) {
      await hl.loadLanguage(normLang).catch(() => undefined);
    }
    const loaded = hl.getLoadedLanguages().includes(normLang) ? normLang : 'text';
    const html = hl.codeToHtml(code, { lang: loaded, theme });
    if (code.length <= 24_000) {
      const key = shikiCacheKey(code, normLang, theme);
      shikiHtmlCache.set(key, html);
      while (shikiHtmlCache.size > MAX_SHIKI_CACHE) {
        const oldest = shikiHtmlCache.keys().next().value;
        if (oldest === undefined) break;
        shikiHtmlCache.delete(oldest);
      }
    }
    return html;
  } catch {
    return null;
  }
}

type WordSegmenterLike = { segment: (input: string) => Iterable<{ segment: string }> };
const WORD_SEGMENTER: WordSegmenterLike | null = (() => {
  const IntlAny = Intl as unknown as {
    Segmenter?: new (
      locale?: string,
      opts?: { granularity: 'grapheme' | 'word' | 'sentence' },
    ) => WordSegmenterLike;
  };
  if (typeof Intl !== 'undefined' && typeof IntlAny.Segmenter === 'function') {
    try {
      return new IntlAny.Segmenter(undefined, { granularity: 'word' });
    } catch {
      return null;
    }
  }
  return null;
})();

interface MdastNodeLike {
  type: string;
  value?: unknown;
  children?: MdastNodeLike[];
}

const BR_ONLY_HTML_RE = /^(?:<br\s*\/?>\s*)+$/i;
const BR_TAG_GLOBAL_RE = /<br\s*\/?>/gi;

/**
 * Converts safe bare `<br>` / `<br/>` / `<br />` HTML nodes in mdast into standard
 * `break` nodes without enabling `rehype-raw`, keeping arbitrary raw HTML escaped
 * and leaving code spans, fenced code blocks, and `<br>` tags with attributes untouched.
 */
function remarkHtmlBr() {
  return (tree: MdastNodeLike) => {
    const visit = (node: MdastNodeLike) => {
      if (!Array.isArray(node.children)) return;
      for (let i = 0; i < node.children.length; i += 1) {
        const child = node.children[i];
        if (child && child.type === 'html' && typeof child.value === 'string') {
          const trimmed = child.value.trim();
          if (BR_ONLY_HTML_RE.test(trimmed)) {
            const count = trimmed.match(BR_TAG_GLOBAL_RE)?.length ?? 1;
            const breaks: MdastNodeLike[] = Array.from({ length: count }, () => ({ type: 'break' }));
            node.children.splice(i, 1, ...breaks);
            i += breaks.length - 1;
            continue;
          }
        }
        if (child) visit(child);
      }
    };
    visit(tree);
  };
}

interface MicromarkPointLike {
  offset: number;
}

interface MicromarkTokenLike {
  type: string;
  start: MicromarkPointLike;
  end: MicromarkPointLike;
}

type MicromarkEventLike = [string, MicromarkTokenLike, unknown];

interface MicromarkTokenizerContextLike {
  previous?: number | null;
  events: MicromarkEventLike[];
  sliceSerialize: (token: { start: MicromarkPointLike; end: MicromarkPointLike }) => string;
}

interface MicromarkConstructLike {
  tokenize?: (
    this: MicromarkTokenizerContextLike,
    effects: unknown,
    ok: (code: number | null) => unknown,
    nok: (code: number | null) => unknown,
  ) => unknown;
}

function isAsciiAlnumOrUnderscoreCode(code: number | null | undefined): boolean {
  if (code === null || code === undefined || code < 0) return false;
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 // _
  );
}

/**
 * Guards single-dollar `$...$` inline math so shell/env variables (`$MIMO_TOKEN ... $MIMO_API_KEY`),
 * currency amounts (`$10 ... $20`), and CJK prose spanning unrelated `$` signs are never fed into
 * KaTeX (where `_` becomes a subscript and letters render as math italics), while keeping `$$...$$`
 * and genuine inline math (`$x^2 + y^2 = z^2$`, `$\text{...}$`) intact.
 */
function isLikelySingleDollarMath(
  prevCode: number | null | undefined,
  inner: string,
  nextCode: number | null | undefined,
): boolean {
  if (!inner) return false;
  if (isAsciiAlnumOrUnderscoreCode(prevCode) || isAsciiAlnumOrUnderscoreCode(nextCode)) {
    return false;
  }
  if (/^\s|\s$/.test(inner)) {
    return false;
  }
  if (/^[\d.,\s]+$/.test(inner)) {
    return false;
  }
  if (/^[A-Z][A-Z0-9_]*_[A-Z0-9_]+$/.test(inner)) {
    return false;
  }
  if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(inner) && !/\\[A-Za-z]+/.test(inner)) {
    return false;
  }
  return true;
}

function remarkSafeMath(this: unknown) {
  (remarkMath as (this: unknown) => void).call(this);
  const self = this as {
    data?: () => {
      micromarkExtensions?: Array<{ text?: Record<number, MicromarkConstructLike> }>;
    };
  };
  const extensions = self.data?.()?.micromarkExtensions;
  const mathExt = extensions?.[extensions.length - 1];
  const mathTextConstruct = mathExt?.text?.[36];
  const origTokenize = mathTextConstruct?.tokenize;
  if (!mathTextConstruct || typeof origTokenize !== 'function') return;

  mathTextConstruct.tokenize = function safeMathTextTokenize(effects, ok, nok) {
    const startEventIdx = this.events.length;
    const prevCode = this.previous;
    const safeOk = (code: number | null) => {
      let openSeqToken: MicromarkTokenLike | undefined;
      let closeSeqToken: MicromarkTokenLike | undefined;
      for (let i = startEventIdx; i < this.events.length; i += 1) {
        const [kind, tok] = this.events[i]!;
        if (tok.type !== 'mathTextSequence') continue;
        if (kind === 'exit' && !openSeqToken) openSeqToken = tok;
        if (kind === 'enter') closeSeqToken = tok;
      }
      if (openSeqToken && closeSeqToken) {
        const openLen = openSeqToken.end.offset - openSeqToken.start.offset;
        if (openLen === 1) {
          const inner = this.sliceSerialize({
            start: openSeqToken.end,
            end: closeSeqToken.start,
          });
          if (!isLikelySingleDollarMath(prevCode, inner, code)) {
            return nok(code);
          }
        }
      }
      return ok(code);
    };
    return origTokenize.call(this, effects, safeOk, nok);
  };
}

const REMARK_PLUGINS_BASE = [remarkGfm, remarkHtmlBr];
const REMARK_PLUGINS_MATH = [remarkGfm, remarkSafeMath, remarkHtmlBr];
const REHYPE_PLUGINS_BASE = [] as const;
const REHYPE_PLUGINS_MATH = [[rehypeKatex, { strict: false, throwOnError: false }]] as const;
const EMPTY_AGENTS_MD: AgentSummary[] = [];

let lastRosterAgentsRef: readonly AgentSummary[] | null = null;
let lastStableMarkdownAgents: AgentSummary[] = EMPTY_AGENTS_MD;

function areAgentVisualIdentitiesEqual(
  prev: readonly AgentSummary[],
  next: readonly AgentSummary[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a === b) continue;
    const ea = a as { avatarStyle?: string; avatarVersion?: string | number | null };
    const eb = b as { avatarStyle?: string; avatarVersion?: string | number | null };
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      (a.avatarColor ?? '') !== (b.avatarColor ?? '') ||
      (a.avatarShape ?? '') !== (b.avatarShape ?? '') ||
      (ea.avatarStyle ?? '') !== (eb.avatarStyle ?? '') ||
      (a.avatarUrl ?? '') !== (b.avatarUrl ?? '') ||
      (ea.avatarVersion ?? '') !== (eb.avatarVersion ?? '')
    ) {
      return false;
    }
  }
  return true;
}

function selectStableMarkdownAgents(s: { agents: AgentSummary[] }): AgentSummary[] {
  const raw = s.agents;
  if (raw.length === 0) {
    lastRosterAgentsRef = raw;
    lastStableMarkdownAgents = EMPTY_AGENTS_MD;
    return EMPTY_AGENTS_MD;
  }
  if (raw === lastRosterAgentsRef) {
    return lastStableMarkdownAgents;
  }
  if (areAgentVisualIdentitiesEqual(lastStableMarkdownAgents, raw)) {
    lastRosterAgentsRef = raw;
    return lastStableMarkdownAgents;
  }
  lastRosterAgentsRef = raw;
  lastStableMarkdownAgents = raw;
  return lastStableMarkdownAgents;
}

function hasMathDelimiters(text: string): boolean {
  return text.includes('$') || text.includes('\\(') || text.includes('\\[');
}

function mdUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (
    /^(?:rokbot|rokbot-local|grokbot|sand|canvas):\/\//i.test(trimmed) ||
    /^(?:sand-workflow|sand-skill|sand-msg|mailto|tel):/i.test(trimmed) ||
    /^#?cnv-[A-Za-z0-9_-]{2,64}$/i.test(trimmed)
  ) {
    return trimmed;
  }
  return defaultUrlTransform(url);
}

const URL_LIKE_DEST_RE = /^(?:<[^>]+>|[a-z][a-z0-9+.-]*:\/\/|mailto:|tel:|\/|\.\.?\/|#)/i;
const REF_DEF_LINE_RE = /^( {0,3})\[([^\]\n]+)\]:([ \t]+)(\S.*)$/;

/**
 * Finds the first safe `\n\n` boundary in `text` between `minOffset` and `maxOffset`
 * outside fenced code blocks, `$$` display math blocks, unclosed thinking tags, and
 * unescaped candidate link reference definitions. Returns `-1` if none is safe.
 */
export function findSafeStreamingSplitEnd(text: string, minOffset: number, maxOffset: number): number {
  if (maxOffset < minOffset) return -1;
  const n = text.length;
  const fence: MarkdownFenceState = { char: '', len: 0 };
  let inMath = false;
  let inThinkCloseTag: string | null = null;
  let inlineBackticks = 0;
  let hasCandidateRefDef = false;
  let lineStart = 0;

  while (lineStart <= n && lineStart <= maxOffset) {
    const nlIdx = text.indexOf('\n', lineStart);
    const lineEnd = nlIdx < 0 ? n : nlIdx;
    const line = text.slice(lineStart, lineEnd);

    let isFenceLine = false;
    if (fence.char || line.includes('```') || line.includes('~~~')) {
      isFenceLine = stepMarkdownFenceState(line.trim(), fence);
    }

    if (!isFenceLine) {
      if (line.includes(']:')) {
        const m = REF_DEF_LINE_RE.exec(line);
        if (m) {
          const dest = m[4]!.trimStart();
          const firstToken = dest.split(/\s+/)[0] ?? '';
          if (!URL_LIKE_DEST_RE.test(firstToken)) {
            hasCandidateRefDef = true;
          }
        }
      }
      if (line.includes('$$')) {
        for (let i = 0; i < line.length - 1; i += 1) {
          if (line[i] === '$' && line[i + 1] === '$' && (i === 0 || line[i - 1] !== '\\')) {
            inMath = !inMath;
            i += 1;
          }
        }
      }
      if (line.includes('<') || line.includes('`')) {
        for (let i = 0; i < line.length; i += 1) {
          const ch = line[i]!;
          if (ch === '`') {
            let end = i;
            while (end < line.length && line[end] === '`') end += 1;
            const count = end - i;
            if (inlineBackticks === 0) inlineBackticks = count;
            else if (inlineBackticks === count) inlineBackticks = 0;
            i = end - 1;
            continue;
          }
          if (inlineBackticks === 0 && ch === '<') {
            if (!inThinkCloseTag) {
              const openMatch = matchThinkOpenTag(line, i);
              if (openMatch) {
                inThinkCloseTag = openMatch.closeTag;
                i = openMatch.end - 1;
              }
            } else {
              const closeMatch = matchThinkCloseTag(line, i);
              if (closeMatch && closeMatch.closeTag === inThinkCloseTag) {
                inThinkCloseTag = null;
                i = closeMatch.end - 1;
              }
            }
          }
        }
      }
    }

    if (
      nlIdx >= minOffset &&
      nlIdx <= maxOffset &&
      nlIdx + 1 < n &&
      text[nlIdx + 1] === '\n' &&
      !fence.char &&
      !inMath &&
      !inThinkCloseTag &&
      !hasCandidateRefDef
    ) {
      return nlIdx;
    }

    if (nlIdx < 0) break;
    lineStart = nlIdx + 1;
  }

  return -1;
}

/** Segments text into word/grapheme tokens using cached Intl.Segmenter for smooth streaming reveal. */
export function segmentStreamingWords(text: string): string[] {
  if (!text) return [];
  if (WORD_SEGMENTER) {
    const out: string[] = [];
    for (const part of WORD_SEGMENTER.segment(text)) {
      out.push(part.segment);
    }
    return out;
  }
  return text.match(/\S+\s*|\s+/g) ?? [text];
}

const StreamingWordReveal: React.FC<{ text: string }> = ({ text }) => {
  const settledLenRef = useRef(0);
  const settledLen = Math.min(settledLenRef.current, text.length);

  useEffect(() => {
    settledLenRef.current = text.length;
  }, [text]);

  const settled = settledLen > 0 ? text.slice(0, settledLen) : '';
  const fresh = text.slice(settledLen);
  const freshSegments = useMemo(() => (fresh ? segmentStreamingWords(fresh) : []), [fresh]);

  return (
    <>
      {settled}
      {freshSegments.map((seg, i) =>
        /^\s+$/.test(seg) ? (
          seg
        ) : (
          <span
            key={`${settledLen}-${i}`}
            className="rok-stream-word"
            style={{ animationDelay: `${(i % 6) * 18}ms` }}
          >
            {seg}
          </span>
        ),
      )}
    </>
  );
};

function parseCodeFenceMeta(rawLang: string): { lang: string; badge: string } {
  const trimmed = rawLang.trim();
  if (!trimmed) return { lang: 'text', badge: 'text' };
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const langPart = trimmed.slice(0, colonIdx).trim();
    const filePart = trimmed.slice(colonIdx + 1).trim();
    return { lang: normalizeCodeLanguage(langPart), badge: filePart || normalizeCodeLanguage(langPart) };
  }
  const norm = normalizeCodeLanguage(trimmed);
  return { lang: norm, badge: trimmed };
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Deterministic SVG renderer for completed ```mermaid``` diagrams (flowchart, sequence, state, fallback). */
export function renderMermaidSvgMarkup(source: string, isDark: boolean): string {
  const lines = source
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('%%'));
  const header = (lines[0] ?? '').toLowerCase();
  const bg = isDark ? '#181A20' : '#FFFFFF';
  const stroke = isDark ? '#3F3F46' : '#D4D4D8';
  const nodeFill = isDark ? '#25262E' : '#F4F4F6';
  const textFill = isDark ? '#F5F5F7' : '#141414';
  const accent = isDark ? '#60A5FA' : '#2563EB';
  const muted = isDark ? '#A1A1AA' : '#6E6E73';

  if (header.startsWith('sequencediagram')) {
    const participants: string[] = [];
    const msgs: Array<{ from: string; to: string; label: string; dashed: boolean }> = [];
    const addP = (name: string) => {
      const clean = name.trim();
      if (clean && !participants.includes(clean)) participants.push(clean);
    };
    for (const line of lines.slice(1)) {
      const pMatch = /^participant\s+([^\s]+)(?:\s+as\s+(.+))?$/i.exec(line);
      if (pMatch) {
        addP(pMatch[2] || pMatch[1]!);
        continue;
      }
      const mMatch = /^([^\s-]+)\s*(--?>>?)\s*([^\s:]+)\s*:\s*(.*)$/.exec(line);
      if (mMatch) {
        addP(mMatch[1]!);
        addP(mMatch[3]!);
        msgs.push({
          from: mMatch[1]!.trim(),
          to: mMatch[3]!.trim(),
          label: mMatch[4]!.trim(),
          dashed: mMatch[2]!.startsWith('--'),
        });
      }
    }
    const cols = Math.max(2, participants.length);
    const colW = 140;
    const width = Math.max(320, cols * colW + 40);
    const height = Math.max(160, 86 + msgs.length * 46);
    const pX = (name: string) => 20 + colW * 0.5 + Math.max(0, participants.indexOf(name)) * colW;
    const partsSvg = participants
      .map((p) => {
        const x = pX(p);
        return `<rect x="${x - 48}" y="16" width="96" height="30" rx="8" fill="${nodeFill}" stroke="${stroke}"/><text x="${x}" y="35" text-anchor="middle" font-size="12" font-weight="600" fill="${textFill}">${escapeXml(p)}</text><line x1="${x}" y1="46" x2="${x}" y2="${height - 18}" stroke="${stroke}" stroke-dasharray="4 3"/>`;
      })
      .join('');
    const msgsSvg = msgs
      .map((m, i) => {
        const y = 76 + i * 44;
        const x1 = pX(m.from);
        const x2 = pX(m.to);
        const dir = x2 >= x1 ? 1 : -1;
        const dash = m.dashed ? 'stroke-dasharray="5 3"' : '';
        return `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${accent}" stroke-width="1.6" ${dash}/><polygon points="${x2},${y} ${x2 - 7 * dir},${y - 4} ${x2 - 7 * dir},${y + 4}" fill="${accent}"/><text x="${(x1 + x2) / 2}" y="${y - 6}" text-anchor="middle" font-size="11" fill="${muted}">${escapeXml(m.label)}</text>`;
      })
      .join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="${height}"><rect width="${width}" height="${height}" rx="12" fill="${bg}"/>${partsSvg}${msgsSvg}</svg>`;
  }

  // Flowchart / State diagram parser
  const isLR = /\b(?:LR|RL)\b/i.test(header);
  const nodes = new Map<string, string>();
  const edges: Array<{ from: string; to: string; label?: string }> = [];
  const parseNodeToken = (raw: string): { id: string; label: string } => {
    const m = /^([A-Za-z0-9_.-]+)\s*[\[({"]+\s*([^\]})"]+)\s*[\]})"]+$/.exec(raw.trim());
    if (m) return { id: m[1]!, label: m[2]! };
    const clean = raw.trim().replace(/^\[|\]$/g, '');
    return { id: clean, label: clean };
  };
  for (const line of lines.slice(1)) {
    const edgeM = /^(.+?)\s*(?:--+>|==+>|-.+->)\s*(?:\|([^|]+)\|\s*)?(.+)$/.exec(line);
    if (edgeM) {
      const a = parseNodeToken(edgeM[1]!);
      const b = parseNodeToken(edgeM[3]!);
      if (!nodes.has(a.id)) nodes.set(a.id, a.label);
      if (!nodes.has(b.id)) nodes.set(b.id, b.label);
      edges.push({ from: a.id, to: b.id, label: edgeM[2]?.trim() });
    } else if (/^[A-Za-z0-9_.-]+\s*[\[(]/.test(line)) {
      const a = parseNodeToken(line);
      if (!nodes.has(a.id)) nodes.set(a.id, a.label);
    }
  }

  const nodeIds = Array.from(nodes.keys());
  if (nodeIds.length === 0) {
    const previewLines = lines.slice(0, 6);
    const h = Math.max(96, 36 + previewLines.length * 18);
    const body = previewLines
      .map(
        (l, idx) =>
          `<text x="16" y="${28 + idx * 18}" font-family="ui-monospace, monospace" font-size="12" fill="${textFill}">${escapeXml(l)}</text>`,
      )
      .join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 ${h}" width="100%" height="${h}"><rect width="420" height="${h}" rx="12" fill="${bg}" stroke="${stroke}"/>${body}</svg>`;
  }

  const boxW = 132;
  const boxH = 38;
  const gap = 42;
  const pos = new Map<string, { x: number; y: number }>();
  nodeIds.forEach((id, idx) => {
    const col = isLR ? idx : idx % 2;
    const row = isLR ? 0 : Math.floor(idx / 2);
    pos.set(id, {
      x: 24 + col * (boxW + gap),
      y: 24 + row * (boxH + gap),
    });
  });

  const maxX = Math.max(...Array.from(pos.values()).map((p) => p.x)) + boxW + 24;
  const maxY = Math.max(...Array.from(pos.values()).map((p) => p.y)) + boxH + 24;

  const edgesSvg = edges
    .map((e, edgeIdx) => {
      const p1 = pos.get(e.from);
      const p2 = pos.get(e.to);
      if (!p1 || !p2) return '';
      const x1 = p1.x + boxW / 2;
      const y1 = p1.y + boxH / 2;
      const x2 = p2.x + boxW / 2;
      const y2 = p2.y + boxH / 2;
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const tipX = x2 - Math.cos(angle) * (boxW * 0.28);
      const tipY = y2 - Math.sin(angle) * (boxH * 0.42);
      const arrowLeftX = tipX - Math.cos(angle - Math.PI / 6) * 7;
      const arrowLeftY = tipY - Math.sin(angle - Math.PI / 6) * 7;
      const arrowRightX = tipX - Math.cos(angle + Math.PI / 6) * 7;
      const arrowRightY = tipY - Math.sin(angle + Math.PI / 6) * 7;
      const lbl = e.label
        ? `<text x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 5}" text-anchor="middle" font-size="10.5" fill="${muted}">${escapeXml(e.label)}</text>`
        : '';
      return `<g data-edge="${edgeIdx}"><line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${accent}" stroke-width="1.6"/><polygon points="${tipX.toFixed(1)},${tipY.toFixed(1)} ${arrowLeftX.toFixed(1)},${arrowLeftY.toFixed(1)} ${arrowRightX.toFixed(1)},${arrowRightY.toFixed(1)}" fill="${accent}"/>${lbl}</g>`;
    })
    .join('');

  const nodesSvg = nodeIds
    .map((id) => {
      const p = pos.get(id)!;
      const label = nodes.get(id) ?? id;
      return `<rect x="${p.x}" y="${p.y}" width="${boxW}" height="${boxH}" rx="10" fill="${nodeFill}" stroke="${stroke}"/><text x="${p.x + boxW / 2}" y="${p.y + boxH / 2 + 4}" text-anchor="middle" font-size="12" font-weight="600" fill="${textFill}">${escapeXml(label.slice(0, 18))}</text>`;
    })
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${maxX} ${maxY}" width="100%" height="${maxY}"><rect width="${maxX}" height="${maxY}" rx="12" fill="${bg}"/>${edgesSvg}${nodesSvg}</svg>`;
}

const MermaidDiagramBlock: React.FC<{ code: string }> = ({ code }) => {
  const effectiveTheme = useSessionStore(selectEffectiveTheme);
  const lang = useSessionStore((s) => s.lang);
  const openLightbox = useUiStore((s) => s.openLightbox);
  const isDark = effectiveTheme === 'dark';

  const svgMarkup = useMemo(() => renderMermaidSvgMarkup(code, isDark), [code, isDark]);
  const svgDataUrl = useMemo(
    () => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`,
    [svgMarkup],
  );

  return (
    <div
      data-testid="markdown-mermaid-diagram"
      className="my-2 rounded-[14px] border border-[var(--rok-stroke-soft)] bg-[var(--rok-bg-card)] overflow-hidden"
    >
      <div className="px-3 py-1.5 border-b border-[var(--rok-stroke-soft)] flex items-center justify-between text-[11.5px] text-[var(--rok-text-muted)]">
        <span className="font-mono font-semibold uppercase">Mermaid</span>
        <button
          type="button"
          data-testid="mermaid-zoom-btn"
          onClick={() =>
            openLightbox([{ id: `mermaid-${code.length}`, name: 'diagram.svg', src: svgDataUrl }], 0)
          }
          className="inline-flex items-center gap-1 hover:text-[var(--rok-text-primary)] cursor-pointer"
        >
          <Maximize2 className="w-3 h-3" />
          <span>{bi('放大', 'Zoom', lang)}</span>
        </button>
      </div>
      <div className="overflow-x-auto">
        <button
          type="button"
          onClick={() =>
            openLightbox([{ id: `mermaid-${code.length}`, name: 'diagram.svg', src: svgDataUrl }], 0)
          }
          className="w-full p-2.5 block cursor-zoom-in text-left"
          dangerouslySetInnerHTML={{ __html: svgMarkup }}
        />
      </div>
    </div>
  );
};

const CodeBlock: React.FC<{
  language: string;
  code: string;
  streaming?: boolean;
  onReplyCode?: (snippet: string, language: string) => void;
}> = React.memo(({ language, code, streaming = false, onReplyCode }) => {
  const effectiveTheme = useSessionStore(selectEffectiveTheme);
  const lang = useSessionStore((s) => s.lang);
  const theme = effectiveTheme === 'dark' ? 'github-dark' : 'github-light';
  const meta = parseCodeFenceMeta(language);
  const normLang = meta.lang;
  const [highlightedHtml, setHighlightedHtml] = useState<string | null>(() =>
    normLang === 'text' || streaming ? null : getCachedHighlightedHtml(code, normLang, theme),
  );
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [showLineNumbers, setShowLineNumbers] = useState(false);

  const blockRef = useRef<HTMLDivElement | null>(null);
  const inViewport = useViewportMediaVisible(blockRef, false, { rootMargin: '250px' });
  const lines = useMemo(() => code.split('\n'), [code]);

  useEffect(() => {
    let cancelled = false;
    if (normLang === 'text' || streaming || !inViewport) {
      if (normLang === 'text') setHighlightedHtml(null);
      return;
    }
    const cached = getCachedHighlightedHtml(code, normLang, theme);
    if (cached !== null) {
      setHighlightedHtml(cached);
      return;
    }
    void highlightCodeToHtml(code, normLang, theme).then((html) => {
      if (!cancelled && html) setHighlightedHtml(html);
    });
    return () => {
      cancelled = true;
    };
  }, [code, normLang, theme, streaming, inViewport]);

  const handleCopy = async () => {
    try {
      await copyTextToClipboard(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      useUiStore.getState().pushToast(bi('复制失败', 'Copy failed', lang), 'danger');
    }
  };

  return (
    <div
      ref={blockRef}
      data-testid="markdown-code-block"
      data-wrap={wrapped ? 'true' : 'false'}
      data-line-numbers={showLineNumbers ? 'true' : 'false'}
      className="rok-code-block group/code"
    >
      {/* Sticky header: language/filename badge, word wrap, line numbers, reply to code, copy with checkmark feedback */}
      <div
        data-testid="ui-code-block-copy-overlay"
        className="ui-code-block-copy-overlay rok-code-header"
      >
        <span
          data-testid="code-block-lang-badge"
          className="text-[11px] font-mono font-semibold text-[var(--rok-text-muted)] max-w-[160px] truncate"
        >
          {meta.badge}
        </span>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            data-testid="code-wrap-toggle"
            aria-pressed={wrapped}
            onClick={() => setWrapped((v) => !v)}
            title={bi('自动换行', 'Toggle word wrap', lang)}
            aria-label={bi('自动换行', 'Toggle word wrap', lang)}
            className={`w-6 h-6 rounded-[6px] flex items-center justify-center transition cursor-pointer ${
              wrapped
                ? 'bg-[var(--rok-blue-accent)]/15 text-[var(--rok-blue-accent)]'
                : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-black/5 dark:hover:bg-white/10'
            }`}
          >
            <WrapText className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            data-testid="code-linenumbers-toggle"
            aria-pressed={showLineNumbers}
            onClick={() => setShowLineNumbers((v) => !v)}
            title={bi('行号', 'Toggle line numbers', lang)}
            aria-label={bi('行号', 'Toggle line numbers', lang)}
            className={`w-6 h-6 rounded-[6px] flex items-center justify-center transition cursor-pointer ${
              showLineNumbers
                ? 'bg-[var(--rok-blue-accent)]/15 text-[var(--rok-blue-accent)]'
                : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-black/5 dark:hover:bg-white/10'
            }`}
          >
            <ListOrdered className="w-3.5 h-3.5" />
          </button>
          {(normLang === 'html' || normLang === 'svg') && (
            <button
              type="button"
              data-testid="code-preview-stage-btn"
              onClick={() =>
                useUiStore.getState().openStageItem({
                  id: `code-preview-${normLang}-${code.length}`,
                  kind: normLang === 'svg' ? 'svg' : 'canvas',
                  title: meta.badge !== normLang ? meta.badge : (normLang === 'svg' ? 'SVG Preview' : 'HTML Preview'),
                  subtitle: meta.badge,
                  content: code,
                  language: normLang,
                })
              }
              title={bi('在舞台中预览', 'Preview in Stage', lang)}
              aria-label={bi('预览', 'Preview', lang)}
              className="h-6 px-2 rounded-[6px] flex items-center gap-1 text-[11px] font-medium text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-black/5 dark:hover:bg-white/10 transition cursor-pointer"
            >
              <Eye className="w-3 h-3 shrink-0" />
              <span>{bi('预览', 'Preview', lang)}</span>
            </button>
          )}
          {onReplyCode && (
            <button
              type="button"
              data-testid="code-reply-btn"
              onClick={() => onReplyCode(code, meta.badge)}
              title={bi('引用代码', 'Reply to code', lang)}
              aria-label={bi('引用代码', 'Reply to code', lang)}
              className="w-6 h-6 rounded-[6px] flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-black/5 dark:hover:bg-white/10 transition cursor-pointer"
            >
              <Reply className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            type="button"
            data-testid="markdown-code-copy-btn"
            data-copied={copied ? 'true' : undefined}
            onClick={() => void handleCopy()}
            title={copied ? bi('已复制', 'Copied', lang) : bi('复制代码', 'Copy code', lang)}
            aria-label={copied ? bi('已复制', 'Copied', lang) : bi('复制代码', 'Copy code', lang)}
            className={`h-6 px-2 rounded-[6px] flex items-center gap-1 transition cursor-pointer text-[11px] font-medium ${
              copied
                ? 'bg-[var(--rok-success)]/15 text-[var(--rok-success)]'
                : 'text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-black/5 dark:hover:bg-white/10'
            }`}
          >
            {copied ? (
              <Check className="w-3 h-3 text-[var(--rok-success)] shrink-0" />
            ) : (
              <Copy className="w-3 h-3 shrink-0" />
            )}
            <span>{copied ? bi('已复制', 'Copied', lang) : bi('复制', 'Copy', lang)}</span>
          </button>
        </div>
      </div>

      <div className={showLineNumbers ? 'flex items-stretch overflow-x-auto' : 'overflow-x-auto'}>
        {showLineNumbers && (
          <div
            data-testid="code-line-numbers-gutter"
            aria-hidden="true"
            className="select-none py-2.5 pl-3 pr-2 text-right font-mono text-[12px] leading-[20px] text-[var(--rok-text-muted)]/70 border-r border-[var(--rok-stroke-soft)] shrink-0"
          >
            {lines.map((_, idx) => (
              <div key={idx}>{idx + 1}</div>
            ))}
          </div>
        )}
        {highlightedHtml ? (
          <div
            className={`flex-1 min-w-0 text-[13.5px] leading-[20px] [&>pre]:!bg-transparent [&>pre]:!m-0 [&>pre]:!py-2.5 [&>pre]:!px-3 ${
              wrapped ? '[&>pre]:!whitespace-pre-wrap [&>pre]:!break-words' : 'md:[&>pre]:!whitespace-pre'
            }`}
            dangerouslySetInnerHTML={{ __html: highlightedHtml }}
          />
        ) : (
          <pre className="flex-1 min-w-0">
            <code>{code}</code>
          </pre>
        )}
      </div>
    </div>
  );
});
CodeBlock.displayName = 'CodeBlock';

const ThinkingAccordion: React.FC<{ text: string; isStreamingOpen: boolean }> = ({
  text,
  isStreamingOpen,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const [open, setOpen] = useState(isStreamingOpen);

  return (
    <div
      data-testid="markdown-thinking-accordion"
      className="my-2 rounded-[14px] border border-[var(--rok-border)] bg-[var(--rok-tool-bubble)] overflow-hidden"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-[12.5px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] transition cursor-pointer"
      >
        <span className="flex items-center gap-1.5">
          <Sparkles className={`w-3.5 h-3.5 text-[var(--rok-blue-accent)] ${isStreamingOpen ? 'animate-pulse' : ''}`} />
          <span>
            {isStreamingOpen ? bi('思考中…', 'Thinking…', lang) : bi('思考过程', 'Thinking', lang)}
          </span>
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 text-[var(--rok-text-muted)] transition-transform duration-200 ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>
      {open && (
        <div className="px-3 py-2 border-t border-[var(--rok-border)] text-[12.5px] leading-[1.55] text-[var(--rok-text-secondary)] whitespace-pre-wrap break-words">
          {text}
        </div>
      )}
    </div>
  );
};

function transformInlineNode(
  node: React.ReactNode,
  agents: readonly AgentSummary[],
  query: string,
  streaming = false,
): React.ReactNode {
  if (typeof node === 'string') {
    if (streaming) {
      if (node.includes('@') || query) {
        return renderTextWithBotChips(node, agents, { highlightQuery: query, inUserBubble: false });
      }
      return <StreamingWordReveal text={node} />;
    }
    return renderTextWithBotChips(node, agents, { highlightQuery: query, inUserBubble: false });
  }
  if (Array.isArray(node)) {
    return node.map((child, idx) => (
      <React.Fragment key={idx}>{transformInlineNode(child, agents, query, streaming)}</React.Fragment>
    ));
  }
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    // Do not transform inside inline <code> or <pre>
    if (node.type === 'code' || node.type === 'pre') {
      return node;
    }
    if (node.props.children !== undefined) {
      return React.cloneElement(
        node,
        undefined,
        transformInlineNode(node.props.children, agents, query, streaming),
      );
    }
  }
  return node;
}

const VALID_RIGHT_PANEL_TABS = new Set<RightPanelTab>([
  'detail',
  'files',
  'tools',
  'skills',
  'routines',
  'notifications',
  'memory',
  'browser',
  'computer',
  'canvas',
  'library',
  'context',
]);

function mapAnchorToSettingsSection(anchor?: string): SettingsAnchor {
  const a = (anchor ?? '').toLowerCase();
  if (a.includes('usage') || a === 'billing' || a === 'plan') return 'usage';
  if (a.includes('model')) return 'models';
  if (a.includes('coding-workbench') || a.includes('workbench')) return 'coding-workbench';
  if (a.includes('streaming') || a.includes('suggestion')) return 'suggestions';
  if (a.includes('proactive')) return 'proactive';
  if (a.includes('migrate') || a.includes('import-memory') || a.includes('data-sharing')) return 'migrate';
  if (
    a.includes('quick-access') ||
    a.includes('quick-ask') ||
    a.includes('spotlight') ||
    a.includes('floating')
  ) {
    return 'desktop-quick-access';
  }
  if (a.includes('cua') || a.includes('computer-control') || a.includes('native-cua')) return 'computer-control';
  if (a.includes('computer') || a.includes('remote-desktop') || a.includes('local-execution')) return 'computers';
  if (a.includes('plugin')) return 'plugins';
  if (a.includes('connector') || a.includes('connected-app') || a.includes('mcp')) return 'connectors';
  if (a.includes('review') || a.includes('permission')) return 'autoreview';
  if (a.includes('vault') || a.includes('secret')) return 'vault';
  if (a.includes('memory')) return 'memory';
  if (a.includes('notification') || a.includes('sound')) return 'notifications';
  if (a.includes('timezone')) return 'account';
  if (
    a.includes('appearance') ||
    a.includes('theme') ||
    a.includes('accent') ||
    a.includes('avatar') ||
    a.includes('list-arrangement') ||
    a.includes('language') ||
    a.includes('voice')
  ) {
    return 'appearance';
  }
  if (a.includes('diagnostic') || a.includes('network-debugger')) return 'diagnostics';
  if (a.includes('update')) return 'updates';
  if (a === 'about') return 'about';
  return 'account';
}

export interface SkillLinkRef {
  agentId?: string;
  skillId: string;
}

export function parseSkillLinkHref(rawHref: string): SkillLinkRef | null {
  const trimmed = rawHref.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('sand-workflow:')) {
    const rest = (trimmed.slice('sand-workflow:'.length).split(/[?#]/)[0] ?? '').trim().replace(/^\/+|\/+$/g, '');
    if (!rest) return null;
    try {
      const skillId = decodeURIComponent(rest).trim();
      return skillId && !skillId.includes('..') ? { skillId } : null;
    } catch {
      return !rest.includes('..') ? { skillId: rest } : null;
    }
  }
  if (lower.startsWith('sand-skill:')) {
    const rest = (trimmed.slice('sand-skill:'.length).split(/[?#]/)[0] ?? '').trim().replace(/^\/+|\/+$/g, '');
    if (!rest) return null;
    const parts = rest.split('/').filter(Boolean);
    const first = parts[0];
    if (!first) return null;
    if (parts.length >= 2) {
      try {
        const agentId = decodeURIComponent(first).trim();
        const skillId = decodeURIComponent(parts.slice(1).join('/')).trim();
        return agentId && skillId && !agentId.includes('..') && !skillId.includes('..')
          ? { agentId, skillId }
          : null;
      } catch {
        return { agentId: first, skillId: parts.slice(1).join('/') };
      }
    }
    try {
      const skillId = decodeURIComponent(first).trim();
      return skillId && !skillId.includes('..') ? { skillId } : null;
    } catch {
      return !first.includes('..') ? { skillId: first } : null;
    }
  }
  return null;
}

export function parseSandMessageHref(rawHref: string): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed.toLowerCase().startsWith('sand-msg:')) return null;
  const rest = (trimmed.slice('sand-msg:'.length).split(/[?#]/)[0] ?? '').trim();
  if (!rest || rest.includes('/') || rest.includes('..')) return null;
  try {
    return decodeURIComponent(rest).trim() || null;
  } catch {
    return rest;
  }
}

let pendingHighlightedSkillId: string | null = null;
export function consumePendingHighlightedSkillId(): string | null {
  const id = pendingHighlightedSkillId;
  pendingHighlightedSkillId = null;
  return id;
}

interface LinkContextMenuState {
  x: number;
  y: number;
  href: string;
  label: string;
  kind: 'web' | 'skill' | 'bot' | 'message' | 'inapp';
}

function extractNodeText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return '';
}

const MarkdownLinkContextMenu: React.FC<{
  menu: LinkContextMenuState;
  onClose: () => void;
  onOpen: () => void;
}> = ({ menu, onClose, onOpen }) => {
  const lang = useSessionStore((s) => s.lang);
  const pushToast = useUiStore((s) => s.pushToast);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const width = 224;
  const height = 168;
  const left = typeof window !== 'undefined' ? Math.max(8, Math.min(menu.x, window.innerWidth - width - 8)) : menu.x;
  const top = typeof window !== 'undefined' ? Math.max(8, Math.min(menu.y, window.innerHeight - height - 8)) : menu.y;

  const copyValue = (text: string, okMsg: string) => {
    void copyTextToClipboard(text)
      .then(() => pushToast(okMsg, 'success'))
      .catch(() => pushToast(bi('复制失败', 'Copy failed', lang), 'danger'));
    onClose();
  };

  const openLabel =
    menu.kind === 'skill'
      ? bi('查看技能', 'View skill', lang)
      : menu.kind === 'bot'
        ? bi('打开对话', 'Open chat', lang)
        : menu.kind === 'message'
          ? bi('跳转到消息', 'Jump to message', lang)
          : bi('打开链接', 'Open link', lang);

  const copyRefLabel =
    menu.kind === 'skill'
      ? bi('复制技能引用', 'Copy skill reference', lang)
      : bi('复制链接', 'Copy link', lang);

  const copyRefValue = menu.kind === 'skill' ? `[${menu.label}](${menu.href})` : menu.href;

  const node = (
    <div
      className="fixed inset-0 z-[120]"
      onMouseDown={onClose}
      onContextMenu={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div
        data-testid="markdown-link-context-menu"
        style={{ left, top, width }}
        onMouseDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.preventDefault()}
        className="fixed rounded-[14px] border border-[var(--rok-border)] bg-[var(--rok-bg-card)] shadow-[0_12px_32px_rgba(0,0,0,0.22)] p-1.5 text-[13px] text-[var(--rok-text-primary)] select-none"
      >
        <div className="px-2.5 py-1.5 border-b border-[var(--rok-border-subtle)] mb-1">
          <div className="font-semibold truncate">{menu.label}</div>
          <div className="text-[11px] text-[var(--rok-text-muted)] truncate">{menu.href}</div>
        </div>
        <button
          type="button"
          data-testid="markdown-link-menu-open"
          onClick={() => {
            onOpen();
            onClose();
          }}
          className="w-full flex items-center gap-2 px-2.5 py-2 rounded-[9px] hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
        >
          {menu.kind === 'skill' ? (
            <Sparkles className="w-3.5 h-3.5 shrink-0 opacity-80" />
          ) : menu.kind === 'bot' || menu.kind === 'message' ? (
            <MessageSquare className="w-3.5 h-3.5 shrink-0 opacity-80" />
          ) : (
            <ExternalLink className="w-3.5 h-3.5 shrink-0 opacity-80" />
          )}
          <span>{openLabel}</span>
        </button>
        <button
          type="button"
          data-testid="markdown-link-menu-copy-ref"
          onClick={() => copyValue(copyRefValue, bi('已复制', 'Copied', lang))}
          className="w-full flex items-center gap-2 px-2.5 py-2 rounded-[9px] hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
        >
          <Link2 className="w-3.5 h-3.5 shrink-0 opacity-80" />
          <span>{copyRefLabel}</span>
        </button>
        <button
          type="button"
          data-testid="markdown-link-menu-copy-text"
          onClick={() => copyValue(menu.label, bi('已复制文字', 'Text copied', lang))}
          className="w-full flex items-center gap-2 px-2.5 py-2 rounded-[9px] hover:bg-[var(--rok-bg-surface-2)] text-left cursor-pointer"
        >
          <Copy className="w-3.5 h-3.5 shrink-0 opacity-80" />
          <span>{bi('复制文字', 'Copy text', lang)}</span>
        </button>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(node, document.body) : node;
};

function addSafeOrigin(origins: Set<string>, rawUrl: string | null | undefined): void {
  if (!rawUrl) return;
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      origins.add(u.origin);
    }
  } catch {
    // ignore invalid URLs
  }
}

function collectTrustedCanvasOrigins(): Set<string> {
  const origins = new Set<string>();
  if (typeof window !== 'undefined' && /^https?:$/i.test(window.location.protocol)) {
    addSafeOrigin(origins, window.location.origin);
  }
  const activeAccount = useSessionStore.getState().activeAccount;
  if (activeAccount) {
    addSafeOrigin(origins, activeAccount.gatewayUrl);
    addSafeOrigin(origins, activeAccount.publicServer);
    addSafeOrigin(origins, activeAccount.tailcatLink);
  } else {
    addSafeOrigin(origins, api.transport.getActiveBaseUrl?.());
    addSafeOrigin(origins, 'http://127.0.0.1:18990');
  }
  return origins;
}

const CANVAS_APP_PATH_RE = /^\/canvas\/app\/([A-Za-z0-9][A-Za-z0-9_-]{2,63})(?:\/|$)/i;

export function extractLocalCanvasId(rawHref: string): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;

  const schemeMatch =
    /^(?:canvas:\/\/|(?:rokbot|rokbot-local|sand):\/\/(?:app\/v\d+\/)?canvas\/)([A-Za-z0-9][A-Za-z0-9_-]{2,63})/i.exec(
      trimmed,
    ) || /^#?(cnv-[A-Za-z0-9_-]{2,64})$/i.exec(trimmed);
  if (schemeMatch?.[1]) {
    return schemeMatch[1];
  }

  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('\\')) {
    try {
      const parsed = new URL(trimmed, 'http://local.rokbot.invalid');
      const m = CANVAS_APP_PATH_RE.exec(parsed.pathname);
      return m?.[1] ?? null;
    } catch {
      return null;
    }
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      if (!collectTrustedCanvasOrigins().has(parsed.origin)) return null;
      const m = CANVAS_APP_PATH_RE.exec(parsed.pathname);
      return m?.[1] ?? null;
    } catch {
      return null;
    }
  }

  return null;
}

export function routeInAppDeepLink(
  rawHref: string,
  label?: string,
  activePluginRules?: ActivePluginDeepLinkRule[],
): boolean {
  const trimmed = rawHref.trim();
  const skillRef = parseSkillLinkHref(trimmed);
  if (skillRef) {
    pendingHighlightedSkillId = skillRef.skillId;
    if (skillRef.agentId) {
      useRosterStore.getState().selectAgent(skillRef.agentId);
    }
    useUiStore.getState().setRightPanelTab('skills');
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('rokbot:open-skill', {
          detail: { agentId: skillRef.agentId, skillId: skillRef.skillId, label: label ?? skillRef.skillId },
        }),
      );
    }
    return true;
  }
  const msgEntryId = parseSandMessageHref(trimmed);
  if (msgEntryId) {
    useUiStore.getState().setPendingJumpEntryId(msgEntryId);
    return true;
  }
  const localCanvasId = extractLocalCanvasId(trimmed);
  if (localCanvasId && typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('rokbot:open-canvas', {
        detail: { canvasId: localCanvasId, ...(label ? { title: label } : {}) },
      }),
    );
    return true;
  }
  if (isPluginScopedLink(trimmed)) {
    const matched = activePluginRules ? matchActivePluginDeepLink(trimmed, activePluginRules) : null;
    if (matched) {
      openPluginDeepLink(matched.parsed, matched.rule);
      return true;
    }
    return false;
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('\\')) {
    const base = (
      useSessionStore.getState().activeAccount?.gatewayUrl ||
      (typeof window !== 'undefined' && /^https?:$/i.test(window.location.protocol)
        ? window.location.origin
        : '')
    ).replace(/\/+$/, '');
    if (base && typeof window !== 'undefined') {
      window.open(`${base}${trimmed}`, '_blank', 'noopener,noreferrer');
      return true;
    }
    return false;
  }
  if (dispatchRokBotOAuthCallbackUrl(rawHref)) {
    return true;
  }
  const parsed = parseRokBotInAppUri(rawHref);
  if (!parsed) return false;
  const ui = useUiStore.getState();
  const roster = useRosterStore.getState();

  if (parsed.kind === 'agent') {
    roster.selectAgent(parsed.agentId);
    if (parsed.entryId) {
      ui.setPendingJumpEntryId(parsed.entryId);
    }
    if (parsed.panel && VALID_RIGHT_PANEL_TABS.has(parsed.panel as RightPanelTab)) {
      ui.setRightPanelOpen(true);
      ui.setRightPanelTab(parsed.panel as RightPanelTab);
    }
    return true;
  }
  if (parsed.kind === 'settings') {
    ui.openSettings(mapAnchorToSettingsSection(parsed.anchor));
    return true;
  }
  if (parsed.kind === 'panel') {
    if (parsed.agentId) {
      roster.selectAgent(parsed.agentId);
    }
    if (VALID_RIGHT_PANEL_TABS.has(parsed.tab as RightPanelTab)) {
      ui.setRightPanelOpen(true);
      ui.setRightPanelTab(parsed.tab as RightPanelTab);
    }
    return true;
  }
  if (parsed.kind === 'modal') {
    switch (parsed.modal) {
      case 'tasks':
        ui.setTasksHubOpen(true);
        break;
      case 'templates':
        ui.setTemplatesOpen(true);
        break;
      case 'notifications':
        ui.setNotificationsOpen(true);
        break;
      case 'new-bot':
        ui.setNewBotOpen(true);
        break;
      case 'new-group':
        ui.setNewGroupOpen(true);
        break;
      case 'trays':
        ui.setTraysOpen(true);
        break;
      case 'shortcuts':
        ui.setShortcutsOpen(true);
        break;
      case 'plugin-studio':
        ui.setPluginStudioOpen(true);
        break;
      case 'changelog':
        ui.setChangelogOpen(true);
        break;
    }
    return true;
  }
  if (parsed.kind === 'plugin') {
    openPluginDeepLink({
      pluginId: parsed.pluginId,
      tabId: parsed.tabId,
      conversationId: parsed.conversationId,
      projectId: parsed.query?.project?.trim() || undefined,
      machineId: parsed.machineId,
      query: parsed.query ?? {},
    });
    return true;
  }
  if (parsed.kind === 'admin') {
    const hash = parsed.page
      ? `#/${encodeURIComponent(parsed.page)}${parsed.tab ? `/${encodeURIComponent(parsed.tab)}` : ''}`
      : undefined;
    void openHostAdminUrl(useSessionStore.getState().activeAccount?.gatewayUrl, hash);
    return true;
  }
  if (parsed.kind === 'connectors') {
    ui.openConnectors(
      parsed.tab === 'accounts' || parsed.tab === 'permissions' || parsed.tab === 'cua'
        ? parsed.tab
        : 'catalog',
    );
    return true;
  }
  if (parsed.kind === 'search') {
    ui.setSearchOpen(true);
    return true;
  }
  if (parsed.kind === 'computer') {
    ui.openComputerModal(parsed.agentId);
    return true;
  }
  if (parsed.kind === 'voice') {
    ui.setVoiceCallAgentId(parsed.agentId);
    return true;
  }
  return false;
}

function readTableMatrix(tableEl: HTMLTableElement | null): string[][] {
  if (!tableEl) return [];
  const rows: string[][] = [];
  tableEl.querySelectorAll('tr').forEach((tr) => {
    const cells: string[] = [];
    tr.querySelectorAll('th, td').forEach((cell) => {
      cells.push((cell.textContent ?? '').replace(/\s+/g, ' ').trim());
    });
    if (cells.length > 0) rows.push(cells);
  });
  return rows;
}

function serializeMatrixCsv(rows: string[][]): string {
  return rows
    .map((r) =>
      r
        .map((c) => {
          if (/[",\n\r]/.test(c)) return `"${c.replace(/"/g, '""')}"`;
          return c;
        })
        .join(','),
    )
    .join('\n');
}

function serializeMatrixMarkdown(rows: string[][]): string {
  if (rows.length === 0) return '';
  const header = rows[0]!;
  const esc = (s: string) => s.replace(/\|/g, '\\|');
  const lines = [
    `| ${header.map(esc).join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...rows.slice(1).map((r) => `| ${r.map(esc).join(' | ')} |`),
  ];
  return lines.join('\n');
}

const MarkdownTableCard: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const lang = useSessionStore((s) => s.lang);
  const tableRef = useRef<HTMLTableElement>(null);
  const [copiedFmt, setCopiedFmt] = useState<'csv' | 'md' | null>(null);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);

  const handleCopyFormat = async (fmt: 'csv' | 'md') => {
    const matrix = readTableMatrix(tableRef.current);
    const out = fmt === 'csv' ? serializeMatrixCsv(matrix) : serializeMatrixMarkdown(matrix);
    if (!out) return;
    try {
      await copyTextToClipboard(out);
      setCopiedFmt(fmt);
      setTimeout(() => setCopiedFmt((cur) => (cur === fmt ? null : cur)), 1400);
    } catch {
      useUiStore.getState().pushToast(bi('复制失败', 'Copy failed', lang), 'danger');
    }
  };

  return (
    <>
      <div data-testid="markdown-table-card" className="rok-table-card group/tbl">
        <div className="px-2.5 py-1.5 border-b border-[var(--rok-stroke-soft)] flex items-center justify-end gap-1.5 bg-[var(--rok-bg-card)]">
          <button
            type="button"
            data-testid="table-copy-csv-btn"
            onClick={() => void handleCopyFormat('csv')}
            className="h-6 px-2 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] inline-flex items-center gap-1 cursor-pointer transition"
          >
            {copiedFmt === 'csv' ? <Check className="w-3 h-3 text-[var(--rok-success)]" /> : <Copy className="w-3 h-3" />}
            <span>{copiedFmt === 'csv' ? bi('已复制 CSV', 'Copied CSV', lang) : 'CSV'}</span>
          </button>
          <button
            type="button"
            data-testid="table-copy-md-btn"
            onClick={() => void handleCopyFormat('md')}
            className="h-6 px-2 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] inline-flex items-center gap-1 cursor-pointer transition"
          >
            {copiedFmt === 'md' ? <Check className="w-3 h-3 text-[var(--rok-success)]" /> : <Copy className="w-3 h-3" />}
            <span>{copiedFmt === 'md' ? bi('已复制 MD', 'Copied MD', lang) : 'Markdown'}</span>
          </button>
          <button
            type="button"
            data-testid="table-fullscreen-btn"
            onClick={() => setFullscreenOpen(true)}
            aria-label={bi('全屏查看表格', 'Fullscreen table', lang)}
            className="w-6 h-6 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] inline-flex items-center justify-center cursor-pointer transition"
          >
            <Maximize2 className="w-3 h-3" />
          </button>
        </div>
        <div className="rok-table-wrap">
          <table ref={tableRef}>{children}</table>
        </div>
      </div>

      {fullscreenOpen && (
        <Modal
          open={fullscreenOpen}
          onClose={() => setFullscreenOpen(false)}
          title={bi('表格详情', 'Table View', lang)}
          maxWidthClass="w-full sm:w-fit sm:min-w-[min(94vw,680px)] sm:max-w-[min(94vw,1560px)]"
          testId="table-fullscreen-modal"
        >
          <div className="p-4 space-y-3">
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => void handleCopyFormat('csv')}
                className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] text-[12px] font-medium inline-flex items-center gap-1 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>{bi('复制 CSV', 'Copy CSV', lang)}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopyFormat('md')}
                className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] text-[12px] font-medium inline-flex items-center gap-1 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>{bi('复制 Markdown', 'Copy Markdown', lang)}</span>
              </button>
            </div>
            <div className="rok-table-card rok-table-fullscreen !my-0 max-h-[calc(92vh-132px)] overflow-auto">
              <div className="rok-table-wrap">
                <table>{children}</table>
              </div>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
};

type LinkPreviewData = {
  url?: string;
  canonicalUrl?: string;
  title?: string;
  description?: string;
  siteName?: string;
  hostname?: string;
  imageUrl?: string;
  imageDataUrl?: string;
  faviconDataUrl?: string;
};

const HOVER_LINK_PREVIEW_CACHE_MAX = 256;
const hoverLinkPreviewCache = new Map<string, LinkPreviewData | null>();
const hoverLinkPreviewInflight = new Map<string, Promise<LinkPreviewData | null>>();
const originAutoPreviewAttempted = new Map<string, number>();
let hoverLinkPreviewEpoch = 0;
const ORIGIN_AUTO_PREVIEW_TTL_MS = 10 * 60_000;
let hoverActiveFetches = 0;
const hoverFetchQueue: Array<() => void> = [];
const MAX_HOVER_CONCURRENCY = 4;

function getHoverLinkPreviewCached(
  url: string,
): { hit: true; value: LinkPreviewData | null } | { hit: false } {
  if (!hoverLinkPreviewCache.has(url)) return { hit: false };
  const value = hoverLinkPreviewCache.get(url) ?? null;
  hoverLinkPreviewCache.delete(url);
  hoverLinkPreviewCache.set(url, value);
  return { hit: true, value };
}

function setHoverLinkPreviewCached(url: string, value: LinkPreviewData | null): void {
  if (hoverLinkPreviewCache.has(url)) {
    hoverLinkPreviewCache.delete(url);
  } else if (hoverLinkPreviewCache.size >= HOVER_LINK_PREVIEW_CACHE_MAX) {
    const oldest = hoverLinkPreviewCache.keys().next().value;
    if (oldest !== undefined) hoverLinkPreviewCache.delete(oldest);
  }
  hoverLinkPreviewCache.set(url, value);
}

function hasAttemptedOriginAutoPreview(origin: string): boolean {
  const expiresAt = originAutoPreviewAttempted.get(origin);
  if (expiresAt === undefined) return false;
  if (expiresAt > Date.now()) return true;
  originAutoPreviewAttempted.delete(origin);
  return false;
}

function markOriginAutoPreviewAttempted(origin: string): void {
  if (originAutoPreviewAttempted.size >= 500) {
    const oldest = originAutoPreviewAttempted.keys().next().value;
    if (oldest !== undefined) originAutoPreviewAttempted.delete(oldest);
  }
  originAutoPreviewAttempted.set(origin, Date.now() + ORIGIN_AUTO_PREVIEW_TTL_MS);
}

export function clearHoverLinkPreviewCache(): void {
  hoverLinkPreviewEpoch += 1;
  hoverLinkPreviewCache.clear();
  hoverLinkPreviewInflight.clear();
  originAutoPreviewAttempted.clear();
  while (hoverFetchQueue.length > 0) {
    const queued = hoverFetchQueue.shift();
    queued?.();
  }
}

registerWorkspaceCacheCleaner(clearHoverLinkPreviewCache);

export function clearHoverLinkPreviewCacheForTesting(): void {
  clearHoverLinkPreviewCache();
  clearLinkFaviconCacheForTesting();
}

export function getHoverLinkPreviewCacheStatsForTesting(): {
  size: number;
  maxSize: number;
  keys: string[];
} {
  return {
    size: hoverLinkPreviewCache.size,
    maxSize: HOVER_LINK_PREVIEW_CACHE_MAX,
    keys: Array.from(hoverLinkPreviewCache.keys()),
  };
}

function isDirectImageUrl(rawUrl: string): boolean {
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase();
    return /\.(png|jpe?g|webp|gif|avif|svg)$/.test(pathname);
  } catch {
    return false;
  }
}

function isDirectVideoUrl(rawUrl: string): boolean {
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase();
    return /\.(mp4|webm|mov)$/.test(pathname);
  } catch {
    return false;
  }
}

function drainHoverFetchQueue(): void {
  while (hoverFetchQueue.length > 0 && hoverActiveFetches < MAX_HOVER_CONCURRENCY) {
    const next = hoverFetchQueue.shift();
    next?.();
  }
}

function runWithHoverLimit<T>(fn: () => Promise<T>, epoch: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      if (epoch !== hoverLinkPreviewEpoch) {
        resolve(fallback);
        return;
      }
      hoverActiveFetches += 1;
      fn()
        .then(resolve, reject)
        .finally(() => {
          hoverActiveFetches -= 1;
          drainHoverFetchQueue();
        });
    };
    if (hoverActiveFetches < MAX_HOVER_CONCURRENCY) {
      start();
    } else {
      hoverFetchQueue.push(start);
    }
  });
}

function canPreviewHoverUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    if (!h || h === 'localhost' || h === '127.0.0.1' || h === '::1') return false;
    if (h.startsWith('10.') || h.startsWith('192.168.') || h.startsWith('169.254.')) return false;
    return true;
  } catch {
    return false;
  }
}

function formatCompactWebLinkLabel(href: string, rawLabel: string): string {
  const cleanLabel = rawLabel.trim();
  const isRawUrlLabel =
    !cleanLabel ||
    cleanLabel === href ||
    /^https?:\/\//i.test(cleanLabel);
  if (!isRawUrlLabel) return cleanLabel;
  try {
    const u = new URL(href);
    const host = u.hostname.replace(/^www\./i, '');
    const path = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
    const compact = `${host}${path}`;
    return compact.length > 52 ? `${compact.slice(0, 49)}…` : compact;
  } catch {
    return cleanLabel.replace(/^https?:\/\//i, '').replace(/[?#].*$/, '');
  }
}

function unwrapLinkPreviewPayload(res: unknown): LinkPreviewData | null {
  if (!res || typeof res !== 'object') return null;
  const envelope = res as { ok?: boolean; preview?: LinkPreviewData | null };
  const candidate =
    'preview' in envelope && envelope.preview && typeof envelope.preview === 'object'
      ? envelope.preview
      : (res as LinkPreviewData);
  if (!candidate || typeof candidate !== 'object') return null;
  const hasAnyField = Boolean(
    candidate.title ||
      candidate.description ||
      candidate.imageDataUrl ||
      candidate.imageUrl ||
      candidate.faviconDataUrl,
  );
  return hasAnyField ? candidate : null;
}

function fetchHoverLinkPreview(url: string): Promise<LinkPreviewData | null> {
  const cached = getHoverLinkPreviewCached(url);
  if (cached.hit) {
    return Promise.resolve(cached.value);
  }
  const existing = hoverLinkPreviewInflight.get(url);
  if (existing) return existing;
  const epoch = hoverLinkPreviewEpoch;
  const p = runWithHoverLimit(
    () => {
      if (epoch !== hoverLinkPreviewEpoch) {
        return Promise.resolve(null);
      }
      return api
        .getLinkPreview(url)
        .then((res) => {
          if (epoch !== hoverLinkPreviewEpoch) {
            return null;
          }
          const useful = unwrapLinkPreviewPayload(res);
          setHoverLinkPreviewCached(url, useful);
          if (useful?.faviconDataUrl) {
            const origin = getSafeOrigin(url);
            if (origin) seedOriginFavicon(origin, useful.faviconDataUrl);
          }
          return useful;
        })
        .catch(() => {
          if (epoch === hoverLinkPreviewEpoch) {
            setHoverLinkPreviewCached(url, null);
          }
          return null;
        });
    },
    epoch,
    null,
  ).finally(() => {
    if (hoverLinkPreviewInflight.get(url) === p) {
      hoverLinkPreviewInflight.delete(url);
    }
  });
  hoverLinkPreviewInflight.set(url, p);
  return p;
}

export const WebLinkWithHoverCard: React.FC<{
  href: string;
  rawLabel: string;
  children: React.ReactNode;
  isHttpUrl: boolean;
  streaming?: boolean;
  menuHandlers: ReturnType<() => Record<string, unknown>>;
}> = ({ href, rawLabel, children, isHttpUrl, streaming = false, menuHandlers }) => {
  const safeHref = getSafeHttpUrl(href);
  const anchorRef = useRef<HTMLAnchorElement>(null);
  const cardRef = useRef<HTMLAnchorElement>(null);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [heroBroken, setHeroBroken] = useState(false);
  const [preview, setPreview] = useState<LinkPreviewData | null>(() => {
    if (!safeHref) return null;
    const cached = getHoverLinkPreviewCached(safeHref);
    return cached.hit ? cached.value : null;
  });
  const [coords, setCoords] = useState<{ left: number; top: number; above: boolean }>({
    left: 0,
    top: 0,
    above: false,
  });

  const isRawUrlLabel =
    !rawLabel.trim() ||
    rawLabel.trim() === href ||
    /^https?:\/\//i.test(rawLabel.trim());
  const compactLabel = isHttpUrl && safeHref ? formatCompactWebLinkLabel(safeHref, rawLabel) : '';
  const safeCanPreview = Boolean(safeHref) && isHttpUrl && canPreviewHoverUrl(safeHref!);
  const directMediaImage = safeCanPreview && safeHref && isDirectImageUrl(safeHref) ? safeHref : '';
  const directMediaVideo = safeCanPreview && safeHref && isDirectVideoUrl(safeHref) ? safeHref : '';
  const rawHeroImage = preview?.imageDataUrl || preview?.imageUrl || directMediaImage || '';
  const heroImage = !heroBroken ? rawHeroImage : '';
  const isTouch = isCoarseTouchDevice();
  const origin = safeCanPreview && safeHref ? getSafeOrigin(safeHref) : '';
  const { src: siteIcon, reportError: handleFaviconError } = useVerifiedFavicon(
    origin,
    preview?.faviconDataUrl,
    { enabled: safeCanPreview, probe: safeCanPreview && !streaming && !isTouch },
  );

  const clearTimers = () => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  useEffect(() => () => clearTimers(), []);

  // Automatically fetch link preview & favicon on mount so inline favicons appear immediately without hovering.
  useEffect(() => {
    setHeroBroken(false);
    if (!safeCanPreview || !safeHref) {
      setPreview(null);
      return;
    }
    const cached = getHoverLinkPreviewCached(safeHref);
    if (cached.hit) {
      setPreview(cached.value);
      if (cached.value?.faviconDataUrl && origin) {
        seedOriginFavicon(origin, cached.value.faviconDataUrl);
      }
      return;
    }
    setPreview(null);
    if (streaming || isTouch) return;
    if (origin && hasAttemptedOriginAutoPreview(origin)) return;
    if (origin) markOriginAutoPreviewAttempted(origin);
    let cancelled = false;
    setLoading(true);
    void fetchHoverLinkPreview(safeHref)
      .then((res) => {
        if (!cancelled && res) setPreview(res);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [safeHref, safeCanPreview, origin, streaming, isTouch]);

  const recalcPosition = useCallback(() => {
    const rect = anchorRef.current?.getBoundingClientRect();
    if (!rect) return;
    const cardW = 304;
    const measuredH = cardRef.current?.offsetHeight || (heroImage || directMediaVideo ? 268 : preview ? 128 : 96);
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const above = vh - rect.bottom < measuredH + 16 && rect.top > measuredH + 16;
    const left = Math.max(12, Math.min(vw - cardW - 12, rect.left));
    const top = above ? Math.max(12, rect.top - measuredH - 8) : Math.min(vh - measuredH - 12, rect.bottom + 8);
    setCoords({ left, top, above });
  }, [heroImage, directMediaVideo, preview]);

  useEffect(() => {
    if (open) recalcPosition();
  }, [open, preview, loading, recalcPosition]);

  const positionAndOpen = () => {
    if (!safeCanPreview || !safeHref) return;
    if (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(hover: none) and (pointer: coarse)')?.matches
    ) {
      return;
    }
    recalcPosition();
    setOpen(true);
    const cached = getHoverLinkPreviewCached(safeHref);
    if (cached.hit) {
      setPreview(cached.value);
    } else {
      setLoading(true);
      void fetchHoverLinkPreview(safeHref)
        .then((res) => {
          if (res) setPreview(res);
        })
        .finally(() => {
          setLoading(false);
        });
    }
  };

  const handleEnter = () => {
    clearTimers();
    openTimerRef.current = window.setTimeout(positionAndOpen, 140);
  };

  const handleLeave = () => {
    clearTimers();
    closeTimerRef.current = window.setTimeout(() => setOpen(false), 180);
  };

  const displayHost = (() => {
    if (!safeHref) return compactLabel || href;
    try {
      return new URL(safeHref).hostname.replace(/^www\./i, '');
    } catch {
      return compactLabel || safeHref;
    }
  })();

  if (!safeHref) {
    return (
      <span data-testid="markdown-unsafe-link" className="text-[var(--rok-text-secondary)]">
        {children}
      </span>
    );
  }

  const safeCardHref = getSafeHttpUrl(preview?.canonicalUrl) ?? safeHref;

  return (
    <>
      <a
        ref={anchorRef}
        href={safeHref}
        target="_blank"
        rel="noopener noreferrer"
        onMouseEnter={handleEnter}
        onMouseLeave={handleLeave}
        onFocus={handleEnter}
        onBlur={handleLeave}
        {...menuHandlers}
        className="active:opacity-60 underline decoration-current/35 hover:decoration-current underline-offset-[3px] transition-colors"
      >
        {isHttpUrl && siteIcon && (
          <img
            src={siteIcon}
            alt=""
            loading="eager"
            onError={handleFaviconError}
            data-testid="link-inline-favicon"
            className="w-3.5 h-3.5 inline-block mr-1 -mt-[2px] rounded-[3px] shrink-0 align-middle object-contain"
          />
        )}
        {isHttpUrl && isRawUrlLabel ? compactLabel : children}
      </a>
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <a
            ref={cardRef}
            href={safeCardHref}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="link-hover-preview-card"
            onMouseEnter={() => {
              if (closeTimerRef.current !== null) {
                window.clearTimeout(closeTimerRef.current);
                closeTimerRef.current = null;
              }
            }}
            onMouseLeave={handleLeave}
            style={{ left: coords.left, top: coords.top, width: 304 }}
            className="fixed z-[80] block rounded-[16px] bg-[#FFFFFF] dark:bg-[#1E1E22] border border-[var(--rok-border)] shadow-[0_14px_38px_rgba(0,0,0,0.18)] overflow-hidden no-underline text-left transition-opacity"
          >
            {heroImage ? (
              <div className="w-full aspect-[16/9] bg-[var(--rok-bg-surface-2)] overflow-hidden">
                <img
                  src={heroImage}
                  alt={preview?.title || displayHost}
                  onError={() => setHeroBroken(true)}
                  className="w-full h-full object-cover"
                />
              </div>
            ) : directMediaVideo ? (
              <div className="w-full aspect-[16/9] bg-black overflow-hidden">
                <video
                  src={directMediaVideo}
                  muted
                  playsInline
                  preload="metadata"
                  className="w-full h-full object-cover"
                />
              </div>
            ) : null}
            <div className="p-3 space-y-1.5">
              {loading && !preview ? (
                <div className="space-y-1.5 py-0.5">
                  <div className="h-3.5 w-4/5 rounded rok-shimmer" />
                  <div className="h-3 w-3/5 rounded rok-shimmer" />
                </div>
              ) : (
                <>
                  <div className="text-[13.5px] leading-[18px] font-semibold text-[var(--rok-text-primary)] line-clamp-2">
                    {preview?.title || (isRawUrlLabel ? displayHost : rawLabel.trim() || displayHost)}
                  </div>
                  {preview?.description && (
                    <div className="text-[12px] leading-[17px] text-[var(--rok-text-secondary)] line-clamp-3">
                      {preview.description}
                    </div>
                  )}
                </>
              )}
              <div className="pt-0.5 flex items-center justify-between gap-2 text-[11.5px] text-[var(--rok-text-muted)]">
                <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
                  {siteIcon && (
                    <img
                      src={siteIcon}
                      alt=""
                      onError={handleFaviconError}
                      data-testid="link-hover-favicon"
                      className="w-3.5 h-3.5 rounded-[3px] shrink-0 object-contain"
                    />
                  )}
                  <span className="truncate">{formatCompactWebLinkLabel(href, href)}</span>
                </span>
                <ArrowUpRight className="w-3.5 h-3.5 shrink-0 opacity-75" />
              </div>
            </div>
          </a>,
          document.body,
        )}
    </>
  );
};

const EMPTY_PLUGIN_DEEP_LINK_RULES: ActivePluginDeepLinkRule[] = [];

interface MarkdownRenderContextValue {
  agents: AgentSummary[];
  activePluginRules: ActivePluginDeepLinkRule[];
  hq: string;
  streaming: boolean;
  onReplyCode?: (snippet: string, language: string) => void;
  buildLinkMenuHandlers: (
    href: string,
    label: string,
    kind: LinkContextMenuState['kind'],
  ) => Record<string, unknown>;
}

const DEFAULT_MARKDOWN_RENDER_CONTEXT: MarkdownRenderContextValue = {
  agents: EMPTY_AGENTS_MD,
  activePluginRules: EMPTY_PLUGIN_DEEP_LINK_RULES,
  hq: '',
  streaming: false,
  buildLinkMenuHandlers: () => ({}),
};

const MarkdownRenderContext = React.createContext<MarkdownRenderContextValue>(
  DEFAULT_MARKDOWN_RENDER_CONTEXT,
);

const MdH1: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const { agents, hq, streaming } = useContext(MarkdownRenderContext);
  return <h1>{transformInlineNode(children, agents, hq, streaming)}</h1>;
};
const MdH2: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const { agents, hq, streaming } = useContext(MarkdownRenderContext);
  return <h2>{transformInlineNode(children, agents, hq, streaming)}</h2>;
};
const MdH3: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const { agents, hq, streaming } = useContext(MarkdownRenderContext);
  return <h3>{transformInlineNode(children, agents, hq, streaming)}</h3>;
};
const MdH4: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const { agents, hq, streaming } = useContext(MarkdownRenderContext);
  return <h4>{transformInlineNode(children, agents, hq, streaming)}</h4>;
};
const MdH5: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const { agents, hq, streaming } = useContext(MarkdownRenderContext);
  return <h5>{transformInlineNode(children, agents, hq, streaming)}</h5>;
};
const MdH6: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const { agents, hq, streaming } = useContext(MarkdownRenderContext);
  return <h6>{transformInlineNode(children, agents, hq, streaming)}</h6>;
};
const MdP: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const { agents, hq, streaming } = useContext(MarkdownRenderContext);
  return <p>{transformInlineNode(children, agents, hq, streaming)}</p>;
};
const MdLi: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const { agents, hq, streaming } = useContext(MarkdownRenderContext);
  return <li>{transformInlineNode(children, agents, hq, streaming)}</li>;
};
type CalloutKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';

const CALLOUT_PREFIX_RE = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*\r?\n?/i;

function stripCalloutPrefixFromNode(
  node: React.ReactNode,
): { kind: CalloutKind; node: React.ReactNode } | null {
  if (typeof node === 'string') {
    const m = node.match(CALLOUT_PREFIX_RE);
    if (!m) return null;
    return {
      kind: m[1]!.toLowerCase() as CalloutKind,
      node: node.slice(m[0].length),
    };
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const child = node[i];
      if (child === null || child === undefined || child === false || (typeof child === 'string' && !child.trim())) {
        continue;
      }
      const found = stripCalloutPrefixFromNode(child);
      if (!found) return null;
      const next = [...node];
      next[i] = found.node;
      return { kind: found.kind, node: next };
    }
    return null;
  }
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    const found = stripCalloutPrefixFromNode(node.props.children);
    if (!found) return null;
    return {
      kind: found.kind,
      node: React.cloneElement(node, { ...node.props, children: found.node }),
    };
  }
  return null;
}

const MdBlockquote: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const { agents, hq, streaming } = useContext(MarkdownRenderContext);
  const lang = useSessionStore((s) => s.lang);
  const callout = stripCalloutPrefixFromNode(children);
  if (callout) {
    const meta: Record<
      CalloutKind,
      { label: string; bg: string; border: string; bar: string; text: string; Icon: React.ComponentType<{ className?: string }> }
    > = {
      note: {
        label: bi('说明', 'Note', lang),
        bg: 'bg-blue-500/[0.07] dark:bg-blue-400/[0.10]',
        border: 'border-blue-500/25',
        bar: 'bg-blue-500',
        text: 'text-blue-600 dark:text-blue-300',
        Icon: Info,
      },
      tip: {
        label: bi('提示', 'Tip', lang),
        bg: 'bg-emerald-500/[0.07] dark:bg-emerald-400/[0.10]',
        border: 'border-emerald-500/25',
        bar: 'bg-emerald-500',
        text: 'text-emerald-600 dark:text-emerald-300',
        Icon: Lightbulb,
      },
      important: {
        label: bi('重要', 'Important', lang),
        bg: 'bg-purple-500/[0.07] dark:bg-purple-400/[0.10]',
        border: 'border-purple-500/25',
        bar: 'bg-purple-500',
        text: 'text-purple-600 dark:text-purple-300',
        Icon: Sparkles,
      },
      warning: {
        label: bi('注意', 'Warning', lang),
        bg: 'bg-amber-500/[0.08] dark:bg-amber-400/[0.10]',
        border: 'border-amber-500/30',
        bar: 'bg-amber-500',
        text: 'text-amber-600 dark:text-amber-300',
        Icon: AlertTriangle,
      },
      caution: {
        label: bi('警告', 'Caution', lang),
        bg: 'bg-rose-500/[0.08] dark:bg-rose-400/[0.10]',
        border: 'border-rose-500/30',
        bar: 'bg-rose-500',
        text: 'text-rose-600 dark:text-rose-300',
        Icon: ShieldAlert,
      },
    };
    const cfg = meta[callout.kind];
    const Icon = cfg.Icon;
    return (
      <div
        data-testid="markdown-callout-card"
        data-callout-kind={callout.kind}
        className={`not-prose my-2.5 rounded-[12px] border ${cfg.border} ${cfg.bg} px-3.5 py-2.5 relative overflow-hidden`}
      >
        <span className={`absolute left-0 top-0 bottom-0 w-1 ${cfg.bar}`} aria-hidden="true" />
        <div className={`pl-1 flex items-center gap-1.5 text-[12px] font-semibold mb-1 ${cfg.text}`}>
          <Icon className="w-3.5 h-3.5 shrink-0" />
          <span>{cfg.label}</span>
        </div>
        <div className="pl-1 text-[13.5px] leading-relaxed text-[var(--rok-text-primary)] [&>p]:my-1 [&>p:first-child]:mt-0 [&>p:last-child]:mb-0">
          {transformInlineNode(callout.node, agents, hq, streaming)}
        </div>
      </div>
    );
  }
  return <blockquote>{transformInlineNode(children, agents, hq, streaming)}</blockquote>;
};
const MdTd: React.FC<React.TdHTMLAttributes<HTMLTableCellElement>> = ({ children, ...props }) => {
  const { agents, hq, streaming } = useContext(MarkdownRenderContext);
  return <td {...props}>{transformInlineNode(children, agents, hq, streaming)}</td>;
};
const MdTh: React.FC<React.ThHTMLAttributes<HTMLTableCellElement>> = ({ children, ...props }) => {
  const { agents, hq, streaming } = useContext(MarkdownRenderContext);
  return <th {...props}>{transformInlineNode(children, agents, hq, streaming)}</th>;
};
const MdInput: React.FC<React.InputHTMLAttributes<HTMLInputElement>> = ({
  type,
  checked,
  ...props
}) => {
  if (type === 'checkbox') {
    const isChecked = Boolean(checked);
    return (
      <span
        role="checkbox"
        aria-checked={isChecked}
        data-testid="markdown-task-checkbox"
        className={`mt-[3px] inline-flex items-center justify-center w-4 h-4 rounded-[5px] border shrink-0 transition-colors ${
          isChecked
            ? 'bg-[var(--rok-blue-accent)] border-[var(--rok-blue-accent)] text-white'
            : 'bg-[var(--rok-bg-card)] border-[var(--rok-border)] text-transparent'
        }`}
      >
        <Check className="w-2.5 h-2.5 stroke-[3]" />
      </span>
    );
  }
  return <input type={type} checked={checked} {...props} />;
};
const MdTable: React.FC<{ children?: React.ReactNode }> = ({ children }) => (
  <MarkdownTableCard>{children}</MarkdownTableCard>
);
export function formatFriendlyPluginLinkLabel(
  rule: ActivePluginDeepLinkRule,
  rawUrl: string,
  lang: string,
): string {
  const isZh = lang === 'zh' || lang.startsWith('zh');
  const titleObj = rule.title;
  const fromRule = titleObj
    ? (isZh ? titleObj.zh || titleObj.en : titleObj.en || titleObj.zh)
    : '';
  const base =
    fromRule?.trim() ||
    (rule.pluginId === 'agy-remote'
      ? isZh ? '反重力远程' : 'Antigravity Remote'
      : rule.pluginId === 'coding-workbench'
        ? isZh ? '编码工作台' : 'Coding Workbench'
        : rule.pluginId);
  const convMatch = /\/c\/([A-Za-z0-9_-]{6,})/.exec(rawUrl);
  return convMatch?.[1] ? `${base} · ${convMatch[1].slice(0, 8)}` : base;
}

const BARE_PLUGIN_PATH_RE =
  /(^|[\s(:;，。；：、（）「」『』【】"'])(\/(?:plugins|plugin-ui)\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]*[A-Za-z0-9/_~-])?|\/local\/plugins\/[A-Za-z0-9._-]+\/ui(?:\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=-]*[A-Za-z0-9/_~-])?)/g;

/**
 * Rewrites bare relative plugin routes (outside fenced code blocks, inline code, and markdown links)
 * into friendly markdown links when matched against currently active plugin rules.
 */
export function linkifyBarePluginPaths(
  markdown: string,
  rules: ActivePluginDeepLinkRule[],
  lang: string,
): string {
  if (!markdown || rules.length === 0) return markdown;
  if (
    !markdown.includes('/plugins/') &&
    !markdown.includes('/plugin-ui/') &&
    !markdown.includes('/local/plugins/')
  ) {
    return markdown;
  }
  const lines = markdown.split('\n');
  let inFence = false;
  let fenceMarker = '';
  const out = lines.map((line) => {
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = '';
      }
      return line;
    }
    if (inFence) return line;
    // Skip markdown reference link definitions `[label]: /plugins/...`
    if (/^\s*\[[^\]]+\]:\s/.test(line)) return line;
    // Split by inline code spans (supporting multi-backtick spans) and markdown links so labels/code are untouched
    const parts = line.split(/((`+)[^`]*\2|\[[^\]]*\]\([^)]*\))/g);
    return parts
      .map((part, idx) => {
        if (!part || idx % 3 !== 0) return part; // inline code span, backtick capture, or markdown link
        return part.replace(BARE_PLUGIN_PATH_RE, (full, prefix: string, rawPath: string, offset: number) => {
          // Skip markdown link destination `](`, query param `=/plugins/...`, or URL inside `://`
          if (prefix === '(' && offset > 0 && part[offset - 1] === ']') return full;
          if (prefix === '=' || prefix.endsWith('=')) return full;
          if (offset > 0 && part[offset - 1] === '=') return full;
          const clean = rawPath.replace(/[.,;:)。，；：）]+$/, '');
          const trailing = rawPath.slice(clean.length);
          const matched = matchActivePluginDeepLink(clean, rules);
          if (!matched) return full;
          const label = formatFriendlyPluginLinkLabel(matched.rule, clean, lang);
          return `${prefix}[${label}](${clean})${trailing}`;
        });
      })
      .join('');
  });
  return out.join('\n');
}

const MdCode: React.FC<React.HTMLAttributes<HTMLElement>> = ({
  className,
  children,
  ...props
}) => {
  const { streaming, onReplyCode, activePluginRules, buildLinkMenuHandlers } =
    useContext(MarkdownRenderContext);
  const lang = useSessionStore((s) => s.lang);
  const match = /language-([\w+#.:-]+)/.exec(className || '');
  const text = String(children).replace(/\n$/, '');
  const rawLang = match?.[1] ?? '';
  const isBlock = Boolean(match) || text.includes('\n');
  if (isBlock) {
    if (!streaming && normalizeCodeLanguage(rawLang) === 'mermaid') {
      return <MermaidDiagramBlock code={text} />;
    }
    return (
      <CodeBlock
        language={rawLang}
        code={text}
        streaming={streaming}
        onReplyCode={onReplyCode}
      />
    );
  }
  const trimmedCode = text.trim();
  if (isPluginScopedLink(trimmedCode) && activePluginRules.length > 0) {
    const matchedPlugin = matchActivePluginDeepLink(trimmedCode, activePluginRules);
    if (matchedPlugin) {
      const label = formatFriendlyPluginLinkLabel(matchedPlugin.rule, trimmedCode, lang);
      return (
        <a
          href={trimmedCode}
          data-testid="inapp-deep-link"
          data-plugin-id={matchedPlugin.rule.pluginId}
          onClick={(e) => {
            e.preventDefault();
            openPluginDeepLink(matchedPlugin.parsed, matchedPlugin.rule);
          }}
          {...buildLinkMenuHandlers(trimmedCode, label, 'inapp')}
          className="underline decoration-current/45 underline-offset-[3px] hover:decoration-current active:opacity-60 cursor-pointer"
        >
          {label}
        </a>
      );
    }
  }
  return (
    <code className={className} {...props}>
      {children}
    </code>
  );
};
const MdPre: React.FC<{ children?: React.ReactNode }> = ({ children }) => <>{children}</>;
const MdImgInner: React.FC<{ src: string; alt: string }> = ({ src, alt }) => {
  const lang = useSessionStore((s) => s.lang);
  const pushToast = useUiStore((s) => s.pushToast);
  const resolvedSrc = api.transport.assetUrl(src);
  const displaySrc = appendThumbnailWidthParam(resolvedSrc, 720);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(() =>
    getCachedMediaDims(resolvedSrc),
  );
  const [loaded, setLoaded] = useState<boolean>(() => isImageSrcLoaded(displaySrc));
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    setDims(getCachedMediaDims(resolvedSrc));
    setLoaded(isImageSrcLoaded(displaySrc));
  }, [displaySrc, resolvedSrc]);

  const box = computeConstrainedImageBox(dims?.w, dims?.h, 480, 380);
  const handleReady = (el: HTMLImageElement) => {
    if (el.naturalWidth > 0 && el.naturalHeight > 0) {
      setCachedMediaDims(resolvedSrc, el.naturalWidth, el.naturalHeight);
      setDims((prev) =>
        prev && prev.w === el.naturalWidth && prev.h === el.naturalHeight
          ? prev
          : { w: el.naturalWidth, h: el.naturalHeight },
      );
    }
    if (displaySrc) markImageSrcLoaded(displaySrc);
    setLoaded((prev) => (prev ? prev : true));
  };
  const open = () =>
    useUiStore.getState().openLightbox(
      [{ id: `md-${resolvedSrc}`, src: resolvedSrc, name: alt || 'image.png' }],
      0,
    );
  const longPress = useMediaTouchLongPress((x, y) => setMenuPos({ x, y }));
  const imgName = alt || 'image.png';

  return (
    <>
      <span
        data-media-interactive="true"
        style={{
          WebkitTouchCallout: 'none',
          ...(box ? { width: `min(100%, ${box.width}px)`, aspectRatio: `${box.width} / ${box.height}` } : {}),
        }}
        className={
          box
            ? `my-2 block rounded-[12px] overflow-hidden border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/40 cursor-zoom-in select-none ${
                menuPos ? 'ring-2 ring-[var(--rok-blue-accent)]' : ''
              }`
            : 'my-2 block cursor-zoom-in select-none'
        }
        onClick={() => {
          if (longPress.consumeSuppressedClick()) return;
          open();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setMenuPos({ x: e.clientX, y: e.clientY });
        }}
        onPointerDown={longPress.onPointerDown}
        onPointerMove={longPress.onPointerMove}
        onPointerUp={longPress.onPointerUp}
        onPointerCancel={longPress.onPointerCancel}
      >
        <img
          ref={(el) => {
            if (el && el.complete && el.naturalWidth > 0) {
              if (!dims || dims.w !== el.naturalWidth || dims.h !== el.naturalHeight || !loaded) {
                handleReady(el);
              }
            }
          }}
          src={displaySrc}
          alt={imgName}
          width={dims?.w}
          height={dims?.h}
          decoding="async"
          draggable={false}
          style={{ WebkitTouchCallout: 'none', WebkitUserSelect: 'none' }}
          onLoad={(e) => handleReady(e.currentTarget)}
          className={
            box
              ? 'w-full h-full object-contain block pointer-events-none select-none'
              : `max-w-full max-h-[380px] rounded-[12px] border border-[var(--rok-border-subtle)] object-contain block pointer-events-none select-none ${
                  menuPos ? 'ring-2 ring-[var(--rok-blue-accent)]' : ''
                }`
          }
        />
      </span>
      {menuPos && (
        <MediaContextMenu
          open={Boolean(menuPos)}
          x={menuPos.x}
          y={menuPos.y}
          onClose={() => setMenuPos(null)}
          testId="chat-media-context-menu"
          items={[
            {
              id: 'open',
              label: bi('查看大图', 'View image', lang),
              icon: <Maximize2 className="w-3.5 h-3.5" />,
              onSelect: open,
            },
            {
              id: 'copy',
              label: bi('复制图片', 'Copy image', lang),
              icon: <Copy className="w-3.5 h-3.5" />,
              onSelect: () => {
                void copyImageSrcToClipboard(resolvedSrc, lang, pushToast);
              },
            },
            {
              id: 'save',
              label: bi('保存图片', 'Save image', lang),
              icon: <Download className="w-3.5 h-3.5" />,
              onSelect: () => {
                void downloadMediaFromUrl(resolvedSrc, imgName, undefined, lang, pushToast);
              },
            },
          ]}
        />
      )}
    </>
  );
};

const MdImg: React.FC<React.ImgHTMLAttributes<HTMLImageElement>> = ({ src, alt }) => {
  const rawSrc = typeof src === 'string' ? src : '';
  if (!rawSrc) return null;
  return <MdImgInner src={rawSrc} alt={alt || 'Image'} />;
};
const MdA: React.FC<React.AnchorHTMLAttributes<HTMLAnchorElement>> = ({ href, children }) => {
  const { agents, activePluginRules, hq, streaming, buildLinkMenuHandlers } =
    useContext(MarkdownRenderContext);
  const trimmed = typeof href === 'string' ? href.trim() : '';
  if (!trimmed) {
    return (
      <span data-testid="markdown-unsafe-link" className="text-[var(--rok-text-secondary)]">
        {hq ? transformInlineNode(children, [], hq) : children}
      </span>
    );
  }
  const linkLabel = extractNodeText(children).trim() || trimmed;
  const skillRef = parseSkillLinkHref(trimmed);
  if (skillRef) {
    return (
      <a
        href={trimmed}
        role="button"
        data-testid="markdown-skill-chip"
        data-type="skill-reference"
        data-skill-id={skillRef.skillId}
        onClick={(e) => {
          e.preventDefault();
          routeInAppDeepLink(trimmed, linkLabel);
        }}
        {...buildLinkMenuHandlers(trimmed, linkLabel, 'skill')}
        className="sand-skill-chip inline-flex items-center gap-1 px-1.5 py-[1px] mx-0.5 rounded-[6px] bg-black/[0.06] dark:bg-white/[0.12] hover:bg-black/[0.10] dark:hover:bg-white/[0.18] text-[var(--rok-text-primary)] font-medium text-[0.92em] align-baseline no-underline cursor-pointer transition-colors"
      >
        <Sparkles className="w-3 h-3 shrink-0 opacity-75" />
        <span>{hq ? transformInlineNode(children, [], hq) : children}</span>
      </a>
    );
  }
  const msgEntryId = parseSandMessageHref(trimmed);
  if (msgEntryId) {
    return (
      <a
        href={trimmed}
        data-testid="inapp-deep-link"
        onClick={(e) => {
          e.preventDefault();
          routeInAppDeepLink(trimmed, linkLabel);
        }}
        {...buildLinkMenuHandlers(trimmed, linkLabel, 'message')}
        className="active:opacity-60"
      >
        {hq ? transformInlineNode(children, [], hq) : children}
      </a>
    );
  }
  if (isPluginScopedLink(trimmed)) {
    const matchedPlugin = matchActivePluginDeepLink(trimmed, activePluginRules);
    if (!matchedPlugin) {
      return (
        <span
          data-testid="plugin-link-inactive"
          className="text-[var(--rok-text-secondary)]"
        >
          {hq ? transformInlineNode(children, [], hq) : children}
        </span>
      );
    }
    return (
      <a
        href={trimmed}
        data-testid="inapp-deep-link"
        data-plugin-id={matchedPlugin.rule.pluginId}
        onClick={(e) => {
          e.preventDefault();
          openPluginDeepLink(matchedPlugin.parsed, matchedPlugin.rule);
        }}
        {...buildLinkMenuHandlers(trimmed, linkLabel, 'inapp')}
        className="underline decoration-current/45 underline-offset-[3px] hover:decoration-current active:opacity-60 cursor-pointer"
      >
        {hq ? transformInlineNode(children, [], hq) : children}
      </a>
    );
  }
  const isInApp =
    /^(?:rokbot|rokbot-local|grokbot|sand|canvas):\/\//i.test(trimmed) ||
    /^(?:mailto|tel):/i.test(trimmed) ||
    extractLocalCanvasId(trimmed) !== null ||
    /^\/(?!\/)/.test(trimmed);
  if (isInApp) {
    const parsedLink = parseRokBotInAppUri(trimmed);
    const linkedBot =
      parsedLink?.kind === 'agent'
        ? agents.find((ag) => ag.id === parsedLink.agentId)
        : undefined;
    if (parsedLink?.kind === 'agent') {
      return (
        <a
          href={trimmed}
          data-testid="inapp-deep-link"
          onClick={(e) => {
            e.preventDefault();
            routeInAppDeepLink(trimmed, linkLabel);
          }}
          {...buildLinkMenuHandlers(trimmed, linkLabel, 'bot')}
          className="inline-flex items-center gap-1 align-baseline font-medium no-underline hover:opacity-85 active:opacity-60"
        >
          <RokBotLivingAvatar
            id={linkedBot?.id ?? parsedLink.agentId}
            name={linkedBot?.name ?? parsedLink.agentId}
            avatarStyle={(linkedBot as { avatarStyle?: string } | undefined)?.avatarStyle}
            avatarShape={(linkedBot as { avatarShape?: string } | undefined)?.avatarShape}
            avatarColor={(linkedBot as { avatarColor?: string } | undefined)?.avatarColor}
            avatarUrl={linkedBot?.avatarUrl}
            avatarDataUrl={linkedBot?.avatarDataUrl}
            size={15}
            idleAnimated={false}
          />
          <span>{hq ? transformInlineNode(children, [], hq) : children}</span>
        </a>
      );
    }
    const isMailtoTel = /^(?:mailto|tel):/i.test(trimmed);
    return (
      <a
        href={trimmed}
        data-testid="inapp-deep-link"
        onClick={
          isMailtoTel
            ? undefined
            : (e) => {
                e.preventDefault();
                routeInAppDeepLink(trimmed, linkLabel, activePluginRules);
              }
        }
        {...buildLinkMenuHandlers(trimmed, linkLabel, 'inapp')}
        className="underline decoration-current/45 underline-offset-[3px] hover:decoration-current active:opacity-60 cursor-pointer"
      >
        {hq ? transformInlineNode(children, [], hq) : children}
      </a>
    );
  }
  const isHttpUrl = /^https?:\/\//i.test(trimmed);
  return (
    <WebLinkWithHoverCard
      href={trimmed}
      rawLabel={linkLabel}
      isHttpUrl={isHttpUrl}
      streaming={streaming}
      menuHandlers={buildLinkMenuHandlers(trimmed, linkLabel, 'web')}
    >
      {hq ? transformInlineNode(children, [], hq) : children}
    </WebLinkWithHoverCard>
  );
};

const MARKDOWN_COMPONENTS = {
  h1: MdH1,
  h2: MdH2,
  h3: MdH3,
  h4: MdH4,
  h5: MdH5,
  h6: MdH6,
  p: MdP,
  li: MdLi,
  blockquote: MdBlockquote,
  td: MdTd,
  th: MdTh,
  input: MdInput,
  table: MdTable,
  code: MdCode,
  pre: MdPre,
  img: MdImg,
  a: MdA,
} as Parameters<typeof ReactMarkdown>[0]['components'];

const MarkdownBlockRenderer: React.FC<{
  markdown: string;
  agents: AgentSummary[];
  activePluginRules: ActivePluginDeepLinkRule[];
  hq: string;
  streaming: boolean;
  onReplyCode?: (snippet: string, language: string) => void;
  buildLinkMenuHandlers: (
    href: string,
    label: string,
    kind: LinkContextMenuState['kind'],
  ) => Record<string, unknown>;
}> = React.memo(({ markdown, agents, activePluginRules, hq, streaming, onReplyCode, buildLinkMenuHandlers }) => {
  const renderCtx = useMemo<MarkdownRenderContextValue>(
    () => ({ agents, activePluginRules, hq, streaming, onReplyCode, buildLinkMenuHandlers }),
    [agents, activePluginRules, hq, streaming, onReplyCode, buildLinkMenuHandlers],
  );

  const useMath = useMemo(() => hasMathDelimiters(markdown), [markdown]);

  return (
    <MarkdownRenderContext.Provider value={renderCtx}>
      <ReactMarkdown
        remarkPlugins={useMath ? REMARK_PLUGINS_MATH : REMARK_PLUGINS_BASE}
        rehypePlugins={(useMath ? REHYPE_PLUGINS_MATH : REHYPE_PLUGINS_BASE) as unknown as Parameters<typeof ReactMarkdown>[0]['rehypePlugins']}
        urlTransform={mdUrlTransform}
        components={MARKDOWN_COMPONENTS}
      >
        {markdown}
      </ReactMarkdown>
    </MarkdownRenderContext.Provider>
  );
});
MarkdownBlockRenderer.displayName = 'MarkdownBlockRenderer';

/**
 * Escapes CommonMark link-reference-definition-shaped lines whose "destination" is not a
 * URL/path/anchor/angle-bracket (e.g. `[Voice note]: [轻快]第二条来了，…` or `[标签]: 中文正文`),
 * as long as the label is not referenced elsewhere as a reference link (`][label]` / `[label][]`).
 * Leaves fenced code blocks untouched.
 */
export function escapeNonUrlLinkReferenceDefinitions(markdown: string): string {
  if (!markdown || !markdown.includes(']:')) return markdown;
  const lines = markdown.split('\n');
  const candidateLabels = new Set<string>();
  const fence: MarkdownFenceState = { char: '', len: 0 };

  for (const line of lines) {
    if (fence.char || line.includes('```') || line.includes('~~~')) {
      if (stepMarkdownFenceState(line.trim(), fence)) continue;
    }
    if (!line.includes(']:')) continue;
    const m = REF_DEF_LINE_RE.exec(line);
    if (!m) continue;
    const dest = m[4]!.trimStart();
    const firstToken = dest.split(/\s+/)[0] ?? '';
    if (!URL_LIKE_DEST_RE.test(firstToken)) {
      candidateLabels.add(m[2]!.trim().toLowerCase());
    }
  }
  if (candidateLabels.size === 0) return markdown;

  const lowerFull = markdown.toLowerCase();
  const isLabelReferenced = (labelLower: string): boolean =>
    lowerFull.includes(`][${labelLower}]`) || lowerFull.includes(`[${labelLower}][]`);

  fence.char = '';
  fence.len = 0;
  return lines
    .map((line) => {
      if (fence.char || line.includes('```') || line.includes('~~~')) {
        if (stepMarkdownFenceState(line.trim(), fence)) return line;
      }
      if (!line.includes(']:')) return line;
      const m = REF_DEF_LINE_RE.exec(line);
      if (!m) return line;
      const dest = m[4]!.trimStart();
      const firstToken = dest.split(/\s+/)[0] ?? '';
      if (URL_LIKE_DEST_RE.test(firstToken)) return line;
      if (isLabelReferenced(m[2]!.trim().toLowerCase())) return line;
      return `${m[1]}\\[${m[2]}\\]:${m[3]}${m[4]}`;
    })
    .join('\n');
}

interface StreamingRenderCache {
  prevRaw: string;
  finalizedRawOffset: number;
  finalizedBlocks: string[];
  rulesKey: string;
  lastTail: string;
}

function formatNormalizedBlock(
  rawBlock: string,
  streamingBlock: boolean,
  activePluginRules: ActivePluginDeepLinkRule[],
  lang: string,
): string {
  const { body } = extractThinkingBlocks(rawBlock, streamingBlock);
  const base = escapeNonUrlLinkReferenceDefinitions(
    normalizeStreamingMarkdown(body, streamingBlock),
  );
  if (
    activePluginRules.length > 0 &&
    (base.includes('/plugins/') || base.includes('/plugin-ui/') || base.includes('/local/plugins/'))
  ) {
    return linkifyBarePluginPaths(base, activePluginRules, lang);
  }
  return base;
}

const MarkdownContentInner: React.FC<{
  content: string;
  streaming?: boolean;
  highlightQuery?: string;
  onReplyCode?: (snippet: string, language: string) => void;
}> = ({ content, streaming = false, highlightQuery = '', onReplyCode }) => {
  const needsAgents = useMemo(
    () =>
      content.includes('@') ||
      content.includes('rokbot://') ||
      content.includes('rokbot-local://') ||
      content.includes('grokbot://') ||
      content.includes('sand://'),
    [content],
  );
  const hasPluginScopedLink = useMemo(
    () =>
      content.includes('/plugins/') ||
      content.includes('/plugin-ui/') ||
      content.includes('/local/plugins/') ||
      content.includes('://plugins/'),
    [content],
  );
  const agents = useRosterStore((s) =>
    needsAgents ? selectStableMarkdownAgents(s) : EMPTY_AGENTS_MD,
  );
  const { runtime: pluginRuntime } = usePluginRuntime(undefined, {
    enabled: hasPluginScopedLink,
    trackLoading: false,
  });
  const activePluginRules = useMemo(
    () =>
      hasPluginScopedLink
        ? buildActivePluginDeepLinkRules(pluginRuntime)
        : EMPTY_PLUGIN_DEEP_LINK_RULES,
    [hasPluginScopedLink, pluginRuntime],
  );
  const lang = useSessionStore((s) => s.lang);
  const streamCacheRef = useRef<StreamingRenderCache | null>(null);

  const renderedModel = useMemo(() => {
    if (!streaming) {
      streamCacheRef.current = null;
      const { thinkingBlocks, body } = extractThinkingBlocks(content, false);
      const base = escapeNonUrlLinkReferenceDefinitions(body);
      const normalized =
        hasPluginScopedLink && activePluginRules.length > 0
          ? linkifyBarePluginPaths(base, activePluginRules, lang)
          : base;
      return {
        thinkingBlocks,
        finalizedBlocks: null as string[] | null,
        tail: normalized,
      };
    }

    const rulesKey = `${lang}:${activePluginRules.length}:${
      activePluginRules.length > 0 ? activePluginRules.map((r) => r.pluginId).join(',') : ''
    }`;
    const prev = streamCacheRef.current;

    if (prev && prev.prevRaw === content && prev.rulesKey === rulesKey) {
      return {
        thinkingBlocks: [] as ExtractedThinking['thinkingBlocks'],
        finalizedBlocks: prev.finalizedBlocks.length > 0 ? prev.finalizedBlocks : null,
        tail: prev.lastTail,
      };
    }

    let finalizedRawOffset = 0;
    let finalizedBlocks: string[] = [];

    const canReusePrefix =
      prev !== null &&
      prev.rulesKey === rulesKey &&
      content.length >= prev.prevRaw.length &&
      content.startsWith(prev.prevRaw);

    if (canReusePrefix) {
      // If a newly appended chunk introduces a closing thinking tag outside finalized range,
      // re-evaluate from the beginning in case it was a prefill-opened orphan </think>.
      const overlapStart = Math.max(prev.finalizedRawOffset, prev.prevRaw.lastIndexOf('<'));
      const appendedSlice = content.slice(overlapStart);
      if (appendedSlice.includes('<') && THINK_CLOSE_TAG_RE.test(appendedSlice)) {
        finalizedRawOffset = 0;
        finalizedBlocks = [];
      } else {
        finalizedRawOffset = prev.finalizedRawOffset;
        finalizedBlocks = prev.finalizedBlocks;
      }
    }

    let tailRaw = finalizedRawOffset > 0 ? content.slice(finalizedRawOffset) : content;
    let blocksCopied = false;
    while (tailRaw.length > 1200) {
      const splitAt = findSafeStreamingSplitEnd(tailRaw, 600, tailRaw.length - 400);
      if (splitAt < 0) break;
      const chunkRaw = tailRaw.slice(0, splitAt);
      const formattedChunk = formatNormalizedBlock(chunkRaw, false, activePluginRules, lang);
      if (formattedChunk) {
        if (!blocksCopied) {
          finalizedBlocks = finalizedBlocks.slice();
          blocksCopied = true;
        }
        finalizedBlocks.push(formattedChunk);
      }
      finalizedRawOffset += splitAt + 2;
      tailRaw = content.slice(finalizedRawOffset);
    }

    const tail = tailRaw
      ? formatNormalizedBlock(tailRaw, true, activePluginRules, lang)
      : '';

    streamCacheRef.current = {
      prevRaw: content,
      finalizedRawOffset,
      finalizedBlocks,
      rulesKey,
      lastTail: tail,
    };

    return {
      thinkingBlocks: [] as ExtractedThinking['thinkingBlocks'],
      finalizedBlocks: finalizedBlocks.length > 0 ? finalizedBlocks : null,
      tail,
    };
  }, [content, streaming, hasPluginScopedLink, activePluginRules, lang]);
  const { thinkingBlocks, finalizedBlocks, tail } = renderedModel;
  const hq = highlightQuery.trim();

  const [linkMenu, setLinkMenu] = useState<LinkContextMenuState | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const touchOriginRef = useRef<{ x: number; y: number } | null>(null);

  const clearTouchLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    touchOriginRef.current = null;
  }, []);

  useEffect(() => () => clearTouchLongPress(), [clearTouchLongPress]);

  const buildLinkMenuHandlers = useCallback(
    (href: string, label: string, kind: LinkContextMenuState['kind']) => ({
      onContextMenu: (e: React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setLinkMenu({ x: e.clientX, y: e.clientY, href, label: label || href, kind });
      },
      onTouchStart: (e: React.TouchEvent) => {
        const t = e.touches[0];
        if (!t) return;
        clearTouchLongPress();
        touchOriginRef.current = { x: t.clientX, y: t.clientY };
        longPressTimerRef.current = window.setTimeout(() => {
          longPressTimerRef.current = null;
          setLinkMenu({ x: t.clientX, y: t.clientY, href, label: label || href, kind });
        }, 480);
      },
      onTouchMove: (e: React.TouchEvent) => {
        const origin = touchOriginRef.current;
        const t = e.touches[0];
        if (!origin || !t) return;
        if (Math.hypot(t.clientX - origin.x, t.clientY - origin.y) > 10) {
          clearTouchLongPress();
        }
      },
      onTouchEnd: clearTouchLongPress,
      onTouchCancel: clearTouchLongPress,
    }),
    [clearTouchLongPress],
  );

  const openLinkFromMenu = useCallback(
    (menu: LinkContextMenuState) => {
      if (menu.kind === 'web') {
        const safeUrl = getSafeHttpUrl(menu.href);
        if (safeUrl) {
          window.open(safeUrl, '_blank', 'noopener,noreferrer');
        }
        return;
      }
      if (!routeInAppDeepLink(menu.href, menu.label, activePluginRules)) {
        const safeUrl = getSafeHttpUrl(menu.href);
        if (safeUrl) {
          window.open(safeUrl, '_blank', 'noopener,noreferrer');
        }
      }
    },
    [activePluginRules],
  );

  return (
    <div className="rok-prose">
      {thinkingBlocks.map((tb, idx) => (
        <ThinkingAccordion key={idx} text={tb.text} isStreamingOpen={tb.isStreamingOpen} />
      ))}
      {finalizedBlocks ? (
        <>
          {finalizedBlocks.map((block, idx) => (
            <MarkdownBlockRenderer
              key={idx}
              markdown={block}
              agents={agents}
              activePluginRules={activePluginRules}
              hq={hq}
              streaming={false}
              onReplyCode={onReplyCode}
              buildLinkMenuHandlers={buildLinkMenuHandlers}
            />
          ))}
          {tail && (
            <MarkdownBlockRenderer
              key="streaming-tail"
              markdown={tail}
              agents={agents}
              activePluginRules={activePluginRules}
              hq={hq}
              streaming={true}
              onReplyCode={onReplyCode}
              buildLinkMenuHandlers={buildLinkMenuHandlers}
            />
          )}
        </>
      ) : (
        tail && (
          <MarkdownBlockRenderer
            markdown={tail}
            agents={agents}
            activePluginRules={activePluginRules}
            hq={hq}
            streaming={streaming}
            onReplyCode={onReplyCode}
            buildLinkMenuHandlers={buildLinkMenuHandlers}
          />
        )
      )}
      {linkMenu && (
        <MarkdownLinkContextMenu
          menu={linkMenu}
          onClose={() => setLinkMenu(null)}
          onOpen={() => openLinkFromMenu(linkMenu)}
        />
      )}
    </div>
  );
};

export const MarkdownContent = React.memo(MarkdownContentInner);
MarkdownContent.displayName = 'MarkdownContent';
