import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  DesktopPlatform,
  ScreenPickBotMeta,
  ScreenPickElementInfo,
  ScreenPickItem,
  ScreenPickOverlayState,
  ScreenPickRect,
  ScreenPickTarget,
} from '../shared/desktop-bridge.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_PICK_COLOR = '#1680f3';
export const HOVER_THROTTLE_MS = 80;
export const DRAG_PICK_THRESHOLD_PX = 8;

export function defaultSpotlightShortcut(platform: DesktopPlatform | NodeJS.Platform = process.platform): string {
  if (platform === 'darwin' || platform === 'win32') return 'Alt+Space';
  return 'Control+Alt+Space';
}

export function parseMediaSourceWindowId(mediaSourceId: string | null | undefined): number | null {
  if (!mediaSourceId) return null;
  const match = /^window:(\d+):/.exec(String(mediaSourceId).trim());
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function buildHelperExcludeArgs(opts: {
  excludePid?: number;
  excludeWindowIds?: readonly number[];
}): string[] {
  const args: string[] = [];
  if (typeof opts.excludePid === 'number' && Number.isInteger(opts.excludePid) && opts.excludePid > 0) {
    args.push('--exclude-pid', String(opts.excludePid));
  }
  const ids = Array.from(
    new Set((opts.excludeWindowIds ?? []).filter((id) => Number.isInteger(id) && id > 0)),
  );
  if (ids.length > 0) {
    args.push('--exclude-window-ids', ids.join(','));
  }
  return args;
}

export function rectFromPoints(
  a: { x: number; y: number },
  b: { x: number; y: number },
): ScreenPickRect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(0, Math.round(Math.abs(a.x - b.x))),
    height: Math.max(0, Math.round(Math.abs(a.y - b.y))),
  };
}

export function clampRectToBounds(
  rect: ScreenPickRect,
  bounds: ScreenPickRect,
): ScreenPickRect {
  const x0 = Math.max(bounds.x, rect.x);
  const y0 = Math.max(bounds.y, rect.y);
  const x1 = Math.min(bounds.x + bounds.width, rect.x + rect.width);
  const y1 = Math.min(bounds.y + bounds.height, rect.y + rect.height);
  return {
    x: Math.round(x0),
    y: Math.round(y0),
    width: Math.max(0, Math.round(x1 - x0)),
    height: Math.max(0, Math.round(y1 - y0)),
  };
}

export function toDisplayLocalRect(
  rect: ScreenPickRect,
  displayBounds: ScreenPickRect,
): ScreenPickRect {
  return {
    x: Math.round(rect.x - displayBounds.x),
    y: Math.round(rect.y - displayBounds.y),
    width: Math.max(0, Math.round(rect.width)),
    height: Math.max(0, Math.round(rect.height)),
  };
}

export function rectsNearlyEqual(a: ScreenPickRect, b: ScreenPickRect, tol = 2): boolean {
  return (
    Math.abs(a.x - b.x) <= tol &&
    Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.width - b.width) <= tol &&
    Math.abs(a.height - b.height) <= tol
  );
}

export function formatScreenPickContextNote(picks: readonly ScreenPickItem[]): string {
  if (!picks.length) return '';
  const lines = picks.map((p, idx) => {
    const parts: string[] = [];
    if (p.target?.appName) parts.push(p.target.appName);
    if (p.target?.windowTitle) parts.push(p.target.windowTitle);
    const label = p.target?.element?.label || p.target?.element?.roleDescription || p.target?.element?.role;
    if (label) parts.push(`element: ${label}`);
    if (p.target?.element?.url) parts.push(`url: ${p.target.element.url}`);
    const size = `${Math.round(p.rect.width)}x${Math.round(p.rect.height)}`;
    const head = parts.length > 0 ? parts.join(' — ') : 'Screen region';
    const textSnippet = p.target?.element?.value?.trim();
    const extra = textSnippet ? ` | text: ${JSON.stringify(textSnippet.slice(0, 180))}` : '';
    return `[Screen Context #${idx + 1}: ${head} (${size})${extra}]`;
  });
  return lines.join('\n');
}

export interface ScreenPickDisplayInfo {
  id: string;
  bounds: ScreenPickRect;
  scaleFactor: number;
}

export interface ScreenPickHelperResult {
  ok: boolean;
  target?: {
    appName?: string;
    appBundleId?: string;
    appPid?: number;
    windowId?: number;
    windowTitle?: string;
    windowFrame?: ScreenPickRect;
    element?: ScreenPickElementInfo;
  } | null;
  axTrusted?: boolean;
  error?: string;
}

export interface ScreenPickCaptureResult {
  base64: string;
  mimeType: 'image/png';
  width: number;
  height: number;
  filename: string;
}

export interface ScreenPickControllerDeps {
  platform: DesktopPlatform;
  excludePid?: number;
  getExcludeWindowIds?: () => number[];
  helperPath?: string | null;
  getDisplays: () => ScreenPickDisplayInfo[];
  getDisplayNearestPoint: (pt: { x: number; y: number }) => ScreenPickDisplayInfo;
  ensureOverlays: (displays: ScreenPickDisplayInfo[]) => void | Promise<void>;
  hideOverlays: () => void;
  broadcastState: (state: ScreenPickOverlayState) => void;
  emitPicked: (item: ScreenPickItem, mode: 'first' | 'replace' | 'add', replaces: string[]) => void;
  emitUnpicked: (pickId: string) => void;
  emitVoicePicked?: (item: ScreenPickItem) => void;
  inspectPoint?: (pt: { x: number; y: number }) => Promise<ScreenPickTarget | null>;
  inspectArea?: (rect: ScreenPickRect) => Promise<ScreenPickTarget | null>;
  captureRect?: (rect: ScreenPickRect, display: ScreenPickDisplayInfo) => Promise<ScreenPickCaptureResult | null>;
  listWindowsFallback?: () => Promise<Array<{ appName: string; title: string; bounds: ScreenPickRect; pid?: number; id?: string }>>;
  captureDisplayFallback?: (display: ScreenPickDisplayInfo, localRect: ScreenPickRect) => Promise<ScreenPickCaptureResult | null>;
  now?: () => number;
}

export function resolveDefaultMacCuaHelperPath(baseDir?: string): string | null {
  const candidates = [
    process.env.ROKBOT_CUA_HELPER_BIN || '',
    baseDir ? path.join(baseDir, 'assets', 'bin', 'rokbot-cua-helper') : '',
    path.join(process.resourcesPath ?? '', 'app.asar.unpacked', 'assets', 'bin', 'rokbot-cua-helper'),
    path.join(process.resourcesPath ?? '', 'assets', 'bin', 'rokbot-cua-helper'),
  ].filter(Boolean);
  return candidates[0] ?? null;
}

async function runHelperJson<T>(helperPath: string, args: string[], timeoutMs = 4500): Promise<T | null> {
  try {
    const { stdout } = await execFileAsync(helperPath, args, {
      timeout: timeoutMs,
      maxBuffer: 24 * 1024 * 1024,
    });
    const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!line) return null;
    return JSON.parse(line) as T;
  } catch {
    return null;
  }
}

function normalizeTarget(raw: ScreenPickHelperResult['target'], fallbackRect?: ScreenPickRect): ScreenPickTarget | null {
  if (!raw || typeof raw !== 'object') return null;
  const winFrame = raw.windowFrame ?? fallbackRect;
  if (!winFrame || winFrame.width <= 0 || winFrame.height <= 0) return null;
  const el = raw.element;
  const pickRect =
    el?.frame && el.frame.width >= 8 && el.frame.height >= 8 ? el.frame : winFrame;
  const label =
    el?.label?.trim() ||
    raw.windowTitle?.trim() ||
    el?.roleDescription?.trim() ||
    el?.role?.trim() ||
    undefined;
  return {
    appName: raw.appName?.trim() || '',
    ...(raw.appBundleId ? { appBundleId: raw.appBundleId } : {}),
    ...(typeof raw.appPid === 'number' ? { appPid: raw.appPid } : {}),
    ...(typeof raw.windowId === 'number' ? { windowId: raw.windowId } : {}),
    ...(raw.windowTitle ? { windowTitle: raw.windowTitle } : {}),
    windowFrame: winFrame,
    ...(el ? { element: el } : {}),
    rect: pickRect,
    ...(label ? { label } : {}),
  };
}

export class ScreenPickController {
  private readonly deps: ScreenPickControllerDeps;
  private readonly now: () => number;

  private active = false;
  private voiceActive = false;
  private bot: ScreenPickBotMeta | null = null;
  private hover: ScreenPickTarget | null = null;
  private selections: ScreenPickItem[] = [];
  private pointer: { x: number; y: number } | null = null;
  private hoverInFlight = false;
  private lastHoverAt = 0;
  private generation = 0;

  constructor(deps: ScreenPickControllerDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
  }

  isActive(): boolean {
    return this.active;
  }

  async inspectPointAt(pt: { x: number; y: number }): Promise<ScreenPickTarget | null> {
    if (this.deps.inspectPoint) {
      return await this.deps.inspectPoint(pt).catch(() => null);
    }
    return await this.defaultInspectPoint(pt).catch(() => null);
  }

  getState(): ScreenPickOverlayState {
    return {
      active: this.active,
      voiceActive: this.voiceActive,
      bot: this.bot ? { ...this.bot } : null,
      hover: this.hover ? { ...this.hover } : null,
      selections: this.selections.map((s) => ({ ...s })),
      pointer: this.pointer ? { ...this.pointer } : null,
    };
  }

  private pushState(): void {
    this.deps.broadcastState(this.getState());
  }

  async start(opts?: { bot?: ScreenPickBotMeta | null; voiceActive?: boolean }): Promise<ScreenPickOverlayState> {
    this.generation += 1;
    this.active = true;
    this.voiceActive = Boolean(opts?.voiceActive);
    if (opts?.bot !== undefined) {
      this.bot = opts.bot ? { ...opts.bot } : null;
    }
    this.hover = null;
    this.selections = [];
    const displays = this.deps.getDisplays();
    await this.deps.ensureOverlays(displays);
    this.pushState();
    return this.getState();
  }

  stop(): ScreenPickOverlayState {
    this.generation += 1;
    this.active = false;
    this.voiceActive = false;
    this.hover = null;
    this.selections = [];
    this.pointer = null;
    this.hoverInFlight = false;
    this.deps.hideOverlays();
    this.pushState();
    return this.getState();
  }

  setBot(bot: ScreenPickBotMeta | null): ScreenPickOverlayState {
    this.bot = bot ? { ...bot } : null;
    if (this.active) this.pushState();
    return this.getState();
  }

  setVoiceActive(voiceActive: boolean): ScreenPickOverlayState {
    this.voiceActive = Boolean(voiceActive);
    if (this.active) this.pushState();
    return this.getState();
  }

  unselect(pickId: string): boolean {
    const idx = this.selections.findIndex((s) => s.pickId === pickId);
    if (idx < 0) return false;
    this.selections = this.selections.filter((s) => s.pickId !== pickId);
    this.deps.emitUnpicked(pickId);
    this.pushState();
    return true;
  }

  private async resolveHelperPath(): Promise<string | null> {
    if (this.deps.platform !== 'darwin') return null;
    const candidate = this.deps.helperPath ?? resolveDefaultMacCuaHelperPath();
    if (!candidate) return null;
    try {
      const st = await fs.stat(candidate);
      return st.isFile() ? candidate : null;
    } catch {
      return null;
    }
  }

  private getHelperExcludeArgs(): string[] {
    if (this.deps.getExcludeWindowIds) {
      return buildHelperExcludeArgs({
        excludePid: this.deps.excludePid,
        excludeWindowIds: this.deps.getExcludeWindowIds(),
      });
    }
    return buildHelperExcludeArgs({
      excludePid: this.deps.excludePid ?? process.pid,
    });
  }

  private async defaultInspectPoint(pt: { x: number; y: number }): Promise<ScreenPickTarget | null> {
    const helper = await this.resolveHelperPath();
    if (helper) {
      const res = await runHelperJson<ScreenPickHelperResult>(helper, [
        'inspect-point',
        '--x', String(Math.round(pt.x)),
        '--y', String(Math.round(pt.y)),
        ...this.getHelperExcludeArgs(),
      ]);
      if (res?.ok) {
        return normalizeTarget(res.target);
      }
    }
    if (this.deps.listWindowsFallback) {
      const wins = await this.deps.listWindowsFallback().catch(() => []);
      const hit = wins.find(
        (w) =>
          w.bounds.width > 0 &&
          w.bounds.height > 0 &&
          pt.x >= w.bounds.x &&
          pt.x <= w.bounds.x + w.bounds.width &&
          pt.y >= w.bounds.y &&
          pt.y <= w.bounds.y + w.bounds.height,
      );
      if (hit) {
        return {
          appName: hit.appName,
          windowTitle: hit.title,
          windowFrame: hit.bounds,
          rect: hit.bounds,
          ...(hit.pid ? { appPid: hit.pid } : {}),
          label: hit.title || hit.appName,
        };
      }
    }
    return null;
  }

  private async defaultInspectArea(rect: ScreenPickRect): Promise<ScreenPickTarget | null> {
    const helper = await this.resolveHelperPath();
    if (helper) {
      const res = await runHelperJson<ScreenPickHelperResult>(helper, [
        'inspect-area',
        '--x', String(Math.round(rect.x)),
        '--y', String(Math.round(rect.y)),
        '--width', String(Math.max(1, Math.round(rect.width))),
        '--height', String(Math.max(1, Math.round(rect.height))),
        ...this.getHelperExcludeArgs(),
      ]);
      if (res?.ok && res.target) {
        const normalized = normalizeTarget(res.target, rect);
        if (normalized) return { ...normalized, rect };
      }
    }
    return {
      appName: '',
      windowFrame: rect,
      rect,
      label: `${Math.round(rect.width)}×${Math.round(rect.height)}`,
    };
  }

  private async defaultCaptureRect(
    globalRect: ScreenPickRect,
    display: ScreenPickDisplayInfo,
  ): Promise<ScreenPickCaptureResult | null> {
    const clamped = clampRectToBounds(globalRect, display.bounds);
    if (clamped.width < 2 || clamped.height < 2) return null;
    const localRect = toDisplayLocalRect(clamped, display.bounds);
    const filename = `screen-pick-${Date.now()}-${Math.round(clamped.width)}x${Math.round(clamped.height)}.png`;

    const helper = await this.resolveHelperPath();
    if (helper) {
      const res = await runHelperJson<{
        ok?: boolean;
        base64?: string;
        width?: number;
        height?: number;
      }>(
        helper,
        [
          'screenshot',
          '--display-id', String(display.id),
          '--crop', `${localRect.x},${localRect.y},${localRect.width},${localRect.height}`,
          ...this.getHelperExcludeArgs(),
          '--format', 'png',
        ],
        8000,
      );
      if (res?.ok && res.base64) {
        return {
          base64: res.base64,
          mimeType: 'image/png',
          width: res.width ?? clamped.width,
          height: res.height ?? clamped.height,
          filename,
        };
      }
    }

    if (this.deps.captureDisplayFallback) {
      const fb = await this.deps.captureDisplayFallback(display, localRect).catch(() => null);
      if (fb) return fb;
    }

    if (this.deps.platform === 'darwin') {
      const tmpFile = path.join(os.tmpdir(), `rokbot-pick-${process.pid}-${Date.now()}.png`);
      try {
        await execFileAsync(
          'screencapture',
          ['-x', '-R', `${clamped.x},${clamped.y},${clamped.width},${clamped.height}`, '-t', 'png', tmpFile],
          { timeout: 6000 },
        );
        const buf = await fs.readFile(tmpFile);
        return {
          base64: buf.toString('base64'),
          mimeType: 'image/png',
          width: clamped.width,
          height: clamped.height,
          filename,
        };
      } catch {
        return null;
      } finally {
        await fs.rm(tmpFile, { force: true }).catch(() => undefined);
      }
    }

    return null;
  }

  async hoverAt(pt: { x: number; y: number }): Promise<ScreenPickTarget | null> {
    if (!this.active) return null;
    this.pointer = { x: Math.round(pt.x), y: Math.round(pt.y) };
    const ts = this.now();
    if (this.hoverInFlight || ts - this.lastHoverAt < HOVER_THROTTLE_MS) {
      return this.hover;
    }
    this.hoverInFlight = true;
    this.lastHoverAt = ts;
    const gen = this.generation;
    try {
      const target = await (this.deps.inspectPoint
        ? this.deps.inspectPoint(this.pointer)
        : this.defaultInspectPoint(this.pointer));
      if (!this.active || gen !== this.generation) return null;
      this.hover = target;
      this.pushState();
      return target;
    } finally {
      this.hoverInFlight = false;
    }
  }

  private async commitPick(
    scope: 'element' | 'window' | 'area',
    rect: ScreenPickRect,
    target: ScreenPickTarget | null,
    additive: boolean,
  ): Promise<ScreenPickItem | null> {
    if (!this.active) return null;
    const gen = this.generation;
    const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    const display = this.deps.getDisplayNearestPoint(center);
    const clamped = clampRectToBounds(rect, display.bounds);
    if (clamped.width < 4 || clamped.height < 4) return null;

    if (additive) {
      const dup = this.selections.find((s) => rectsNearlyEqual(s.rect, clamped));
      if (dup) {
        this.unselect(dup.pickId);
        return null;
      }
    }

    const screenshot = await (this.deps.captureRect
      ? this.deps.captureRect(clamped, display)
      : this.defaultCaptureRect(clamped, display));
    if (!this.active || gen !== this.generation || !screenshot) return null;

    const item: ScreenPickItem = {
      pickId: `pick-${crypto.randomUUID()}`,
      scope,
      rect: clamped,
      displayId: display.id,
      target: target ? { ...target, rect: clamped } : { appName: '', windowFrame: clamped, rect: clamped },
      screenshot,
      createdAtMs: this.now(),
    };

    const replaces = additive ? [] : this.selections.map((s) => s.pickId);
    const mode: 'first' | 'replace' | 'add' =
      this.selections.length === 0 ? 'first' : additive ? 'add' : 'replace';

    this.selections = additive ? [...this.selections, item] : [item];
    this.deps.emitPicked(item, mode, replaces);
    if (this.voiceActive && this.deps.emitVoicePicked) {
      this.deps.emitVoicePicked(item);
    }
    this.pushState();
    return item;
  }

  async pickAt(pt: { x: number; y: number }, opts?: { additive?: boolean }): Promise<ScreenPickItem | null> {
    if (!this.active) return null;
    const target = await (this.deps.inspectPoint
      ? this.deps.inspectPoint(pt)
      : this.defaultInspectPoint(pt));
    if (!target) {
      // Fallback: pick a small centered region or display? Official cancels on no_target.
      return null;
    }
    const scope: 'element' | 'window' = target.element?.frame ? 'element' : 'window';
    return this.commitPick(scope, target.rect, target, Boolean(opts?.additive));
  }

  async pickArea(rect: ScreenPickRect, opts?: { additive?: boolean }): Promise<ScreenPickItem | null> {
    if (!this.active) return null;
    if (rect.width < DRAG_PICK_THRESHOLD_PX && rect.height < DRAG_PICK_THRESHOLD_PX) {
      return this.pickAt({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }, opts);
    }
    const target = await (this.deps.inspectArea
      ? this.deps.inspectArea(rect)
      : this.defaultInspectArea(rect));
    return this.commitPick('area', rect, target, Boolean(opts?.additive));
  }
}
