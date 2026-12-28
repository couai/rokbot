import type { CuaActionResult } from '@rokbot/protocol';
import type { BoxdExecRequest, BoxdExecResult } from './client.js';
import {
  assertSafeHotkey,
  createHostOsDriver,
  type HostDisplayInfo,
  type HostOsDriver,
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
  const prev = Buffer.from(prevBase64, 'base64');
  const next = Buffer.from(nextBase64, 'base64');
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
  execFn?: (req: BoxdExecRequest) => Promise<BoxdExecResult>;
}

export class HostCuaExecutor {
  readonly osDriver: HostOsDriver;
  private readonly execFn?: (req: BoxdExecRequest) => Promise<BoxdExecResult>;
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

  private async resolveDisplay(
    displayId?: string,
    cachedDisplays?: HostDisplayInfo[],
  ): Promise<HostDisplayInfo | null> {
    const displays = cachedDisplays ?? (await this.osDriver.getDisplays());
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
  ): Promise<{ x: number; y: number }> {
    const rawX = Number(x);
    const rawY = Number(y);
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
      throw new Error(`Invalid coordinates (${String(x)}, ${String(y)})`);
    }
    const displays = cachedDisplays ?? (await this.osDriver.getDisplays());
    if (coordinateSpace === 'normalized') {
      const disp = await this.resolveDisplay(displayId, displays);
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
      const payload = await this.dispatch(action, args, ac.signal);
      return {
        ok: payload.ok !== false,
        action,
        durationMs: Date.now() - started,
        ...payload,
      } as CuaActionResult;
    } catch (err) {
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
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) throw new Error('Host CUA action timed out or aborted');

    switch (action) {
      case 'cua_displays': {
        const displays = await this.osDriver.getDisplays();
        return { displays };
      }

      case 'cua_permissions': {
        const permissions = await this.osDriver.getPermissions();
        return { permissions };
      }

      case 'cua_active_window': {
        const window = await this.osDriver.getActiveWindow();
        return { window, data: { window } };
      }

      case 'cua_list_windows': {
        const windows = await this.osDriver.listWindows();
        return { windows };
      }

      case 'cua_focus_window': {
        const windowId = typeof args.windowId === 'string' ? args.windowId : undefined;
        const appName = typeof args.appName === 'string' ? args.appName : undefined;
        const title = typeof args.title === 'string' ? args.title : undefined;
        if (!windowId && !appName && !title) {
          throw new Error('focus_window requires windowId, appName, or title');
        }
        const focused = await this.osDriver.focusWindow({ windowId, appName, title });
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
        return await this.osDriver.launchApp({ appName, path: appPath, args: launchArgs });
      }

      case 'cua_screenshot': {
        const displayId = typeof args.displayId === 'string' ? args.displayId : undefined;
        const format = args.format === 'jpeg' ? 'jpeg' : 'png';
        const quality =
          typeof args.quality === 'number' && Number.isFinite(args.quality)
            ? Math.min(100, Math.max(10, Math.round(args.quality)))
            : 85;
        const scale =
          typeof args.scale === 'number' && Number.isFinite(args.scale) && args.scale > 0 && args.scale <= 1
            ? args.scale
            : 1;
        const shot = await this.osDriver.screenshot({ displayId, format, quality, scale });
        return {
          screenshotBase64: shot.bytes.toString('base64'),
          mimeType: shot.contentType,
          width: shot.width,
          height: shot.height,
          logicalWidth: shot.logicalWidth,
          logicalHeight: shot.logicalHeight,
          scaleFactor: shot.scaleFactor,
          displayId: shot.displayId,
        };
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
        return await this.osDriver.getUiTree({ maxDepth, maxNodes });
      }

      case 'cua_observe': {
        const displayId = typeof args.displayId === 'string' ? args.displayId : undefined;
        const format = args.format === 'png' ? 'png' : 'jpeg';
        const quality =
          typeof args.quality === 'number' && Number.isFinite(args.quality)
            ? Math.min(100, Math.max(10, Math.round(args.quality)))
            : 80;
        const displays = cachedDisplays ?? (await this.osDriver.getDisplays());
        const shot = await this.osDriver.screenshot({ displayId, format, quality, scale: 1 });
        let activeWindow: unknown = null;
        try {
          activeWindow = await this.osDriver.getActiveWindow();
        } catch {
          activeWindow = null;
        }
        let uiTree: unknown;
        if (args.includeUiTree === true) {
          const maxDepth =
            typeof args.maxDepth === 'number' && Number.isFinite(args.maxDepth)
              ? Math.min(8, Math.max(1, Math.round(args.maxDepth)))
              : 4;
          const maxNodes =
            typeof args.maxNodes === 'number' && Number.isFinite(args.maxNodes)
              ? Math.min(500, Math.max(10, Math.round(args.maxNodes)))
              : 120;
          try {
            uiTree = await this.osDriver.getUiTree({ maxDepth, maxNodes });
          } catch {
            uiTree = { appName: '', windowTitle: '', nodes: [] };
          }
        }
        return {
          screenshotBase64: shot.bytes.toString('base64'),
          mimeType: shot.contentType,
          width: shot.width,
          height: shot.height,
          logicalWidth: shot.logicalWidth,
          logicalHeight: shot.logicalHeight,
          scaleFactor: shot.scaleFactor,
          displayId: shot.displayId,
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
        const displays = await this.osDriver.getDisplays();
        const disp = await this.resolveDisplay(displayId, displays);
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

        const fullShot = await this.osDriver.screenshot({ displayId, format: 'png', scale: 1 });
        const cropped = this.osDriver.cropAndScaleImage
          ? await this.osDriver.cropAndScaleImage(
              fullShot.bytes,
              fullShot.contentType,
              { x: cropX, y: cropY, width: cropW, height: cropH },
              { width: fullShot.logicalWidth, height: fullShot.logicalHeight },
              { targetWidth, format, quality },
            )
          : {
              bytes: fullShot.bytes,
              contentType: fullShot.contentType,
              width: fullShot.width,
              height: fullShot.height,
              cropApplied: false,
            };
        return {
          screenshotBase64: cropped.bytes.toString('base64'),
          mimeType: cropped.contentType,
          width: cropped.width,
          height: cropped.height,
          logicalWidth: fullShot.logicalWidth,
          logicalHeight: fullShot.logicalHeight,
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
          displayId: fullShot.displayId,
        };
      }

      case 'cua_ax_press': {
        const res = this.osDriver.axPress
          ? await this.osDriver.axPress({
              pid: typeof args.pid === 'number' ? args.pid : undefined,
              role: typeof args.role === 'string' ? args.role : undefined,
              title: typeof args.title === 'string' ? args.title : undefined,
              x: typeof args.x === 'number' ? args.x : undefined,
              y: typeof args.y === 'number' ? args.y : undefined,
            })
          : { ok: false, fallbackRequired: true, detail: 'AXPress unavailable' };
        if (res.ok) return { ...res, method: 'ax-press' };
        if (args.fallbackToClick !== false && typeof args.x === 'number' && typeof args.y === 'number') {
          const pt = await this.resolveCoordinates(args.x, args.y, args.coordinateSpace, typeof args.displayId === 'string' ? args.displayId : undefined);
          await this.osDriver.executeInput({ type: 'mouseClick', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
          return { ok: true, pressed: false, method: 'click-fallback', x: pt.x, y: pt.y, detail: res.detail };
        }
        return { ok: false, fallbackRequired: res.fallbackRequired !== false, detail: res.detail };
      }

      case 'cua_act': {
        const rawActions = Array.isArray(args.actions)
          ? (args.actions as Record<string, unknown>[])
          : args.action
            ? [args]
            : [];
        if (rawActions.length === 0) {
          throw new Error('computer_act requires either actions[] or a single action field');
        }
        if (rawActions.length > 20) {
          throw new Error('computer_act supports at most 20 actions per call');
        }
        const displayId = typeof args.displayId === 'string' ? args.displayId : undefined;
        const captureAfter = args.captureAfter !== false;
        const finalFormat = args.format === 'png' ? 'png' : 'jpeg';
        const finalQuality =
          typeof args.quality === 'number' && Number.isFinite(args.quality)
            ? Math.min(100, Math.max(10, Math.round(args.quality)))
            : 80;
        const settleMs =
          typeof args.settleMs === 'number' && Number.isFinite(args.settleMs)
            ? Math.min(3000, Math.max(0, Math.round(args.settleMs)))
            : 150;
        const batchDisplays = cachedDisplays ?? (await this.osDriver.getDisplays());
        const stepResults: Array<{
          index: number;
          action: string;
          intent?: string;
          ok: boolean;
          result?: Record<string, unknown>;
          error?: string;
          changed?: boolean;
        }> = [];
        let stoppedReason: 'completed' | 'no_visible_change' | 'step_error' | 'aborted' = 'completed';
        let stoppedAtStep: number | undefined;
        let lastStepSlept = false;
        let lastStepAction = '';

        for (let i = 0; i < rawActions.length; i++) {
          if (signal.aborted) {
            stoppedReason = 'aborted';
            stoppedAtStep = i;
            break;
          }
          const step = rawActions[i]!;
          const stepTool = normalizeHostCuaAction(String(step.action ?? step.tool ?? ''));
          if (!CUA_BATCH_ALLOWED_TOOLS.has(stepTool)) {
            stepResults.push({
              index: i,
              action: stepTool,
              ok: false,
              error: `Tool not allowed in computer_act: ${stepTool}`,
            });
            stoppedReason = 'step_error';
            stoppedAtStep = i;
            break;
          }
          lastStepAction = stepTool;
          lastStepSlept = false;
          const intent = typeof step.intent === 'string' && step.intent.trim() ? step.intent.trim() : undefined;
          const stepArgs: Record<string, unknown> =
            step.args && typeof step.args === 'object' && !Array.isArray(step.args)
              ? { ...(step.args as Record<string, unknown>), coordinateSpace: step.coordinateSpace ?? args.coordinateSpace, displayId: step.displayId ?? displayId }
              : { ...step, coordinateSpace: step.coordinateSpace ?? args.coordinateSpace, displayId: step.displayId ?? displayId };
          const expectChange = step.expectChange === true;
          const settleDelayMs =
            typeof step.delayMs === 'number' && Number.isFinite(step.delayMs)
              ? Math.min(5000, Math.max(0, Math.round(step.delayMs)))
              : expectChange
                ? 150
                : 0;

          let beforeBase64: string | null = null;
          if (expectChange) {
            try {
              const b = await this.osDriver.screenshot({ displayId, format: 'jpeg', quality: 50, scale: 1 });
              beforeBase64 = b.bytes.toString('base64');
            } catch {
              beforeBase64 = null;
            }
          }

          try {
            const stepOut = await this.dispatch(stepTool, stepArgs, signal, batchDisplays);
            if (settleDelayMs > 0 && !signal.aborted) {
              await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, settleDelayMs);
                t.unref?.();
              });
              lastStepSlept = true;
            }
            let changed: boolean | undefined;
            if (expectChange && beforeBase64) {
              try {
                const a = await this.osDriver.screenshot({ displayId, format: 'jpeg', quality: 50, scale: 1 });
                changed = computeHostScreenByteDiffRatio(beforeBase64, a.bytes.toString('base64')) > 0.005;
              } catch {
                changed = undefined;
              }
            }
            stepResults.push({
              index: i,
              action: stepTool,
              ...(intent ? { intent } : {}),
              ok: stepOut.ok !== false,
              result: stepOut,
              ...(changed !== undefined ? { changed } : {}),
            });
            if (expectChange && changed === false) {
              stoppedReason = 'no_visible_change';
              stoppedAtStep = i;
              break;
            }
          } catch (err) {
            stepResults.push({
              index: i,
              action: stepTool,
              ...(intent ? { intent } : {}),
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
            stoppedReason = 'step_error';
            stoppedAtStep = i;
            break;
          }
        }

        if (!captureAfter) {
          return {
            ok: stoppedReason === 'completed' || stoppedReason === 'no_visible_change',
            stoppedReason,
            ...(stoppedAtStep !== undefined ? { stoppedAtStep } : {}),
            completedSteps: stepResults.filter((s) => s.ok).length,
            totalSteps: rawActions.length,
            steps: stepResults,
          };
        }

        if (
          stoppedReason === 'completed' &&
          settleMs > 0 &&
          !lastStepSlept &&
          lastStepAction !== 'cua_wait' &&
          !signal.aborted
        ) {
          await new Promise<void>((resolve) => {
            const onAbort = () => {
              clearTimeout(t);
              resolve();
            };
            const t = setTimeout(() => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            }, settleMs);
            t.unref?.();
            signal.addEventListener('abort', onAbort, { once: true });
          });
        }

        const finalShot = await this.osDriver.screenshot({
          displayId,
          format: finalFormat,
          quality: finalQuality,
          scale: 1,
        });
        return {
          ok: stoppedReason === 'completed' || stoppedReason === 'no_visible_change',
          stoppedReason,
          ...(stoppedAtStep !== undefined ? { stoppedAtStep } : {}),
          completedSteps: stepResults.filter((s) => s.ok).length,
          totalSteps: rawActions.length,
          steps: stepResults,
          screenshotBase64: finalShot.bytes.toString('base64'),
          mimeType: finalShot.contentType,
          width: finalShot.width,
          height: finalShot.height,
          logicalWidth: finalShot.logicalWidth,
          logicalHeight: finalShot.logicalHeight,
          scaleFactor: finalShot.scaleFactor,
          displayId: finalShot.displayId,
        };
      }

      case 'cua_mouse_move': {
        const { x, y } = await this.resolveCoordinates(
          args.x,
          args.y,
          args.coordinateSpace,
          typeof args.displayId === 'string' ? args.displayId : undefined,
          cachedDisplays,
        );
        await this.osDriver.executeInput({ type: 'mouseMove', x, y });
        return { x, y };
      }

      case 'cua_double_click': {
        const { x, y } = await this.resolveCoordinates(
          args.x,
          args.y,
          args.coordinateSpace,
          typeof args.displayId === 'string' ? args.displayId : undefined,
          cachedDisplays,
        );
        await this.osDriver.executeInput({ type: 'mouseClick', x, y, button: 'left', clickCount: 2 });
        return { x, y, button: 'left', clickCount: 2 };
      }

      case 'cua_right_click': {
        const { x, y } = await this.resolveCoordinates(
          args.x,
          args.y,
          args.coordinateSpace,
          typeof args.displayId === 'string' ? args.displayId : undefined,
          cachedDisplays,
        );
        await this.osDriver.executeInput({ type: 'mouseClick', x, y, button: 'right', clickCount: 1 });
        return { x, y, button: 'right', clickCount: 1 };
      }

      case 'cua_click': {
        const { x, y } = await this.resolveCoordinates(
          args.x,
          args.y,
          args.coordinateSpace,
          typeof args.displayId === 'string' ? args.displayId : undefined,
          cachedDisplays,
        );
        const button =
          args.button === 'right' ? 'right' : args.button === 'middle' ? 'middle' : 'left';
        const clickCountRaw = Number(args.clickCount ?? 1);
        const clickCount: 1 | 2 | 3 = clickCountRaw >= 3 ? 3 : clickCountRaw === 2 ? 2 : 1;
        await this.osDriver.executeInput({ type: 'mouseClick', x, y, button, clickCount });
        return { x, y, button, clickCount };
      }

      case 'cua_drag': {
        const displays = cachedDisplays ?? (await this.osDriver.getDisplays());
        const dispId = typeof args.displayId === 'string' ? args.displayId : undefined;
        const from = await this.resolveCoordinates(args.fromX, args.fromY, args.coordinateSpace, dispId, displays);
        const to = await this.resolveCoordinates(args.toX, args.toY, args.coordinateSpace, dispId, displays);
        const button = args.button === 'right' ? 'right' : 'left';
        const durationMs =
          typeof args.durationMs === 'number' && Number.isFinite(args.durationMs)
            ? Math.min(5000, Math.max(0, Math.round(args.durationMs)))
            : 250;
        await this.osDriver.executeInput({
          type: 'mouseDrag',
          fromX: from.x,
          fromY: from.y,
          toX: to.x,
          toY: to.y,
          button,
          durationMs,
        });
        return { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, button, durationMs };
      }

      case 'cua_scroll': {
        const { x, y } = await this.resolveCoordinates(
          args.x ?? 0,
          args.y ?? 0,
          args.coordinateSpace,
          typeof args.displayId === 'string' ? args.displayId : undefined,
          cachedDisplays,
        );
        const { deltaX, deltaY } = resolveScrollDeltas(args);
        await this.osDriver.executeInput({ type: 'mouseScroll', x, y, deltaX, deltaY });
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
        const res = await this.osDriver.executeInput({ type: 'typeText', text, delayMs });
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
        await this.osDriver.executeInput(
          { type: 'hotkey', keys },
          { allowDangerous: args.allowDangerous === true },
        );
        return { keys };
      }

      case 'cua_clipboard_read': {
        return await this.osDriver.clipboardGet();
      }

      case 'cua_clipboard_write': {
        const text = typeof args.text === 'string' ? args.text : '';
        if (text.length > MAX_TEXT_LENGTH * 10) {
          throw new Error('Clipboard text exceeds safety limit');
        }
        await this.osDriver.clipboardSet(text);
        return { length: text.length };
      }

      case 'cua_wait': {
        const durationMs = Math.min(30_000, Math.max(0, Math.round(Number(args.durationMs ?? 500))));
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          }, durationMs);
          timer.unref?.();
          const onAbort = () => {
            clearTimeout(timer);
            reject(new Error('Host CUA wait aborted'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
        });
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
        const res = await this.execFn({
          cmd: cmdArgs && cmdArgs.length > 0 ? [command, ...cmdArgs] : command,
          cwd: typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined,
          timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
          maxOutputBytes: typeof args.maxOutputBytes === 'number' ? args.maxOutputBytes : undefined,
        });
        const data = {
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          timedOut: res.timedOut,
          truncated: res.truncated,
        };
        return { ok: res.exitCode === 0 && !res.timedOut, ...data, data };
      }

      case 'cua_batch': {
        const rawSteps = args.steps;
        if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
          throw new Error('cua_batch requires a non-empty steps array');
        }
        if (rawSteps.length > 20) {
          throw new Error('cua_batch supports at most 20 steps per call');
        }
        const displayId = typeof args.displayId === 'string' ? args.displayId : undefined;
        const finalFormat = args.format === 'png' ? 'png' : 'jpeg';
        const finalQuality =
          typeof args.quality === 'number' && Number.isFinite(args.quality)
            ? Math.min(100, Math.max(10, Math.round(args.quality)))
            : 80;
        const batchDisplays = cachedDisplays ?? (await this.osDriver.getDisplays());
        const stepResults: Array<{
          index: number;
          tool: string;
          ok: boolean;
          result?: Record<string, unknown>;
          error?: string;
          changed?: boolean;
        }> = [];
        let stoppedReason: 'completed' | 'no_visible_change' | 'step_error' | 'aborted' = 'completed';
        let stoppedAtStep: number | undefined;

        for (let i = 0; i < rawSteps.length; i++) {
          if (signal.aborted) {
            stoppedReason = 'aborted';
            stoppedAtStep = i;
            break;
          }
          const rawStep = rawSteps[i] as Record<string, unknown> | null;
          if (!rawStep || typeof rawStep !== 'object') {
            stepResults.push({ index: i, tool: 'invalid', ok: false, error: 'Step must be an object' });
            stoppedReason = 'step_error';
            stoppedAtStep = i;
            break;
          }
          const stepTool = normalizeHostCuaAction(String(rawStep.tool ?? ''));
          if (!CUA_BATCH_ALLOWED_TOOLS.has(stepTool)) {
            stepResults.push({
              index: i,
              tool: stepTool,
              ok: false,
              error: `Tool not allowed in cua_batch: ${stepTool}`,
            });
            stoppedReason = 'step_error';
            stoppedAtStep = i;
            break;
          }
          const stepArgs =
            rawStep.args && typeof rawStep.args === 'object' && !Array.isArray(rawStep.args)
              ? (rawStep.args as Record<string, unknown>)
              : {};
          const expectChange = rawStep.expectChange === true;
          const settleDelayMs =
            typeof rawStep.delayMs === 'number' && Number.isFinite(rawStep.delayMs)
              ? Math.min(5000, Math.max(0, Math.round(rawStep.delayMs)))
              : expectChange
                ? 150
                : 0;

          let beforeBase64: string | null = null;
          if (expectChange) {
            try {
              const beforeShot = await this.osDriver.screenshot({ displayId, format: 'jpeg', quality: 50, scale: 1 });
              beforeBase64 = beforeShot.bytes.toString('base64');
            } catch {
              beforeBase64 = null;
            }
          }

          try {
            const stepOut = await this.dispatch(stepTool, stepArgs, signal, batchDisplays);
            if (settleDelayMs > 0 && !signal.aborted) {
              await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, settleDelayMs);
                t.unref?.();
              });
            }
            let changed: boolean | undefined;
            if (expectChange && beforeBase64) {
              try {
                const afterShot = await this.osDriver.screenshot({ displayId, format: 'jpeg', quality: 50, scale: 1 });
                changed = computeHostScreenByteDiffRatio(beforeBase64, afterShot.bytes.toString('base64')) > 0.005;
              } catch {
                changed = undefined;
              }
            }
            stepResults.push({
              index: i,
              tool: stepTool,
              ok: true,
              result: stepOut,
              ...(changed !== undefined ? { changed } : {}),
            });
            if (expectChange && changed === false) {
              stoppedReason = 'no_visible_change';
              stoppedAtStep = i;
              break;
            }
          } catch (err) {
            stepResults.push({
              index: i,
              tool: stepTool,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
            stoppedReason = 'step_error';
            stoppedAtStep = i;
            break;
          }
        }

        const finalShot = await this.osDriver.screenshot({
          displayId,
          format: finalFormat,
          quality: finalQuality,
          scale: 1,
        });
        return {
          ok: stoppedReason === 'completed' || stoppedReason === 'no_visible_change',
          stoppedReason,
          ...(stoppedAtStep !== undefined ? { stoppedAtStep } : {}),
          completedSteps: stepResults.filter((s) => s.ok).length,
          totalSteps: rawSteps.length,
          steps: stepResults,
          screenshotBase64: finalShot.bytes.toString('base64'),
          mimeType: finalShot.contentType,
          width: finalShot.width,
          height: finalShot.height,
          logicalWidth: finalShot.logicalWidth,
          logicalHeight: finalShot.logicalHeight,
          scaleFactor: finalShot.scaleFactor,
          displayId: finalShot.displayId,
        };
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
        const res = await this.osDriver.callTryCuaDriver(subTool, subArgs, { timeoutMs, signal });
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
