import React, { useMemo, useState } from 'react';
import { Download, Eye, FileText, Sparkles } from 'lucide-react';
import { DocumentPreviewModal } from '@/components/chat/AttachmentPreview';
import { bi } from '@/lib/i18n';
import { appendThumbnailWidthParam } from '@/lib/media-cache';
import { getSafeHttpUrl } from '@/lib/url-safety';
import { useSessionStore } from '@/stores/session-store';
import { api } from '@/transport';

export interface DocumentCardData {
  path?: string;
  fileName?: string;
  mimeType?: string;
  pageCount?: number;
  sizeBytes?: number;
  preset?: string;
  pageSize?: string;
  engine?: string;
  usedCjkFont?: string | null;
  excerpt?: string;
  highlights?: string[];
  caption?: string;
  url?: string;
  previewImagePath?: string;
  previewImageUrl?: string;
}

function formatBytes(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const DocumentCard: React.FC<{
  agentId?: string;
  title?: string;
  subtitle?: string;
  summary?: string;
  data: DocumentCardData;
  onPreviewDocument?: (doc: { path: string; name: string; mimeType?: string; sizeBytes?: number }) => void;
}> = ({ agentId, title, subtitle, summary, data, onPreviewDocument }) => {
  const lang = useSessionStore((s) => s.lang);
  const [localPreviewOpen, setLocalPreviewOpen] = useState(false);

  const fileName = data.fileName || title || 'document.pdf';
  const heading = title || fileName;
  const excerpt = data.excerpt || summary || '';
  const highlights = Array.isArray(data.highlights) ? data.highlights.slice(0, 4) : [];
  const sizeLabel = formatBytes(data.sizeBytes);
  const metaParts = [
    typeof data.pageCount === 'number' && data.pageCount > 0
      ? `${data.pageCount} ${bi('页', data.pageCount === 1 ? 'page' : 'pages', lang)}`
      : '',
    sizeLabel,
    data.pageSize || '',
    data.preset || '',
  ].filter(Boolean);

  const engineLabel =
    data.engine === 'vmprint'
      ? 'VMPrint'
      : data.engine === 'oasis'
        ? 'Oasis'
        : 'PDF';

  const downloadUrl = useMemo(() => {
    if (data.path && agentId) {
      return api.transport.assetUrl(
        `/local/attachments/stream?agentId=${encodeURIComponent(agentId)}&path=${encodeURIComponent(data.path)}&download=1`,
      );
    }
    return getSafeHttpUrl(data.url) ?? undefined;
  }, [data.path, data.url, agentId]);

  const previewImgUrl = useMemo(() => {
    if (data.previewImagePath && agentId) {
      return appendThumbnailWidthParam(
        api.transport.assetUrl(
          `/local/attachments/stream?agentId=${encodeURIComponent(agentId)}&path=${encodeURIComponent(data.previewImagePath)}`,
        ),
        720,
      );
    }
    return getSafeHttpUrl(data.previewImageUrl) ?? undefined;
  }, [data.previewImagePath, data.previewImageUrl, agentId]);

  const handlePreview = () => {
    if (!data.path) return;
    if (onPreviewDocument) {
      onPreviewDocument({
        path: data.path,
        name: fileName,
        mimeType: data.mimeType || 'application/pdf',
        sizeBytes: data.sizeBytes,
      });
      return;
    }
    setLocalPreviewOpen(true);
  };

  return (
    <>
      <div
        data-testid="rich-card-document-card"
        className="rok-tier-elevated rounded-[18px] p-4 w-full max-w-[440px] text-[var(--rok-text-primary)] space-y-3"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="w-10 h-11 rounded-[10px] bg-rose-500/12 border border-rose-500/20 text-rose-600 dark:text-rose-300 flex flex-col items-center justify-center shrink-0">
              <FileText className="w-4 h-4" />
              <span className="text-[8px] font-bold tracking-wide mt-0.5">PDF</span>
            </div>
            <div className="min-w-0">
              <div className="text-[14px] font-semibold leading-snug truncate">{heading}</div>
              <div className="mt-0.5 text-[11.5px] text-[var(--rok-text-muted)] truncate">
                {metaParts.join(' · ') || subtitle || fileName}
              </div>
            </div>
          </div>
          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[var(--rok-bg-surface-2)] text-[var(--rok-text-secondary)] shrink-0">
            {engineLabel}
          </span>
        </div>

        {previewImgUrl && (
          <img
            src={previewImgUrl}
            alt={heading}
            className="w-full max-h-[200px] object-cover object-top rounded-[12px] border border-[var(--rok-hairline-ring)]"
            loading="lazy"
          />
        )}

        {(excerpt || highlights.length > 0) && (
          <div className="rounded-[12px] bg-[var(--rok-bg-surface-2)]/65 p-3 space-y-2">
            {excerpt && (
              <div className="text-[12px] leading-relaxed text-[var(--rok-text-secondary)]">{excerpt}</div>
            )}
            {highlights.length > 0 && (
              <div className="space-y-1">
                {highlights.map((h, idx) => (
                  <div key={idx} className="flex items-start gap-1.5 text-[11.5px] text-[var(--rok-text-primary)]">
                    <Sparkles className="w-3 h-3 mt-0.5 text-[var(--rok-blue-accent)] shrink-0" />
                    <span className="min-w-0 leading-snug">{h}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-0.5">
          {downloadUrl && (
            <a
              href={downloadUrl}
              download={fileName}
              target="_blank"
              rel="noopener noreferrer"
              className="h-7 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[11.5px] font-medium inline-flex items-center gap-1 hover:opacity-85"
            >
              <Download className="w-3 h-3" />
              <span>{bi('下载', 'Download', lang)}</span>
            </a>
          )}
          {data.path && (
            <button
              type="button"
              data-testid="document-card-preview-btn"
              onClick={handlePreview}
              className="h-7 px-3 rounded-full bg-[var(--rok-accent)] text-[var(--rok-accent-text)] text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer hover:opacity-90"
            >
              <Eye className="w-3 h-3" />
              <span>{bi('预览', 'Preview', lang)}</span>
            </button>
          )}
        </div>
      </div>

      {!onPreviewDocument && localPreviewOpen && agentId && data.path && (
        <DocumentPreviewModal
          open={localPreviewOpen}
          onClose={() => setLocalPreviewOpen(false)}
          agentId={agentId}
          name={fileName}
          mimeType={data.mimeType || 'application/pdf'}
          path={data.path}
          lang={lang}
          onDownload={() => {
            if (downloadUrl && typeof window !== 'undefined') {
              window.open(downloadUrl, '_blank', 'noopener,noreferrer');
            }
          }}
        />
      )}
    </>
  );
};
