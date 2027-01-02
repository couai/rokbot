import { formatCronSchedule, type AgentSummary } from '@rokbot/protocol';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useShallow } from 'zustand/react/shallow';
import {
  AlertTriangle,
  Bot,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  Film,
  GitBranch,
  Globe,
  Image as ImageIcon,
  Loader2,
  MailCheck,
  Maximize2,
  Mic,
  Monitor,
  MoreHorizontal,
  Paperclip,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Reply,
  RotateCcw,
  Share2,
  Smile,
  Sparkles,
  SquareCheck,
  Trash2,
  Volume2,
  XCircle,
} from 'lucide-react';
import {
  isEntryDeletable,
  type ApprovalTranscriptEntry,
  type FormTranscriptEntry,
  type HandoffTranscriptEntry,
  type LinkPreview,
  type SubagentTranscriptEntry,
  type TolerantTranscriptEntry,
  type ToolCallTranscriptEntry,
  type ToolResultTranscriptEntry,
} from '@rokbot/protocol';
import { resolveAvatarColorHex } from '@/lib/avatar-shapes';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi, formatExactClock, stripMarkdownForPreview } from '@/lib/i18n';
import { getSafeHttpUrl } from '@/lib/url-safety';
import {
  clearLinkFaviconCacheForTesting,
  getSafeOrigin,
  seedOriginFavicon,
  useVerifiedFavicon,
} from '@/lib/link-favicon';
import {
  appendThumbnailWidthParam,
  computeConstrainedImageBox,
  getCachedMediaDims,
  isImageSrcLoaded,
  markImageSrcLoaded,
  readCachedMediaBlobUrl,
  setCachedMediaDims,
  writeCachedMediaBlob,
  writeCachedMediaDataUrl,
} from '@/lib/media-cache';
import { useViewportMediaVisible } from '@/lib/viewport-lazy';
import { loadAttachmentBlobUrlViaChunks } from '@/lib/legacy-media-fallback';
import {
  copyImageSrcToClipboard,
  downloadMediaFromUrl,
  useMediaTouchLongPress,
} from '@/lib/media-actions';
import { useTtsStore } from '@/lib/tts-player';
import { generateNonce, useChatStore } from '@/stores/chat-store';
import { useRosterStore } from '@/stores/roster-store';
import {
  registerWorkspaceCacheCleaner,
  selectEffectiveTheme,
  useSessionStore,
} from '@/stores/session-store';
import { useUiStore, type LightboxImageItem, type RightPanelTab } from '@/stores/ui-store';
import { api } from '@/transport';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import { usePluginRuntime } from '@/components/plugins/PluginSlotRenderer';
import { RichDomainCard } from './cards/RichDomainCard';
import { Modal } from '@/components/common/Modal';
import { ApprovalCard, ApprovalStackCard } from './ApprovalCard';
import {
  AudioNowPlayingModal,
  DocumentPreviewModal,
  FileAttachmentCard,
  ImageFanPile,
  VideoDurationPill,
  buildSandboxedHtmlSrcDoc,
  detectDocumentPreviewKind,
} from './AttachmentPreview';
import {
  AudioWaveformBubble,
  VoiceMemoTranscriptModal,
  type VoiceMemoPlaylistItem,
  type VoiceMemoTranscriptResult,
  type VoiceMemoTranscriptState,
} from './AudioWaveformBubble';
import {
  InteractiveFormCard,
  resolveWidgetOptionLabel,
  resolveWidgetOptionValue,
} from './InteractiveFormCard';
import { MarkdownContent, splitMarkdownBubbleSegments } from './MarkdownContent';
import { CanvasFeedbackCard, parseCanvasFeedbackPrompt } from './CanvasFeedbackCard';
import { InboundWebhookCard, parseInboundWebhookPayload } from './InboundWebhookCard';
import {
  extractEntryAttachments,
  resolveLegacyAttachmentFallbackText,
  type ExtractedAttachment,
} from '@/lib/entry-attachments';
import {
  extractMediaEntryAttachmentsWithCaptions,
  isCaptionedMediaSendMessage,
  mergeReactionsAcrossEntries,
} from '@/lib/image-gallery-grouping';
import type { AgentExchangeTarget } from './AgentExchangeDrawer';
import { renderTextWithBotChips } from './InlineBotChip';
import { MessagePopover, ReactionPills, type MessagePopoverAction } from './MessagePopover';
import { MediaContextMenu, type MediaContextMenuItem } from './MediaContextMenu';
import { getReactionPills, pointAnchor, type Rect } from '@/lib/reactions';
import {
  clearWindowSelection,
  computeSelectionToolbarPosition,
  formatSelectionQuoteExcerpt,
  getSelectionWithin,
} from '@/lib/selection-quote';
import { isVoiceCallReceiptEntry, VoiceCallReceiptCard } from './VoiceCallReceiptCard';

export { ApprovalCard, ApprovalStackCard, resolveWidgetOptionLabel, resolveWidgetOptionValue };

export function extractToolScreenshotUrl(result?: ToolResultTranscriptEntry): string | null {
  if (!result) return null;
  const r = result as Record<string, unknown>;
  const candidates = [r, r.output, r.result, r.metadata];
  for (const c of candidates) {
    if (!c || typeof c !== 'object') continue;
    const obj = c as Record<string, unknown>;
    if (typeof obj.dataUrl === 'string' && obj.dataUrl.startsWith('data:image/')) {
      return obj.dataUrl;
    }
    if (typeof obj.screenshotBase64 === 'string' && obj.screenshotBase64.length > 16) {
      return `data:${String(obj.mimeType ?? 'image/png')};base64,${obj.screenshotBase64}`;
    }
  }
  return null;
}

const LINK_PREVIEW_CACHE_MAX = 256;
const linkPreviewCache = new Map<string, LinkPreview | null>();
let linkPreviewCacheEpoch = 0;

function getLinkPreviewCached(
  url: string,
): { hit: true; value: LinkPreview | null } | { hit: false } {
  if (!linkPreviewCache.has(url)) return { hit: false };
  const value = linkPreviewCache.get(url) ?? null;
  linkPreviewCache.delete(url);
  linkPreviewCache.set(url, value);
  return { hit: true, value };
}

function setLinkPreviewCached(url: string, value: LinkPreview | null): void {
  if (linkPreviewCache.has(url)) {
    linkPreviewCache.delete(url);
  } else if (linkPreviewCache.size >= LINK_PREVIEW_CACHE_MAX) {
    const oldest = linkPreviewCache.keys().next().value;
    if (oldest !== undefined) linkPreviewCache.delete(oldest);
  }
  linkPreviewCache.set(url, value);
}

export function extractPreviewableUrls(text: string, max = 3): string[] {
  if (!text) return [];
  const cleaned = text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, ' ');
  const isAllowed = (candidate: string): boolean => {
    if (!/^https?:\/\//i.test(candidate)) return false;
    if (/\.(png|jpe?g|gif|webp|svg|mp4|mov|webm|mp3|wav)(\?.*)?$/i.test(candidate)) return false;
    if (/\/canvas(?:es)?\//i.test(candidate)) return false;
    try {
      const host = new URL(candidate).hostname.toLowerCase();
      if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') return false;
      if (host.startsWith('10.') || host.startsWith('192.168.') || host.startsWith('169.254.')) return false;
    } catch {
      return false;
    }
    return true;
  };
  const seen = new Set<string>();
  const urls: string[] = [];
  const addUrl = (raw: string) => {
    const trimmed = raw.replace(/[.,;:!?。，！？]+$/, '');
    if (isAllowed(trimmed) && !seen.has(trimmed)) {
      seen.add(trimmed);
      urls.push(trimmed);
    }
  };
  const whole = cleaned.trim();
  // Lone single markdown link message: `[label](https://...)`
  const loneMd = /^\[[^\]\n]+\]\((https?:\/\/[^\s<>()]+)\)[.,;:!?。，！？]?$/i.exec(whole);
  if (loneMd) {
    addUrl(loneMd[1]!);
    return urls.slice(0, max);
  }
  // Only extract standalone link lines (bare URL, `<URL>`, or self-labeled `[URL](URL)`).
  // Never extract inline links buried inside prose sentences.
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const bare = /^(https?:\/\/[^\s<>"'`]+)[.,;:!?。，！？]?$/i.exec(line);
    if (bare) {
      addUrl(bare[1]!);
    } else {
      const angle = /^<(https?:\/\/[^\s<>]+)>[.,;:!?。，！？]?$/i.exec(line);
      if (angle) {
        addUrl(angle[1]!);
      } else {
        const selfMd = /^\[(https?:\/\/[^\s\]<>]+)\]\((https?:\/\/[^\s<>()]+)\)[.,;:!?。，！？]?$/i.exec(line);
        if (selfMd && selfMd[1] === selfMd[2]) {
          addUrl(selfMd[2]!);
        }
      }
    }
    if (urls.length >= max) break;
  }
  return urls;
}

export function extractFirstPreviewableUrl(text: string): string | null {
  return extractPreviewableUrls(text, 1)[0] ?? null;
}

export function isLoneLinksMessage(text: string, urls: readonly string[]): boolean {
  if (urls.length === 0) return false;
  let leftover = text.trim();
  for (const u of urls) {
    leftover = leftover.split(u).join(' ');
  }
  leftover = leftover.replace(/[<>[\]()\s,.;:!?]+/g, '');
  return leftover.length === 0;
}

export function clearLinkPreviewCache(): void {
  linkPreviewCacheEpoch += 1;
  linkPreviewCache.clear();
}

registerWorkspaceCacheCleaner(clearLinkPreviewCache);

export function clearLinkPreviewCacheForTesting(): void {
  clearLinkPreviewCache();
  clearLinkFaviconCacheForTesting();
}

export function getLinkPreviewCacheStatsForTesting(): {
  size: number;
  maxSize: number;
  keys: string[];
} {
  return {
    size: linkPreviewCache.size,
    maxSize: LINK_PREVIEW_CACHE_MAX,
    keys: Array.from(linkPreviewCache.keys()),
  };
}

/** Parses incoming ProseMirror `entry.richText` JSON blocks cleanly into markdown/text. */
export function extractProseMirrorText(richText: unknown): string {
  if (!richText) return '';
  let node: unknown = richText;
  if (typeof node === 'string') {
    const trimmed = node.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return trimmed;
    try {
      node = JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }

  const walk = (n: unknown): string => {
    if (!n || typeof n !== 'object') return '';
    if (Array.isArray(n)) return n.map(walk).join('');
    const rec = n as {
      type?: string;
      text?: string;
      attrs?: Record<string, unknown>;
      marks?: Array<{ type?: string; attrs?: Record<string, unknown> }>;
      content?: unknown[];
    };
    const children = Array.isArray(rec.content) ? rec.content.map(walk).join('') : '';
    switch (rec.type) {
      case 'text': {
        let out = rec.text ?? '';
        for (const m of rec.marks ?? []) {
          if (m.type === 'code') out = `\`${out}\``;
          else if (m.type === 'bold' || m.type === 'strong') out = `**${out}**`;
          else if (m.type === 'italic' || m.type === 'em') out = `*${out}*`;
          else if (m.type === 'link' && typeof m.attrs?.href === 'string') {
            out = `[${out}](${m.attrs.href})`;
          }
        }
        return out;
      }
      case 'mention': {
        const label = String(rec.attrs?.label ?? rec.attrs?.name ?? rec.attrs?.id ?? '').trim();
        return label ? (label.startsWith('@') ? label : `@${label}`) : '';
      }
      case 'hardBreak':
        return '\n';
      case 'paragraph':
        return `${children}\n`;
      case 'heading': {
        const lvl = Math.min(6, Math.max(1, Number(rec.attrs?.level ?? 2)));
        return `${'#'.repeat(lvl)} ${children}\n`;
      }
      case 'blockquote':
        return children
          .trimEnd()
          .split('\n')
          .map((l) => `> ${l}`)
          .join('\n') + '\n';
      case 'codeBlock': {
        const lang = typeof rec.attrs?.language === 'string' ? rec.attrs.language : '';
        return `\`\`\`${lang}\n${children}\n\`\`\`\n`;
      }
      case 'listItem':
        return `- ${children.trim()}\n`;
      case 'bulletList':
      case 'orderedList':
      case 'doc':
        return children;
      default:
        return children || (typeof rec.text === 'string' ? rec.text : '');
    }
  };

  return walk(node).trim();
}

const SCREEN_CONTEXT_PREFIX_RE = /^(?:\[Screen Context #\d+:[^\n]*\]\s*\n?)+/i;

export function stripScreenContextPrefix(raw: string): string {
  if (!raw || !raw.includes('[Screen Context #')) return raw;
  return raw.replace(SCREEN_CONTEXT_PREFIX_RE, '').trimStart();
}

export interface CanvasPreviewTarget {
  id: string;
  title: string;
  url?: string;
  html?: string;
}

export function extractCanvasTargets(
  text: string,
  attachments: ReadonlyArray<{ kind?: string; name: string; url?: string; html?: string }>,
  rawCanvas?: unknown,
): CanvasPreviewTarget[] {
  const targets: CanvasPreviewTarget[] = [];
  const seen = new Set<string>();

  if (rawCanvas && typeof rawCanvas === 'object') {
    const c = rawCanvas as { id?: string; title?: string; appUrl?: string; url?: string; html?: string };
    const key = c.id || c.appUrl || c.url || 'canvas';
    if (!seen.has(key)) {
      seen.add(key);
      targets.push({
        id: c.id || 'canvas',
        title: c.title || 'Interactive Canvas',
        url: c.appUrl || c.url,
        html: c.html,
      });
    }
  }

  for (const att of attachments) {
    if (att.kind === 'canvas') {
      const key = att.url || att.name;
      if (!seen.has(key)) {
        seen.add(key);
        targets.push({ id: key, title: att.name, url: att.url, html: att.html });
      }
    }
  }

  if (text) {
    const re = /(?:rokbot-canvas:\/\/[^\s<>)"']+|rokbot:\/\/(?:app\/v\d+\/)?canvas\/[A-Za-z0-9_-]+|canvas:\/\/[A-Za-z0-9_-]+|(?:https?:\/\/[^\s<>)"']+)?\/canvas(?:es)?\/(?:app\/)?[A-Za-z0-9_-]+)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const rawUrl = m[0];
      const slug = rawUrl.split('/').filter(Boolean).pop() || 'Canvas';
      if (!seen.has(slug) && !seen.has(rawUrl)) {
        seen.add(slug);
        seen.add(rawUrl);
        const appUrl =
          rawUrl.startsWith('http://') || rawUrl.startsWith('https://') || rawUrl.startsWith('/')
            ? rawUrl
            : `/canvas/app/${slug}`;
        targets.push({ id: slug, title: slug, url: appUrl });
      }
    }
  }

  return targets;
}

const CANVAS_PREVIEW_CACHE_MAX = 64;
const canvasPreviewCache = new Map<string, { title?: string; html: string; version?: number }>();

registerWorkspaceCacheCleaner(() => {
  canvasPreviewCache.clear();
});

function setCanvasPreviewCache(
  id: string,
  entry: { title?: string; html: string; version?: number },
): void {
  if (canvasPreviewCache.has(id)) {
    canvasPreviewCache.delete(id);
  } else if (canvasPreviewCache.size >= CANVAS_PREVIEW_CACHE_MAX) {
    const oldest = canvasPreviewCache.keys().next().value;
    if (oldest !== undefined) canvasPreviewCache.delete(oldest);
  }
  canvasPreviewCache.set(id, entry);
}

const CanvasPreviewCard: React.FC<{ target: CanvasPreviewTarget }> = ({ target }) => {
  const lang = useSessionStore((s) => s.lang);
  const accountScope = useSessionStore((s) => s.hostId || s.activeAccount?.id || 'default');
  const canvasCacheKey = `${accountScope}::${target.id}`;
  const effectiveTheme = useSessionStore(selectEffectiveTheme);
  const cardRef = useRef<HTMLButtonElement | null>(null);
  const cachedInit = canvasPreviewCache.get(canvasCacheKey);
  const [fetchedTitle, setFetchedTitle] = useState<string | null>(() => cachedInit?.title ?? null);
  const [fetchedHtml, setFetchedHtml] = useState<string | null>(() => cachedInit?.html ?? null);
  const inViewport = useViewportMediaVisible(cardRef, Boolean(target.html || fetchedHtml), {
    rootMargin: '250px 0px',
    settleMs: 120,
  });

  useEffect(() => {
    const scopedCached = canvasPreviewCache.get(canvasCacheKey);
    setFetchedTitle(scopedCached?.title ?? null);
    setFetchedHtml(scopedCached?.html ?? null);
  }, [canvasCacheKey]);

  useEffect(() => {
    if (target.html || !inViewport) return;
    if (!/^(?:[0-9a-f-]{36}|cnv-[A-Za-z0-9-]+)$/i.test(target.id)) return;
    let cancelled = false;
    void api
      .getCanvas(target.id)
      .then(async (res) => {
        if (cancelled) return;
        const row = (
          (res as { canvas?: Record<string, unknown> }).canvas ?? res
        ) as Record<string, unknown>;
        const rowTitle = typeof row.title === 'string' && row.title ? row.title : undefined;
        const rowVersion =
          typeof row.version === 'number'
            ? row.version
            : row.version != null
              ? Number(row.version) || undefined
              : undefined;
        if (rowTitle) setFetchedTitle(rowTitle);

        let html = typeof row.html === 'string' && row.html ? row.html : '';
        if (!html) {
          const cached = canvasPreviewCache.get(canvasCacheKey);
          if (cached && cached.html && rowVersion !== undefined && cached.version === rowVersion) {
            html = cached.html;
          } else if (typeof api.getCanvasFrameHtml === 'function') {
            html = await api.getCanvasFrameHtml(target.id).catch(() => '');
          }
        }
        if (cancelled) return;
        if (html) {
          setFetchedHtml(html);
          setCanvasPreviewCache(canvasCacheKey, { title: rowTitle, html, version: rowVersion });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [target.id, target.html, inViewport, canvasCacheKey]);

  const effectiveTitle = fetchedTitle || target.title;
  const effectiveHtml = target.html || fetchedHtml || undefined;
  const srcDoc = useMemo(
    () => (effectiveHtml ? buildSandboxedHtmlSrcDoc(effectiveHtml, effectiveTheme) : undefined),
    [effectiveHtml, effectiveTheme],
  );
  const resolvedUrl = target.url ? api.transport.assetUrl(target.url) : undefined;

  const canFetchCanvasHtml = /^(?:[0-9a-f-]{36}|cnv-[A-Za-z0-9-]+)$/i.test(target.id);

  const handleOpenCanvas = () => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('rokbot:open-canvas', {
          detail: {
            canvasId: target.id,
            title: effectiveTitle,
            html: effectiveHtml,
            url: target.url,
          },
        }),
      );
    }
  };

  return (
    <button
      ref={cardRef}
      type="button"
      data-testid="canvas-preview-card"
      onClick={handleOpenCanvas}
      className="mt-2 block w-full max-w-md rounded-[24px] rok-squircle border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] overflow-hidden text-left shadow-[0_4px_22px_rgba(0,0,0,0.035)] dark:shadow-none hover:border-[var(--rok-text-primary)]/35 transition cursor-pointer group/canvas"
    >
      <div className="relative aspect-[708/372] w-full overflow-hidden bg-[var(--rok-bg-surface-2)]">
        {inViewport && srcDoc ? (
          <iframe
            key={`canvas-srcdoc-${target.id}-${effectiveTheme}`}
            title={effectiveTitle}
            sandbox="allow-scripts"
            srcDoc={srcDoc}
            className="w-[200%] h-[200%] origin-top-left scale-50 border-0 pointer-events-none"
          />
        ) : inViewport && resolvedUrl && !canFetchCanvasHtml ? (
          <iframe
            key={`canvas-url-${target.id}`}
            title={effectiveTitle}
            sandbox="allow-scripts"
            src={resolvedUrl}
            className="w-[200%] h-[200%] origin-top-left scale-50 border-0 pointer-events-none"
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] text-xs">
            Canvas
          </div>
        )}
        <div className="absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-[var(--rok-bg-card)] via-[var(--rok-bg-card)]/70 to-transparent pointer-events-none" />
      </div>
      <div className="px-3.5 py-2.5 flex items-center justify-between gap-2 border-t border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)]">
        <div className="min-w-0">
          <div className="text-[13.5px] font-semibold text-[var(--rok-text-primary)] truncate">
            {effectiveTitle}
          </div>
          <div className="text-[11.5px] text-[var(--rok-text-muted)]">
            {bi('交互式画布 · 点击打开', 'Interactive Canvas · Tap to open', lang)}
          </div>
        </div>
        <span className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] group-hover/canvas:bg-[var(--rok-accent)] group-hover/canvas:text-[var(--rok-accent-text)] text-[11.5px] font-semibold inline-flex items-center gap-1 shrink-0 transition">
          <Maximize2 className="w-3 h-3" />
          <span>{bi('打开', 'Open', lang)}</span>
        </span>
      </div>
    </button>
  );
};

export const LinkPreviewCard: React.FC<{ url: string; fullWidth?: boolean; fallbackToCompactUrl?: boolean }> = React.memo(({
  url,
  fullWidth = false,
  fallbackToCompactUrl = false,
}) => {
  const safePropUrl = getSafeHttpUrl(url);
  const lang = useSessionStore((s) => s.lang);
  const cardRef = useRef<HTMLDivElement | HTMLAnchorElement | null>(null);
  const [preview, setPreview] = useState<LinkPreview | null>(() => {
    if (!safePropUrl) return null;
    const cached = getLinkPreviewCached(safePropUrl);
    return cached.hit ? cached.value : null;
  });
  const [loading, setLoading] = useState(() => safePropUrl !== null && !linkPreviewCache.has(safePropUrl));
  const [failed, setFailed] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const origin = useMemo(() => (safePropUrl ? getSafeOrigin(safePropUrl) : ''), [safePropUrl]);
  const inViewport = useViewportMediaVisible(
    cardRef,
    Boolean(safePropUrl) && (linkPreviewCache.has(safePropUrl!) || retrySeq > 0),
    {
      rootMargin: '250px 0px',
      settleMs: 120,
    },
  );
  const { src: resolvedFaviconSrc, reportError: handleCardFaviconError } = useVerifiedFavicon(
    origin,
    preview?.faviconDataUrl,
    { enabled: Boolean(origin) && inViewport, probe: Boolean(origin) && inViewport },
  );

  useEffect(() => {
    if (!safePropUrl) {
      setPreview(null);
      setLoading(false);
      return;
    }
    if (retrySeq === 0) {
      const cached = getLinkPreviewCached(safePropUrl);
      if (cached.hit) {
        setPreview(cached.value);
        if (origin && cached.value?.faviconDataUrl) {
          seedOriginFavicon(origin, cached.value.faviconDataUrl);
        }
        setLoading(false);
        return;
      }
    }
    if (!inViewport) return;
    let cancelled = false;
    const epoch = linkPreviewCacheEpoch;
    setLoading(true);
    setFailed(false);
    void api
      .getLinkPreview(safePropUrl)
      .then((res) => {
        if (epoch !== linkPreviewCacheEpoch) return;
        const p = res?.ok && res.preview ? res.preview : null;
        setLinkPreviewCached(safePropUrl, p);
        if (origin && p?.faviconDataUrl) {
          seedOriginFavicon(origin, p.faviconDataUrl);
        }
        if (!cancelled) {
          setPreview(p);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFailed(true);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [safePropUrl, origin, retrySeq, inViewport]);

  if (!safePropUrl) return null;

  if (loading) {
    return (
      <div
        ref={(el) => {
          cardRef.current = el;
        }}
        data-testid="link-preview-loading"
        className={`mt-2 ${fullWidth ? 'w-full' : 'max-w-md'} rounded-[24px] rok-squircle border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] p-3.5 flex items-center gap-2.5 shadow-[0_4px_22px_rgba(0,0,0,0.035)] dark:shadow-none`}
      >
        <div className="w-11 h-11 rounded-[8px] rok-shimmer shrink-0" />
        <div className="flex-1 min-w-0 space-y-2">
          <div className="h-3.5 w-3/4 rounded rok-shimmer" />
          <div className="h-3 w-1/2 rounded rok-shimmer" />
        </div>
      </div>
    );
  }

  if (failed || !preview || (!preview.title && !preview.description)) {
    if (!fallbackToCompactUrl) return null;
    let hostname = safePropUrl;
    try {
      const parsed = new URL(safePropUrl);
      hostname = parsed.hostname.replace(/^www\./, '') || safePropUrl;
    } catch {
      // keep safe url
    }
    void lang;
    return (
      <a
        ref={(el) => {
          cardRef.current = el;
        }}
        href={safePropUrl}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="link-preview-compact-fallback"
        className={`mt-2 ${fullWidth ? 'w-full' : 'max-w-md'} rounded-[16px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] px-3.5 py-2.5 flex items-center justify-between gap-2 text-[13px] no-underline hover:bg-[var(--rok-bg-surface-2)]/60 transition`}
      >
        <span className="inline-flex items-center gap-2 min-w-0">
          {resolvedFaviconSrc && (
            <img
              src={resolvedFaviconSrc}
              alt=""
              decoding="async"
              onError={handleCardFaviconError}
              className="w-4 h-4 rounded-[4px] shrink-0 object-contain"
            />
          )}
          <span className="truncate text-[var(--rok-text-primary)] font-medium">{hostname}</span>
        </span>
        <ExternalLink className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
      </a>
    );
  }

  const safeCardHref =
    getSafeHttpUrl(preview.canonicalUrl) ??
    getSafeHttpUrl(preview.url) ??
    safePropUrl;

  // Full-width RichLinkCardFace when hero image exists
  if (preview.imageDataUrl) {
    return (
      <a
        ref={(el) => {
          cardRef.current = el;
        }}
        href={safeCardHref}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="link-preview-card"
        data-rich-face="true"
        className="mt-2 block w-full max-w-md rounded-[24px] rok-squircle border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)]/60 active:opacity-60 transition overflow-hidden no-underline text-left shadow-[0_4px_22px_rgba(0,0,0,0.035)] dark:shadow-none"
      >
        <img
          src={preview.imageDataUrl}
          alt={preview.title || preview.hostname}
          decoding="async"
          className="w-full aspect-[708/372] object-cover block bg-[var(--rok-bg-surface-2)] border-b border-[var(--rok-border-subtle)]"
        />
        <div className="px-4 py-2.5 space-y-1">
          {preview.title && (
            <div className="text-[15px] leading-[19px] font-semibold text-[var(--rok-text-primary)] line-clamp-2">
              {preview.title}
            </div>
          )}
          <div className="flex items-center gap-1.5 text-[13px] text-[var(--rok-text-secondary)]">
            {resolvedFaviconSrc ? (
              <img
                src={resolvedFaviconSrc}
                alt=""
                decoding="async"
                onError={handleCardFaviconError}
                className="w-3.5 h-3.5 rounded-[3px] shrink-0 object-contain"
              />
            ) : (
              <Globe className="w-3.5 h-3.5 shrink-0 text-[var(--rok-text-muted)]" />
            )}
            <span className="truncate">{preview.siteName || preview.hostname}</span>
            <ExternalLink className="w-2.5 h-2.5 shrink-0 opacity-60" />
          </div>
        </div>
      </a>
    );
  }

  return (
    <a
      ref={(el) => {
        cardRef.current = el;
      }}
      href={safeCardHref}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="link-preview-card"
      className="mt-2 block max-w-md rounded-[24px] rok-squircle border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)]/60 active:opacity-60 transition overflow-hidden no-underline text-left shadow-[0_4px_22px_rgba(0,0,0,0.035)] dark:shadow-none"
    >
      <div className="flex items-center gap-2.5 p-3.5">
        <div className="w-11 h-11 rounded-[8px] bg-[var(--rok-bg-surface-2)] flex items-center justify-center shrink-0 overflow-hidden">
          {resolvedFaviconSrc ? (
            <img
              src={resolvedFaviconSrc}
              alt=""
              decoding="async"
              onError={handleCardFaviconError}
              className="w-full h-full object-cover"
            />
          ) : (
            <Globe className="w-5 h-5 text-[var(--rok-text-muted)]" />
          )}
        </div>
        <div className="flex-1 min-w-0 space-y-0.5">
          {preview.title && (
            <div className="text-[15px] leading-[19px] font-semibold text-[var(--rok-text-primary)] line-clamp-2">
              {preview.title}
            </div>
          )}
          <div className="flex items-center gap-1 text-[13px] text-[var(--rok-text-muted)]">
            <span className="truncate">{preview.siteName || preview.hostname}</span>
            <ExternalLink className="w-2.5 h-2.5 shrink-0 opacity-60" />
          </div>
        </div>
      </div>
    </a>
  );
});
LinkPreviewCard.displayName = 'LinkPreviewCard';

export function computeDampedLeftPeek(rawLeftPx: number): number {
  if (rawLeftPx <= 0) return 0;
  if (rawLeftPx <= 56) return rawLeftPx;
  return Math.min(82, 56 + Math.sqrt(rawLeftPx - 56) * 3.2);
}

function resolvePeerRef(raw: unknown): { id?: string; name?: string } | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? { id: trimmed, name: trimmed } : null;
  }
  if (typeof raw === 'object') {
    const rec = raw as { id?: unknown; name?: unknown };
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : undefined;
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : undefined;
    if (id || name) return { id, name };
  }
  return null;
}

const EMPTY_AGENTS: AgentSummary[] = [];

const UserTextWithMentions: React.FC<{ text: string; highlightQuery?: string }> = React.memo(({
  text,
  highlightQuery,
}) => {
  const hasAt = text.includes('@');
  const agents = useRosterStore((s) => (hasAt ? s.agents : EMPTY_AGENTS));
  return (
    <>
      {renderTextWithBotChips(text, agents, {
        highlightQuery,
        inUserBubble: true,
        linkifyUrls: true,
      })}
    </>
  );
});
UserTextWithMentions.displayName = 'UserTextWithMentions';

export interface ToolMediaItem {
  kind: 'tool-media';
  id: string;
  timestampMs: number;
  imageUrl: string;
  name: string;
}

export interface AgentCommGroupItem {
  kind: 'agent-comm-group';
  id: string;
  timestampMs: number;
  entries: TolerantTranscriptEntry[];
}

export type RenderRowItem =
  | { kind: 'entry'; entry: TolerantTranscriptEntry; mergedEntries?: TolerantTranscriptEntry[] }
  | ToolMediaItem
  | AgentCommGroupItem;

interface EntryCardProps {
  agentId: string;
  item: RenderRowItem;
  allEntries?: TolerantTranscriptEntry[];
  allImages?: LightboxImageItem[];
  allImagesRef?: React.RefObject<LightboxImageItem[]>;
  replyToEntry?: TolerantTranscriptEntry;
  isGroup?: boolean;
  showAuthorHeader: boolean;
  groupedWithPrev?: boolean;
  groupedWithNext?: boolean;
  isHighlighted?: boolean;
  highlightQuery?: string;
  enterAnimation?: 'new' | 'user' | 'after-collapse';
  onOpenToolDrawer: (call: ToolCallTranscriptEntry, result?: ToolResultTranscriptEntry) => void;
  onJumpToEntry?: (entryId: string) => void;
  onOpenDetailTab?: (tab: RightPanelTab) => void;
  onPeekSwipeChange?: (peekPx: number) => void;
  topicCollapsedCount?: number;
  topicExpanded?: boolean;
  onToggleTopicExpand?: (dividerId: string) => void;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(bin);
}

const StreamingHeightBubble: React.FC<{
  streaming: boolean;
  className: string;
  style?: React.CSSProperties;
  'data-bot-color'?: string;
  onContextMenu?: (e: React.MouseEvent<HTMLDivElement>) => void;
  children: React.ReactNode;
}> = ({ className, style, 'data-bot-color': dataBotColor, onContextMenu, children }) => (
  <div
    data-bot-color={dataBotColor}
    style={style}
    onContextMenu={onContextMenu}
    className={`${className} select-text cursor-text`}
  >
    {children}
  </div>
);

const RESOLVED_IMAGE_URL_CACHE_MAX = 240;
const RESOLVED_IMAGE_DIMS_CACHE_MAX = 1500;
const resolvedImageCache = new Map<string, string>();
const resolvedImageDimsCache = new Map<string, { w: number; h: number }>();

registerWorkspaceCacheCleaner(() => {
  resolvedImageCache.clear();
  resolvedImageDimsCache.clear();
});

function setCachedImage(key: string, dataUrl: string, persistKey = key): void {
  if (!key || !dataUrl) return;
  if (resolvedImageCache.has(key)) {
    resolvedImageCache.delete(key);
  } else if (resolvedImageCache.size >= RESOLVED_IMAGE_URL_CACHE_MAX) {
    const oldestKey = resolvedImageCache.keys().next().value;
    if (oldestKey !== undefined) resolvedImageCache.delete(oldestKey);
  }
  resolvedImageCache.set(key, dataUrl);
  if (dataUrl.startsWith('data:')) {
    void writeCachedMediaDataUrl(`img:${persistKey}`, dataUrl);
  }
}

function setCachedImageDims(key: string, w: number, h: number, persistKey = key): void {
  if (!key || !(w > 0) || !(h > 0)) return;
  const existing = resolvedImageDimsCache.get(key);
  if (existing && existing.w === w && existing.h === h) {
    return;
  }
  if (existing) {
    resolvedImageDimsCache.delete(key);
  } else if (resolvedImageDimsCache.size >= RESOLVED_IMAGE_DIMS_CACHE_MAX) {
    const oldestKey = resolvedImageDimsCache.keys().next().value;
    if (oldestKey !== undefined) resolvedImageDimsCache.delete(oldestKey);
  }
  resolvedImageDimsCache.set(key, { w, h });
  setCachedMediaDims(persistKey, w, h);
}

const SizedStreamImage: React.FC<{
  src: string;
  alt: string;
  maxW?: number;
  maxH?: number;
  compactMaxW?: number;
  compactMaxH?: number;
  className?: string;
}> = React.memo(
  ({ src, alt, maxW = 380, maxH = 380, compactMaxW = 260, compactMaxH = 300, className = '' }) => {
    const accountScope = useSessionStore((s) => s.hostId || s.activeAccount?.id || 'default');
    const scopedSrcKey = src ? `${accountScope}::${src}` : '';
    const displaySrc = appendThumbnailWidthParam(src, 720);
    const [knownDims, setKnownDims] = useState<{ w: number; h: number } | null>(() =>
      src ? resolvedImageDimsCache.get(scopedSrcKey) ?? getCachedMediaDims(src) ?? null : null,
    );
    const [loaded, setLoaded] = useState<boolean>(() => isImageSrcLoaded(displaySrc));
    const isCompactViewport = typeof window !== 'undefined' && window.innerWidth < 640;
    const box = computeConstrainedImageBox(
      knownDims?.w,
      knownDims?.h,
      isCompactViewport ? compactMaxW : maxW,
      isCompactViewport ? compactMaxH : maxH,
    );

    useEffect(() => {
      setLoaded(isImageSrcLoaded(displaySrc));
      setKnownDims(
        src ? resolvedImageDimsCache.get(scopedSrcKey) ?? getCachedMediaDims(src) ?? null : null,
      );
    }, [displaySrc, src, scopedSrcKey]);

    const handleReady = (el: HTMLImageElement) => {
      if (el.naturalWidth > 0 && el.naturalHeight > 0) {
        if (src) setCachedImageDims(scopedSrcKey, el.naturalWidth, el.naturalHeight, src);
        setKnownDims((prev) =>
          prev && prev.w === el.naturalWidth && prev.h === el.naturalHeight
            ? prev
            : { w: el.naturalWidth, h: el.naturalHeight },
        );
      }
      if (displaySrc) markImageSrcLoaded(displaySrc);
      setLoaded((prev) => (prev ? prev : true));
    };

    return (
      <span
        className={
          box
            ? 'relative block min-w-0 bg-[var(--rok-bg-surface-2)]/40'
            : 'relative block w-fit max-w-[260px] sm:max-w-[380px] max-h-[300px] sm:max-h-[380px] min-w-0'
        }
        style={box ? { width: `min(100%, ${box.width}px)` } : undefined}
      >
        <span
          className={box ? 'relative block w-full' : 'relative block w-fit max-w-full'}
          style={box ? { aspectRatio: `${box.width} / ${box.height}` } : undefined}
        >
          {!loaded && (
            <span
              aria-hidden="true"
              className={
                box
                  ? 'absolute inset-0 rok-shimmer'
                  : 'block w-[260px] max-w-full h-[180px] rok-shimmer'
              }
            />
          )}
          <img
            ref={(el) => {
              if (el && el.complete && el.naturalWidth > 0) {
                if (
                  !knownDims ||
                  knownDims.w !== el.naturalWidth ||
                  knownDims.h !== el.naturalHeight ||
                  !loaded
                ) {
                  handleReady(el);
                }
              }
            }}
            src={displaySrc}
            alt={alt}
            width={knownDims?.w}
            height={knownDims?.h}
            decoding="async"
            draggable={false}
            style={{ WebkitTouchCallout: 'none', WebkitUserSelect: 'none' }}
            onLoad={(e) => handleReady(e.currentTarget)}
            className={
              box
                ? `w-full h-full object-contain block transition-opacity duration-150 ${
                    loaded ? 'opacity-100' : 'opacity-0'
                  } ${className}`
                : `w-auto h-auto max-w-[260px] sm:max-w-[380px] max-h-[300px] sm:max-h-[380px] object-contain block transition-opacity duration-150 ${
                    loaded ? 'opacity-100' : 'opacity-0 absolute inset-0'
                  } ${className}`
            }
          />
        </span>
      </span>
    );
  },
);
SizedStreamImage.displayName = 'SizedStreamImage';

const AttachmentImageInner: React.FC<{
  agentId: string;
  path?: string;
  src?: string;
  name: string;
  width?: number;
  height?: number;
  isMenuActive?: boolean;
  onClick: (resolvedSrc: string) => void;
  onContextMenu?: (pos: { clientX: number; clientY: number }, resolvedSrc: string) => void;
}> = ({ agentId, path, src, name, width, height, isMenuActive = false, onClick, onContextMenu }) => {
  const lang = useSessionStore((s) => s.lang);
  const accountScope = useSessionStore((s) => s.hostId || s.activeAccount?.id || 'default');
  const containerRef = useRef<HTMLDivElement | HTMLButtonElement | null>(null);
  const onClickRef = useRef(onClick);
  onClickRef.current = onClick;
  const onContextMenuRef = useRef(onContextMenu);
  onContextMenuRef.current = onContextMenu;
  const latestOpenSrcRef = useRef('');
  const touchLongPress = useMediaTouchLongPress((x, y) => {
    onContextMenuRef.current?.({ clientX: x, clientY: y }, latestOpenSrcRef.current);
  });
  const rawCacheKey = path ? `${agentId}:${path}` : '';
  const cacheKey = rawCacheKey ? `${accountScope}::${rawCacheKey}` : '';
  const rawDimKey = rawCacheKey || src || '';
  const dimKey = rawDimKey ? `${accountScope}::${rawDimKey}` : '';
  const latestCacheKeyRef = useRef(cacheKey);
  latestCacheKeyRef.current = cacheKey;
  const directDataOrBlob = src && /^(?:data:|blob:)/i.test(src) ? src : '';
  const fullStreamUrl = path
    ? api.transport.assetUrl(
        `/local/attachments/stream?agentId=${encodeURIComponent(agentId)}&path=${encodeURIComponent(path)}`,
      )
    : src
      ? api.transport.assetUrl(src)
      : '';
  const thumbStreamUrl = path ? appendThumbnailWidthParam(fullStreamUrl, 720) : fullStreamUrl;
  const preferDesktopStream = Boolean(thumbStreamUrl && thumbStreamUrl.startsWith('rokbot-host://'));
  const hasImmediateSrc = Boolean(
    directDataOrBlob ||
      preferDesktopStream ||
      (cacheKey && resolvedImageCache.has(cacheKey)) ||
      (!path && src),
  );
  const [retryTick, setRetryTick] = useState(0);
  const isTouchDevice =
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(hover: none) and (pointer: coarse)')?.matches);
  const inViewport = useViewportMediaVisible(containerRef, hasImmediateSrc || retryTick > 0, {
    rootMargin: isTouchDevice ? '250px 0px' : '500px 0px',
    settleMs: isTouchDevice ? 140 : 30,
  });
  const initialDataUrl =
    directDataOrBlob ||
    (cacheKey ? (resolvedImageCache.get(cacheKey) ?? '') : '') ||
    (preferDesktopStream ? thumbStreamUrl : '') ||
    (!path && src ? api.transport.assetUrl(src) : '');
  const initialDims =
    width && height && width > 0 && height > 0
      ? { w: width, h: height }
      : dimKey
        ? resolvedImageDimsCache.get(dimKey) ?? getCachedMediaDims(rawDimKey) ?? null
        : null;
  const [dataUrl, setDataUrl] = useState<string>(() => initialDataUrl);
  const [knownDims, setKnownDims] = useState<{ w: number; h: number } | null>(() => initialDims);
  const [loaded, setLoaded] = useState<boolean>(() =>
    Boolean(initialDataUrl && isImageSrcLoaded(initialDataUrl)),
  );
  const [loadFailed, setLoadFailed] = useState(false);
  const triedRpcRef = useRef(false);
  const triedStreamRef = useRef(preferDesktopStream);
  const triedChunkRef = useRef(false);
  const isCompactViewport = typeof window !== 'undefined' && window.innerWidth < 640;
  const placeholderBox = computeConstrainedImageBox(
    knownDims?.w,
    knownDims?.h,
    isCompactViewport ? 300 : 360,
    isCompactViewport ? 340 : 380,
  );

  useEffect(() => {
    const applyNextUrl = (nextUrl: string) => {
      setDataUrl((prev) => {
        if (prev !== nextUrl) {
          setLoaded(isImageSrcLoaded(nextUrl));
        }
        return nextUrl;
      });
      setLoadFailed(false);
    };

    if (directDataOrBlob) {
      applyNextUrl(directDataOrBlob);
      return;
    }
    if (!path) {
      if (src) {
        applyNextUrl(api.transport.assetUrl(src));
      }
      return;
    }
    const cached = resolvedImageCache.get(cacheKey);
    if (cached && retryTick === 0) {
      applyNextUrl(cached);
      return;
    }
    if (!inViewport && !hasImmediateSrc && retryTick === 0) {
      return;
    }
    if (preferDesktopStream && retryTick === 0) {
      triedStreamRef.current = true;
      triedRpcRef.current = false;
      triedChunkRef.current = false;
      applyNextUrl(thumbStreamUrl);
      return;
    }
    let cancelled = false;
    triedRpcRef.current = true;
    triedStreamRef.current = false;
    triedChunkRef.current = false;
    setLoadFailed(false);
    void (async () => {
      if (retryTick === 0 && cacheKey && rawCacheKey) {
        const persistedUrl = await readCachedMediaBlobUrl(`img:${rawCacheKey}`);
        if (!cancelled && persistedUrl) {
          setCachedImage(cacheKey, persistedUrl, rawCacheKey);
          applyNextUrl(persistedUrl);
          return;
        }
      }
      const candidates: string[] = [path];
      if (/^file:/i.test(path)) {
        const stripped = path.replace(/^file:\/\//i, '').replace(/^file:/i, '');
        if (stripped && stripped !== path) candidates.push(stripped);
      } else if (path.startsWith('/')) {
        candidates.push(`file://${path}`);
      }

      for (const candidate of candidates) {
        try {
          const res = await api.readAttachmentImage(candidate, agentId);
          if (cancelled) return;
          if (res?.dataUrl) {
            setCachedImage(cacheKey, res.dataUrl, rawCacheKey);
            applyNextUrl(res.dataUrl);
            return;
          }
        } catch {
          // Try next path candidate / legacy fallback
        }
      }

      // Legacy Host fallback: POST /connect/attachment for file: URLs
      const fileCandidate = /^file:/i.test(path) ? path : path.startsWith('/') ? `file://${path}` : '';
      if (fileCandidate) {
        try {
          const connectRes = await api.transport.request<{ dataUrl?: string }>({
            method: 'POST',
            path: '/connect/attachment',
            body: { url: fileCandidate },
          });
          if (cancelled) return;
          const connectDataUrl = connectRes?.data?.dataUrl;
          if (connectDataUrl) {
            setCachedImage(cacheKey, connectDataUrl, rawCacheKey);
            applyNextUrl(connectDataUrl);
            return;
          }
        } catch {
          // Continue to stream/chunk fallback
        }
      }

      if (cancelled) return;
      triedStreamRef.current = true;
      const fallback = src
        ? api.transport.assetUrl(src)
        : api.transport.assetUrl(
            `/local/attachments/stream?agentId=${encodeURIComponent(agentId)}&path=${encodeURIComponent(path)}`,
          );
      if (fallback) {
        applyNextUrl(fallback);
      } else {
        setLoadFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    agentId,
    cacheKey,
    rawCacheKey,
    directDataOrBlob,
    hasImmediateSrc,
    inViewport,
    path,
    preferDesktopStream,
    retryTick,
    src,
    thumbStreamUrl,
  ]);

  const handleImageError = () => {
    if (!path) {
      setLoadFailed(true);
      return;
    }
    const capturedCacheKey = cacheKey;
    const capturedRawKey = rawCacheKey;
    if (!triedRpcRef.current) {
      triedRpcRef.current = true;
      void api
        .readAttachmentImage(path, agentId)
        .then((res) => {
          if (latestCacheKeyRef.current !== capturedCacheKey) return;
          if (res?.dataUrl) {
            setCachedImage(capturedCacheKey, res.dataUrl, capturedRawKey);
            setLoaded(false);
            setDataUrl(res.dataUrl);
            setLoadFailed(false);
            return;
          }
          setLoadFailed(true);
        })
        .catch(() => {
          if (latestCacheKeyRef.current === capturedCacheKey) setLoadFailed(true);
        });
      return;
    }
    if (!triedStreamRef.current) {
      triedStreamRef.current = true;
      const streamFallback = src
        ? api.transport.assetUrl(src)
        : api.transport.assetUrl(
            `/local/attachments/stream?agentId=${encodeURIComponent(agentId)}&path=${encodeURIComponent(path)}`,
          );
      if (streamFallback && streamFallback !== dataUrl) {
        setLoaded(false);
        setDataUrl(streamFallback);
        return;
      }
    }
    if (!triedChunkRef.current) {
      triedChunkRef.current = true;
      void api
        .readAttachmentChunk(agentId, path, 0, 8 * 1024 * 1024)
        .then((chunk) => {
          if (latestCacheKeyRef.current !== capturedCacheKey) return;
          if (chunk?.bytesBase64 && chunk.totalSize <= 8 * 1024 * 1024) {
            const mime = chunk.mime || 'image/png';
            const assembled = `data:${mime};base64,${chunk.bytesBase64}`;
            setCachedImage(capturedCacheKey, assembled, capturedRawKey);
            setLoaded(false);
            setDataUrl(assembled);
            setLoadFailed(false);
            return;
          }
          setLoadFailed(true);
        })
        .catch(() => {
          if (latestCacheKeyRef.current === capturedCacheKey) setLoadFailed(true);
        });
      return;
    }
    setLoadFailed(true);
  };

  if (loadFailed) {
    return (
      <div
        data-testid="attachment-image-error"
        className="w-full max-w-[220px] min-w-0 h-[120px] rounded-[14px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)] flex flex-col items-center justify-center gap-2 text-xs text-[var(--rok-text-muted)]"
      >
        <span className="truncate max-w-[180px]">{bi('图片加载失败', 'Failed to load image', lang)}</span>
        <button
          type="button"
          data-testid="attachment-image-retry"
          onClick={() => {
            if (cacheKey) resolvedImageCache.delete(cacheKey);
            triedRpcRef.current = false;
            triedStreamRef.current = false;
            triedChunkRef.current = false;
            setDataUrl('');
            setLoadFailed(false);
            setLoaded(false);
            setRetryTick((t) => t + 1);
          }}
          className="h-7 px-3 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[var(--rok-text-primary)] font-semibold inline-flex items-center gap-1 cursor-pointer"
        >
          <RefreshCw className="w-3 h-3" />
          <span>{bi('重试', 'Retry', lang)}</span>
        </button>
      </div>
    );
  }

  if (!dataUrl) {
    return (
      <div
        ref={(el) => {
          containerRef.current = el;
        }}
        data-testid="attachment-image-loading"
        aria-busy="true"
        aria-label={bi('图片加载中', 'Loading image', lang)}
        style={
          placeholderBox
            ? {
                width: `min(100%, ${placeholderBox.width}px)`,
              }
            : undefined
        }
        className={`${
          placeholderBox ? 'relative block ' : 'w-[240px] max-w-full h-[180px] rok-shimmer '
        }min-w-0 rounded-[14px] overflow-hidden border border-[var(--rok-border-subtle)]`}
      >
        {placeholderBox && (
          <div
            aria-hidden="true"
            className="relative w-full rok-shimmer"
            style={{ aspectRatio: `${placeholderBox.width} / ${placeholderBox.height}` }}
          />
        )}
      </div>
    );
  }

  const openFullSrc =
    preferDesktopStream && dataUrl === thumbStreamUrl && fullStreamUrl ? fullStreamUrl : dataUrl;
  latestOpenSrcRef.current = openFullSrc;

  const handleImageReady = (el: HTMLImageElement) => {
    if (el.naturalWidth > 0 && el.naturalHeight > 0) {
      if (dimKey) setCachedImageDims(dimKey, el.naturalWidth, el.naturalHeight, rawDimKey);
      setKnownDims((prev) =>
        prev && prev.w === el.naturalWidth && prev.h === el.naturalHeight
          ? prev
          : { w: el.naturalWidth, h: el.naturalHeight },
      );
    }
    if (dataUrl) markImageSrcLoaded(dataUrl);
    setLoaded((prev) => (prev ? prev : true));
  };

  return (
    <button
      ref={(el) => {
        containerRef.current = el;
      }}
      type="button"
      data-media-interactive="true"
      onClick={() => {
        if (touchLongPress.consumeSuppressedClick()) return;
        onClickRef.current(openFullSrc);
      }}
      onContextMenu={(e) => {
        if (!onContextMenuRef.current) return;
        e.preventDefault();
        e.stopPropagation();
        onContextMenuRef.current({ clientX: e.clientX, clientY: e.clientY }, openFullSrc);
      }}
      onPointerDown={touchLongPress.onPointerDown}
      onPointerMove={touchLongPress.onPointerMove}
      onPointerUp={touchLongPress.onPointerUp}
      onPointerCancel={touchLongPress.onPointerCancel}
      style={{
        WebkitTouchCallout: 'none',
        ...(placeholderBox ? { width: `min(100%, ${placeholderBox.width}px)` } : {}),
      }}
      className={`${
        placeholderBox
          ? 'group/img relative block max-w-[min(100%,300px)] sm:max-w-[min(100%,360px)] min-w-0 rounded-[14px] overflow-hidden border border-[var(--rok-border-subtle)] shadow-xs cursor-zoom-in focus:outline-none bg-white dark:bg-[var(--rok-bg-card)] select-none'
          : 'group/img relative block w-fit max-w-[min(100%,300px)] sm:max-w-[min(100%,360px)] max-h-[340px] sm:max-h-[380px] min-w-0 rounded-[14px] overflow-hidden border border-[var(--rok-border-subtle)] shadow-xs cursor-zoom-in focus:outline-none bg-white dark:bg-[var(--rok-bg-card)] select-none'
      } ${isMenuActive ? 'ring-2 ring-[var(--rok-blue-accent)]' : ''}`}
    >
      <div
        className={placeholderBox ? 'relative w-full' : 'relative w-fit max-w-full'}
        style={
          placeholderBox
            ? { aspectRatio: `${placeholderBox.width} / ${placeholderBox.height}` }
            : undefined
        }
      >
        {!loaded && (
          <div
            aria-hidden="true"
            className={
              placeholderBox
                ? 'absolute inset-0 rok-shimmer'
                : 'w-[240px] max-w-full h-[180px] min-w-0 rok-shimmer'
            }
          />
        )}
        <img
          key={retryTick}
          ref={(el) => {
            if (el && el.complete && el.naturalWidth > 0) {
              if (
                !knownDims ||
                knownDims.w !== el.naturalWidth ||
                knownDims.h !== el.naturalHeight ||
                !loaded
              ) {
                handleImageReady(el);
              }
            }
          }}
          src={dataUrl}
          alt={name}
          width={knownDims?.w}
          height={knownDims?.h}
          decoding="async"
          draggable={false}
          style={{ WebkitTouchCallout: 'none', WebkitUserSelect: 'none' }}
          onLoad={(e) => handleImageReady(e.currentTarget)}
          onError={handleImageError}
          className={
            placeholderBox
              ? `w-full h-full max-w-full object-contain block pointer-events-none select-none transition-opacity duration-150 group-hover/img:scale-[1.01] ${
                  loaded ? 'opacity-100' : 'opacity-0'
                }`
              : `w-auto h-auto max-w-full max-h-[340px] sm:max-h-[380px] min-w-0 min-h-0 object-contain block pointer-events-none select-none transition-opacity duration-150 group-hover/img:scale-[1.01] ${
                  loaded ? 'opacity-100' : 'opacity-0 absolute inset-0'
                }`
          }
        />
      </div>
    </button>
  );
};

const AttachmentImage = React.memo(
  AttachmentImageInner,
  (prev, next) =>
    prev.agentId === next.agentId &&
    prev.path === next.path &&
    prev.src === next.src &&
    prev.name === next.name &&
    prev.width === next.width &&
    prev.height === next.height &&
    prev.isMenuActive === next.isMenuActive,
);
AttachmentImage.displayName = 'AttachmentImage';

function buildAttachmentStreamUrl(agentId: string, att: { path?: string; url?: string }): string {
  if (att.url) return api.transport.assetUrl(att.url);
  if (att.path) {
    return api.transport.assetUrl(
      `/local/attachments/stream?agentId=${encodeURIComponent(agentId)}&path=${encodeURIComponent(att.path)}`,
    );
  }
  return '';
}

export function buildVoiceMemoPlaybackId(
  agentId: string,
  entryId: string | undefined,
  sortOrder: number,
  voiceIdx: number,
): string {
  return entryId ? `${agentId}:${entryId}:${voiceIdx}` : `${agentId}:${sortOrder}:${voiceIdx}`;
}

export function extractVoiceMemoPlaylistItems(
  agentId: string,
  rows: ReadonlyArray<RenderRowItem>,
): VoiceMemoPlaylistItem[] {
  const out: VoiceMemoPlaylistItem[] = [];
  for (const row of rows) {
    if (row.kind !== 'entry') continue;
    const entry = row.entry;
    const raw = entry as {
      role?: string;
      seq?: number;
      voice_memo?: boolean;
      voiceMemo?: boolean;
      message?: { role?: string; voice_memo?: boolean; voiceMemo?: boolean };
    };
    const isVoiceMemo = Boolean(
      raw.voice_memo ??
        raw.voiceMemo ??
        raw.message?.voice_memo ??
        raw.message?.voiceMemo,
    );
    if (!isVoiceMemo) continue;
    const isUser =
      entry.kind === 'user-attachment' ||
      raw.role === 'user' ||
      raw.message?.role === 'user';
    const sourceEntries =
      row.mergedEntries && row.mergedEntries.length > 1 ? row.mergedEntries : [entry];
    const attachments = sourceEntries.flatMap((se) => extractMediaEntryAttachmentsWithCaptions(se));
    const otherAtts = attachments.filter((a) => a.kind !== 'image');
    const nonVideoOtherAtts = otherAtts.filter((a) => a.kind !== 'video');
    for (let idx = 0; idx < otherAtts.length; idx += 1) {
      const att = otherAtts[idx]!;
      if (att.kind === 'video') continue;
      const sortOrder = (raw.seq ?? entry.timestampMs ?? 0) * 100 + idx;
      const voiceIdx = nonVideoOtherAtts.indexOf(att);
      out.push({
        id: buildVoiceMemoPlaybackId(
          agentId,
          entry.id,
          sortOrder,
          voiceIdx >= 0 ? voiceIdx : idx,
        ),
        agentId,
        src: buildAttachmentStreamUrl(agentId, att),
        liveStreamUrl: att.liveStreamUrl ? api.transport.assetUrl(att.liveStreamUrl) : undefined,
        audioStatus: att.audioStatus,
        durationMs: att.durationMs,
        isUser,
        sortOrder,
      });
    }
  }
  return out;
}

const RoutineSuggestionCard: React.FC<{
  agentId: string;
  suggestion: { name: string; cron?: string; prompt: string; triggerType?: 'cron' | 'webhook' };
}> = ({ agentId, suggestion }) => {
  const lang = useSessionStore((s) => s.lang);
  const pushToast = useUiStore((s) => s.pushToast);
  const { runtime: pluginRuntime } = usePluginRuntime(agentId, { trackLoading: false });
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState(false);

  const handleCreate = async () => {
    if (creating || created) return;
    setCreating(true);
    try {
      await api.createAgentAutomation(agentId, {
        name: suggestion.name,
        prompt: suggestion.prompt,
        cron: suggestion.cron || '0 9 * * *',
        triggerType: suggestion.triggerType || 'cron',
        schedule:
          suggestion.triggerType === 'webhook'
            ? { kind: 'webhook' }
            : { kind: 'cron', cron: suggestion.cron || '0 9 * * *' },
        enabled: true,
      });
      setCreated(true);
      pushToast(bi('已创建例行任务', 'Routine created', lang), 'success');
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('创建失败', 'Create failed', lang), 'danger');
    } finally {
      setCreating(false);
    }
  };

  return (
    <div
      data-testid="routine-suggestion-card"
      className="my-2 max-w-md p-3.5 rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] shadow-xs space-y-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-7 h-7 rounded-[9px] bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)] flex items-center justify-center shrink-0">
            <CalendarClock className="w-4 h-4" />
          </span>
          <div className="min-w-0">
            <div className="text-[14px] font-semibold text-[var(--rok-text-primary)] truncate">
              {suggestion.name}
            </div>
            {suggestion.cron && (
              <div
                className="text-[11px] text-[var(--rok-text-muted)] truncate"
                title={suggestion.cron}
                data-raw-cron={suggestion.cron}
              >
                {suggestion.triggerType === 'webhook'
                  ? bi('当 Webhook 被触发时', 'When webhook is triggered', lang)
                  : formatCronSchedule(suggestion.cron, lang)}
              </div>
            )}
          </div>
        </div>
        <button
          type="button"
          data-testid="routine-suggestion-create-btn"
          disabled={creating || created}
          onClick={() => void handleCreate()}
          className={`h-8 px-3 rounded-full text-[12px] font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer transition ${
            created
              ? 'bg-[var(--rok-success)]/15 text-[var(--rok-success)]'
              : 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)] hover:opacity-90'
          }`}
        >
          {creating ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : created ? (
            <Check className="w-3.5 h-3.5" />
          ) : (
            <Plus className="w-3.5 h-3.5" />
          )}
          <span>
            {created
              ? bi('已创建', 'Created', lang)
              : bi('创建例行任务', 'Create Routine', lang)}
          </span>
        </button>
      </div>
      <div className="text-[12.5px] text-[var(--rok-text-secondary)] line-clamp-2">
        {suggestion.prompt}
      </div>
    </div>
  );
};

const VideoPosterTile: React.FC<{
  src: string;
  posterUrl?: string;
  durationMs?: number;
  name: string;
  agentId?: string;
  path?: string;
  isMenuActive?: boolean;
  onOpen: () => void;
  onContextMenu?: (pos: { clientX: number; clientY: number }) => void;
}> = ({ src, posterUrl, durationMs, name, agentId, path, isMenuActive = false, onOpen, onContextMenu }) => {
  const tileRef = useRef<HTMLButtonElement | null>(null);
  const onContextMenuRef = useRef(onContextMenu);
  onContextMenuRef.current = onContextMenu;
  const touchLongPress = useMediaTouchLongPress((x, y) => {
    onContextMenuRef.current?.({ clientX: x, clientY: y });
  });
  const inViewport = useViewportMediaVisible(tileRef, Boolean(posterUrl), {
    rootMargin: '200px 0px',
    settleMs: 80,
  });
  const [durationSec, setDurationSec] = useState<number | undefined>(
    durationMs && durationMs > 0 ? durationMs / 1000 : undefined,
  );
  const [fallbackSrc, setFallbackSrc] = useState<string | null>(null);
  const [fallbackTried, setFallbackTried] = useState(false);
  const [cachedPosterUrl, setCachedPosterUrl] = useState<string | null>(null);
  const posterCacheKey = agentId && path ? `poster:${agentId}:${path}` : '';

  useEffect(() => {
    if (posterUrl || !posterCacheKey) return;
    let cancelled = false;
    void readCachedMediaBlobUrl(posterCacheKey).then((hit) => {
      if (!cancelled && hit) setCachedPosterUrl(hit);
    });
    return () => {
      cancelled = true;
    };
  }, [posterCacheKey, posterUrl]);

  const effectivePosterUrl = posterUrl || cachedPosterUrl || undefined;
  const effectiveSrc = fallbackSrc ?? src;
  const videoSrc =
    !effectivePosterUrl && !effectiveSrc.startsWith('blob:') && !effectiveSrc.includes('#')
      ? `${effectiveSrc}#t=0.1`
      : effectiveSrc;

  return (
    <button
      ref={tileRef}
      type="button"
      data-testid="video-attachment-card"
      data-media-interactive="true"
      onClick={() => {
        if (touchLongPress.consumeSuppressedClick()) return;
        onOpen();
      }}
      onContextMenu={
        onContextMenu
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              onContextMenu({ clientX: e.clientX, clientY: e.clientY });
            }
          : undefined
      }
      onPointerDown={touchLongPress.onPointerDown}
      onPointerMove={touchLongPress.onPointerMove}
      onPointerUp={touchLongPress.onPointerUp}
      onPointerCancel={touchLongPress.onPointerCancel}
      style={{ WebkitTouchCallout: 'none' }}
      aria-label={name}
      className={`group/vid relative rounded-[16px] overflow-hidden border border-[var(--rok-border)] bg-black/95 w-[240px] sm:w-[300px] h-[170px] sm:h-[200px] shadow-xs cursor-pointer block focus:outline-none select-none ${
        isMenuActive ? 'ring-2 ring-[var(--rok-blue-accent)]' : ''
      }`}
    >
      {effectivePosterUrl ? (
        <img
          src={effectivePosterUrl}
          alt={name}
          loading="lazy"
          decoding="async"
          className="w-full h-full object-cover"
        />
      ) : !inViewport ? (
        <div aria-hidden="true" className="w-full h-full bg-black/90" />
      ) : (
        <video
          preload="metadata"
          muted
          playsInline
          src={videoSrc}
          onError={() => {
            if (fallbackTried || !agentId || !path) return;
            setFallbackTried(true);
            void loadAttachmentBlobUrlViaChunks(agentId, path).then((blobUrl) => {
              if (blobUrl) setFallbackSrc(blobUrl);
            });
          }}
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d) && d > 0) setDurationSec(d);
          }}
          onLoadedData={(e) => {
            if (!posterCacheKey || effectivePosterUrl) return;
            const v = e.currentTarget;
            if (v.videoWidth <= 0 || v.videoHeight <= 0) return;
            try {
              const scale = Math.min(1, 480 / Math.max(v.videoWidth, v.videoHeight));
              const cw = Math.max(1, Math.round(v.videoWidth * scale));
              const ch = Math.max(1, Math.round(v.videoHeight * scale));
              const canvas = document.createElement('canvas');
              canvas.width = cw;
              canvas.height = ch;
              const ctx = canvas.getContext('2d');
              if (!ctx) return;
              ctx.drawImage(v, 0, 0, cw, ch);
              canvas.toBlob(
                (blob) => {
                  if (blob && blob.size > 0) {
                    void writeCachedMediaBlob(posterCacheKey, blob, 'image/jpeg');
                  }
                },
                'image/jpeg',
                0.78,
              );
            } catch {
              // ignore tainted canvas / unsupported capture
            }
          }}
          className="w-full h-full object-cover pointer-events-none"
        />
      )}
      <div className="absolute inset-0 bg-black/20 group-hover/vid:bg-black/30 transition flex items-center justify-center">
        <span className="w-11 h-11 rounded-full bg-black/65 text-white flex items-center justify-center shadow-md group-hover/vid:scale-105 transition-transform">
          <Play className="w-5 h-5 fill-current ml-0.5" />
        </span>
      </div>
      <VideoDurationPill
        durationSec={durationSec}
        className="absolute bottom-2 right-2"
      />
    </button>
  );
};

interface MessageEntryBubbleProps {
  agentId: string;
  entry: TolerantTranscriptEntry;
  mergedEntries?: TolerantTranscriptEntry[];
  allEntries?: TolerantTranscriptEntry[];
  allImages?: LightboxImageItem[];
  allImagesRef?: React.RefObject<LightboxImageItem[]>;
  replyToEntry?: TolerantTranscriptEntry;
  isGroup: boolean;
  showAuthorHeader: boolean;
  groupedWithPrev: boolean;
  groupedWithNext: boolean;
  isHighlighted: boolean;
  highlightQuery: string;
  enterAnimation?: 'new' | 'user' | 'after-collapse';
  onJumpToEntry?: (entryId: string) => void;
  onPeekSwipeChange?: (peekPx: number) => void;
}

const TranscriptEntryCardInner: React.FC<EntryCardProps> = ({
  agentId,
  item,
  allEntries,
  allImages,
  allImagesRef,
  replyToEntry,
  isGroup = false,
  showAuthorHeader,
  groupedWithPrev = false,
  groupedWithNext = false,
  isHighlighted = false,
  highlightQuery = '',
  enterAnimation,
  onOpenToolDrawer: _onOpenToolDrawer,
  onJumpToEntry,
  onOpenDetailTab,
  onPeekSwipeChange,
  topicCollapsedCount = 0,
  topicExpanded = false,
  onToggleTopicExpand,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const localePackVersion = useSessionStore((s) => s.localePackVersion);
  void localePackVersion;
  const multiSelectMode = useChatStore((s) => s.multiSelectMode);
  const openLightbox = useUiStore((s) => s.openLightbox);
  const openComputerModal = useUiStore((s) => s.openComputerModal);
  const openAgentExchange = useUiStore((s) => s.openAgentExchange);

  const resolveGalleryImages = (): LightboxImageItem[] =>
    allImages ?? allImagesRef?.current ?? [];

  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [subagentOpen, setSubagentOpen] = useState(false);
  const [commPeerMenuOpen, setCommPeerMenuOpen] = useState(false);
  const [toolMediaMenu, setToolMediaMenu] = useState<{
    x: number;
    y: number;
    src: string;
    name: string;
    onOpen: () => void;
  } | null>(null);
  const pushToast = useUiStore((s) => s.pushToast);
  const toolMediaLongPressTargetRef = useRef<{ src: string; name: string; onOpen: () => void } | null>(null);
  const toolMediaLongPress = useMediaTouchLongPress((x, y) => {
    const t = toolMediaLongPressTargetRef.current;
    if (!t) return;
    setToolMediaMenu({ x, y, src: t.src, name: t.name, onOpen: t.onOpen });
  });

  const renderToolMediaMenu = () =>
    toolMediaMenu ? (
      <MediaContextMenu
        open={Boolean(toolMediaMenu)}
        x={toolMediaMenu.x}
        y={toolMediaMenu.y}
        onClose={() => setToolMediaMenu(null)}
        testId="chat-media-context-menu"
        items={[
          {
            id: 'open',
            label: bi('查看大图', 'View image', lang),
            icon: <Maximize2 className="w-3.5 h-3.5" />,
            onSelect: toolMediaMenu.onOpen,
          },
          {
            id: 'copy',
            label: bi('复制图片', 'Copy image', lang),
            icon: <Copy className="w-3.5 h-3.5" />,
            onSelect: () => {
              void copyImageSrcToClipboard(toolMediaMenu.src, lang, pushToast);
            },
          },
          {
            id: 'save',
            label: bi('保存图片', 'Save image', lang),
            icon: <Download className="w-3.5 h-3.5" />,
            onSelect: () => {
              void downloadMediaFromUrl(toolMediaMenu.src, toolMediaMenu.name, 'image/png', lang, pushToast);
            },
          },
        ]}
      />
    ) : null;

  if (item.kind === 'tool-media') {
    const openToolImg = () => {
      const gallery = resolveGalleryImages();
      const matchedIdx = gallery.findIndex(
        (img) => img.id === `tool-${item.id}` || img.src === item.imageUrl,
      );
      if (matchedIdx >= 0) {
        openLightbox(gallery, matchedIdx);
      } else {
        openLightbox(
          [{ id: `tool-${item.id}`, src: item.imageUrl, name: item.name, agentId }],
          0,
        );
      }
    };
    return (
      <div className={`my-1.5 ${multiSelectMode ? 'opacity-50' : ''}`}>
        <button
          type="button"
          data-testid={`tool-screenshot-${item.id}`}
          data-media-interactive="true"
          style={{ WebkitTouchCallout: 'none' }}
          onClick={() => {
            if (toolMediaLongPress.consumeSuppressedClick()) return;
            openToolImg();
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setToolMediaMenu({
              x: e.clientX,
              y: e.clientY,
              src: item.imageUrl,
              name: item.name,
              onOpen: openToolImg,
            });
          }}
          onPointerDown={(e) => {
            toolMediaLongPressTargetRef.current = {
              src: item.imageUrl,
              name: item.name,
              onOpen: openToolImg,
            };
            toolMediaLongPress.onPointerDown(e);
          }}
          onPointerMove={toolMediaLongPress.onPointerMove}
          onPointerUp={toolMediaLongPress.onPointerUp}
          onPointerCancel={toolMediaLongPress.onPointerCancel}
          className={`block rounded-[14px] overflow-hidden border border-[var(--rok-border)] cursor-zoom-in shadow-xs select-none ${
            toolMediaMenu ? 'ring-2 ring-[var(--rok-blue-accent)]' : ''
          }`}
        >
          <SizedStreamImage src={item.imageUrl} alt={item.name} />
        </button>
        {renderToolMediaMenu()}
      </div>
    );
  }

  if (item.kind === 'agent-comm-group') {
    const allAgentsNow = useRosterStore.getState().agents;
    const peers = new Map<string, { id: string; name: string; direction: 'from' | 'to'; agent?: AgentSummary }>();
    for (const e of item.entries) {
      const raw = e as { fromAgent?: unknown; toAgent?: unknown };
      const ref = resolvePeerRef(raw.fromAgent) ?? resolvePeerRef(raw.toAgent);
      if (!ref) continue;
      const dir: 'from' | 'to' = resolvePeerRef(raw.fromAgent) ? 'from' : 'to';
      const matched = allAgentsNow.find(
        (a) => (ref.id && a.id === ref.id) || (ref.name && a.name === ref.name),
      );
      const pid = matched?.id ?? ref.id ?? ref.name ?? '';
      const pname = matched?.name ?? ref.name ?? ref.id ?? '';
      if (!pname) continue;
      const key = pid || pname;
      if (!peers.has(key)) {
        peers.set(key, { id: pid, name: pname, direction: dir, agent: matched });
      }
    }
    const peerList = Array.from(peers.values());
    if (peerList.length === 0) return null;
    const stackPeers = peerList.slice(0, 3);
    const allFrom = peerList.every((p) => p.direction === 'from');
    const summaryText =
      peerList.length === 1
        ? item.entries.length > 1
          ? bi(
              `${item.entries.length} 条消息，与 ${peerList[0]!.name}`,
              `${item.entries.length} messages with ${peerList[0]!.name}`,
              lang,
            )
          : `${allFrom ? bi('消息来自', 'From', lang) : bi('已发消息给', 'Messaged', lang)} ${peerList[0]!.name}`
        : bi(
            `${item.entries.length} 条消息，与 ${peerList[0]!.name} 等 ${peerList.length} 个 Bot`,
            `${item.entries.length} messages with ${peerList[0]!.name} +${peerList.length - 1}`,
            lang,
          );

    return (
      <>
        <div
          data-testid={`agent-comm-group-${item.id}`}
          className="relative my-2 flex flex-col items-center justify-center"
        >
          <button
            type="button"
            data-testid={`agent-comm-row-btn-${item.id}`}
            onClick={() => {
              if (peerList.length === 1) {
                const p = peerList[0]!;
                openAgentExchange({ agentId, peerAgentId: p.id, peerName: p.name });
              } else {
                setCommPeerMenuOpen((o) => !o);
              }
            }}
            className="inline-flex items-center gap-2 px-2 py-0.5 text-[13px] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] cursor-pointer transition-colors"
          >
            <span className="inline-flex items-center">
              {stackPeers.map((p, idx) => (
                <span
                  key={p.id || p.name}
                  className={idx > 0 ? '-ml-[5px] rounded-full ring-2 ring-[var(--rok-bg-paper)]' : 'rounded-full'}
                >
                  <RokBotLivingAvatar
                    id={p.id || p.name}
                    name={p.name}
                    avatarStyle={(p.agent as { avatarStyle?: string } | undefined)?.avatarStyle}
                    avatarShape={(p.agent as { avatarShape?: string } | undefined)?.avatarShape}
                    avatarColor={(p.agent as { avatarColor?: string } | undefined)?.avatarColor}
                    avatarUrl={p.agent?.avatarUrl}
                    avatarDataUrl={p.agent?.avatarDataUrl}
                    avatarVersion={(p.agent as { avatarVersion?: string | number | null } | undefined)?.avatarVersion}
                    idleAnimated={false}
                    size={18}
                  />
                </span>
              ))}
            </span>
            <span>{summaryText}</span>
          </button>

          {commPeerMenuOpen && peerList.length > 1 && (
            <div
              data-testid={`agent-comm-peer-menu-${item.id}`}
              className="rok-menu-opaque rok-pop-spring mt-1.5 z-20 min-w-[180px] rounded-[14px] p-1"
            >
              {peerList.map((p) => (
                <button
                  key={p.id || p.name}
                  type="button"
                  onClick={() => {
                    setCommPeerMenuOpen(false);
                    openAgentExchange({ agentId, peerAgentId: p.id, peerName: p.name });
                  }}
                  className="w-full px-2.5 py-1.5 rounded-[10px] flex items-center gap-2 text-left text-[13px] hover:bg-[var(--rok-bg-surface-2)] cursor-pointer"
                >
                  <RokBotLivingAvatar
                    id={p.id || p.name}
                    name={p.name}
                    avatarStyle={(p.agent as { avatarStyle?: string } | undefined)?.avatarStyle}
                    avatarShape={(p.agent as { avatarShape?: string } | undefined)?.avatarShape}
                    avatarColor={(p.agent as { avatarColor?: string } | undefined)?.avatarColor}
                    avatarUrl={p.agent?.avatarUrl}
                    avatarDataUrl={p.agent?.avatarDataUrl}
                    avatarVersion={(p.agent as { avatarVersion?: string | number | null } | undefined)?.avatarVersion}
                    idleAnimated={false}
                    size={18}
                  />
                  <span className="truncate font-medium text-[var(--rok-text-primary)]">{p.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </>
    );
  }

  const entry = item.entry;

  if (entry.kind === 'reasoning') {
    const r = entry as { content?: string; text?: string; isStreaming?: boolean; durationMs?: number };
    const text = r.content ?? r.text ?? '';
    const secs = r.durationMs ? Math.max(1, Math.round(r.durationMs / 1000)) : null;
    return (
      <div
        data-testid={`reasoning-card-${entry.id}`}
        className={`my-1.5 ${multiSelectMode ? 'opacity-50' : ''}`}
      >
        <div className="inline-block max-w-full bg-[var(--rok-tool-bubble)] rounded-[14px] border border-[var(--rok-border)] overflow-hidden">
          <button
            type="button"
            onClick={() => setThinkingOpen((o) => !o)}
            className="px-3 py-1.5 flex items-center gap-2 text-[12.5px] font-medium text-[var(--rok-text-secondary)] cursor-pointer"
          >
            <Sparkles
              data-testid={`reasoning-sparkles-${entry.id}`}
              className={`w-3.5 h-3.5 text-[var(--rok-blue-accent)] ${r.isStreaming ? 'animate-pulse' : ''}`}
            />
            <span>
              {r.isStreaming
                ? bi('思考中…', 'Thinking…', lang)
                : secs
                  ? bi(`已思考 ${secs}s`, `Thought for ${secs}s`, lang)
                  : bi('思考过程', 'Thinking', lang)}
            </span>
            <ChevronDown
              className={`w-3.5 h-3.5 transition-transform duration-200 ${thinkingOpen ? 'rotate-180' : ''}`}
            />
          </button>
          <div className="rok-accordion" data-open={thinkingOpen ? 'true' : 'false'}>
            <div className="rok-accordion-inner">
              {thinkingOpen && (
                <div
                  data-testid={`reasoning-body-${entry.id}`}
                  className="px-3 py-2 border-t border-[var(--rok-border)] text-[13px] text-[var(--rok-text-secondary)] [&_.rok-prose]:text-[13px] [&_.rok-prose]:leading-[1.55]"
                >
                  <MarkdownContent content={text} streaming={Boolean(r.isStreaming)} />
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (entry.kind === 'approval') {
    return <ApprovalCard agentId={agentId} entry={entry as ApprovalTranscriptEntry} />;
  }

  if (entry.kind === 'form') {
    return <InteractiveFormCard agentId={agentId} entry={entry as FormTranscriptEntry} />;
  }

  if (entry.kind === 'handoff') {
    const h = entry as HandoffTranscriptEntry & {
      screenshotUrl?: string;
      snapshotUrl?: string;
      thumbnailUrl?: string;
      previewUrl?: string;
    };
    const isResolved = Boolean(h.resolved || h.status === 'resolved');
    const rawSnapshot = h.snapshotUrl ?? h.screenshotUrl ?? h.thumbnailUrl ?? h.previewUrl;
    const snapshotSrc = rawSnapshot ? api.transport.assetUrl(rawSnapshot) : undefined;
    const handleTakeOver = () => {
      if (onOpenDetailTab) {
        onOpenDetailTab('computer');
      } else {
        openComputerModal(agentId, { initialInteractive: true });
      }
    };
    return (
      <div
        data-testid={`handoff-card-${entry.id}`}
        className="my-2 p-3.5 rounded-[var(--rok-radius-card)] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] space-y-2.5 shadow-xs"
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-[10px] bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)] flex items-center justify-center shrink-0">
              <Monitor className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-[14px] font-semibold">
                  {bi('请求接管电脑', 'Computer takeover requested', lang)}
                </span>
                {isResolved && (
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]">
                    {bi('已结束', 'Resolved', lang)}
                  </span>
                )}
              </div>
              <div className="text-[12.5px] text-[var(--rok-text-secondary)] line-clamp-2">
                {h.reason || bi('点击右侧「接管电脑」即可查看并操作实时桌面', 'Click "Take over" to open the live desktop view', lang)}
              </div>
            </div>
          </div>
          <button
            type="button"
            data-testid={`handoff-takeover-${entry.id}`}
            onClick={handleTakeOver}
            className="h-8 px-3.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12.5px] font-semibold shrink-0 cursor-pointer hover:opacity-90"
          >
            {isResolved ? bi('打开云电脑', 'Open Cloud Computer', lang) : bi('接管电脑', 'Take over', lang)}
          </button>
        </div>
        {snapshotSrc && (
          <button
            type="button"
            data-testid={`handoff-snapshot-${entry.id}`}
            onClick={handleTakeOver}
            className="block w-full rounded-[12px] overflow-hidden border border-[var(--rok-border)] cursor-pointer hover:opacity-95 transition"
          >
            <img
              src={snapshotSrc}
              alt={bi('桌面快照', 'Desktop snapshot', lang)}
              className="w-full max-h-44 object-cover"
            />
          </button>
        )}
      </div>
    );
  }

  if (entry.kind === 'subagent') {
    const sub = entry as SubagentTranscriptEntry;
    const isRunningSub = sub.status === 'running';
    const isErrorSub = sub.status === 'error' || sub.status === 'failed' || sub.status === 'cancelled';
    const statusLabel =
      sub.status === 'running'
        ? bi('运行中', 'Running', lang)
        : sub.status === 'done' || sub.status === 'completed'
          ? bi('已完成', 'Done', lang)
          : sub.status === 'cancelled'
            ? bi('已取消', 'Cancelled', lang)
            : bi('失败', 'Failed', lang);
    const peerTarget: AgentExchangeTarget = {
      agentId,
      peerAgentId: sub.subagentId || sub.workId,
      peerName: sub.name || sub.title,
    };

    return (
      <>
        <div data-testid={`subagent-card-${entry.id}`} className="my-1.5">
          <div className="inline-block max-w-full bg-[var(--rok-tool-bubble)] rounded-[14px] border border-[var(--rok-border)] overflow-hidden">
            <div className="px-3 py-1.5 flex items-center gap-2 text-[12.5px] font-medium">
              <button
                type="button"
                data-testid={`subagent-open-exchange-${entry.id}`}
                onClick={() => openAgentExchange(peerTarget)}
                className="flex items-center gap-2 min-w-0 text-left hover:opacity-80 cursor-pointer transition"
              >
                <Bot className="w-3.5 h-3.5 text-[var(--rok-blue-accent)] shrink-0" />
                <span className="truncate">{sub.name || sub.title}</span>
                <span
                  data-testid={`subagent-status-${entry.id}`}
                  className="inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded-full bg-[var(--rok-bg-card)] text-[var(--rok-text-muted)] shrink-0"
                >
                  {isRunningSub ? (
                    <Loader2 className="w-3 h-3 animate-spin text-[var(--rok-blue-accent)]" />
                  ) : isErrorSub ? (
                    <XCircle className="w-3 h-3 text-[var(--rok-danger)]" />
                  ) : (
                    <CheckCircle2 className="w-3 h-3 text-[var(--rok-success)]" />
                  )}
                  <span>{statusLabel}</span>
                </span>
              </button>
              {sub.summary && (
                <button
                  type="button"
                  data-testid={`subagent-expand-${entry.id}`}
                  onClick={() => setSubagentOpen((o) => !o)}
                  aria-expanded={subagentOpen}
                  aria-label={bi('展开摘要', 'Toggle summary', lang)}
                  className="w-5 h-5 rounded-full hover:bg-[var(--rok-bg-card)] flex items-center justify-center cursor-pointer shrink-0"
                >
                  <ChevronDown
                    className={`w-3.5 h-3.5 transition-transform duration-200 ${subagentOpen ? 'rotate-180' : ''}`}
                  />
                </button>
              )}
            </div>
            {sub.summary && (
              <div className="rok-collapse-grid" data-open={subagentOpen ? 'true' : 'false'}>
                <div className="rok-collapse-grid-inner">
                  <div className="px-3 py-2 border-t border-[var(--rok-border)] text-[13px] text-[var(--rok-text-secondary)]">
                    {sub.summary}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </>
    );
  }

  if (entry.kind === 'context-compaction') {
    return (
      <div
        data-testid={`compaction-divider-${entry.id}`}
        className="my-4 flex items-center gap-3 text-[12px] text-[var(--rok-text-muted)]"
      >
        <div className="flex-1 h-px bg-[var(--rok-border)]" />
        <span>{bi('上下文已压缩', 'Context compacted', lang)}</span>
        <div className="flex-1 h-px bg-[var(--rok-border)]" />
      </div>
    );
  }

  if (entry.kind === 'topic-divider') {
    const td = entry as { carrySummary?: boolean; epoch?: number };
    const dividerId = entry.id ?? '';
    const hasToggle = Boolean(dividerId) && topicCollapsedCount > 0 && Boolean(onToggleTopicExpand);
    return (
      <div
        data-testid={`topic-divider-${dividerId}`}
        className="my-5 flex items-center gap-3 text-[12px] text-[var(--rok-text-muted)]"
      >
        <div className="flex-1 h-px bg-[var(--rok-border)]" />
        <div className="flex items-center gap-2 shrink-0">
          <span className="font-medium text-[var(--rok-text-secondary)]">
            {bi('新话题', 'New topic', lang)}
          </span>
          {td.carrySummary && (
            <span className="px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border)] text-[11px]">
              {bi('已携带摘要', 'Summary carried', lang)}
            </span>
          )}
          {hasToggle && (
            <button
              type="button"
              data-testid={`topic-divider-toggle-${dividerId}`}
              onClick={() => onToggleTopicExpand?.(dividerId)}
              className="px-2.5 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-bg-surface-3)] border border-[var(--rok-border)] text-[11px] text-[var(--rok-text-secondary)] cursor-pointer transition"
            >
              {topicExpanded
                ? bi(`收起旧话题 (${topicCollapsedCount})`, `Hide earlier (${topicCollapsedCount})`, lang)
                : bi(`展开旧话题 (${topicCollapsedCount})`, `Show earlier (${topicCollapsedCount})`, lang)}
            </button>
          )}
        </div>
        <div className="flex-1 h-px bg-[var(--rok-border)]" />
      </div>
    );
  }

  if (entry.kind === 'turn-ended') {
    const te = entry as { error?: string; status?: string };
    if (te.status !== 'error') return null;
    return <TurnEndedErrorChip agentId={agentId} entryId={entry.id} rawError={te.error} />;
  }

  if (isVoiceCallReceiptEntry(entry)) {
    return (
      <VoiceCallReceiptCard
        agentId={agentId}
        entry={entry}
        isHighlighted={isHighlighted}
        highlightQuery={highlightQuery}
      />
    );
  }

  const rawRoutine =
    (entry as { kind?: string; routineSuggestion?: { name: string; cron?: string; prompt: string; triggerType?: 'cron' | 'webhook' } })
      .routineSuggestion ??
    (entry.kind === 'routine-suggestion'
      ? (entry as unknown as { name: string; cron?: string; prompt: string; triggerType?: 'cron' | 'webhook' })
      : undefined) ??
    (entry.kind === 'send-message' &&
    (entry as { message?: { type?: string; name?: string; cron?: string; prompt?: string; triggerType?: 'cron' | 'webhook' } })
      .message?.type === 'routine-suggestion'
      ? (entry as { message: { name?: string; cron?: string; prompt?: string; triggerType?: 'cron' | 'webhook' } }).message
      : undefined);
  if (rawRoutine && rawRoutine.name && rawRoutine.prompt) {
    return (
      <RoutineSuggestionCard
        agentId={agentId}
        suggestion={{
          name: rawRoutine.name,
          cron: rawRoutine.cron,
          prompt: rawRoutine.prompt,
          triggerType: rawRoutine.triggerType,
        }}
      />
    );
  }

  if ((entry.kind as string) === 'render-card') {
    const rawCard = entry as {
      cardType?: string;
      title?: string;
      subtitle?: string;
      summary?: string;
      data?: Record<string, unknown>;
      payload?: Record<string, unknown>;
    };
    return (
      <div
        data-entry-id={entry.id}
        data-testid={`render-card-entry-${entry.id ?? 'card'}`}
        className="my-2 flex justify-start"
      >
        <RichDomainCard
          cardType={rawCard.cardType || 'generic'}
          title={rawCard.title}
          subtitle={rawCard.subtitle}
          summary={rawCard.summary}
          data={rawCard.data ?? rawCard.payload ?? {}}
          agentId={agentId}
          cardKey={entry.id || `card-${rawCard.cardType || 'generic'}`}
        />
      </div>
    );
  }

  // Tool silence: never render inline tool-call pills or RawBoxExecCard JSON in stream;
  // only surface generated screenshots as clean media.
  if (entry.kind === 'tool-result' || entry.kind === 'tool-call') {
    const shotUrl =
      entry.kind === 'tool-result'
        ? extractToolScreenshotUrl(entry as ToolResultTranscriptEntry)
        : null;
    if (shotUrl) {
      const openShot = () => {
        const gallery = resolveGalleryImages();
        const matchedIdx = gallery.findIndex(
          (img) => img.id === `tool-${entry.id}` || img.src === shotUrl,
        );
        if (matchedIdx >= 0) {
          openLightbox(gallery, matchedIdx);
        } else {
          openLightbox([{ id: `tool-${entry.id}`, src: shotUrl, name: 'screenshot.png', agentId }], 0);
        }
      };
      return (
        <div className="my-1.5">
          <button
            type="button"
            data-testid={`tool-screenshot-${entry.id}`}
            data-media-interactive="true"
            style={{ WebkitTouchCallout: 'none' }}
            onClick={() => {
              if (toolMediaLongPress.consumeSuppressedClick()) return;
              openShot();
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setToolMediaMenu({
                x: e.clientX,
                y: e.clientY,
                src: shotUrl,
                name: 'screenshot.png',
                onOpen: openShot,
              });
            }}
            onPointerDown={(e) => {
              toolMediaLongPressTargetRef.current = {
                src: shotUrl,
                name: 'screenshot.png',
                onOpen: openShot,
              };
              toolMediaLongPress.onPointerDown(e);
            }}
            onPointerMove={toolMediaLongPress.onPointerMove}
            onPointerUp={toolMediaLongPress.onPointerUp}
            onPointerCancel={toolMediaLongPress.onPointerCancel}
            className={`block rounded-[14px] overflow-hidden border border-[var(--rok-border)] cursor-zoom-in shadow-xs select-none ${
              toolMediaMenu ? 'ring-2 ring-[var(--rok-blue-accent)]' : ''
            }`}
          >
            <SizedStreamImage src={shotUrl} alt="Screenshot" />
          </button>
          {renderToolMediaMenu()}
        </div>
      );
    }
    return null;
  }

  return (
    <MessageEntryBubble
      agentId={agentId}
      entry={entry}
      mergedEntries={item.mergedEntries}
      allEntries={allEntries}
      allImages={allImages}
      allImagesRef={allImagesRef}
      replyToEntry={replyToEntry}
      isGroup={isGroup}
      showAuthorHeader={showAuthorHeader}
      groupedWithPrev={groupedWithPrev}
      groupedWithNext={groupedWithNext}
      isHighlighted={isHighlighted}
      highlightQuery={highlightQuery}
      enterAnimation={enterAnimation}
      onJumpToEntry={onJumpToEntry}
      onPeekSwipeChange={onPeekSwipeChange}
    />
  );
};

const TurnEndedErrorChip: React.FC<{
  agentId: string;
  entryId?: string;
  rawError?: string;
}> = ({ agentId, entryId, rawError }) => {
  const lang = useSessionStore((s) => s.lang);
  const regenerateMessage = useChatStore((s) => s.regenerateMessage);
  const isLatestTurnError = useChatStore((s) => {
    const list = s.entriesByAgent[agentId];
    if (!list || list.length === 0) return true;
    const last = list[list.length - 1];
    return !last?.id || !entryId || last.id === entryId;
  });
  const [busyAction, setBusyAction] = useState<'continue' | 'retry' | null>(null);

  const displayError = useMemo(() => {
    const trimmed = rawError?.trim();
    if (!trimmed) return bi('生成出错', 'Turn failed', lang);
    if (/Stream idle timeout/i.test(trimmed)) {
      return bi(
        '网络连接超时，已自动重试仍未恢复，请点击重试或发送「继续」。',
        'Connection timed out after automatic retries. Please retry or send "Continue".',
        lang,
      );
    }
    if (/^(?:Stream error|Network error):/i.test(trimmed)) {
      return bi(
        '网络连接中断，已自动重试仍未恢复，请点击重试或发送「继续」。',
        'Network connection was interrupted after automatic retries. Please retry or send "Continue".',
        lang,
      );
    }
    return trimmed;
  }, [rawError, lang]);

  const handleContinue = async () => {
    if (busyAction) return;
    setBusyAction('continue');
    try {
      await api.sendPrompt({
        agentId,
        clientNonce: generateNonce(),
        prompt: bi('继续', 'Continue', lang),
      });
    } catch {
      // Errors surface via transport/outbox toast if disconnected
    } finally {
      setBusyAction(null);
    }
  };

  const handleRetry = async () => {
    if (busyAction) return;
    setBusyAction('retry');
    try {
      await regenerateMessage(agentId, entryId);
    } catch {
      // regenerateMessage handles error toast
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      data-testid={entryId ? `turn-error-chip-${entryId}` : 'turn-error-chip'}
      title={rawError && rawError !== displayError ? rawError : undefined}
      className="my-1.5 inline-flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-2xl bg-[var(--rok-danger)]/10 text-[var(--rok-danger)] text-[12.5px]"
    >
      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
      <span className="min-w-0 break-words">{displayError}</span>
      <span className="inline-flex items-center gap-1.5 shrink-0">
        {isLatestTurnError && (
          <button
            type="button"
            data-testid="turn-error-continue-btn"
            disabled={busyAction !== null}
            onClick={() => void handleContinue()}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[var(--rok-danger)]/15 hover:bg-[var(--rok-danger)]/25 text-[11.5px] font-semibold cursor-pointer disabled:opacity-50 transition"
          >
            <Play className="w-2.5 h-2.5" />
            <span>{bi('继续', 'Continue', lang)}</span>
          </button>
        )}
        <button
          type="button"
          data-testid="turn-error-retry-btn"
          disabled={busyAction !== null}
          onClick={() => void handleRetry()}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[var(--rok-danger)]/15 hover:bg-[var(--rok-danger)]/25 text-[11.5px] font-semibold cursor-pointer disabled:opacity-50 transition"
        >
          <RefreshCw className={`w-2.5 h-2.5 ${busyAction === 'retry' ? 'animate-spin' : ''}`} />
          <span>{bi('重试', 'Retry', lang)}</span>
        </button>
      </span>
    </div>
  );
};

const MessageEntryBubble: React.FC<MessageEntryBubbleProps> = ({
  agentId,
  entry,
  mergedEntries,
  allEntries,
  allImages,
  allImagesRef,
  replyToEntry,
  isGroup,
  showAuthorHeader,
  groupedWithPrev,
  groupedWithNext,
  isHighlighted,
  highlightQuery,
  enterAnimation,
  onJumpToEntry,
  onPeekSwipeChange,
}) => {
  const currentEntryId = entry.id ?? null;
  const lang = useSessionStore((s) => s.lang);
  const localePackVersion = useSessionStore((s) => s.localePackVersion);
  void localePackVersion;
  const timeZone = useSessionStore((s) =>
    s.hostSettings?.userTimeZoneOverride ? s.hostSettings.userTimeZone : undefined,
  );
  const hostBotColorFlag = useSessionStore(
    (s) =>
      (s.hostSettings as { botColorInChatEnabled?: boolean } | null | undefined)
        ?.botColorInChatEnabled,
  );
  const multiSelectMode = useChatStore((s) => s.multiSelectMode);
  const selected = useChatStore((s) =>
    Boolean(entry.id && s.selectedEntryIds.includes(entry.id)),
  );
  const toggleSelectEntry = useChatStore((s) => s.toggleSelectEntry);
  const enterMultiSelect = useChatStore((s) => s.enterMultiSelect);
  const setQuote = useChatStore((s) => s.setQuote);
  const deleteSingleEntry = useChatStore((s) => s.deleteSingleEntry);
  const editMessage = useChatStore((s) => s.editMessage);
  const regenerateMessage = useChatStore((s) => s.regenerateMessage);
  const branchConversation = useChatStore((s) => s.branchConversation);
  const markAsUnreadFromEntry = useChatStore((s) => s.markAsUnreadFromEntry);
  const activeUserId = useSessionStore((s) => s.activeAccount?.user?.id ?? null);
  const accountScope = useSessionStore((s) => s.hostId || s.activeAccount?.id || 'default');
  const toggleReaction = useChatStore((s) => s.toggleReaction);
  const retryMessage = useChatStore((s) => s.retryMessage);
  const openLightbox = useUiStore((s) => s.openLightbox);
  const botColorInChatEnabled = useUiStore((s) => s.botColorInChatEnabled);
  const isContextIdActive = useUiStore((s) =>
    Boolean(currentEntryId && s.activeContextEntryId === currentEntryId),
  );
  const setActiveContextEntryId = useUiStore((s) => s.setActiveContextEntryId);
  const pushToast = useUiStore((s) => s.pushToast);
  const { runtime: pluginRuntime } = usePluginRuntime(agentId, { trackLoading: false });

  const rawEntryAuthor = entry as {
    author?: { id?: string; name?: string };
    authorId?: string;
    senderId?: string;
    senderName?: string;
    authorName?: string;
  };
  const authorIdForLookup =
    rawEntryAuthor.author?.id || rawEntryAuthor.authorId || rawEntryAuthor.senderId;
  const authorNameForLookup =
    rawEntryAuthor.author?.name || rawEntryAuthor.senderName || rawEntryAuthor.authorName;
  const matchedAuthor = useRosterStore(
    useShallow((s) => {
      if (!isGroup || (!authorIdForLookup && !authorNameForLookup)) return undefined;
      const found =
        (authorIdForLookup ? s.agents.find((a) => a.id === authorIdForLookup) : undefined) ??
        (authorNameForLookup ? s.agents.find((a) => a.name === authorNameForLookup) : undefined);
      if (!found) return undefined;
      const raw = found as {
        avatarStyle?: string;
        avatarShape?: string;
        avatarColor?: string;
        avatarVersion?: string | number | null;
      };
      return {
        id: found.id,
        name: found.name,
        avatarStyle: raw.avatarStyle,
        avatarShape: raw.avatarShape,
        avatarColor: raw.avatarColor,
        avatarUrl: found.avatarUrl,
        avatarDataUrl: found.avatarDataUrl,
        avatarVersion: raw.avatarVersion,
      };
    }),
  );
  const rawInterBotTop = entry as { fromAgent?: unknown; toAgent?: unknown };
  const fromRefTop = resolvePeerRef(rawInterBotTop.fromAgent);
  const toRefTop = resolvePeerRef(rawInterBotTop.toAgent);
  const interBotAttrTop = fromRefTop
    ? { direction: 'from' as const, peer: fromRefTop }
    : toRefTop
      ? { direction: 'to' as const, peer: toRefTop }
      : null;
  const interBotPeerAgent = useRosterStore(
    useShallow((s) => {
      if (!interBotAttrTop) return undefined;
      const found = s.agents.find(
        (a) =>
          (interBotAttrTop.peer.id && a.id === interBotAttrTop.peer.id) ||
          (interBotAttrTop.peer.name && a.name === interBotAttrTop.peer.name),
      );
      return found ? { id: found.id, name: found.name } : undefined;
    }),
  );
  const currentAgentColorHex = useRosterStore((s) => {
    const a = s.agents.find((x) => x.id === agentId);
    return (a as { avatarColor?: string } | undefined)?.avatarColor;
  });
  const currentAgentName = useRosterStore((s) => s.agents.find((x) => x.id === agentId)?.name);

  const replyToIdTop = (entry as { replyTo?: string }).replyTo?.trim() || undefined;
  const quotedTargetTop =
    replyToEntry ??
    (replyToIdTop && allEntries ? allEntries.find((e) => e.id === replyToIdTop) : undefined);
  const quotedRawAuthorTop = quotedTargetTop as
    | {
        role?: string;
        author?: { id?: string; name?: string };
        authorId?: string;
        senderId?: string;
        senderName?: string;
        authorName?: string;
      }
    | undefined;
  const quotedAuthorIdForLookup =
    quotedRawAuthorTop?.author?.id ||
    quotedRawAuthorTop?.authorId ||
    quotedRawAuthorTop?.senderId;
  const quotedAuthorNameForLookup =
    quotedRawAuthorTop?.author?.name ||
    quotedRawAuthorTop?.senderName ||
    quotedRawAuthorTop?.authorName;
  const matchedQuotedAuthorName = useRosterStore((s) => {
    if (!isGroup || !quotedTargetTop || quotedRawAuthorTop?.role === 'user') return undefined;
    const found =
      (quotedAuthorIdForLookup ? s.agents.find((a) => a.id === quotedAuthorIdForLookup) : undefined) ??
      (quotedAuthorNameForLookup ? s.agents.find((a) => a.name === quotedAuthorNameForLookup) : undefined);
    return found?.name;
  });
  const quotedAttachments = useMemo(
    () => (quotedTargetTop ? extractEntryAttachments(quotedTargetTop) : []),
    [quotedTargetTop],
  );

  const resolveGalleryImages = (): LightboxImageItem[] =>
    allImages ?? allImagesRef?.current ?? [];

  const bubbleContentRef = useRef<HTMLDivElement>(null);
  const selectionToolbarRef = useRef<HTMLDivElement>(null);
  const [selectionToolbar, setSelectionToolbar] = useState<{ text: string; anchor: Rect } | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    anchor: Rect;
    align: 'start' | 'end';
    reactionsOnly?: boolean;
    selectedText?: string;
    captionOverride?: { text: string; entryId: string };
  } | null>(null);
  const isContextActive = contextMenu !== null && isContextIdActive;
  const openContextMenu = (
    anchor: Rect,
    align: 'start' | 'end',
    reactionsOnly = false,
    captionOverride?: { text: string; entryId: string },
  ) => {
    const selectedText = captionOverride ? undefined : getSelectionWithin(bubbleContentRef.current)?.text;
    setSelectionToolbar(null);
    if (currentEntryId) setActiveContextEntryId(currentEntryId);
    setContextMenu({ anchor, align, reactionsOnly, selectedText, captionOverride });
  };
  const closeContextMenu = () => {
    setContextMenu(null);
    if (currentEntryId && useUiStore.getState().activeContextEntryId === currentEntryId) {
      setActiveContextEntryId(null);
    }
  };
  useEffect(() => {
    if (contextMenu && currentEntryId && !isContextIdActive) {
      setContextMenu(null);
    }
  }, [isContextIdActive, contextMenu, currentEntryId]);
  useEffect(() => {
    if (!selectionToolbar) return;
    const dismiss = () => setSelectionToolbar(null);
    const onSelectionChange = () => {
      if (!getSelectionWithin(bubbleContentRef.current)) {
        setSelectionToolbar(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectionToolbar(null);
    };
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target;
      if (target instanceof Node && selectionToolbarRef.current?.contains(target)) {
        return;
      }
      setSelectionToolbar(null);
    };
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [selectionToolbar]);
  const userContextBgClass = isContextActive
    ? 'brightness-90 dark:brightness-110 transition-all duration-150'
    : 'transition-colors duration-150';
  const assistantContextBgClass = isContextActive
    ? '!bg-[#E3E4E8] dark:!bg-[#2B2C33] transition-colors duration-150'
    : 'transition-colors duration-150';
  const [mediaMenu, setMediaMenu] = useState<{
    kind: 'image' | 'video';
    targetKey: string;
    x: number;
    y: number;
    name: string;
    src: string;
    path?: string;
    url?: string;
    sourceEntryId?: string;
    onOpen: () => void;
  } | null>(null);
  const mdImgLongPressTargetRef = useRef<{
    targetKey: string;
    src: string;
    name: string;
    onOpen: () => void;
  } | null>(null);
  const mdImgLongPress = useMediaTouchLongPress((x, y) => {
    const t = mdImgLongPressTargetRef.current;
    if (!t) return;
    setMediaMenu({
      kind: 'image',
      targetKey: t.targetKey,
      x,
      y,
      name: t.name,
      src: t.src,
      url: t.src,
      onOpen: t.onOpen,
    });
  });
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState('');
  const [editBusy, setEditBusy] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [confirmDeleteTargetId, setConfirmDeleteTargetId] = useState<string | null>(null);
  const [fullscreenReaderOpen, setFullscreenReaderOpen] = useState(false);
  const [audioNowPlayingAtt, setAudioNowPlayingAtt] = useState<{
    src: string;
    name: string;
    path?: string;
    url?: string;
    mimeType?: string;
    durationMs?: number;
    peaks?: number[];
    transcript?: string;
  } | null>(null);
  const [docPreviewAtt, setDocPreviewAtt] = useState<{
    name: string;
    mimeType?: string;
    path?: string;
    url?: string;
    streamUrl?: string;
  } | null>(null);
  const [transcriptCache, setTranscriptCache] = useState<Record<string, string>>({});
  const [transcriptModal, setTranscriptModal] = useState<{
    open: boolean;
    state: VoiceMemoTranscriptState;
    transcript: string;
    error?: string;
    att?: {
      kind: string;
      path?: string;
      url?: string;
      name: string;
      mimeType?: string;
      transcript?: string;
      durationMs?: number;
      peaks?: number[];
    };
  }>({ open: false, state: 'loading', transcript: '' });
  const [swipeX, setSwipeX] = useState(0);
  const [isSwiping, setIsSwiping] = useState(false);
  const swipeStartRef = useRef<{ x: number; y: number; locked: 'h' | 'v' | null } | null>(null);
  const wheelResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);

  useEffect(() => {
    return () => {
      if (wheelResetTimerRef.current) clearTimeout(wheelResetTimerRef.current);
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
      onPeekSwipeChange?.(0);
    };
  }, [onPeekSwipeChange]);

  const effectiveBotColorInChat =
    hostBotColorFlag !== undefined ? hostBotColorFlag : botColorInChatEnabled;

  // Message, send-message, agent-message, user-attachment
  const deletable = isEntryDeletable(entry);
  const isUser =
    entry.kind === 'user-attachment' ||
    (entry.kind === 'message' && (entry as { role?: string }).role === 'user');

  // Extract text content and attachments (supports legacy Host direct send-message images/files)
  let textContent = '';
  let isStreaming = false;
  const rawEntryForVoiceMemo = entry as {
    voice_memo?: boolean;
    voiceMemo?: boolean;
    message?: { voice_memo?: boolean; voiceMemo?: boolean };
  };
  const isVoiceMemo = Boolean(
    rawEntryForVoiceMemo.voice_memo ??
      rawEntryForVoiceMemo.voiceMemo ??
      rawEntryForVoiceMemo.message?.voice_memo ??
      rawEntryForVoiceMemo.message?.voiceMemo,
  );
  const sourceEntries = useMemo(
    () => (mergedEntries && mergedEntries.length > 1 ? mergedEntries : [entry]),
    [entry, mergedEntries],
  );
  const attachments: ExtractedAttachment[] = useMemo(
    () => sourceEntries.flatMap((se) => extractMediaEntryAttachmentsWithCaptions(se)),
    [sourceEntries],
  );
  const isMediaCaptionedEntry = useMemo(
    () => sourceEntries.length > 1 || isCaptionedMediaSendMessage(entry, attachments),
    [sourceEntries, entry, attachments],
  );

  if (entry.kind === 'user-attachment') {
    // Text stays empty for standalone user-attachment tiles
  } else if (entry.kind === 'send-message') {
    const sm = entry as {
      streaming?: boolean;
      richText?: unknown;
      message?: {
        type?: string;
        content?: string;
        text?: string;
        caption?: string;
        richText?: unknown;
      };
    };
    isStreaming = Boolean(sm.streaming);
    textContent =
      sm.message?.content ??
      sm.message?.text ??
      sm.message?.caption ??
      extractProseMirrorText(sm.message?.richText ?? sm.richText) ??
      '';
    if (!textContent.trim()) {
      textContent = resolveLegacyAttachmentFallbackText(entry, attachments);
    }
  } else {
    const msg = entry as {
      content?: string;
      richText?: unknown;
      isStreaming?: boolean;
    };
    isStreaming = Boolean(msg.isStreaming);
    textContent = msg.content || extractProseMirrorText(msg.richText);
  }
  const displayUserText = isUser ? stripScreenContextPrefix(textContent) : textContent;
  if (isUser && displayUserText !== textContent) {
    textContent = displayUserText;
  }

  const replyToId = replyToIdTop;
  const quotedTarget = quotedTargetTop;
  const quotedFirstAtt = quotedAttachments[0];
  const rawQuotedText = quotedTarget
    ? ((quotedTarget as { content?: string }).content ??
      (quotedTarget as { message?: { content?: string; caption?: string } }).message?.content ??
      (quotedTarget as { message?: { caption?: string } }).message?.caption ??
      '')
    : '';
  const cleanedQuotedText = stripMarkdownForPreview(rawQuotedText);
  const quotedDisplayText = cleanedQuotedText
    ? cleanedQuotedText
    : quotedFirstAtt
      ? quotedFirstAtt.name ||
        (quotedFirstAtt.kind === 'image'
          ? bi('图片', 'Image', lang)
          : quotedFirstAtt.kind === 'video'
            ? bi('视频', 'Video', lang)
            : quotedFirstAtt.kind === 'audio'
              ? bi('语音消息', 'Voice message', lang)
              : bi('文件', 'File', lang))
      : bi('引用了更早的消息', 'Quoted earlier message', lang);
  const quotedThumbSrc = (() => {
    if (quotedFirstAtt?.kind !== 'image') return undefined;
    if (quotedFirstAtt.url && /^(?:data:|blob:)/i.test(quotedFirstAtt.url)) {
      return quotedFirstAtt.url;
    }
    if (quotedFirstAtt.path) {
      const cached = resolvedImageCache.get(`${accountScope}::${agentId}:${quotedFirstAtt.path}`);
      if (cached) return cached;
      const desktopUrl = api.transport.assetUrl(
        `/local/attachments/stream?agentId=${encodeURIComponent(agentId)}&path=${encodeURIComponent(quotedFirstAtt.path)}`,
      );
      if (desktopUrl.startsWith('rokbot-host://')) {
        return appendThumbnailWidthParam(desktopUrl, 64);
      }
    }
    return undefined;
  })();
  const quotedMediaKind =
    quotedFirstAtt?.kind === 'image'
      ? 'image'
      : !cleanedQuotedText && quotedFirstAtt
        ? quotedFirstAtt.kind
        : undefined;
  const quotedRole = quotedRawAuthorTop?.role;
  const quotedAuthorLabel = !quotedTarget
    ? undefined
    : isGroup
      ? quotedRole === 'user'
        ? bi('你', 'You', lang)
        : matchedQuotedAuthorName || quotedAuthorNameForLookup || undefined
      : !isUser && quotedRole === 'user' && Boolean(cleanedQuotedText)
        ? bi('你', 'You', lang)
        : undefined;

  const rawAuthor = entry as {
    author?: { id?: string; name?: string };
    authorId?: string;
    senderId?: string;
    senderName?: string;
    authorName?: string;
  };
  const authorId = rawAuthor.author?.id || rawAuthor.authorId || rawAuthor.senderId;
  const senderLabel =
    matchedAuthor?.name ||
    rawAuthor.author?.name ||
    rawAuthor.senderName ||
    rawAuthor.authorName;
  const showGroupSpeakerName = isGroup && !isUser && !groupedWithPrev && Boolean(senderLabel);
  void showAuthorHeader;

  // Resolve Bot color for Group Chat per-author hue & botColorInChat accent
  const speakerColorId = matchedAuthor?.id ?? authorId ?? senderLabel ?? agentId;
  const speakerRawColor = isGroup
    ? (matchedAuthor as { avatarColor?: string } | undefined)?.avatarColor
    : currentAgentColorHex;
  const botColorHex = !isUser ? resolveAvatarColorHex(speakerRawColor, speakerColorId) : undefined;
  const isEdited = Boolean((entry as { editedAtMs?: number }).editedAtMs);
  const previewUrls = useMemo(
    () => (!isStreaming ? extractPreviewableUrls(textContent, 3) : []),
    [isStreaming, textContent],
  );
  const loneLinkMsg = !editing && previewUrls.length > 0 && isLoneLinksMessage(textContent, previewUrls);
  const entryCanvasMeta = (entry as { canvas?: unknown }).canvas;
  const canvasTargets = useMemo(
    () =>
      !isStreaming && !editing
        ? extractCanvasTargets(textContent, attachments, entryCanvasMeta)
        : [],
    [isStreaming, editing, textContent, attachments, entryCanvasMeta],
  );

  const handleReplyCode = useCallback(
    (code: string, codeLang?: string) => {
      if (!entry.id) return;
      const fence = codeLang ? `\`\`\`${codeLang}` : '```';
      setQuote(agentId, {
        entryId: entry.id,
        excerpt: `${fence}\n${code.slice(0, 140)}\n\`\`\``,
        authorName: senderLabel,
      });
    },
    [agentId, entry.id, senderLabel, setQuote],
  );

  const handleCopy = async (explicitSelection?: string) => {
    const selected = explicitSelection?.trim() || getSelectionWithin(bubbleContentRef.current)?.text;
    const textToCopy = selected || contextMenu?.captionOverride?.text || textContent;
    setSelectionToolbar(null);
    try {
      await copyTextToClipboard(textToCopy);
      pushToast(bi('已复制', 'Copied', lang), 'success');
    } catch {
      pushToast(bi('复制失败', 'Copy failed', lang), 'danger');
    }
  };

  const handleQuote = (explicitSelection?: string, targetEntryId?: string) => {
    const resolvedEntryId = targetEntryId || contextMenu?.captionOverride?.entryId || entry.id;
    if (!resolvedEntryId) return;
    const selected = explicitSelection?.trim() || getSelectionWithin(bubbleContentRef.current)?.text;
    const baseText = contextMenu?.captionOverride?.text || textContent;
    const excerpt = selected
      ? formatSelectionQuoteExcerpt(selected)
      : stripMarkdownForPreview(baseText).slice(0, 140) ||
        attachments[0]?.name ||
        bi('引用消息', 'Quoted message', lang);
    setQuote(agentId, {
      entryId: resolvedEntryId,
      excerpt,
      authorName: senderLabel,
    });
    if (selected) {
      clearWindowSelection();
    }
    setSelectionToolbar(null);
  };

  const handleBubbleMouseUp = () => {
    if (multiSelectMode || editing || isContextActive || !entry.id || !deletable) {
      setSelectionToolbar(null);
      return;
    }
    const match = getSelectionWithin(bubbleContentRef.current);
    if (match) {
      setSelectionToolbar({ text: match.text, anchor: match.rect });
    } else {
      setSelectionToolbar(null);
    }
  };

  const handleReadAloud = async () => {
    if (!textContent.trim()) return;
    try {
      await useTtsStore.getState().startReadAloud(agentId, entry.id || 'msg', textContent);
    } catch {
      pushToast(bi('语音合成不可用', 'TTS unavailable', lang), 'warning');
    }
  };

  const handleDownloadFile = async (att: { path?: string; url?: string; name: string; mimeType?: string }) => {
    try {
      const streamBase = buildAttachmentStreamUrl(agentId, att);
      if (streamBase) {
        try {
          const dlUrl = streamBase.includes('/local/attachments/stream')
            ? `${streamBase}&download=1`
            : streamBase;
          const resp = await fetch(dlUrl, { credentials: 'include' });
          if (resp.ok) {
            const bytes = new Uint8Array(await resp.arrayBuffer());
            const ct = resp.headers.get('content-type') || att.mimeType;
            await api.transport.saveFile(att.name, bytes, ct);
            return;
          }
        } catch {
          // fall through to chunked RPC assembly
        }
      }
      if (att.path) {
        const CHUNK_READ = 4 * 1024 * 1024;
        const parts: Uint8Array[] = [];
        let offset = 0;
        let totalSize = Infinity;
        let resolvedMime = att.mimeType;
        while (offset < totalSize) {
          const chunk = await api.readAttachmentChunk(agentId, att.path, offset, CHUNK_READ);
          if (chunk.mime) resolvedMime = chunk.mime;
          totalSize = chunk.totalSize;
          const bin = atob(chunk.bytesBase64);
          const arr = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
          parts.push(arr);
          if (arr.length === 0) break;
          offset += arr.length;
        }
        const totalBytes = parts.reduce((acc, p) => acc + p.length, 0);
        const merged = new Uint8Array(totalBytes);
        let cursor = 0;
        for (const p of parts) {
          merged.set(p, cursor);
          cursor += p.length;
        }
        await api.transport.saveFile(att.name, merged, resolvedMime);
      } else if (att.url) {
        const resolved = api.transport.assetUrl(att.url).trim();
        const hasControlChars = /[\u0000-\u001f\u007f]/.test(resolved);
        const isSafeRelative =
          !hasControlChars &&
          resolved.startsWith('/') &&
          !resolved.startsWith('//') &&
          !resolved.startsWith('/\\');
        let safeDownloadUrl: string | null = isSafeRelative ? resolved : null;
        if (!safeDownloadUrl && resolved && !hasControlChars) {
          try {
            const parsed = new URL(resolved);
            const proto = parsed.protocol.toLowerCase();
            if (proto === 'http:' || proto === 'https:' || proto === 'blob:' || proto === 'rokbot-host:') {
              safeDownloadUrl = parsed.toString();
            }
          } catch {
            safeDownloadUrl = null;
          }
        }
        if (!safeDownloadUrl) {
          pushToast(bi('无效的下载链接', 'Invalid download URL', lang), 'warning');
          return;
        }
        window.open(safeDownloadUrl, '_blank', 'noopener,noreferrer');
      }
    } catch {
      pushToast(bi('下载失败', 'Download failed', lang), 'danger');
    }
  };

  const fetchVoiceMemoTranscript = async (
    att: (typeof attachments)[number],
  ): Promise<VoiceMemoTranscriptResult> => {
    const cacheKey = att.path || att.url || att.name;
    const preloaded = att.transcript?.trim() || transcriptCache[cacheKey];
    if (typeof preloaded === 'string' && preloaded.length > 0) {
      return { state: 'ready', transcript: preloaded };
    }

    const streamUrl = buildAttachmentStreamUrl(agentId, att);
    if (!streamUrl && !att.path) {
      return { state: 'gone' };
    }

    try {
      let bytes: Uint8Array | null = null;
      let resolvedMime = att.mimeType || 'audio/webm';

      if (streamUrl) {
        try {
          const resp = await fetch(streamUrl, { credentials: 'include' });
          if (resp.status === 404 || resp.status === 410) {
            if (!att.path) {
              return { state: 'gone' };
            }
          } else if (resp.ok) {
            bytes = new Uint8Array(await resp.arrayBuffer());
            resolvedMime = resp.headers.get('content-type') || resolvedMime;
          } else if (!att.path) {
            throw new Error(`HTTP ${resp.status}`);
          }
        } catch (err) {
          if (!att.path) throw err;
        }
      }

      if (!bytes && att.path) {
        const CHUNK_READ = 4 * 1024 * 1024;
        const parts: Uint8Array[] = [];
        let offset = 0;
        let totalSize = Infinity;
        while (offset < totalSize) {
          const chunk = await api.readAttachmentChunk(agentId, att.path, offset, CHUNK_READ);
          if (chunk.mime) resolvedMime = chunk.mime;
          totalSize = chunk.totalSize;
          const bin = atob(chunk.bytesBase64);
          const arr = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
          parts.push(arr);
          if (arr.length === 0) break;
          offset += arr.length;
        }
        const totalBytes = parts.reduce((acc, p) => acc + p.length, 0);
        bytes = new Uint8Array(totalBytes);
        let cursor = 0;
        for (const p of parts) {
          bytes.set(p, cursor);
          cursor += p.length;
        }
      }

      if (!bytes || bytes.length === 0) {
        return { state: 'gone' };
      }

      const b64 = uint8ArrayToBase64(bytes);
      const res = await api.transcribeAudio(b64, resolvedMime);
      const text = (res.text ?? '').trim();
      if (text) {
        setTranscriptCache((prev) => ({ ...prev, [cacheKey]: text }));
        return { state: 'ready', transcript: text };
      }
      return {
        state: 'failed',
        error: bi('未能识别出语音内容', 'No speech detected in audio', lang),
      };
    } catch (err) {
      const status = (err as { status?: number })?.status;
      const msg = err instanceof Error ? err.message : '';
      if (status === 404 || status === 410 || /\b(404|410|ENOENT|not found|gone)\b/i.test(msg)) {
        return { state: 'gone' };
      }
      return { state: 'failed', error: msg || undefined };
    }
  };

  const loadVoiceMemoTranscript = async (att: (typeof attachments)[number]) => {
    const cacheKey = att.path || att.url || att.name;
    const preloaded = att.transcript ?? transcriptCache[cacheKey];
    if (typeof preloaded === 'string' && preloaded.length > 0) {
      setTranscriptModal({ open: true, state: 'ready', transcript: preloaded, att });
      return;
    }

    setTranscriptModal({ open: true, state: 'loading', transcript: '', att });
    const result = await fetchVoiceMemoTranscript(att);
    if (result.state === 'ready') {
      setTranscriptModal({ open: true, state: 'ready', transcript: result.transcript, att });
    } else if (result.state === 'gone') {
      setTranscriptModal({ open: true, state: 'gone', transcript: '', att });
    } else {
      setTranscriptModal({
        open: true,
        state: 'failed',
        transcript: '',
        error: result.error,
        att,
      });
    }
  };

  const openMenuFromButton = (e: React.MouseEvent<HTMLElement>, reactionsOnly = false) => {
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    openContextMenu(
      { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height },
      isUser ? 'end' : 'start',
      reactionsOnly,
    );
  };

  const reactionPills = useMemo(() => {
    if (sourceEntries.length <= 1) return getReactionPills(entry, activeUserId);
    const mergedReactions = mergeReactionsAcrossEntries(sourceEntries);
    return getReactionPills({ ...entry, reactions: mergedReactions }, activeUserId);
  }, [activeUserId, entry, sourceEntries]);
  const canReact = Boolean(entry.id);
  const handleReact = (emoji: string) => {
    const targetId = contextMenu?.captionOverride?.entryId || entry.id;
    if (targetId) void toggleReaction(agentId, targetId, emoji);
  };

  // Retry: resend this user prompt, or (for Bot replies) the user prompt that preceded it.
  // Computed lazily ONLY when the context menu is open so normal scrolling does zero O(N) scans.
  const retryPrompt =
    contextMenu !== null && isUser
      ? textContent.trim()
      : contextMenu !== null
        ? (() => {
            const list = allEntries ?? useChatStore.getState().entriesByAgent[agentId] ?? [];
            const idx = entry.id ? list.findIndex((e) => e.id === entry.id) : -1;
            for (let i = idx - 1; i >= 0; i -= 1) {
              const cand = list[i]!;
              const ck = cand.kind as string;
              const role = (cand as { role?: string }).role;
              if (ck === 'user-attachment' || (ck === 'message' && role === 'user')) {
                const c = cand as { content?: string; text?: string };
                const t = (c.content ?? c.text ?? '').trim();
                if (t) return t;
              }
            }
            return '';
          })()
        : '';

  const canEdit = isUser && entry.kind === 'message' && Boolean(entry.id);
  const canRegenerate = !isUser && Boolean(entry.id);
  const canBranch = Boolean(entry.id);

  const handleSaveEdit = async (rerun: boolean) => {
    const next = editDraft.trim();
    if (!entry.id || !next || editBusy) return;
    setEditBusy(true);
    try {
      await editMessage(agentId, entry.id, next, rerun);
      setEditing(false);
    } finally {
      setEditBusy(false);
    }
  };

  // Harmonized grouped action menu order:
  // Group 1: Quote / Copy / Edit / Regenerate / Branch
  // Group 2: Read aloud / Open full screen
  // Group 3: Mark as unread / Select / Retry
  // Group 4: Delete
  const menuActions: MessagePopoverAction[] = contextMenu === null ? [] : (() => {
    const activeCaptionOverride = contextMenu?.captionOverride;
    const activeSelectedText = contextMenu?.selectedText;
    const effectiveTargetEntryId = activeCaptionOverride?.entryId || entry.id;
    const group1: MessagePopoverAction[] = [
      ...(deletable
        ? [
            {
              id: 'quote',
              label: activeSelectedText
                ? bi('引用选中内容', 'Quote selection', lang)
                : bi('引用', 'Quote', lang),
              icon: <Reply className="w-4 h-4" />,
              onSelect: () => handleQuote(activeSelectedText, effectiveTargetEntryId),
            },
          ]
        : []),
      {
        id: 'copy',
        label: activeSelectedText
          ? bi('复制选中内容', 'Copy selection', lang)
          : bi('复制', 'Copy', lang),
        icon: <Copy className="w-4 h-4" />,
        onSelect: () => void handleCopy(activeSelectedText ?? activeCaptionOverride?.text),
      },
      ...(canEdit && !activeCaptionOverride
        ? [
            {
              id: 'edit',
              label: bi('编辑', 'Edit', lang),
              icon: <Pencil className="w-4 h-4" />,
              onSelect: () => {
                setEditDraft(textContent);
                setEditing(true);
              },
            },
          ]
        : []),
      ...(canRegenerate
        ? [
            {
              id: 'regenerate',
              label: bi('重新生成', 'Regenerate', lang),
              icon: <RefreshCw className="w-4 h-4" />,
              onSelect: () => void regenerateMessage(agentId, entry.id!),
            },
          ]
        : []),
      ...(canBranch
        ? [
            {
              id: 'branch',
              label: bi('从此分支', 'Branch from here', lang),
              icon: <GitBranch className="w-4 h-4" />,
              onSelect: () => void branchConversation(agentId, entry.id!),
            },
          ]
        : []),
    ];

    const group2: MessagePopoverAction[] = textContent.trim()
      ? [
          {
            id: 'speak',
            label: bi('朗读', 'Read aloud', lang),
            icon: <Volume2 className="w-4 h-4" />,
            dividerBefore: group1.length > 0,
            onSelect: () => void handleReadAloud(),
          },
          {
            id: 'fullscreen',
            label: bi('全屏阅读', 'Open full screen', lang),
            icon: <Maximize2 className="w-4 h-4" />,
            onSelect: () => setFullscreenReaderOpen(true),
          },
        ]
      : [];

    const group3Raw: MessagePopoverAction[] = [
      ...(entry.id
        ? [
            {
              id: 'mark-unread',
              label: bi('标为未读', 'Mark as unread', lang),
              icon: <MailCheck className="w-4 h-4" />,
              onSelect: () => markAsUnreadFromEntry(agentId, entry.id!),
            },
          ]
        : []),
      ...(deletable && entry.id
        ? [
            {
              id: 'select',
              label: bi('多选', 'Select', lang),
              icon: <SquareCheck className="w-4 h-4" />,
              onSelect: () => enterMultiSelect(entry.id!),
            },
          ]
        : []),
      ...(retryPrompt && isUser
        ? [
            {
              id: 'retry',
              label: bi('重试', 'Retry', lang),
              icon: <RotateCcw className="w-4 h-4" />,
              onSelect: () => void retryMessage(agentId, retryPrompt),
            },
          ]
        : []),
    ];
    const pluginMessageActions: MessagePopoverAction[] = textContent.trim()
      ? [
          ...(pluginRuntime?.slots?.['chat.message.actions'] ?? [])
            .filter((item) => Boolean(item.actionId))
            .map((item, idx) => ({
              id: `plugin-msg-${item.pluginId}-${item.slotDefId}`,
              label: bi(item.title?.zh || item.title?.en || item.pluginId, item.title?.en || item.title?.zh || item.pluginId, lang),
              icon: <Monitor className="w-4 h-4" />,
              dividerBefore: idx === 0 && group1.length + group2.length > 0,
              onSelect: () => {
                void api
                  .executePluginAction(item.pluginId, {
                    actionId: item.actionId,
                    slotId: item.slotDefId,
                    agentId,
                    payload: { text: textContent, ...(entry.id ? { entryId: entry.id } : {}) },
                  })
                  .then((res) => {
                    if (res.openWorkbenchTab) {
                      useUiStore.getState().openWorkbenchTab(res.openWorkbenchTab.tabId, {
                        ...(res.openWorkbenchTab.machineId ? { machineId: res.openWorkbenchTab.machineId } : {}),
                        ...(res.openWorkbenchTab.conversationId
                          ? { conversationId: res.openWorkbenchTab.conversationId }
                          : {}),
                        ...(res.openWorkbenchTab.prompt ? { prompt: res.openWorkbenchTab.prompt } : {}),
                        ...(res.openWorkbenchTab.handoffId ? { handoffId: res.openWorkbenchTab.handoffId } : {}),
                      });
                    }
                    if (res.toast) {
                      pushToast(bi(res.toast.zh || res.toast.en, res.toast.en || res.toast.zh, lang), 'success');
                    }
                  })
                  .catch((err) => {
                    pushToast(err instanceof Error ? err.message : bi('插件操作失败', 'Plugin action failed', lang), 'danger');
                  });
              },
            })),
          {
            id: 'mcp-copy-handoff',
            label: bi('复制跨工具交接 (MCP)', 'Copy MCP Handoff', lang),
            icon: <Share2 className="w-4 h-4" />,
            dividerBefore:
              (pluginRuntime?.slots?.['chat.message.actions'] ?? []).filter((item) => Boolean(item.actionId)).length === 0 &&
              group1.length + group2.length > 0,
            onSelect: () => {
              void api
                .createMcpHandoff({
                  agentId,
                  entryId: entry.id || undefined,
                  text: textContent,
                  targetTool: 'external',
                })
                .then(async (res) => {
                  const textToCopy = res.handoff.mcpPrompt || res.handoff.prompt;
                  let copiedOk = false;
                  try {
                    await copyTextToClipboard(textToCopy);
                    copiedOk = true;
                  } catch {
                    copiedOk = false;
                  }
                  if (copiedOk) {
                    pushToast(
                      bi(
                        `已复制交接指令 (${res.handoff.id})，可粘贴到 Antigravity / Cursor / Claude Code / Codex`,
                        `Copied MCP handoff (${res.handoff.id}) for Antigravity / Cursor / Claude Code / Codex`,
                        lang,
                      ),
                      'success',
                    );
                  } else {
                    pushToast(
                      bi(
                        `已生成交接指令 (${res.handoff.id})，但复制失败，请手动复制`,
                        `MCP handoff (${res.handoff.id}) created, but copy failed`,
                        lang,
                      ),
                      'warning',
                    );
                  }
                })
                .catch((err) => {
                  pushToast(err instanceof Error ? err.message : bi('生成交接单失败', 'Failed to create handoff', lang), 'danger');
                });
            },
          },
        ]
      : [];

    const group3 = group3Raw.map((a, idx) =>
      idx === 0 && (group1.length > 0 || group2.length > 0 || pluginMessageActions.length > 0)
        ? { ...a, dividerBefore: true }
        : a,
    );

    const group4: MessagePopoverAction[] =
      deletable && entry.id
        ? [
            {
              id: 'delete',
              label: bi('删除', 'Delete', lang),
              icon: <Trash2 className="w-4 h-4" />,
              danger: true,
              dividerBefore: group1.length + group2.length + pluginMessageActions.length + group3.length > 0,
              onSelect: () => {
                setConfirmDeleteTargetId(effectiveTargetEntryId || entry.id!);
                setConfirmDeleteOpen(true);
              },
            },
          ]
        : [];

    return [...group1, ...group2, ...pluginMessageActions, ...group3, ...group4];
  })();

  const imageAtts = useMemo(() => attachments.filter((a) => a.kind === 'image'), [attachments]);
  const otherAtts = useMemo(() => attachments.filter((a) => a.kind !== 'image'), [attachments]);
  const videoAtts = useMemo(() => otherAtts.filter((a) => a.kind === 'video'), [otherAtts]);
  const nonVideoOtherAtts = useMemo(() => otherAtts.filter((a) => a.kind !== 'video'), [otherAtts]);
  const hasUserTextBubble = Boolean(editing || textContent.trim());
  const parsedCanvasFeedback = useMemo(
    () => (isUser && !editing && textContent ? parseCanvasFeedbackPrompt(textContent) : null),
    [isUser, editing, textContent],
  );
  const parsedInboundWebhook = useMemo(
    () =>
      isUser && !editing && !parsedCanvasFeedback && textContent
        ? parseInboundWebhookPayload(textContent)
        : null,
    [isUser, editing, parsedCanvasFeedback, textContent],
  );

  const rawInterBot = entry as { fromAgent?: unknown; toAgent?: unknown };
  const fromRef = resolvePeerRef(rawInterBot.fromAgent);
  const toRef = resolvePeerRef(rawInterBot.toAgent);
  const interBotAttr = fromRef
    ? { direction: 'from' as const, peer: fromRef }
    : toRef
      ? { direction: 'to' as const, peer: toRef }
      : null;
  const interBotPeerId =
    interBotPeerAgent?.id ?? interBotAttr?.peer.id ?? interBotAttr?.peer.name ?? '';
  const interBotPeerName =
    interBotPeerAgent?.name ?? interBotAttr?.peer.name ?? interBotAttr?.peer.id ?? '';

  // Sand gO bubble corners (18px outer / 6px tucked inner)
  const bubbleCornersClass = isUser
    ? groupedWithPrev && groupedWithNext
      ? 'rounded-[18px] rounded-tr-[6px] rounded-br-[6px]'
      : !groupedWithPrev && groupedWithNext
        ? 'rounded-[18px] rounded-br-[6px]'
        : groupedWithPrev && !groupedWithNext
          ? 'rounded-[18px] rounded-tr-[6px]'
          : 'rounded-[18px]'
    : groupedWithPrev && groupedWithNext
      ? 'rounded-[18px] rounded-tl-[6px] rounded-bl-[6px]'
      : !groupedWithPrev && groupedWithNext
        ? 'rounded-[18px] rounded-bl-[6px]'
        : groupedWithPrev && !groupedWithNext
          ? 'rounded-[18px] rounded-tl-[6px]'
          : 'rounded-[18px]';

  // Enable live streaming table & standalone image segmentation so tables and images render outside text bubbles.
  const markdownSegments = useMemo(
    () =>
      !isUser && !editing && textContent && !loneLinkMsg
        ? splitMarkdownBubbleSegments(textContent)
        : null,
    [isUser, editing, textContent, loneLinkMsg],
  );

  const isVoiceMemoOnlyAssistant =
    !isUser && isVoiceMemo && nonVideoOtherAtts.length > 0;
  const hasAssistantTextBubble = Boolean(
    editing ||
      (!isMediaCaptionedEntry &&
        !loneLinkMsg &&
        !isVoiceMemoOnlyAssistant &&
        textContent.trim() &&
        (!markdownSegments ||
          markdownSegments.length === 0 ||
          markdownSegments.some((s) => s.type !== 'image'))),
  );
  const hasAnyTextBubble = isUser ? hasUserTextBubble : hasAssistantTextBubble;
  const hasAnyMediaBlock = Boolean(
    imageAtts.length > 0 ||
      videoAtts.length > 0 ||
      (!isUser && markdownSegments?.some((s) => s.type === 'image')),
  );
  const showSeparateTextHoverToolbar = hasAnyTextBubble && hasAnyMediaBlock;

  const isInsideHorizScroll = (target: EventTarget | null): boolean => {
    if (!(target instanceof HTMLElement)) return false;
    return Boolean(target.closest('.rok-table-wrap, pre, input, textarea, select'));
  };

  const isInsideMediaTarget = (target: EventTarget | null): boolean => {
    if (!(target instanceof HTMLElement)) return false;
    return Boolean(target.closest('[data-media-interactive="true"]'));
  };

  const clearLongPress = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const handleRowPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (
      multiSelectMode ||
      editing ||
      e.button !== 0 ||
      isInsideHorizScroll(e.target) ||
      isInsideMediaTarget(e.target)
    ) {
      swipeStartRef.current = null;
      return;
    }
    // Only enable horizontal swipe-to-peek / swipe-to-quote on touch devices so desktop text selection never shifts the transcript.
    if (e.pointerType !== 'touch') {
      swipeStartRef.current = null;
      return;
    }
    swipeStartRef.current = { x: e.clientX, y: e.clientY, locked: null };
    const cx = e.clientX;
    const cy = e.clientY;
    const capEl =
      e.target instanceof HTMLElement
        ? (e.target.closest('[data-caption-entry-id]') as HTMLElement | null)
        : null;
    const captionOverride =
      capEl?.dataset.captionText && capEl.dataset.captionEntryId
        ? { text: capEl.dataset.captionText, entryId: capEl.dataset.captionEntryId }
        : undefined;
    clearLongPress();
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null;
      swipeStartRef.current = null;
      openContextMenu(pointAnchor(cx, cy), isUser ? 'end' : 'start', false, captionOverride);
    }, 320);
  };

  const handleRowPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = swipeStartRef.current;
    if (!start || e.pointerType !== 'touch') return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
      clearLongPress();
    }
    if (!start.locked) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      start.locked = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'h' : 'v';
    }
    if (start.locked !== 'h') return;
    setIsSwiping(true);
    if (dx < 0) {
      const peek = computeDampedLeftPeek(-dx);
      setSwipeX(-peek);
      onPeekSwipeChange?.(peek);
    } else if (deletable) {
      onPeekSwipeChange?.(0);
      setSwipeX(Math.min(54, dx * 0.72));
    }
  };

  const handleRowPointerEnd = (e?: React.PointerEvent<HTMLDivElement>) => {
    clearLongPress();
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start || start.locked !== 'h') {
      setIsSwiping(false);
      // Touch / mobile double-tap ❤️ quick react (skip on media tiles so taps don't collide)
      if (
        e &&
        !multiSelectMode &&
        !editing &&
        canReact &&
        !isInsideMediaTarget(e.target) &&
        (e.pointerType === 'touch' || (typeof window !== 'undefined' && window.innerWidth < 768))
      ) {
        const now = Date.now();
        const prev = lastTapRef.current;
        if (
          prev &&
          now - prev.time < 280 &&
          Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 32
        ) {
          lastTapRef.current = null;
          void handleReact('❤️');
        } else {
          lastTapRef.current = { time: now, x: e.clientX, y: e.clientY };
        }
      }
      return;
    }
    if (swipeX >= 34 && deletable) {
      handleQuote();
    }
    setIsSwiping(false);
    setSwipeX(0);
    onPeekSwipeChange?.(0);
  };

  const handleRowWheel = (_e: React.WheelEvent<HTMLDivElement>) => {
    // Desktop trackpad horizontal wheel drift must never shift the transcript left or clip bubbles.
    return;
  };

  const renderBelowMediaCaption = (
    caption: string,
    opts?: { sourceEntryId?: string; testId?: string; align?: 'start' | 'end' },
  ) => {
    const trimmed = caption.trim();
    if (!trimmed) return null;
    const capEntryId = opts?.sourceEntryId || entry.id || '';
    const align = opts?.align ?? (isUser ? 'end' : 'start');
    return (
      <div
        data-testid={opts?.testId ?? 'media-caption-below'}
        data-caption-entry-id={capEntryId}
        data-caption-text={trimmed}
        onContextMenu={(e) => {
          if (multiSelectMode) return;
          e.preventDefault();
          e.stopPropagation();
          openContextMenu(
            pointAnchor(e.clientX, e.clientY),
            align,
            false,
            { text: trimmed, entryId: capEntryId },
          );
        }}
        onMouseUp={(e) => {
          if (multiSelectMode || editing || isContextActive || !capEntryId || !deletable) return;
          const match = getSelectionWithin(e.currentTarget);
          if (match) {
            setSelectionToolbar({ text: match.text, anchor: match.rect });
          }
        }}
        className={`mt-1.5 max-w-[min(340px,100%)] rounded-[12px] px-3 py-1.5 bg-[var(--sand-transcript-bubble-agent-fill,var(--rok-assistant-bubble))]/80 text-[13px] leading-[1.45] text-[var(--rok-text-secondary)] [&_.rok-prose]:text-[13px] [&_.rok-prose]:leading-[1.45] break-words select-text cursor-text ${
          align === 'end' ? 'text-right' : 'text-left'
        }`}
      >
        <MarkdownContent content={trimmed} highlightQuery={highlightQuery} />
      </div>
    );
  };

  const renderImagesBlock = (spacingClass: string) => {
    if (imageAtts.length === 0) return null;
    const pairCaptionInfo = (() => {
      if (imageAtts.length !== 2) return null;
      const c0 = imageAtts[0]?.caption?.trim() || '';
      const c1 = imageAtts[1]?.caption?.trim() || '';
      if (!c0 && !c1) return null;
      if (c0 && !c1) return { text: c0, sourceEntryId: imageAtts[0]?.sourceEntryId };
      if (!c0 && c1) return { text: c1, sourceEntryId: imageAtts[1]?.sourceEntryId };
      if (c0 === c1) return { text: c0, sourceEntryId: imageAtts[0]?.sourceEntryId };
      return { text: `1 · ${c0}\n2 · ${c1}`, sourceEntryId: imageAtts[0]?.sourceEntryId };
    })();

    return (
      <>
        <div
          data-testid={isUser ? 'user-images-block' : 'after-bubble-images'}
          className={
            imageAtts.length >= 3
              ? spacingClass
              : `grid gap-1.5 w-full max-w-full ${
                  imageAtts.length === 1
                    ? isUser
                      ? 'grid-cols-1 justify-items-end'
                      : 'grid-cols-1 justify-items-start'
                    : 'grid-cols-2 items-start'
                } ${spacingClass}`
          }
        >
          {imageAtts.length >= 3 ? (
            <ImageFanPile
              agentId={agentId}
              images={imageAtts}
              activeMenuIndex={
                mediaMenu?.targetKey.startsWith('fan-')
                  ? Number(mediaMenu.targetKey.slice(4))
                  : null
              }
              renderActiveCaption={(img) =>
                img.caption
                  ? renderBelowMediaCaption(img.caption, {
                      sourceEntryId: img.sourceEntryId,
                      testId: 'image-fan-active-caption',
                    })
                  : null
              }
              onOpenIndex={(index, resolvedUrls) => {
                const items: LightboxImageItem[] = imageAtts.map((img, i) => ({
                  id: `${img.sourceEntryId ?? entry.id ?? 'img'}-${i}`,
                  src: resolvedUrls[i] || (img.url ? api.transport.assetUrl(img.url) : ''),
                  name: img.name,
                  path: img.path,
                  agentId,
                  ...(img.caption ? { caption: img.caption } : {}),
                }));
                openLightbox(items, index);
              }}
              onMediaContextMenu={(pos, index, resolvedUrl) => {
                const img = imageAtts[index];
                if (!img) return;
                const items: LightboxImageItem[] = imageAtts.map((x, i) => ({
                  id: `${x.sourceEntryId ?? entry.id ?? 'img'}-${i}`,
                  src: (i === index ? resolvedUrl : '') || (x.url ? api.transport.assetUrl(x.url) : ''),
                  name: x.name,
                  path: x.path,
                  agentId,
                  ...(x.caption ? { caption: x.caption } : {}),
                }));
                setMediaMenu({
                  kind: 'image',
                  targetKey: `fan-${index}`,
                  x: pos.clientX,
                  y: pos.clientY,
                  name: img.name,
                  src: resolvedUrl || (img.url ? api.transport.assetUrl(img.url) : ''),
                  path: img.path,
                  url: img.url,
                  sourceEntryId: img.sourceEntryId ?? entry.id,
                  onOpen: () => openLightbox(items, index),
                });
              }}
            />
          ) : (
            imageAtts.map((img, i) => (
              <AttachmentImage
                key={`${img.path ?? img.url ?? img.name}-${i}`}
                agentId={agentId}
                path={img.path}
                src={img.url}
                name={img.name}
                width={img.width}
                height={img.height}
                isMenuActive={mediaMenu?.targetKey === `img-${i}`}
                onClick={(resolvedSrc) => {
                  const gallery = resolveGalleryImages();
                  const idx = gallery.findIndex(
                    (x) => (img.path && x.path === img.path) || x.name === img.name,
                  );
                  const items =
                    gallery.length > 0
                      ? gallery.map((x, j) =>
                          j === idx && resolvedSrc
                            ? { ...x, src: resolvedSrc, agentId, ...(img.caption ? { caption: img.caption } : {}) }
                            : { ...x, agentId },
                        )
                      : [
                          {
                            id: String(i),
                            src: resolvedSrc,
                            name: img.name,
                            path: img.path,
                            agentId,
                            ...(img.caption ? { caption: img.caption } : {}),
                          },
                        ];
                  openLightbox(items, Math.max(0, idx));
                }}
                onContextMenu={(pos, resolvedSrc) => {
                  const gallery = resolveGalleryImages();
                  const idx = gallery.findIndex(
                    (x) => (img.path && x.path === img.path) || x.name === img.name,
                  );
                  const items =
                    gallery.length > 0
                      ? gallery.map((x, j) =>
                          j === idx && resolvedSrc
                            ? { ...x, src: resolvedSrc, agentId, ...(img.caption ? { caption: img.caption } : {}) }
                            : { ...x, agentId },
                        )
                      : [
                          {
                            id: String(i),
                            src: resolvedSrc,
                            name: img.name,
                            path: img.path,
                            agentId,
                            ...(img.caption ? { caption: img.caption } : {}),
                          },
                        ];
                  setMediaMenu({
                    kind: 'image',
                    targetKey: `img-${i}`,
                    x: pos.clientX,
                    y: pos.clientY,
                    name: img.name,
                    src: resolvedSrc,
                    path: img.path,
                    url: img.url,
                    sourceEntryId: img.sourceEntryId ?? entry.id,
                    onOpen: () => openLightbox(items, Math.max(0, idx)),
                  });
                }}
              />
            ))
          )}
        </div>
        {imageAtts.length === 1 && imageAtts[0]?.caption
          ? renderBelowMediaCaption(imageAtts[0].caption, {
              sourceEntryId: imageAtts[0].sourceEntryId,
              testId: 'media-caption-below',
            })
          : null}
        {pairCaptionInfo
          ? renderBelowMediaCaption(pairCaptionInfo.text, {
              sourceEntryId: pairCaptionInfo.sourceEntryId,
              testId: 'media-caption-below',
            })
          : null}
      </>
    );
  };

  const renderOtherAttachmentsBlock = (list: ExtractedAttachment[] = otherAtts) => (
    <>
      {list.map((att, idx) => {
        const streamUrl = buildAttachmentStreamUrl(agentId, att);
        if (isVoiceMemo && att.kind !== 'video') {
          const cacheKey = att.path || att.url || att.name;
          const cachedTranscript =
            att.transcript?.trim() ||
            transcriptCache[cacheKey] ||
            (!isUser ? textContent.trim() || undefined : undefined);
          const sortOrder =
            ((entry as { seq?: number }).seq ?? entry.timestampMs ?? 0) * 100 + idx;
          const voiceIdx = nonVideoOtherAtts.indexOf(att);
          const playbackId = buildVoiceMemoPlaybackId(
            agentId,
            entry.id,
            sortOrder,
            voiceIdx >= 0 ? voiceIdx : idx,
          );
          return (
            <AudioWaveformBubble
              key={idx}
              src={streamUrl}
              liveStreamUrl={att.liveStreamUrl ? api.transport.assetUrl(att.liveStreamUrl) : undefined}
              name={att.name}
              playbackId={playbackId}
              agentId={agentId}
              isUser={isUser}
              durationMs={att.durationMs}
              peaks={att.peaks}
              voiceMemo
              transcript={cachedTranscript}
              cacheKey={`${agentId}:${cacheKey}`}
              sortOrder={sortOrder}
              lang={lang}
              audioStatus={att.audioStatus}
              audioError={att.audioError}
              onRetrySynthesis={
                entry.id
                  ? () => api.retryVoiceMemo(agentId, entry.id!).then(() => undefined)
                  : undefined
              }
              onRequestTranscript={() => fetchVoiceMemoTranscript(att)}
              onDownload={streamUrl || att.path ? () => void handleDownloadFile(att) : undefined}
            />
          );
        }
        if (att.kind === 'audio') {
          const cacheKey = att.path || att.url || att.name;
          const cachedTranscript = att.transcript ?? transcriptCache[cacheKey];
          return (
            <FileAttachmentCard
              key={idx}
              name={att.name}
              mimeType={att.mimeType}
              sizeBytes={att.sizeBytes}
              durationMs={att.durationMs}
              lang={lang}
              onOpen={() =>
                setAudioNowPlayingAtt({
                  src: streamUrl,
                  name: att.name,
                  path: att.path,
                  url: att.url,
                  mimeType: att.mimeType,
                  durationMs: att.durationMs,
                  peaks: att.peaks,
                  transcript: cachedTranscript,
                })
              }
              onDownload={streamUrl || att.path ? () => void handleDownloadFile(att) : undefined}
            />
          );
        }
        if (att.kind === 'video' && streamUrl) {
          const videoKey = `vid-${idx}`;
          const openVid = () =>
            openLightbox(
              [
                {
                  id: `vid-${att.sourceEntryId ?? entry.id ?? 'v'}-${idx}`,
                  kind: 'video',
                  src: streamUrl,
                  name: att.name,
                  path: att.path,
                  posterUrl: att.posterUrl,
                  agentId,
                  ...(att.caption ? { caption: att.caption } : {}),
                },
              ],
              0,
            );
          return (
            <div key={idx} className={`flex flex-col ${isUser ? 'items-end' : 'items-start'} max-w-full`}>
              <VideoPosterTile
                src={streamUrl}
                posterUrl={att.posterUrl}
                durationMs={att.durationMs}
                name={att.name}
                agentId={agentId}
                path={att.path}
                isMenuActive={mediaMenu?.targetKey === videoKey}
                onOpen={openVid}
                onContextMenu={(pos) => {
                  setMediaMenu({
                    kind: 'video',
                    targetKey: videoKey,
                    x: pos.clientX,
                    y: pos.clientY,
                    name: att.name,
                    src: streamUrl,
                    path: att.path,
                    url: att.url,
                    sourceEntryId: att.sourceEntryId ?? entry.id,
                    onOpen: openVid,
                  });
                }}
              />
              {att.caption
                ? renderBelowMediaCaption(att.caption, {
                    sourceEntryId: att.sourceEntryId,
                    testId: 'video-caption-below',
                  })
                : null}
            </div>
          );
        }
        const docPreviewKind = detectDocumentPreviewKind(att.name, att.mimeType);
        return (
          <FileAttachmentCard
            key={idx}
            name={att.name}
            mimeType={att.mimeType}
            sizeBytes={att.sizeBytes}
            lang={lang}
            onOpen={() => {
              if (docPreviewKind) {
                setDocPreviewAtt({
                  name: att.name,
                  mimeType: att.mimeType,
                  path: att.path,
                  url: att.url,
                  streamUrl: streamUrl || undefined,
                });
              } else {
                void handleDownloadFile(att);
              }
            }}
            onDownload={() => void handleDownloadFile(att)}
          />
        );
      })}
    </>
  );

  const replySwipeProgress = swipeX > 0 ? Math.min(1, swipeX / 34) : 0;
  const timestampPeekPx = swipeX < 0 ? Math.abs(swipeX) : 0;

  return (
    <div
      data-testid={`transcript-entry-${entry.id}`}
      data-highlighted={isHighlighted ? 'true' : undefined}
      data-enter={enterAnimation}
      onClick={() => {
        if (!multiSelectMode) return;
        if (deletable && entry.id) {
          toggleSelectEntry(entry.id);
        }
      }}
      onPointerDown={handleRowPointerDown}
      onPointerMove={handleRowPointerMove}
      onPointerUp={handleRowPointerEnd}
      onPointerCancel={() => handleRowPointerEnd()}
      onWheel={handleRowWheel}
      style={
        isHighlighted
          ? ({
              transformOrigin: isUser ? '100% 50%' : '0% 50%',
              ...(!isUser && effectiveBotColorInChat && botColorHex
                ? { '--rok-anchor-ring': botColorHex }
                : {}),
            } as React.CSSProperties)
          : undefined
      }
      className={`group relative overflow-x-clip flex flex-col ${
        groupedWithPrev ? 'mt-2 mb-0' : 'mt-3 mb-0'
      } rounded-[16px] transition-colors ${multiSelectMode && !deletable ? 'opacity-45' : ''} ${
        isHighlighted
          ? 'ring-1 ring-[var(--rok-hairline-strong)] bg-[var(--rok-quaternary-fill)] px-1.5 py-1 rok-anchor-highlight'
          : ''
      }`}
    >
      {/* Inter-bot attribution is rendered solely as centered agent-comm-group rows in TranscriptList */}

      {/* Right-swipe reply cue */}
      {replySwipeProgress > 0 && (
        <div
          aria-hidden="true"
          style={{
            opacity: replySwipeProgress,
            transform: `translateY(-50%) scale(${0.4 + 0.6 * replySwipeProgress})`,
          }}
          className="pointer-events-none absolute left-1 top-1/2 w-7 h-7 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] shadow-xs flex items-center justify-center text-[var(--rok-blue-accent)]"
        >
          <Reply className="w-3.5 h-3.5" />
        </div>
      )}

      {/* Swipe-left right-margin timestamp peek (shared ClockLane CSS var + row swipe) */}
      {entry.timestampMs && (
        <div
          data-testid="row-timestamp-peek"
          aria-hidden={timestampPeekPx < 8}
          style={{
            opacity:
              swipeX < 0
                ? Math.min(1, timestampPeekPx / 36)
                : ('var(--rok-peek-opacity, 0)' as unknown as number),
            transition: isSwiping ? 'none' : 'opacity 435ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
          className="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 text-[11.5px] text-[var(--rok-text-muted)] tabular-nums select-none"
        >
          {formatExactClock(entry.timestampMs, timeZone)}
        </div>
      )}

      <div
        style={
          swipeX !== 0 || isSwiping
            ? {
                transform: `translateX(${swipeX}px)`,
                transition: isSwiping ? 'none' : 'transform 435ms cubic-bezier(0.22, 1, 0.36, 1)',
              }
            : undefined
        }
        className={`flex items-end gap-2 w-full ${
          isUser ? 'justify-end' : 'justify-start'
        }`}
      >
      {multiSelectMode && (
        <button
          type="button"
          disabled={!deletable}
          onClick={(e) => {
            e.stopPropagation();
            if (deletable && entry.id) toggleSelectEntry(entry.id);
          }}
          className={`w-5 h-5 rounded-full border flex items-center justify-center shrink-0 mb-2 ${
            selected
              ? 'bg-[var(--rok-blue-accent)] border-[var(--rok-blue-accent)] text-white'
              : 'border-[var(--rok-border)] bg-[var(--rok-bg-card)]'
          }`}
        >
          {selected && <Check className="w-3 h-3" />}
        </button>
      )}

      {(() => {
        const renderUserHoverToolbar = (scopedText: boolean) =>
          isUser && !multiSelectMode ? (
            <div
              data-testid="msg-hover-clearance-user"
              className={`hidden sm:flex min-w-[82px] justify-end shrink-0 items-center gap-1 opacity-0 ${
                scopedText ? 'group-hover/text:opacity-100' : 'group-hover:opacity-100'
              } focus-within:opacity-100 transition-opacity`}
            >
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => openMenuFromButton(e, false)}
                aria-label="More"
                className="w-6 h-6 flex items-center justify-center text-[#8e8e93] hover:text-[#1c1c1c] dark:hover:text-white transition-colors cursor-pointer"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>
              {deletable && (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleQuote()}
                  aria-label="Quote"
                  className="w-6 h-6 flex items-center justify-center text-[#8e8e93] hover:text-[#1c1c1c] dark:hover:text-white transition-colors cursor-pointer"
                >
                  <Reply className="w-4 h-4" />
                </button>
              )}
              {canReact && (
                <button
                  type="button"
                  data-testid="msg-react-btn"
                  onClick={(e) => openMenuFromButton(e, true)}
                  aria-label="React"
                  className="w-6 h-6 flex items-center justify-center text-[#8e8e93] hover:text-[#1c1c1c] dark:hover:text-white transition-colors cursor-pointer"
                >
                  <Smile className="w-4 h-4" />
                </button>
              )}
            </div>
          ) : null;

        const renderAssistantHoverToolbar = (scopedText: boolean) =>
          !isUser && !multiSelectMode ? (
            <div
              data-testid="msg-hover-clearance-assistant"
              className={`hidden sm:flex min-w-[82px] shrink-0 items-center gap-1 opacity-0 ${
                scopedText ? 'group-hover/text:opacity-100' : 'group-hover:opacity-100'
              } focus-within:opacity-100 transition-opacity`}
            >
              {canReact && (
                <button
                  type="button"
                  data-testid="msg-react-btn"
                  onClick={(e) => openMenuFromButton(e, true)}
                  aria-label="React"
                  className="w-6 h-6 flex items-center justify-center text-[#8e8e93] hover:text-[#1c1c1c] dark:hover:text-white transition-colors cursor-pointer"
                >
                  <Smile className="w-4 h-4" />
                </button>
              )}
              {deletable && (
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleQuote()}
                  aria-label="Quote"
                  className="w-6 h-6 flex items-center justify-center text-[#8e8e93] hover:text-[#1c1c1c] dark:hover:text-white transition-colors cursor-pointer"
                >
                  <Reply className="w-4 h-4" />
                </button>
              )}
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => openMenuFromButton(e, false)}
                aria-label="More"
                className="w-6 h-6 flex items-center justify-center text-[#8e8e93] hover:text-[#1c1c1c] dark:hover:text-white transition-colors cursor-pointer"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>
            </div>
          ) : null;

        const renderMdImageSegment = (seg: { alt: string; src: string }, segIdx: number) => {
          const resolvedSrc = api.transport.assetUrl(seg.src);
          const imgName = seg.alt || 'image.png';
          const targetKey = `md-img-${segIdx}`;
          const openMdImg = () =>
            openLightbox(
              [{ id: `md-${entry.id ?? 'e'}-${segIdx}`, src: resolvedSrc, name: imgName, agentId }],
              0,
            );
          return (
            <button
              key={targetKey}
              type="button"
              data-testid="markdown-standalone-image"
              data-media-interactive="true"
              style={{ WebkitTouchCallout: 'none' }}
              onClick={() => {
                if (mdImgLongPress.consumeSuppressedClick()) return;
                openMdImg();
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setMediaMenu({
                  kind: 'image',
                  targetKey,
                  x: e.clientX,
                  y: e.clientY,
                  name: imgName,
                  src: resolvedSrc,
                  url: resolvedSrc,
                  onOpen: openMdImg,
                });
              }}
              onPointerDown={(e) => {
                mdImgLongPressTargetRef.current = {
                  targetKey,
                  src: resolvedSrc,
                  name: imgName,
                  onOpen: openMdImg,
                };
                mdImgLongPress.onPointerDown(e);
              }}
              onPointerMove={mdImgLongPress.onPointerMove}
              onPointerUp={mdImgLongPress.onPointerUp}
              onPointerCancel={mdImgLongPress.onPointerCancel}
              className={`block w-fit max-w-full rounded-[14px] overflow-hidden border border-[var(--rok-border-subtle)] bg-white dark:bg-[var(--rok-bg-card)] shadow-xs cursor-zoom-in focus:outline-none select-none ${
                mediaMenu?.targetKey === targetKey ? 'ring-2 ring-[var(--rok-blue-accent)]' : ''
              }`}
            >
              <SizedStreamImage src={resolvedSrc} alt={imgName} maxW={420} maxH={380} />
            </button>
          );
        };

        return (
      <div
        className={`flex w-full min-w-0 items-center gap-1.5 ${
          isUser ? 'justify-end' : 'justify-start'
        }`}
      >
        {/* Desktop hover toolbar (left of user bubble, 82px trailing clearance) */}
        {!showSeparateTextHoverToolbar && renderUserHoverToolbar(false)}

        <div
          className={`flex flex-col min-w-0 ${
            isUser ? 'items-end gap-1.5 max-w-[min(78%,600px)]' : 'items-start max-w-[min(86%,680px)]'
          }`}
        >
          {showGroupSpeakerName && senderLabel && (
            <div
              data-testid="group-speaker-header"
              className="flex items-center gap-1.5 mb-1 pl-0.5"
            >
              <div
                data-testid={`group-speaker-avatar-${matchedAuthor?.id ?? authorId ?? senderLabel}`}
                className="shrink-0"
              >
                <RokBotLivingAvatar
                  id={matchedAuthor?.id ?? authorId ?? senderLabel}
                  name={senderLabel}
                  avatarStyle={(matchedAuthor as { avatarStyle?: string } | undefined)?.avatarStyle}
                  avatarShape={(matchedAuthor as { avatarShape?: string } | undefined)?.avatarShape}
                  avatarColor={(matchedAuthor as { avatarColor?: string } | undefined)?.avatarColor}
                  avatarUrl={matchedAuthor?.avatarUrl}
                  avatarDataUrl={matchedAuthor?.avatarDataUrl}
                  avatarVersion={(matchedAuthor as { avatarVersion?: string | number | null } | undefined)?.avatarVersion}
                  idleAnimated={false}
                  size={20}
                />
              </div>
              <span
                data-testid="group-speaker-name"
                style={
                  effectiveBotColorInChat && botColorHex ? { color: botColorHex } : undefined
                }
                className="text-[12px] font-semibold text-[var(--rok-text-secondary)]"
              >
                {senderLabel}
              </span>
            </div>
          )}

          {isUser && videoAtts.length > 0 && (
            <div className="space-y-1.5 flex flex-col items-end">
              {renderOtherAttachmentsBlock(videoAtts)}
            </div>
          )}

          {isUser && nonVideoOtherAtts.length > 0 && renderOtherAttachmentsBlock(nonVideoOtherAtts)}

          {/* ReplyQuote — Plan A Whisper Hairline (borderless single-line cue) */}
          {(quotedTarget || replyToId) && (
            <button
              type="button"
              data-testid={`reply-quote-${entry.id}`}
              onClick={() => replyToId && onJumpToEntry?.(replyToId)}
              className={`inline-flex items-center gap-1.5 max-w-[min(100%,280px)] px-1.5 py-0.5 rounded-[8px] text-[12px] leading-[17px] text-[var(--rok-text-muted)] hover:bg-[var(--rok-quaternary-fill)] hover:text-[var(--rok-text-primary)] active:opacity-65 cursor-pointer transition-colors min-w-0 ${
                isUser ? 'self-end mb-0.5 text-right' : 'self-start mb-1 ml-0.5 text-left'
              }`}
            >
              {!isUser && (
                <Reply
                  className="w-3 h-3 shrink-0"
                  style={
                    effectiveBotColorInChat && botColorHex ? { color: botColorHex } : undefined
                  }
                />
              )}
              {quotedThumbSrc ? (
                <img
                  src={quotedThumbSrc}
                  alt=""
                  className="w-[15px] h-[15px] rounded-[4px] object-cover shrink-0 border border-[var(--rok-hairline-ring)]"
                />
              ) : !cleanedQuotedText && quotedMediaKind === 'image' ? (
                <ImageIcon className="w-3 h-3 shrink-0 opacity-80" />
              ) : !cleanedQuotedText && quotedMediaKind === 'video' ? (
                <Film className="w-3 h-3 shrink-0 opacity-80" />
              ) : !cleanedQuotedText && quotedMediaKind === 'audio' ? (
                <Mic className="w-3 h-3 shrink-0 opacity-80" />
              ) : !cleanedQuotedText && quotedMediaKind ? (
                <Paperclip className="w-3 h-3 shrink-0 opacity-80" />
              ) : null}
              {quotedAuthorLabel && (
                <>
                  <span className="font-medium text-[var(--rok-text-secondary)] shrink-0">
                    {quotedAuthorLabel}
                  </span>
                  <span className="shrink-0 opacity-75">·</span>
                </>
              )}
              <span className="truncate">{quotedDisplayText}</span>
              {isUser && <Reply className="w-3 h-3 shrink-0 -scale-x-100" />}
            </button>
          )}

          {isUser ? (
            <>
              {hasUserTextBubble && !loneLinkMsg && (
                <div className={showSeparateTextHoverToolbar ? 'group/text flex items-center justify-end gap-1.5 max-w-full min-w-0' : 'max-w-full min-w-0'}>
                  {showSeparateTextHoverToolbar && renderUserHoverToolbar(true)}
                  <div
                    ref={bubbleContentRef}
                    onMouseUp={handleBubbleMouseUp}
                    className="max-w-full min-w-0 flex flex-col items-end"
                  >
                {parsedCanvasFeedback ? (
                  <div
                    data-context-selected={isContextActive ? 'true' : undefined}
                    onContextMenu={(e) => {
                      if (multiSelectMode) return;
                      e.preventDefault();
                      e.stopPropagation();
                      openContextMenu(pointAnchor(e.clientX, e.clientY), 'end');
                    }}
                    className={`max-w-full min-w-0 ${userContextBgClass}`}
                  >
                    <CanvasFeedbackCard
                      feedback={parsedCanvasFeedback}
                      highlightQuery={highlightQuery}
                    />
                    {isEdited && (
                      <div className="mt-1 text-[10.5px] opacity-65 text-right">
                        {bi('已编辑', 'edited', lang)}
                      </div>
                    )}
                  </div>
                ) : parsedInboundWebhook ? (
                  <div
                    data-context-selected={isContextActive ? 'true' : undefined}
                    onContextMenu={(e) => {
                      if (multiSelectMode) return;
                      e.preventDefault();
                      e.stopPropagation();
                      openContextMenu(pointAnchor(e.clientX, e.clientY), 'end');
                    }}
                    className={`max-w-full min-w-0 ${userContextBgClass}`}
                  >
                    <InboundWebhookCard
                      webhook={parsedInboundWebhook}
                      highlightQuery={highlightQuery}
                    />
                    {isEdited && (
                      <div className="mt-1 text-[10.5px] opacity-65 text-right">
                        {bi('已编辑', 'edited', lang)}
                      </div>
                    )}
                  </div>
                ) : (
                <div
                  data-context-selected={isContextActive ? 'true' : undefined}
                  onContextMenu={(e) => {
                    if (multiSelectMode) return;
                    e.preventDefault();
                    e.stopPropagation();
                    openContextMenu(pointAnchor(e.clientX, e.clientY), 'end');
                  }}
                  className={`rok-go-bubble rok-user-bubble max-w-full min-w-0 ${bubbleCornersClass} px-3.5 py-2 bg-[var(--rok-user-bubble)] text-[var(--rok-user-bubble-text)] ${userContextBgClass}`}
                >
                  {editing ? (
                    <div data-testid={`edit-message-form-${entry.id}`} className="space-y-2 min-w-[240px]">
                      <textarea
                        data-testid={`edit-message-input-${entry.id}`}
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        rows={3}
                        autoFocus
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            setEditing(false);
                          } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                            e.preventDefault();
                            void handleSaveEdit(true);
                          }
                        }}
                        className="w-full p-2 rounded-[10px] bg-white/15 text-inherit text-[14.5px] leading-[1.45] outline-none resize-y border border-white/25"
                      />
                      <div className="flex items-center justify-end gap-1.5 text-[12px]">
                        <button
                          type="button"
                          data-testid={`edit-message-cancel-${entry.id}`}
                          disabled={editBusy}
                          onClick={() => setEditing(false)}
                          className="h-7 px-2.5 rounded-full bg-white/15 hover:bg-white/25 cursor-pointer"
                        >
                          {bi('取消', 'Cancel', lang)}
                        </button>
                        <button
                          type="button"
                          data-testid={`edit-message-save-only-${entry.id}`}
                          disabled={editBusy || !editDraft.trim()}
                          onClick={() => void handleSaveEdit(false)}
                          className="h-7 px-2.5 rounded-full bg-white/20 hover:bg-white/30 cursor-pointer disabled:opacity-40"
                        >
                          {bi('仅保存', 'Save', lang)}
                        </button>
                        <button
                          type="button"
                          data-testid={`edit-message-save-rerun-${entry.id}`}
                          disabled={editBusy || !editDraft.trim()}
                          onClick={() => void handleSaveEdit(true)}
                          className="h-7 px-3 rounded-full bg-white text-black font-semibold hover:opacity-90 cursor-pointer disabled:opacity-40"
                        >
                          {bi('保存并重新生成', 'Save & Rerun', lang)}
                        </button>
                      </div>
                    </div>
                  ) : (
                    textContent && (
                      <div className="text-[17px] leading-[24px] md:text-[15px] md:leading-[22px] tracking-[0.01em] whitespace-pre-wrap break-words select-text cursor-text">
                        <UserTextWithMentions text={textContent} highlightQuery={highlightQuery} />
                      </div>
                    )
                  )}
                  {isEdited && !editing && (
                    <div className="mt-1 text-[10.5px] opacity-65 text-right">
                      {bi('已编辑', 'edited', lang)}
                    </div>
                  )}
                </div>
                )}
                  </div>
                </div>
              )}
              {/* AfterBubbleImages BELOW user bubble (independent sibling) */}
              {renderImagesBlock('mt-0.5')}
            </>
          ) : (
            <>
              {otherAtts.length > 0 && (
                <div className="mb-1.5 space-y-1.5">{renderOtherAttachmentsBlock(otherAtts)}</div>
              )}

              {editing ? (
                <div
                  className={`max-w-full min-w-0 ${bubbleCornersClass} px-3.5 py-2 bg-[var(--sand-transcript-bubble-agent-fill,var(--rok-assistant-bubble))] text-[var(--rok-assistant-bubble-text)]`}
                >
                  <div data-testid={`edit-message-form-${entry.id}`} className="space-y-2 min-w-[240px]">
                    <textarea
                      data-testid={`edit-message-input-${entry.id}`}
                      value={editDraft}
                      onChange={(e) => setEditDraft(e.target.value)}
                      rows={3}
                      autoFocus
                      className="w-full p-2 rounded-[10px] bg-black/5 dark:bg-white/10 text-inherit text-[14.5px] leading-[1.45] outline-none resize-y border border-[var(--rok-border)]"
                    />
                    <div className="flex items-center justify-end gap-1.5 text-[12px]">
                      <button
                        type="button"
                        data-testid={`edit-message-cancel-${entry.id}`}
                        disabled={editBusy}
                        onClick={() => setEditing(false)}
                        className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] cursor-pointer"
                      >
                        {bi('取消', 'Cancel', lang)}
                      </button>
                      <button
                        type="button"
                        data-testid={`edit-message-save-only-${entry.id}`}
                        disabled={editBusy || !editDraft.trim()}
                        onClick={() => void handleSaveEdit(false)}
                        className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] cursor-pointer disabled:opacity-40"
                      >
                        {bi('仅保存', 'Save', lang)}
                      </button>
                      <button
                        type="button"
                        data-testid={`edit-message-save-rerun-${entry.id}`}
                        disabled={editBusy || !editDraft.trim()}
                        onClick={() => void handleSaveEdit(true)}
                        className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] font-semibold cursor-pointer disabled:opacity-40"
                      >
                        {bi('保存并重新生成', 'Save & Rerun', lang)}
                      </button>
                    </div>
                  </div>
                </div>
              ) : isMediaCaptionedEntry || loneLinkMsg || isVoiceMemoOnlyAssistant ? null : markdownSegments && markdownSegments.length > 0 ? (
                <div className="w-full max-w-full min-w-0 space-y-1.5">
                  {(() => {
                    const lastNonImageIdx = markdownSegments.reduce(
                      (acc, s, i) => (s.type !== 'image' ? i : acc),
                      -1,
                    );
                    const hasMdText = lastNonImageIdx >= 0;
                    const textBody = (
                      <StreamingHeightBubble streaming={isStreaming} className="max-w-full min-w-0 space-y-1.5">
                        {markdownSegments.map((seg, segIdx) => {
                          if (seg.type === 'image') {
                            return renderMdImageSegment(seg, segIdx);
                          }
                          if (seg.type === 'table') {
                            return (
                              <MarkdownContent
                                key={`tbl-${segIdx}`}
                                content={seg.content}
                                streaming={isStreaming}
                                highlightQuery={highlightQuery}
                                onReplyCode={handleReplyCode}
                              />
                            );
                          }
                          return (
                            <div
                              key={`md-${segIdx}`}
                              data-context-selected={isContextActive ? 'true' : undefined}
                              onContextMenu={(e) => {
                                if (multiSelectMode) return;
                                e.preventDefault();
                                e.stopPropagation();
                                openContextMenu(pointAnchor(e.clientX, e.clientY), 'start');
                              }}
                              className={`rok-go-bubble max-w-full min-w-0 ${bubbleCornersClass} px-3.5 py-2.5 bg-[var(--sand-transcript-bubble-agent-fill,var(--rok-assistant-bubble))] text-[var(--rok-assistant-bubble-text)] select-text cursor-text ${assistantContextBgClass}`}
                            >
                              <MarkdownContent
                                content={seg.content}
                                streaming={isStreaming}
                                highlightQuery={highlightQuery}
                                onReplyCode={handleReplyCode}
                              />
                              {isEdited && segIdx === lastNonImageIdx && (
                                <div className="mt-1 text-[10.5px] opacity-65 text-right">
                                  {bi('已编辑', 'edited', lang)}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </StreamingHeightBubble>
                    );

                    const hasInlineMdImage = markdownSegments.some((s) => s.type === 'image');
                    if (showSeparateTextHoverToolbar && hasMdText && !hasInlineMdImage) {
                      return (
                        <div className="group/text flex items-center gap-1.5 max-w-full min-w-0">
                          <div
                            ref={bubbleContentRef}
                            onMouseUp={handleBubbleMouseUp}
                            className="max-w-full min-w-0"
                          >
                            {textBody}
                          </div>
                          {renderAssistantHoverToolbar(true)}
                        </div>
                      );
                    }
                    return (
                      <div
                        ref={bubbleContentRef}
                        onMouseUp={handleBubbleMouseUp}
                        className="max-w-full min-w-0"
                      >
                        {textBody}
                      </div>
                    );
                  })()}
                </div>
              ) : (
                textContent && (
                  <div className={showSeparateTextHoverToolbar ? 'group/text flex items-center gap-1.5 max-w-full min-w-0' : 'max-w-full min-w-0'}>
                    <div
                      ref={bubbleContentRef}
                      onMouseUp={handleBubbleMouseUp}
                      className="max-w-full min-w-0"
                    >
                      <StreamingHeightBubble
                        streaming={isStreaming}
                        onContextMenu={(e) => {
                          if (multiSelectMode) return;
                          e.preventDefault();
                          e.stopPropagation();
                          openContextMenu(pointAnchor(e.clientX, e.clientY), 'start');
                        }}
                        className={`rok-go-bubble max-w-full min-w-0 ${bubbleCornersClass} px-3.5 py-2.5 bg-[var(--sand-transcript-bubble-agent-fill,var(--rok-assistant-bubble))] text-[var(--rok-assistant-bubble-text)] ${assistantContextBgClass}`}
                      >
                        <MarkdownContent
                          content={textContent}
                          streaming={isStreaming}
                          highlightQuery={highlightQuery}
                          onReplyCode={handleReplyCode}
                        />
                        {isEdited && (
                          <div className="mt-1 text-[10.5px] opacity-65 text-right">
                            {bi('已编辑', 'edited', lang)}
                          </div>
                        )}
                      </StreamingHeightBubble>
                    </div>
                    {showSeparateTextHoverToolbar && renderAssistantHoverToolbar(true)}
                  </div>
                )
              )}

              {/* Inline Canvas Preview Cards */}
              {canvasTargets.map((ct) => (
                <CanvasPreviewCard key={ct.id} target={ct} />
              ))}

              {/* AfterBubbleImages OUTSIDE below assistant bubble */}
              {renderImagesBlock('mt-1.5')}
            </>
          )}
          {previewUrls.length > 0 && !editing && (
            <div className="w-full space-y-1.5">
              {previewUrls.map((u) => (
                <LinkPreviewCard key={u} url={u} fullWidth={loneLinkMsg} fallbackToCompactUrl={loneLinkMsg} />
              ))}
            </div>
          )}
          <ReactionPills
            pills={reactionPills}
            onToggle={handleReact}
            align={isUser ? 'end' : 'start'}
          />
        </div>

        {/* Desktop hover toolbar (right of assistant bubble, 82px trailing clearance) */}
        {!showSeparateTextHoverToolbar && renderAssistantHoverToolbar(false)}
      </div>
        );
      })()}
      </div>

      {/* Floating selection quick-quote/copy toolbar */}
      {selectionToolbar && !isContextActive && !editing && !multiSelectMode && typeof document !== 'undefined' &&
        createPortal(
          (() => {
            const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
            const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
            const pos = computeSelectionToolbarPosition(
              selectionToolbar.anchor,
              { width: 156, height: 34 },
              { width: vw, height: vh },
            );
            return (
              <div
                ref={selectionToolbarRef}
                data-testid="selection-quote-toolbar"
                style={{ left: pos.left, top: pos.top }}
                onMouseDown={(e) => e.preventDefault()}
                className="rok-menu-opaque fixed z-[65] h-[34px] px-1 rounded-full flex items-center gap-0.5 text-[12.5px] font-medium"
              >
                <button
                  type="button"
                  data-testid="selection-quote-btn"
                  onClick={() => handleQuote(selectionToolbar.text)}
                  className="h-7 px-2.5 rounded-full flex items-center gap-1.5 text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)] transition-colors cursor-pointer"
                >
                  <Reply className="w-3.5 h-3.5" />
                  <span>{bi('引用', 'Quote', lang)}</span>
                </button>
                <div className="w-px h-3.5 bg-[var(--rok-border-subtle)]" />
                <button
                  type="button"
                  data-testid="selection-copy-btn"
                  onClick={() => void handleCopy(selectionToolbar.text)}
                  className="h-7 px-2.5 rounded-full flex items-center gap-1.5 text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)] transition-colors cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>{bi('复制', 'Copy', lang)}</span>
                </button>
              </div>
            );
          })(),
          document.body,
        )}

      {/* Anchored action popover */}
      {isContextActive && contextMenu && (
        <MessagePopover
          anchor={contextMenu.anchor}
          align={contextMenu.align}
          activeEmojis={reactionPills.filter((p) => p.mine).map((p) => p.emoji)}
          actions={menuActions}
          reactionsOnly={Boolean(contextMenu.reactionsOnly)}
          onReact={canReact ? handleReact : () => undefined}
          onClose={closeContextMenu}
          moreLabel={bi('更多表情', 'More reactions', lang)}
        />
      )}

      {/* Audio Now Playing Modal */}
      {audioNowPlayingAtt && (
        <AudioNowPlayingModal
          open={Boolean(audioNowPlayingAtt)}
          onClose={() => setAudioNowPlayingAtt(null)}
          src={audioNowPlayingAtt.src}
          name={audioNowPlayingAtt.name}
          durationMs={audioNowPlayingAtt.durationMs}
          peaks={audioNowPlayingAtt.peaks}
          lang={lang}
          onOpenTranscript={() =>
            void loadVoiceMemoTranscript({
              kind: 'audio',
              path: audioNowPlayingAtt.path,
              url: audioNowPlayingAtt.url,
              name: audioNowPlayingAtt.name,
              mimeType: audioNowPlayingAtt.mimeType,
              transcript: audioNowPlayingAtt.transcript,
            })
          }
          onDownload={() =>
            void handleDownloadFile({
              path: audioNowPlayingAtt.path,
              url: audioNowPlayingAtt.url,
              name: audioNowPlayingAtt.name,
              mimeType: audioNowPlayingAtt.mimeType,
            })
          }
        />
      )}

      {/* Unified Document Preview Modal (PDF / HTML / Markdown / CSV / Text) */}
      {docPreviewAtt && (
        <DocumentPreviewModal
          open={Boolean(docPreviewAtt)}
          onClose={() => setDocPreviewAtt(null)}
          agentId={agentId}
          name={docPreviewAtt.name}
          mimeType={docPreviewAtt.mimeType}
          path={docPreviewAtt.path}
          streamUrl={docPreviewAtt.streamUrl}
          lang={lang}
          onDownload={() =>
            void handleDownloadFile({
              path: docPreviewAtt.path,
              url: docPreviewAtt.url,
              name: docPreviewAtt.name,
              mimeType: docPreviewAtt.mimeType,
            })
          }
        />
      )}

      {/* Fullscreen Message Reader Modal */}
      {fullscreenReaderOpen && (
      <Modal
        open={fullscreenReaderOpen}
        onClose={() => setFullscreenReaderOpen(false)}
        title={senderLabel || (isUser ? bi('我的消息', 'My message', lang) : currentAgentName || 'RokBot')}
        maxWidthClass="w-full sm:max-w-[min(92vw,1160px)]"
        testId="message-fullscreen-modal"
      >
        <div className="p-5 space-y-4">
          <div className="max-h-[calc(92vh-156px)] overflow-y-auto select-text">
            {isUser ? (
              <div className="text-[17px] leading-[26px] whitespace-pre-wrap break-words">
                <UserTextWithMentions text={textContent} highlightQuery={highlightQuery} />
              </div>
            ) : (
              <MarkdownContent content={textContent} highlightQuery={highlightQuery} />
            )}
          </div>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--rok-border-subtle)]">
            <button
              type="button"
              data-testid="fullscreen-reader-speak"
              onClick={() => void handleReadAloud()}
              className="h-9 px-3.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[13px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Volume2 className="w-4 h-4" />
              <span>{bi('朗读', 'Read aloud', lang)}</span>
            </button>
            <button
              type="button"
              data-testid="fullscreen-reader-copy"
              onClick={() => void handleCopy()}
              className="h-9 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[13px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Copy className="w-4 h-4" />
              <span>{bi('复制', 'Copy', lang)}</span>
            </button>
          </div>
        </div>
      </Modal>
      )}

      {/* Voice Memo Transcript Modal */}
      {transcriptModal.open && (
        <VoiceMemoTranscriptModal
          open={transcriptModal.open}
          onClose={() => setTranscriptModal((prev) => ({ ...prev, open: false }))}
          state={transcriptModal.state}
          transcript={transcriptModal.transcript}
          error={transcriptModal.error}
          onRetry={
            transcriptModal.att
              ? () => void loadVoiceMemoTranscript(transcriptModal.att!)
              : undefined
          }
          lang={lang}
        />
      )}

      {/* Single-message Delete confirmation */}
      {confirmDeleteOpen && entry.id && (
        <div
          data-testid={`confirm-delete-entry-${entry.id}`}
          className="fixed inset-0 z-[80] bg-black/40 flex items-center justify-center p-4"
          onClick={() => setConfirmDeleteOpen(false)}
        >
          <div
            className="w-full max-w-sm bg-[var(--rok-bg-card)] border border-[var(--rok-border)] rounded-[20px] p-5 space-y-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-[17px] font-semibold text-[var(--rok-text-primary)]">
              {bi('删除这条消息？', 'Delete this message?', lang)}
            </h3>
            <p className="text-[14px] text-[var(--rok-text-secondary)]">
              {bi(
                '仅从本会话记录中移除，Bot 的记忆不受影响。',
                'This removes the message from this conversation history only.',
                lang,
              )}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                data-testid={`confirm-delete-entry-cancel-${entry.id}`}
                onClick={() => {
                  setConfirmDeleteOpen(false);
                  setConfirmDeleteTargetId(null);
                }}
                className="h-9 px-4 rounded-full bg-[var(--rok-bg-surface-2)] text-[14px] font-medium cursor-pointer"
              >
                {bi('取消', 'Cancel', lang)}
              </button>
              <button
                type="button"
                data-testid={`confirm-delete-entry-btn-${entry.id}`}
                onClick={() => {
                  const targetDelId = confirmDeleteTargetId || entry.id!;
                  setConfirmDeleteOpen(false);
                  setConfirmDeleteTargetId(null);
                  void deleteSingleEntry(agentId, targetDelId);
                }}
                className="h-9 px-4 rounded-full bg-[var(--rok-danger)] text-white text-[14px] font-semibold cursor-pointer"
              >
                {bi('删除', 'Delete', lang)}
              </button>
            </div>
          </div>
        </div>
      )}
      {mediaMenu !== null && (
      <MediaContextMenu
        open={mediaMenu !== null}
        x={mediaMenu?.x ?? 0}
        y={mediaMenu?.y ?? 0}
        reactions={
          canReact && !hasAnyTextBubble
            ? {
                activeEmojis: reactionPills.filter((p) => p.mine).map((p) => p.emoji),
                onReact: handleReact,
              }
            : undefined
        }
        onClose={() => setMediaMenu(null)}
        testId="chat-media-context-menu"
        items={
          (mediaMenu
            ? [
                {
                  id: 'open',
                  label:
                    mediaMenu.kind === 'video'
                      ? bi('播放视频', 'Play video', lang)
                      : bi('查看大图', 'View image', lang),
                  icon: mediaMenu.kind === 'video' ? <Play className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />,
                  onSelect: mediaMenu.onOpen,
                },
                ...(mediaMenu.kind === 'image'
                  ? [
                      {
                        id: 'copy',
                        label: bi('复制图片', 'Copy image', lang),
                        icon: <Copy className="w-3.5 h-3.5" />,
                        onSelect: () => {
                          void copyImageSrcToClipboard(mediaMenu.src, lang, pushToast);
                        },
                      },
                    ]
                  : []),
                {
                  id: 'save',
                  label:
                    mediaMenu.kind === 'video'
                      ? bi('保存视频', 'Save video', lang)
                      : bi('保存图片', 'Save image', lang),
                  icon: <Download className="w-3.5 h-3.5" />,
                  onSelect: () => {
                    void handleDownloadFile({
                      name: mediaMenu.name,
                      path: mediaMenu.path,
                      url: mediaMenu.url || mediaMenu.src,
                    });
                  },
                },
                ...(entry.id
                  ? [
                      { id: 'sep-msg', separator: true },
                      {
                        id: 'reply',
                        label:
                          mediaMenu.kind === 'video'
                            ? bi('引用视频', 'Quote video', lang)
                            : bi('引用图片', 'Quote image', lang),
                        icon: <Reply className="w-3.5 h-3.5" />,
                        onSelect: () =>
                          setQuote(agentId, {
                            entryId: mediaMenu.sourceEntryId || entry.id!,
                            excerpt:
                              mediaMenu.kind === 'video'
                                ? `${bi('[视频]', '[Video]', lang)} ${mediaMenu.name}`
                                : `${bi('[图片]', '[Image]', lang)} ${mediaMenu.name}`,
                            authorName: senderLabel,
                          }),
                      },
                      {
                        id: 'select',
                        label: bi('多选 / 转发', 'Select / Forward', lang),
                        icon: <SquareCheck className="w-3.5 h-3.5" />,
                        onSelect: () => enterMultiSelect(mediaMenu.sourceEntryId || entry.id!),
                      },
                      ...(deletable && !hasAnyTextBubble
                        ? [
                            { id: 'sep-del', separator: true },
                            {
                              id: 'delete',
                              label: bi('删除', 'Delete', lang),
                              icon: <Trash2 className="w-3.5 h-3.5" />,
                              danger: true,
                              onSelect: () => {
                                setConfirmDeleteTargetId(mediaMenu.sourceEntryId || entry.id!);
                                setConfirmDeleteOpen(true);
                              },
                            },
                          ]
                        : []),
                    ]
                  : []),
              ]
            : []) as MediaContextMenuItem[]
        }
      />
      )}
    </div>
  );
};

export const TranscriptEntryCard = React.memo(TranscriptEntryCardInner);
TranscriptEntryCard.displayName = 'TranscriptEntryCard';
