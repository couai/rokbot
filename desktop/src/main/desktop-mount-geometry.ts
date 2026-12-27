export const DESKTOP_MOUNT_COMPACT_SIZE = 84;
export const DESKTOP_MOUNT_MARGIN_RIGHT = 28;
export const DESKTOP_MOUNT_MARGIN_BOTTOM = 96;

export interface DisplayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MountAlignment {
  horizontalAlign: 'left' | 'right';
  verticalAlign: 'top' | 'bottom';
}

export interface AnchoredMountBounds extends DisplayRect, MountAlignment {
  orbX: number;
  orbY: number;
}

/**
 * Clamp the compact floating orb anchor inside the given display workArea.
 * Falls back to the bottom-right corner with comfortable margin when coordinates
 * are missing or non-finite.
 */
export function clampOrbPosition(
  x: number | undefined,
  y: number | undefined,
  area: DisplayRect,
  compactSize: number = DESKTOP_MOUNT_COMPACT_SIZE,
): { x: number; y: number } {
  const maxX = area.x + Math.max(0, area.width - compactSize);
  const maxY = area.y + Math.max(0, area.height - compactSize);
  const defaultX = area.x + area.width - compactSize - DESKTOP_MOUNT_MARGIN_RIGHT;
  const defaultY = area.y + area.height - compactSize - DESKTOP_MOUNT_MARGIN_BOTTOM;

  const rawX = typeof x === 'number' && Number.isFinite(x) ? x : defaultX;
  const rawY = typeof y === 'number' && Number.isFinite(y) ? y : defaultY;

  return {
    x: Math.round(Math.max(area.x, Math.min(maxX, rawX))),
    y: Math.round(Math.max(area.y, Math.min(maxY, rawY))),
  };
}

/**
 * Compute anchored window bounds when expanding or collapsing the DesktopMount
 * overlay so the orb stays visually stationary and menus/call pills expand inward
 * without ever clipping off the display edges.
 */
export function computeAnchoredMountBounds(
  orb: { x: number; y: number },
  size: { width: number; height: number },
  area: DisplayRect,
  compactSize: number = DESKTOP_MOUNT_COMPACT_SIZE,
): AnchoredMountBounds {
  const safeWidth = Math.max(
    compactSize,
    Math.min(Math.min(360, Math.max(compactSize, area.width)), Math.round(Number(size.width) || compactSize)),
  );
  const safeHeight = Math.max(
    compactSize,
    Math.min(Math.min(540, Math.max(compactSize, area.height)), Math.round(Number(size.height) || compactSize)),
  );

  const clampedOrb = clampOrbPosition(orb.x, orb.y, area, compactSize);
  const orbX = clampedOrb.x;
  const orbY = clampedOrb.y;

  const orbCenterX = orbX + compactSize / 2;
  const displayCenterX = area.x + area.width / 2;
  const spaceRight = Math.max(compactSize, area.x + area.width - orbX);
  const spaceLeft = Math.max(compactSize, orbX + compactSize - area.x);

  let horizontalAlign: 'left' | 'right';
  if (orbCenterX <= displayCenterX && spaceRight >= safeWidth) {
    horizontalAlign = 'left';
  } else if (spaceLeft >= safeWidth) {
    horizontalAlign = 'right';
  } else {
    horizontalAlign = spaceRight >= spaceLeft ? 'left' : 'right';
  }
  const finalWidth = Math.round(
    Math.max(compactSize, Math.min(safeWidth, horizontalAlign === 'left' ? spaceRight : spaceLeft)),
  );
  const winX = Math.round(horizontalAlign === 'left' ? orbX : orbX + compactSize - finalWidth);

  const spaceDown = Math.max(compactSize, area.y + area.height - orbY);
  const spaceUp = Math.max(compactSize, orbY + compactSize - area.y);

  let verticalAlign: 'top' | 'bottom';
  if (spaceDown >= safeHeight) {
    verticalAlign = 'top';
  } else if (spaceUp >= safeHeight) {
    verticalAlign = 'bottom';
  } else {
    verticalAlign = spaceDown >= spaceUp ? 'top' : 'bottom';
  }
  const finalHeight = Math.round(
    Math.max(compactSize, Math.min(safeHeight, verticalAlign === 'top' ? spaceDown : spaceUp)),
  );
  const winY = Math.round(verticalAlign === 'top' ? orbY : orbY + compactSize - finalHeight);

  return {
    x: winX,
    y: winY,
    width: finalWidth,
    height: finalHeight,
    horizontalAlign,
    verticalAlign,
    orbX,
    orbY,
  };
}

export const CALL_BAR_WIDTH = 416;
export const CALL_BAR_COMPACT_HEIGHT = 72;
export const CALL_BAR_CAPTION_HEIGHT = 108;
export const CALL_BAR_EXPANDED_HEIGHT = 428;
export const CALL_BAR_MARGIN_TOP = 12;

export interface AnchoredCallBarBounds extends DisplayRect {
  verticalAlign: 'top' | 'bottom';
  anchorX: number;
  anchorY: number;
}

export interface CallBarLifecycleState {
  visible: boolean;
  showSeq?: number;
  phase?: 'idle' | 'connecting' | 'live' | 'ended' | 'failed';
  activity?: 'quiet' | 'caller-speaking' | 'agent-thinking' | 'agent-speaking';
  caption?: string;
  transcript?: Array<{ id: string; role: 'user' | 'assistant'; text: string; timestampMs?: number }>;
  streamingText?: string;
  elapsedSec?: number;
}

/**
 * Reset transient per-call fields when hiding the floating CallBar so a subsequent
 * call never inherits a stale `live` phase, expanded state, or old transcript.
 */
export function createHiddenCallBarState<T extends CallBarLifecycleState>(prev: T): T {
  return {
    ...prev,
    visible: false,
    phase: 'ended',
    activity: 'quiet',
    elapsedSec: 0,
    caption: undefined,
    transcript: undefined,
    streamingText: undefined,
  };
}

/**
 * Build the next CallBar state when showing/updating the floating CallBar.
 * Increments `showSeq` and clears stale per-call fields on hidden -> visible transitions.
 */
export function createShownCallBarState<T extends CallBarLifecycleState>(
  prev: T,
  patch: Partial<T> | undefined,
  wasVisible: boolean,
): T {
  const nextShowSeq = wasVisible ? (prev.showSeq ?? 1) : (prev.showSeq ?? 0) + 1;
  const base: T = wasVisible
    ? prev
    : {
        ...prev,
        phase: 'connecting',
        activity: 'quiet',
        elapsedSec: 0,
        caption: undefined,
        transcript: undefined,
        streamingText: undefined,
      };
  return {
    ...base,
    ...(patch ?? {}),
    visible: true,
    showSeq: nextShowSeq,
  };
}

/**
 * Clamp the compact floating voice call capsule anchor inside the given display workArea.
 * Defaults to top-center when coordinates are missing or non-finite.
 */
export function clampCallBarPosition(
  x: number | undefined,
  y: number | undefined,
  area: DisplayRect,
  width: number = CALL_BAR_WIDTH,
  height: number = CALL_BAR_COMPACT_HEIGHT,
): { x: number; y: number } {
  const maxX = area.x + Math.max(0, area.width - width);
  const maxY = area.y + Math.max(0, area.height - height);
  const defaultX = area.x + (area.width - width) / 2;
  const defaultY = area.y + CALL_BAR_MARGIN_TOP;

  const rawX = typeof x === 'number' && Number.isFinite(x) ? x : defaultX;
  const rawY = typeof y === 'number' && Number.isFinite(y) ? y : defaultY;

  return {
    x: Math.round(Math.max(area.x, Math.min(maxX, rawX))),
    y: Math.round(Math.max(area.y, Math.min(maxY, rawY))),
  };
}

/**
 * Compute anchored window bounds when expanding or collapsing the floating CallBar
 * so the pill stays visually stationary and the chat popover expands downward or
 * upward without ever clipping off the display edges.
 */
export function computeAnchoredCallBarBounds(
  anchor: { x: number; y: number },
  size: { width: number; height: number },
  area: DisplayRect,
  compactHeight: number = CALL_BAR_COMPACT_HEIGHT,
): AnchoredCallBarBounds {
  const safeWidth = Math.max(
    300,
    Math.min(Math.min(480, Math.max(300, area.width)), Math.round(Number(size.width) || CALL_BAR_WIDTH)),
  );
  const safeHeight = Math.max(
    compactHeight,
    Math.min(Math.min(540, Math.max(compactHeight, area.height)), Math.round(Number(size.height) || compactHeight)),
  );

  const clampedAnchor = clampCallBarPosition(anchor.x, anchor.y, area, safeWidth, compactHeight);
  const winX = clampedAnchor.x;

  const fitsDown = clampedAnchor.y + safeHeight <= area.y + area.height;
  const fitsUp = clampedAnchor.y + compactHeight - safeHeight >= area.y;

  let verticalAlign: 'top' | 'bottom';
  let winY: number;
  if (fitsDown) {
    verticalAlign = 'top';
    winY = clampedAnchor.y;
  } else if (fitsUp) {
    verticalAlign = 'bottom';
    winY = clampedAnchor.y + compactHeight - safeHeight;
  } else {
    const spaceBelow = area.y + area.height - (clampedAnchor.y + compactHeight);
    const spaceAbove = clampedAnchor.y - area.y;
    verticalAlign = spaceBelow >= spaceAbove ? 'top' : 'bottom';
    winY = verticalAlign === 'top' ? clampedAnchor.y : clampedAnchor.y + compactHeight - safeHeight;
  }

  const maxWinY = area.y + Math.max(0, area.height - safeHeight);
  winY = Math.round(Math.max(area.y, Math.min(maxWinY, winY)));

  return {
    x: winX,
    y: winY,
    width: safeWidth,
    height: safeHeight,
    verticalAlign,
    anchorX: clampedAnchor.x,
    anchorY: clampedAnchor.y,
  };
}
