import {
  DEFAULT_LIVE_VISION_BYTE_THRESHOLD,
  DEFAULT_LIVE_VISION_CHANGED_RATIO,
  computeFrameFingerprint,
  formatLiveVisionContextNote,
  hasSignificantFrameChange,
  type LiveVisionCaptureResult,
  type LiveVisionWindowContext,
} from './live-vision.js';

export interface TeachDesktopCursorElement {
  role?: string;
  roleDescription?: string;
  label?: string;
  value?: string;
  url?: string;
}

export interface TeachDesktopCursorMeta {
  x: number;
  y: number;
  nx: number;
  ny: number;
  displayWidth: number;
  displayHeight: number;
  appName?: string;
  windowTitle?: string;
  element?: TeachDesktopCursorElement;
}

export interface TeachDesktopStepFrameResult {
  ok: boolean;
  imageDataUrl?: string;
  mimeType?: 'image/jpeg' | 'image/png';
  note?: string;
  cursor?: TeachDesktopCursorMeta;
  skippedReason?: 'in_flight' | 'rate_limited' | 'unchanged' | 'capture_failed';
  frameCount: number;
  capturedAtMs: number;
}

export interface TeachDesktopCaptureOptions {
  captureScreen: () => Promise<LiveVisionCaptureResult | null>;
  readActiveWindow?: () => Promise<LiveVisionWindowContext | null>;
  inspectCursorPoint?: (point: { x: number; y: number }) => Promise<{
    appName?: string;
    windowTitle?: string;
    element?: TeachDesktopCursorElement;
  } | null>;
  getCursorPoint?: () => { x: number; y: number };
  getDisplayForPoint?: (point: { x: number; y: number }) => {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  minIntervalMs?: number;
  byteDiffThreshold?: number;
  changedRatioThreshold?: number;
  now?: () => number;
}

const DEFAULT_MIN_INTERVAL_MS = 1000;
const FORCE_TRIGGERS = new Set(['start', 'click', 'annotation', 'pick', 'manual']);

/**
 * Desktop Teach-by-Demonstration capture controller:
 * combines screen capture, real cursor position (logical + normalized 0-999),
 * active window metadata, and optional AX element inspection under the cursor.
 */
export class TeachDesktopCaptureController {
  private readonly captureScreenFn: TeachDesktopCaptureOptions['captureScreen'];
  private readonly readActiveWindowFn?: TeachDesktopCaptureOptions['readActiveWindow'];
  private readonly inspectCursorPointFn?: TeachDesktopCaptureOptions['inspectCursorPoint'];
  private readonly getCursorPointFn: () => { x: number; y: number };
  private readonly getDisplayForPointFn: (pt: { x: number; y: number }) => {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  private readonly minIntervalMs: number;
  private readonly byteDiffThreshold: number;
  private readonly changedRatioThreshold: number;
  private readonly now: () => number;

  private activeSessionId: string | null = null;
  private frameCount = 0;
  private lastCaptureAtMs: number | null = null;
  private lastFingerprint: Uint8Array | null = null;
  private lastRawLen: number | null = null;
  private lastNote: string | null = null;
  private inFlight = false;
  private epoch = 0;
  private activeCaptureToken = 0;

  constructor(opts: TeachDesktopCaptureOptions) {
    this.captureScreenFn = opts.captureScreen;
    this.readActiveWindowFn = opts.readActiveWindow;
    this.inspectCursorPointFn = opts.inspectCursorPoint;
    this.getCursorPointFn = opts.getCursorPoint ?? (() => ({ x: 0, y: 0 }));
    this.getDisplayForPointFn =
      opts.getDisplayForPoint ?? (() => ({ x: 0, y: 0, width: 1280, height: 720 }));
    this.minIntervalMs = Math.max(250, opts.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS);
    this.byteDiffThreshold = opts.byteDiffThreshold ?? DEFAULT_LIVE_VISION_BYTE_THRESHOLD;
    this.changedRatioThreshold = opts.changedRatioThreshold ?? DEFAULT_LIVE_VISION_CHANGED_RATIO;
    this.now = opts.now ?? (() => Date.now());
  }

  reset(sessionId: string | null = null): void {
    this.epoch += 1;
    this.activeCaptureToken += 1;
    this.inFlight = false;
    this.activeSessionId = sessionId;
    this.frameCount = 0;
    this.lastCaptureAtMs = null;
    this.lastFingerprint = null;
    this.lastRawLen = null;
    this.lastNote = null;
  }

  getFrameCount(): number {
    return this.frameCount;
  }

  async captureStepFrame(params: {
    sessionId?: string;
    trigger?: string;
    force?: boolean;
    inspectCursor?: boolean;
  } = {}): Promise<TeachDesktopStepFrameResult> {
    const sid = params.sessionId ?? 'default';
    if (this.activeSessionId !== sid) {
      this.reset(sid);
    }
    const ts = this.now();
    const force = Boolean(params.force || (params.trigger && FORCE_TRIGGERS.has(params.trigger)));

    if (this.inFlight && !force) {
      return {
        ok: true,
        skippedReason: 'in_flight',
        frameCount: this.frameCount,
        capturedAtMs: ts,
      };
    }
    if (!force && this.lastCaptureAtMs !== null && ts - this.lastCaptureAtMs < this.minIntervalMs) {
      return {
        ok: true,
        skippedReason: 'rate_limited',
        frameCount: this.frameCount,
        capturedAtMs: ts,
      };
    }

    const pt = this.getCursorPointFn();
    const display = this.getDisplayForPointFn(pt);
    const dispW = Math.max(1, Math.round(display.width));
    const dispH = Math.max(1, Math.round(display.height));
    const relX = Math.max(0, Math.min(dispW, pt.x - display.x));
    const relY = Math.max(0, Math.min(dispH, pt.y - display.y));
    const nx = Math.max(0, Math.min(999, Math.round((relX / dispW) * 999)));
    const ny = Math.max(0, Math.min(999, Math.round((relY / dispH) * 999)));

    const myEpoch = this.epoch;
    const myToken = ++this.activeCaptureToken;
    this.inFlight = true;
    try {
      const [shot, activeWin, hit] = await Promise.all([
        this.captureScreenFn(),
        this.readActiveWindowFn ? this.readActiveWindowFn().catch(() => null) : Promise.resolve(null),
        params.inspectCursor !== false && this.inspectCursorPointFn
          ? this.inspectCursorPointFn(pt).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (myEpoch !== this.epoch || myToken !== this.activeCaptureToken) {
        return {
          ok: false,
          skippedReason: 'capture_failed',
          frameCount: this.frameCount,
          capturedAtMs: ts,
        };
      }

      const appName = hit?.appName?.trim() || activeWin?.appName?.trim() || undefined;
      const windowTitle = hit?.windowTitle?.trim() || activeWin?.title?.trim() || undefined;
      const cursor: TeachDesktopCursorMeta = {
        x: Math.round(relX),
        y: Math.round(relY),
        nx,
        ny,
        displayWidth: dispW,
        displayHeight: dispH,
        ...(appName ? { appName } : {}),
        ...(windowTitle ? { windowTitle } : {}),
        ...(hit?.element ? { element: hit.element } : {}),
      };

      const note = formatLiveVisionContextNote({
        appName,
        title: windowTitle,
        url: hit?.element?.url,
        selectedText: hit?.element?.value,
        elementSummary: hit?.element
          ? [hit.element.role, hit.element.label].filter(Boolean).join(' ')
          : undefined,
      });

      if (!shot || !shot.base64) {
        return {
          ok: false,
          skippedReason: 'capture_failed',
          cursor,
          ...(note ? { note } : {}),
          frameCount: this.frameCount,
          capturedAtMs: ts,
        };
      }

      const rawBytes = Buffer.from(shot.base64, 'base64');
      const fp = computeFrameFingerprint(rawBytes, 1024);
      const sizeDelta =
        this.lastRawLen === null || this.lastRawLen === 0
          ? 1
          : Math.abs(rawBytes.length - this.lastRawLen) / this.lastRawLen;
      const frameChanged =
        force ||
        sizeDelta > 0.015 ||
        hasSignificantFrameChange(this.lastFingerprint, fp, this.byteDiffThreshold, this.changedRatioThreshold);
      const noteChanged = Boolean(note && note !== this.lastNote);

      if (!frameChanged && !noteChanged) {
        this.lastCaptureAtMs = ts;
        return {
          ok: true,
          skippedReason: 'unchanged',
          cursor,
          ...(note ? { note } : {}),
          frameCount: this.frameCount,
          capturedAtMs: ts,
        };
      }

      this.frameCount += 1;
      this.lastCaptureAtMs = ts;
      this.lastFingerprint = fp;
      this.lastRawLen = rawBytes.length;
      if (note) this.lastNote = note;

      return {
        ok: true,
        imageDataUrl: `data:${shot.mimeType};base64,${shot.base64}`,
        mimeType: shot.mimeType,
        ...(note ? { note } : {}),
        cursor,
        frameCount: this.frameCount,
        capturedAtMs: ts,
      };
    } catch {
      return {
        ok: false,
        skippedReason: 'capture_failed',
        frameCount: this.frameCount,
        capturedAtMs: ts,
      };
    } finally {
      if (myEpoch === this.epoch && myToken === this.activeCaptureToken) {
        this.inFlight = false;
      }
    }
  }
}
