import React from 'react';
import { ChevronDown, ChevronUp, Loader2, Search, X } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';

export interface ChatFindBarProps {
  query: string;
  onQueryChange: (q: string) => void;
  totalHits: number;
  activeIndex: number;
  loading?: boolean;
  error?: string | null;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  inputRef?: React.RefObject<HTMLInputElement | null>;
}

/**
 * Sleek inline docked in-chat find bar (`[input]  N/M  [↑] [↓] [✕]`).
 */
export const ChatFindBar: React.FC<ChatFindBarProps> = ({
  query,
  onQueryChange,
  totalHits,
  activeIndex,
  loading = false,
  error = null,
  onPrev,
  onNext,
  onClose,
  inputRef,
}) => {
  const lang = useSessionStore((s) => s.lang);
  const hasQuery = query.trim().length > 0;
  const counterText = hasQuery
    ? totalHits > 0
      ? `${activeIndex + 1}/${totalHits}`
      : '0/0'
    : '';

  return (
    <div
      data-testid="chat-find-bar"
      className="rok-findbar-in px-3.5 py-2 border-b border-[var(--rok-border-subtle)] bg-[var(--rok-bg-card)]/95 backdrop-blur-md flex items-center gap-2 z-20"
    >
      <div className="flex-1 min-w-0 flex items-center gap-2 h-8 px-2.5 rounded-full bg-[var(--rok-bg-surface-2)] border border-[var(--rok-border-subtle)] focus-within:border-[var(--rok-blue-accent)] transition">
        <Search className="w-3.5 h-3.5 text-[var(--rok-text-muted)] shrink-0" />
        <input
          ref={inputRef}
          type="text"
          data-testid="chat-find-input"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
            } else if (e.key === 'Enter') {
              e.preventDefault();
              if (e.shiftKey) onPrev();
              else onNext();
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              onNext();
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              onPrev();
            }
          }}
          placeholder={bi('在当前对话中查找…', 'Find in conversation…', lang)}
          aria-label={bi('在当前对话中查找', 'Find in conversation', lang)}
          autoFocus
          className="flex-1 min-w-0 bg-transparent text-[13px] outline-none placeholder:text-[var(--rok-text-muted)]"
        />
        {loading && <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--rok-text-muted)] shrink-0" />}
        {!loading && counterText && (
          <span
            data-testid="chat-find-count"
            className="text-[11.5px] font-mono tabular-nums text-[var(--rok-text-muted)] shrink-0"
          >
            {counterText}
          </span>
        )}
      </div>

      {error && (
        <span
          data-testid="chat-find-error"
          className="text-[11.5px] text-[var(--rok-danger)] truncate max-w-[140px]"
          title={error}
        >
          {error}
        </span>
      )}

      <div className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          data-testid="chat-find-prev"
          disabled={totalHits === 0}
          onClick={onPrev}
          aria-label={bi('上一条匹配', 'Previous match', lang)}
          title={bi('上一条匹配 (Shift+Enter)', 'Previous match (Shift+Enter)', lang)}
          className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)] disabled:opacity-35 cursor-pointer"
        >
          <ChevronUp className="w-4 h-4" />
        </button>
        <button
          type="button"
          data-testid="chat-find-next"
          disabled={totalHits === 0}
          onClick={onNext}
          aria-label={bi('下一条匹配', 'Next match', lang)}
          title={bi('下一条匹配 (Enter)', 'Next match (Enter)', lang)}
          className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)] disabled:opacity-35 cursor-pointer"
        >
          <ChevronDown className="w-4 h-4" />
        </button>
        <button
          type="button"
          data-testid="chat-find-close"
          onClick={onClose}
          aria-label={bi('关闭查找', 'Close find bar', lang)}
          title={bi('关闭 (Esc)', 'Close (Esc)', lang)}
          className="w-7 h-7 rounded-full hover:bg-[var(--rok-bg-surface-2)] flex items-center justify-center text-[var(--rok-text-secondary)] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
};
