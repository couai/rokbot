import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Database,
  Download,
  FileArchive,
  FileAudio,
  FileCode,
  FileCode2,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileVideo,
  Globe,
  Grid2x2,
  Loader2,
  Music,
  Pause,
  Play,
  Presentation,
  RotateCcw,
  RotateCw,
  Table,
  Volume2,
} from 'lucide-react';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi, formatBytes } from '@/lib/i18n';
import { loadAttachmentBlobUrlViaChunks } from '@/lib/legacy-media-fallback';
import { useMediaTouchLongPress } from '@/lib/media-actions';
import { useViewportMediaVisible } from '@/lib/viewport-lazy';
import {
  appendThumbnailWidthParam,
  getMemoryMediaUrl,
  readCachedMediaBlobUrl,
  setMemoryMediaUrl,
  writeCachedMediaDataUrl,
} from '@/lib/media-cache';
import { selectEffectiveTheme, useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { Modal } from '@/components/common/Modal';
import {
  WaveformScrubBars,
  cycleWaveformSpeed,
  formatMediaClock,
  formatWaveformSpeed,
  type WaveformSpeed,
} from './AudioWaveformBubble';
import { MarkdownContent, highlightCodeToHtml, normalizeCodeLanguage } from './MarkdownContent';

export interface FileVisualSpec {
  category: string;
  color: string;
  Icon: React.FC<{ className?: string }>;
}

/** 17 colored file type icon mappings for FileAttachmentCard. */
export const FILE_VISUAL_THEMES: Record<string, FileVisualSpec> = {
  pdf: { category: 'pdf', color: '#E5484D', Icon: FileText },
  word: { category: 'word', color: '#2563EB', Icon: FileText },
  sheet: { category: 'sheet', color: '#16A34A', Icon: FileSpreadsheet },
  csv: { category: 'csv', color: '#059669', Icon: Table },
  slides: { category: 'slides', color: '#EA580C', Icon: Presentation },
  markdown: { category: 'markdown', color: '#4F46E5', Icon: FileCode2 },
  text: { category: 'text', color: '#6B7280', Icon: FileText },
  data: { category: 'data', color: '#0891B2', Icon: FileJson },
  script: { category: 'script', color: '#D97706', Icon: FileCode },
  backend: { category: 'backend', color: '#7C3AED', Icon: FileCode },
  web: { category: 'web', color: '#DB2777', Icon: Globe },
  shell: { category: 'shell', color: '#334155', Icon: FileTerminal },
  sql: { category: 'sql', color: '#0284C7', Icon: Database },
  archive: { category: 'archive', color: '#CA8A04', Icon: FileArchive },
  audio: { category: 'audio', color: '#EC4899', Icon: FileAudio },
  video: { category: 'video', color: '#8B5CF6', Icon: FileVideo },
  image: { category: 'image', color: '#10B981', Icon: FileImage },
};

const EXT_TO_CATEGORY: Record<string, keyof typeof FILE_VISUAL_THEMES> = {
  pdf: 'pdf',
  doc: 'word', docx: 'word', rtf: 'word', odt: 'word',
  xls: 'sheet', xlsx: 'sheet', ods: 'sheet', numbers: 'sheet',
  csv: 'csv', tsv: 'csv',
  ppt: 'slides', pptx: 'slides', key: 'slides', odp: 'slides',
  md: 'markdown', mdx: 'markdown', markdown: 'markdown',
  txt: 'text', log: 'text', ini: 'text', env: 'text', conf: 'text',
  json: 'data', yaml: 'data', yml: 'data', toml: 'data', xml: 'data',
  js: 'script', ts: 'script', tsx: 'script', jsx: 'script', mjs: 'script', cjs: 'script',
  py: 'backend', rb: 'backend', go: 'backend', rs: 'backend', java: 'backend', kt: 'backend', swift: 'backend', c: 'backend', cpp: 'backend', h: 'backend',
  html: 'web', htm: 'web', css: 'web', scss: 'web', less: 'web',
  sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell', ps1: 'shell',
  sql: 'sql', db: 'sql', sqlite: 'sql',
  zip: 'archive', tar: 'archive', gz: 'archive', bz2: 'archive', '7z': 'archive', rar: 'archive',
  mp3: 'audio', m4a: 'audio', wav: 'audio', ogg: 'audio', aac: 'audio', flac: 'audio', opus: 'audio', weba: 'audio',
  mp4: 'video', mov: 'video', webm: 'video', mkv: 'video', avi: 'video', m4v: 'video', ogv: 'video',
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', svg: 'image', heic: 'image', ico: 'image',
};

export function extractFileExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0 || dot === filename.length - 1) return '';
  return filename.slice(dot + 1).toLowerCase();
}

export function resolveFileVisual(filename: string, mimeType?: string): FileVisualSpec {
  const ext = extractFileExtension(filename);
  const cat = EXT_TO_CATEGORY[ext];
  if (cat && FILE_VISUAL_THEMES[cat]) return FILE_VISUAL_THEMES[cat]!;
  const m = (mimeType ?? '').toLowerCase();
  if (m.startsWith('audio/')) return FILE_VISUAL_THEMES.audio!;
  if (m.startsWith('video/')) return FILE_VISUAL_THEMES.video!;
  if (m.startsWith('image/')) return FILE_VISUAL_THEMES.image!;
  if (m === 'application/pdf') return FILE_VISUAL_THEMES.pdf!;
  if (m.includes('html')) return FILE_VISUAL_THEMES.web!;
  if (m.includes('csv')) return FILE_VISUAL_THEMES.csv!;
  if (m.includes('markdown')) return FILE_VISUAL_THEMES.markdown!;
  return FILE_VISUAL_THEMES.text!;
}

/** Strips file extension (shown in badge) and applies middle-ellipsis truncation. */
export function formatStrippedMiddleEllipsis(filename: string, maxLen = 26): string {
  const dot = filename.lastIndexOf('.');
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  if (stem.length <= maxLen) return stem;
  const keepHead = Math.ceil((maxLen - 1) * 0.58);
  const keepTail = Math.max(4, maxLen - 1 - keepHead);
  return `${stem.slice(0, keepHead)}…${stem.slice(-keepTail)}`;
}

export type InlineDocumentPreviewKind =
  | 'pdf'
  | 'html'
  | 'markdown'
  | 'csv'
  | 'json'
  | 'code'
  | 'text';

const CODE_PREVIEW_EXTS = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs',
  'py', 'py3', 'go', 'rs', 'swift', 'kt', 'kts', 'java',
  'c', 'cpp', 'cc', 'h', 'hpp', 'cs', 'rb', 'php',
  'sh', 'bash', 'zsh', 'fish', 'ps1',
  'sql', 'css', 'scss', 'less', 'yaml', 'yml', 'toml', 'xml',
  'dockerfile', 'graphql', 'gql', 'lua', 'r', 'scala', 'dart',
]);

export function detectDocumentPreviewKind(filename: string, mimeType?: string): InlineDocumentPreviewKind | null {
  const ext = extractFileExtension(filename);
  const m = (mimeType ?? '').toLowerCase();
  if (ext === 'pdf' || m === 'application/pdf') return 'pdf';
  if (ext === 'html' || ext === 'htm' || m === 'text/html') return 'html';
  if (ext === 'md' || ext === 'mdx' || ext === 'markdown' || m === 'text/markdown') return 'markdown';
  if (ext === 'csv' || ext === 'tsv' || m === 'text/csv') return 'csv';
  if (ext === 'json' || ext === 'jsonc' || ext === 'json5' || m === 'application/json') return 'json';
  if (
    CODE_PREVIEW_EXTS.has(ext) ||
    m.includes('javascript') ||
    m.includes('typescript') ||
    m.includes('x-python') ||
    m.includes('x-sh') ||
    m === 'text/css'
  ) {
    return 'code';
  }
  if (ext === 'txt' || ext === 'log' || ext === 'ini' || ext === 'env' || ext === 'conf' || m.startsWith('text/')) {
    return 'text';
  }
  return null;
}

export const STRICT_HTML_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'";

const WEBRTC_WIPE_CODE =
  "(function(){try{Object.defineProperty(window,'RTCPeerConnection',{value:undefined,configurable:false});Object.defineProperty(window,'webkitRTCPeerConnection',{value:undefined,configurable:false});Object.defineProperty(window,'mozRTCPeerConnection',{value:undefined,configurable:false});if(navigator.mediaDevices){navigator.mediaDevices.getUserMedia=undefined;}}catch(e){}})();";

const WEBRTC_WIPE_SCRIPT = `<script>${WEBRTC_WIPE_CODE}</script>`;

const RAW_TEXT_HTML_TAG_RE = /<\/?(script|style|textarea|title|xmp)\b[^>]*>/gi;
const UNSAFE_HTML_URL_ATTR_NAMES = new Set(['href', 'xlink:href', 'src', 'action', 'formaction']);
const NAV_HTML_URL_ATTR_NAMES = new Set(['href', 'xlink:href', 'action', 'formaction']);

function isUnsafeUriScheme(val: string, attrName?: string): boolean {
  const normalized = val.replace(/[\u0000-\u0020\u007f]+/g, '');
  if (/^(?:javascript|vbscript):/i.test(normalized)) {
    return true;
  }
  if (
    attrName &&
    NAV_HTML_URL_ATTR_NAMES.has(attrName) &&
    /^data:(?:text\/html|application\/xhtml\+xml|image\/svg\+xml)/i.test(normalized)
  ) {
    return true;
  }
  return false;
}

function stripUntrustedMetaAndCommentsFallback(html: string): string {
  // Remove comments and dangerous meta/base tags outside raw-text elements (<script>, <style>, etc.)
  const rawBlockRe = /<(script|style|textarea|title|xmp)\b[\s\S]*?<\/\1\s*>/gi;
  let out = '';
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  const cleanChunk = (chunk: string) =>
    chunk
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<base\b[^>]*>/gi, '')
      .replace(
        /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"\s*(?:content-security-policy(?:-report-only)?|refresh)\s*"|'\s*(?:content-security-policy(?:-report-only)?|refresh)\s*'|(?:content-security-policy(?:-report-only)?|refresh)(?=[\s/>]))[^>]*>/gi,
        '',
      );
  while ((m = rawBlockRe.exec(html)) !== null) {
    out += cleanChunk(html.slice(lastIdx, m.index)) + m[0];
    lastIdx = m.index + m[0].length;
  }
  out += cleanChunk(html.slice(lastIdx));
  return out;
}

function findRealTagMatch(
  html: string,
  tagName: 'head' | '/head' | 'html' | 'body',
): { index: number; fullMatch: string; attrs: string } | null {
  const ranges: Array<[number, number]> = [];
  RAW_TEXT_HTML_TAG_RE.lastIndex = 0;
  let openTag: string | null = null;
  let openEnd = -1;
  let m: RegExpExecArray | null;
  while ((m = RAW_TEXT_HTML_TAG_RE.exec(html)) !== null) {
    const isClose = m[0].startsWith('</');
    const name = m[1]!.toLowerCase();
    if (!openTag && !isClose) {
      openTag = name;
      openEnd = m.index + m[0].length;
    } else if (openTag === name && isClose) {
      ranges.push([openEnd, m.index]);
      openTag = null;
      openEnd = -1;
    }
  }
  if (openTag) {
    ranges.push([openEnd, html.length]);
  }
  const escaped = tagName.replace('/', '\\/');
  const tagRe = new RegExp(`<${escaped}(\\s[^>]*)?>`, 'gi');
  while ((m = tagRe.exec(html)) !== null) {
    const idx = m.index;
    const insideRaw = ranges.some(([start, end]) => idx >= start && idx < end);
    if (!insideRaw) {
      return { index: idx, fullMatch: m[0], attrs: m[1] ?? '' };
    }
  }
  return null;
}

export interface SandboxedHtmlBuildOptions {
  csp: string;
  wipeWebRtc?: boolean;
  stripScriptsAndHandlers?: boolean;
  theme?: 'light' | 'dark';
  themeMode?: 'script' | 'style';
  htmlDataTheme?: 'light' | 'dark';
  defaultBodyStyle?: string;
}

/**
 * Parses and wraps untrusted HTML with a strict CSP prelude at the real document root
 * (never inside HTML comments or <script>/<style> blocks), stripping untrusted <base>
 * and conflicting <meta http-equiv="Content-Security-Policy"> tags.
 */
export function buildSandboxedHtmlDocument(
  rawHtml: string,
  options: SandboxedHtmlBuildOptions,
): string {
  const {
    csp,
    wipeWebRtc = false,
    stripScriptsAndHandlers = false,
    theme,
    themeMode = 'script',
    htmlDataTheme,
    defaultBodyStyle,
  } = options;

  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(rawHtml, 'text/html');

    // Strip untrusted <base> and conflicting CSP meta tags anywhere in the parsed document
    doc.querySelectorAll('base').forEach((el) => el.remove());
    doc.querySelectorAll('meta[http-equiv]').forEach((el) => {
      const equiv = el.getAttribute('http-equiv')?.trim().toLowerCase();
      if (
        equiv === 'content-security-policy' ||
        equiv === 'content-security-policy-report-only' ||
        equiv === 'refresh'
      ) {
        el.remove();
      }
    });

    if (stripScriptsAndHandlers) {
      doc
        .querySelectorAll('script, iframe, object, embed, foreignObject')
        .forEach((el) => el.remove());
      doc.querySelectorAll('*').forEach((el) => {
        for (const attr of Array.from(el.attributes)) {
          const name = attr.name.toLowerCase();
          if (name.startsWith('on')) {
            el.removeAttribute(attr.name);
          } else if (UNSAFE_HTML_URL_ATTR_NAMES.has(name) && isUnsafeUriScheme(attr.value, name)) {
            el.setAttribute(attr.name, '#');
          }
        }
      });
    }

    let head = doc.head;
    if (!head) {
      head = doc.createElement('head');
      doc.documentElement.prepend(head);
    }

    if (htmlDataTheme) {
      doc.documentElement.setAttribute('data-theme', htmlDataTheme);
    }

    if (defaultBodyStyle && doc.body && !doc.body.getAttribute('style')) {
      const cleaned = stripUntrustedMetaAndCommentsFallback(rawHtml);
      if (!findRealTagMatch(cleaned, 'body')) {
        doc.body.setAttribute('style', defaultBodyStyle);
      }
    }

    const headPrependNodes: Node[] = [];
    const cspMeta = doc.createElement('meta');
    cspMeta.setAttribute('http-equiv', 'Content-Security-Policy');
    cspMeta.setAttribute('content', csp);
    headPrependNodes.push(cspMeta);

    if (!head.querySelector('meta[charset]')) {
      const charsetMeta = doc.createElement('meta');
      charsetMeta.setAttribute('charset', 'utf-8');
      headPrependNodes.push(charsetMeta);
    }

    if (wipeWebRtc) {
      const wipeEl = doc.createElement('script');
      wipeEl.textContent = WEBRTC_WIPE_CODE;
      headPrependNodes.push(wipeEl);
    }

    if (theme && themeMode === 'style') {
      const styleEl = doc.createElement('style');
      styleEl.textContent =
        theme === 'dark'
          ? ':root{color-scheme:dark;}html,body{background:#141414;color:#f5f5f7;}'
          : ':root{color-scheme:light;}';
      headPrependNodes.push(styleEl);
    }

    head.prepend(...headPrependNodes);

    if ((theme === 'light' || theme === 'dark') && themeMode === 'script') {
      const themeEl = doc.createElement('script');
      themeEl.textContent = `(function(){try{document.documentElement.dataset.theme='${theme}';document.documentElement.style.colorScheme='${theme}';}catch(e){}})();`;
      head.append(themeEl);
    }

    return `<!DOCTYPE html>${doc.documentElement.outerHTML}`;
  }

  // Comment- and raw-text-aware fallback when DOMParser is unavailable (e.g. SSR)
  let out = stripUntrustedMetaAndCommentsFallback(rawHtml);
  const cspMetaTag = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
  const wipeTag = wipeWebRtc ? WEBRTC_WIPE_SCRIPT : '';
  const themeStyleTag =
    theme && themeMode === 'style'
      ? theme === 'dark'
        ? '<style>:root{color-scheme:dark;}html,body{background:#141414;color:#f5f5f7;}</style>'
        : '<style>:root{color-scheme:light;}</style>'
      : '';
  const prelude = `${cspMetaTag}${wipeTag}${themeStyleTag}`;
  const themeScript =
    (theme === 'light' || theme === 'dark') && themeMode === 'script'
      ? `<script>(function(){try{document.documentElement.dataset.theme='${theme}';document.documentElement.style.colorScheme='${theme}';}catch(e){}})();</script>`
      : '';

  if (htmlDataTheme) {
    const htmlMatch = findRealTagMatch(out, 'html');
    if (htmlMatch) {
      out =
        out.slice(0, htmlMatch.index) +
        `<html${htmlMatch.attrs} data-theme="${htmlDataTheme}">` +
        out.slice(htmlMatch.index + htmlMatch.fullMatch.length);
    }
  }

  const headMatch = findRealTagMatch(out, 'head');
  if (headMatch) {
    out =
      out.slice(0, headMatch.index) +
      `<head${headMatch.attrs}>${prelude}` +
      out.slice(headMatch.index + headMatch.fullMatch.length);
    if (themeScript) {
      const closeHead = findRealTagMatch(out, '/head');
      if (closeHead) {
        out =
          out.slice(0, closeHead.index) +
          themeScript +
          out.slice(closeHead.index);
      } else {
        out = `${out}${themeScript}`;
      }
    }
    return out;
  }

  const htmlMatch = findRealTagMatch(out, 'html');
  if (htmlMatch) {
    return (
      out.slice(0, htmlMatch.index) +
      `<html${htmlMatch.attrs}><head><meta charset="utf-8">${prelude}${themeScript}</head>` +
      out.slice(htmlMatch.index + htmlMatch.fullMatch.length)
    );
  }

  const htmlAttr = htmlDataTheme ? ` data-theme="${htmlDataTheme}"` : '';
  const bodyAttr = defaultBodyStyle ? ` style="${defaultBodyStyle}"` : '';
  return `<!DOCTYPE html><html${htmlAttr}><head>${cspMetaTag}<meta charset="utf-8">${wipeTag}${themeStyleTag}${themeScript}</head><body${bodyAttr}>${out}</body></html>`;
}

/** Wraps raw HTML with a strict CSP prelude, WebRTC API wipe, and optional theme sync for safe sandbox="allow-scripts" iframes. */
export function buildSandboxedHtmlSrcDoc(rawHtml: string, theme?: 'light' | 'dark'): string {
  return buildSandboxedHtmlDocument(rawHtml, {
    csp: STRICT_HTML_SANDBOX_CSP,
    wipeWebRtc: true,
    theme,
    themeMode: 'script',
  });
}

/** Folded-page file icon badge for staged composer tiles and cards. */
export const FileKindIcon: React.FC<{
  filename: string;
  mimeType?: string;
  size?: 'sm' | 'md';
}> = ({ filename, mimeType, size = 'md' }) => {
  const visual = resolveFileVisual(filename, mimeType);
  const ext = extractFileExtension(filename).slice(0, 4).toUpperCase() || 'FILE';
  const Icon = visual.Icon;
  const dims = size === 'sm' ? 'w-8 h-9' : 'w-10 h-12';
  return (
    <div
      data-testid="file-kind-icon"
      data-file-category={visual.category}
      style={{ borderColor: `color-mix(in srgb, ${visual.color} 32%, transparent)` }}
      className={`relative ${dims} rounded-[8px] border bg-[var(--rok-bg-card)] flex flex-col items-center justify-center shadow-2xs overflow-hidden select-none shrink-0`}
    >
      {/* Folded top-right corner */}
      <span
        aria-hidden="true"
        style={{ backgroundColor: `color-mix(in srgb, ${visual.color} 22%, var(--rok-bg-surface-2))` }}
        className="absolute top-0 right-0 w-2.5 h-2.5 rounded-bl-[4px]"
      />
      <span style={{ color: visual.color }}>
        <Icon className={size === 'sm' ? 'w-3.5 h-3.5' : 'w-4 h-4'} />
      </span>
      <span
        style={{ color: visual.color }}
        className="mt-0.5 text-[8.5px] font-mono font-bold tracking-tight leading-none"
      >
        {ext}
      </span>
    </div>
  );
};

export const VideoDurationPill: React.FC<{ durationSec?: number; className?: string }> = ({
  durationSec,
  className = '',
}) => {
  const label =
    durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 0
      ? formatMediaClock(durationSec)
      : 'VIDEO';
  return (
    <span
      data-testid="video-duration-pill"
      className={`px-1.5 py-0.5 rounded-full bg-black/65 text-white text-[10.5px] font-mono tabular-nums font-semibold leading-none inline-flex items-center gap-1 ${className}`}
    >
      <Play className="w-2.5 h-2.5 fill-current" />
      <span>{label}</span>
    </span>
  );
};

const JsonTreeNode: React.FC<{ label?: string; value: unknown; depth?: number }> = ({
  label,
  value,
  depth = 0,
}) => {
  const [expanded, setExpanded] = useState(depth < 2);

  if (value === null || typeof value !== 'object') {
    const valColor =
      typeof value === 'string'
        ? 'text-[#059669] dark:text-[#34D399]'
        : typeof value === 'number'
          ? 'text-[#2563EB] dark:text-[#60A5FA]'
          : typeof value === 'boolean'
            ? 'text-[#D97706] dark:text-[#FBBF24]'
            : 'text-[var(--rok-text-muted)]';
    return (
      <div className="pl-3 py-0.5 font-mono text-[12px] leading-[1.45] flex items-baseline gap-1.5 break-all">
        {label !== undefined && (
          <span className="text-[var(--rok-text-secondary)] shrink-0">{JSON.stringify(label)}:</span>
        )}
        <span className={valColor}>{JSON.stringify(value)}</span>
      </div>
    );
  }

  const isArr = Array.isArray(value);
  const entries = isArr ? value.map((v, i) => [String(i), v] as const) : Object.entries(value);
  const openBracket = isArr ? '[' : '{';
  const closeBracket = isArr ? ']' : '}';

  return (
    <div className="pl-3 font-mono text-[12px] leading-[1.45]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex items-center gap-1 py-0.5 text-left hover:text-[var(--rok-blue-accent)] cursor-pointer"
      >
        {expanded ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronRight className="w-3 h-3 shrink-0" />}
        {label !== undefined && (
          <span className="text-[var(--rok-text-secondary)]">{JSON.stringify(label)}:</span>
        )}
        <span className="text-[var(--rok-text-muted)]">
          {openBracket}
          {!expanded ? `${entries.length}${isArr ? ' items' : ' keys'}${closeBracket}` : ''}
        </span>
      </button>
      {expanded && (
        <div className="border-l border-[var(--rok-border-subtle)] ml-1.5">
          {entries.map(([k, v]) => (
            <JsonTreeNode key={k} label={isArr ? undefined : k} value={v} depth={depth + 1} />
          ))}
          <div className="pl-3 text-[var(--rok-text-muted)]">{closeBracket}</div>
        </div>
      )}
    </div>
  );
};

export function parseCsvRows(csvText: string, delimiter = ','): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i += 1) {
    const ch = csvText[i]!;
    if (inQuotes) {
      if (ch === '"' && csvText[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && csvText[i + 1] === '\n') i += 1;
      row.push(cell);
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export const FileAttachmentCard: React.FC<{
  name: string;
  mimeType?: string;
  sizeBytes?: number;
  durationMs?: number;
  lang?: import('@/lib/i18n').Lang;
  onOpen: () => void;
  onDownload?: () => void;
}> = ({ name, mimeType, sizeBytes, durationMs, lang = 'zh', onOpen, onDownload }) => {
  const visual = resolveFileVisual(name, mimeType);
  const ext = extractFileExtension(name);
  const extBadge = ext ? ext.slice(0, 5).toUpperCase() : 'FILE';
  const stem = formatStrippedMiddleEllipsis(name);
  const Icon = visual.Icon;

  const metaParts: string[] = [];
  if (durationMs && durationMs > 0) metaParts.push(formatMediaClock(durationMs / 1000));
  if (sizeBytes && sizeBytes > 0) metaParts.push(formatBytes(sizeBytes));

  return (
    <div
      data-testid="file-attachment-card"
      data-file-category={visual.category}
      className="flex items-center gap-2.5 px-3 py-2.5 rounded-[16px] rok-squircle bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[var(--rok-text-primary)] text-[13px] shadow-[0_2px_10px_rgba(0,0,0,0.03)] dark:shadow-none hover:bg-[var(--rok-bg-surface-2)]/70 transition max-w-[320px]"
    >
      <button
        type="button"
        data-testid="file-attachment-open"
        onClick={onOpen}
        className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
      >
        <span
          style={{
            backgroundColor: `color-mix(in srgb, ${visual.color} 14%, transparent)`,
            color: visual.color,
          }}
          className="w-9 h-9 rounded-[10px] flex items-center justify-center shrink-0"
        >
          <Icon className="w-4 h-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span data-testid="file-card-stem" className="block font-medium truncate">
            {stem}
          </span>
          <span className="flex items-center gap-1.5 text-[11px] text-[var(--rok-text-muted)] font-mono tabular-nums">
            <span className="px-1 py-0 rounded bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] font-semibold">
              {extBadge}
            </span>
            {metaParts.length > 0 && <span>{metaParts.join(' · ')}</span>}
          </span>
        </span>
      </button>
      {onDownload && (
        <button
          type="button"
          data-testid="file-attachment-download"
          onClick={(e) => {
            e.stopPropagation();
            onDownload();
          }}
          aria-label={bi('下载文件', 'Download file', lang)}
          className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)] cursor-pointer shrink-0 transition"
        >
          <Download className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
};

export const AudioNowPlayingModal: React.FC<{
  open: boolean;
  onClose: () => void;
  src: string;
  name: string;
  durationMs?: number;
  peaks?: number[];
  lang?: import('@/lib/i18n').Lang;
  onOpenTranscript?: () => void;
  onDownload?: () => void;
}> = ({
  open,
  onClose,
  src,
  name,
  durationMs,
  peaks,
  lang = 'zh',
  onOpenTranscript,
  onDownload,
}) => {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(() =>
    durationMs && Number.isFinite(durationMs) && durationMs > 0 ? durationMs / 1000 : 0,
  );
  const [currentTime, setCurrentTime] = useState(0);
  const [speed, setSpeed] = useState<WaveformSpeed>(1);
  const [volume, setVolume] = useState(1);

  useEffect(() => {
    if (!open) {
      audioRef.current?.pause();
      setPlaying(false);
    }
  }, [open]);

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el || !src) return;
    if (el.paused) {
      el.playbackRate = speed;
      el.volume = volume;
      void el.play().catch(() => undefined);
    } else {
      el.pause();
    }
  };

  const skipBy = (deltaSec: number) => {
    const el = audioRef.current;
    if (!el) return;
    const total = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : duration;
    const next = Math.max(0, total > 0 ? Math.min(total, el.currentTime + deltaSec) : el.currentTime + deltaSec);
    el.currentTime = next;
    setCurrentTime(next);
  };

  const seekByRatio = (ratio: number) => {
    const el = audioRef.current;
    if (!el) return;
    const total = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : duration;
    if (!total) return;
    const target = Math.min(total, Math.max(0, ratio * total));
    el.currentTime = target;
    setCurrentTime(target);
  };

  const progress = duration > 0 ? Math.min(1, currentTime / duration) : 0;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={bi('音频播放', 'Now Playing', lang)}
      maxWidthClass="max-w-sm"
      testId="audio-now-playing-modal"
    >
      <div className="p-5 flex flex-col items-center gap-4">
        {src && (
          <audio
            ref={audioRef}
            src={src}
            preload="metadata"
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration;
              if (Number.isFinite(d) && d > 0) setDuration(d);
            }}
            onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => {
              setPlaying(false);
              setCurrentTime(0);
            }}
          />
        )}

        {/* 0.86 <-> 1.0 artwork spring */}
        <div
          data-testid="audio-now-playing-artwork"
          style={{
            transform: `scale(${playing ? 1 : 0.86})`,
            transition: 'transform 320ms cubic-bezier(0.22, 1.28, 0.36, 1)',
          }}
          className="w-36 h-36 rounded-[26px] bg-gradient-to-br from-[#EC4899]/20 via-[#8B5CF6]/20 to-[#2563EB]/20 border border-[var(--rok-border)] flex items-center justify-center shadow-md"
        >
          <Music className="w-14 h-14 text-[#EC4899]" />
        </div>

        <div className="text-center w-full min-w-0">
          <div className="text-[15px] font-semibold text-[var(--rok-text-primary)] truncate">
            {name}
          </div>
          <div className="text-[12px] text-[var(--rok-text-muted)] font-mono tabular-nums mt-0.5">
            {formatMediaClock(currentTime)} / {formatMediaClock(duration)}
          </div>
        </div>

        <div className="w-full px-2">
          <WaveformScrubBars
            progress={progress}
            bars={peaks}
            label={name}
            playing={playing}
            onSeekRatio={src ? seekByRatio : undefined}
          />
        </div>

        {/* Transport controls: -15s, Play/Pause, +15s */}
        <div className="flex items-center justify-center gap-4">
          <button
            type="button"
            data-testid="audio-np-back-15"
            onClick={() => skipBy(-15)}
            aria-label="-15s"
            className="h-9 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[12px] font-mono font-semibold flex items-center gap-1 cursor-pointer hover:opacity-85 transition"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>15s</span>
          </button>
          <button
            type="button"
            data-testid="audio-np-play"
            disabled={!src}
            onClick={togglePlay}
            aria-label={playing ? 'Pause' : 'Play'}
            className="w-12 h-12 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] flex items-center justify-center cursor-pointer hover:opacity-90 active:scale-95 transition disabled:opacity-40"
          >
            {playing ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5 ml-0.5" />}
          </button>
          <button
            type="button"
            data-testid="audio-np-fwd-15"
            onClick={() => skipBy(15)}
            aria-label="+15s"
            className="h-9 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[12px] font-mono font-semibold flex items-center gap-1 cursor-pointer hover:opacity-85 transition"
          >
            <span>15s</span>
            <RotateCw className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Volume + Speed + Actions */}
        <div className="w-full flex items-center gap-3 pt-1">
          <Volume2 className="w-4 h-4 text-[var(--rok-text-muted)] shrink-0" />
          <input
            type="range"
            data-testid="audio-np-volume"
            min={0}
            max={1}
            step={0.05}
            value={volume}
            aria-label={bi('音量', 'Volume', lang)}
            onChange={(e) => {
              const v = Number(e.target.value);
              setVolume(v);
              if (audioRef.current) audioRef.current.volume = v;
            }}
            className="flex-1 accent-[var(--rok-blue-accent)]"
          />
          <button
            type="button"
            data-testid="audio-np-speed"
            onClick={() => {
              const next = cycleWaveformSpeed(speed);
              setSpeed(next);
              if (audioRef.current) audioRef.current.playbackRate = next;
            }}
            className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11.5px] font-mono tabular-nums font-semibold cursor-pointer"
          >
            {formatWaveformSpeed(speed)}
          </button>
        </div>

        <div className="w-full flex items-center justify-between gap-2 pt-1">
          {onOpenTranscript ? (
            <button
              type="button"
              data-testid="audio-now-playing-transcript-btn"
              onClick={() => {
                onClose();
                onOpenTranscript();
              }}
              className="flex-1 h-9 px-3 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[13px] font-semibold cursor-pointer transition"
            >
              {bi('查看文字稿', 'View Transcript', lang)}
            </button>
          ) : (
            <div />
          )}
          {onDownload && (
            <button
              type="button"
              data-testid="audio-now-playing-download-btn"
              onClick={onDownload}
              className="h-9 px-3.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[13px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{bi('下载', 'Download', lang)}</span>
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
};

function base64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const clean = b64.includes(',') ? b64.split(',').pop() || '' : b64;
  const bin = atob(clean);
  const bytes = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function isPdfMagicHeader(bytes: Uint8Array): boolean {
  let start = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    start = 3;
  }
  const limit = Math.min(bytes.length, start + 16);
  while (start < limit && (bytes[start] === 0x20 || bytes[start] === 0x09 || bytes[start] === 0x0a || bytes[start] === 0x0d)) {
    start += 1;
  }
  return (
    bytes.length >= start + 5 &&
    bytes[start] === 0x25 && // %
    bytes[start + 1] === 0x50 && // P
    bytes[start + 2] === 0x44 && // D
    bytes[start + 3] === 0x46 && // F
    bytes[start + 4] === 0x2d // -
  );
}

export function createPdfBlobUrlFromBytes(bytes: Uint8Array<ArrayBuffer>): string {
  if (typeof URL.createObjectURL !== 'function') return '';
  const blob = new Blob([bytes], { type: 'application/pdf' });
  return URL.createObjectURL(blob);
}

export function createPdfBlobUrlFromBase64(b64: string): string {
  return createPdfBlobUrlFromBytes(base64ToUint8Array(b64));
}

const UNSAFE_PDF_MIME_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/xml',
  'application/xml',
]);

export async function fetchVerifiedPdfBlobUrl(
  url: string,
  options?: { signal?: AbortSignal; invalidPdfMessage?: string },
): Promise<string> {
  const trimmed = url.trim();
  if (!trimmed) {
    throw new Error(options?.invalidPdfMessage ?? 'PDF source unavailable');
  }
  if (trimmed.startsWith('data:')) {
    const match = /^data:([^;,]+)?(;base64)?,(.*)$/is.exec(trimmed);
    if (!match) {
      throw new Error(options?.invalidPdfMessage ?? 'Invalid PDF data URL');
    }
    const mime = (match[1] ?? '').trim().toLowerCase();
    if (mime && mime !== 'application/pdf') {
      throw new Error(options?.invalidPdfMessage ?? `Unexpected PDF MIME type: ${mime}`);
    }
    const isBase64 = Boolean(match[2]);
    const payload = match[3] ?? '';
    let bytes: Uint8Array<ArrayBuffer>;
    if (isBase64) {
      bytes = base64ToUint8Array(payload);
    } else {
      const encoded = new TextEncoder().encode(decodeURIComponent(payload));
      bytes = new Uint8Array(new ArrayBuffer(encoded.byteLength));
      bytes.set(encoded);
    }
    if (!mime && !isPdfMagicHeader(bytes)) {
      throw new Error(options?.invalidPdfMessage ?? 'Response is not a valid PDF document');
    }
    const blobUrl = createPdfBlobUrlFromBytes(bytes);
    if (!blobUrl) throw new Error(options?.invalidPdfMessage ?? 'Blob URL creation unavailable');
    return blobUrl;
  }

  const resp = await fetch(trimmed, { credentials: 'include', signal: options?.signal });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}`);
  }
  const ct = (resp.headers?.get?.('content-type') || '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (UNSAFE_PDF_MIME_TYPES.has(ct)) {
    throw new Error(options?.invalidPdfMessage ?? `Refusing unsafe MIME type for PDF: ${ct}`);
  }
  const buf = await resp.arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (ct !== 'application/pdf' && !isPdfMagicHeader(bytes)) {
    throw new Error(options?.invalidPdfMessage ?? 'Response is not a valid PDF document');
  }
  const blobUrl = createPdfBlobUrlFromBytes(bytes);
  if (!blobUrl) throw new Error(options?.invalidPdfMessage ?? 'Blob URL creation unavailable');
  return blobUrl;
}

export const DocumentPreviewModal: React.FC<{
  open: boolean;
  onClose: () => void;
  agentId: string;
  name: string;
  mimeType?: string;
  path?: string;
  streamUrl?: string;
  loadBase64?: () => Promise<string>;
  lang?: import('@/lib/i18n').Lang;
  onDownload?: () => void;
}> = ({ open, onClose, agentId, name, mimeType, path, streamUrl, loadBase64, lang = 'zh', onDownload }) => {
  const effectiveTheme = useSessionStore(selectEffectiveTheme);
  const theme = effectiveTheme === 'dark' ? 'github-dark' : 'github-light';
  const kind = detectDocumentPreviewKind(name, mimeType) ?? 'text';
  const [loading, setLoading] = useState(false);
  const [textContent, setTextContent] = useState<string>('');
  const [pdfBlobUrl, setPdfBlobUrl] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [htmlSourceMode, setHtmlSourceMode] = useState(false);
  const [jsonViewMode, setJsonViewMode] = useState<'tree' | 'pretty'>('tree');
  const [highlightedCode, setHighlightedCode] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    let createdBlobUrl: string | null = null;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    setLoading(true);
    setError(null);
    setTextContent('');
    setPdfBlobUrl('');
    setHighlightedCode(null);
    setCopied(false);

    const commitPdfBlobUrl = (url: string | null | undefined): boolean => {
      if (!url) return false;
      if (cancelled) {
        if (typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(url);
        }
        return true;
      }
      createdBlobUrl = url;
      setPdfBlobUrl(url);
      setLoading(false);
      return true;
    };

    const load = async () => {
      if (kind === 'pdf') {
        if (loadBase64) {
          try {
            const b64 = await loadBase64();
            if (cancelled) return;
            const url = createPdfBlobUrlFromBytes(base64ToUint8Array(b64));
            if (commitPdfBlobUrl(url)) return;
            setLoading(false);
            return;
          } catch {
            // fall through
          }
        }
        if (streamUrl) {
          let fetchErr: unknown = null;
          try {
            const url = await fetchVerifiedPdfBlobUrl(streamUrl, {
              signal: controller?.signal,
              invalidPdfMessage: bi('响应内容不是有效的 PDF 文档', 'Response is not a valid PDF document', lang),
            });
            commitPdfBlobUrl(url);
            return;
          } catch (err) {
            fetchErr = err;
          }
          if (path) {
            try {
              const chunkUrl = await loadAttachmentBlobUrlViaChunks(agentId, path, 'application/pdf');
              if (commitPdfBlobUrl(chunkUrl)) return;
            } catch {
              // fall through to error state (never render raw streamUrl directly)
            }
          }
          if (!cancelled) {
            setError(
              fetchErr instanceof Error
                ? fetchErr.message
                : bi('无法预览 PDF', 'PDF preview unavailable', lang),
            );
            setLoading(false);
          }
          return;
        }
        if (path) {
          try {
            const chunkUrl = await loadAttachmentBlobUrlViaChunks(agentId, path, 'application/pdf');
            if (commitPdfBlobUrl(chunkUrl)) return;
          } catch {
            try {
              const chunk = await api.readAttachmentChunk(agentId, path, 0, 4 * 1024 * 1024);
              if (cancelled) return;
              const url = createPdfBlobUrlFromBytes(base64ToUint8Array(chunk.bytesBase64));
              if (!commitPdfBlobUrl(url)) {
                setLoading(false);
              }
              return;
            } catch {
              // fall through
            }
          }
        }
        if (!cancelled) setLoading(false);
        return;
      }

      if (loadBase64) {
        try {
          const b64 = await loadBase64();
          const decoded = new TextDecoder().decode(base64ToUint8Array(b64));
          if (!cancelled) {
            setTextContent(decoded);
            setLoading(false);
          }
          return;
        } catch {
          // fall through to streamUrl / readAttachmentChunk
        }
      }
      if (streamUrl) {
        try {
          const resp = await fetch(streamUrl, {
            credentials: 'include',
            signal: controller?.signal,
          });
          if (resp.ok) {
            const txt = await resp.text();
            if (!cancelled) {
              setTextContent(txt);
              setLoading(false);
            }
            return;
          }
        } catch {
          // fallback to chunked read
        }
      }
      if (cancelled) return;
      if (path) {
        try {
          const chunk = await api.readAttachmentChunk(agentId, path, 0, 512 * 1024);
          const decoded = new TextDecoder().decode(base64ToUint8Array(chunk.bytesBase64));
          if (!cancelled) {
            setTextContent(decoded);
            setLoading(false);
          }
          return;
        } catch (err) {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : bi('预览加载失败', 'Failed to load preview', lang));
            setLoading(false);
          }
          return;
        }
      }
      if (!cancelled) {
        setError(bi('暂无可预览内容', 'Preview unavailable', lang));
        setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
      controller?.abort();
      if (createdBlobUrl && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(createdBlobUrl);
      }
    };
  }, [agentId, kind, lang, loadBase64, open, path, streamUrl]);

  useEffect(() => {
    if (!open || kind !== 'code' || !textContent) return;
    let cancelled = false;
    const ext = extractFileExtension(name);
    const codeLang = normalizeCodeLanguage(ext || 'text');
    void highlightCodeToHtml(textContent, codeLang, theme).then((html) => {
      if (!cancelled && html) setHighlightedCode(html);
    });
    return () => {
      cancelled = true;
    };
  }, [kind, name, open, textContent, theme]);

  const csvRows = useMemo(() => {
    if (kind !== 'csv' || !textContent) return [];
    const ext = extractFileExtension(name);
    return parseCsvRows(textContent, ext === 'tsv' ? '\t' : ',');
  }, [kind, name, textContent]);

  const parsedJson = useMemo<{ ok: true; data: unknown; pretty: string } | { ok: false }>(() => {
    if (kind !== 'json' || !textContent) return { ok: false };
    try {
      const data = JSON.parse(textContent);
      return { ok: true, data, pretty: JSON.stringify(data, null, 2) };
    } catch {
      return { ok: false };
    }
  }, [kind, textContent]);

  const handleCopyDocText = async () => {
    const content =
      kind === 'json' && parsedJson.ok ? parsedJson.pretty : textContent;
    if (!content) return;
    try {
      await copyTextToClipboard(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      useUiStore.getState().pushToast(bi('复制失败', 'Copy failed', lang), 'danger');
    }
  };

  const sandboxedHtml = useMemo(
    () => (kind === 'html' && textContent ? buildSandboxedHtmlSrcDoc(textContent) : ''),
    [kind, textContent],
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={name}
      maxWidthClass="w-full sm:max-w-[min(94vw,1400px)]"
      testId="document-preview-modal"
    >
      <div className="p-4 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="text-[12px] font-mono uppercase px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]">
            {kind}
          </span>
          <div className="flex items-center gap-2">
            {kind === 'html' && (
              <div
                data-testid="doc-preview-html-toggle"
                role="tablist"
                className="inline-flex items-center p-0.5 rounded-full bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)]"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={!htmlSourceMode}
                  data-testid="doc-preview-html-mode-preview"
                  onClick={() => setHtmlSourceMode(false)}
                  className={`h-7 px-3 rounded-full text-[12px] font-medium cursor-pointer transition ${
                    !htmlSourceMode
                      ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                      : 'text-[var(--rok-text-secondary)]'
                  }`}
                >
                  {bi('预览', 'Preview', lang)}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={htmlSourceMode}
                  data-testid="doc-preview-html-mode-source"
                  onClick={() => setHtmlSourceMode(true)}
                  className={`h-7 px-3 rounded-full text-[12px] font-medium cursor-pointer transition ${
                    htmlSourceMode
                      ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                      : 'text-[var(--rok-text-secondary)]'
                  }`}
                >
                  {bi('源码', 'Source', lang)}
                </button>
              </div>
            )}

            {kind === 'json' && parsedJson.ok && (
              <div
                data-testid="doc-preview-json-toggle"
                role="tablist"
                className="inline-flex items-center p-0.5 rounded-full bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)]"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={jsonViewMode === 'tree'}
                  data-testid="doc-preview-json-tree-btn"
                  onClick={() => setJsonViewMode('tree')}
                  className={`h-7 px-3 rounded-full text-[12px] font-medium cursor-pointer transition ${
                    jsonViewMode === 'tree'
                      ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                      : 'text-[var(--rok-text-secondary)]'
                  }`}
                >
                  {bi('树形', 'Tree', lang)}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={jsonViewMode === 'pretty'}
                  data-testid="doc-preview-json-pretty-btn"
                  onClick={() => setJsonViewMode('pretty')}
                  className={`h-7 px-3 rounded-full text-[12px] font-medium cursor-pointer transition ${
                    jsonViewMode === 'pretty'
                      ? 'bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs'
                      : 'text-[var(--rok-text-secondary)]'
                  }`}
                >
                  {bi('格式化', 'Pretty', lang)}
                </button>
              </div>
            )}

            {(kind === 'code' || kind === 'json' || kind === 'text' || kind === 'markdown') && textContent && (
              <button
                type="button"
                data-testid="doc-preview-copy"
                onClick={() => void handleCopyDocText()}
                className="h-8 px-3 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-primary)] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer hover:opacity-85"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-[var(--rok-success)]" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copied ? bi('已复制', 'Copied', lang) : bi('复制', 'Copy', lang)}</span>
              </button>
            )}

            {onDownload && (
              <button
                type="button"
                data-testid="doc-preview-download"
                onClick={onDownload}
                className="h-8 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{bi('下载', 'Download', lang)}</span>
              </button>
            )}
          </div>
        </div>

        {kind === 'pdf' ? (
          loading ? (
            <div className="py-12 flex justify-center text-[var(--rok-text-muted)]">
              <Loader2 className="w-5 h-5 animate-spin" />
            </div>
          ) : error ? (
            <div
              data-testid="doc-preview-pdf-error"
              className="p-4 rounded-[12px] bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] text-[13px]"
            >
              {error}
            </div>
          ) : pdfBlobUrl ? (
            <iframe
              title={name}
              data-testid="doc-preview-pdf"
              src={pdfBlobUrl}
              className="w-full h-[calc(92vh-140px)] min-h-[420px] rounded-[12px] border border-[var(--rok-border)] bg-white"
            />
          ) : (
            <div className="py-10 text-center text-[13px] text-[var(--rok-text-muted)]">
              {bi('无法预览 PDF', 'PDF preview unavailable', lang)}
            </div>
          )
        ) : loading ? (
          <div className="py-12 flex justify-center text-[var(--rok-text-muted)]">
            <Loader2 className="w-5 h-5 animate-spin" />
          </div>
        ) : error ? (
          <div className="p-4 rounded-[12px] bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] text-[13px]">
            {error}
          </div>
        ) : kind === 'markdown' ? (
          <div data-testid="doc-preview-markdown" className="max-h-[calc(92vh-140px)] overflow-y-auto p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)]/40">
            <MarkdownContent content={textContent} />
          </div>
        ) : kind === 'html' ? (
          htmlSourceMode ? (
            <pre data-testid="doc-preview-html-source" className="max-h-[calc(92vh-140px)] overflow-auto p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)] text-[12.5px] font-mono whitespace-pre-wrap break-words">
              {textContent}
            </pre>
          ) : (
            <iframe
              title={name}
              data-testid="doc-preview-html"
              sandbox="allow-scripts"
              srcDoc={sandboxedHtml}
              className="w-full h-[calc(92vh-140px)] min-h-[420px] rounded-[12px] border border-[var(--rok-border)] bg-white"
            />
          )
        ) : kind === 'json' && parsedJson.ok ? (
          jsonViewMode === 'tree' ? (
            <div
              data-testid="doc-preview-json-tree"
              className="max-h-[calc(92vh-140px)] overflow-auto p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)]"
            >
              <JsonTreeNode value={parsedJson.data} />
            </div>
          ) : (
            <pre
              data-testid="doc-preview-json-pretty"
              className="max-h-[calc(92vh-140px)] overflow-auto p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)] text-[12.5px] font-mono whitespace-pre-wrap break-words"
            >
              {parsedJson.pretty}
            </pre>
          )
        ) : kind === 'code' ? (
          <div
            data-testid="doc-preview-code"
            className="max-h-[calc(92vh-140px)] overflow-auto rounded-[12px] bg-[var(--rok-bg-code-block)] border border-[var(--rok-border-subtle)] p-3 text-[12.5px] font-mono"
          >
            {highlightedCode ? (
              <div
                className="[&>pre]:!bg-transparent [&>pre]:!m-0 [&>pre]:!p-0"
                dangerouslySetInnerHTML={{ __html: highlightedCode }}
              />
            ) : (
              <pre className="m-0 whitespace-pre overflow-x-auto">{textContent}</pre>
            )}
          </div>
        ) : kind === 'csv' && csvRows.length > 0 ? (
          <div data-testid="doc-preview-csv" className="rok-table-card rok-table-fullscreen !my-0 max-h-[calc(92vh-140px)] overflow-auto">
            <div className="rok-table-wrap">
              <table>
                <thead>
                  <tr>
                    {csvRows[0]!.map((cell, cIdx) => (
                      <th key={cIdx}>{cell}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {csvRows.slice(1).map((r, rIdx) => (
                    <tr key={rIdx}>
                      {r.map((cell, cIdx) => (
                        <td key={cIdx}>{cell}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <pre data-testid="doc-preview-text" className="max-h-[calc(92vh-140px)] overflow-auto p-3 rounded-[12px] bg-[var(--rok-bg-surface-2)] text-[12.5px] font-mono whitespace-pre-wrap break-words">
            {textContent}
          </pre>
        )}
      </div>
    </Modal>
  );
};

export interface FanImageItem {
  path?: string;
  url?: string;
  name: string;
  caption?: string;
  sourceEntryId?: string;
}

const ImageFanPileInner: React.FC<{
  agentId: string;
  images: FanImageItem[];
  onOpenIndex: (index: number, resolvedUrls: string[]) => void;
  onMediaContextMenu?: (
    pos: { clientX: number; clientY: number },
    index: number,
    resolvedUrl: string,
  ) => void;
  activeMenuIndex?: number | null;
  renderActiveCaption?: (img: FanImageItem, index: number) => React.ReactNode;
}> = ({
  agentId,
  images,
  onOpenIndex,
  onMediaContextMenu,
  activeMenuIndex = null,
  renderActiveCaption,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const [resolvedMap, setResolvedMap] = useState<Record<number, string>>({});
  const [frontIndex, setFrontIndex] = useState(0);
  const [gridOpen, setGridOpen] = useState(false);
  const swipeStartXRef = useRef<number | null>(null);
  const fallbackTriedRef = useRef<Set<string>>(new Set());
  const pileRef = useRef<HTMLDivElement | null>(null);
  const isTouchDevice =
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(hover: none) and (pointer: coarse)')?.matches);
  const inViewport = useViewportMediaVisible(pileRef, gridOpen, {
    rootMargin: '250px 0px',
    settleMs: isTouchDevice ? 120 : 0,
  });

  const count = images.length;
  const safeFront = count > 0 ? ((frontIndex % count) + count) % count : 0;

  const streamInfos = useMemo(
    () =>
      images.map((img) => {
        if (!img.path) {
          const direct = img.url ? api.transport.assetUrl(img.url) : '';
          return { fullUrl: direct, thumbUrl: direct, preferDesktopStream: false };
        }
        const fullUrl = api.transport.assetUrl(
          `/local/attachments/stream?agentId=${encodeURIComponent(agentId)}&path=${encodeURIComponent(img.path)}`,
        );
        const thumbUrl = appendThumbnailWidthParam(fullUrl, 480);
        return {
          fullUrl,
          thumbUrl,
          preferDesktopStream: thumbUrl.startsWith('rokbot-host://'),
        };
      }),
    [agentId, images],
  );

  useEffect(() => {
    fallbackTriedRef.current.clear();
  }, [agentId, images]);

  // Desktop streams render thumbnails immediately without RPC; web/legacy lazily resolves visible fan slots first.
  useEffect(() => {
    if (!inViewport && !gridOpen) return;
    let cancelled = false;
    const targetIndices = gridOpen
      ? images.map((_, i) => i)
      : count > 0
        ? Array.from(
            new Set([safeFront, (safeFront + 1) % count, (safeFront + 2) % count]),
          )
        : [];

    targetIndices.forEach((idx) => {
      const img = images[idx];
      if (!img) return;
      if (img.url && /^(?:data:|blob:)/i.test(img.url)) {
        setResolvedMap((prev) => (prev[idx] ? prev : { ...prev, [idx]: img.url! }));
        return;
      }
      if (img.path) {
        const info = streamInfos[idx];
        if (info?.preferDesktopStream) {
          return;
        }
        const cacheKey = `img:${agentId}:${img.path}`;
        const memHit = getMemoryMediaUrl(cacheKey);
        if (memHit) {
          setResolvedMap((prev) => (prev[idx] === memHit ? prev : { ...prev, [idx]: memHit }));
          return;
        }
        void (async () => {
          const persisted = await readCachedMediaBlobUrl(cacheKey);
          if (cancelled) return;
          if (persisted) {
            setResolvedMap((prev) => (prev[idx] ? prev : { ...prev, [idx]: persisted }));
            return;
          }
          try {
            const res = await api.readAttachmentImage(img.path!, agentId);
            if (!cancelled && res?.dataUrl) {
              setMemoryMediaUrl(cacheKey, res.dataUrl);
              void writeCachedMediaDataUrl(cacheKey, res.dataUrl);
              setResolvedMap((prev) => ({ ...prev, [idx]: res.dataUrl }));
            }
          } catch {
            if (!cancelled && img.path) {
              const fallback = img.url
                ? api.transport.assetUrl(img.url)
                : api.transport.assetUrl(
                    `/local/attachments/stream?agentId=${encodeURIComponent(agentId)}&path=${encodeURIComponent(img.path)}`,
                  );
              setResolvedMap((prev) => ({ ...prev, [idx]: fallback }));
            }
          }
        })();
        return;
      }
      if (img.url) {
        const u = api.transport.assetUrl(img.url);
        setResolvedMap((prev) => (prev[idx] ? prev : { ...prev, [idx]: u }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [agentId, count, gridOpen, images, inViewport, safeFront, streamInfos]);

  const getDisplaySrc = useCallback(
    (idx: number): string | undefined => {
      const override = resolvedMap[idx];
      if (override) return override;
      const info = streamInfos[idx];
      if (info?.preferDesktopStream) return info.thumbUrl;
      return undefined;
    },
    [resolvedMap, streamInfos],
  );

  const handleFanImageError = useCallback(
    (idx: number) => {
      const img = images[idx];
      const info = streamInfos[idx];
      if (!img?.path || !info?.preferDesktopStream) return;
      const key = `${agentId}:${img.path}:${idx}`;
      if (fallbackTriedRef.current.has(key)) return;
      fallbackTriedRef.current.add(key);
      void api
        .readAttachmentImage(img.path, agentId)
        .then((res) => {
          if (res?.dataUrl) {
            const cacheKey = `img:${agentId}:${img.path}`;
            setMemoryMediaUrl(cacheKey, res.dataUrl);
            void writeCachedMediaDataUrl(cacheKey, res.dataUrl);
            setResolvedMap((prev) => ({ ...prev, [idx]: res.dataUrl }));
          }
        })
        .catch(() => {
          // ignore
        });
    },
    [agentId, images, streamInfos],
  );

  const cycle = useCallback(
    (delta: number) => {
      if (count <= 1) return;
      setFrontIndex((cur) => (((cur + delta) % count) + count) % count);
    },
    [count],
  );

  const resolvedUrls = images.map((_, i) => {
    const override = resolvedMap[i];
    if (override) return override;
    const info = streamInfos[i];
    if (info?.preferDesktopStream) return info.fullUrl;
    return '';
  });

  const frontLongPress = useMediaTouchLongPress((x, y) => {
    if (!onMediaContextMenu || count === 0) return;
    onMediaContextMenu({ clientX: x, clientY: y }, safeFront, resolvedUrls[safeFront] || '');
  });

  const gridLongPressTargetRef = useRef<{ idx: number; url: string }>({ idx: 0, url: '' });
  const gridLongPress = useMediaTouchLongPress((x, y) => {
    if (!onMediaContextMenu) return;
    const target = gridLongPressTargetRef.current;
    onMediaContextMenu({ clientX: x, clientY: y }, target.idx, target.url);
  });

  // Monotonic fan geometry: back-left (-5deg), back-right (+4deg), front (0deg, zIndex: 4)
  const fanSlots: Array<{ imgIdx: number; zIndex: number; transform: string }> = [];
  if (count >= 3) {
    fanSlots.push({
      imgIdx: (safeFront + 2) % count,
      zIndex: 2,
      transform: 'translate(-12px, 4px) rotate(-5deg)',
    });
  }
  if (count >= 2) {
    fanSlots.push({
      imgIdx: (safeFront + 1) % count,
      zIndex: 3,
      transform: 'translate(10px, 2px) rotate(4deg)',
    });
  }
  if (count >= 1) {
    fanSlots.push({
      imgIdx: safeFront,
      zIndex: 4,
      transform: 'translate(0px, 0px) rotate(0deg)',
    });
  }

  const hasAnyCaption = useMemo(
    () => images.some((img) => Boolean(img.caption && img.caption.trim())),
    [images],
  );

  return (
    <div className="flex flex-col items-start max-w-full">
      <div
        ref={pileRef}
        data-testid="image-fan-pile"
        onPointerDown={(e) => {
          swipeStartXRef.current = e.clientX;
          frontLongPress.onPointerDown(e);
        }}
        onPointerMove={(e) => {
          if (swipeStartXRef.current !== null && Math.abs(e.clientX - swipeStartXRef.current) > 10) {
            frontLongPress.onPointerCancel();
          }
          frontLongPress.onPointerMove(e);
        }}
        onPointerUp={(e) => {
          frontLongPress.onPointerUp();
          if (swipeStartXRef.current === null) return;
          const dx = e.clientX - swipeStartXRef.current;
          swipeStartXRef.current = null;
          if (Math.abs(dx) >= 32) {
            cycle(dx < 0 ? 1 : -1);
          }
        }}
        onPointerCancel={() => {
          swipeStartXRef.current = null;
          frontLongPress.onPointerCancel();
        }}
        className="relative w-48 h-44 my-1 group/fan select-none"
      >
        {fanSlots.map(({ imgIdx, zIndex, transform }) => {
          const img = images[imgIdx]!;
          const src = getDisplaySrc(imgIdx);
          const isFront = imgIdx === safeFront;
          return (
            <button
              key={`${img.path ?? img.url ?? img.name}-${imgIdx}`}
              type="button"
              data-testid={isFront ? 'image-fan-front-card' : undefined}
              data-media-interactive={isFront ? 'true' : undefined}
              onClick={() => {
                if (isFront && frontLongPress.consumeSuppressedClick()) return;
                onOpenIndex(safeFront, resolvedUrls);
              }}
              onContextMenu={
                isFront && onMediaContextMenu
                  ? (e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onMediaContextMenu(
                        { clientX: e.clientX, clientY: e.clientY },
                        safeFront,
                        resolvedUrls[safeFront] || '',
                      );
                    }
                  : undefined
              }
              style={{
                transform,
                zIndex,
                ...(isFront ? { WebkitTouchCallout: 'none' } : undefined),
              }}
              className={`absolute inset-2 rounded-[16px] overflow-hidden border-2 border-[var(--rok-bg-paper)] shadow-md bg-[var(--rok-bg-card)] transition-transform duration-200 cursor-zoom-in focus:outline-none hover:scale-[1.02] select-none ${
                isFront && activeMenuIndex === safeFront ? 'ring-2 ring-[var(--rok-blue-accent)]' : ''
              }`}
            >
              {src ? (
                <img
                  src={src}
                  alt={img.name}
                  decoding="async"
                  draggable={false}
                  style={{ WebkitTouchCallout: 'none', WebkitUserSelect: 'none' }}
                  onError={() => handleFanImageError(imgIdx)}
                  className="w-full h-full object-cover pointer-events-none select-none"
                />
              ) : (
                <div className="w-full h-full rok-shimmer" />
              )}
            </button>
          );
        })}

        {count > 1 && (
          <>
            <button
              type="button"
              data-testid="image-fan-prev"
              onClick={(e) => {
                e.stopPropagation();
                cycle(-1);
              }}
              aria-label={bi('上一张', 'Previous', lang)}
              className="absolute left-0 top-1/2 -translate-y-1/2 z-10 w-6 h-6 rounded-full bg-black/55 text-white flex items-center justify-center opacity-0 group-hover/fan:opacity-100 focus:opacity-100 transition cursor-pointer"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              data-testid="image-fan-next"
              onClick={(e) => {
                e.stopPropagation();
                cycle(1);
              }}
              aria-label={bi('下一张', 'Next', lang)}
              className="absolute right-0 top-1/2 -translate-y-1/2 z-10 w-6 h-6 rounded-full bg-black/55 text-white flex items-center justify-center opacity-0 group-hover/fan:opacity-100 focus:opacity-100 transition cursor-pointer"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </>
        )}

        <button
          type="button"
          data-testid="image-fan-pile-count"
          onClick={(e) => {
            e.stopPropagation();
            setGridOpen(true);
          }}
          title={bi('查看全部图片', 'View all images', lang)}
          className="absolute bottom-3 right-3 z-10 px-2 py-0.5 rounded-full bg-black/75 hover:bg-black/90 text-white text-[11.5px] font-semibold tabular-nums inline-flex items-center gap-1 cursor-pointer transition"
        >
          <Grid2x2 className="w-3 h-3" />
          <span>
            {safeFront + 1} / {count}
          </span>
        </button>
      </div>

      {renderActiveCaption && count > 0 ? renderActiveCaption(images[safeFront]!, safeFront) : null}

      <Modal
        open={gridOpen}
        onClose={() => setGridOpen(false)}
        title={bi(`全部图片 (${count})`, `All Images (${count})`, lang)}
        maxWidthClass="max-w-2xl"
        testId="image-fan-grid-modal"
      >
        <div className="p-4 grid grid-cols-2 sm:grid-cols-3 gap-2.5 max-h-[65vh] overflow-y-auto">
          {images.map((img, idx) => {
            const src = getDisplaySrc(idx);
            const fullUrl = resolvedUrls[idx] || src || '';
            const tileBtn = (
              <button
                key={hasAnyCaption ? undefined : `${img.path ?? img.url ?? img.name}-${idx}`}
                type="button"
                data-testid={`image-fan-grid-item-${idx}`}
                data-media-interactive="true"
                style={{ WebkitTouchCallout: 'none' }}
                onClick={() => {
                  if (gridLongPress.consumeSuppressedClick()) return;
                  setGridOpen(false);
                  onOpenIndex(idx, resolvedUrls);
                }}
                onContextMenu={
                  onMediaContextMenu
                    ? (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        onMediaContextMenu({ clientX: e.clientX, clientY: e.clientY }, idx, fullUrl);
                      }
                    : undefined
                }
                onPointerDown={(e) => {
                  gridLongPressTargetRef.current = { idx, url: fullUrl };
                  gridLongPress.onPointerDown(e);
                }}
                onPointerMove={gridLongPress.onPointerMove}
                onPointerUp={gridLongPress.onPointerUp}
                onPointerCancel={gridLongPress.onPointerCancel}
                className={`w-full aspect-square rounded-[12px] overflow-hidden border border-[var(--rok-border)] bg-[var(--rok-bg-surface-2)] cursor-zoom-in hover:opacity-90 transition select-none ${
                  activeMenuIndex === idx ? 'ring-2 ring-[var(--rok-blue-accent)]' : ''
                }`}
              >
                {src ? (
                  <img
                    src={src}
                    alt={img.name}
                    decoding="async"
                    draggable={false}
                    style={{ WebkitTouchCallout: 'none', WebkitUserSelect: 'none' }}
                    onError={() => handleFanImageError(idx)}
                    className="w-full h-full object-cover pointer-events-none select-none"
                  />
                ) : (
                  <div className="w-full h-full rok-shimmer" />
                )}
              </button>
            );
            if (!hasAnyCaption) return tileBtn;
            return (
              <div
                key={`${img.path ?? img.url ?? img.name}-${idx}`}
                className="flex flex-col gap-1 min-w-0"
              >
                {tileBtn}
                {img.caption ? (
                  <div
                    data-testid={`image-fan-grid-caption-${idx}`}
                    className="px-1 text-[11.5px] leading-[1.35] text-[var(--rok-text-secondary)] line-clamp-2 break-words"
                  >
                    {img.caption}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </Modal>
    </div>
  );
};

export const ImageFanPile = React.memo(ImageFanPileInner);
ImageFanPile.displayName = 'ImageFanPile';
