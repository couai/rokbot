import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  Crosshair,
  GripVertical,
  Mic,
  MicOff,
  PenTool,
  Square,
  X,
} from 'lucide-react';
import { bi } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import {
  getDesktopBridge,
  type DesktopTeachBarState,
  type TeachBarAction,
} from '@/transport/desktop-bridge';

function formatElapsed(seconds = 0): string {
  const s = Math.max(0, Math.floor(seconds));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

/**
 * Always-on-top draggable floating control bar displayed during desktop
 * Teach-by-Demonstration recording so users can draw, pick elements, capture
 * steps, toggle narration mic, or finish while working inside full-screen apps.
 */
export const TeachBarShell: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const [state, setState] = useState<DesktopTeachBarState>({ visible: false });
  const draggingRef = useRef(false);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.classList.add('rok-transparent-shell');
    }
    const bridge = getDesktopBridge()?.teach;
    if (!bridge) return;
    void bridge.setBarInteractive(false).catch(() => undefined);
    void bridge.getBarState().then(setState).catch(() => undefined);
    const unsub = bridge.onBarStateChanged(setState);
    return () => {
      unsub();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  if (!state.visible) return null;

  const send = (action: TeachBarAction) => {
    void getDesktopBridge()?.teach?.sendBarAction(action);
  };

  const endDrag = () => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    void getDesktopBridge()?.teach?.dragBarEnd();
  };

  return (
    <div
      data-testid="teach-bar-shell"
      className="h-screen w-screen bg-transparent pointer-events-none flex items-center justify-center p-1.5 select-none"
    >
      <div
        onPointerEnter={() => void getDesktopBridge()?.teach?.setBarInteractive(true)}
        onPointerLeave={() => {
          if (!draggingRef.current) {
            void getDesktopBridge()?.teach?.setBarInteractive(false);
          }
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
          draggingRef.current = true;
          try {
            e.currentTarget.setPointerCapture?.(e.pointerId);
          } catch {
            // ignore
          }
          void getDesktopBridge()?.teach?.dragBarStart();
        }}
        onPointerMove={() => {
          if (!draggingRef.current || rafRef.current !== null) return;
          rafRef.current = requestAnimationFrame(() => {
            rafRef.current = null;
            getDesktopBridge()?.teach?.dragBarMove();
          });
        }}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className="pointer-events-auto flex items-center gap-2 pl-2 pr-2.5 py-1.5 rounded-full bg-[#18181B]/95 border border-white/15 text-white shadow-xl cursor-grab active:cursor-grabbing"
      >
        <GripVertical className="w-3.5 h-3.5 text-white/40 shrink-0" />
        <span className="w-2.5 h-2.5 rounded-full bg-[#EF4444] animate-pulse shrink-0" />
        <div className="min-w-0 text-[11.5px] flex items-center gap-1.5 pr-1">
          <span className="font-mono tabular-nums font-semibold">{formatElapsed(state.elapsedSec)}</span>
          <span className="text-white/60 whitespace-nowrap">
            {state.framesCount ?? 0} {bi('帧', 'f', lang)}
            {(state.annotationsCount ?? 0) > 0 ? ` · ${state.annotationsCount} ${bi('标', 'a', lang)}` : ''}
          </span>
        </div>

        <button
          type="button"
          data-testid="teach-bar-annotate-btn"
          title={bi('画板指点 (Alt+Shift+D)', 'Draw / Annotate (Alt+Shift+D)', lang)}
          onClick={() => send('open-annotate')}
          className="w-7 h-7 rounded-full bg-white/12 hover:bg-white/22 flex items-center justify-center cursor-pointer transition"
        >
          <PenTool className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          data-testid="teach-bar-pick-btn"
          title={bi('指点控件', 'Pick element', lang)}
          onClick={() => send('pick-element')}
          className="w-7 h-7 rounded-full bg-white/12 hover:bg-white/22 flex items-center justify-center cursor-pointer transition"
        >
          <Crosshair className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          data-testid="teach-bar-capture-btn"
          title={bi('拍下此步 (Alt+Shift+P)', 'Capture step (Alt+Shift+P)', lang)}
          onClick={() => send('capture-step')}
          className="w-7 h-7 rounded-full bg-white/12 hover:bg-white/22 flex items-center justify-center cursor-pointer transition"
        >
          <Camera className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          data-testid="teach-bar-mic-btn"
          title={state.micEnabled ? bi('静音旁白', 'Mute narration', lang) : bi('开启旁白', 'Enable narration', lang)}
          onClick={() => send('toggle-mic')}
          className={`w-7 h-7 rounded-full flex items-center justify-center cursor-pointer transition ${
            state.micEnabled ? 'bg-emerald-500/25 text-emerald-300' : 'bg-white/12 text-white/60 hover:bg-white/22'
          }`}
        >
          {state.micEnabled ? <Mic className="w-3.5 h-3.5" /> : <MicOff className="w-3.5 h-3.5" />}
        </button>
        <button
          type="button"
          data-testid="teach-bar-stop-btn"
          title={bi('完成并总结', 'Finish & summarize', lang)}
          onClick={() => send('stop')}
          className="h-7 px-2.5 rounded-full bg-[#EF4444] hover:bg-[#DC2626] text-white text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer transition"
        >
          <Square className="w-3 h-3 fill-current" />
          <span>{bi('完成', 'Done', lang)}</span>
        </button>
        <button
          type="button"
          data-testid="teach-bar-cancel-btn"
          title={bi('取消', 'Cancel', lang)}
          onClick={() => send('cancel')}
          className="w-7 h-7 rounded-full hover:bg-white/15 text-white/65 flex items-center justify-center cursor-pointer transition"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};
