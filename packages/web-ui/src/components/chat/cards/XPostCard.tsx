import React from 'react';
import { BadgeCheck, ExternalLink, Heart, MessageCircle, Repeat2 } from 'lucide-react';
import { getSafeHttpUrl } from '@/lib/url-safety';

function getSafeCardMediaUrl(rawUrl: string | undefined | null): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.startsWith('/\\')) {
    try {
      const parsed = new URL(trimmed, 'https://localhost');
      if (parsed.origin === 'https://localhost') return trimmed;
    } catch {
      return null;
    }
  }
  return getSafeHttpUrl(trimmed);
}

export interface XQuotedPost {
  authorName?: string;
  handle?: string;
  text?: string;
}

export interface XPostCardData {
  authorName?: string;
  handle?: string;
  verified?: boolean;
  text?: string;
  body?: string;
  createdAt?: string;
  url?: string;
  likes?: number | string;
  reposts?: number | string;
  replies?: number | string;
  quotedPost?: XQuotedPost;
  quote?: XQuotedPost;
  media?: Array<{ url?: string; alt?: string } | string>;
  images?: string[];
}

export const XPostCard: React.FC<{
  cardType: string;
  title?: string;
  subtitle?: string;
  data: XPostCardData;
}> = ({ cardType, title, subtitle, data }) => {
  const author = data.authorName || title || 'Account';
  const handle = data.handle || subtitle || '';
  const postText = data.text || data.body || '';
  const quoted = data.quotedPost ?? data.quote;
  const safePostUrl = getSafeHttpUrl(data.url);
  const mediaUrls = [
    ...(Array.isArray(data.media)
      ? data.media.map((m) => (typeof m === 'string' ? m : m?.url || ''))
      : []),
    ...(Array.isArray(data.images) ? data.images : []),
  ]
    .map((u) => getSafeCardMediaUrl(u))
    .filter((u): u is string => Boolean(u))
    .slice(0, 4);

  return (
    <div
      data-testid={`rich-card-${cardType}`}
      className="rok-tier-elevated rounded-[18px] p-4 w-full max-w-[400px] text-[var(--rok-text-primary)] space-y-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1">
            <span className="text-[14px] font-bold truncate">{author}</span>
            {data.verified && <BadgeCheck className="w-4 h-4 text-sky-500 shrink-0" />}
          </div>
          {handle && (
            <div className="text-[12px] text-[var(--rok-text-muted)] truncate">
              {handle.startsWith('@') ? handle : `@${handle}`}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {safePostUrl && (
            <a
              href={safePostUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open on X"
              className="w-6 h-6 rounded-full bg-[var(--rok-bg-surface-2)] hover:opacity-80 flex items-center justify-center text-[var(--rok-text-secondary)]"
            >
              <ExternalLink className="w-3 h-3" />
            </a>
          )}
          <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-[var(--rok-bg-surface-2)]">
            X
          </span>
        </div>
      </div>

      {postText && <p className="text-[13.5px] leading-relaxed whitespace-pre-wrap m-0">{postText}</p>}

      {mediaUrls.length > 0 && (
        <div className={`grid gap-1.5 ${mediaUrls.length === 1 ? 'grid-cols-1' : 'grid-cols-2'}`}>
          {mediaUrls.map((src, idx) => (
            <img
              key={idx}
              src={src}
              alt=""
              loading="lazy"
              decoding="async"
              className="w-full aspect-[16/10] max-h-40 object-cover rounded-[12px] border border-[var(--rok-hairline-ring)] bg-[var(--rok-bg-surface-2)]"
            />
          ))}
        </div>
      )}

      {quoted && (quoted.text || quoted.authorName) && (
        <div className="rounded-[12px] border border-[var(--rok-hairline-ring)] bg-[var(--rok-bg-surface-2)]/65 p-2.5 space-y-1">
          {(quoted.authorName || quoted.handle) && (
            <div className="flex items-center gap-1.5 text-[11.5px]">
              {quoted.authorName && <span className="font-semibold">{quoted.authorName}</span>}
              {quoted.handle && (
                <span className="text-[var(--rok-text-muted)]">
                  {quoted.handle.startsWith('@') ? quoted.handle : `@${quoted.handle}`}
                </span>
              )}
            </div>
          )}
          {quoted.text && (
            <p className="text-[12px] text-[var(--rok-text-secondary)] leading-snug m-0 line-clamp-3">
              {quoted.text}
            </p>
          )}
        </div>
      )}

      <div className="flex items-center justify-between gap-3 pt-2 border-t border-[var(--rok-hairline-ring)] text-[11.5px] text-[var(--rok-text-muted)]">
        <div className="flex items-center gap-3.5 tabular-nums">
          {data.replies !== undefined && (
            <span className="inline-flex items-center gap-1">
              <MessageCircle className="w-3.5 h-3.5" />
              {data.replies}
            </span>
          )}
          {data.reposts !== undefined && (
            <span className="inline-flex items-center gap-1">
              <Repeat2 className="w-3.5 h-3.5" />
              {data.reposts}
            </span>
          )}
          {data.likes !== undefined && (
            <span className="inline-flex items-center gap-1">
              <Heart className="w-3.5 h-3.5" />
              {data.likes}
            </span>
          )}
        </div>
        {data.createdAt && <span className="truncate">{data.createdAt}</span>}
      </div>
    </div>
  );
};
