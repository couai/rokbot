import type { CuaActionResult } from '@rokbot/protocol';
import { raceWithAbort } from '../kernel/engine/tool-timeout-policy.js';
import { sha256Hex } from '../util/ids.js';
import type { BoxdExecRequest, BoxdExecResult } from './client.js';
import { compactUiTreePayload } from './compact-ui-tree.js';
import {
  assertSafeHotkey,
  createHostOsDriver,
  type HostDisplayInfo,
  type HostOsDriver,
  type HostScreenshotOutput,
} from './host-os-drivers.js';
import { isTryCuaToolBlocked } from './trycua-driver-client.js';

export const HOST_LOCAL_COMPUTER_ID = 'host-local';

export function computeHostScreenByteDiffRatio(
  prevBase64: string,
  nextBase64: string,
  byteThreshold = 8,
  samples = 1024,
): number {
  if (!prevBase64 && !nextBase64) return 0;
  if (!prevBase64 || !nextBase64) return 1;
  if (prevBase64 === nextBase64) return 0;
  return computeHostScreenBufferDiffRatio(
    Buffer.from(prevBase64, 'base64'),
    Buffer.from(nextBase64, 'base64'),
    byteThreshold,
    samples,
  );
}

export function computeHostScreenBufferDiffRatio(
  prev: Buffer,
  next: Buffer,
  byteThreshold = 8,
  samples = 1024,
): number {
  if (prev === next) return 0;
  if (prev.length === 0 && next.length === 0) return 0;
  if (prev.length === 0 || next.length === 0) return 1;
  const sizeDiff = Math.abs(prev.length - next.length) / Math.max(prev.length, next.length);
  if (sizeDiff > 0.015) return Math.min(1, sizeDiff + 0.05);
  const count = Math.max(16, Math.min(samples, prev.length, next.length));
  const stepP = prev.length / count;
  const stepN = next.length / count;
  let changed = 0;
  for (let i = 0; i < count; i++) {
    const a = prev[Math.min(prev.length - 1, Math.floor(i * stepP))] ?? 0;
    const b = next[Math.min(next.length - 1, Math.floor(i * stepN))] ?? 0;
    if (Math.abs(a - b) > byteThreshold) changed += 1;
  }
  return changed / count;
}

export function resolveScrollDeltas(args: Record<string, unknown>): { deltaX: number; deltaY: number } {
  const dir = typeof args.direction === 'string' ? args.direction.trim().toLowerCase() : '';
  if (dir === 'down' || dir === 'up' || dir === 'left' || dir === 'right') {
    const amountRaw = Number(args.amount ?? 3);
    const amount = Number.isFinite(amountRaw) ? Math.max(1, Math.min(30, amountRaw)) : 3;
    const px = Math.round(amount * 120);
    if (dir === 'down') return { deltaX: 0, deltaY: -px };
    if (dir === 'up') return { deltaX: 0, deltaY: px };
    if (dir === 'right') return { deltaX: -px, deltaY: 0 };
    return { deltaX: px, deltaY: 0 };
  }
  const deltaX = Number.isFinite(Number(args.deltaX)) ? Math.round(Number(args.deltaX)) : 0;
  const deltaY = Number.isFinite(Number(args.deltaY)) ? Math.round(Number(args.deltaY)) : -240;
  return { deltaX, deltaY };
}

const DISPLAY_CACHE_TTL_MS = 5_000;
const MAX_SCREEN_HASHES = 16;

function screenOptions(args: Record<string, unknown>) {
  return {
    displayId: typeof args.displayId === 'string' ? args.displayId : undefined,
    format: args.format === 'png' ? 'png' : 'jpeg',
    quality: typeof args.quality === 'number' && Number.isFinite(args.quality)
      ? Math.min(100, Math.max(10, Math.round(args.quality)))
      : 80,
    scale: 1,
  } as const;
}

function defaultSettleMs(tool: string): number {
  return tool === 'cua_mouse_move' || tool === 'cua_wait' || tool === 'cua_ax_press' ? 0 : 150;
}

function waitForCua(durationMs: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Host CUA wait aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, durationMs);
    timer.unref?.();
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

// Bound the number of expensive OS captures even for long settle budgets.
// Capture time counts toward the next deadline. An explicit step delay is
// a minimum, so an early change can never shorten a caller-requested pause.
async function pollScreenChange(
  before: HostScreenshotOutput | undefined,
  capture: () => Promise<HostScreenshotOutput | undefined>,
  budgetMs: number,
  minimumMs: number,
  signal: AbortSignal,
) {
  const start = performance.now();
  let target = before ? Math.min(budgetMs, Math.max(40, minimumMs)) : budgetMs;
  for (;;) {
    const remaining = Math.ceil(target - (performance.now() - start));
    if (remaining > 0) await waitForCua(remaining, signal);
    signal.throwIfAborted();
    const shot = await capture();
    signal.throwIfAborted();
    const changed = before && shot ? computeHostScreenBufferDiffRatio(before.bytes, shot.bytes) > 0.005 : undefined;
    if (changed || target === budgetMs || performance.now() - start >= budgetMs) return { shot, changed };
    target = target < 120 ? Math.min(120, budgetMs) : budgetMs;
  }
}

const MAX_TEXT_LENGTH = 10_000;
const CUA_BATCH_ALLOWED_TOOLS = new Set([
  'cua_click',
  'cua_mouse_move',
  'cua_drag',
  'cua_scroll',
  'cua_type_text',
  'cua_hotkey',
  'cua_wait',
  'cua_focus_window',
  'cua_launch_app',
  'cua_ax_press',
]);

export function normalizeHostCuaAction(rawAction: string): string {
  let clean = rawAction.trim();
  if (clean.startsWith('plg_cua_driver_')) {
    clean = clean.slice('plg_cua_driver_'.length);
  }
  const map: Record<string, string> = {
    displays: 'cua_displays',
    cua_displays: 'cua_displays',
    computer_displays: 'cua_displays',
    permissions: 'cua_permissions',
    cua_permissions: 'cua_permissions',
    computer_permissions: 'cua_permissions',
    observe: 'cua_observe',
    cua_observe: 'cua_observe',
    computer_observe: 'cua_observe',
    zoom: 'cua_zoom',
    cua_zoom: 'cua_zoom',
    computer_zoom: 'cua_zoom',
    act: 'cua_act',
    cua_act: 'cua_act',
    computer_act: 'cua_act',
    ax_press: 'cua_ax_press',
    cua_ax_press: 'cua_ax_press',
    cua_driver_call: 'cua_driver_call',
    computer_driver: 'cua_driver_call',
    emergency_stop: 'cua_emergency_stop',
    cua_emergency_stop: 'cua_emergency_stop',
    reset_emergency_stop: 'cua_reset_emergency_stop',
    cua_reset_emergency_stop: 'cua_reset_emergency_stop',
    active_window: 'cua_active_window',
    cua_active_window: 'cua_active_window',
    list_windows: 'cua_list_windows',
    cua_list_windows: 'cua_list_windows',
    windows: 'cua_list_windows',
    focus_window: 'cua_focus_window',
    cua_focus_window: 'cua_focus_window',
    launch_app: 'cua_launch_app',
    cua_launch_app: 'cua_launch_app',
    screenshot: 'cua_screenshot',
    cua_screenshot: 'cua_screenshot',
    ui_tree: 'cua_ui_tree',
    cua_ui_tree: 'cua_ui_tree',
    move: 'cua_mouse_move',
    mouse_move: 'cua_mouse_move',
    cua_mouse_move: 'cua_mouse_move',
    click: 'cua_click',
    cua_click: 'cua_click',
    double_click: 'cua_double_click',
    right_click: 'cua_right_click',
    drag: 'cua_drag',
    mouse_drag: 'cua_drag',
    cua_drag: 'cua_drag',
    scroll: 'cua_scroll',
    mouse_scroll: 'cua_scroll',
    cua_scroll: 'cua_scroll',
    type: 'cua_type_text',
    type_text: 'cua_type_text',
    cua_type_text: 'cua_type_text',
    hotkey: 'cua_hotkey',
    cua_hotkey: 'cua_hotkey',
    clipboard_read: 'cua_clipboard_read',
    cua_clipboard_read: 'cua_clipboard_read',
    clipboard_write: 'cua_clipboard_write',
    cua_clipboard_write: 'cua_clipboard_write',
    wait: 'cua_wait',
    cua_wait: 'cua_wait',
    batch: 'cua_batch',
    cua_batch: 'cua_batch',
    local_exec: 'cua_local_exec',
    cua_local_exec: 'cua_local_exec',
  };
  return map[clean] ?? clean;
}

export interface HostCuaExecutorOptions {
  osDriver?: HostOsDriver;
  execFn?: (req: BoxdExecRequest, signal?: AbortSignal) => Promise<BoxdExecResult>;
}

/** In-process only. These options never come from action JSON or go to a paired desktop. */
export interface HostCuaExecutionOptions {
  signal?: AbortSignal;
  onFrame?: (frame: HostScreenshotOutput & { digest: string }) => void;
}

export class HostCuaExecutor {
  readonly osDriver: HostOsDriver;
  private readonly execFn?: (req: BoxdExecRequest, signal?: AbortSignal) => Promise<BoxdExecResult>;
  private displayCache?: { expiresAt: number; displays: Promise<HostDisplayInfo[]> };
  private readonly screenHashes = new Map<string, string>();
  private emergencyStopped = false;
  private readonly activeControllers = new Set<AbortController>();

  constructor(opts: HostCuaExecutorOptions = {}) {
    this.osDriver = opts.osDriver ?? createHostOsDriver();
    this.execFn = opts.execFn;
  }

  isEmergencyStopped(): boolean {
    return this.emergencyStopped;
  }

  hasTryCuaDriver(): boolean {
    return Boolean(this.osDriver.hasTryCuaDriver && this.osDriver.callTryCuaDriver);
  }

  emergencyStop(_reason?: string): void {
    this.emergencyStopped = true;
    for (const ac of this.activeControllers) {
      ac.abort();
    }
    this.activeControllers.clear();
  }

  resetEmergencyStop(): void {
    this.emergencyStopped = false;
  }

  private getDisplays(signal?: AbortSignal): Promise<HostDisplayInfo[]> {
    const now = Date.now();
    let displaysPromise: Promise<HostDisplayInfo[]>;
    if (this.displayCache && now < this.displayCache.expiresAt) {
      displaysPromise = this.displayCache.displays;
    } else {
      // Share in-flight enumeration as well as the short-lived result.
      const displays = this.osDriver.getDisplays().catch((error) => {
        if (this.displayCache?.displays === displays) this.displayCache = undefined;
        throw error;
      });
      this.displayCache = { expiresAt: now + DISPLAY_CACHE_TTL_MS, displays };
      displaysPromise = displays;
    }
    return signal ? raceWithAbort(displaysPromise, signal, 'CUA displays') : displaysPromise;
  }

  private screenPayload(shot: HostScreenshotOutput, ifNoneMatchHash: unknown, onFrame?: HostCuaExecutionOptions['onFrame']) {
    const digest = sha256Hex(shot.bytes);
    const screenHash = digest.slice(0, 16);
    const matched = ifNoneMatchHash === screenHash || ifNoneMatchHash === digest;
    const screenUnchanged = typeof ifNoneMatchHash === 'string'
      ? matched : this.screenHashes.get(shot.displayId) === screenHash;
    this.screenHashes.delete(shot.displayId);
    this.screenHashes.set(shot.displayId, screenHash);
    if (this.screenHashes.size > MAX_SCREEN_HASHES) {
      this.screenHashes.delete(this.screenHashes.keys().next().value!);
    }
    onFrame?.({ ...shot, digest });
    return {
      ...(onFrame || matched ? {} : { screenshotBase64: shot.bytes.toString('base64') }),
      mimeType: shot.contentType,
      width: shot.width,
      height: shot.height,
      logicalWidth: shot.logicalWidth,
      logicalHeight: shot.logicalHeight,
      scaleFactor: shot.scaleFactor,
      displayId: shot.displayId,
      screenHash,
      ...(screenUnchanged ? { screenUnchanged: true } : {}),
    };
  }

  private async resolveDisplay(
    displayId?: string,
    cachedDisplays?: HostDisplayInfo[],
    signal?: AbortSignal,
  ): Promise<HostDisplayInfo | null> {
    const displays = cachedDisplays ?? (await this.getDisplays(signal));
    if (displays.length === 0) return null;
    return (
      (displayId ? displays.find((d) => d.id === displayId || d.name === displayId) : undefined) ??
      displays.find((d) => d.isPrimary) ??
      displays[0]!
    );
  }

  private async resolveCoordinates(
    x: unknown,
    y: unknown,
    coordinateSpace?: unknown,
    displayId?: string,
    cachedDisplays?: HostDisplayInfo[],
    signal?: AbortSignal,
  ): Promise<{ x: number; y: number }> {
    const rawX = Number(x);
    const rawY = Number(y);
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
      throw new Error(`Invalid coordinates (${String(x)}, ${String(y)})`);
    }
    const displays = cachedDisplays ?? (await this.getDisplays(signal));
    if (coordinateSpace === 'normalized') {
      const disp = await this.resolveDisplay(displayId, displays, signal);
      if (disp) {
        const clampedX = Math.max(0, Math.min(999, rawX));
        const clampedY = Math.max(0, Math.min(999, rawY));
        return {
          x: Math.round(disp.x + (clampedX / 999) * Math.max(1, disp.width - 1)),
          y: Math.round(disp.y + (clampedY / 999) * Math.max(1, disp.height - 1)),
        };
      }
    }
    const insideAny =
      displays.length === 0 ||
      displays.some(
        (d) =>
          rawX >= d.x - 16 &&
          rawY >= d.y - 16 &&
          rawX <= d.x + d.width + 16 &&
          rawY <= d.y + d.height + 16,
      );
    if (!insideAny) {
      throw new Error(`Pointer coordinates (${rawX}, ${rawY}) fall outside available display bounds`);
    }
    return { x: Math.round(rawX), y: Math.round(rawY) };
  }

  async execute(
    rawAction: string,
    args: Record<string, unknown> = {},
    timeoutMs = 15_000,
    options: HostCuaExecutionOptions = {},
  ): Promise<CuaActionResult> {
    const started = Date.now();
    const action = normalizeHostCuaAction(rawAction);

    if (action === 'cua_emergency_stop') {
      this.emergencyStop(typeof args.reason === 'string' ? args.reason : undefined);
      return { ok: true, action, durationMs: Date.now() - started, emergencyStopped: true };
    }
    if (action === 'cua_reset_emergency_stop') {
      this.resetEmergencyStop();
      return { ok: true, action, durationMs: Date.now() - started, emergencyStopped: false };
    }
    if (
      this.emergencyStopped &&
      action !== 'cua_displays' &&
      action !== 'cua_permissions'
    ) {
      return {
        ok: false,
        action,
        durationMs: Date.now() - started,
        error: 'Host CUA emergency stop is active; call reset before executing actions',
      };
    }

    const effectiveTimeout = Math.max(100, Math.min(120_000, timeoutMs));

    const ac = new AbortController();
    this.activeControllers.add(ac);
    const timer = setTimeout(() => ac.abort(), effectiveTimeout);
    timer.unref?.();

    try {
      const signal = options.signal ? AbortSignal.any([ac.signal, options.signal]) : ac.signal;
      const result = await this.dispatch(action, args, signal, undefined, options.onFrame);
      const payload = action === 'cua_ui_tree' || action === 'cua_observe' ? compactUiTreePayload(result) : result;
      return {
        ok: payload.ok !== false,
        action,
        durationMs: Date.now() - started,
        ...payload,
      } as CuaActionResult;
    } catch (err) {
      this.displayCache = undefined;
      return {
        ok: false,
        action,
        durationMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.activeControllers.delete(ac);
      clearTimeout(timer);
    }
  }

  private async dispatch(
    action: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    cachedDisplays?: HostDisplayInfo[],
    onFrame?: HostCuaExecutionOptions['onFrame'],
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) throw new Error('Host CUA action timed out or aborted');

    switch (action) {
      case 'cua_displays': {
        const displays = await this.getDisplays(signal);
        return { displays };
      }

      case 'cua_permissions': {
        const permissions = await raceWithAbort(this.osDriver.getPermissions(), signal, 'CUA permissions');
        return { permissions };
      }

      case 'cua_active_window': {
        const window = await raceWithAbort(this.osDriver.getActiveWindow(), signal, 'CUA active window');
        return { window, data: { window } };
      }

      case 'cua_list_windows': {
        const windows = await raceWithAbort(this.osDriver.listWindows(), signal, 'CUA list windows');
        return { windows };
      }

      case 'cua_focus_window': {
        const windowId = typeof args.windowId === 'string' ? args.windowId : undefined;
        const appName = typeof args.appName === 'string' ? args.appName : undefined;
        const title = typeof args.title === 'string' ? args.title : undefined;
        if (!windowId && !appName && !title) {
          throw new Error('focus_window requires windowId, appName, or title');
        }
        const focused = await raceWithAbort(
          this.osDriver.focusWindow({ windowId, appName, title }),
          signal,
          'CUA focus window',
        );
        return { focused };
      }

      case 'cua_launch_app': {
        const appName = typeof args.appName === 'string' ? args.appName.trim() : undefined;
        const appPath = typeof args.path === 'string' ? args.path.trim() : undefined;
        const launchArgs = Array.isArray(args.args)
          ? args.args.filter((a): a is string => typeof a === 'string')
          : undefined;
        if (!appName && !appPath) {
          throw new Error('launch_app requires appName or path');
        }
        return await raceWithAbort(
          this.osDriver.launchApp({ appName, path: appPath, args: launchArgs }),
          signal,
          'CUA launch app',
        );
      }

      case 'cua_screenshot': {
        const scale =
          typeof args.scale === 'number' && Number.isFinite(args.scale) && args.scale > 0 && args.scale <= 1
            ? args.scale
            : 1;
        const shot = await raceWithAbort(
          this.osDriver.screenshot({ ...screenOptions(args), scale }),
          signal,
          'CUA screenshot',
        );
        return this.screenPayload(shot, args.ifNoneMatchHash, onFrame);
      }

      case 'cua_ui_tree': {
        const maxDepth =
          typeof args.maxDepth === 'number' && Number.isFinite(args.maxDepth)
            ? Math.min(8, Math.max(1, Math.round(args.maxDepth)))
            : 4;
        const maxNodes =
          typeof args.maxNodes === 'number' && Number.isFinite(args.maxNodes)
            ? Math.min(500, Math.max(10, Math.round(args.maxNodes)))
            : 120;
        return await raceWithAbort(this.osDriver.getUiTree({ maxDepth, maxNodes }), signal, 'CUA UI tree');
      }

      case 'cua_observe': {
        const [displays, shot, activeWindow, uiTree] = await Promise.all([
          cachedDisplays ? Promise.resolve(cachedDisplays) : this.getDisplays(signal),
          raceWithAbort(this.osDriver.screenshot(screenOptions(args)), signal, 'CUA observe screenshot'),
          raceWithAbort(this.osDriver.getActiveWindow(), signal, 'CUA observe active window').catch((err) => {
            if (signal.aborted) throw err;
            this.displayCache = undefined;
            return null;
          }),
          args.includeUiTree === true
            ? this.dispatch('cua_ui_tree', args, signal).catch((err) => {
                if (signal.aborted) throw err;
                return { appName: '', windowTitle: '', nodes: [] };
              })
            : undefined,
        ]);
        return {
          ...this.screenPayload(shot, args.ifNoneMatchHash, onFrame),
          displays,
          activeWindow,
          coordinateSpaces: ['logical', 'normalized (0-999)'],
          ...(uiTree !== undefined ? { uiTree } : {}),
        };
      }

      case 'cua_zoom': {
        const displayId = typeof args.displayId === 'string' ? args.displayId : undefined;
        const format = args.format === 'jpeg' ? 'jpeg' : 'png';
        const quality =
          typeof args.quality === 'number' && Number.isFinite(args.quality)
            ? Math.min(100, Math.max(10, Math.round(args.quality)))
            : 90;
        const displays = await this.getDisplays(signal);
        const disp = await this.resolveDisplay(displayId, displays, signal);
        const fullW = disp?.width ?? 1440;
        const fullH = disp?.height ?? 900;
        const dispX = disp?.x ?? 0;
        const dispY = disp?.y ?? 0;
        const rawX = Number(args.x);
        const rawY = Number(args.y);
        const rawW = Number(args.width);
        const rawH = Number(args.height);
        if (!Number.isFinite(rawX) || !Number.isFinite(rawY) || !Number.isFinite(rawW) || !Number.isFinite(rawH) || rawW <= 0 || rawH <= 0) {
          throw new Error('zoom requires positive width/height and finite x/y');
        }
        let cropX: number;
        let cropY: number;
        let cropW: number;
        let cropH: number;
        if (args.coordinateSpace === 'normalized') {
          cropX = Math.round((Math.max(0, Math.min(999, rawX)) / 999) * fullW);
          cropY = Math.round((Math.max(0, Math.min(999, rawY)) / 999) * fullH);
          cropW = Math.max(1, Math.round((Math.max(1, Math.min(1000, rawW)) / 999) * fullW));
          cropH = Math.max(1, Math.round((Math.max(1, Math.min(1000, rawH)) / 999) * fullH));
        } else {
          cropX = Math.round(rawX - dispX);
          cropY = Math.round(rawY - dispY);
          cropW = Math.round(rawW);
          cropH = Math.round(rawH);
        }
        cropX = Math.max(0, Math.min(fullW - 1, cropX));
        cropY = Math.max(0, Math.min(fullH - 1, cropY));
        cropW = Math.max(1, Math.min(fullW - cropX, cropW));
        cropH = Math.max(1, Math.min(fullH - cropY, cropH));
        const targetWidth =
          typeof args.targetWidth === 'number' && Number.isFinite(args.targetWidth)
            ? Math.min(2560, Math.max(64, Math.round(args.targetWidth)))
            : Math.min(2048, Math.max(cropW, 1024));

        const fullShot = await raceWithAbort(
          this.osDriver.screenshot({ displayId, format, quality, scale: 1 }),
          signal,
          'CUA zoom screenshot',
        );
        const cropped = this.osDriver.cropAndScaleImage
          ? await raceWithAbort(
              this.osDriver.cropAndScaleImage(
                fullShot.bytes,
                fullShot.contentType,
                { x: cropX, y: cropY, width: cropW, height: cropH },
                { width: fullShot.logicalWidth, height: fullShot.logicalHeight },
                { targetWidth, format, quality },
              ),
              signal,
              'CUA zoom crop',
            )
          : {
              bytes: fullShot.bytes,
              contentType: fullShot.contentType,
              width: fullShot.width,
              height: fullShot.height,
              cropApplied: false,
            };
        return {
          ...this.screenPayload({ ...fullShot, ...cropped }, args.ifNoneMatchHash, onFrame),
          fullWidth: fullShot.logicalWidth,
          fullHeight: fullShot.logicalHeight,
          cropBounds: {
            x: dispX + cropX,
            y: dispY + cropY,
            width: cropW,
            height: cropH,
          },
          cropApplied: cropped.cropApplied,
          coordinateSpace: 'logical',
        };
      }

      case 'cua_ax_press': {
        const res = this.osDriver.axPress
          ? await raceWithAbort(
              this.osDriver.axPress({
                pid: typeof args.pid === 'number' ? args.pid : undefined,
                role: typeof args.role === 'string' ? args.role : undefined,
                title: typeof args.title === 'string' ? args.title : undefined,
                x: typeof args.x === 'number' ? args.x : undefined,
                y: typeof args.y === 'number' ? args.y : undefined,
              }),
              signal,
              'CUA axPress',
            )
          : { ok: false, fallbackRequired: true, detail: 'AXPress unavailable' };
        if (res.ok) return { ...res, method: 'ax-press' };
        if (args.fallbackToClick !== false && typeof args.x === 'number' && typeof args.y === 'number') {
          const pt = await this.resolveCoordinates(
            args.x, args.y, args.coordinateSpace,
            typeof args.displayId === 'string' ? args.displayId : undefined,
            cachedDisplays,
            signal,
          );
          await raceWithAbort(
            this.osDriver.executeInput({ type: 'mouseClick', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }),
            signal,
            'CUA axPress click fallback',
          );
          return { ok: true, pressed: false, method: 'click-fallback', x: pt.x, y: pt.y, detail: res.detail };
        }
        return { ok: false, fallbackRequired: res.fallbackRequired !== false, detail: res.detail };
      }

      case 'cua_act':
      case 'cua_batch': {
        const native = action === 'cua_act';
        const rawSteps = native ? (Array.isArray(args.actions) ? args.actions : args.action ? [args] : []) : args.steps;
        if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
          throw new Error(native
            ? 'computer_act requires either actions[] or a single action field'
            : 'cua_batch requires a non-empty steps array');
        }
        if (rawSteps.length > 20) {
          throw new Error(native
            ? 'computer_act supports at most 20 actions per call'
            : 'cua_batch supports at most 20 steps per call');
        }

        const captureAfter = !native || args.captureAfter !== false;
        const options = screenOptions(args);
        const settleMs =
          typeof args.settleMs === 'number' && Number.isFinite(args.settleMs)
            ? Math.min(3000, Math.max(0, Math.round(args.settleMs)))
            : undefined;
        const batchDisplays = cachedDisplays ?? (await this.getDisplays(signal));
        const stepResults: Array<{ index: number; ok: boolean; [key: string]: unknown }> = [];
        let stoppedReason: 'completed' | 'no_visible_change' | 'step_error' | 'aborted' = 'completed';
        let stoppedAtStep: number | undefined;
        let after: HostScreenshotOutput | undefined;
        let lastDisplayId: string | undefined;

        // Change detection is best effort. Use the final encoding throughout so
        // consecutive checks compare like-for-like and the last capture is usable.
        const probe = async (displayId?: string) => {
          try {
            return await raceWithAbort(this.osDriver.screenshot({ ...options, displayId }), signal, 'CUA change probe');
          } catch {
            this.displayCache = undefined;
            return undefined;
          }
        };

        for (let i = 0; i < rawSteps.length; i++) {
          if (signal.aborted) {
            stoppedReason = 'aborted';
            stoppedAtStep = i;
            break;
          }
          const step = rawSteps[i] as Record<string, unknown> | null;
          if (!step || typeof step !== 'object' || Array.isArray(step)) {
            stepResults.push({
              index: i, ...(native ? { action: 'invalid' } : { tool: 'invalid' }),
              ok: false, error: 'Step must be an object',
            });
            stoppedReason = 'step_error';
            stoppedAtStep = i;
            break;
          }
          const name = normalizeHostCuaAction(String((native ? step.action : undefined) ?? step.tool ?? ''));
          // Native click shorthands use the same checked click path as legacy steps.
          const clickAlias = native && (name === 'cua_double_click' || name === 'cua_right_click');
          const stepTool = clickAlias ? 'cua_click' : name;
          const intent = typeof step.intent === 'string' ? step.intent.trim() : '';
          const label = native ? { action: name, ...(intent ? { intent } : {}) } : { tool: name };
          if (!CUA_BATCH_ALLOWED_TOOLS.has(stepTool)) {
            stepResults.push({
              index: i, ...label, ok: false,
              error: `Tool not allowed in ${native ? 'computer_act' : 'cua_batch'}: ${name}`,
            });
            stoppedReason = 'step_error';
            stoppedAtStep = i;
            break;
          }

          const nested = step.args && typeof step.args === 'object' && !Array.isArray(step.args)
            ? step.args as Record<string, unknown>
            : undefined;
          const stepArgs: Record<string, unknown> = native
            ? {
                ...(nested ?? step),
                coordinateSpace: step.coordinateSpace ?? nested?.coordinateSpace ?? args.coordinateSpace,
                displayId: step.displayId ?? nested?.displayId ?? options.displayId,
              }
            : nested ?? {};
          if (clickAlias) {
            stepArgs.button = name === 'cua_right_click' ? 'right' : 'left';
            stepArgs.clickCount = name === 'cua_double_click' ? 2 : 1;
          }
          const displayId = typeof stepArgs.displayId === 'string' ? stepArgs.displayId : options.displayId;
          const expectChange = step.expectChange === true;
          const needsCapture = expectChange || (captureAfter && i === rawSteps.length - 1);
          const stepDelay =
            typeof step.delayMs === 'number' && Number.isFinite(step.delayMs)
              ? Math.min(5000, Math.max(0, Math.round(step.delayMs)))
              : undefined;
          const before = expectChange
            ? (displayId === lastDisplayId ? after : undefined) ?? await probe(displayId)
            : undefined;
          // An unobserved action, display switch, or failed step invalidates reuse.
          after = undefined;
          lastDisplayId = displayId;
          try {
            const result = await this.dispatch(stepTool, stepArgs, signal, batchDisplays);
            // One wait covers both the change probe and the final screenshot.
            // An explicit step delay replaces the default, and overlaps an
            // explicit settle rather than adding a second timer.
            const effectiveTool = result.method === 'click-fallback' ? 'cua_click' : stepTool;
            const settle = needsCapture ? settleMs ?? stepDelay ?? defaultSettleMs(effectiveTool) : 0;
            const delayMs = Math.max(stepDelay ?? 0, settle);
            let changed: boolean | undefined;
            if (expectChange) {
              const polled = await pollScreenChange(before, () => probe(displayId), delayMs, stepDelay ?? 0, signal);
              after = polled.shot;
              changed = polled.changed;
            } else if (delayMs > 0) {
              await waitForCua(delayMs, signal);
            }
            stepResults.push({
              index: i,
              ...label,
              ok: result.ok !== false,
              result,
              ...(changed !== undefined ? { changed } : {}),
            });
            if (changed === false) {
              stoppedReason = 'no_visible_change';
              stoppedAtStep = i;
              break;
            }
          } catch (err) {
            this.displayCache = undefined;
            stepResults.push({
              index: i,
              ...label,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
            stoppedReason = signal.aborted ? 'aborted' : 'step_error';
            stoppedAtStep = i;
            break;
          }
        }

        if (signal.aborted) {
          stoppedReason = 'aborted';
          stoppedAtStep ??= rawSteps.length - 1;
        }
        const summary = {
          ok: stoppedReason === 'completed' || stoppedReason === 'no_visible_change',
          stoppedReason,
          ...(stoppedAtStep !== undefined ? { stoppedAtStep } : {}),
          completedSteps: stepResults.filter((s) => s.ok).length,
          totalSteps: rawSteps.length,
          steps: stepResults,
        };
        if (!captureAfter || signal.aborted) return summary;
        const displayId = options.displayId ?? lastDisplayId;
        const finalShot = after && displayId === lastDisplayId
          ? after
          : await raceWithAbort(this.osDriver.screenshot({ ...options, displayId }), signal, 'CUA final screenshot');
        if (signal.aborted) return { ...summary, ok: false, stoppedReason: 'aborted', stoppedAtStep: rawSteps.length - 1 };
        return { ...summary, ...this.screenPayload(finalShot, args.ifNoneMatchHash, onFrame) };
      }

      case 'cua_mouse_move': {
        const { x, y } = await this.resolveCoordinates(
          args.x,
          args.y,
          args.coordinateSpace,
          typeof args.displayId === 'string' ? args.displayId : undefined,
          cachedDisplays,
          signal,
        );
        await raceWithAbort(this.osDriver.executeInput({ type: 'mouseMove', x, y }), signal, 'CUA mouseMove');
        return { x, y };
      }

      case 'cua_double_click': {
        const { x, y } = await this.resolveCoordinates(
          args.x,
          args.y,
          args.coordinateSpace,
          typeof args.displayId === 'string' ? args.displayId : undefined,
          cachedDisplays,
          signal,
        );
        await raceWithAbort(
          this.osDriver.executeInput({ type: 'mouseClick', x, y, button: 'left', clickCount: 2 }),
          signal,
          'CUA doubleClick',
        );
        return { x, y, button: 'left', clickCount: 2 };
      }

      case 'cua_right_click': {
        const { x, y } = await this.resolveCoordinates(
          args.x,
          args.y,
          args.coordinateSpace,
          typeof args.displayId === 'string' ? args.displayId : undefined,
          cachedDisplays,
          signal,
        );
        await raceWithAbort(
          this.osDriver.executeInput({ type: 'mouseClick', x, y, button: 'right', clickCount: 1 }),
          signal,
          'CUA rightClick',
        );
        return { x, y, button: 'right', clickCount: 1 };
      }

      case 'cua_click': {
        const { x, y } = await this.resolveCoordinates(
          args.x,
          args.y,
          args.coordinateSpace,
          typeof args.displayId === 'string' ? args.displayId : undefined,
          cachedDisplays,
          signal,
        );
        const button =
          args.button === 'right' ? 'right' : args.button === 'middle' ? 'middle' : 'left';
        const clickCountRaw = Number(args.clickCount ?? 1);
        const clickCount: 1 | 2 | 3 = clickCountRaw >= 3 ? 3 : clickCountRaw === 2 ? 2 : 1;
        await raceWithAbort(
          this.osDriver.executeInput({ type: 'mouseClick', x, y, button, clickCount }),
          signal,
          'CUA click',
        );
        return { x, y, button, clickCount };
      }

      case 'cua_drag': {
        const displays = cachedDisplays ?? (await this.getDisplays(signal));
        const dispId = typeof args.displayId === 'string' ? args.displayId : undefined;
        const from = await this.resolveCoordinates(args.fromX, args.fromY, args.coordinateSpace, dispId, displays, signal);
        const to = await this.resolveCoordinates(args.toX, args.toY, args.coordinateSpace, dispId, displays, signal);
        const button = args.button === 'right' ? 'right' : 'left';
        const durationMs =
          typeof args.durationMs === 'number' && Number.isFinite(args.durationMs)
            ? Math.min(5000, Math.max(0, Math.round(args.durationMs)))
            : 250;
        await raceWithAbort(
          this.osDriver.executeInput({
            type: 'mouseDrag',
            fromX: from.x,
            fromY: from.y,
            toX: to.x,
            toY: to.y,
            button,
            durationMs,
          }),
          signal,
          'CUA drag',
        );
        return { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, button, durationMs };
      }

      case 'cua_scroll': {
        const { x, y } = await this.resolveCoordinates(
          args.x ?? 0,
          args.y ?? 0,
          args.coordinateSpace,
          typeof args.displayId === 'string' ? args.displayId : undefined,
          cachedDisplays,
          signal,
        );
        const { deltaX, deltaY } = resolveScrollDeltas(args);
        await raceWithAbort(
          this.osDriver.executeInput({ type: 'mouseScroll', x, y, deltaX, deltaY }),
          signal,
          'CUA scroll',
        );
        return { x, y, deltaX, deltaY };
      }

      case 'cua_type_text': {
        const text = typeof args.text === 'string' ? args.text : '';
        if (!text) throw new Error('type_text requires non-empty text');
        if (text.length > MAX_TEXT_LENGTH) {
          throw new Error(`Text length ${text.length} exceeds safety limit (${MAX_TEXT_LENGTH})`);
        }
        const delayMs =
          typeof args.delayMs === 'number' && Number.isFinite(args.delayMs)
            ? Math.min(200, Math.max(0, Math.round(args.delayMs)))
            : 0;
        const res = await raceWithAbort(
          this.osDriver.executeInput({ type: 'typeText', text, delayMs }),
          signal,
          'CUA typeText',
        );
        return { typedLength: text.length, ...(res.method ? { method: res.method } : {}) };
      }

      case 'cua_hotkey': {
        let keys: string[] = [];
        if (Array.isArray(args.keys)) {
          keys = args.keys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0);
        } else if (typeof args.key === 'string' && args.key.trim()) {
          const mods = Array.isArray(args.modifiers)
            ? args.modifiers.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
            : [];
          keys = [...mods, args.key.trim()];
        }
        assertSafeHotkey(keys, args.allowDangerous === true);
        await raceWithAbort(
          this.osDriver.executeInput(
            { type: 'hotkey', keys },
            { allowDangerous: args.allowDangerous === true },
          ),
          signal,
          'CUA hotkey',
        );
        return { keys };
      }

      case 'cua_clipboard_read': {
        return await raceWithAbort(this.osDriver.clipboardGet(), signal, 'CUA clipboardGet');
      }

      case 'cua_clipboard_write': {
        const text = typeof args.text === 'string' ? args.text : '';
        if (text.length > MAX_TEXT_LENGTH * 10) {
          throw new Error('Clipboard text exceeds safety limit');
        }
        await raceWithAbort(this.osDriver.clipboardSet(text), signal, 'CUA clipboardSet');
        return { length: text.length };
      }

      case 'cua_wait': {
        const durationMs = Math.min(30_000, Math.max(0, Math.round(Number(args.durationMs ?? 500))));
        await waitForCua(durationMs, signal);
        return { waitedMs: durationMs };
      }

      case 'cua_local_exec': {
        if (!this.execFn) {
          throw new Error('Host local_exec backend is not wired');
        }
        const command = typeof args.command === 'string' ? args.command.trim() : '';
        if (!command) throw new Error('local_exec requires a non-empty command');
        const cmdArgs = Array.isArray(args.args)
          ? args.args.filter((a): a is string => typeof a === 'string')
          : undefined;
        const res = await raceWithAbort(
          this.execFn(
            {
              cmd: cmdArgs && cmdArgs.length > 0 ? [command, ...cmdArgs] : command,
              cwd: typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined,
              timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
              maxOutputBytes: typeof args.maxOutputBytes === 'number' ? args.maxOutputBytes : undefined,
            },
            signal,
          ),
          signal,
          'CUA localExec',
        );
        const data = {
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          timedOut: res.timedOut,
          truncated: res.truncated,
        };
        return { ok: res.exitCode === 0 && !res.timedOut, ...data, data };
      }

      case 'cua_driver_call': {
        const subTool = typeof args.tool === 'string' ? args.tool.trim() : '';
        if (!subTool) {
          throw new Error('cua_driver_call requires a non-empty "tool" name');
        }
        if (isTryCuaToolBlocked(subTool)) {
          throw new Error(`cua-driver tool "${subTool}" is blocked by RokBot safety policy`);
        }
        if (!this.osDriver.callTryCuaDriver) {
          throw new Error('cua-driver (trycua/cua) is not installed on this Host. Use computer_observe/computer_act instead.');
        }
        const subArgs =
          args.args && typeof args.args === 'object' && !Array.isArray(args.args)
            ? (args.args as Record<string, unknown>)
            : {};
        const timeoutMs =
          typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
            ? Math.min(120_000, Math.max(1_000, Math.round(args.timeoutMs)))
            : undefined;
        const res = await raceWithAbort(
          this.osDriver.callTryCuaDriver(subTool, subArgs, { timeoutMs, signal }),
          signal,
          'CUA driver call',
        );
        return {
          ok: res.ok,
          engine: 'trycua-driver',
          tool: subTool,
          ...(res.text !== undefined ? { text: res.text } : {}),
          ...(res.structured ? { structured: res.structured } : {}),
          ...(res.screenshotBase64
            ? {
                screenshotBase64: res.screenshotBase64,
                mimeType: res.mimeType ?? 'image/png',
                ...(res.width !== undefined ? { width: res.width } : {}),
                ...(res.height !== undefined ? { height: res.height } : {}),
                ...(res.logicalWidth !== undefined ? { logicalWidth: res.logicalWidth } : {}),
                ...(res.logicalHeight !== undefined ? { logicalHeight: res.logicalHeight } : {}),
              }
            : {}),
          ...(res.isError ? { isError: true, error: res.error ?? res.text ?? 'cua-driver error' } : {}),
        };
      }

      default:
        throw new Error(`Unsupported Host CUA action: ${action}`);
    }
  }
}
