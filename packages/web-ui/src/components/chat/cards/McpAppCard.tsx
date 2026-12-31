import React, { useMemo, useRef } from 'react';
import { AppWindow, Maximize2 } from 'lucide-react';
import { buildSandboxedHtmlSrcDoc } from '@/components/chat/AttachmentPreview';
import { getSafeHttpUrl } from '@/lib/url-safety';
import { useViewportMediaVisible } from '@/lib/viewport-lazy';
import { selectEffectiveTheme, useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';

export interface McpAppCardData {
  appName?: string;
  title?: string;
  description?: string;
  html?: string;
  url?: string;
  status?: string;
}

export const McpAppCard: React.FC<{
  title?: string;
  subtitle?: string;
  data: McpAppCardData;
}> = ({ title, subtitle, data }) => {
  const openStageItem = useUiStore((s) => s.openStageItem);
  const effectiveTheme = useSessionStore(selectEffectiveTheme);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const inViewport = useViewportMediaVisible(cardRef, false, {
    rootMargin: '250px 0px',
    settleMs: 120,
  });
  const heading = data.appName || data.title || title || 'MCP App';
  const desc = data.description || subtitle || '';
  const safeAppUrl = getSafeHttpUrl(data.url);
  const sandboxedSrcDoc = useMemo(
    () => (data.html ? buildSandboxedHtmlSrcDoc(data.html, effectiveTheme) : undefined),
    [data.html, effectiveTheme],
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
        (inViewport ? (
          <iframe
            title={heading}
            sandbox="allow-scripts"
            srcDoc={sandboxedSrcDoc}
            className="w-full h-44 rounded-[12px] border border-[var(--rok-hairline-ring)] bg-white dark:bg-[#111]"
          />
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
