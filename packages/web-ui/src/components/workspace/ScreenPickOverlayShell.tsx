import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Mic } from 'lucide-react';
import { bi } from '@/lib/i18n';
import { useRosterStore } from '@/stores/roster-store';
import { useSessionStore } from '@/stores/session-store';
import { RokBotLivingAvatar } from '@/components/common/LivingAvatar';
import {
  getDesktopBridge,
  type ScreenPickOverlayState,
  type ScreenPickRect,
} from '@/transport/desktop-bridge';

const DRAG_THRESHOLD_PX = 8;
const DEFAULT_ACCENT = '#1680f3';

function toLocalRect(rect: ScreenPickRect, originX: number, originY: number): ScreenPickRect {
  return {
    x: rect.x - originX,
    y: rect.y - originY,
    width: rect.width,
    height: rect.height,
  };
}

function makeDragRect(
  a: { x: number; y: number },
  b: { x: number; y: number },
): ScreenPickRect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

/**
 * Full-display transparent Point & Chat overlay (official `spotlight-element-pick-overlay` parity).
 * - Hover highlights underlying OS window/element with the active Bot's accent color & app/label chip.
 * - Click (<8px) picks the highlighted element/window; drag (>=8px) picks a freeform marquee rect.
 * - Shift/Cmd/Ctrl adds/toggles multiple regions.
 * - Cursor follower shows the active Bot color dot + name (updates instantaneously on Tab switch).
 * - Voice-call mode draws an inset accent glow border and live voice caption badge.
 */
export const ScreenPickOverlayShell: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const agents = useRosterStore((s) => s.agents);
  const loadAgents = useRosterStore((s) => s.loadAgents);
  const [state, setState] = useState<ScreenPickOverlayState>({
    active: true,
    voiceActive: false,
    bot: null,
    hover: null,
    selections: [],
    pointer: null,
  });
  const [cursorLocal, setCursorLocal] = useState<{ x: number; y: number } | null>(null);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [dragCurrent, setDragCurrent] = useState<{ x: number; y: number } | null>(null);
  const [sweptPickId, setSweptPickId] = useState<string | null>(null);
  const sweepTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSelectionCountRef = useRef(0);

  const originX = typeof window !== 'undefined' ? window.screenX || 0 : 0;
  const originY = typeof window !== 'undefined' ? window.screenY || 0 : 0;

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.classList.add('rok-transparent-shell');
    }
    if (agents.length === 0) {
      void loadAgents().catch(() => undefined);
    }
    const bridge = getDesktopBridge();
    if (!bridge?.screenPick) return;
    void bridge.screenPick
      .getState()
      .then((st) => {
        if (st) setState(st);
      })
      .catch(() => undefined);
    const unsub = bridge.screenPick.onStateChanged((next) => {
      setState(next);
      if (next.selections.length > lastSelectionCountRef.current) {
        const newest = next.selections[next.selections.length - 1];
        if (newest) {
          setSweptPickId(newest.pickId);
          if (sweepTimerRef.current) clearTimeout(sweepTimerRef.current);
          sweepTimerRef.current = setTimeout(() => setSweptPickId(null), 650);
        }
      }
      lastSelectionCountRef.current = next.selections.length;
    });
    return () => {
      unsub();
      if (sweepTimerRef.current) clearTimeout(sweepTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const bridge = getDesktopBridge();
      if (!bridge?.screenPick) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        bridge.screenPick.overlayCancel();
      } else if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        bridge.screenPick.overlayTabSwitch(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  const accent = state.bot?.color?.trim() || DEFAULT_ACCENT;
  const botName = state.bot?.name?.trim() || 'RokBot';
  const matchedAgent = state.bot?.agentId
    ? agents.find((a) => a.id === state.bot?.agentId)
    : undefined;

  const dragRectLocal = useMemo(() => {
    if (!dragStart || !dragCurrent) return null;
    const r = makeDragRect(dragStart, dragCurrent);
    return Math.max(r.width, r.height) >= DRAG_THRESHOLD_PX ? r : null;
  }, [dragStart, dragCurrent]);

  const hoverLocal = useMemo(() => {
    if (dragRectLocal || !state.hover?.rect) return null;
    const r = toLocalRect(state.hover.rect, originX, originY);
    if (r.width <= 0 || r.height <= 0) return null;
    return r;
  }, [dragRectLocal, state.hover, originX, originY]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // ignore in synthetic tests
    }
    const pt = { x: Number(e.clientX) || 0, y: Number(e.clientY) || 0 };
    setCursorLocal(pt);
    setDragStart(pt);
    setDragCurrent(pt);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const pt = { x: Number(e.clientX) || 0, y: Number(e.clientY) || 0 };
    setCursorLocal(pt);
    if (dragStart) {
      setDragCurrent(pt);
      return;
    }
    getDesktopBridge()?.screenPick?.overlayHover({
      x: originX + pt.x,
      y: originY + pt.y,
    });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !dragStart) return;
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // ignore
    }
    const endPt = { x: Number(e.clientX) || 0, y: Number(e.clientY) || 0 };
    const r = makeDragRect(dragStart, endPt);
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    setDragStart(null);
    setDragCurrent(null);

    const bridge = getDesktopBridge();
    if (!bridge?.screenPick) return;
    if (Math.max(r.width, r.height) >= DRAG_THRESHOLD_PX) {
      void bridge.screenPick.overlayPickArea(
        {
          x: Math.round(originX + r.x),
          y: Math.round(originY + r.y),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
        { additive },
      );
    } else {
      void bridge.screenPick.overlayPick(
        {
          x: Math.round(originX + endPt.x),
          y: Math.round(originY + endPt.y),
        },
        { additive },
      );
    }
  };

  const handlePointerCancel = () => {
    setDragStart(null);
    setDragCurrent(null);
  };

  const followerPos = useMemo(() => {
    if (!cursorLocal) return null;
    const maxW = typeof window !== 'undefined' ? window.innerWidth : 1440;
    const maxH = typeof window !== 'undefined' ? window.innerHeight : 900;
    const flipX = cursorLocal.x + 210 > maxW;
    const flipY = cursorLocal.y + 68 > maxH;
    return {
      left: flipX ? Math.max(8, cursorLocal.x - 196) : cursorLocal.x + 18,
      top: flipY ? Math.max(8, cursorLocal.y - 54) : cursorLocal.y + 20,
    };
  }, [cursorLocal]);

  return (
    <div
      data-testid="screen-pick-overlay"
      data-voice-active={state.voiceActive ? 'true' : 'false'}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onContextMenu={(e) => {
        e.preventDefault();
        getDesktopBridge()?.screenPick?.overlayCancel();
      }}
      style={{
        boxShadow: state.voiceActive ? `inset 0 0 0 3px ${accent}` : undefined,
      }}
      className="fixed inset-0 w-screen h-screen bg-transparent cursor-crosshair select-none overflow-hidden"
    >
      {/* Selected region boxes */}
      {state.selections.map((item) => {
        const lr = toLocalRect(item.rect, originX, originY);
        const isSwept = sweptPickId === item.pickId;
        return (
          <div
            key={item.pickId}
            data-testid={`screen-pick-selected-${item.pickId}`}
            data-picked-sweep={isSwept ? 'true' : undefined}
            style={{
              left: lr.x,
              top: lr.y,
              width: lr.width,
              height: lr.height,
              borderColor: accent,
              backgroundColor: `${accent}24`,
              boxShadow: isSwept
                ? `0 0 0 4px ${accent}55, 0 4px 16px rgba(0,0,0,0.2)`
                : `0 2px 10px rgba(0,0,0,0.16)`,
            }}
            className="fixed pointer-events-none border-2 rounded-[6px] transition-[box-shadow] duration-300"
          >
            <div
              style={{ backgroundColor: accent }}
              className="absolute -top-6 left-0 px-2 py-0.5 rounded-full text-[11px] font-medium text-white shadow-sm whitespace-nowrap max-w-[320px] truncate"
            >
              {item.target?.appName
                ? `${item.target.appName}${item.target.label ? ` · ${item.target.label}` : ''}`
                : `${Math.round(item.rect.width)}×${Math.round(item.rect.height)}`}
            </div>
          </div>
        );
      })}

      {/* Hover window / UI element highlight box */}
      {hoverLocal && state.hover && (
        <div
          data-testid="screen-pick-hover-box"
          style={{
            left: hoverLocal.x,
            top: hoverLocal.y,
            width: hoverLocal.width,
            height: hoverLocal.height,
            borderColor: accent,
            backgroundColor: `${accent}18`,
          }}
          className="fixed pointer-events-none border-[1.5px] rounded-[6px] shadow-[0_1px_3px_rgba(0,0,0,0.18)]"
        >
          {(state.hover.appName || state.hover.label) && (
            <div
              data-testid="screen-pick-hover-chip"
              style={{
                top: hoverLocal.y < 36 ? 6 : -30,
                WebkitFontSmoothing: 'antialiased',
                isolation: 'isolate',
              }}
              className="absolute left-0 px-2.5 h-6 rounded-full bg-[#FFFFFF] dark:bg-[#1E1E22] text-[#18181B] dark:text-[#F4F4F5] border border-black/15 dark:border-white/15 shadow-md flex items-center gap-1.5 text-[11.5px] whitespace-nowrap max-w-[380px]"
            >
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: accent }}
              />
              {state.hover.appName && (
                <span className="font-semibold truncate max-w-[140px]">{state.hover.appName}</span>
              )}
              {state.hover.label && state.hover.label !== state.hover.appName && (
                <span className="opacity-70 truncate max-w-[200px]">{state.hover.label}</span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Drag marquee box */}
      {dragRectLocal && (
        <div
          data-testid="screen-pick-marquee"
          style={{
            left: dragRectLocal.x,
            top: dragRectLocal.y,
            width: dragRectLocal.width,
            height: dragRectLocal.height,
            borderColor: accent,
            backgroundColor: `${accent}1F`,
          }}
          className="fixed pointer-events-none border-2 border-dashed rounded-[5px]"
        >
          <span
            style={{ backgroundColor: accent }}
            className="absolute -bottom-6 right-0 px-2 py-0.5 rounded-full text-[10.5px] font-mono text-white shadow"
          >
            {Math.round(dragRectLocal.width)} × {Math.round(dragRectLocal.height)}
          </span>
        </div>
      )}

      {/* Cursor follower badge with live Bot avatar & name */}
      {followerPos && (
        <div
          data-testid="screen-pick-cursor-badge"
          style={{ left: followerPos.left, top: followerPos.top }}
          className="fixed pointer-events-none flex items-center gap-1.5 pl-1 pr-2.5 py-1 rounded-full bg-[#1C1C1F] text-white border border-white/15 shadow-md text-[11.5px] font-medium z-50"
        >
          <span className="shrink-0 flex items-center justify-center">
            <RokBotLivingAvatar
              id={state.bot?.agentId || 'screen-pick-bot'}
              name={botName}
              avatarColor={matchedAgent?.avatarColor ?? state.bot?.color ?? accent}
              avatarShape={(matchedAgent as { avatarShape?: string } | undefined)?.avatarShape ?? state.bot?.avatarShape}
              avatarStyle={(matchedAgent as { avatarStyle?: string } | undefined)?.avatarStyle ?? state.bot?.avatarStyle}
              avatarUrl={matchedAgent?.avatarUrl ?? state.bot?.avatarUrl}
              avatarDataUrl={matchedAgent?.avatarDataUrl ?? state.bot?.avatarDataUrl}
              size={20}
              livingState="idle"
              idleAnimated={false}
            />
          </span>
          <span className="max-w-[140px] truncate">{botName}</span>
          {state.voiceActive && (
            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-emerald-500/25 text-emerald-300 text-[10px]">
              <Mic className="w-2.5 h-2.5" />
              {bi('看屏', 'Live', lang)}
            </span>
          )}
        </div>
      )}
    </div>
  );
};
