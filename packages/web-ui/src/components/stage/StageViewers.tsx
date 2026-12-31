import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { unzipSync, strFromU8 } from 'fflate';
import {
  Check,
  Code,
  Copy,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  GitCompare,
  Globe,
  Lock,
  MessageSquarePlus,
  RefreshCw,
  Send,
  X,
} from 'lucide-react';
import type { CanvasMetadata } from '@rokbot/protocol';
import { copyTextToClipboard } from '@/lib/clipboard';
import { bi } from '@/lib/i18n';
import { getSafeHttpUrl, getSafeStageFrameUrl } from '@/lib/url-safety';
import { selectEffectiveTheme, useSessionStore } from '@/stores/session-store';
import { useUiStore, type StageItem } from '@/stores/ui-store';
import { api } from '@/transport';
import { MarkdownContent, renderMermaidSvgMarkup } from '@/components/chat/MarkdownContent';
import {
  buildSandboxedHtmlSrcDoc as buildInteractiveCanvasSrcDoc,
  createPdfBlobUrlFromBase64,
  fetchVerifiedPdfBlobUrl,
} from '@/components/chat/AttachmentPreview';

function base64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.includes(',') ? base64.split(',').pop() || '' : base64;
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export function extractDocxParagraphs(base64: string): string[] {
  try {
    const archive = unzipSync(base64ToUint8Array(base64));
    const docXmlBytes = archive['word/document.xml'];
    if (!docXmlBytes) return [];
    const xmlStr = strFromU8(docXmlBytes);
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlStr, 'application/xml');
    const paras = Array.from(doc.getElementsByTagNameNS('*', 'p'));
    const out: string[] = [];
    for (const p of paras) {
      const texts = Array.from(p.getElementsByTagNameNS('*', 't'))
        .map((t) => t.textContent ?? '')
        .join('');
      if (texts.trim()) out.push(texts);
    }
    return out;
  } catch {
    return [];
  }
}

export interface ParsedXlsxSheet {
  name: string;
  rows: string[][];
}

export function extractXlsxSheets(base64: string): ParsedXlsxSheet[] {
  try {
    const archive = unzipSync(base64ToUint8Array(base64));
    const parser = new DOMParser();

    const sharedStrings: string[] = [];
    const ssBytes = archive['xl/sharedStrings.xml'];
    if (ssBytes) {
      const ssDoc = parser.parseFromString(strFromU8(ssBytes), 'application/xml');
      const siNodes = Array.from(ssDoc.getElementsByTagNameNS('*', 'si'));
      for (const si of siNodes) {
        const text = Array.from(si.getElementsByTagNameNS('*', 't'))
          .map((t) => t.textContent ?? '')
          .join('');
        sharedStrings.push(text);
      }
    }

    const sheetKeys = Object.keys(archive)
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort();

    return sheetKeys.map((key, idx) => {
      const xmlStr = strFromU8(archive[key]!);
      const sheetDoc = parser.parseFromString(xmlStr, 'application/xml');
      const rowNodes = Array.from(sheetDoc.getElementsByTagNameNS('*', 'row'));
      const rows: string[][] = rowNodes.map((rowNode) => {
        const cells = Array.from(rowNode.getElementsByTagNameNS('*', 'c'));
        return cells.map((cell) => {
          const type = cell.getAttribute('t');
          const vNode = cell.getElementsByTagNameNS('*', 'v')[0];
          const rawVal = vNode?.textContent ?? '';
          if (type === 's') {
            const idxNum = Number(rawVal);
            return Number.isFinite(idxNum) ? (sharedStrings[idxNum] ?? rawVal) : rawVal;
          }
          if (!rawVal) {
            return Array.from(cell.getElementsByTagNameNS('*', 't'))
              .map((t) => t.textContent ?? '')
              .join('');
          }
          return rawVal;
        });
      });
      return { name: `Sheet ${idx + 1}`, rows };
    });
  } catch {
    return [];
  }
}

export interface DiffLineRow {
  lineNumber: number;
  type: 'add' | 'del' | 'ctx';
  text: string;
}

export function buildLineDiffRows(oldText: string, newText: string, unifiedText?: string): DiffLineRow[] {
  if (unifiedText && unifiedText.trim()) {
    return unifiedText.split('\n').map((line, i) => {
      if (line.startsWith('+') && !line.startsWith('+++')) {
        return { lineNumber: i + 1, type: 'add', text: line.slice(1) };
      }
      if (line.startsWith('-') && !line.startsWith('---')) {
        return { lineNumber: i + 1, type: 'del', text: line.slice(1) };
      }
      return { lineNumber: i + 1, type: 'ctx', text: line };
    });
  }

  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  const maxLen = Math.max(oldLines.length, newLines.length);
  const rows: DiffLineRow[] = [];
  let lineNum = 1;
  for (let i = 0; i < maxLen; i += 1) {
    const o = oldLines[i];
    const n = newLines[i];
    if (o === n && o !== undefined) {
      rows.push({ lineNumber: lineNum++, type: 'ctx', text: o });
    } else {
      if (o !== undefined) rows.push({ lineNumber: lineNum++, type: 'del', text: o });
      if (n !== undefined) rows.push({ lineNumber: lineNum++, type: 'add', text: n });
    }
  }
  return rows;
}

const STAGE_SANDBOX_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:;";

function stripDangerousMarkup(markup: string): string {
  return markup
    .replace(/<script\b[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject\b[\s\S]*?>[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/<\/?(?:script|iframe|object|embed|foreignObject)\b[^>]*>/gi, '')
    .replace(/(?:^|[\s/])on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, ' ')
    .replace(
      /(\s(?:href|xlink:href|src|action|formaction)\s*=\s*)(?:"\s*(?:javascript|vbscript):[^"]*"|'\s*(?:javascript|vbscript):[^']*'|(?:javascript|vbscript):[^\s>]+)/gi,
      '$1"#"',
    );
}

function buildSandboxedHtmlSrcDoc(rawHtml: string, theme: 'light' | 'dark' = 'light'): string {
  const safeHtml = stripDangerousMarkup(rawHtml);
  const cspTag = `<meta http-equiv="Content-Security-Policy" content="${STAGE_SANDBOX_CSP}">`;
  const themeStyle =
    theme === 'dark'
      ? '<style>:root{color-scheme:dark;}html,body{background:#141414;color:#f5f5f7;}</style>'
      : '<style>:root{color-scheme:light;}</style>';
  if (/<head[\s>]/i.test(safeHtml)) {
    const withThemeRoot = /<html[\s>]/i.test(safeHtml)
      ? safeHtml.replace(/<html([^>]*)>/i, `<html$1 data-theme="${theme}">`)
      : safeHtml;
    return withThemeRoot.replace(/<head([^>]*)>/i, `<head$1>${cspTag}${themeStyle}`);
  }
  return `<!doctype html><html data-theme="${theme}"><head><meta charset="utf-8">${cspTag}${themeStyle}</head><body style="margin:0;padding:16px;font-family:system-ui,-apple-system,sans-serif;">${safeHtml}</body></html>`;
}

function buildSandboxedSvgSrcDoc(rawSvg: string): string {
  const safeSvg = stripDangerousMarkup(rawSvg);
  const cspTag = `<meta http-equiv="Content-Security-Policy" content="${STAGE_SANDBOX_CSP}">`;
  return `<!doctype html><html><head><meta charset="utf-8">${cspTag}</head><body style="margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;background:transparent;">${safeSvg}</body></html>`;
}

function extractStageCanvasId(item: StageItem): string | null {
  if (item.kind !== 'canvas' || item.language === 'html') return null;
  if (item.id.startsWith('cnv-')) return item.id;
  if (item.id.startsWith('canvas-')) {
    const candidate = item.id.slice('canvas-'.length);
    if (candidate.startsWith('cnv-') || /^[0-9a-f-]{12,}$/i.test(candidate)) return candidate;
  }
  if (item.url) {
    const m = /\/canvas\/app\/([^/?#]+)/.exec(item.url);
    if (m?.[1]) return decodeURIComponent(m[1]);
  }
  return null;
}

export const StageViewerPane: React.FC<{
  item: StageItem;
  onClose?: () => void;
}> = ({ item, onClose }) => {
  const lang = useSessionStore((s) => s.lang);
  const stageTheme = useSessionStore(selectEffectiveTheme);
  const isDarkTheme = stageTheme === 'dark';
  const activeAccount = useSessionStore((s) => s.activeAccount);
  const setPendingComposerQuote = useUiStore((s) => s.setPendingComposerQuote);
  const pushToast = useUiStore((s) => s.pushToast);
  const taskProgressRevision = useUiStore((s) => s.taskProgressRevision);

  const [selectedQuote, setSelectedQuote] = useState('');
  const [commentText, setCommentText] = useState('');
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [showSource, setShowSource] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [canvasMeta, setCanvasMeta] = useState<(CanvasMetadata & { html?: string }) | null>(null);
  const [fetchedCanvasHtml, setFetchedCanvasHtml] = useState<string | null>(null);
  const [canvasLoading, setCanvasLoading] = useState(false);
  const [copiedPublicUrl, setCopiedPublicUrl] = useState(false);
  const [pdfBlobUrl, setPdfBlobUrl] = useState<string>('');
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);

  useEffect(() => {
    if (item.kind !== 'pdf') {
      setPdfBlobUrl('');
      setPdfLoading(false);
      setPdfError(null);
      return;
    }

    let cancelled = false;
    let createdBlobUrl: string | null = null;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    setPdfBlobUrl('');
    setPdfError(null);

    if (item.base64) {
      setPdfLoading(true);
      try {
        const blobUrl = createPdfBlobUrlFromBase64(item.base64);
        if (!blobUrl) {
          setPdfError(bi('无法预览 PDF', 'PDF preview unavailable', lang));
        } else {
          createdBlobUrl = blobUrl;
          setPdfBlobUrl(blobUrl);
        }
      } catch (err) {
        setPdfError(err instanceof Error ? err.message : bi('无法预览 PDF', 'PDF preview unavailable', lang));
      } finally {
        setPdfLoading(false);
      }
    } else if (item.url) {
      setPdfLoading(true);
      void fetchVerifiedPdfBlobUrl(item.url, {
        signal: controller?.signal,
        invalidPdfMessage: bi('响应内容不是有效的 PDF 文档', 'Response is not a valid PDF document', lang),
      })
        .then((blobUrl) => {
          if (cancelled) {
            if (blobUrl && typeof URL.revokeObjectURL === 'function') {
              URL.revokeObjectURL(blobUrl);
            }
            return;
          }
          createdBlobUrl = blobUrl;
          setPdfBlobUrl(blobUrl);
          setPdfLoading(false);
        })
        .catch((err) => {
          if (cancelled) return;
          setPdfError(
            err instanceof Error
              ? err.message
              : bi('无法预览 PDF', 'PDF preview unavailable', lang),
          );
          setPdfLoading(false);
        });
    } else {
      setPdfLoading(false);
    }

    return () => {
      cancelled = true;
      controller?.abort();
      if (createdBlobUrl && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(createdBlobUrl);
      }
    };
  }, [item.kind, item.url, item.base64, lang]);

  const stageCanvasId = useMemo(() => extractStageCanvasId(item), [item]);
  const safeLinkUrl = getSafeHttpUrl(item.url);
  const safeFrameUrl = getSafeStageFrameUrl(item.url);

  const refreshStageCanvas = useCallback(async () => {
    if (!stageCanvasId) return;
    setCanvasLoading(true);
    try {
      const res = await api.getCanvas(stageCanvasId);
      const next = (res?.canvas ?? null) as (CanvasMetadata & { html?: string }) | null;
      if (next) setCanvasMeta(next);
      const inlineHtml = next?.html ?? (res as { html?: string })?.html;
      if (typeof inlineHtml === 'string' && inlineHtml) {
        setFetchedCanvasHtml(inlineHtml);
      } else if (typeof api.getCanvasFrameHtml === 'function') {
        const html = await api.getCanvasFrameHtml(stageCanvasId).catch(() => '');
        if (html) setFetchedCanvasHtml(html);
      }
    } catch {
      // ignore fetch errors offline
    } finally {
      setCanvasLoading(false);
    }
  }, [stageCanvasId]);

  useEffect(() => {
    setCanvasMeta(null);
    setFetchedCanvasHtml(null);
    setCopiedPublicUrl(false);
    if (!stageCanvasId) return;
    void refreshStageCanvas();
  }, [stageCanvasId, refreshStageCanvas]);

  useEffect(() => {
    if (item.kind !== 'canvas' || item.language === 'html' || taskProgressRevision === 0) return;
    setReloadNonce((n) => n + 1);
    void refreshStageCanvas();
  }, [taskProgressRevision, item.kind, item.language, refreshStageCanvas]);

  const handleToggleCanvasVisibility = async () => {
    if (!stageCanvasId) return;
    const nextVis = canvasMeta?.visibility === 'public' ? 'private' : 'public';
    try {
      const res = await api.setCanvasVisibility(stageCanvasId, nextVis);
      if (res?.canvas) setCanvasMeta(res.canvas);
      pushToast(
        nextVis === 'public'
          ? bi('已设为公开分享', 'Canvas is now public', lang)
          : bi('已设为私密', 'Canvas is now private', lang),
        'success',
      );
    } catch (err) {
      pushToast(err instanceof Error ? err.message : bi('更新失败', 'Update failed', lang), 'danger');
    }
  };

  const handleCopyPublicCanvasUrl = async () => {
    const raw = canvasMeta?.publicUrl;
    if (!raw) return;
    const base =
      activeAccount?.gatewayUrl?.replace(/\/+$/, '') ||
      (typeof window !== 'undefined' && window.location.protocol.startsWith('http')
        ? window.location.origin
        : '');
    const full = /^https?:\/\//i.test(raw)
      ? raw
      : base
        ? `${base}${raw.startsWith('/') ? raw : `/${raw}`}`
        : raw;
    try {
      await copyTextToClipboard(full);
      setCopiedPublicUrl(true);
      setTimeout(() => setCopiedPublicUrl(false), 1500);
      pushToast(bi('已复制公开链接', 'Public URL copied', lang), 'success');
    } catch {
      pushToast(bi('复制失败', 'Copy failed', lang), 'danger');
    }
  };

  const diffRows = useMemo(() => {
    if (item.kind !== 'diff') return [];
    return buildLineDiffRows(item.diffOld ?? '', item.diffNew ?? '', item.content);
  }, [item.kind, item.diffOld, item.diffNew, item.content]);

  const docxParagraphs = useMemo(() => {
    if (item.kind !== 'docx') return [];
    if (item.base64) return extractDocxParagraphs(item.base64);
    if (item.content) return item.content.split(/\n{2,}/).filter(Boolean);
    return [];
  }, [item.kind, item.base64, item.content]);

  const xlsxSheets = useMemo(() => {
    if (item.kind !== 'xlsx') return [];
    if (item.base64) return extractXlsxSheets(item.base64);
    if (item.content) {
      const rows = item.content
        .split('\n')
        .filter(Boolean)
        .map((r) => r.split(',').map((c) => c.trim()));
      return [{ name: 'Sheet 1', rows }];
    }
    return [];
  }, [item.kind, item.base64, item.content]);

  const handleCaptureSelection = () => {
    const sel = typeof window !== 'undefined' ? window.getSelection()?.toString().trim() ?? '' : '';
    if (sel) {
      setSelectedQuote(sel.slice(0, 400));
    }
  };

  const handleSendStageComment = () => {
    const excerpt = selectedQuote.trim() || item.title;
    const note = commentText.trim();
    const quoted = `> [${item.title}] ${excerpt}\n${note ? `${note}\n` : ''}`;
    setPendingComposerQuote(quoted);
    setCommentText('');
    setSelectedQuote('');
    pushToast(bi('已将舞台批注引用到对话输入框', 'Quoted stage comment into chat composer', lang), 'success');
  };

  return (
    <div data-testid="stage-viewer-pane" className="h-full flex flex-col bg-[var(--rok-surface-pane)]">
      {/* Header */}
      <div className="h-12 px-3.5 border-b border-[var(--rok-border-subtle)] flex items-center justify-between gap-2 shrink-0">
        <div className="min-w-0 flex items-center gap-2">
          {item.kind === 'diff' ? (
            <GitCompare className="w-4 h-4 text-[var(--rok-blue-accent)] shrink-0" />
          ) : item.kind === 'xlsx' ? (
            <FileSpreadsheet className="w-4 h-4 text-emerald-500 shrink-0" />
          ) : (
            <FileText className="w-4 h-4 text-[var(--rok-blue-accent)] shrink-0" />
          )}
          <div className="min-w-0">
            <div data-testid="stage-viewer-title" className="text-[13.5px] font-semibold truncate">
              {item.title}
            </div>
            {item.subtitle && (
              <div className="text-[11px] text-[var(--rok-text-muted)] truncate">{item.subtitle}</div>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {item.kind === 'canvas' && item.language !== 'html' && (
            <button
              type="button"
              data-testid="stage-refresh-btn"
              onClick={() => {
                setReloadNonce((n) => n + 1);
                void refreshStageCanvas();
              }}
              aria-label={bi('刷新', 'Refresh', lang)}
              title={bi('刷新', 'Refresh', lang)}
              className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)] cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          )}
          {stageCanvasId && (
            <>
              <button
                type="button"
                data-testid="stage-canvas-visibility-btn"
                onClick={() => void handleToggleCanvasVisibility()}
                aria-label={
                  canvasMeta?.visibility === 'public'
                    ? bi('设为私密', 'Make private', lang)
                    : bi('设为公开', 'Make public', lang)
                }
                title={
                  canvasMeta?.visibility === 'public'
                    ? bi('已公开 · 点击设为私密', 'Public · Click to make private', lang)
                    : bi('私密 · 点击公开分享', 'Private · Click to share publicly', lang)
                }
                className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)] cursor-pointer"
              >
                {canvasMeta?.visibility === 'public' ? (
                  <Globe className="w-3.5 h-3.5 text-[var(--rok-blue-accent)]" />
                ) : (
                  <Lock className="w-3.5 h-3.5" />
                )}
              </button>
              {canvasMeta?.visibility === 'public' && canvasMeta.publicUrl && (
                <button
                  type="button"
                  data-testid="stage-canvas-copy-public-btn"
                  onClick={() => void handleCopyPublicCanvasUrl()}
                  aria-label={bi('复制公开链接', 'Copy Public Link', lang)}
                  title={bi('复制公开链接', 'Copy Public Link', lang)}
                  className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)] cursor-pointer"
                >
                  {copiedPublicUrl ? (
                    <Check className="w-3.5 h-3.5 text-[var(--rok-success)]" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                </button>
              )}
            </>
          )}
          {(item.kind === 'svg' || item.kind === 'mermaid' || item.kind === 'canvas') && (
            <button
              type="button"
              data-testid="stage-toggle-source-btn"
              onClick={() => setShowSource((v) => !v)}
              className="h-7 px-2 rounded-full bg-[var(--rok-bg-surface-2)] text-[11px] font-medium flex items-center gap-1 cursor-pointer"
            >
              <Code className="w-3 h-3" />
              <span>{showSource ? bi('预览', 'Preview', lang) : bi('源码', 'Source', lang)}</span>
            </button>
          )}
          {safeLinkUrl && (
            <a
              href={safeLinkUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)]"
              title={bi('外部打开', 'Open external', lang)}
            >
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
          )}
          {onClose && (
            <button
              type="button"
              data-testid="stage-close-btn"
              onClick={onClose}
              aria-label={bi('关闭舞台', 'Close stage', lang)}
              className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Viewer body */}
      <div
        onMouseUp={handleCaptureSelection}
        className="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-3"
      >
        {item.kind === 'diff' && (
          <div
            data-testid="stage-diff-viewer"
            className="rounded-[12px] border border-[var(--rok-border-subtle)] overflow-hidden font-mono text-[12px] bg-[var(--rok-bg-card)]"
          >
            {diffRows.map((row, idx) => (
              <button
                key={idx}
                type="button"
                data-testid={`stage-diff-line-${idx}`}
                onClick={() =>
                  setSelectedQuote(
                    `L${row.lineNumber}: ${row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' '} ${row.text}`,
                  )
                }
                className={`w-full text-left px-3 py-1 flex items-start gap-2.5 border-b border-[var(--rok-border-subtle)]/40 last:border-b-0 cursor-pointer ${
                  row.type === 'add'
                    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                    : row.type === 'del'
                      ? 'bg-rose-500/12 text-rose-700 dark:text-rose-300'
                      : 'hover:bg-[var(--rok-bg-surface-2)]/60'
                }`}
              >
                <span className="w-7 text-right text-[10.5px] text-[var(--rok-text-muted)] select-none shrink-0">
                  {row.lineNumber}
                </span>
                <span className="w-3 shrink-0 select-none font-bold">
                  {row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' '}
                </span>
                <span className="whitespace-pre-wrap break-all">{row.text}</span>
              </button>
            ))}
          </div>
        )}

        {item.kind === 'docx' && (
          <div
            data-testid="stage-docx-viewer"
            className="rounded-[14px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] p-4 space-y-2.5 text-[14px] leading-relaxed"
          >
            {docxParagraphs.length === 0 ? (
              <p className="text-[var(--rok-text-muted)] text-[13px]">
                {bi('未能解析 DOCX 文档内容', 'No DOCX paragraphs extracted', lang)}
              </p>
            ) : (
              docxParagraphs.map((para, i) => (
                <p
                  key={i}
                  onClick={() => setSelectedQuote(para.slice(0, 240))}
                  className="cursor-pointer hover:bg-[var(--rok-bg-surface-2)]/60 rounded px-1 -mx-1"
                >
                  {para}
                </p>
              ))
            )}
          </div>
        )}

        {item.kind === 'xlsx' && (
          <div data-testid="stage-xlsx-viewer" className="space-y-2">
            {xlsxSheets.length > 1 && (
              <div className="flex items-center gap-1.5 flex-wrap">
                {xlsxSheets.map((sh, i) => (
                  <button
                    key={sh.name}
                    type="button"
                    onClick={() => setActiveSheetIdx(i)}
                    className={`h-7 px-2.5 rounded-full text-[12px] font-medium cursor-pointer ${
                      i === activeSheetIdx
                        ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                        : 'bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)]'
                    }`}
                  >
                    {sh.name}
                  </button>
                ))}
              </div>
            )}
            <div className="overflow-x-auto rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)]">
              <table className="w-full text-[12px] border-collapse">
                <tbody>
                  {(xlsxSheets[activeSheetIdx]?.rows ?? []).map((row, rIdx) => (
                    <tr
                      key={rIdx}
                      onClick={() => setSelectedQuote(row.join(' | ').slice(0, 240))}
                      className="border-b border-[var(--rok-border-subtle)] last:border-b-0 hover:bg-[var(--rok-bg-surface-2)]/60 cursor-pointer"
                    >
                      {row.map((cell, cIdx) => (
                        <td
                          key={cIdx}
                          className={`px-2.5 py-1.5 border-r border-[var(--rok-border-subtle)]/50 last:border-r-0 ${
                            rIdx === 0 ? 'font-semibold bg-[var(--rok-bg-surface-2)]/40' : ''
                          }`}
                        >
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {item.kind === 'pdf' && (
          <div data-testid="stage-pdf-viewer" className="h-[460px] rounded-[12px] overflow-hidden border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)]">
            {pdfLoading ? (
              <div
                data-testid="stage-pdf-loading"
                className="h-full flex items-center justify-center text-[13px] text-[var(--rok-text-muted)]"
              >
                {bi('正在加载 PDF…', 'Loading PDF…', lang)}
              </div>
            ) : pdfError ? (
              <div
                data-testid="stage-pdf-error"
                className="h-full flex items-center justify-center px-4 text-center text-[13px] text-[var(--rok-danger)]"
              >
                {pdfError}
              </div>
            ) : pdfBlobUrl ? (
              <iframe
                data-testid="stage-pdf-iframe"
                title={item.title}
                src={pdfBlobUrl}
                className="w-full h-full border-0"
              />
            ) : (
              <div className="h-full flex items-center justify-center text-[13px] text-[var(--rok-text-muted)]">
                {bi('暂无 PDF 预览源', 'PDF source unavailable', lang)}
              </div>
            )}
          </div>
        )}

        {(item.kind === 'markdown' || item.kind === 'page') && (
          <div
            data-testid="stage-markdown-viewer"
            className="rounded-[14px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] p-4 text-[14px]"
          >
            <MarkdownContent content={item.content ?? ''} />
          </div>
        )}

        {item.kind === 'canvas' && (
          <div data-testid="stage-canvas-viewer" className="rounded-[12px] overflow-hidden border border-[var(--rok-border-subtle)] bg-white dark:bg-[#111]">
            {showSource ? (
              <pre className="p-3 text-[12px] font-mono whitespace-pre-wrap break-all max-h-[420px] overflow-auto">
                {fetchedCanvasHtml ?? item.content ?? item.url ?? ''}
              </pre>
            ) : item.language === 'html' ? (
              <iframe
                data-testid="stage-html-sandbox-iframe"
                title={item.title}
                sandbox=""
                srcDoc={buildSandboxedHtmlSrcDoc(item.content ?? '', stageTheme)}
                className="w-full h-[420px] border-0 bg-white dark:bg-[#141414]"
              />
            ) : (() => {
              const resolvedCanvasHtml = fetchedCanvasHtml ?? item.content ?? null;
              if (stageCanvasId && resolvedCanvasHtml === null) {
                return (
                  <div
                    data-testid="stage-canvas-loading"
                    className="w-full h-[420px] flex items-center justify-center text-[13px] text-[var(--rok-text-muted)]"
                  >
                    {canvasLoading
                      ? bi('正在加载画布…', 'Loading canvas…', lang)
                      : bi('画布内容暂不可用', 'Canvas preview unavailable', lang)}
                  </div>
                );
              }
              const themedSrc =
                stageCanvasId || resolvedCanvasHtml !== null || !safeFrameUrl
                  ? undefined
                  : `${safeFrameUrl}${safeFrameUrl.includes('?') ? '&' : '?'}theme=${stageTheme}`;
              return (
                <iframe
                  key={`${reloadNonce}-${stageTheme}`}
                  data-testid="stage-canvas-iframe"
                  title={item.title}
                  sandbox="allow-scripts"
                  src={themedSrc}
                  srcDoc={
                    resolvedCanvasHtml !== null
                      ? buildInteractiveCanvasSrcDoc(resolvedCanvasHtml, stageTheme)
                      : undefined
                  }
                  className="w-full h-[420px] border-0"
                />
              );
            })()}
          </div>
        )}

        {item.kind === 'mermaid' && (
          <div data-testid="stage-mermaid-viewer" className="rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] p-3.5 space-y-2">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--rok-text-muted)]">
              Mermaid Diagram
            </div>
            {showSource ? (
              <pre className="text-[12px] font-mono bg-[var(--rok-bg-surface-2)] rounded-[10px] p-3 overflow-x-auto whitespace-pre">
                {item.content ?? ''}
              </pre>
            ) : (
              <div
                data-testid="stage-mermaid-svg"
                className="overflow-x-auto rounded-[10px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-surface-2)]/40 p-2"
                dangerouslySetInnerHTML={{
                  __html: renderMermaidSvgMarkup(item.content ?? '', isDarkTheme),
                }}
              />
            )}
          </div>
        )}

        {item.kind === 'svg' && (
          <div data-testid="stage-svg-viewer" className="rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] overflow-hidden">
            {showSource ? (
              <pre className="p-4 text-[12px] font-mono whitespace-pre-wrap break-all">{item.content ?? ''}</pre>
            ) : (
              <iframe
                data-testid="stage-svg-sandbox-iframe"
                title={item.title}
                sandbox=""
                srcDoc={buildSandboxedSvgSrcDoc(item.content ?? '')}
                className="w-full h-[360px] border-0 bg-transparent"
              />
            )}
          </div>
        )}

        {(item.kind === 'code' || item.kind === 'file' || item.kind === 'link') && (
          <div data-testid="stage-code-viewer" className="rounded-[12px] border border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)] p-3 space-y-2">
            {safeLinkUrl ? (
              <a
                href={safeLinkUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[13px] text-[var(--rok-blue-accent)] underline break-all block"
              >
                {item.url}
              </a>
            ) : item.url ? (
              <span
                data-testid="stage-unsafe-url-fallback"
                className="text-[13px] text-[var(--rok-text-muted)] break-all block"
              >
                {item.url}
              </span>
            ) : null}
            {item.content && (
              <pre className="text-[12px] font-mono whitespace-pre-wrap break-all">
                {item.content}
              </pre>
            )}
          </div>
        )}
      </div>

      {/* Stage Commenting quote-back composer bar */}
      <div
        data-testid="stage-comment-bar"
        className="p-3 border-t border-[var(--rok-border-subtle)] bg-[var(--rok-surface-chrome)] space-y-2 shrink-0"
      >
        {selectedQuote && (
          <div className="px-2.5 py-1.5 rounded-[10px] bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] text-[11.5px] flex items-center justify-between gap-2">
            <span className="truncate text-[var(--rok-text-secondary)]">
              <MessageSquarePlus className="w-3 h-3 inline mr-1 text-[var(--rok-blue-accent)]" />
              {selectedQuote}
            </span>
            <button
              type="button"
              onClick={() => setSelectedQuote('')}
              className="text-[var(--rok-text-muted)] hover:text-[var(--rok-text-primary)] cursor-pointer shrink-0"
            >
              <X className="w-3 h-3" />
            </button>
          </div>
        )}
        <div className="flex items-center gap-1.5">
          <input
            type="text"
            data-testid="stage-comment-input"
            value={commentText}
            onChange={(e) => setCommentText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSendStageComment();
              }
            }}
            placeholder={bi('添加舞台批注并引用回对话…', 'Comment & quote back to chat…', lang)}
            className="flex-1 min-w-0 h-8 px-3 rounded-full bg-[var(--rok-bg-card)] border border-[var(--rok-border)] text-[12.5px] outline-none"
          />
          <button
            type="button"
            data-testid="stage-comment-submit-btn"
            onClick={handleSendStageComment}
            className="h-8 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[12px] font-semibold flex items-center gap-1 shrink-0 cursor-pointer"
          >
            <Send className="w-3 h-3" />
            <span>{bi('引用', 'Quote', lang)}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
