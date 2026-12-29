import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Search, SmilePlus } from 'lucide-react';
import { bi } from '@/lib/i18n';
import {
  EMOJI_CATALOG,
  EMOJI_CATEGORIES,
  PICKER_REACTIONS,
  QUICK_REACTIONS,
  computePopoverPosition,
  readRecentEmojis,
  recordRecentEmoji,
  type EmojiCategoryId,
  type Rect,
} from '@/lib/reactions';
import { useSessionStore } from '@/stores/session-store';

export interface MessagePopoverAction {
  id: string;
  label: string;
  icon: React.ReactNode;
  onSelect: () => void;
  danger?: boolean;
  dividerBefore?: boolean;
}

export interface MessagePopoverProps {
  anchor: Rect;
  align?: 'start' | 'end';
  /** Emojis the current user already applied (rendered with an active highlight). */
  activeEmojis: string[];
  actions: MessagePopoverAction[];
  onReact: (emoji: string) => void;
  onClose: () => void;
  moreLabel?: string;
  reactionsOnly?: boolean;
  testId?: string;
}

const POPOVER_WIDTH = 252;

/**
 * Anchored message popover: frosted 6-emoji quick reaction bar (+ 28-emoji picker)
 * above a delicate action menu. Position is clamped inside the viewport.
 */
export const MessagePopover: React.FC<MessagePopoverProps> = ({
  anchor,
  align = 'start',
  activeEmojis,
  actions,
  onReact,
  onClose,
  moreLabel = 'More reactions',
  reactionsOnly = false,
  testId = 'message-popover',
}) => {
  const lang = useSessionStore((s) => s.lang);
  const ref = useRef<HTMLDivElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [emojiSearch, setEmojiSearch] = useState('');
  const [emojiTab, setEmojiTab] = useState<EmojiCategoryId>('all');
  const [recentEmojis, setRecentEmojis] = useState<string[]>(() => readRecentEmojis());
  const [pos, setPos] = useState<{ left: number; top: number; placement: 'below' | 'above' }>(() => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
    return computePopoverPosition(anchor, { width: POPOVER_WIDTH, height: 300 }, { width: vw, height: vh }, { align });
  });

  useLayoutEffect(() => {
    const el = ref.current;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const height = el?.offsetHeight || 300;
    const width = el?.offsetWidth || POPOVER_WIDTH;
    setPos(computePopoverPosition(anchor, { width, height }, { width: vw, height: vh }, { align }));
  }, [anchor, align, pickerOpen, emojiSearch, emojiTab]);

  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onResize = () => onClose();
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [onClose]);

  const active = new Set(activeEmojis);

  const visiblePickerEmojis = useMemo(() => {
    const q = emojiSearch.trim().toLowerCase();
    if (q) {
      return EMOJI_CATALOG.filter(
        (item) => item.emoji.includes(q) || item.keywords.toLowerCase().includes(q),
      ).map((item) => item.emoji);
    }
    if (emojiTab === 'recent') {
      return recentEmojis;
    }
    if (emojiTab === 'all') {
      return [...PICKER_REACTIONS];
    }
    return EMOJI_CATALOG.filter((item) => item.category === emojiTab).map((item) => item.emoji);
  }, [emojiSearch, emojiTab, recentEmojis]);

  const emojiButton = (emoji: string, size: 'lg' | 'md') => (
    <button
      key={emoji}
      type="button"
      data-testid={`${size === 'lg' ? 'reaction' : 'picker'}-option-${emoji}`}
      aria-label={emoji}
      aria-pressed={active.has(emoji)}
      onClick={() => {
        setRecentEmojis(recordRecentEmoji(emoji));
        onReact(emoji);
        onClose();
      }}
      className={`rok-reaction-btn flex items-center justify-center rounded-full cursor-pointer ${
        size === 'lg' ? 'w-8 h-8 text-[19px]' : 'w-8 h-8 text-[18px]'
      } ${
        active.has(emoji)
          ? 'bg-[var(--rok-text-primary)]/12 ring-1 ring-[var(--rok-text-primary)]/40'
          : 'hover:bg-[var(--rok-bg-surface-2)]'
      }`}
    >
      {emoji}
    </button>
  );

  return createPortal(
    <div
      data-testid={`${testId}-backdrop`}
      className="fixed inset-0 z-[70]"
      onClick={onClose}
      onContextMenu={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div
        ref={ref}
        data-testid={testId}
        data-placement={pos.placement}
        style={
          {
            left: pos.left,
            top: pos.top,
            width: POPOVER_WIDTH,
            '--rok-pop-origin': pos.placement === 'below' ? '50% 0%' : '50% 100%',
          } as React.CSSProperties
        }
        className="rok-pop-spring fixed flex flex-col gap-1.5"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Solid opaque quick-reaction pill bar */}
        <div
          data-testid="reaction-bar"
          className="rok-menu-opaque rounded-full px-2 py-1 flex items-center justify-between gap-0.5"
        >
          {QUICK_REACTIONS.map((e) => emojiButton(e, 'lg'))}
          <button
            type="button"
            data-testid="reaction-more-btn"
            aria-label={moreLabel}
            aria-expanded={pickerOpen}
            onClick={() => setPickerOpen((v) => !v)}
            className={`rok-reaction-btn w-8 h-8 rounded-full flex items-center justify-center cursor-pointer text-[var(--rok-text-secondary)] ${
              pickerOpen ? 'bg-[var(--rok-bg-surface-2)]' : 'hover:bg-[var(--rok-bg-surface-2)]'
            }`}
          >
            <SmilePlus className="w-4 h-4" />
          </button>
        </div>

        {pickerOpen && (
          <div
            data-testid="reaction-picker-panel"
            className="rok-menu-opaque rok-pop-spring rounded-[18px] p-2 space-y-2"
          >
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[var(--rok-text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                data-testid="emoji-picker-search"
                value={emojiSearch}
                onChange={(e) => setEmojiSearch(e.target.value)}
                placeholder={bi('搜索表情…', 'Search emojis…', lang)}
                className="w-full h-7 pl-7 pr-2.5 rounded-full bg-[var(--rok-bg-surface-2)] text-[12px] text-[var(--rok-text-primary)] placeholder:text-[var(--rok-text-muted)] outline-none"
              />
            </div>

            {!emojiSearch.trim() && (
              <div
                role="tablist"
                data-testid="emoji-picker-tabs"
                className="flex items-center gap-1 overflow-x-auto rok-no-scrollbar"
              >
                {EMOJI_CATEGORIES.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    role="tab"
                    data-testid={`emoji-tab-${cat.id}`}
                    aria-selected={emojiTab === cat.id}
                    onClick={() => setEmojiTab(cat.id)}
                    className={`h-6 px-2 rounded-full text-[11px] font-medium whitespace-nowrap cursor-pointer transition ${
                      emojiTab === cat.id
                        ? 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]'
                        : 'text-[var(--rok-text-secondary)] hover:bg-[var(--rok-bg-surface-2)]'
                    }`}
                  >
                    {bi(cat.labelZh, cat.labelEn, lang)}
                  </button>
                ))}
              </div>
            )}

            <div
              data-testid="reaction-picker"
              className="grid grid-cols-7 gap-0.5 justify-items-center min-h-[36px]"
            >
              {visiblePickerEmojis.length > 0 ? (
                visiblePickerEmojis.map((e) => emojiButton(e, 'md'))
              ) : (
                <div className="col-span-7 py-3 text-[12px] text-[var(--rok-text-muted)] text-center">
                  {emojiTab === 'recent'
                    ? bi('暂无最近使用的表情', 'No recent emojis yet', lang)
                    : bi('未找到匹配表情', 'No matching emojis', lang)}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Action menu */}
        {!reactionsOnly && actions.length > 0 && (
          <div
            data-testid="message-action-menu"
            className="rok-menu-opaque rounded-[16px] py-1.5 text-[13.5px] overflow-hidden"
          >
            {actions.map((a) => (
              <React.Fragment key={a.id}>
                {a.dividerBefore && <div className="my-1 border-t border-[var(--rok-border-subtle)]" />}
                <button
                  type="button"
                  data-testid={`message-action-${a.id}`}
                  onClick={() => {
                    a.onSelect();
                    onClose();
                  }}
                  className={`rok-menu-item w-full pl-3.5 pr-3.5 py-2 flex items-center gap-2.5 text-left cursor-pointer ${
                    a.danger
                      ? 'text-[var(--rok-danger)] hover:bg-[var(--rok-danger)]/10'
                      : 'text-[var(--rok-text-primary)] hover:bg-[var(--rok-bg-surface-2)]'
                  }`}
                >
                  {a.icon}
                  <span>{a.label}</span>
                </button>
              </React.Fragment>
            ))}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
};

/** Interactive reaction badges overlapping the bottom edge of a bubble (-mt-2, count > 1 only). */
export const ReactionPills: React.FC<{
  pills: Array<{ emoji: string; count: number; mine: boolean }>;
  onToggle: (emoji: string) => void;
  align?: 'start' | 'end';
}> = ({ pills, onToggle, align = 'start' }) => {
  const seenEmojisRef = useRef<Set<string> | null>(null);
  const currentSig = pills.map((p) => p.emoji).join('|');
  const freshEmojis = useMemo(() => {
    const fresh = new Set<string>();
    if (seenEmojisRef.current === null) {
      seenEmojisRef.current = new Set(pills.map((p) => p.emoji));
      return fresh;
    }
    for (const p of pills) {
      if (!seenEmojisRef.current.has(p.emoji)) {
        fresh.add(p.emoji);
        seenEmojisRef.current.add(p.emoji);
      }
    }
    for (const old of Array.from(seenEmojisRef.current)) {
      if (!pills.some((p) => p.emoji === old)) {
        seenEmojisRef.current.delete(old);
      }
    }
    return fresh;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentSig]);

  if (pills.length === 0) return null;
  return (
    <div
      data-testid="reaction-pills"
      className={`relative z-10 -mt-2 flex flex-wrap gap-1 px-1.5 ${align === 'end' ? 'justify-end' : 'justify-start'}`}
    >
      {pills.map((p) => (
        <button
          key={p.emoji}
          type="button"
          data-testid={`reaction-pill-${p.emoji}`}
          aria-pressed={p.mine}
          onClick={(e) => {
            e.stopPropagation();
            onToggle(p.emoji);
          }}
          className={`rok-reaction-pill ${freshEmojis.has(p.emoji) ? 'rok-reaction-pill-land ' : ''}h-6 px-2 rounded-full border text-[12px] font-medium flex items-center gap-1 cursor-pointer shadow-2xs ${
            p.mine
              ? 'bg-[var(--rok-bg-card)] border-[var(--rok-text-primary)]/45 text-[var(--rok-text-primary)]'
              : 'bg-[var(--rok-bg-card)] border-[var(--rok-border)] text-[var(--rok-text-secondary)] hover:border-[var(--rok-text-muted)]'
          }`}
        >
          <span className="text-[13px] leading-none">{p.emoji}</span>
          {p.count > 1 && <span className="tabular-nums">{p.count}</span>}
        </button>
      ))}
    </div>
  );
};
