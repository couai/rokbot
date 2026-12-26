import React from 'react';
import { ExternalLink, LayoutGrid, MapPin, ThumbsDown, ThumbsUp } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';

export interface ParsedCanvasFeedback {
  title: string;
  canvasId: string;
  xPct?: number;
  yPct?: number;
  region?: { xPct: number; yPct: number; wPct: number; hPct: number };
  quotedText?: string;
  sentiment?: 'like' | 'dislike';
  selector?: string;
  comment: string;
}

const CANVAS_FEEDBACK_POS_RE =
  /^\[Canvas Feedback\]\s+Canvas\s+"([^"]+)"\s+\(([^)]+)\)\s+at\s+position\s+\(([0-9.]+)%,\s*([0-9.]+)%\):\s*\n([\s\S]*)$/i;
const CANVAS_FEEDBACK_SEL_RE =
  /^\[Canvas Feedback\]\s+Canvas\s+"([^"]+)"\s+\(([^)]+)\)\s+at\s+selector\s+"([^"]+)":\s*\n([\s\S]*)$/i;
const BOILERPLATE_SUFFIX_RE = /\n*\s*Please update the canvas accordingly\.?\s*$/i;
const RECT_SELECTOR_RE = /^rect:([0-9.]+),([0-9.]+),([0-9.]+),([0-9.]+)$/;

function extractSentiment(raw: string): { sentiment?: 'like' | 'dislike'; comment: string } {
  const c = raw.trim();
  if (c.startsWith('[👍]')) return { sentiment: 'like', comment: c.slice(4).trim() };
  if (c.startsWith('[👎]')) return { sentiment: 'dislike', comment: c.slice(4).trim() };
  return { comment: c };
}

/**
 * Parses a structured `[Canvas Feedback]` user message sent from CanvasViewerModal
 * into rich metadata so the transcript can render an interactive spatial card.
 */
export function parseCanvasFeedbackPrompt(raw: string): ParsedCanvasFeedback | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed.startsWith('[Canvas Feedback]')) return null;

  const posMatch = CANVAS_FEEDBACK_POS_RE.exec(trimmed);
  if (posMatch) {
    const xPct = Number(posMatch[3]);
    const yPct = Number(posMatch[4]);
    const { sentiment, comment } = extractSentiment(posMatch[5]!.replace(BOILERPLATE_SUFFIX_RE, ''));
    return {
      title: posMatch[1]!,
      canvasId: posMatch[2]!.trim(),
      ...(Number.isFinite(xPct) ? { xPct: Math.max(0, Math.min(100, xPct)) } : {}),
      ...(Number.isFinite(yPct) ? { yPct: Math.max(0, Math.min(100, yPct)) } : {}),
      ...(sentiment ? { sentiment } : {}),
      comment,
    };
  }

  const selMatch = CANVAS_FEEDBACK_SEL_RE.exec(trimmed);
  if (selMatch) {
    const selector = selMatch[3]!.trim();
    const { sentiment, comment } = extractSentiment(selMatch[4]!.replace(BOILERPLATE_SUFFIX_RE, ''));
    const rectM = RECT_SELECTOR_RE.exec(selector);
    const region = rectM
      ? {
          xPct: Math.max(0, Math.min(100, Number(rectM[1]))),
          yPct: Math.max(0, Math.min(100, Number(rectM[2]))),
          wPct: Math.max(1, Math.min(100, Number(rectM[3]))),
          hPct: Math.max(1, Math.min(100, Number(rectM[4]))),
        }
      : undefined;
    const quotedText = selector.startsWith('text:') ? selector.slice(5).trim() : undefined;
    return {
      title: selMatch[1]!,
      canvasId: selMatch[2]!.trim(),
      selector,
      ...(region
        ? {
            region,
            xPct: region.xPct + region.wPct / 2,
            yPct: region.yPct + region.hPct / 2,
          }
        : {}),
      ...(quotedText ? { quotedText } : {}),
      ...(sentiment ? { sentiment } : {}),
      comment,
    };
  }

  return null;
}

export interface CanvasFeedbackCardProps {
  feedback: ParsedCanvasFeedback;
  highlightQuery?: string;
}

function renderHighlightedComment(text: string, query?: string): React.ReactNode {
  const q = (query ?? '').trim();
  if (!q) return text;
  const lower = text.toLowerCase();
  const qLower = q.toLowerCase();
  const idx = lower.indexOf(qLower);
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="bg-amber-300/60 text-inherit rounded-[3px] px-0.5">
        {text.slice(idx, idx + q.length)}
      </mark>
      {text.slice(idx + q.length)}
    </>
  );
}

export const CanvasFeedbackCard: React.FC<CanvasFeedbackCardProps> = ({
  feedback,
  highlightQuery,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const hasCoords =
    typeof feedback.xPct === 'number' &&
    Number.isFinite(feedback.xPct) &&
    typeof feedback.yPct === 'number' &&
    Number.isFinite(feedback.yPct);

  const handleOpenCanvas = () => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(
      new CustomEvent('rokbot:open-canvas', {
        detail: {
          canvasId: feedback.canvasId,
          title: feedback.title,
        },
      }),
    );
  };

  return (
    <div
      data-testid="canvas-feedback-card"
      className="w-[min(100%,420px)] rounded-[18px] rounded-br-[6px] overflow-hidden border border-[var(--rok-border)] bg-[var(--rok-bg-card)] text-[var(--rok-text-primary)] shadow-xs text-left"
    >
      {/* Header */}
      <div className="px-3 py-2 border-b border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/55 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[var(--rok-blue-accent)]/12 text-[var(--rok-blue-accent)] text-[10.5px] font-semibold shrink-0">
            <LayoutGrid className="w-3 h-3" />
            <span>{bi('画布批注', 'Canvas Feedback', lang)}</span>
          </span>
          <span className="text-[12.5px] font-semibold text-[var(--rok-text-primary)] truncate">
            {feedback.title}
          </span>
        </div>
        <button
          type="button"
          data-testid="canvas-feedback-open-btn"
          onClick={handleOpenCanvas}
          className="h-6 px-2 rounded-full border border-[var(--rok-border)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[11px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] inline-flex items-center gap-1 shrink-0 cursor-pointer transition"
        >
          <span>{bi('打开画布', 'Open', lang)}</span>
          <ExternalLink className="w-2.5 h-2.5" />
        </button>
      </div>

      {/* Spatial mini-map + feedback body */}
      <div className="p-3 flex items-start gap-3">
        {hasCoords && (
          <button
            type="button"
            onClick={handleOpenCanvas}
            data-testid="canvas-feedback-minimap"
            title={bi('点击打开画布查看批注位置', 'Click to inspect pin location on canvas', lang)}
            className="w-[72px] h-[48px] rounded-[8px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] relative shrink-0 overflow-hidden cursor-pointer hover:border-[var(--rok-blue-accent)]/60 transition"
            style={{
              backgroundImage:
                'linear-gradient(to right, rgba(128,128,128,0.12) 1px, transparent 1px), linear-gradient(to bottom, rgba(128,128,128,0.12) 1px, transparent 1px)',
              backgroundSize: '18px 16px',
            }}
          >
            {feedback.region ? (
              <span
                data-testid="canvas-feedback-region-box"
                className="absolute border border-[var(--rok-blue-accent)] bg-[var(--rok-blue-accent)]/25 rounded-[2px]"
                style={{
                  left: `${feedback.region.xPct}%`,
                  top: `${feedback.region.yPct}%`,
                  width: `${feedback.region.wPct}%`,
                  height: `${feedback.region.hPct}%`,
                }}
              />
            ) : (
              <span
                className="absolute -translate-x-1/2 -translate-y-1/2 w-3 h-3 rounded-full bg-[var(--rok-blue-accent)] border-2 border-white shadow-sm ring-2 ring-[var(--rok-blue-accent)]/30"
                style={{ left: `${feedback.xPct}%`, top: `${feedback.yPct}%` }}
              />
            )}
          </button>
        )}

        <div className="min-w-0 flex-1 space-y-2">
          {feedback.quotedText && (
            <div className="px-2 py-1 rounded-[8px] bg-[var(--rok-bg-surface-2)] border-l-2 border-[var(--rok-blue-accent)] text-[11.5px] text-[var(--rok-text-secondary)] italic truncate">
              “{feedback.quotedText}”
            </div>
          )}
          <div
            data-testid="canvas-feedback-comment"
            className="text-[14px] leading-[1.5] text-[var(--rok-text-primary)] whitespace-pre-wrap break-words select-text cursor-text"
          >
            {renderHighlightedComment(feedback.comment, highlightQuery)}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {feedback.sentiment === 'like' && (
              <span
                data-testid="canvas-feedback-sentiment-like"
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 text-[10.5px] font-medium"
              >
                <ThumbsUp className="w-2.5 h-2.5" />
                <span>{bi('赞同', 'Looks good', lang)}</span>
              </span>
            )}
            {feedback.sentiment === 'dislike' && (
              <span
                data-testid="canvas-feedback-sentiment-dislike"
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-500/12 text-rose-600 dark:text-rose-400 text-[10.5px] font-medium"
              >
                <ThumbsDown className="w-2.5 h-2.5" />
                <span>{bi('待改进', 'Needs change', lang)}</span>
              </span>
            )}
            {hasCoords && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[10.5px] font-mono text-[var(--rok-text-muted)]">
                <MapPin className="w-2.5 h-2.5 text-[var(--rok-blue-accent)]" />
                <span>
                  {feedback.xPct!.toFixed(1)}%, {feedback.yPct!.toFixed(1)}%
                </span>
              </span>
            )}
            {feedback.selector && (
              <code className="px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[10.5px] font-mono text-[var(--rok-text-muted)] truncate max-w-[220px]">
                {feedback.selector}
              </code>
            )}
            <span className="text-[10.5px] font-mono text-[var(--rok-text-muted)]/75 truncate">
              {feedback.canvasId}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
};
