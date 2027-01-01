import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  ExternalLink,
  Globe,
  LayoutGrid,
  Loader2,
  Lock,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Plug,
  RefreshCw,
  Share2,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  X,
} from 'lucide-react';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi } from '@/lib/i18n';
import { selectEffectiveTheme, useSessionStore } from '@/stores/session-store';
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
  requiredConnectors: string[];
}

interface CanvasAnnotationItem {
  id: string;
  canvasId: string;
  userId: string;
  xPct: number;
  yPct: number;
  selector: string;
  comment: string;
  status: 'open' | 'resolved';
  createdAtMs: number;
}

type AnnotationSentiment = 'neutral' | 'like' | 'dislike';

interface AnnotationRectPct {
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
}

function parseRectFromSelector(selector?: string): AnnotationRectPct | null {
  if (!selector) return null;
  const m = /^rect:([0-9.]+),([0-9.]+),([0-9.]+),([0-9.]+)$/.exec(selector.trim());
  if (!m) return null;
  const xPct = Number(m[1]);
  const yPct = Number(m[2]);
  const wPct = Number(m[3]);
  const hPct = Number(m[4]);
  if (![xPct, yPct, wPct, hPct].every(Number.isFinite) || wPct <= 0 || hPct <= 0) return null;
  return { xPct, yPct, wPct, hPct };
}

function parseSentimentFromComment(raw: string): { sentiment: AnnotationSentiment; body: string } {
  const t = (raw ?? '').trim();
  if (t.startsWith('[👍]')) return { sentiment: 'like', body: t.slice(4).trim() };
  if (t.startsWith('[👎]')) return { sentiment: 'dislike', body: t.slice(4).trim() };
  return { sentiment: 'neutral', body: t };
}

function formatCommentWithSentiment(body: string, sentiment: AnnotationSentiment): string {
  const clean = body.trim();
  if (sentiment === 'like') return `[👍] ${clean}`;
  if (sentiment === 'dislike') return `[👎] ${clean}`;
  return clean;
}

const SELECTION_BRIDGE_SCRIPT = `<script>(function(){try{document.addEventListener('mouseup',function(){var s=window.getSelection();var t=s?String(s.toString()||'').trim():'';if(!t){window.parent&&window.parent.postMessage({type:'rokbot-canvas-selection',text:''},'*');return;}var r=s.rangeCount>0?s.getRangeAt(0).getBoundingClientRect():null;var vw=Math.max(1,window.innerWidth||document.documentElement.clientWidth||1);var vh=Math.max(1,window.innerHeight||document.documentElement.clientHeight||1);window.parent&&window.parent.postMessage({type:'rokbot-canvas-selection',text:t.slice(0,240),rectPct:r?{xPct:Math.max(0,Math.min(100,r.left/vw*100)),yPct:Math.max(0,Math.min(100,r.top/vh*100)),wPct:Math.max(1,Math.min(100,r.width/vw*100)),hPct:Math.max(1,Math.min(100,r.height/vh*100))}:null},'*');});}catch(e){}})();</script>`;

export function injectSelectionBridge(html: string): string {
  if (!html) return html;
  const closeBodyRe = /<\/body\s*>/gi;
  let lastMatch: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = closeBodyRe.exec(html)) !== null) {
    lastMatch = match;
  }
  if (lastMatch) {
    const idx = lastMatch.index;
    return `${html.slice(0, idx)}${SELECTION_BRIDGE_SCRIPT}${html.slice(idx)}`;
  }
  return `${html}${SELECTION_BRIDGE_SCRIPT}`;
}

interface AnnotationCluster {
  key: string;
  xPct: number;
  yPct: number;
  members: Array<{ ann: CanvasAnnotationItem; index: number }>;
}

function clusterAnnotations(items: readonly CanvasAnnotationItem[], thresholdPct = 3.2): AnnotationCluster[] {
  const clusters: AnnotationCluster[] = [];
  items.forEach((ann, index) => {
    const existing = clusters.find(
      (c) => Math.abs(c.xPct - ann.xPct) < thresholdPct && Math.abs(c.yPct - ann.yPct) < thresholdPct,
    );
    if (existing) {
      existing.members.push({ ann, index });
    } else {
      clusters.push({ key: ann.id, xPct: ann.xPct, yPct: ann.yPct, members: [{ ann, index }] });
    }
  });
  return clusters;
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
  const effectiveTheme = useSessionStore(selectEffectiveTheme);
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
    requiredConnectors: [],
  }));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [missingConnectors, setMissingConnectors] = useState<string[]>([]);
  const [annotateMode, setAnnotateMode] = useState(false);
  const [annotations, setAnnotations] = useState<CanvasAnnotationItem[]>([]);
  const [draftPin, setDraftPin] = useState<{
    xPct: number;
    yPct: number;
    rect?: AnnotationRectPct;
    selector?: string;
    quote?: string;
  } | null>(null);
  const [draftComment, setDraftComment] = useState('');
  const [draftSentiment, setDraftSentiment] = useState<AnnotationSentiment>('neutral');
  const [dragOrigin, setDragOrigin] = useState<{ x: number; y: number; xPct: number; yPct: number } | null>(null);
  const [dragBox, setDragBox] = useState<AnnotationRectPct | null>(null);
  const [activeClusterKey, setActiveClusterKey] = useState<string | null>(null);
  const [selectionHint, setSelectionHint] = useState<{ text: string; rectPct?: AnnotationRectPct | null } | null>(null);
  const [annBusy, setAnnBusy] = useState(false);
  const shareRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const pointerHandledRef = useRef(false);
  const openConnectors = useUiStore((s) => s.openConnectors);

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
      const requiredConnectors = Array.isArray(row.requiredConnectors)
        ? row.requiredConnectors.map((x) => String(x).toLowerCase()).filter(Boolean)
        : [];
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
        requiredConnectors,
      });
      if (requiredConnectors.length > 0 && typeof api.listConnectors === 'function') {
        void api
          .listConnectors()
          .then((conns) => {
            const list = Array.isArray(conns) ? (conns as Array<Record<string, unknown>>) : [];
            const connected = new Set<string>();
            for (const c of list) {
              const st = String(c.status ?? '').toLowerCase();
              const isOk = c.enabled !== false && st !== 'error' && st !== 'expired' && st !== 'needs_reconnect';
              if (!isOk) continue;
              if (typeof c.catalogId === 'string') connected.add(c.catalogId.toLowerCase());
              if (typeof c.id === 'string') connected.add(c.id.toLowerCase());
            }
            setMissingConnectors(requiredConnectors.filter((id) => !connected.has(id)));
          })
          .catch(() => setMissingConnectors(requiredConnectors));
      } else {
        setMissingConnectors([]);
      }
      if (typeof api.listCanvasAnnotations === 'function') {
        void api
          .listCanvasAnnotations(canvasId)
          .then((anns) => setAnnotations(anns))
          .catch(() => setAnnotations([]));
      }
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
      requiredConnectors: [],
    });
    setMissingConnectors([]);
    setAnnotations([]);
    setAnnotateMode(false);
    setDraftPin(null);
    setDraftComment('');
    setDraftSentiment('neutral');
    setDragOrigin(null);
    setDragBox(null);
    setActiveClusterKey(null);
    setSelectionHint(null);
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

  useEffect(() => {
    if (!open) return;
    const onMessage = (ev: MessageEvent) => {
      const iframeWin = iframeRef.current?.contentWindow;
      if (!iframeWin || ev.source !== iframeWin) return;
      const data = ev.data as { type?: string; text?: string; rectPct?: AnnotationRectPct | null } | null;
      if (!data || data.type !== 'rokbot-canvas-selection') return;
      const text = typeof data.text === 'string' ? data.text.trim() : '';
      if (!text) {
        setSelectionHint(null);
        return;
      }
      setSelectionHint({ text, rectPct: data.rectPct ?? null });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [open]);

  const srcDoc = useMemo(
    () => (meta.html ? injectSelectionBridge(buildSandboxedHtmlSrcDoc(meta.html, effectiveTheme)) : undefined),
    [meta.html, effectiveTheme],
  );
  const clusters = useMemo(() => clusterAnnotations(annotations), [annotations]);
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
      await copyTextToClipboard(fullShareUrl);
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

            {canManageCanvas && (
              <button
                type="button"
                data-testid="canvas-annotate-toggle-btn"
                aria-pressed={annotateMode}
                onClick={() => {
                  setAnnotateMode((v) => !v);
                  setDraftPin(null);
                  setDraftComment('');
                }}
                className={`h-8 px-2.5 rounded-full border text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition ${
                  annotateMode
                    ? 'bg-[var(--rok-blue-accent)]/12 border-[var(--rok-blue-accent)] text-[var(--rok-blue-accent)]'
                    : 'border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
                }`}
              >
                <MessageSquarePlus className="w-3.5 h-3.5" />
                <span>{bi('批注', 'Annotate', lang)}</span>
                {annotations.filter((a) => a.status === 'open').length > 0 && (
                  <span className="px-1.5 py-0.2 rounded-full bg-[var(--rok-blue-accent)] text-white text-[10px] font-semibold">
                    {annotations.filter((a) => a.status === 'open').length}
                  </span>
                )}
              </button>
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

        {/* Missing connector inline banner */}
        {missingConnectors.length > 0 && (
          <div
            data-testid="canvas-missing-connector-banner"
            className="px-4 py-2 bg-amber-500/12 border-b border-amber-500/30 text-amber-800 dark:text-amber-200 flex items-center justify-between gap-3 text-[12px] shrink-0"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span className="truncate">
                {bi(
                  `此画布需要以下连接器才能正常获取实时数据：${missingConnectors.join('、')}`,
                  `This canvas requires disconnected connector(s): ${missingConnectors.join(', ')}`,
                  lang,
                )}
              </span>
            </div>
            <button
              type="button"
              data-testid="canvas-connect-missing-btn"
              onClick={() => {
                onClose();
                openConnectors('catalog');
              }}
              className="h-7 px-3 rounded-full bg-amber-600 hover:bg-amber-700 text-white text-[11.5px] font-semibold inline-flex items-center gap-1 shrink-0 cursor-pointer transition"
            >
              <Plug className="w-3 h-3" />
              <span>{bi('去连接', 'Connect', lang)}</span>
            </button>
          </div>
        )}

        {/* Full-height sandboxed Canvas Stage */}
        <div className="flex-1 min-h-0 flex relative bg-white overflow-hidden">
          <div className="flex-1 min-w-0 relative">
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
              ref={iframeRef}
              key={`canvas-modal-srcdoc-${meta.id}-${effectiveTheme}`}
              data-testid="canvas-preview-iframe"
              title={meta.title}
              sandbox="allow-scripts"
              srcDoc={srcDoc}
              className="w-full h-full border-0 bg-white"
            />
          ) : resolvedFrameUrl && !canManageCanvas ? (
            <iframe
              ref={iframeRef}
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

          {/* Floating text-selection annotation prompt (`commentOnSelection`) */}
          {selectionHint && !draftPin && (
            <button
              type="button"
              data-testid="canvas-selection-comment-pill"
              onClick={() => {
                const r = selectionHint.rectPct;
                setAnnotateMode(true);
                setActiveClusterKey(null);
                setDraftPin({
                  xPct: r ? r.xPct + r.wPct / 2 : 50,
                  yPct: r ? r.yPct + r.hPct / 2 : 50,
                  ...(r ? { rect: r } : {}),
                  selector: `text:${selectionHint.text.slice(0, 80)}`,
                  quote: selectionHint.text,
                });
                setDraftComment('');
                setDraftSentiment('neutral');
                setSelectionHint(null);
              }}
              className="absolute bottom-4 left-1/2 -translate-x-1/2 z-30 h-9 px-3.5 rounded-full bg-[#18181B] dark:bg-white text-white dark:text-[#18181B] shadow-xl text-[12px] font-medium flex items-center gap-2 cursor-pointer max-w-[82%]"
            >
              <MessageSquarePlus className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">
                {bi(`批注选中文字：“${selectionHint.text}”`, `Comment on: "${selectionHint.text}"`, lang)}
              </span>
            </button>
          )}

          {/* Annotation pin & drag-region overlay */}
          {annotateMode && (
            <div
              data-testid="canvas-annotation-overlay"
              onPointerDown={(e) => {
                if ((e.target as HTMLElement).closest('[data-ann-interactive="true"]')) return;
                if (e.button !== 0) return;
                const rect = e.currentTarget.getBoundingClientRect();
                const xPct = Math.max(0, Math.min(100, ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100));
                const yPct = Math.max(0, Math.min(100, ((e.clientY - rect.top) / Math.max(1, rect.height)) * 100));
                setDragOrigin({ x: e.clientX, y: e.clientY, xPct, yPct });
                setDragBox(null);
                setActiveClusterKey(null);
              }}
              onPointerMove={(e) => {
                if (!dragOrigin) return;
                const dist = Math.hypot(e.clientX - dragOrigin.x, e.clientY - dragOrigin.y);
                if (dist < 12) return;
                const rect = e.currentTarget.getBoundingClientRect();
                const curXPct = Math.max(0, Math.min(100, ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100));
                const curYPct = Math.max(0, Math.min(100, ((e.clientY - rect.top) / Math.max(1, rect.height)) * 100));
                setDragBox({
                  xPct: Math.min(dragOrigin.xPct, curXPct),
                  yPct: Math.min(dragOrigin.yPct, curYPct),
                  wPct: Math.abs(curXPct - dragOrigin.xPct),
                  hPct: Math.abs(curYPct - dragOrigin.yPct),
                });
              }}
              onPointerUp={(e) => {
                if (!dragOrigin) return;
                pointerHandledRef.current = true;
                const dist = Math.hypot(e.clientX - dragOrigin.x, e.clientY - dragOrigin.y);
                const finalBox = dragBox;
                const origin = dragOrigin;
                setDragOrigin(null);
                setDragBox(null);
                if (dist >= 12 && finalBox && finalBox.wPct > 0.5 && finalBox.hPct > 0.5) {
                  const sel = `rect:${finalBox.xPct.toFixed(1)},${finalBox.yPct.toFixed(1)},${finalBox.wPct.toFixed(1)},${finalBox.hPct.toFixed(1)}`;
                  setDraftPin({
                    xPct: finalBox.xPct + finalBox.wPct / 2,
                    yPct: finalBox.yPct + finalBox.hPct / 2,
                    rect: finalBox,
                    selector: sel,
                  });
                } else {
                  setDraftPin({ xPct: origin.xPct, yPct: origin.yPct });
                }
                setDraftComment('');
                setDraftSentiment('neutral');
              }}
              onClick={(e) => {
                if (pointerHandledRef.current) {
                  pointerHandledRef.current = false;
                  return;
                }
                if ((e.target as HTMLElement).closest('[data-ann-interactive="true"]')) return;
                const rect = e.currentTarget.getBoundingClientRect();
                const xPct = Math.max(0, Math.min(100, ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100));
                const yPct = Math.max(0, Math.min(100, ((e.clientY - rect.top) / Math.max(1, rect.height)) * 100));
                setActiveClusterKey(null);
                setDraftPin({ xPct, yPct });
                setDraftComment('');
                setDraftSentiment('neutral');
              }}
              className="absolute inset-0 z-20 cursor-crosshair bg-sky-500/[0.04]"
            >
              {/* Saved region boxes */}
              {annotations.map((ann) => {
                const box = parseRectFromSelector(ann.selector);
                if (!box) return null;
                return (
                  <div
                    key={`box-${ann.id}`}
                    style={{
                      left: `${box.xPct}%`,
                      top: `${box.yPct}%`,
                      width: `${box.wPct}%`,
                      height: `${box.hPct}%`,
                    }}
                    className={`absolute pointer-events-none rounded-[4px] border-2 border-dashed ${
                      ann.status === 'resolved'
                        ? 'border-emerald-500/70 bg-emerald-500/10'
                        : 'border-[var(--rok-blue-accent)] bg-[var(--rok-blue-accent)]/10'
                    }`}
                  />
                );
              })}

              {/* Active drag preview box */}
              {(dragBox || draftPin?.rect) && (() => {
                const b = dragBox ?? draftPin!.rect!;
                return (
                  <div
                    data-testid="canvas-annotation-drag-box"
                    style={{
                      left: `${b.xPct}%`,
                      top: `${b.yPct}%`,
                      width: `${b.wPct}%`,
                      height: `${b.hPct}%`,
                    }}
                    className="absolute pointer-events-none rounded-[4px] border-2 border-dashed border-[var(--rok-blue-accent)] bg-[var(--rok-blue-accent)]/15"
                  />
                );
              })()}

              {/* Clustered annotation pins */}
              {clusters.map((cluster) => {
                const isCluster = cluster.members.length > 1;
                const first = cluster.members[0]!;
                const allResolved = cluster.members.every((m) => m.ann.status === 'resolved');
                const isOpen = activeClusterKey === cluster.key;
                return (
                  <div
                    key={cluster.key}
                    data-ann-interactive="true"
                    style={{ left: `${cluster.xPct}%`, top: `${cluster.yPct}%` }}
                    className="absolute -translate-x-1/2 -translate-y-1/2 z-25"
                  >
                    <button
                      type="button"
                      data-testid={`canvas-annotation-pin-${cluster.key}`}
                      title={parseSentimentFromComment(first.ann.comment).body}
                      onClick={(e) => {
                        e.stopPropagation();
                        setDraftPin(null);
                        setActiveClusterKey(isOpen ? null : cluster.key);
                      }}
                      className={`w-6 h-6 rounded-full text-[11px] font-bold flex items-center justify-center shadow-md border-2 border-white cursor-pointer transition-transform hover:scale-110 ${
                        allResolved
                          ? 'bg-emerald-500 text-white opacity-80'
                          : 'bg-[var(--rok-blue-accent)] text-white'
                      }`}
                    >
                      {isCluster ? cluster.members.length : first.index + 1}
                    </button>

                    {/* In-place cluster/pin popover */}
                    {isOpen && (
                      <div
                        data-testid="canvas-annotation-popover"
                        className="absolute left-7 top-0 w-64 p-2.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] shadow-xl space-y-2 z-40 cursor-default"
                      >
                        {cluster.members.map(({ ann, index }) => {
                          const parsed = parseSentimentFromComment(ann.comment);
                          return (
                            <div key={ann.id} className="space-y-1 border-b last:border-b-0 border-[var(--rok-border-subtle)] pb-1.5 last:pb-0">
                              <div className="flex items-center justify-between gap-1 text-[11px]">
                                <span className="font-semibold flex items-center gap-1 text-[var(--rok-text-primary)]">
                                  <span>#{index + 1}</span>
                                  {parsed.sentiment === 'like' && <ThumbsUp className="w-3 h-3 text-emerald-500" />}
                                  {parsed.sentiment === 'dislike' && <ThumbsDown className="w-3 h-3 text-rose-500" />}
                                </span>
                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const next = ann.status === 'resolved' ? 'open' : 'resolved';
                                      void api
                                        .updateCanvasAnnotationStatus(meta.id, ann.id, next)
                                        .then((res) => {
                                          if (res?.annotation) {
                                            setAnnotations((prev) => prev.map((a) => (a.id === ann.id ? res.annotation : a)));
                                          }
                                        })
                                        .catch(() => undefined);
                                    }}
                                    className="px-1.5 py-0.5 rounded bg-[var(--rok-bg-surface-2)] text-[10px] text-[var(--rok-text-secondary)] cursor-pointer"
                                  >
                                    {ann.status === 'resolved' ? bi('重开', 'Reopen', lang) : bi('解决', 'Resolve', lang)}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      void api
                                        .deleteCanvasAnnotation(meta.id, ann.id)
                                        .then(() => {
                                          setAnnotations((prev) => prev.filter((a) => a.id !== ann.id));
                                          if (cluster.members.length <= 1) setActiveClusterKey(null);
                                        })
                                        .catch(() => undefined);
                                    }}
                                    className="w-5 h-5 rounded hover:bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] flex items-center justify-center cursor-pointer"
                                  >
                                    <Trash2 className="w-3 h-3" />
                                  </button>
                                </div>
                              </div>
                              <p className="m-0 text-[12px] text-[var(--rok-text-secondary)] whitespace-pre-wrap">{parsed.body}</p>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}

              {draftPin && (
                <div
                  data-ann-interactive="true"
                  style={{
                    left: `${Math.min(70, Math.max(4, draftPin.xPct))}%`,
                    top: `${Math.min(68, Math.max(4, draftPin.yPct))}%`,
                  }}
                  className="absolute z-30 w-72 p-2.5 rounded-[14px] bg-[var(--rok-bg-card)] border border-[var(--rok-border)] shadow-xl space-y-2 cursor-default"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-[var(--rok-text-muted)]">
                      {draftPin.quote
                        ? bi('划词批注', 'Text comment', lang)
                        : draftPin.rect
                          ? bi(`框选批注 (${draftPin.rect.wPct.toFixed(0)}%×${draftPin.rect.hPct.toFixed(0)}%)`, `Area (${draftPin.rect.wPct.toFixed(0)}%×${draftPin.rect.hPct.toFixed(0)}%)`, lang)
                          : `${bi('添加批注', 'Add annotation', lang)} (${draftPin.xPct.toFixed(0)}%, ${draftPin.yPct.toFixed(0)}%)`}
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        data-testid="canvas-sentiment-like-btn"
                        aria-pressed={draftSentiment === 'like'}
                        onClick={() => setDraftSentiment((s) => (s === 'like' ? 'neutral' : 'like'))}
                        className={`w-6 h-6 rounded-full flex items-center justify-center cursor-pointer transition ${
                          draftSentiment === 'like'
                            ? 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-400'
                            : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                        }`}
                        title={bi('喜欢此处', 'Looks good', lang)}
                      >
                        <ThumbsUp className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        data-testid="canvas-sentiment-dislike-btn"
                        aria-pressed={draftSentiment === 'dislike'}
                        onClick={() => setDraftSentiment((s) => (s === 'dislike' ? 'neutral' : 'dislike'))}
                        className={`w-6 h-6 rounded-full flex items-center justify-center cursor-pointer transition ${
                          draftSentiment === 'dislike'
                            ? 'bg-rose-500/20 text-rose-600 dark:text-rose-400'
                            : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)]'
                        }`}
                        title={bi('需要修改', 'Needs change', lang)}
                      >
                        <ThumbsDown className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                  {draftPin.quote && (
                    <div className="px-2 py-1 rounded bg-[var(--rok-bg-surface-2)] text-[11px] text-[var(--rok-text-secondary)] italic truncate">
                      “{draftPin.quote}”
                    </div>
                  )}
                  <textarea
                    rows={2}
                    autoFocus
                    data-testid="canvas-annotation-input"
                    value={draftComment}
                    onChange={(e) => setDraftComment(e.target.value)}
                    placeholder={bi('描述要修改的内容…', 'Describe what to change…', lang)}
                    className="w-full p-2 rounded-lg bg-[var(--rok-bg-surface-2)] text-[12px] text-[var(--rok-text-primary)] outline-none"
                  />
                  <div className="flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setDraftPin(null);
                        setDraftComment('');
                        setDraftSentiment('neutral');
                      }}
                      className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] cursor-pointer"
                    >
                      {bi('取消', 'Cancel', lang)}
                    </button>
                    <button
                      type="button"
                      data-testid="canvas-annotation-save-btn"
                      disabled={annBusy || (!draftComment.trim() && draftSentiment === 'neutral')}
                      onClick={() => {
                        if (!draftPin) return;
                        const textBody = draftComment.trim() || (draftSentiment === 'like' ? bi('此处很棒', 'Looks good here', lang) : bi('此处需改进', 'Needs improvement here', lang));
                        const formatted = formatCommentWithSentiment(textBody, draftSentiment);
                        setAnnBusy(true);
                        void api
                          .createCanvasAnnotation(meta.id, {
                            xPct: draftPin.xPct,
                            yPct: draftPin.yPct,
                            selector: draftPin.selector,
                            comment: formatted,
                            sendToBot: false,
                          })
                          .then((res) => {
                            if (res?.annotation) setAnnotations((prev) => [...prev, res.annotation]);
                            setDraftPin(null);
                            setDraftComment('');
                            setDraftSentiment('neutral');
                          })
                          .catch((err) => pushToast(err instanceof Error ? err.message : String(err), 'danger'))
                          .finally(() => setAnnBusy(false));
                      }}
                      className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] hover:bg-[var(--rok-border)] text-[11px] font-medium cursor-pointer disabled:opacity-40"
                    >
                      {bi('保存', 'Save', lang)}
                    </button>
                    <button
                      type="button"
                      data-testid="canvas-annotation-send-btn"
                      disabled={annBusy || (!draftComment.trim() && draftSentiment === 'neutral')}
                      onClick={() => {
                        if (!draftPin) return;
                        const textBody = draftComment.trim() || (draftSentiment === 'like' ? bi('此处很棒', 'Looks good here', lang) : bi('此处需改进', 'Needs improvement here', lang));
                        const formatted = formatCommentWithSentiment(textBody, draftSentiment);
                        setAnnBusy(true);
                        void api
                          .createCanvasAnnotation(meta.id, {
                            xPct: draftPin.xPct,
                            yPct: draftPin.yPct,
                            selector: draftPin.selector,
                            comment: formatted,
                            sendToBot: true,
                          })
                          .then((res) => {
                            if (res?.annotation) setAnnotations((prev) => [...prev, res.annotation]);
                            setDraftPin(null);
                            setDraftComment('');
                            setDraftSentiment('neutral');
                            pushToast(bi('已发送批注给 Bot 修改', 'Feedback sent to Bot', lang), 'success');
                          })
                          .catch((err) => pushToast(err instanceof Error ? err.message : String(err), 'danger'))
                          .finally(() => setAnnBusy(false));
                      }}
                      className="h-7 px-2.5 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11px] font-semibold cursor-pointer disabled:opacity-40"
                    >
                      {bi('发给 Bot', 'Send to Bot', lang)}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          </div>

          {annotateMode && annotations.length > 0 && (
            <aside
              data-testid="canvas-annotations-panel"
              className="w-64 shrink-0 border-l border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] overflow-y-auto p-3 space-y-2"
            >
              <div className="text-[12px] font-semibold text-[var(--rok-text-primary)]">
                {bi(`批注列表 (${annotations.length})`, `Annotations (${annotations.length})`, lang)}
              </div>
              {annotations.map((ann, idx) => (
                <div
                  key={ann.id}
                  className="p-2.5 rounded-[12px] bg-[var(--rok-bg-surface-2)]/70 border border-[var(--rok-border-subtle)] space-y-1.5 text-[12px]"
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="font-semibold text-[var(--rok-text-primary)]">#{idx + 1}</span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          const next = ann.status === 'resolved' ? 'open' : 'resolved';
                          void api
                            .updateCanvasAnnotationStatus(meta.id, ann.id, next)
                            .then((res) => {
                              if (res?.annotation) {
                                setAnnotations((prev) => prev.map((a) => (a.id === ann.id ? res.annotation : a)));
                              }
                            })
                            .catch(() => undefined);
                        }}
                        className="px-1.5 py-0.5 rounded bg-[var(--rok-bg-card)] text-[10.5px] text-[var(--rok-text-secondary)] cursor-pointer"
                      >
                        {ann.status === 'resolved' ? bi('已解决', 'Resolved', lang) : bi('标为解决', 'Resolve', lang)}
                      </button>
                      <button
                        type="button"
                        aria-label={bi('删除批注', 'Delete annotation', lang)}
                        onClick={() => {
                          void api
                            .deleteCanvasAnnotation(meta.id, ann.id)
                            .then(() => setAnnotations((prev) => prev.filter((a) => a.id !== ann.id)))
                            .catch(() => undefined);
                        }}
                        className="w-5 h-5 rounded hover:bg-[var(--rok-bg-card)] text-[var(--rok-text-muted)] flex items-center justify-center cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                  <p className="m-0 text-[var(--rok-text-secondary)] whitespace-pre-wrap">{ann.comment}</p>
                </div>
              ))}
            </aside>
          )}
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
