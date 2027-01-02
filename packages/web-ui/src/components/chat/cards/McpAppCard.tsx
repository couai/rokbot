import React, { useEffect, useMemo, useRef } from 'react';
import { AppWindow, Maximize2, Play } from 'lucide-react';
import { buildSandboxedHtmlSrcDoc } from '@/components/chat/AttachmentPreview';
import { bi } from '@/lib/i18n';
import { appendThumbnailWidthParam } from '@/lib/media-cache';
import { getSafeHttpUrl } from '@/lib/url-safety';
import { useViewportMediaVisible } from '@/lib/viewport-lazy';
import { selectEffectiveTheme, useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { DEFAULT_MAX_ACTIVE_IFRAMES, useInteractiveIframeSlot } from './html-card-runtime';

export interface McpAppCardData {
  appName?: string;
  title?: string;
  description?: string;
  html?: string;
  url?: string;
  status?: string;
  mode?: 'static' | 'interactive';
  interactive?: boolean;
  previewImagePath?: string;
  previewImageUrl?: string;
  snapshotEngine?: string;
}

export const McpAppCard: React.FC<{
  title?: string;
  subtitle?: string;
  data: McpAppCardData;
  agentId?: string;
  cardKey?: string;
}> = ({ title, subtitle, data, agentId, cardKey }) => {
  const openStageItem = useUiStore((s) => s.openStageItem);
  const effectiveTheme = useSessionStore(selectEffectiveTheme);
  const lang = useSessionStore((s) => s.lang);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const inViewport = useViewportMediaVisible(cardRef, false, {
    rootMargin: '250px 0px',
    settleMs: 120,
  });
  const slotKey = cardKey ?? `mcp:${data.appName ?? data.title ?? title ?? 'app'}`;
  const { active, activate, deactivate } = useInteractiveIframeSlot(slotKey, DEFAULT_MAX_ACTIVE_IFRAMES);

  useEffect(() => {
    if (!inViewport && active) {
      deactivate();
    }
  }, [inViewport, active, deactivate]);

  const heading = data.appName || data.title || title || 'MCP App';
  const desc = data.description || subtitle || '';
  const safeAppUrl = getSafeHttpUrl(data.url);
  const snapshotUrl = useMemo(() => {
    if (data.previewImagePath && agentId) {
      return appendThumbnailWidthParam(
        api.transport.assetUrl(
          `/local/attachments/stream?agentId=${encodeURIComponent(agentId)}&path=${encodeURIComponent(data.previewImagePath)}`,
        ),
        800,
      );
    }
    return getSafeHttpUrl(data.previewImageUrl) ?? undefined;
  }, [data.previewImagePath, data.previewImageUrl, agentId]);

  const hasSnapshot = Boolean(snapshotUrl);
  const shouldRenderIframe = Boolean(data.html) && inViewport && (hasSnapshot ? active : true);
  const sandboxedSrcDoc = useMemo(
    () => (shouldRenderIframe && data.html ? buildSandboxedHtmlSrcDoc(data.html, effectiveTheme) : undefined),
    [shouldRenderIframe, data.html, effectiveTheme],
  );

  return (
    <div
      ref={cardRef}
      data-testid="rich-card-mcp-app"
      className="rok-tier-elevated rounded-[18px] p-4 w-full max-w-[420px] text-[var(--rok-text-primary)] space-y-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-8 h-8 rounded-[10px] bg-purple-500/14 text-purple-600 dark:text-purple-300 flex items-center justify-center shrink-0">
            <AppWindow className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="text-[13.5px] font-semibold truncate">{heading}</div>
            {desc && <div className="text-[11.5px] text-[var(--rok-text-muted)] truncate">{desc}</div>}
          </div>
        </div>
        {(data.html || safeAppUrl) && (
          <button
            type="button"
            data-testid="mcp-app-open-stage-btn"
            onClick={() =>
              openStageItem({
                id: `mcp-app-${Date.now()}`,
                kind: 'canvas',
                title: heading,
                subtitle: desc || undefined,
                content: data.html,
                url: safeAppUrl ?? undefined,
              })
            }
            className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium flex items-center gap-1 cursor-pointer shrink-0"
          >
            <Maximize2 className="w-3 h-3" />
            <span>Stage</span>
          </button>
        )}
      </div>

      {data.html &&
        (shouldRenderIframe ? (
          <iframe
            title={heading}
            sandbox="allow-scripts"
            srcDoc={sandboxedSrcDoc}
            className="w-full h-44 rounded-[12px] border border-[var(--rok-hairline-ring)] bg-white dark:bg-[#111]"
          />
        ) : hasSnapshot ? (
          <button
            type="button"
            data-testid="mcp-app-activate-btn"
            onClick={activate}
            className="relative w-full overflow-hidden rounded-[12px] border border-[var(--rok-hairline-ring)] bg-[var(--rok-bg-surface-2)] cursor-pointer group block"
          >
            <img
              data-testid="mcp-app-snapshot"
              src={snapshotUrl}
              alt={heading}
              className="w-full h-44 object-cover object-top block"
              loading="lazy"
            />
            <div className="absolute inset-0 bg-black/0 group-hover:bg-black/15 transition-colors flex items-end justify-end p-2">
              <span className="h-6 px-2 rounded-full bg-black/75 text-white text-[10.5px] font-medium inline-flex items-center gap-1">
                <Play className="w-2.5 h-2.5 fill-current" />
                <span>{bi('点击运行', 'Click to run', lang)}</span>
              </span>
            </div>
          </button>
        ) : (
          <div className="w-full h-44 rounded-[12px] border border-[var(--rok-hairline-ring)] bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[11.5px] text-[var(--rok-text-muted)]">
            {heading}
          </div>
        ))}

      {!data.html && safeAppUrl && (
        <a
          href={safeAppUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="text-[12px] text-[var(--rok-blue-accent)] underline break-all block"
        >
          {data.url}
        </a>
      )}

      {data.status && (
        <div className="text-[11.5px] text-[var(--rok-text-secondary)]">{data.status}</div>
      )}
    </div>
  );
};
