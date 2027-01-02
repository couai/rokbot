import { readImageDimensions } from '../server/attachments.js';
import {
  OASIS_MAX_PNG_BYTES,
  isOasisAvailable,
  runOasisAction,
  type OasisClientConfig,
} from './oasis-browser.js';
import type { ToolRunnerAccess } from './tools/types.js';

export const MAX_HTML_CARD_BYTES = 256 * 1024;

const RENDER_CARD_ALIASES: Record<string, string> = {
  stock: 'finance-quote',
  stock_quote: 'finance-quote',
  portfolio: 'finance-holdings',
  holdings: 'finance-holdings',
  travel: 'places',
  place: 'places',
  flight: 'flights',
  hotel: 'hotels',
  rental_car: 'rental-cars',
  'rental-car': 'rental-cars',
  x_post: 'x-post',
  calendar: 'calendar-event',
  draft_message: 'draft-message',
  mcp_app: 'mcp-app',
  'summary-card': 'summary',
  metrics: 'summary',
  kpi: 'summary',
  compare: 'comparison',
  'comparison-card': 'comparison',
  timeline: 'steps',
  checklist: 'steps',
  'steps-card': 'steps',
  alert: 'callout',
  note: 'callout',
  'callout-card': 'callout',
  blocks: 'bento',
  'bento-card': 'bento',
  html: 'html-card',
  html_card: 'html-card',
  'widget-html': 'html-card',
  'html-widget': 'html-card',
  document: 'document-card',
  pdf: 'document-card',
  'pdf-card': 'document-card',
  'doc-card': 'document-card',
};

export function canonicalizeRenderCardType(rawType: string): string {
  const trimmed = rawType.trim();
  if (!trimmed) return 'mcp-app';
  return RENDER_CARD_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

export function detectInteractiveHtml(html: string): boolean {
  if (!html) return false;
  if (/<script\b/i.test(html)) return true;
  if (/\bon[a-z]+\s*=/i.test(html)) return true;
  if (/<(?:canvas|form|input|select|textarea)\b/i.test(html)) return true;
  return false;
}

function buildSnapshotThemeCss(theme: 'light' | 'dark'): string {
  const isDark = theme === 'dark';
  return `
    :root {
      color-scheme: ${theme};
      --rok-bg-card: ${isDark ? '#1a1a1d' : '#ffffff'};
      --rok-bg-surface-2: ${isDark ? '#252529' : '#f4f4f6'};
      --rok-text-primary: ${isDark ? '#f5f5f7' : '#111827'};
      --rok-text-secondary: ${isDark ? '#c4c4cc' : '#4b5563'};
      --rok-text-muted: ${isDark ? '#8e8e98' : '#6b7280'};
      --rok-border: ${isDark ? 'rgba(255,255,255,0.12)' : 'rgba(17,24,39,0.10)'};
      --rok-hairline-ring: ${isDark ? 'rgba(255,255,255,0.08)' : 'rgba(17,24,39,0.08)'};
      --rok-blue-accent: #2563eb;
      --rok-accent: ${isDark ? '#f5f5f7' : '#111827'};
      --rok-accent-text: ${isDark ? '#111827' : '#ffffff'};
    }
    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--rok-bg-card);
      color: var(--rok-text-primary);
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    body { padding: 12px; }
  `.trim();
}

export function buildOasisCardSnapshotHtml(
  rawHtml: string,
  opts?: { theme?: 'light' | 'dark'; width?: number },
): string {
  const theme = opts?.theme ?? 'light';
  const css = buildSnapshotThemeCss(theme);
  const styleTag = `<style data-rokbot-card-reset>${css}</style>`;
  if (/<html\b/i.test(rawHtml) && /<head\b/i.test(rawHtml)) {
    return rawHtml.replace(/<head\b[^>]*>/i, (m) => `${m}${styleTag}`);
  }
  if (/<html\b/i.test(rawHtml)) {
    return rawHtml.replace(/<html\b[^>]*>/i, (m) => `${m}<head><meta charset="utf-8">${styleTag}</head>`);
  }
  return `<!DOCTYPE html><html lang="zh-CN" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${styleTag}</head><body>${rawHtml}</body></html>`;
}

function clampDim(val: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

export async function captureHtmlCardSnapshotWithOasis(params: {
  runner: ToolRunnerAccess;
  convId: string;
  userId: string;
  html: string;
  title?: string;
  width?: number;
  height?: number;
  theme?: 'light' | 'dark';
  oasisCfg?: OasisClientConfig;
}): Promise<{
  previewImagePath: string;
  previewWidth: number;
  previewHeight: number;
  snapshotEngine: 'oasis';
} | null> {
  if (!isOasisAvailable(params.oasisCfg)) return null;
  const width = clampDim(params.width, 400, 280, 640);
  const height = clampDim(params.height, 280, 120, 720);
  const wrappedHtml = buildOasisCardSnapshotHtml(params.html, { theme: params.theme ?? 'light', width });
  const timeoutMs = Math.min(params.oasisCfg?.timeoutMs ?? 8000, 8000);
  try {
    const res = await runOasisAction(
      params.convId,
      'screenshot',
      {
        html: wrappedHtml,
        viewport: { width, height },
        scale: 2,
        fullDocument: true,
      },
      {
        ...params.oasisCfg,
        timeoutMs,
      },
    );
    if (res.isError || typeof res.output.pngBase64 !== 'string') return null;
    const pngBase64 = res.output.pngBase64;
    const maxChars = Math.ceil((OASIS_MAX_PNG_BYTES * 4) / 3) + 4;
    if (pngBase64.length === 0 || pngBase64.length > maxChars) return null;
    const buf = Buffer.from(pngBase64, 'base64');
    if (buf.length === 0 || buf.length > OASIS_MAX_PNG_BYTES) return null;
    const dims = readImageDimensions(buf);
    const safeTitle = (params.title || 'html-card')
      .replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/g, '_')
      .slice(0, 48);
    const fileName = `${safeTitle || 'html-card'}-snapshot.png`;
    const att = await params.runner.saveImageAttachment(
      params.convId,
      params.userId,
      fileName,
      buf,
      'image/png',
      dims?.width ?? width,
      dims?.height ?? height,
    );
    return {
      previewImagePath: att.path,
      previewWidth: att.width,
      previewHeight: att.height,
      snapshotEngine: 'oasis',
    };
  } catch {
    return null;
  }
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractDocumentHighlights(
  markdown?: string,
  maxHighlights = 4,
): { excerpt?: string; highlights: string[] } {
  if (!markdown || !markdown.trim()) {
    return { highlights: [] };
  }
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const headings: string[] = [];
  const bullets: string[] = [];
  const paragraphLines: string[] = [];
  let inFence = false;
  let capturedParagraph = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!trimmed) {
      if (paragraphLines.length > 0) capturedParagraph = true;
      continue;
    }
    const headingMatch = trimmed.match(/^(#{2,3})\s+(.+)$/);
    if (headingMatch) {
      const cleaned = stripInlineMarkdown(headingMatch[2]!);
      if (cleaned && !headings.includes(cleaned)) headings.push(cleaned);
      continue;
    }
    if (/^#\s+/.test(trimmed)) {
      continue;
    }
    const bulletMatch = trimmed.match(/^(?:[-*+]|\d+\.)\s+(.+)$/);
    if (bulletMatch) {
      const cleaned = stripInlineMarkdown(bulletMatch[1]!);
      if (cleaned && !bullets.includes(cleaned)) bullets.push(cleaned.slice(0, 96));
      continue;
    }
    if (!capturedParagraph && !trimmed.startsWith('|') && !trimmed.startsWith('>')) {
      paragraphLines.push(trimmed);
    }
  }

  const combined = [...headings, ...bullets].slice(0, Math.max(1, maxHighlights));
  const rawExcerpt = stripInlineMarkdown(paragraphLines.join(' '));
  const excerpt = rawExcerpt
    ? rawExcerpt.length > 180
      ? `${rawExcerpt.slice(0, 177).trimEnd()}…`
      : rawExcerpt
    : undefined;

  return {
    ...(excerpt ? { excerpt } : {}),
    highlights: combined,
  };
}
