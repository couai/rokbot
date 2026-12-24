import React from 'react';
import { X } from 'lucide-react';
import { useUiStore } from '@/stores/ui-store';

export const ToastHost: React.FC = () => {
  const toasts = useUiStore((s) => s.toasts);
  const dismiss = useUiStore((s) => s.dismissToast);

  if (toasts.length === 0) return null;

  return (
    <div
      data-testid="toast-host"
      className="fixed bottom-20 left-1/2 -translate-x-1/2 z-[80] flex flex-col gap-2 items-center pointer-events-none px-4 w-full max-w-md"
    >
      {toasts.map((t) => {
        const bg =
          t.tone === 'danger'
            ? 'bg-[var(--rok-danger)] text-white'
            : t.tone === 'warning'
              ? 'bg-[var(--rok-warning)] text-white'
              : t.tone === 'success'
                ? 'bg-[var(--rok-success)] text-white'
                : 'bg-[var(--rok-accent)] text-[var(--rok-accent-text)]';
        return (
          <div
            key={t.id}
            role="status"
            className={`pointer-events-auto flex items-center gap-2 px-4 py-2.5 rounded-full shadow-lg text-sm font-medium ${bg}`}
          >
            <span>{t.message}</span>
            <button
              type="button"
              onClick={() => dismiss(t.id)}
              className="opacity-80 hover:opacity-100"
              aria-label="Dismiss"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
};
