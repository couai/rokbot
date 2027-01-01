import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

const openModalStack: symbol[] = [];

export function hasOpenModal(): boolean {
  return openModalStack.length > 0;
}

interface ModalProps {
  open: boolean;
  onClose: () => void;
  closeDisabled?: boolean;
  title?: string;
  maxWidthClass?: string;
  testId?: string;
  children: React.ReactNode;
}

export const Modal: React.FC<ModalProps> = ({
  open,
  onClose,
  closeDisabled = false,
  title,
  maxWidthClass = 'max-w-md',
  testId,
  children,
}) => {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const closeDisabledRef = useRef(closeDisabled);
  closeDisabledRef.current = closeDisabled;

  useEffect(() => {
    if (!open) return;
    const token = Symbol('modal');
    openModalStack.push(token);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (openModalStack[openModalStack.length - 1] !== token) return;
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (!closeDisabledRef.current) onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      const idx = openModalStack.lastIndexOf(token);
      if (idx >= 0) openModalStack.splice(idx, 1);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!open) return null;

  const widthClass = /(?:^|\s)w-\S+/.test(maxWidthClass) ? maxWidthClass : `w-full ${maxWidthClass}`;

  const content = (
    <div
      data-testid={testId}
      className="rok-modal-backdrop rok-titlebar-no-drag fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/42 sm:pt-11 sm:pb-4 sm:px-4"
      onMouseDown={(e) => {
        if (!closeDisabled && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`rok-modal-pop ${widthClass} max-h-[92vh] flex flex-col bg-[var(--rok-bg-card)] border border-[var(--rok-border-subtle)] rounded-t-[28px] sm:rounded-[22px] shadow-[var(--rok-shadow-floating)] rok-squircle overflow-hidden`}
      >
        {title !== undefined && (
          <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--rok-border-subtle)] bg-[var(--rok-bg-header)]">
            <h2 className="text-[17px] font-semibold text-[var(--rok-text-primary)] truncate">
              {title}
            </h2>
            <button
              type="button"
              disabled={closeDisabled}
              onClick={() => {
                if (!closeDisabled) onClose();
              }}
              aria-label="关闭 / Close"
              className="rok-circle-btn !w-8 !h-8 disabled:opacity-40 disabled:cursor-not-allowed"
              data-testid={testId ? `${testId}-close` : undefined}
            >
              <X className="w-4 h-4 text-[var(--rok-text-primary)]" />
            </button>
          </div>
        )}
        <div className="overflow-y-auto flex-1 min-w-0">{children}</div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
};
