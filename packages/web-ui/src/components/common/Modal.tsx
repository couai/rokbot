import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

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
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (!closeDisabled) onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, closeDisabled]);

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
