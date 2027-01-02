import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check } from 'lucide-react';
import { QUICK_REACTIONS, recordRecentEmoji } from '@/lib/reactions';
import { wasRecentTouchLongPress } from '@/lib/media-actions';

export interface MediaContextMenuItem {
  id: string;
  label?: string;
  icon?: React.ReactNode;
  checked?: boolean;
  separator?: boolean;
  disabled?: boolean;
  danger?: boolean;
  onSelect?: () => void;
}

export interface MediaContextMenuReactions {
  activeEmojis: string[];
  onReact: (emoji: string) => void;
}

export const MediaContextMenu: React.FC<{
  open: boolean;
  x: number;
  y: number;
  items: MediaContextMenuItem[];
  reactions?: MediaContextMenuReactions;
  onClose: () => void;
  testId?: string;
}> = ({ open, x, y, items, reactions, onClose, testId = 'media-context-menu' }) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: x, top: y });

  useLayoutEffect(() => {
    if (!open) return;
    const el = menuRef.current;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
    const w = el?.offsetWidth || (reactions ? 228 : 196);
    const h = el?.offsetHeight || (reactions ? 268 : 220);
    const left = Math.max(8, Math.min(vw - w - 8, x));
    const top = Math.max(8, Math.min(vh - h - 8, y));
    setPos({ left, top });
  }, [open, x, y, items.length, reactions]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: Event) => {
      if (e.type === 'mousedown' && wasRecentTouchLongPress(650)) {
        return;
      }
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    const onScrollOrResize = () => onClose();
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      document.removeEventListener('pointerdown', onOutside, true);
      document.removeEventListener('mousedown', onOutside, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  const activeSet = reactions ? new Set(reactions.activeEmojis) : null;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      data-testid={testId}
      style={{ left: pos.left, top: pos.top }}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      className="fixed z-[90] min-w-[184px] max-w-[260px] py-1.5 px-1.5 rounded-[14px] bg-[#FFFFFF] dark:bg-[#1E1E22] border border-[var(--rok-border)] shadow-[0_12px_36px_rgba(0,0,0,0.22)] text-[13px] text-[var(--rok-text-primary)] select-none"
    >
      {reactions && (
        <>
          <div
            data-testid={`${testId}-reactions`}
            className="flex items-center justify-between gap-0.5 px-0.5 pb-1"
          >
            {QUICK_REACTIONS.map((emoji) => {
              const active = activeSet?.has(emoji) ?? false;
              return (
                <button
                  key={emoji}
                  type="button"
                  data-testid={`media-menu-reaction-${emoji}`}
                  aria-label={emoji}
                  aria-pressed={active}
                  onClick={() => {
                    recordRecentEmoji(emoji);
                    onClose();
                    reactions.onReact(emoji);
                  }}
                  className={`w-7 h-7 rounded-full flex items-center justify-center text-[16px] cursor-pointer transition ${
                    active
                      ? 'bg-[var(--rok-text-primary)]/12 ring-1 ring-[var(--rok-text-primary)]/40'
                      : 'hover:bg-[#F2F2F5] dark:hover:bg-[#2C2C32]'
                  }`}
                >
                  {emoji}
                </button>
              );
            })}
          </div>
          {items.length > 0 && <div className="my-1 mx-1.5 h-px bg-[var(--rok-border-subtle)]" />}
        </>
      )}
      {items.map((item, idx) =>
        item.separator ? (
          <div
            key={item.id || `sep-${idx}`}
            className="my-1 mx-1.5 h-px bg-[var(--rok-border-subtle)]"
          />
        ) : (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            data-testid={`media-menu-item-${item.id}`}
            disabled={item.disabled}
            onClick={() => {
              if (item.disabled) return;
              onClose();
              item.onSelect?.();
            }}
            className={`w-full px-2.5 py-1.5 rounded-[9px] flex items-center justify-between gap-2.5 text-left transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
              item.danger
                ? 'text-[var(--rok-danger)] hover:bg-[var(--rok-danger)]/10'
                : 'text-[var(--rok-text-primary)] hover:bg-[#F2F2F5] dark:hover:bg-[#2C2C32]'
            }`}
          >
            <span className="inline-flex items-center gap-2 min-w-0">
              {item.icon && <span className="w-4 h-4 flex items-center justify-center shrink-0 opacity-85">{item.icon}</span>}
              <span className="truncate">{item.label}</span>
            </span>
            {item.checked && <Check className="w-3.5 h-3.5 shrink-0 opacity-85" />}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
};
