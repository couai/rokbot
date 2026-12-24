import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Globe,
  LayoutGrid,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  RefreshCw,
  Share2,
  X,
} from 'lucide-react';
import { bi } from '@/lib/i18n';
import { resolveEffectiveTheme } from '@/lib/theme';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { api } from '@/transport';
import { buildSandboxedHtmlSrcDoc } from '@/components/chat/AttachmentPreview';

export interface CanvasViewerModalProps {
  open: boolean;
  canvasId: string;
  initialTitle?: string;
  initialHtml?: string;
  initialUrl?: string;
  onClose: () => void;
  onUpdated?: () => void;
}

interface LoadedCanvasState {
  id: string;
  title: string;
  html: string;
  visibility: 'private' | 'public';
  version: number;
  publicUrl: string | null;
  appUrl: string | null;
}

function resolveFullUrl(raw: string, gatewayUrl?: string | null): string {
  if (/^https?:\/\//i.test(raw)) return raw;
  const base =
    gatewayUrl?.replace(/\/+$/, '') ||
    (typeof window !== 'undefined' && window.location.protocol.startsWith('http')
      ? window.location.origin
      : '');
  return base ? `${base}${raw.startsWith('/') ? raw : `/${raw}`}` : raw;
}

function safeDownloadFilename(title: string): string {
  const cleaned = title.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'canvas';
  return cleaned.toLowerCase().endsWith('.html') ? cleaned : `${cleaned}.html`;
}

export const CanvasViewerModal: React.FC<CanvasViewerModalProps> = ({
  open,
  canvasId,
  initialTitle,
  initialHtml,
  initialUrl,
  onClose,
  onUpdated,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const appearance = useSessionStore((s) => s.appearance);
  const effectiveTheme = resolveEffectiveTheme(appearance);
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const pushToast = useUiStore((s) => s.pushToast);
  const taskProgressRevision = useUiStore((s) => s.taskProgressRevision);

  const [meta, setMeta] = useState<LoadedCanvasState>(() => ({
    id: canvasId,
    title: initialTitle || 'Interactive Canvas',
    html: initialHtml || '',
    visibility: 'private',
    version: 1,
    publicUrl: null,
    appUrl: initialUrl || null,
  }));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const shareRef = useRef<HTMLDivElement>(null);

  const canManageCanvas = /^(?:[0-9a-f-]{36}|cnv-[A-Za-z0-9-]+)$/i.test(canvasId);

  const loadCanvas = useCallback(async () => {
    if (!canManageCanvas) {
      setMeta((prev) => ({
        ...prev,
        id: canvasId,
        title: initialTitle || prev.title,
        html: initialHtml || prev.html,
        appUrl: initialUrl || prev.appUrl,
      }));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await api.getCanvas(canvasId);
      const row = ((res as { canvas?: Record<string, unknown> }).canvas ?? res) as Record<string, unknown>;
      let html = typeof row.html === 'string' ? row.html : initialHtml || '';
      if (!html && typeof api.getCanvasFrameHtml === 'function') {
        html = await api.getCanvasFrameHtml(canvasId).catch(() => '');
      }
      setMeta({
        id: String(row.id || canvasId),
        title: String(row.title || initialTitle || 'Interactive Canvas'),
        html,
        visibility: row.visibility === 'public' ? 'public' : 'private',
        version: Number(row.version ?? 1) || 1,
        publicUrl: typeof row.publicUrl === 'string' && row.publicUrl ? row.publicUrl : null,
        appUrl:
          typeof row.appUrl === 'string' && row.appUrl
            ? row.appUrl
            : initialUrl || `/canvas/app/${encodeURIComponent(canvasId)}`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : bi('画布加载失败', 'Failed to load canvas', lang));
    } finally {
      setLoading(false);
    }
  }, [canManageCanvas, canvasId, initialHtml, initialTitle, initialUrl, lang]);

  useEffect(() => {
    if (!open) {
      setShareOpen(false);
      setFullscreen(false);
      return;
    }
    setMeta({
      id: canvasId,
      title: initialTitle || 'Interactive Canvas',
      html: initialHtml || '',
      visibility: 'private',
      version: 1,
      publicUrl: null,
      appUrl: initialUrl || null,
    });
    void loadCanvas();
  }, [open, canvasId, initialTitle, initialHtml, initialUrl, loadCanvas]);

  useEffect(() => {
    if (!open || taskProgressRevision === 0) return;
    void loadCanvas();
  }, [open, taskProgressRevision, loadCanvas]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (shareOpen) {
          setShareOpen(false);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, shareOpen, onClose]);

  useEffect(() => {
    if (!shareOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (shareRef.current && !shareRef.current.contains(e.target as Node)) {
        setShareOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [shareOpen]);

  const srcDoc = useMemo(
    () => (meta.html ? buildSandboxedHtmlSrcDoc(meta.html, effectiveTheme) : undefined),
    [meta.html, effectiveTheme],
  );
  const resolvedFrameUrl = meta.appUrl ? api.transport.assetUrl(meta.appUrl) : undefined;
  const fullShareUrl = meta.publicUrl ? resolveFullUrl(meta.publicUrl, activeAccount?.gatewayUrl) : null;

  const handleSetVisibility = async (nextVis: 'private' | 'public') => {
    if (!canManageCanvas || shareBusy || meta.visibility === nextVis) return;
    setShareBusy(true);
    try {
      const res = await api.setCanvasVisibility(meta.id, nextVis);
      const row = ((res as { canvas?: Record<string, unknown> }).canvas ?? res) as Record<string, unknown>;
      const nextPublicUrl =
        nextVis === 'public' && typeof row.publicUrl === 'string' && row.publicUrl ? row.publicUrl : null;
      setMeta((prev) => ({
        ...prev,
        visibility: row.visibility === 'public' ? 'public' : nextVis,
        publicUrl: nextPublicUrl,
      }));
      onUpdated?.();
      pushToast(
        nextVis === 'public'
          ? bi('已生成公开分享链接', 'Public share link created', lang)
          : bi('已设为仅自己可见', 'Canvas set to private', lang),
        'success',
      );
    } catch (err) {
      pushToast(
        err instanceof Error ? err.message : bi('更新分享权限失败', 'Failed to update share access', lang),
        'danger',
      );
    } finally {
      setShareBusy(false);
    }
  };

  const handleCopyShareLink = async () => {
    if (!fullShareUrl) return;
    try {
      await navigator.clipboard?.writeText(fullShareUrl);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1600);
      pushToast(bi('已复制分享链接', 'Share link copied', lang), 'success');
    } catch {
      pushToast(bi('复制失败', 'Copy failed', lang), 'danger');
    }
  };

  const handleDownloadHtml = () => {
    if (!meta.html) return;
    const blob = new Blob([meta.html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = safeDownloadFilename(meta.title);
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  if (!open) return null;

  const modalNode = (
    <div
      data-testid="canvas-interactive-modal"
      className="rok-modal-backdrop fixed inset-0 z-[100] bg-black/55 backdrop-blur-[3px] flex items-center justify-center p-3 sm:p-5"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={meta.title}
        className={`rok-modal-pop flex flex-col overflow-hidden bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] shadow-2xl transition-all duration-200 ${
          fullscreen
            ? 'w-[98vw] h-[94vh] rounded-[18px]'
            : 'w-[1120px] max-w-[94vw] h-[86vh] rounded-[22px]'
        }`}
      >
        {/* Official-style 52px Canvas Stage Toolbar */}
        <header className="h-[52px] px-3.5 sm:px-4 border-b border-[var(--rok-border-subtle)] flex items-center justify-between gap-3 shrink-0 bg-[var(--rok-bg-card)]">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-7 h-7 rounded-[9px] bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] flex items-center justify-center text-[var(--rok-text-primary)] shrink-0">
              <LayoutGrid className="w-3.5 h-3.5" />
            </span>
            <h2 className="text-[14.5px] font-semibold text-[var(--rok-text-primary)] truncate">
              {meta.title}
            </h2>
            {canManageCanvas && (
              <>
                <span className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium text-[var(--rok-text-secondary)] shrink-0">
                  {meta.visibility === 'public' ? (
                    <>
                      <Globe className="w-3 h-3" />
                      <span>{bi('公开链接', 'Public', lang)}</span>
                    </>
                  ) : (
                    <>
                      <Lock className="w-3 h-3" />
                      <span>{bi('仅自己可见', 'Private', lang)}</span>
                    </>
                  )}
                </span>
                <span className="hidden md:inline text-[11px] font-mono text-[var(--rok-text-muted)] shrink-0">
                  v{meta.version}
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {/* Share button & popover modeled on official ArtifactShareMenu */}
            {canManageCanvas && (
              <div ref={shareRef} className="relative">
                <button
                  type="button"
                  data-testid="canvas-share-btn"
                  aria-expanded={shareOpen}
                  onClick={() => setShareOpen((o) => !o)}
                  className="h-8 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] hover:opacity-90 text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition"
                >
                  <Share2 className="w-3.5 h-3.5" />
                  <span>{bi('分享', 'Share', lang)}</span>
                </button>

                {shareOpen && (
                  <div
                    data-testid="canvas-share-popover"
                    className="rok-pop-glass rok-pop-spring absolute right-0 top-10 w-[310px] sm:w-[340px] rounded-[18px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] shadow-2xl p-3.5 z-50 space-y-3"
                  >
                    <div className="space-y-0.5">
                      <div className="text-[13px] font-semibold text-[var(--rok-text-primary)]">
                        {bi('分享访问权限', 'Share access', lang)}
                      </div>
                      <div className="text-[11.5px] text-[var(--rok-text-muted)]">
                        {bi('控制谁可以打开此交互式画布', 'Choose who can view this interactive canvas', lang)}
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <button
                        type="button"
                        data-testid="canvas-share-tier-private"
                        disabled={shareBusy}
                        onClick={() => void handleSetVisibility('private')}
                        className={`w-full p-2.5 rounded-[12px] border text-left flex items-start gap-2.5 cursor-pointer transition ${
                          meta.visibility === 'private'
                            ? 'border-[var(--rok-text-primary)] bg-[var(--rok-bg-surface-2)]'
                            : 'border-[var(--rok-border-subtle)] hover:bg-[var(--rok-bg-surface-2)]/60'
                        }`}
                      >
                        <Lock className="w-4 h-4 mt-0.5 text-[var(--rok-text-primary)] shrink-0" />
                        <div className="flex-1 min-w-0">
                          <div className="text-[12.5px] font-semibold text-[var(--rok-text-primary)]">
                            {bi('仅自己可见', 'Private', lang)}
                          </div>
                          <div className="text-[11px] text-[var(--rok-text-muted)] mt-0.5">
                            {bi('仅当前账户可以查看此画布', 'Only your account can access this canvas', lang)}
                          </div>
                        </div>
                        {meta.visibility === 'private' && (
                          <Check className="w-4 h-4 mt-0.5 text-[var(--rok-text-primary)] shrink-0" />
                        )}
                      </button>

                      <button
                        type="button"
                        data-testid="canvas-share-tier-public"
                        disabled={shareBusy}
                        onClick={() => void handleSetVisibility('public')}
                        className={`w-full p-2.5 rounded-[12px] border text-left flex items-start gap-2.5 cursor-pointer transition ${
                          meta.visibility === 'public'
                            ? 'border-[var(--rok-text-primary)] bg-[var(--rok-bg-surface-2)]'
                            : 'border-[var(--rok-border-subtle)] hover:bg-[var(--rok-bg-surface-2)]/60'
                        }`}
                      >
                        <Globe className="w-4 h-4 mt-0.5 text-[var(--rok-text-primary)] shrink-0" />
                        <div className="flex-1 min-w-0">
                          <div className="text-[12.5px] font-semibold text-[var(--rok-text-primary)]">
                            {bi('公开链接', 'Anyone with the link', lang)}
                          </div>
                          <div className="text-[11px] text-[var(--rok-text-muted)] mt-0.5">
                            {bi('任何获得链接的人均可浏览与交互', 'Anyone with the URL can view and interact', lang)}
                          </div>
                        </div>
                        {meta.visibility === 'public' && (
                          <Check className="w-4 h-4 mt-0.5 text-[var(--rok-text-primary)] shrink-0" />
                        )}
                      </button>
                    </div>

                    {meta.visibility === 'public' && fullShareUrl && (
                      <div className="pt-2 border-t border-[var(--rok-border-subtle)] space-y-2">
                        <div className="flex items-center gap-1.5">
                          <input
                            type="text"
                            readOnly
                            value={fullShareUrl}
                            data-testid="canvas-share-url-input"
                            onFocus={(e) => e.currentTarget.select()}
                            className="flex-1 min-w-0 h-8 px-2.5 rounded-[10px] bg-[var(--rok-bg-surface-2)] text-[11.5px] font-mono text-[var(--rok-text-secondary)] outline-none"
                          />
                          <button
                            type="button"
                            data-testid="canvas-copy-link-btn"
                            onClick={() => void handleCopyShareLink()}
                            className="h-8 px-2.5 rounded-[10px] bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0"
                          >
                            {copiedLink ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                            <span>{copiedLink ? bi('已复制', 'Copied', lang) : bi('复制', 'Copy', lang)}</span>
                          </button>
                        </div>
                        <a
                          href={fullShareUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)]"
                        >
                          <ExternalLink className="w-3 h-3" />
                          <span>{bi('在浏览器中打开', 'Open in browser', lang)}</span>
                        </a>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              data-testid="canvas-reload-btn"
              disabled={loading}
              onClick={() => void loadCanvas()}
              title={bi('刷新画布', 'Reload canvas', lang)}
              aria-label={bi('刷新画布', 'Reload canvas', lang)}
              className="w-8 h-8 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] flex items-center justify-center cursor-pointer transition disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>

            {meta.html && (
              <button
                type="button"
                data-testid="canvas-download-btn"
                onClick={handleDownloadHtml}
                title={bi('下载 HTML', 'Download HTML', lang)}
                aria-label={bi('下载 HTML', 'Download HTML', lang)}
                className="w-8 h-8 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] flex items-center justify-center cursor-pointer transition"
              >
                <Download className="w-3.5 h-3.5" />
              </button>
            )}

            <button
              type="button"
              data-testid="canvas-fullscreen-btn"
              onClick={() => setFullscreen((f) => !f)}
              title={fullscreen ? bi('退出全屏', 'Exit fullscreen', lang) : bi('全屏查看', 'Expand', lang)}
              aria-label={fullscreen ? bi('退出全屏', 'Exit fullscreen', lang) : bi('全屏查看', 'Expand', lang)}
              className="w-8 h-8 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] hover:text-[var(--rok-text-primary)] flex items-center justify-center cursor-pointer transition"
            >
              {fullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
            </button>

            <button
              type="button"
              data-testid="canvas-close-btn"
              onClick={onClose}
              title={bi('关闭', 'Close', lang)}
              aria-label={bi('关闭', 'Close', lang)}
              className="w-8 h-8 rounded-full hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] flex items-center justify-center cursor-pointer transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </header>

        {/* Full-height sandboxed Canvas Stage */}
        <div className="flex-1 min-h-0 relative bg-white">
          {loading && !srcDoc && (
            <div className="absolute inset-0 flex items-center justify-center bg-[var(--rok-bg-paper)] text-[var(--rok-text-muted)] gap-2 text-sm">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>{bi('正在加载交互画布…', 'Loading interactive canvas…', lang)}</span>
            </div>
          )}

          {error && !srcDoc ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[var(--rok-bg-paper)] text-[var(--rok-text-secondary)] p-6 text-center">
              <div className="text-sm font-medium">{error}</div>
              <button
                type="button"
                onClick={() => void loadCanvas()}
                className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold cursor-pointer"
              >
                {bi('重试', 'Retry', lang)}
              </button>
            </div>
          ) : srcDoc ? (
            <iframe
              key={`canvas-modal-srcdoc-${meta.id}-${effectiveTheme}`}
              data-testid="canvas-preview-iframe"
              title={meta.title}
              sandbox="allow-scripts"
              srcDoc={srcDoc}
              className="w-full h-full border-0 bg-white"
            />
          ) : resolvedFrameUrl && !canManageCanvas ? (
            <iframe
              key={`canvas-modal-url-${meta.id}`}
              data-testid="canvas-preview-iframe"
              title={meta.title}
              sandbox="allow-scripts"
              src={resolvedFrameUrl}
              className="w-full h-full border-0 bg-white"
            />
          ) : !loading ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[var(--rok-bg-paper)] text-[var(--rok-text-muted)] p-6 text-center">
              <div className="text-sm font-medium">
                {bi('画布内容暂不可用', 'Canvas content unavailable', lang)}
              </div>
              {canManageCanvas && (
                <button
                  type="button"
                  onClick={() => void loadCanvas()}
                  className="h-8 px-4 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-xs font-semibold cursor-pointer"
                >
                  {bi('重试', 'Retry', lang)}
                </button>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
};

/** Global listener so clicking any `canvas://cnv-...` Markdown link or CanvasPreviewCard opens the single viewer instance. */
export const GlobalCanvasViewerHost: React.FC = () => {
  const [target, setTarget] = useState<{
    canvasId: string;
    title?: string;
    html?: string;
    url?: string;
  } | null>(null);

  useEffect(() => {
    const onOpen = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{ canvasId?: string; title?: string; html?: string; url?: string }>
      ).detail;
      if (detail?.canvasId) {
        setTarget({
          canvasId: detail.canvasId,
          ...(detail.title ? { title: detail.title } : {}),
          ...(detail.html ? { html: detail.html } : {}),
          ...(detail.url ? { url: detail.url } : {}),
        });
      }
    };
    window.addEventListener('rokbot:open-canvas', onOpen);
    return () => window.removeEventListener('rokbot:open-canvas', onOpen);
  }, []);

  if (!target) return null;
  return (
    <CanvasViewerModal
      open
      canvasId={target.canvasId}
      initialTitle={target.title}
      initialHtml={target.html}
      initialUrl={target.url}
      onClose={() => setTarget(null)}
    />
  );
};
