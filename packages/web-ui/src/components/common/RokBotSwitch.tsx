import React, { useRef, useState } from 'react';

export interface RokBotSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
  testId?: string;
  size?: 'sm' | 'md';
  /** Optional Bot accent hue tint used for the ON track instead of default monochrome. */
  tintColor?: string | null;
}

/**
 * Unified crisp capsule switch used across Web & Desktop settings, bot details,
 * and connectors. Supports click/keyboard toggle, horizontal pointer drag-to-toggle,
 * thumb stretch while pressed/dragging, and optional Bot hue tint.
 */
export const RokBotSwitch: React.FC<RokBotSwitchProps> = ({
  checked,
  onChange,
  disabled = false,
  ariaLabel,
  testId,
  size = 'md',
  tintColor = null,
}) => {
  const [pressed, setPressed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startChecked: boolean;
    dragged: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);

  const trackW = size === 'sm' ? 'w-9' : 'w-11';
  const trackH = size === 'sm' ? 'h-5' : 'h-6';
  const baseThumbPx = size === 'sm' ? 16 : 20;
  const stretchDeltaPx = size === 'sm' ? 5 : 6;
  const travelPx = baseThumbPx; // sm: 32 - 16 = 16, md: 40 - 20 = 20

  const isStretched = (pressed || dragging) && !disabled;
  const thumbWidthPx = isStretched ? baseThumbPx + stretchDeltaPx : baseThumbPx;
  const maxTranslatePx = isStretched ? travelPx - stretchDeltaPx : travelPx;

  const activeRatio = dragRatio !== null ? dragRatio : checked ? 1 : 0;
  const effectiveChecked = dragRatio !== null ? dragRatio >= 0.5 : checked;
  const thumbTranslatePx = Math.round(activeRatio * maxTranslatePx * 100) / 100;

  const resolvedTint =
    typeof tintColor === 'string' && tintColor.trim().length > 0 ? tintColor.trim() : null;

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
    const pid = e.pointerId ?? 1;
    dragRef.current = {
      pointerId: pid,
      startX: e.clientX,
      startChecked: checked,
      dragged: false,
    };
    setPressed(true);
    try {
      e.currentTarget.setPointerCapture?.(pid);
    } catch {
      // ignore environments without pointer capture
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d || disabled) return;
    const pid = e.pointerId ?? 1;
    if (d.pointerId !== pid) return;
    const dx = e.clientX - d.startX;
    if (!d.dragged && Math.abs(dx) >= 4) {
      d.dragged = true;
      setDragging(true);
    }
    if (d.dragged) {
      const baseOffset = d.startChecked ? travelPx : 0;
      const ratio = Math.max(0, Math.min(1, (baseOffset + dx) / travelPx));
      setDragRatio(ratio);
    }
  };

  const finishPointer = (e: React.PointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const d = dragRef.current;
    if (!d) return;
    const pid = e.pointerId ?? 1;
    if (d.pointerId !== pid) return;

    dragRef.current = null;
    setPressed(false);
    setDragging(false);
    setDragRatio(null);
    try {
      if (e.currentTarget.hasPointerCapture?.(pid)) {
        e.currentTarget.releasePointerCapture(pid);
      }
    } catch {
      // ignore
    }

    if (!cancelled && d.dragged && !disabled) {
      const dx = e.clientX - d.startX;
      const baseOffset = d.startChecked ? travelPx : 0;
      const nextChecked = baseOffset + dx >= travelPx / 2;
      suppressClickRef.current = true;
      queueMicrotask(() => {
        suppressClickRef.current = false;
      });
      if (nextChecked !== d.startChecked) {
        onChange(nextChecked);
      }
    }
  };

  const trackBg = effectiveChecked
    ? resolvedTint ?? 'var(--rok-switch-track-on)'
    : 'var(--rok-switch-track-off)';

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      data-testid={testId}
      data-pressed={pressed && !disabled ? 'true' : 'false'}
      data-dragging={dragging && !disabled ? 'true' : 'false'}
      data-tint={resolvedTint ?? undefined}
      disabled={disabled}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishPointer(e, false)}
      onPointerCancel={(e) => finishPointer(e, true)}
      onClick={() => {
        if (disabled) return;
        if (suppressClickRef.current) {
          suppressClickRef.current = false;
          return;
        }
        onChange(!checked);
      }}
      className={`relative inline-flex shrink-0 items-center rounded-full p-0.5 touch-none select-none transition-colors duration-200 ease-out focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--rok-accent)] ${trackW} ${trackH} ${
        disabled ? 'opacity-45 cursor-not-allowed' : 'cursor-pointer'
      }`}
      style={{
        backgroundColor: trackBg,
        border: effectiveChecked ? '1px solid transparent' : '1px solid var(--rok-border)',
      }}
    >
      <span
        aria-hidden="true"
        data-testid={testId ? `${testId}-thumb` : undefined}
        className="inline-block rounded-full shadow-sm"
        style={{
          width: thumbWidthPx,
          height: baseThumbPx,
          transform: `translateX(${thumbTranslatePx}px)`,
          transition: dragging
            ? 'width 140ms cubic-bezier(0.22, 1, 0.36, 1)'
            : 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1), width 140ms cubic-bezier(0.22, 1, 0.36, 1)',
          backgroundColor: effectiveChecked
            ? 'var(--rok-switch-thumb-on)'
            : 'var(--rok-switch-thumb-off)',
        }}
      />
    </button>
  );
};
