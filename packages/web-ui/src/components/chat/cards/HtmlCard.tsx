import React, { useEffect, useMemo, useRef } from 'react';
import { Code2, Maximize2, Play } from 'lucide-react';
import { buildSandboxedHtmlSrcDoc } from '@/components/chat/AttachmentPreview';
import { bi } from '@/lib/i18n';
import { appendThumbnailWidthParam } from '@/lib/media-cache';
import { getSafeHttpUrl } from '@/lib/url-safety';
import { useViewportMediaVisible } from '@/lib/viewport-lazy';
import { selectEffectiveTheme, useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import {
  DEFAULT_MAX_ACTIVE_IFRAMES,
  buildShadowCardStylesheet,
  detectInteractiveHtmlClient,
  sanitizeStaticCardHtml,
  useInteractiveIframeSlot,
} from './html-card-runtime';

export interface HtmlCardData {
  title?: string;
  subtitle?: string;
  html?: string;
  mode?: 'static' | 'interactive';
  interactive?: boolean;
  width?: number;
  height?: number;
  previewImagePath?: string;
  previewImageUrl?: string;
  previewWidth?: number;
  previewHeight?: number;
  snapshotEngine?: string;
  canvasId?: string;
  url?: string;
  status?: string;
}

const StaticShadowHtmlView: React.FC<{ html: string; theme: 'light' | 'dark' }> = ({ html, theme }) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const sanitized = useMemo(() => sanitizeStaticCardHtml(html), [html]);
  const stylesheet = useMemo(() => buildShadowCardStylesheet(theme), [theme]);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    // Reuse existing shadow root so React StrictMode double-effects never throw.
    const root = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${stylesheet}</style><div class="rok-shadow-root">${sanitized}</div>`;
  }, [sanitized, stylesheet]);

  return (
    <div
      ref={hostRef}
      data-testid="html-card-shadow-host"
      className="w-full max-h-[420px] overflow-auto rounded-[12px] border border-[var(--rok-hairline-ring)] bg-[var(--rok-bg-card)] p-2.5"
    />
  );
};

export const HtmlCard: React.FC<{
  cardKey: string;
  agentId?: string;
  title?: string;
  subtitle?: string;
  summary?: string;
  data: HtmlCardData;
}> = ({ cardKey, agentId, title, subtitle, summary, data }) => {
  const effectiveTheme = useSessionStore(selectEffectiveTheme);
  const lang = useSessionStore((s) => s.lang);
  const openStageItem = useUiStore((s) => s.openStageItem);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const inViewport = useViewportMediaVisible(cardRef, false, {
    rootMargin: '240px 0px',
    settleMs: 120,
  });

  const rawHtml = data.html ?? '';
  const isInteractive = useMemo(() => {
    if (typeof data.interactive === 'boolean') return data.interactive;
    if (data.mode === 'static') return false;
    if (data.mode === 'interactive') return true;
    return detectInteractiveHtmlClient(rawHtml);
  }, [data.interactive, data.mode, rawHtml]);

  const { active, activate, deactivate } = useInteractiveIframeSlot(cardKey, DEFAULT_MAX_ACTIVE_IFRAMES);

  // Release LRU iframe slot automatically when scrolled out of view.
  useEffect(() => {
    if (!inViewport && active) {
      deactivate();
    }
  }, [inViewport, active, deactivate]);

  const snapshotUrl = useMemo(() => {
    if (data.previewImagePath && agentId) {
      const base = api.transport.assetUrl(
        `/local/attachments/stream?agentId=${encodeURIComponent(agentId)}&path=${encodeURIComponent(data.previewImagePath)}`,
      );
      return appendThumbnailWidthParam(base, 800);
    }
    return getSafeHttpUrl(data.previewImageUrl) ?? undefined;
  }, [data.previewImagePath, data.previewImageUrl, agentId]);

  const sandboxedSrcDoc = useMemo(
    () => (isInteractive && active && rawHtml ? buildSandboxedHtmlSrcDoc(rawHtml, effectiveTheme) : undefined),
    [isInteractive, active, rawHtml, effectiveTheme],
  );

  const heading = data.title || title || bi('HTML 卡片', 'HTML Card', lang);
  const desc = data.subtitle || subtitle || summary || '';
  const frameHeight = Math.max(140, Math.min(420, data.height ?? 220));

  return (
    <div
      ref={cardRef}
      data-testid="rich-card-html-card"
      data-html-mode={isInteractive ? 'interactive' : 'static'}
      className="rok-tier-elevated rounded-[18px] p-3.5 w-full max-w-[460px] text-[var(--rok-text-primary)] space-y-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-[9px] bg-[var(--rok-bg-surface-2)] text-[var(--rok-blue-accent)] flex items-center justify-center shrink-0">
            <Code2 className="w-3.5 h-3.5" />
          </div>
          <div className="min-w-0">
            <div className="text-[13px] font-semibold truncate">{heading}</div>
            {desc && <div className="text-[11px] text-[var(--rok-text-muted)] truncate">{desc}</div>}
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)]">
            {isInteractive
              ? data.snapshotEngine === 'oasis'
                ? 'Oasis'
                : bi('交互', 'Interactive', lang)
              : 'Shadow'}
          </span>
          {rawHtml && (
            <button
              type="button"
              data-testid="html-card-open-stage-btn"
              onClick={() =>
                openStageItem({
                  id: `html-card-${cardKey}`,
                  kind: 'canvas',
                  title: heading,
                  subtitle: desc || undefined,
                  content: rawHtml,
                })
              }
              className="h-6 px-2 rounded-full bg-[var(--rok-bg-surface-2)] text-[10.5px] font-medium inline-flex items-center gap-1 cursor-pointer hover:opacity-85"
            >
              <Maximize2 className="w-2.5 h-2.5" />
              <span>Stage</span>
            </button>
          )}
        </div>
      </div>

      {!isInteractive && rawHtml && <StaticShadowHtmlView html={rawHtml} theme={effectiveTheme} />}

      {isInteractive && active && sandboxedSrcDoc && (
        <iframe
          data-testid="html-card-iframe"
          title={heading}
          sandbox="allow-scripts"
          srcDoc={sandboxedSrcDoc}
          style={{ height: `${frameHeight}px` }}
          className="w-full rounded-[12px] border border-[var(--rok-hairline-ring)] bg-white dark:bg-[#111]"
        />
      )}

      {isInteractive && !active && (
        <button
          type="button"
          data-testid="html-card-activate-btn"
          onClick={activate}
          className="relative w-full overflow-hidden rounded-[12px] border border-[var(--rok-hairline-ring)] bg-[var(--rok-bg-surface-2)] cursor-pointer group block text-left"
        >
          {snapshotUrl ? (
            <img
              data-testid="html-card-snapshot"
              src={snapshotUrl}
              alt={heading}
              className="w-full max-h-[320px] object-cover object-top block"
              loading="lazy"
            />
          ) : (
            <div
              style={{ height: `${Math.min(frameHeight, 180)}px` }}
              className="w-full flex flex-col items-center justify-center gap-1.5 text-[var(--rok-text-muted)]"
            >
              <Code2 className="w-5 h-5 opacity-70" />
              <span className="text-[12px]">{bi('交互式 HTML 卡片', 'Interactive HTML Card', lang)}</span>
            </div>
          )}
          <div className="absolute inset-0 bg-black/0 group-hover:bg-black/15 transition-colors flex items-end justify-end p-2.5">
            <span className="h-7 px-2.5 rounded-full bg-black/75 text-white text-[11px] font-medium inline-flex items-center gap-1 backdrop-blur-sm">
              <Play className="w-3 h-3 fill-current" />
              <span>{bi('点击运行交互', 'Interactive · Click to run', lang)}</span>
            </span>
          </div>
        </button>
      )}
    </div>
  );
};
