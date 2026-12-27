import React, { useEffect, useMemo, useState } from 'react';
import { Monitor, Square } from 'lucide-react';
import { selectGlobalCuaTask, useLongRunningCuaTask } from '@/lib/cua-visibility';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { useUiStore } from '@/stores/ui-store';
import { getDesktopBridge, type CuaDriverSnapshot } from '@/transport/desktop-bridge';

/**
 * Compact floating indicator shown while native Computer Control (CUA) is actively
 * controlling the desktop. Pressing Escape or clicking Stop triggers emergency stop.
 */
export const CuaIndicatorShell: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const cuaIndicatorEnabled = useUiStore((s) => s.cuaIndicatorEnabled);
  const [status, setStatus] = useState<CuaDriverSnapshot | null>(null);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.classList.add('rok-transparent-shell');
    }
    const bridge = getDesktopBridge();
    if (!bridge?.cua) return;
    void bridge.cua.status().then(setStatus).catch(() => undefined);
    const unsub = bridge.cua.onStatusChanged(setStatus);
    return () => unsub();
  }, []);

  const globalTask = useMemo(() => selectGlobalCuaTask(status), [status]);
  const visibleTask = useLongRunningCuaTask(cuaIndicatorEnabled ? globalTask : null);

  if (!visibleTask) {
    return null;
  }

  const summary =
    visibleTask.summary ||
    bi('正在操控本机桌面…', 'Controlling local desktop…', lang);
  const stepText =
    visibleTask.stepIndex && visibleTask.totalSteps
      ? `${visibleTask.stepIndex}/${visibleTask.totalSteps}`
      : null;

  const handleStop = () => {
    void getDesktopBridge()
      ?.cua?.emergencyStop('indicator')
      .then(setStatus)
      .catch(() => undefined);
  };

  return (
    <div
      data-testid="cua-indicator-shell"
      className="h-screen w-screen bg-transparent pointer-events-none flex items-center justify-center px-2 select-none overflow-hidden"
    >
      <div
        onMouseEnter={() => void getDesktopBridge()?.cuaIndicator?.setIgnoreMouse?.(false)}
        onMouseLeave={() => void getDesktopBridge()?.cuaIndicator?.setIgnoreMouse?.(true)}
        className="pointer-events-auto flex items-center gap-2.5 pl-3 pr-2 py-1.5 rounded-full bg-[#18181C] text-white border border-white/15 shadow-[0_2px_6px_rgba(0,0,0,0.12)] max-w-[368px]"
      >
        <span className="relative flex h-2.5 w-2.5 shrink-0">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
          <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-400" />
        </span>
        <Monitor className="w-3.5 h-3.5 text-sky-400 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="text-[12px] font-medium truncate">{summary}</div>
        </div>
        {stepText && (
          <span className="text-[10.5px] font-mono tabular-nums px-1.5 py-0.5 rounded-full bg-white/10 text-white/80 shrink-0">
            {stepText}
          </span>
        )}
        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/10 text-white/70 shrink-0">
          Esc
        </span>
        <button
          type="button"
          data-testid="cua-indicator-stop-btn"
          onClick={handleStop}
          className="h-7 px-2.5 rounded-full bg-rose-500 hover:bg-rose-600 text-white text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0 transition"
        >
          <Square className="w-2.5 h-2.5 fill-current" />
          <span>{bi('停止', 'Stop', lang)}</span>
        </button>
      </div>
    </div>
  );
};
