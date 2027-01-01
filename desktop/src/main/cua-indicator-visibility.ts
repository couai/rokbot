import type { CuaDriverSnapshot } from '../shared/desktop-bridge.js';

/** Delay before showing the bottom floating CUA indicator and claiming global Escape. */
export const CUA_INDICATOR_DELAY_MS = 3000;

export function getEarliestActiveTaskStartMs(
  snap: CuaDriverSnapshot | null | undefined,
  fallbackNowMs?: number,
): number | null {
  if (!snap || !snap.running || snap.emergencyStopped) {
    return null;
  }
  const tasks =
    Array.isArray(snap.activeTasks) && snap.activeTasks.length > 0
      ? snap.activeTasks
      : snap.activeTask
        ? [snap.activeTask]
        : [];
  if (tasks.length > 0) {
    let earliest = Number.POSITIVE_INFINITY;
    for (const task of tasks) {
      if (typeof task.startedAtMs === 'number' && Number.isFinite(task.startedAtMs)) {
        if (task.startedAtMs < earliest) {
          earliest = task.startedAtMs;
        }
      }
    }
    if (Number.isFinite(earliest)) {
      return earliest;
    }
  }
  if (typeof snap.updatedAtMs === 'number' && Number.isFinite(snap.updatedAtMs)) {
    return snap.updatedAtMs;
  }
  return typeof fallbackNowMs === 'number' && Number.isFinite(fallbackNowMs)
    ? fallbackNowMs
    : Date.now();
}

export interface CuaIndicatorVisibilityOptions {
  delayMs?: number;
  enabled?: boolean;
  now?: () => number;
  onShow: () => void;
  onHide: () => void;
}

/**
 * Delays surfacing the floating bottom CUA indicator until a non-silent CUA
 * operation has been running continuously for at least `delayMs` (default 3000ms),
 * so fast CUA actions never flash on screen.
 */
export class CuaIndicatorVisibilityController {
  private readonly delayMs: number;
  private readonly now: () => number;
  private readonly onShow: () => void;
  private readonly onHide: () => void;

  private latestSnap: CuaDriverSnapshot | null = null;
  private fallbackStartMs: number | null = null;
  private enabled: boolean;
  private visible = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private scheduledTargetMs: number | null = null;

  constructor(options: CuaIndicatorVisibilityOptions) {
    this.delayMs = Math.max(0, options.delayMs ?? CUA_INDICATOR_DELAY_MS);
    this.enabled = options.enabled !== false;
    this.now = options.now ?? (() => Date.now());
    this.onShow = options.onShow;
    this.onHide = options.onHide;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.enabled === next) {
      return;
    }
    this.enabled = next;
    if (!this.enabled) {
      this.clearTimer();
      if (this.visible) {
        this.visible = false;
        this.onHide();
      }
      return;
    }
    if (this.latestSnap) {
      this.update(this.latestSnap);
    }
  }

  isVisible(): boolean {
    return this.visible;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.scheduledTargetMs = null;
  }

  update(snap: CuaDriverSnapshot | null | undefined): void {
    this.latestSnap = snap ?? null;
    if (!this.latestSnap || !this.latestSnap.running || this.latestSnap.emergencyStopped) {
      this.fallbackStartMs = null;
    } else if (this.fallbackStartMs === null) {
      this.fallbackStartMs = this.now();
    }
    if (!this.enabled) {
      this.clearTimer();
      if (this.visible) {
        this.visible = false;
        this.onHide();
      }
      return;
    }
    const startedAt = getEarliestActiveTaskStartMs(this.latestSnap, this.fallbackStartMs ?? this.now());
    if (startedAt === null) {
      this.clearTimer();
      if (this.visible) {
        this.visible = false;
        this.onHide();
      }
      return;
    }

    const elapsedMs = Math.max(0, this.now() - startedAt);
    const remainingMs = Math.max(0, this.delayMs - elapsedMs);
    if (remainingMs === 0) {
      this.clearTimer();
      if (!this.visible) {
        this.visible = true;
        this.onShow();
      }
      return;
    }

    if (this.visible) {
      return;
    }

    const targetMs = startedAt + this.delayMs;
    if (this.timer !== null && this.scheduledTargetMs !== null && this.scheduledTargetMs <= targetMs) {
      return;
    }

    this.clearTimer();
    this.scheduledTargetMs = targetMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.scheduledTargetMs = null;
      const currentStartedAt = getEarliestActiveTaskStartMs(
        this.latestSnap,
        this.fallbackStartMs ?? this.now(),
      );
      if (currentStartedAt === null) {
        return;
      }
      const currentElapsed = Math.max(0, this.now() - currentStartedAt);
      if (currentElapsed < this.delayMs) {
        this.update(this.latestSnap);
        return;
      }
      if (!this.visible) {
        this.visible = true;
        this.onShow();
      }
    }, remainingMs);
    this.timer.unref?.();
  }

  dispose(): void {
    this.clearTimer();
    this.latestSnap = null;
    this.fallbackStartMs = null;
    if (this.visible) {
      this.visible = false;
      this.onHide();
    }
  }
}
