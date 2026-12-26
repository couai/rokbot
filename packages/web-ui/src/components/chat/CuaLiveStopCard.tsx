import React from 'react';
import { Monitor, Square } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { getDesktopBridge } from '@/transport/desktop-bridge';

/**
 * Floating status & one-click emergency-stop card rendered above the composer
 * whenever the local Desktop CUA driver is actively executing GUI actions.
 */
export const CuaLiveStopCard: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const cuaStatus = useUiStore((s) => s.cuaStatus);
  const setCuaStatus = useUiStore((s) => s.setCuaStatus);

  if (!cuaStatus || (!cuaStatus.running && !cuaStatus.activeTask)) {
    return null;
  }

  const task = cuaStatus.activeTask;
  const hasProgress =
    typeof task?.stepIndex === 'number' &&
    typeof task?.totalSteps === 'number' &&
    task.totalSteps > 0;
  const pct = hasProgress
    ? Math.min(100, Math.max(0, Math.round(((task!.stepIndex ?? 0) / task!.totalSteps!) * 100)))
    : null;

  const handleStop = () => {
    const bridge = getDesktopBridge();
    if (!bridge?.cua) return;
    void bridge.cua.emergencyStop('user-stop-card').then((next) => {
      setCuaStatus(next);
    });
  };

  return (
    <div
      data-testid="cua-live-stop-card"
      className="mx-3 sm:mx-4 mb-2 px-3.5 py-2.5 rounded-[14px] bg-[var(--rok-surface-elevated)] border border-[var(--rok-danger)]/35 shadow-sm flex items-center gap-3"
    >
      {task?.previewDataUrl ? (
        <img
          src={task.previewDataUrl}
          alt={bi('桌面预览', 'Desktop preview', lang)}
          className="w-14 h-9 rounded-[6px] object-cover border border-[var(--rok-border)] shrink-0 bg-black/20"
        />
      ) : (
        <div className="w-9 h-9 rounded-[8px] bg-[var(--rok-bg-surface-2)] flex items-center justify-center shrink-0">
          <Monitor className="w-4 h-4 text-[var(--rok-accent)] animate-pulse" />
        </div>
      )}

      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2 text-[12.5px] font-medium text-[var(--rok-text-primary)]">
          <span className="truncate">
            {task?.summary || bi('正在操控本机桌面…', 'Controlling local desktop…', lang)}
          </span>
          {hasProgress && (
            <span className="text-[11px] font-mono text-[var(--rok-text-muted)] shrink-0">
              {task!.stepIndex}/{task!.totalSteps}
            </span>
          )}
        </div>
        {pct !== null && (
          <div className="mt-1 h-1 w-full rounded-full bg-[var(--rok-bg-surface-2)] overflow-hidden">
            <div
              className="h-full bg-[var(--rok-accent)] transition-all duration-200"
              style={{ width: `${pct}%` }}
            />
          </div>
        )}
      </div>

      <button
        type="button"
        data-testid="cua-live-stop-btn"
        onClick={handleStop}
        className="h-8 px-3 rounded-full bg-[var(--rok-danger)] hover:brightness-110 text-white text-[12px] font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition active:scale-95"
      >
        <Square className="w-3 h-3 fill-current" />
        <span>{bi('立即停止', 'Stop Now', lang)}</span>
      </button>
    </div>
  );
};
