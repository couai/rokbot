import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { readImageDimensions } from '../kernel/engine/image-context.js';
import { uuid } from '../util/ids.js';
import { MacOsCuaDaemonClient } from './macos-cua-daemon.js';
import {
  findTryCuaDriverBinary,
  TryCuaDriverClient,
  type TryCuaCallResult,
} from './trycua-driver-client.js';
import { WindowsCuaWorkerClient } from './win-cua-worker.js';

const execFileAsync = promisify(execFile);

export type HostPlatform = 'darwin' | 'win32' | 'linux';
export type HostGuiBackend = 'macos' | 'x11' | 'wayland' | 'windows' | 'headless' | 'disabled';
export type HostInputEngine = 'macos-cgevent' | 'win32-sendinput' | 'x11-xdotool' | 'wayland-ydotool' | 'none';

export interface HostGuiCapability {
  available: boolean;
  backend: HostGuiBackend;
  display?: string;
  inputEngine: HostInputEngine;
  hasOsascript?: boolean;
  hasScreencapture?: boolean;
  hasSips?: boolean;
  hasCliclick?: boolean;
  hasPowerShell?: boolean;
  powershellBin?: string;
  hasXdotool?: boolean;
  hasYdotool?: boolean;
  hasWtype?: boolean;
  hasWmctrl?: boolean;
  hasScrot?: boolean;
  hasImport?: boolean;
  hasGrim?: boolean;
  hasSpectacle?: boolean;
  hasGnomeScreenshot?: boolean;
  hasXclip?: boolean;
  hasXsel?: boolean;
  hasWlClipboard?: boolean;
  hasXdgOpen?: boolean;
  hasOpen?: boolean;
  hasTryCuaDriver?: boolean;
  tryCuaDriverPath?: string;
}

export interface HostDisplayInfo {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
  isPrimary: boolean;
}

export interface HostWindowInfo {
  id: string;
  title: string;
  appName: string;
  pid?: number;
  x: number;
  y: number;
  width: number;
  height: number;
  focused: boolean;
}

export interface HostUiNode {
  role: string;
  title?: string;
  description?: string;
  value?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface HostPermissionStatus {
  accessibility: 'granted' | 'denied' | 'not-determined';
  screenRecording: 'granted' | 'denied' | 'not-determined';
  platform: string;
  canPrompt: boolean;
}

export interface HostScreenshotOutput {
  bytes: Buffer;
  contentType: string;
  width: number;
  height: number;
  logicalWidth: number;
  logicalHeight: number;
  scaleFactor: number;
  displayId: string;
}

export type HostOsAction =
  | { type: 'mouseMove'; x: number; y: number }
  | { type: 'mouseClick'; x: number; y: number; button: 'left' | 'right' | 'middle'; clickCount: 1 | 2 | 3 }
  | {
      type: 'mouseDrag';
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      button: 'left' | 'right';
      durationMs: number;
    }
  | { type: 'mouseScroll'; x: number; y: number; deltaX: number; deltaY: number }
  | { type: 'typeText'; text: string; delayMs: number }
  | { type: 'hotkey'; keys: string[] };

export interface OsCommandSpec {
  file: string;
  args: string[];
  timeoutMs: number;
}

export type HostExecRunner = (
  file: string,
  args: string[],
  opts?: { timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export type HostCommandChecker = (cmd: string) => boolean;

export interface HostOsDriverOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  runner?: HostExecRunner;
  commandExists?: HostCommandChecker;
  readFile?: (p: string) => Buffer;
  rmFile?: (p: string) => void;
  clipboardPasteRestoreDelayMs?: number;
  tryCuaClient?: TryCuaDriverClient | null;
}

export const DEFAULT_HOST_OS_TIMEOUT_MS = 8000;
export const MAX_HOST_OS_TIMEOUT_MS = 15_000;
export const MIN_COORD = -32_768;
export const MAX_COORD = 32_768;

export const BLOCKED_HOTKEY_COMBOS: ReadonlySet<string> = new Set([
  'cmd+q',
  'alt+f4',
  'ctrl+alt+del',
  'ctrl+alt+delete',
  'cmd+opt+esc',
  'cmd+option+esc',
  'cmd+alt+esc',
  'ctrl+alt+backspace',
]);

export const MODIFIER_KEYS: ReadonlySet<string> = new Set([
  'cmd',
  'command',
  'meta',
  'super',
  'win',
  'ctrl',
  'control',
  'alt',
  'option',
  'opt',
  'shift',
]);

export function clampTimeout(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs)) return DEFAULT_HOST_OS_TIMEOUT_MS;
  return Math.min(MAX_HOST_OS_TIMEOUT_MS, Math.max(1000, Math.round(timeoutMs)));
}

export function assertCoordinate(value: unknown, axis: 'x' | 'y'): number {
  const num = Number(value);
  if (typeof value === 'boolean' || value === null || value === undefined || !Number.isFinite(num)) {
    throw new Error(`Invalid ${axis} coordinate: ${String(value)}`);
  }
  const rounded = Math.round(num);
  if (rounded < MIN_COORD || rounded > MAX_COORD) {
    throw new Error(`Coordinate ${axis}=${rounded} out of safe bounds [${MIN_COORD}, ${MAX_COORD}]`);
  }
  return rounded;
}

export function assertButton(button: string): 'left' | 'right' | 'middle' {
  if (button === 'left' || button === 'right' || button === 'middle') return button;
  throw new Error(`Unsupported mouse button: ${String(button)}`);
}

export function normalizeHotkeyCombo(keys: string[]): string {
  return keys
    .map((k) => {
      const lower = k.trim().toLowerCase();
      if (lower === 'command' || lower === 'meta' || lower === 'super') return 'cmd';
      if (lower === 'control') return 'ctrl';
      if (lower === 'option' || lower === 'opt') return 'alt';
      return lower;
    })
    .filter(Boolean)
    .join('+');
}

export function assertSafeHotkey(keys: string[], allowDangerous = false): void {
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new Error('hotkey requires non-empty keys');
  }
  const combo = normalizeHotkeyCombo(keys);
  if (!combo) throw new Error('hotkey requires non-empty keys');
  if (BLOCKED_HOTKEY_COMBOS.has(combo) && !allowDangerous) {
    throw new Error(`Safety guard blocked dangerous hotkey: ${combo}`);
  }
}

export function defaultHostCommandExists(cmd: string): boolean {
  try {
    const checker = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(checker, [cmd], { stdio: 'ignore', timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

export async function defaultHostExecRunner(
  file: string,
  args: string[],
  opts?: { timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  const timeout = clampTimeout(opts?.timeoutMs ?? DEFAULT_HOST_OS_TIMEOUT_MS);
  if (opts?.input !== undefined) {
    return await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const child = spawn(file, args, {
        env: opts.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        reject(new Error(`Command ${file} timed out after ${timeout}ms`));
      }, timeout);
      timer.unref?.();
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve({ stdout, stderr });
        } else {
          reject(new Error(stderr.trim() || `${file} exited with code ${code ?? -1}`));
        }
      });
      try {
        child.stdin?.write(opts.input);
        child.stdin?.end();
      } catch {
        // ignore broken pipe
      }
    });
  }
  const { stdout, stderr } = await execFileAsync(file, args, {
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    env: opts?.env ?? process.env,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
}

const cachedHostGuiCaps = new Map<string, HostGuiCapability>();

export function clearHostGuiCapabilityCache(): void {
  cachedHostGuiCaps.clear();
}

export function detectHostGuiCapabilities(
  guiEnabled: boolean,
  opts?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    commandExists?: HostCommandChecker;
    bypassCache?: boolean;
  },
): HostGuiCapability {
  if (!guiEnabled) {
    return { available: false, backend: 'disabled', inputEngine: 'none' };
  }

  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;
  const commandExists = opts?.commandExists ?? defaultHostCommandExists;
  const shouldCache =
    !opts?.bypassCache &&
    opts?.platform === undefined &&
    opts?.env === undefined &&
    opts?.commandExists === undefined;

  const display = env.DISPLAY?.trim() ?? '';
  const waylandDisplay = env.WAYLAND_DISPLAY?.trim() ?? '';
  const cacheKey = `${platform}:${display}:${waylandDisplay}`;
  if (shouldCache) {
    const cached = cachedHostGuiCaps.get(cacheKey);
    if (cached) return cached;
  }

  let result: HostGuiCapability;
  const tryCuaPath = shouldCache || opts?.bypassCache === false ? findTryCuaDriverBinary() : null;
  if (platform === 'darwin') {
    const hasScreencapture = commandExists('screencapture');
    const hasOsascript = commandExists('osascript');
    const hasSips = commandExists('sips');
    const hasOpen = commandExists('open');
    const hasCliclick = commandExists('cliclick');
    const available = hasScreencapture || hasOsascript || Boolean(tryCuaPath);
    result = {
      available,
      backend: available ? 'macos' : 'headless',
      display: ':0',
      inputEngine: hasOsascript ? 'macos-cgevent' : 'none',
      hasScreencapture,
      hasOsascript,
      hasSips,
      hasOpen,
      hasCliclick,
      ...(tryCuaPath ? { hasTryCuaDriver: true, tryCuaDriverPath: tryCuaPath } : {}),
    };
  } else if (platform === 'win32') {
    const hasPwsh = commandExists('pwsh');
    const hasPs = commandExists('powershell');
    const hasPowerShell = hasPs || hasPwsh;
    const powershellBin = hasPs ? 'powershell' : hasPwsh ? 'pwsh' : undefined;
    result = {
      available: hasPowerShell || Boolean(tryCuaPath),
      backend: hasPowerShell || tryCuaPath ? 'windows' : 'headless',
      display: 'DISPLAY1',
      inputEngine: hasPowerShell ? 'win32-sendinput' : 'none',
      hasPowerShell,
      powershellBin,
      ...(tryCuaPath ? { hasTryCuaDriver: true, tryCuaDriverPath: tryCuaPath } : {}),
    };
  } else if (platform === 'linux') {
    if (!display && !waylandDisplay) {
      result = { available: false, backend: 'headless', inputEngine: 'none' };
    } else {
      const hasXdotool = commandExists('xdotool');
      const hasYdotool = commandExists('ydotool');
      const hasWtype = commandExists('wtype');
      const hasWmctrl = commandExists('wmctrl');
      const hasScrot = commandExists('scrot');
      const hasImport = commandExists('import');
      const hasGrim = commandExists('grim');
      const hasSpectacle = commandExists('spectacle');
      const hasGnomeScreenshot = commandExists('gnome-screenshot');
      const hasXclip = commandExists('xclip');
      const hasXsel = commandExists('xsel');
      const hasWlCopy = commandExists('wl-copy');
      const hasWlPaste = commandExists('wl-paste');
      const hasWlClipboard = hasWlCopy && hasWlPaste;
      const hasXdgOpen = commandExists('xdg-open');

      const preferWayland = Boolean(
        waylandDisplay && (!display || (hasGrim && !hasImport && !hasScrot)),
      );
      const backend: HostGuiBackend = preferWayland ? 'wayland' : display ? 'x11' : 'headless';
      const inputEngine: HostInputEngine =
        backend === 'wayland'
          ? hasYdotool || hasWtype
            ? 'wayland-ydotool'
            : hasXdotool && display
              ? 'x11-xdotool'
              : 'none'
          : hasXdotool
            ? 'x11-xdotool'
            : hasYdotool
              ? 'wayland-ydotool'
              : 'none';
      const available = Boolean(
        hasImport || hasScrot || hasGrim || hasSpectacle || hasGnomeScreenshot || hasXdotool || hasYdotool || hasWtype,
      );

      result = {
        available,
        backend: available ? backend : 'headless',
        display: preferWayland ? waylandDisplay : display || waylandDisplay,
        inputEngine,
        hasXdotool,
        hasYdotool,
        hasWtype,
        hasWmctrl,
        hasScrot,
        hasImport,
        hasGrim,
        hasSpectacle,
        hasGnomeScreenshot,
        hasXclip,
        hasXsel,
        hasWlClipboard,
        hasXdgOpen,
        ...(tryCuaPath ? { hasTryCuaDriver: true, tryCuaDriverPath: tryCuaPath } : {}),
      };
    }
  } else {
    result = { available: false, backend: 'headless', inputEngine: 'none' };
  }

  if (shouldCache) {
    cachedHostGuiCaps.set(cacheKey, result);
  }
  return result;
}

/* ----------------------------- Keycode Tables ----------------------------- */

// macOS Carbon virtual keycodes (HIToolbox/Events.h)
const MAC_KEYCODE_MAP: Readonly<Record<string, number>> = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9,
  b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  '1': 18, '2': 19, '3': 20, '4': 21, '6': 22, '5': 23, '=': 24, '9': 25,
  '7': 26, '-': 27, '8': 28, '0': 29, ']': 30, o: 31, u: 32, '[': 33,
  i: 34, p: 35, return: 36, enter: 36, l: 37, j: 38, "'": 39, k: 40,
  ';': 41, '\\': 42, ',': 43, '/': 44, n: 45, m: 46, '.': 47,
  tab: 48, space: 49, ' ': 49, '`': 50, backspace: 51, delete: 51,
  escape: 53, esc: 53,
  forwarddelete: 117, del: 117,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97,
  f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
  home: 115, pageup: 116, end: 119, pagedown: 121,
  left: 123, arrowleft: 123,
  right: 124, arrowright: 124,
  down: 125, arrowdown: 125,
  up: 126, arrowup: 126,
};

// Windows Virtual-Key codes (WinUser.h)
const WIN_VK_MAP: Readonly<Record<string, number>> = {
  backspace: 0x08, tab: 0x09, return: 0x0d, enter: 0x0d,
  shift: 0x10, ctrl: 0x11, control: 0x11, alt: 0x12, option: 0x12, opt: 0x12,
  pause: 0x13, capslock: 0x14, escape: 0x1b, esc: 0x1b,
  space: 0x20, ' ': 0x20, pageup: 0x21, pagedown: 0x22, end: 0x23, home: 0x24,
  left: 0x25, arrowleft: 0x25, up: 0x26, arrowup: 0x26,
  right: 0x27, arrowright: 0x27, down: 0x28, arrowdown: 0x28,
  insert: 0x2d, delete: 0x2e, del: 0x2e, forwarddelete: 0x2e,
  win: 0x5b, cmd: 0x5b, meta: 0x5b, command: 0x5b, super: 0x5b,
  f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75,
  f7: 0x76, f8: 0x77, f9: 0x78, f10: 0x79, f11: 0x7a, f12: 0x7b,
  ';': 0xba, '=': 0xbb, ',': 0xbc, '-': 0xbd, '.': 0xbe, '/': 0xbf, '`': 0xc0,
  '[': 0xdb, '\\': 0xdc, ']': 0xdd, "'": 0xde,
};

// Linux evdev keycodes (for ydotool)
const LINUX_EVDEV_MAP: Readonly<Record<string, number>> = {
  esc: 1, escape: 1,
  '1': 2, '2': 3, '3': 4, '4': 5, '5': 6, '6': 7, '7': 8, '8': 9, '9': 10, '0': 11,
  '-': 12, '=': 13, backspace: 14, tab: 15,
  q: 16, w: 17, e: 18, r: 19, t: 20, y: 21, u: 22, i: 23, o: 24, p: 25,
  '[': 26, ']': 27, enter: 28, return: 28,
  ctrl: 29, control: 29,
  a: 30, s: 31, d: 32, f: 33, g: 34, h: 35, j: 36, k: 37, l: 38,
  ';': 39, "'": 40, '`': 41, shift: 42, '\\': 43,
  z: 44, x: 45, c: 46, v: 47, b: 48, n: 49, m: 50,
  ',': 51, '.': 52, '/': 53,
  alt: 56, option: 56, opt: 56, space: 57, ' ': 57,
  f1: 59, f2: 60, f3: 61, f4: 62, f5: 63, f6: 64,
  f7: 65, f8: 66, f9: 67, f10: 68, f11: 87, f12: 88,
  home: 102, up: 103, arrowup: 103, pageup: 104,
  left: 105, arrowleft: 105, right: 106, arrowright: 106,
  end: 107, down: 108, arrowdown: 108, pagedown: 109,
  delete: 111, del: 111, forwarddelete: 111,
  cmd: 125, command: 125, meta: 125, super: 125, win: 125,
};

export function resolveMacKeyCode(key: string): number {
  const norm = key.trim().toLowerCase();
  if (!norm) throw new Error('Empty key name');
  const mapped = MAC_KEYCODE_MAP[norm];
  if (mapped !== undefined) return mapped;
  throw new Error(`Unsupported macOS key name: ${key}`);
}

export function resolveWindowsVkCode(key: string): number {
  const norm = key.trim().toLowerCase();
  if (!norm) throw new Error('Empty key name');
  if (WIN_VK_MAP[norm] !== undefined) return WIN_VK_MAP[norm]!;
  if (norm.length === 1) {
    const code = norm.toUpperCase().charCodeAt(0);
    if ((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a)) {
      return code;
    }
  }
  throw new Error(`Unsupported Windows virtual key name: ${key}`);
}

export function normalizeLinuxKeyName(key: string): string {
  const raw = key.trim();
  const lower = raw.toLowerCase();
  if (!lower || /[\s\r\n]/.test(raw)) {
    throw new Error(`Invalid hotkey token: ${key}`);
  }
  const map: Record<string, string> = {
    cmd: 'Super_L',
    command: 'Super_L',
    meta: 'Super_L',
    super: 'Super_L',
    win: 'Super_L',
    ctrl: 'ctrl',
    control: 'ctrl',
    alt: 'alt',
    option: 'alt',
    opt: 'alt',
    shift: 'shift',
    enter: 'Return',
    return: 'Return',
    tab: 'Tab',
    space: 'space',
    esc: 'Escape',
    escape: 'Escape',
    backspace: 'BackSpace',
    delete: 'Delete',
    del: 'Delete',
    forwarddelete: 'Delete',
    home: 'Home',
    end: 'End',
    pageup: 'Page_Up',
    pagedown: 'Page_Down',
    up: 'Up',
    arrowup: 'Up',
    down: 'Down',
    arrowdown: 'Down',
    left: 'Left',
    arrowleft: 'Left',
    right: 'Right',
    arrowright: 'Right',
  };
  if (map[lower]) return map[lower]!;
  if (/^f([1-9]|1[0-2])$/.test(lower)) return lower.toUpperCase();
  return raw;
}

function encodeUtf8Base64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/* ----------------------------- macOS Builders ----------------------------- */

export function buildMacCgEventScript(action: HostOsAction): string {
  const prelude = `ObjC.import("CoreGraphics"); ObjC.import("Foundation"); const tap = $.kCGHIDEventTap;`;

  switch (action.type) {
    case 'mouseMove': {
      const x = assertCoordinate(action.x, 'x');
      const y = assertCoordinate(action.y, 'y');
      return `${prelude} const ev = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, $.CGPointMake(${x}, ${y}), $.kCGMouseButtonLeft); $.CGEventPost(tap, ev);`;
    }

    case 'mouseClick': {
      const x = assertCoordinate(action.x, 'x');
      const y = assertCoordinate(action.y, 'y');
      const button = assertButton(action.button);
      const count = action.clickCount >= 3 ? 3 : action.clickCount === 2 ? 2 : 1;
      const types =
        button === 'right'
          ? { down: '$.kCGEventRightMouseDown', up: '$.kCGEventRightMouseUp', btn: '$.kCGMouseButtonRight' }
          : button === 'middle'
            ? { down: '$.kCGEventOtherMouseDown', up: '$.kCGEventOtherMouseUp', btn: '$.kCGMouseButtonCenter' }
            : { down: '$.kCGEventLeftMouseDown', up: '$.kCGEventLeftMouseUp', btn: '$.kCGMouseButtonLeft' };
      return [
        prelude,
        `const pt = $.CGPointMake(${x}, ${y});`,
        `const mv = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, ${types.btn}); $.CGEventPost(tap, mv);`,
        `for (let i = 1; i <= ${count}; i++) {`,
        `  const d = $.CGEventCreateMouseEvent(null, ${types.down}, pt, ${types.btn});`,
        `  $.CGEventSetIntegerValueField(d, $.kCGMouseEventClickState, i);`,
        `  $.CGEventPost(tap, d);`,
        `  const u = $.CGEventCreateMouseEvent(null, ${types.up}, pt, ${types.btn});`,
        `  $.CGEventSetIntegerValueField(u, $.kCGMouseEventClickState, i);`,
        `  $.CGEventPost(tap, u);`,
        `}`,
      ].join(' ');
    }

    case 'mouseDrag': {
      const fx = assertCoordinate(action.fromX, 'x');
      const fy = assertCoordinate(action.fromY, 'y');
      const tx = assertCoordinate(action.toX, 'x');
      const ty = assertCoordinate(action.toY, 'y');
      const btn = action.button === 'right' ? 'right' : 'left';
      const durationMs = Math.min(5000, Math.max(0, Math.round(action.durationMs)));
      const steps = Math.max(5, Math.min(40, Math.round(durationMs / 16) || 10));
      const stepUs = Math.round((durationMs * 1000) / steps);
      const evTypes =
        btn === 'right'
          ? { down: '$.kCGEventRightMouseDown', drag: '$.kCGEventRightMouseDragged', up: '$.kCGEventRightMouseUp', btn: '$.kCGMouseButtonRight' }
          : { down: '$.kCGEventLeftMouseDown', drag: '$.kCGEventLeftMouseDragged', up: '$.kCGEventLeftMouseUp', btn: '$.kCGMouseButtonLeft' };
      return [
        prelude,
        `const p0 = $.CGPointMake(${fx}, ${fy});`,
        `$.CGEventPost(tap, $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, p0, ${evTypes.btn}));`,
        `$.CGEventPost(tap, $.CGEventCreateMouseEvent(null, ${evTypes.down}, p0, ${evTypes.btn}));`,
        `for (let i = 1; i <= ${steps}; i++) {`,
        `  const t = i / ${steps};`,
        `  const pt = $.CGPointMake(${fx} + (${tx} - ${fx}) * t, ${fy} + (${ty} - ${fy}) * t);`,
        `  $.CGEventPost(tap, $.CGEventCreateMouseEvent(null, ${evTypes.drag}, pt, ${evTypes.btn}));`,
        stepUs > 0 ? `  $.NSThread.sleepForTimeInterval(${stepUs / 1_000_000});` : '',
        `}`,
        `$.CGEventPost(tap, $.CGEventCreateMouseEvent(null, ${evTypes.up}, $.CGPointMake(${tx}, ${ty}), ${evTypes.btn}));`,
      ]
        .filter(Boolean)
        .join(' ');
    }

    case 'mouseScroll': {
      const x = assertCoordinate(action.x, 'x');
      const y = assertCoordinate(action.y, 'y');
      const dx = Number.isFinite(action.deltaX) ? Math.max(-5000, Math.min(5000, Math.round(action.deltaX))) : 0;
      const dy = Number.isFinite(action.deltaY) ? Math.max(-5000, Math.min(5000, Math.round(action.deltaY))) : 0;
      return [
        prelude,
        `$.CGEventPost(tap, $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, $.CGPointMake(${x}, ${y}), $.kCGMouseButtonLeft));`,
        `const sv = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitPixel, 2, ${dy}, ${dx});`,
        `$.CGEventPost(tap, sv);`,
      ].join(' ');
    }

    case 'typeText': {
      if (!action.text) throw new Error('typeText requires non-empty text');
      const b64 = encodeUtf8Base64(action.text);
      const delaySec = Math.min(0.2, Math.max(0, action.delayMs / 1000));
      return [
        prelude,
        `const nsData = $.NSData.alloc.initWithBase64EncodedStringOptions("${b64}", 0);`,
        `const str = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(nsData, $.NSUTF8StringEncoding));`,
        `for (const ch of str) {`,
        `  if (ch === "\\r") { continue; }`,
        `  if (ch === "\\n") {`,
        `    const kd = $.CGEventCreateKeyboardEvent(null, 36, true); $.CGEventPost(tap, kd);`,
        `    const ku = $.CGEventCreateKeyboardEvent(null, 36, false); $.CGEventPost(tap, ku);`,
        `  } else if (ch === "\\t") {`,
        `    const kd = $.CGEventCreateKeyboardEvent(null, 48, true); $.CGEventPost(tap, kd);`,
        `    const ku = $.CGEventCreateKeyboardEvent(null, 48, false); $.CGEventPost(tap, ku);`,
        `  } else {`,
        `    const nsCh = $(ch);`,
        `    const uLen = nsCh.length;`,
        `    const uBuf = Ref("uint16", uLen);`,
        `    nsCh.getCharacters(uBuf);`,
        `    const kd = $.CGEventCreateKeyboardEvent(null, 0, true);`,
        `    $.CGEventKeyboardSetUnicodeString(kd, uLen, uBuf);`,
        `    $.CGEventPost(tap, kd);`,
        `    const ku = $.CGEventCreateKeyboardEvent(null, 0, false);`,
        `    $.CGEventKeyboardSetUnicodeString(ku, uLen, uBuf);`,
        `    $.CGEventPost(tap, ku);`,
        `  }`,
        delaySec > 0 ? `  $.NSThread.sleepForTimeInterval(${delaySec});` : '',
        `}`,
      ]
        .filter(Boolean)
        .join(' ');
    }

    case 'hotkey': {
      if (!Array.isArray(action.keys) || action.keys.length === 0) {
        throw new Error('hotkey requires non-empty keys');
      }
      const keyName = action.keys[action.keys.length - 1]!;
      const keyCode = resolveMacKeyCode(keyName);
      const modFlags: string[] = [];
      for (const rawMod of action.keys.slice(0, -1)) {
        const m = rawMod.trim().toLowerCase();
        if (m === 'cmd' || m === 'command' || m === 'meta' || m === 'super' || m === 'win') {
          modFlags.push('$.kCGEventFlagMaskCommand');
        } else if (m === 'ctrl' || m === 'control') {
          modFlags.push('$.kCGEventFlagMaskControl');
        } else if (m === 'alt' || m === 'option' || m === 'opt') {
          modFlags.push('$.kCGEventFlagMaskAlternate');
        } else if (m === 'shift') {
          modFlags.push('$.kCGEventFlagMaskShift');
        } else {
          throw new Error(`Unsupported macOS modifier key: ${rawMod}`);
        }
      }
      const flagsExpr = modFlags.length > 0 ? modFlags.join(' | ') : '0';
      return [
        prelude,
        `const flags = ${flagsExpr};`,
        `const kd = $.CGEventCreateKeyboardEvent(null, ${keyCode}, true);`,
        `$.CGEventSetFlags(kd, flags);`,
        `$.CGEventPost(tap, kd);`,
        `const ku = $.CGEventCreateKeyboardEvent(null, ${keyCode}, false);`,
        `$.CGEventSetFlags(ku, flags);`,
        `$.CGEventPost(tap, ku);`,
      ].join(' ');
    }
  }
}

export function buildMacOsascriptCommand(action: HostOsAction): OsCommandSpec {
  const script = buildMacCgEventScript(action);
  const timeoutMs =
    action.type === 'mouseDrag'
      ? clampTimeout(DEFAULT_HOST_OS_TIMEOUT_MS + action.durationMs)
      : action.type === 'typeText'
        ? clampTimeout(DEFAULT_HOST_OS_TIMEOUT_MS + action.text.length * Math.min(200, action.delayMs))
        : DEFAULT_HOST_OS_TIMEOUT_MS;
  return {
    file: 'osascript',
    args: ['-l', 'JavaScript', '-e', script],
    timeoutMs,
  };
}

/* ---------------------------- Windows Builders ---------------------------- */

const WIN_USER32_CSHARP = `
using System;
using System.Runtime.InteropServices;
public static class RokBotInput {
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public INPUTUNION U;
  }
  [StructLayout(LayoutKind.Explicit)]
  public struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }
  [DllImport("user32.dll", SetLastError = true)]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")]
  public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();

  const uint INPUT_MOUSE = 0;
  const uint INPUT_KEYBOARD = 1;
  const uint MOUSEEVENTF_MOVE = 0x0001;
  const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  const uint MOUSEEVENTF_LEFTUP = 0x0004;
  const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
  const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  const uint MOUSEEVENTF_WHEEL = 0x0800;
  const uint MOUSEEVENTF_HWHEEL = 0x1000;
  const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
  const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
  const uint KEYEVENTF_KEYUP = 0x0002;
  const uint KEYEVENTF_UNICODE = 0x0004;
  const ushort VK_RETURN = 0x0D;
  const ushort VK_TAB = 0x09;

  static void NormCoords(int x, int y, out int nx, out int ny) {
    int vx = GetSystemMetrics(76);
    int vy = GetSystemMetrics(77);
    int vw = Math.Max(1, GetSystemMetrics(78));
    int vh = Math.Max(1, GetSystemMetrics(79));
    nx = (int)Math.Round((double)(x - vx) * 65535.0 / Math.Max(1, vw - 1));
    ny = (int)Math.Round((double)(y - vy) * 65535.0 / Math.Max(1, vh - 1));
  }

  public static void EnsureDpiAware() {
    try { SetProcessDPIAware(); } catch {}
  }

  public static void Move(int x, int y) {
    EnsureDpiAware();
    SetCursorPos(x, y);
    int nx, ny; NormCoords(x, y, out nx, out ny);
    var inp = new INPUT[] { new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dx = nx, dy = ny, dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK } } } };
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void Click(int x, int y, string btn, int count) {
    Move(x, y);
    uint down = btn == "right" ? MOUSEEVENTF_RIGHTDOWN : (btn == "middle" ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN);
    uint up = btn == "right" ? MOUSEEVENTF_RIGHTUP : (btn == "middle" ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP);
    for (int i = 0; i < count; i++) {
      var inp = new INPUT[] {
        new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = down } } },
        new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = up } } }
      };
      SendInput(2, inp, Marshal.SizeOf(typeof(INPUT)));
    }
  }

  public static void Drag(int fx, int fy, int tx, int ty, string btn, int durationMs) {
    Move(fx, fy);
    uint down = btn == "right" ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN;
    uint up = btn == "right" ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP;
    SendInput(1, new INPUT[] { new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = down } } } }, Marshal.SizeOf(typeof(INPUT)));
    int steps = Math.Max(5, Math.Min(40, durationMs > 0 ? durationMs / 16 : 10));
    int sleepMs = durationMs > 0 ? durationMs / steps : 0;
    for (int i = 1; i <= steps; i++) {
      double t = (double)i / steps;
      Move((int)Math.Round(fx + (tx - fx) * t), (int)Math.Round(fy + (ty - fy) * t));
      if (sleepMs > 0) System.Threading.Thread.Sleep(sleepMs);
    }
    SendInput(1, new INPUT[] { new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = up } } } }, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void Scroll(int x, int y, int dx, int dy) {
    Move(x, y);
    if (dy != 0) {
      SendInput(1, new INPUT[] { new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = MOUSEEVENTF_WHEEL, mouseData = unchecked((uint)dy) } } } }, Marshal.SizeOf(typeof(INPUT)));
    }
    if (dx != 0) {
      SendInput(1, new INPUT[] { new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = MOUSEEVENTF_HWHEEL, mouseData = unchecked((uint)dx) } } } }, Marshal.SizeOf(typeof(INPUT)));
    }
  }

  public static void TypeUnicode(string text, int delayMs) {
    EnsureDpiAware();
    foreach (char c in text) {
      if (c == '\\r') continue;
      if (c == '\\n') {
        Hotkey(new ushort[] { VK_RETURN });
      } else if (c == '\\t') {
        Hotkey(new ushort[] { VK_TAB });
      } else {
        var inp = new INPUT[] {
          new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wScan = (ushort)c, dwFlags = KEYEVENTF_UNICODE } } },
          new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wScan = (ushort)c, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP } } }
        };
        SendInput(2, inp, Marshal.SizeOf(typeof(INPUT)));
      }
      if (delayMs > 0) System.Threading.Thread.Sleep(delayMs);
    }
  }

  public static void Hotkey(ushort[] vks) {
    EnsureDpiAware();
    var list = new System.Collections.Generic.List<INPUT>();
    for (int i = 0; i < vks.Length; i++) {
      list.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = vks[i] } } });
    }
    for (int i = vks.Length - 1; i >= 0; i--) {
      list.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = vks[i], dwFlags = KEYEVENTF_KEYUP } } });
    }
    SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
  }
}
`;

export function buildWindowsSendInputScript(action: HostOsAction): string {
  const header = `$code = @'\n${WIN_USER32_CSHARP}\n'@\nif (-not ('RokBotInput' -as [type])) { Add-Type -TypeDefinition $code -Language CSharp }`;

  switch (action.type) {
    case 'mouseMove': {
      const x = assertCoordinate(action.x, 'x');
      const y = assertCoordinate(action.y, 'y');
      return `${header}\n[RokBotInput]::Move(${x}, ${y})`;
    }
    case 'mouseClick': {
      const x = assertCoordinate(action.x, 'x');
      const y = assertCoordinate(action.y, 'y');
      const btn = assertButton(action.button);
      const count = action.clickCount >= 3 ? 3 : action.clickCount === 2 ? 2 : 1;
      return `${header}\n[RokBotInput]::Click(${x}, ${y}, '${btn}', ${count})`;
    }
    case 'mouseDrag': {
      const fx = assertCoordinate(action.fromX, 'x');
      const fy = assertCoordinate(action.fromY, 'y');
      const tx = assertCoordinate(action.toX, 'x');
      const ty = assertCoordinate(action.toY, 'y');
      const btn = action.button === 'right' ? 'right' : 'left';
      const durationMs = Math.min(5000, Math.max(0, Math.round(action.durationMs)));
      return `${header}\n[RokBotInput]::Drag(${fx}, ${fy}, ${tx}, ${ty}, '${btn}', ${durationMs})`;
    }
    case 'mouseScroll': {
      const x = assertCoordinate(action.x, 'x');
      const y = assertCoordinate(action.y, 'y');
      const dx = Number.isFinite(action.deltaX) ? Math.max(-5000, Math.min(5000, Math.round(action.deltaX))) : 0;
      const dy = Number.isFinite(action.deltaY) ? Math.max(-5000, Math.min(5000, Math.round(action.deltaY))) : 0;
      return `${header}\n[RokBotInput]::Scroll(${x}, ${y}, ${dx}, ${dy})`;
    }
    case 'typeText': {
      if (!action.text) throw new Error('typeText requires non-empty text');
      const b64 = encodeUtf8Base64(action.text);
      const delayMs = Math.min(200, Math.max(0, Math.round(action.delayMs)));
      return `${header}\n$txt = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))\n[RokBotInput]::TypeUnicode($txt, ${delayMs})`;
    }
    case 'hotkey': {
      if (!Array.isArray(action.keys) || action.keys.length === 0) {
        throw new Error('hotkey requires non-empty keys');
      }
      const vks = action.keys.map((k) => resolveWindowsVkCode(k));
      return `${header}\n[RokBotInput]::Hotkey([uint16[]]@(${vks.join(', ')}))`;
    }
  }
}

export function buildWindowsPowerShellCommand(action: HostOsAction, psBin = 'powershell'): OsCommandSpec {
  const script = buildWindowsSendInputScript(action);
  const encoded = encodePowerShellCommand(script);
  const timeoutMs =
    action.type === 'mouseDrag'
      ? clampTimeout(DEFAULT_HOST_OS_TIMEOUT_MS + action.durationMs)
      : action.type === 'typeText'
        ? clampTimeout(DEFAULT_HOST_OS_TIMEOUT_MS + action.text.length * Math.min(200, action.delayMs))
        : DEFAULT_HOST_OS_TIMEOUT_MS;
  return {
    file: psBin,
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    timeoutMs,
  };
}

/* ----------------------------- Linux Builders ----------------------------- */

export function buildLinuxXdotoolCommand(action: HostOsAction): OsCommandSpec {
  switch (action.type) {
    case 'mouseMove': {
      const x = assertCoordinate(action.x, 'x');
      const y = assertCoordinate(action.y, 'y');
      return { file: 'xdotool', args: ['mousemove', String(x), String(y)], timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS };
    }
    case 'mouseClick': {
      const x = assertCoordinate(action.x, 'x');
      const y = assertCoordinate(action.y, 'y');
      const btn = assertButton(action.button);
      const code = btn === 'right' ? '3' : btn === 'middle' ? '2' : '1';
      const count = action.clickCount >= 3 ? 3 : action.clickCount === 2 ? 2 : 1;
      return {
        file: 'xdotool',
        args: ['mousemove', String(x), String(y), 'click', '--repeat', String(count), code],
        timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS,
      };
    }
    case 'mouseDrag': {
      const fx = assertCoordinate(action.fromX, 'x');
      const fy = assertCoordinate(action.fromY, 'y');
      const tx = assertCoordinate(action.toX, 'x');
      const ty = assertCoordinate(action.toY, 'y');
      const code = action.button === 'right' ? '3' : '1';
      return {
        file: 'xdotool',
        args: ['mousemove', String(fx), String(fy), 'mousedown', code, 'mousemove', String(tx), String(ty), 'mouseup', code],
        timeoutMs: clampTimeout(DEFAULT_HOST_OS_TIMEOUT_MS + action.durationMs),
      };
    }
    case 'mouseScroll': {
      const x = assertCoordinate(action.x, 'x');
      const y = assertCoordinate(action.y, 'y');
      const args: string[] = ['mousemove', String(x), String(y)];
      const dy = Number.isFinite(action.deltaY) ? action.deltaY : 0;
      const dx = Number.isFinite(action.deltaX) ? action.deltaX : 0;
      // Unified convention: negative deltaY scrolls DOWN (X11 button 5), positive deltaY scrolls UP (button 4).
      if (dy !== 0) {
        const steps = Math.max(1, Math.min(20, Math.round(Math.abs(dy) / 60) || 1));
        const dir = dy < 0 ? '5' : '4';
        args.push('click', '--repeat', String(steps), dir);
      }
      if (dx !== 0) {
        const steps = Math.max(1, Math.min(20, Math.round(Math.abs(dx) / 60) || 1));
        const dir = dx < 0 ? '7' : '6';
        args.push('click', '--repeat', String(steps), dir);
      }
      if (dy === 0 && dx === 0) {
        args.push('click', '5');
      }
      return { file: 'xdotool', args, timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS };
    }
    case 'typeText': {
      if (!action.text) throw new Error('typeText requires non-empty text');
      const delayMs = Math.min(200, Math.max(0, Math.round(action.delayMs)));
      return {
        file: 'xdotool',
        args: ['type', '--clearmodifiers', '--delay', String(delayMs), '--', action.text],
        timeoutMs: clampTimeout(DEFAULT_HOST_OS_TIMEOUT_MS + action.text.length * delayMs),
      };
    }
    case 'hotkey': {
      if (!Array.isArray(action.keys) || action.keys.length === 0) {
        throw new Error('hotkey requires non-empty keys');
      }
      const normalized = action.keys.map((k) => normalizeLinuxKeyName(k));
      return {
        file: 'xdotool',
        args: ['key', '--clearmodifiers', normalized.join('+')],
        timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS,
      };
    }
  }
}

export function buildLinuxWaylandCommand(
  action: HostOsAction,
  caps: Pick<HostGuiCapability, 'hasYdotool' | 'hasWtype'>,
): OsCommandSpec[] {
  switch (action.type) {
    case 'mouseMove': {
      if (!caps.hasYdotool) throw new Error('Wayland mouseMove requires ydotool');
      const x = assertCoordinate(action.x, 'x');
      const y = assertCoordinate(action.y, 'y');
      return [
        { file: 'ydotool', args: ['mousemove', '--absolute', '-x', String(x), '-y', String(y)], timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS },
      ];
    }
    case 'mouseClick': {
      if (!caps.hasYdotool) throw new Error('Wayland mouseClick requires ydotool');
      const x = assertCoordinate(action.x, 'x');
      const y = assertCoordinate(action.y, 'y');
      const btn = assertButton(action.button);
      const code = btn === 'right' ? '0xC1' : btn === 'middle' ? '0xC2' : '0xC0';
      const count = action.clickCount >= 3 ? 3 : action.clickCount === 2 ? 2 : 1;
      const cmds: OsCommandSpec[] = [
        { file: 'ydotool', args: ['mousemove', '--absolute', '-x', String(x), '-y', String(y)], timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS },
      ];
      for (let i = 0; i < count; i++) {
        cmds.push({ file: 'ydotool', args: ['click', code], timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS });
      }
      return cmds;
    }
    case 'mouseDrag': {
      if (!caps.hasYdotool) throw new Error('Wayland mouseDrag requires ydotool');
      const fx = assertCoordinate(action.fromX, 'x');
      const fy = assertCoordinate(action.fromY, 'y');
      const tx = assertCoordinate(action.toX, 'x');
      const ty = assertCoordinate(action.toY, 'y');
      const downCode = action.button === 'right' ? '0x41' : '0x40';
      const upCode = action.button === 'right' ? '0x81' : '0x80';
      return [
        { file: 'ydotool', args: ['mousemove', '--absolute', '-x', String(fx), '-y', String(fy)], timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS },
        { file: 'ydotool', args: ['click', downCode], timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS },
        { file: 'ydotool', args: ['mousemove', '--absolute', '-x', String(tx), '-y', String(ty)], timeoutMs: clampTimeout(DEFAULT_HOST_OS_TIMEOUT_MS + action.durationMs) },
        { file: 'ydotool', args: ['click', upCode], timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS },
      ];
    }
    case 'mouseScroll': {
      if (!caps.hasYdotool) throw new Error('Wayland mouseScroll requires ydotool');
      const x = assertCoordinate(action.x, 'x');
      const y = assertCoordinate(action.y, 'y');
      const wx = Math.max(-20, Math.min(20, Math.round((action.deltaX || 0) / 40)));
      const wy = Math.max(-20, Math.min(20, Math.round((action.deltaY || 0) / 40) || (action.deltaY < 0 ? -1 : action.deltaY > 0 ? 1 : 0)));
      return [
        { file: 'ydotool', args: ['mousemove', '--absolute', '-x', String(x), '-y', String(y)], timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS },
        { file: 'ydotool', args: ['mousemove', '--wheel', '-x', String(wx), '-y', String(wy)], timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS },
      ];
    }
    case 'typeText': {
      if (!action.text) throw new Error('typeText requires non-empty text');
      if (caps.hasWtype) {
        return [{ file: 'wtype', args: ['--', action.text], timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS }];
      }
      if (caps.hasYdotool) {
        return [{ file: 'ydotool', args: ['type', '--', action.text], timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS }];
      }
      throw new Error('Wayland typeText requires wtype or ydotool');
    }
    case 'hotkey': {
      if (!Array.isArray(action.keys) || action.keys.length === 0) {
        throw new Error('hotkey requires non-empty keys');
      }
      if (caps.hasWtype) {
        const args: string[] = [];
        const mods = action.keys.slice(0, -1).map((m) => m.trim().toLowerCase());
        const key = normalizeLinuxKeyName(action.keys[action.keys.length - 1]!);
        for (const m of mods) {
          const wmod = m === 'cmd' || m === 'command' || m === 'meta' || m === 'super' || m === 'win'
            ? 'logo'
            : m === 'control'
              ? 'ctrl'
              : m === 'option' || m === 'opt'
                ? 'alt'
                : m;
          args.push('-M', wmod);
        }
        args.push('-k', key);
        for (const m of [...mods].reverse()) {
          const wmod = m === 'cmd' || m === 'command' || m === 'meta' || m === 'super' || m === 'win'
            ? 'logo'
            : m === 'control'
              ? 'ctrl'
              : m === 'option' || m === 'opt'
                ? 'alt'
                : m;
          args.push('-m', wmod);
        }
        return [{ file: 'wtype', args, timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS }];
      }
      if (caps.hasYdotool) {
        const codes = action.keys.map((k) => {
          const c = LINUX_EVDEV_MAP[k.trim().toLowerCase()];
          if (c === undefined) throw new Error(`Unsupported Wayland ydotool key name: ${k}`);
          return c;
        });
        const args = [
          'key',
          ...codes.map((c) => `${c}:1`),
          ...[...codes].reverse().map((c) => `${c}:0`),
        ];
        return [{ file: 'ydotool', args, timeoutMs: DEFAULT_HOST_OS_TIMEOUT_MS }];
      }
      throw new Error('Wayland hotkey requires wtype or ydotool');
    }
  }
}

/* ----------------------------- Driver Interface ---------------------------- */

export interface HostOsDriver {
  readonly platform: NodeJS.Platform;
  readonly hasTryCuaDriver?: boolean;
  getCapabilities(guiEnabled?: boolean): HostGuiCapability;
  callTryCuaDriver?(
    tool: string,
    args: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<TryCuaCallResult>;
  dispose?(): void;
  getDisplays(): Promise<HostDisplayInfo[]>;
  getPermissions(): Promise<HostPermissionStatus>;
  screenshot(opts?: {
    displayId?: string;
    windowId?: string;
    format?: 'png' | 'jpeg';
    quality?: number;
    scale?: number;
    crop?: { x: number; y: number; width: number; height: number };
    targetWidth?: number;
  }): Promise<HostScreenshotOutput>;
  listWindows(): Promise<HostWindowInfo[]>;
  getActiveWindow(): Promise<HostWindowInfo | null>;
  focusWindow(opts: { windowId?: string; appName?: string; title?: string }): Promise<boolean>;
  launchApp(opts: { appName?: string; path?: string; args?: string[] }): Promise<{ launched: boolean; appName: string }>;
  getUiTree(opts?: { maxDepth?: number; maxNodes?: number; pid?: number }): Promise<{
    appName: string;
    windowTitle: string;
    nodes: HostUiNode[];
  }>;
  axPress?(opts: { pid?: number; role?: string; title?: string; x?: number; y?: number }): Promise<{
    ok: boolean;
    pressed?: boolean;
    fallbackRequired?: boolean;
    detail?: string;
    role?: string;
    title?: string;
  }>;
  cropAndScaleImage?(
    bytes: Buffer,
    mimeType: string,
    crop: { x: number; y: number; width: number; height: number },
    sourceLogical: { width: number; height: number },
    opts?: { targetWidth?: number; format?: 'png' | 'jpeg'; quality?: number },
  ): Promise<{ bytes: Buffer; contentType: string; width: number; height: number; cropApplied: boolean }>;
  executeInput(action: HostOsAction, opts?: { allowDangerous?: boolean }): Promise<{ method?: string }>;
  openUrl(url: string): Promise<{ ok: boolean; url: string }>;
  clipboardGet(): Promise<{ text: string }>;
  clipboardSet(text: string): Promise<{ ok: boolean }>;
}

/**
 * Locate the compiled macOS `rokbot-cua-helper` binary (ScreenCaptureKit + AXUIElement).
 */
export function findMacOsCuaHelper(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.ROKBOT_MACOS_CUA_HELPER?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  const cwd = process.cwd();
  const candidates = [
    path.join(cwd, 'desktop/assets/bin/rokbot-cua-helper'),
    path.join(cwd, 'assets/bin/rokbot-cua-helper'),
    path.join(cwd, '../desktop/assets/bin/rokbot-cua-helper'),
    path.join(cwd, '../../desktop/assets/bin/rokbot-cua-helper'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const WIN_DPI_PREAMBLE = `Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();' -Name RokBotDpi -Namespace RokBot -ErrorAction SilentlyContinue; try { [RokBot.RokBotDpi]::SetProcessDPIAware() | Out-Null } catch {};`;

export function createHostOsDriver(options: HostOsDriverOptions = {}): HostOsDriver {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const runner = options.runner ?? defaultHostExecRunner;
  const commandExists = options.commandExists ?? defaultHostCommandExists;
  const readFileAsync = async (p: string): Promise<Buffer> =>
    options.readFile ? await Promise.resolve(options.readFile(p)) : await fs.promises.readFile(p);
  const rmFile = options.rmFile ?? ((p: string) => {
    void fs.promises.unlink(p).catch(() => {});
  });
  const isMocked =
    options.platform !== undefined ||
    options.env !== undefined ||
    options.commandExists !== undefined ||
    options.runner !== undefined;

  const macHelperPath = platform === 'darwin' && !isMocked ? findMacOsCuaHelper(env) : null;
  const macDaemon = macHelperPath ? new MacOsCuaDaemonClient(macHelperPath) : null;
  const winWorker = platform === 'win32' && !isMocked ? new WindowsCuaWorkerClient(undefined) : null;
  const tryCuaClient: TryCuaDriverClient | null = (() => {
    if (options.tryCuaClient !== undefined) return options.tryCuaClient;
    if (isMocked) return null;
    const bin = findTryCuaDriverBinary();
    return bin ? new TryCuaDriverClient(bin) : null;
  })();
  let displaysCache: { value: HostDisplayInfo[]; expiresAtMs: number } | null = null;
  const DISPLAYS_CACHE_TTL_MS = 5_000;

  const callMacDaemon = async (
    cmd: string,
    flags: Record<string, string | number | boolean | undefined>,
    timeoutMs = 10_000,
  ): Promise<Record<string, unknown> | null> => {
    if (!macDaemon) return null;
    try {
      const resp = await macDaemon.call(cmd, flags, timeoutMs);
      return resp?.ok === true ? resp : null;
    } catch {
      return null;
    }
  };

  const getCapabilities = (guiEnabled = true): HostGuiCapability =>
    detectHostGuiCapabilities(guiEnabled, {
      platform,
      env,
      commandExists,
      bypassCache: isMocked,
    });

  const runPs = async (script: string, timeoutMs = DEFAULT_HOST_OS_TIMEOUT_MS, psBin = 'powershell') => {
    const encoded = encodePowerShellCommand(script);
    return await runner(psBin, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      timeoutMs,
      env,
    });
  };

  const clipboardGet = async (): Promise<{ text: string }> => {
    const caps = getCapabilities(true);
    if (platform === 'darwin') {
      try {
        const { stdout } = await runner('pbpaste', [], { timeoutMs: 2500, env });
        return { text: stdout };
      } catch {
        return { text: '' };
      }
    }
    if (platform === 'win32') {
      try {
        const { stdout } = await runPs('Get-Clipboard -Raw', 3000, caps.powershellBin || 'powershell');
        return { text: stdout.replace(/\r?\n$/, '') };
      } catch {
        return { text: '' };
      }
    }
    if (platform === 'linux') {
      try {
        if (caps.backend === 'wayland' && caps.hasWlClipboard) {
          const { stdout } = await runner('wl-paste', ['--no-newline'], { timeoutMs: 2500, env });
          return { text: stdout };
        }
        if (caps.hasXclip) {
          const { stdout } = await runner('xclip', ['-selection', 'clipboard', '-o'], { timeoutMs: 2500, env });
          return { text: stdout };
        }
        if (caps.hasXsel) {
          const { stdout } = await runner('xsel', ['--clipboard', '--output'], { timeoutMs: 2500, env });
          return { text: stdout };
        }
        if (caps.hasWlClipboard) {
          const { stdout } = await runner('wl-paste', ['--no-newline'], { timeoutMs: 2500, env });
          return { text: stdout };
        }
      } catch {
        return { text: '' };
      }
    }
    throw new Error('Clipboard unavailable on this Host');
  };

  const clipboardSet = async (text: string): Promise<{ ok: boolean }> => {
    const caps = getCapabilities(true);
    if (platform === 'darwin') {
      await runner('pbcopy', [], { timeoutMs: 2500, input: text, env });
      return { ok: true };
    }
    if (platform === 'win32') {
      const b64 = encodeUtf8Base64(text);
      await runPs(
        `$t = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); Set-Clipboard -Value $t`,
        3000,
        caps.powershellBin || 'powershell',
      );
      return { ok: true };
    }
    if (platform === 'linux') {
      if (caps.backend === 'wayland' && caps.hasWlClipboard) {
        await runner('wl-copy', [], { timeoutMs: 2500, input: text, env });
        return { ok: true };
      }
      if (caps.hasXclip) {
        await runner('xclip', ['-selection', 'clipboard', '-i'], { timeoutMs: 2500, input: text, env });
        return { ok: true };
      }
      if (caps.hasXsel) {
        await runner('xsel', ['--clipboard', '--input'], { timeoutMs: 2500, input: text, env });
        return { ok: true };
      }
      if (caps.hasWlClipboard) {
        await runner('wl-copy', [], { timeoutMs: 2500, input: text, env });
        return { ok: true };
      }
    }
    throw new Error('Clipboard unavailable on this Host');
  };

  const getDisplays = async (): Promise<HostDisplayInfo[]> => {
    if (!isMocked && displaysCache && Date.now() < displaysCache.expiresAtMs) {
      return displaysCache.value;
    }
    const cacheAndReturn = (list: HostDisplayInfo[]): HostDisplayInfo[] => {
      if (!isMocked && list.length > 0) {
        displaysCache = { value: list, expiresAtMs: Date.now() + DISPLAYS_CACHE_TTL_MS };
      }
      return list;
    };
    const caps = getCapabilities(true);
    if (platform === 'darwin') {
      const dResp = await callMacDaemon('displays', {}, 4000);
      if (dResp && Array.isArray(dResp.displays) && dResp.displays.length > 0) {
        return cacheAndReturn(dResp.displays as HostDisplayInfo[]);
      }
      try {
        const script = [
          'ObjC.import("AppKit");',
          'const screens = $.NSScreen.screens;',
          'const count = screens.count;',
          'const primaryH = count > 0 ? screens.objectAtIndex(0).frame.size.height : 900;',
          'const out = [];',
          'for (let i = 0; i < count; i++) {',
          '  const s = screens.objectAtIndex(i);',
          '  const f = s.frame;',
          '  const name = typeof s.localizedName === "function" ? ObjC.unwrap(s.localizedName) : ("Display " + (i + 1));',
          '  out.push({',
          '    id: "display-" + (i + 1),',
          '    name,',
          '    x: Math.round(f.origin.x),',
          '    y: Math.round(primaryH - (f.origin.y + f.size.height)),',
          '    width: Math.max(1, Math.round(f.size.width)),',
          '    height: Math.max(1, Math.round(f.size.height)),',
          '    scaleFactor: Number(s.backingScaleFactor) || 1,',
          '    isPrimary: i === 0,',
          '  });',
          '}',
          'JSON.stringify(out);',
        ].join(' ');
        const { stdout } = await runner('osascript', ['-l', 'JavaScript', '-e', script], { timeoutMs: 4000, env });
        const parsed = JSON.parse(stdout.trim()) as HostDisplayInfo[];
        if (Array.isArray(parsed) && parsed.length > 0) return cacheAndReturn(parsed);
      } catch {
        // fallback to Finder bounds
      }
      try {
        const { stdout } = await runner(
          'osascript',
          ['-e', 'tell application "Finder" to get bounds of window of desktop'],
          { timeoutMs: 3000, env },
        );
        const nums = stdout.trim().split(',').map((s) => Number(s.trim()));
        if (nums.length === 4 && nums.every(Number.isFinite)) {
          return [
            {
              id: 'display-1',
              name: 'Primary Display',
              x: nums[0]!,
              y: nums[1]!,
              width: Math.max(1, nums[2]! - nums[0]!),
              height: Math.max(1, nums[3]! - nums[1]!),
              scaleFactor: 1,
              isPrimary: true,
            },
          ];
        }
      } catch {
        // fallback default
      }
      return [{ id: 'display-1', name: 'Primary Display', x: 0, y: 0, width: 1440, height: 900, scaleFactor: 1, isPrimary: true }];
    }

    if (platform === 'win32') {
      if (winWorker) {
        try {
          const wResp = await winWorker.call({ cmd: 'displays' }, 6000);
          if (wResp.ok === true && Array.isArray(wResp.displays) && wResp.displays.length > 0) {
            return cacheAndReturn(wResp.displays as HostDisplayInfo[]);
          }
        } catch {
          // fallback below
        }
      }
      try {
        const ps = [
          '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $OutputEncoding = [Console]::OutputEncoding;',
          WIN_DPI_PREAMBLE,
          'Add-Type -AssemblyName System.Windows.Forms;',
          '$i = 0;',
          '$list = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object {',
          '  $i++;',
          '  @{ id = "display-$i"; name = $_.DeviceName; x = $_.Bounds.X; y = $_.Bounds.Y; width = $_.Bounds.Width; height = $_.Bounds.Height; scaleFactor = 1; isPrimary = [bool]$_.Primary }',
          '});',
          'ConvertTo-Json -InputObject $list -Compress',
        ].join(' ');
        const { stdout } = await runPs(ps, 5000, caps.powershellBin || 'powershell');
        const parsed = JSON.parse(stdout.trim());
        const arr = (Array.isArray(parsed) ? parsed : [parsed]).filter(Boolean) as HostDisplayInfo[];
        if (arr.length > 0) return cacheAndReturn(arr);
      } catch {
        // fallback default
      }
      return [{ id: 'display-1', name: 'DISPLAY1', x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: true }];
    }

    if (platform === 'linux') {
      if (caps.backend === 'wayland') {
        try {
          const { stdout } = await runner('swaymsg', ['-t', 'get_outputs'], { timeoutMs: 2500, env });
          const outputs = JSON.parse(stdout) as Array<{
            name?: string;
            active?: boolean;
            focused?: boolean;
            scale?: number;
            rect?: { x?: number; y?: number; width?: number; height?: number };
          }>;
          const active = outputs.filter((o) => o.active !== false && o.rect?.width && o.rect?.height);
          if (active.length > 0) {
            return active.map((o, i) => ({
              id: o.name || `display-${i + 1}`,
              name: o.name || `Display ${i + 1}`,
              x: Math.round(o.rect?.x ?? 0),
              y: Math.round(o.rect?.y ?? 0),
              width: Math.max(1, Math.round(o.rect?.width ?? 1280)),
              height: Math.max(1, Math.round(o.rect?.height ?? 800)),
              scaleFactor: Number(o.scale) || 1,
              isPrimary: Boolean(o.focused) || i === 0,
            }));
          }
        } catch {
          // try hyprctl or wlr-randr
        }
        try {
          const { stdout } = await runner('hyprctl', ['monitors', '-j'], { timeoutMs: 2500, env });
          const monitors = JSON.parse(stdout) as Array<{
            name?: string;
            x?: number;
            y?: number;
            width?: number;
            height?: number;
            scale?: number;
            focused?: boolean;
          }>;
          if (Array.isArray(monitors) && monitors.length > 0) {
            return monitors.map((m, i) => ({
              id: m.name || `display-${i + 1}`,
              name: m.name || `Display ${i + 1}`,
              x: Math.round(m.x ?? 0),
              y: Math.round(m.y ?? 0),
              width: Math.max(1, Math.round(m.width ?? 1280)),
              height: Math.max(1, Math.round(m.height ?? 800)),
              scaleFactor: Number(m.scale) || 1,
              isPrimary: Boolean(m.focused) || i === 0,
            }));
          }
        } catch {
          // try wlr-randr
        }
        try {
          const { stdout } = await runner('wlr-randr', [], { timeoutMs: 2500, env });
          const blocks = stdout.split(/\n(?=\S)/).filter(Boolean);
          const parsed: HostDisplayInfo[] = [];
          for (const block of blocks) {
            const firstLine = block.split('\n')[0] ?? '';
            const name = firstLine.trim().split(/\s+/)[0] || `display-${parsed.length + 1}`;
            const curMode = /(\d+)x(\d+)\s+px.*\(current/m.exec(block);
            if (!curMode) continue;
            const posMatch = /Position:\s*(-?\d+),(-?\d+)/m.exec(block);
            const scaleMatch = /Scale:\s*([\d.]+)/m.exec(block);
            parsed.push({
              id: name,
              name,
              x: posMatch ? Number(posMatch[1]) : 0,
              y: posMatch ? Number(posMatch[2]) : 0,
              width: Number(curMode[1]),
              height: Number(curMode[2]),
              scaleFactor: scaleMatch ? Number(scaleMatch[1]) || 1 : 1,
              isPrimary: parsed.length === 0,
            });
          }
          if (parsed.length > 0) return parsed;
        } catch {
          // fallback below
        }
      }
      try {
        const { stdout } = await runner('xrandr', ['--query'], { timeoutMs: 2500, env });
        const re = /^(\S+)\s+connected\s+(primary\s+)?(\d+)x(\d+)\+(\d+)\+(\d+)/gm;
        const list: HostDisplayInfo[] = [];
        let m: RegExpExecArray | null;
        while ((m = re.exec(stdout)) !== null) {
          list.push({
            id: m[1]!,
            name: m[1]!,
            width: Number(m[3]),
            height: Number(m[4]),
            x: Number(m[5]),
            y: Number(m[6]),
            scaleFactor: 1,
            isPrimary: Boolean(m[2]),
          });
        }
        if (list.length > 0) {
          if (!list.some((d) => d.isPrimary)) list[0]!.isPrimary = true;
          return list;
        }
      } catch {
        // fallback xdotool
      }
      if (caps.hasXdotool) {
        try {
          const { stdout } = await runner('xdotool', ['getdisplaygeometry'], { timeoutMs: 2500, env });
          const [w, h] = stdout.trim().split(/\s+/).map(Number);
          if (w && h) {
            return [{ id: 'display-1', name: 'X11 Display', x: 0, y: 0, width: w, height: h, scaleFactor: 1, isPrimary: true }];
          }
        } catch {
          // fallback default
        }
      }
    }
    return [{ id: 'display-1', name: 'Display 1', x: 0, y: 0, width: 1280, height: 800, scaleFactor: 1, isPrimary: true }];
  };

  const getPermissions = async (): Promise<HostPermissionStatus> => {
    let base: HostPermissionStatus;
    if (platform === 'darwin') {
      try {
        const script = [
          'ObjC.import("ApplicationServices");',
          'ObjC.import("CoreGraphics");',
          'const ax = Boolean($.AXIsProcessTrusted());',
          'let sr = "not-determined";',
          'try { sr = $.CGPreflightScreenCaptureAccess() ? "granted" : "denied"; } catch (e) {}',
          'JSON.stringify({ accessibility: ax ? "granted" : "denied", screenRecording: sr });',
        ].join(' ');
        const { stdout } = await runner('osascript', ['-l', 'JavaScript', '-e', script], { timeoutMs: 3000, env });
        const parsed = JSON.parse(stdout.trim()) as {
          accessibility?: 'granted' | 'denied' | 'not-determined';
          screenRecording?: 'granted' | 'denied' | 'not-determined';
        };
        base = {
          accessibility: parsed.accessibility ?? 'not-determined',
          screenRecording: parsed.screenRecording ?? 'not-determined',
          platform: 'darwin',
          canPrompt: true,
        };
      } catch {
        base = {
          accessibility: 'not-determined',
          screenRecording: 'not-determined',
          platform: 'darwin',
          canPrompt: true,
        };
      }
    } else {
      base = {
        accessibility: 'granted',
        screenRecording: 'granted',
        platform,
        canPrompt: false,
      };
    }

    if (tryCuaClient && platform === 'darwin') {
      try {
        const res = await tryCuaClient.callTool('check_permissions', {}, { timeoutMs: 4000 });
        if (res.ok && res.structured) {
          const ax =
            base.accessibility === 'granted' || res.structured.accessibility === true
              ? 'granted'
              : base.accessibility;
          const sr =
            base.screenRecording === 'granted' || res.structured.screen_recording === true
              ? 'granted'
              : base.screenRecording;
          return { ...base, accessibility: ax, screenRecording: sr };
        }
      } catch {
        // ignore and return base status
      }
    }
    return base;
  };

  const screenshot = async (opts: {
    displayId?: string;
    windowId?: string;
    format?: 'png' | 'jpeg';
    quality?: number;
    scale?: number;
    crop?: { x: number; y: number; width: number; height: number };
    targetWidth?: number;
  } = {}): Promise<HostScreenshotOutput> => {
    const caps = getCapabilities(true);
    if (!caps.available) {
      throw new Error('Host screenshot is unavailable on this machine (headless/disabled)');
    }
    const format: 'png' | 'jpeg' = opts.format === 'jpeg' ? 'jpeg' : 'png';
    const quality =
      typeof opts.quality === 'number' && Number.isFinite(opts.quality)
        ? Math.min(100, Math.max(10, Math.round(opts.quality)))
        : 85;
    const scale =
      typeof opts.scale === 'number' && Number.isFinite(opts.scale) && opts.scale > 0 && opts.scale <= 1
        ? opts.scale
        : 1;

    const displays = await getDisplays();
    const display =
      (opts.displayId ? displays.find((d) => d.id === opts.displayId || d.name === opts.displayId) : undefined) ??
      displays.find((d) => d.isPrimary) ??
      displays[0]!;

    // Prefer persistent native macOS ScreenCaptureKit daemon when present and not mocked.
    if (platform === 'darwin' && !isMocked && macDaemon) {
      const daemonFlags: Record<string, string | number | boolean | undefined> = {
        format,
        quality,
        'display-id': opts.displayId,
        'window-id': opts.windowId,
        crop: opts.crop
          ? `${Math.round(opts.crop.x)},${Math.round(opts.crop.y)},${Math.round(opts.crop.width)},${Math.round(opts.crop.height)}`
          : undefined,
        'target-width': typeof opts.targetWidth === 'number' && opts.targetWidth > 0 ? Math.round(opts.targetWidth) : undefined,
        'max-edge': !opts.crop && !opts.targetWidth && scale === 1 ? 1440 : undefined,
      };
      const parsed = await callMacDaemon('screenshot', daemonFlags, 12_000);
      if (parsed && typeof parsed.base64 === 'string' && parsed.base64.length > 0) {
        const bytes = Buffer.from(parsed.base64, 'base64');
        return {
          bytes,
          contentType: parsed.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png',
          width: Number(parsed.width ?? display.width),
          height: Number(parsed.height ?? display.height),
          logicalWidth: Number(parsed.logicalWidth ?? display.width),
          logicalHeight: Number(parsed.logicalHeight ?? display.height),
          scaleFactor: Number(parsed.scaleFactor ?? display.scaleFactor),
          displayId: String(parsed.displayId ?? display.id),
        };
      }
    }

    const ext = format === 'jpeg' ? 'jpg' : 'png';
    const tmpFile = path.join(os.tmpdir(), `rokbot-host-shot-${uuid()}.${ext}`);
    const baseW = Math.max(1, Math.round(display.width * scale));
    const baseH = Math.max(1, Math.round(display.height * scale));
    const longest = Math.max(baseW, baseH);
    const capScale = !opts.crop && !opts.targetWidth && scale === 1 && longest > 1440 ? 1440 / longest : 1;
    const targetW = Math.max(1, Math.round(baseW * capScale));
    const targetH = Math.max(1, Math.round(baseH * capScale));

    try {
      if (platform === 'darwin') {
        const rectArg =
          display.width > 0 && display.height > 0
            ? ['-R', `${display.x},${display.y},${display.width},${display.height}`]
            : [];
        await runner(
          'screencapture',
          ['-x', ...rectArg, '-t', format === 'jpeg' ? 'jpg' : 'png', tmpFile],
          { timeoutMs: 10_000, env },
        );
        let bytes = await readFileAsync(tmpFile);
        const rawDims = readImageDimensions(bytes);
        const needsResize =
          !rawDims || rawDims.width !== targetW || rawDims.height !== targetH || scale < 1;
        if (caps.hasSips && (needsResize || format === 'jpeg')) {
          const sipsArgs: string[] = [];
          if (needsResize) {
            sipsArgs.push('-z', String(targetH), String(targetW));
          }
          if (format === 'jpeg') {
            sipsArgs.push('-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality));
          }
          sipsArgs.push(tmpFile);
          try {
            await runner('sips', sipsArgs, { timeoutMs: 8000, env });
            bytes = await readFileAsync(tmpFile);
          } catch {
            // keep raw capture bytes if sips fails
          }
        }
        const finalDims = readImageDimensions(bytes);
        return {
          bytes,
          contentType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
          width: finalDims?.width ?? targetW,
          height: finalDims?.height ?? targetH,
          logicalWidth: display.width,
          logicalHeight: display.height,
          scaleFactor: display.scaleFactor,
          displayId: display.id,
        };
      }

      if (platform === 'win32') {
        if (winWorker) {
          try {
            const wShot = await winWorker.call(
              {
                cmd: 'screenshot',
                x: display.x,
                y: display.y,
                width: display.width,
                height: display.height,
                targetWidth: targetW,
                targetHeight: targetH,
                format,
                quality,
              },
              12_000,
            );
            if (wShot.ok === true && typeof wShot.base64 === 'string' && wShot.base64.length > 0) {
              const bytes = Buffer.from(wShot.base64, 'base64');
              return {
                bytes,
                contentType: wShot.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png',
                width: Number(wShot.width ?? targetW),
                height: Number(wShot.height ?? targetH),
                logicalWidth: display.width,
                logicalHeight: display.height,
                scaleFactor: display.scaleFactor,
                displayId: display.id,
              };
            }
          } catch {
            // fallback to one-shot powershell below
          }
        }
        const safePath = tmpFile.replace(/'/g, "''");
        const ps = [
          '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $OutputEncoding = [Console]::OutputEncoding;',
          WIN_DPI_PREAMBLE,
          'Add-Type -AssemblyName System.Windows.Forms, System.Drawing;',
          `$bmp = New-Object System.Drawing.Bitmap(${display.width}, ${display.height});`,
          '$g = [System.Drawing.Graphics]::FromImage($bmp);',
          `$g.CopyFromScreen(${display.x}, ${display.y}, 0, 0, $bmp.Size);`,
          '$g.Dispose();',
          '$out = $bmp;',
          targetW !== display.width || targetH !== display.height
            ? [
                `$out = New-Object System.Drawing.Bitmap(${targetW}, ${targetH});`,
                '$sg = [System.Drawing.Graphics]::FromImage($out);',
                '$sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic;',
                `$sg.DrawImage($bmp, 0, 0, ${targetW}, ${targetH});`,
                '$sg.Dispose();',
              ].join(' ')
            : '',
          format === 'jpeg'
            ? [
                '$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq "image/jpeg" } | Select-Object -First 1;',
                '$ep = New-Object System.Drawing.Imaging.EncoderParameters(1);',
                `$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]${quality});`,
                `$out.Save('${safePath}', $codec, $ep);`,
              ].join(' ')
            : `$out.Save('${safePath}', [System.Drawing.Imaging.ImageFormat]::Png);`,
          'if ($out -ne $bmp) { $out.Dispose() }; $bmp.Dispose();',
        ]
          .filter(Boolean)
          .join(' ');
        await runPs(ps, 12_000, caps.powershellBin || 'powershell');
        const bytes = await readFileAsync(tmpFile);
        const dims = readImageDimensions(bytes);
        return {
          bytes,
          contentType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
          width: dims?.width ?? targetW,
          height: dims?.height ?? targetH,
          logicalWidth: display.width,
          logicalHeight: display.height,
          scaleFactor: display.scaleFactor,
          displayId: display.id,
        };
      }

      if (platform === 'linux') {
        if (caps.backend === 'wayland') {
          if (caps.hasGrim) {
            const grimArgs: string[] = ['-t', format];
            if (format === 'jpeg') grimArgs.push('-q', String(quality));
            if (scale < 1) grimArgs.push('-s', String(scale));
            if (opts.displayId) grimArgs.push('-o', display.name);
            grimArgs.push(tmpFile);
            await runner('grim', grimArgs, { timeoutMs: 10_000, env });
          } else if (caps.hasSpectacle) {
            await runner('spectacle', ['-b', '-n', '-o', tmpFile], { timeoutMs: 10_000, env });
          } else if (caps.hasGnomeScreenshot) {
            await runner('gnome-screenshot', ['-f', tmpFile], { timeoutMs: 10_000, env });
          } else if (caps.hasImport && env.DISPLAY) {
            await runner('import', ['-window', 'root', tmpFile], { timeoutMs: 10_000, env });
          } else if (caps.hasScrot && env.DISPLAY) {
            await runner('scrot', [tmpFile], { timeoutMs: 10_000, env });
          } else {
            throw new Error('No Wayland screenshot tool (grim/spectacle/gnome-screenshot) installed');
          }
        } else if (caps.hasImport) {
          const importArgs = ['-window', 'root'];
          if (scale < 1) importArgs.push('-resize', `${Math.round(scale * 100)}%`);
          if (format === 'jpeg') importArgs.push('-quality', String(quality));
          importArgs.push(tmpFile);
          await runner('import', importArgs, { timeoutMs: 10_000, env });
        } else if (caps.hasScrot) {
          const scrotArgs: string[] = [];
          if (format === 'jpeg') scrotArgs.push('-q', String(quality));
          scrotArgs.push(tmpFile);
          await runner('scrot', scrotArgs, { timeoutMs: 10_000, env });
        } else if (caps.hasGnomeScreenshot) {
          await runner('gnome-screenshot', ['-f', tmpFile], { timeoutMs: 10_000, env });
        } else {
          throw new Error('No X11 screenshot tool (import/scrot/gnome-screenshot) installed');
        }
        const bytes = await readFileAsync(tmpFile);
        const dims = readImageDimensions(bytes);
        return {
          bytes,
          contentType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
          width: dims?.width ?? targetW,
          height: dims?.height ?? targetH,
          logicalWidth: display.width,
          logicalHeight: display.height,
          scaleFactor: display.scaleFactor,
          displayId: display.id,
        };
      }

      throw new Error(`Host screenshot not supported on platform: ${platform}`);
    } finally {
      rmFile(tmpFile);
    }
  };

  const listWindows = async (): Promise<HostWindowInfo[]> => {
    const caps = getCapabilities(true);
    if (!caps.available) return [];

    if (tryCuaClient) {
      try {
        const res = await tryCuaClient.callTool('list_windows', {}, { timeoutMs: 5000 });
        const rawWins = res.ok && Array.isArray(res.structured?.windows)
          ? (res.structured.windows as Array<Record<string, unknown>>)
          : null;
        if (rawWins) {
          return rawWins.map((w, i) => {
            const b = (w.bounds && typeof w.bounds === 'object'
              ? (w.bounds as Record<string, unknown>)
              : {}) as Record<string, unknown>;
            const onScreen = w.is_on_screen !== false;
            return {
              id: String(w.window_id ?? w.id ?? `win-${i + 1}`),
              title: String(w.title ?? ''),
              appName: String(w.app_name ?? w.appName ?? ''),
              ...(typeof w.pid === 'number' ? { pid: w.pid } : {}),
              x: typeof b.x === 'number' ? b.x : 0,
              y: typeof b.y === 'number' ? b.y : 0,
              width: typeof b.width === 'number' ? b.width : 1200,
              height: typeof b.height === 'number' ? b.height : 800,
              focused: Boolean(onScreen && (w.z_index === 0 || w.focused === true)),
            };
          });
        }
      } catch {
        // fallback below
      }
    }

    if (platform === 'darwin') {
      const dResp = await callMacDaemon('list-windows', {}, 4000);
      if (dResp && Array.isArray(dResp.windows)) {
        return dResp.windows as HostWindowInfo[];
      }
      try {
        const script = [
          'tell application "System Events"',
          'set out to ""',
          'repeat with p in (every application process whose background only is false)',
          'set aname to name of p',
          'set isFront to frontmost of p',
          'set wtitle to ""',
          'set wx to 0',
          'set wy to 0',
          'set ww to 0',
          'set wh to 0',
          'try',
          '  set w to front window of p',
          '  set wtitle to name of w',
          '  set {wx, wy} to position of w',
          '  set {ww, wh} to size of w',
          'end try',
          'set out to out & aname & "\\t" & wtitle & "\\t" & wx & "\\t" & wy & "\\t" & ww & "\\t" & wh & "\\t" & (isFront as text) & "\\n"',
          'end repeat',
          'return out',
          'end tell',
        ].join('\n');
        const { stdout } = await runner('osascript', ['-e', script], { timeoutMs: 4000, env });
        return stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            const [appName = '', title = '', x = '0', y = '0', w = '0', h = '0', front = 'false'] = line.split('\t');
            return {
              id: appName || title,
              appName,
              title: title || appName,
              x: Number(x) || 0,
              y: Number(y) || 0,
              width: Number(w) || 0,
              height: Number(h) || 0,
              focused: front.trim().toLowerCase() === 'true',
            };
          });
      } catch {
        return [];
      }
    }

    if (platform === 'win32') {
      if (winWorker) {
        try {
          const wResp = await winWorker.call({ cmd: 'listWindows' }, 5000);
          if (wResp.ok === true && Array.isArray(wResp.windows)) {
            return wResp.windows as HostWindowInfo[];
          }
        } catch {
          // fallback below
        }
      }
      try {
        const ps = [
          '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $OutputEncoding = [Console]::OutputEncoding;',
          WIN_DPI_PREAMBLE,
          'Add-Type -MemberDefinition \'[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; } [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect); [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();\' -Name RokBotWin -Namespace RokBot -ErrorAction SilentlyContinue;',
          '$fg = [RokBot.RokBotWin]::GetForegroundWindow();',
          '$list = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -ne "" } | ForEach-Object {',
          '  $r = New-Object RokBot.RokBotWin+RECT;',
          '  [RokBot.RokBotWin]::GetWindowRect($_.MainWindowHandle, [ref]$r) | Out-Null;',
          '  @{ id = [string]$_.MainWindowHandle.ToInt64(); appName = $_.ProcessName; title = $_.MainWindowTitle; pid = $_.Id; x = $r.Left; y = $r.Top; width = [Math]::Max(0, $r.Right - $r.Left); height = [Math]::Max(0, $r.Bottom - $r.Top); focused = ($_.MainWindowHandle -eq $fg) }',
          '});',
          'ConvertTo-Json -InputObject $list -Compress',
        ].join(' ');
        const { stdout } = await runPs(ps, 5000, caps.powershellBin || 'powershell');
        const parsed = JSON.parse(stdout.trim() || '[]');
        return (Array.isArray(parsed) ? parsed : [parsed]).filter(Boolean) as HostWindowInfo[];
      } catch {
        return [];
      }
    }

    if (platform === 'linux') {
      let activeId = '';
      if (caps.hasXdotool) {
        try {
          const { stdout } = await runner('xdotool', ['getactivewindow'], { timeoutMs: 2000, env });
          const num = Number(stdout.trim());
          if (Number.isFinite(num) && num > 0) activeId = `0x${num.toString(16)}`;
        } catch {
          // ignore
        }
      }
      if (caps.hasWmctrl) {
        try {
          const { stdout } = await runner('wmctrl', ['-lGp'], { timeoutMs: 3000, env });
          return stdout
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const parts = line.trim().split(/\s+/);
              const winId = parts[0] || '';
              const pid = Number(parts[2] || 0) || undefined;
              const normId = winId.startsWith('0x') ? `0x${parseInt(winId, 16).toString(16)}` : winId;
              const title = parts.slice(8).join(' ');
              return {
                id: winId,
                appName: title,
                title,
                ...(pid ? { pid } : {}),
                x: Number(parts[3] || 0),
                y: Number(parts[4] || 0),
                width: Number(parts[5] || 0),
                height: Number(parts[6] || 0),
                focused: Boolean(activeId && normId === activeId),
              };
            });
        } catch {
          return [];
        }
      }
      if (caps.hasXdotool) {
        try {
          const { stdout } = await runner('xdotool', ['search', '--onlyvisible', '--name', ''], { timeoutMs: 3000, env });
          const ids = stdout.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 50);
          const windows: HostWindowInfo[] = [];
          for (const id of ids) {
            try {
              const { stdout: nameOut } = await runner('xdotool', ['getwindowname', id], { timeoutMs: 1500, env });
              const title = nameOut.trim();
              if (!title) continue;
              const normId = `0x${Number(id).toString(16)}`;
              windows.push({
                id: normId,
                appName: title,
                title,
                x: 0,
                y: 0,
                width: 0,
                height: 0,
                focused: Boolean(activeId && normId === activeId),
              });
            } catch {
              // skip disappearing window
            }
          }
          return windows;
        } catch {
          return [];
        }
      }
    }
    return [];
  };

  const getActiveWindow = async (): Promise<HostWindowInfo | null> => {
    const caps = getCapabilities(true);
    if (!caps.available) return null;

    if (platform === 'darwin') {
      const dResp = await callMacDaemon('active-window', {}, 4000);
      if (dResp && 'window' in dResp) {
        return (dResp.window ?? null) as HostWindowInfo | null;
      }
      try {
        const script = [
          'tell application "System Events"',
          'set p to first application process whose frontmost is true',
          'set aname to name of p',
          'set wtitle to ""',
          'set wx to 0',
          'set wy to 0',
          'set ww to 0',
          'set wh to 0',
          'try',
          '  set w to front window of p',
          '  set wtitle to name of w',
          '  set {wx, wy} to position of w',
          '  set {ww, wh} to size of w',
          'end try',
          'return aname & "\\t" & wtitle & "\\t" & wx & "\\t" & wy & "\\t" & ww & "\\t" & wh',
          'end tell',
        ].join('\n');
        const { stdout } = await runner('osascript', ['-e', script], { timeoutMs: 3000, env });
        const [appName = '', title = '', x = '0', y = '0', w = '0', h = '0'] = stdout.trim().split('\t');
        return {
          id: appName || 'front',
          appName,
          title: title || appName,
          x: Number(x) || 0,
          y: Number(y) || 0,
          width: Number(w) || 0,
          height: Number(h) || 0,
          focused: true,
        };
      } catch {
        return null;
      }
    }

    if (platform === 'win32') {
      if (winWorker) {
        try {
          const wResp = await winWorker.call({ cmd: 'activeWindow' }, 4000);
          if (wResp.ok === true && 'window' in wResp) {
            return (wResp.window ?? null) as HostWindowInfo | null;
          }
        } catch {
          // fallback below
        }
      }
      try {
        const ps = [
          '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $OutputEncoding = [Console]::OutputEncoding;',
          WIN_DPI_PREAMBLE,
          'Add-Type -MemberDefinition \'[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; } [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int count); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);\' -Name RokBotFg -Namespace RokBot -ErrorAction SilentlyContinue;',
          '$h = [RokBot.RokBotFg]::GetForegroundWindow();',
          'if ($h -eq [IntPtr]::Zero) { "null" } else {',
          '  $sb = New-Object System.Text.StringBuilder 512;',
          '  [RokBot.RokBotFg]::GetWindowText($h, $sb, 512) | Out-Null;',
          '  $pidOut = [uint32]0; [RokBot.RokBotFg]::GetWindowThreadProcessId($h, [ref]$pidOut) | Out-Null;',
          '  $proc = Get-Process -Id $pidOut -ErrorAction SilentlyContinue;',
          '  $r = New-Object RokBot.RokBotFg+RECT; [RokBot.RokBotFg]::GetWindowRect($h, [ref]$r) | Out-Null;',
          '  ConvertTo-Json -Compress @{ id = [string]$h.ToInt64(); appName = [string]$proc.ProcessName; title = $sb.ToString(); pid = [int]$pidOut; x = $r.Left; y = $r.Top; width = [Math]::Max(0, $r.Right - $r.Left); height = [Math]::Max(0, $r.Bottom - $r.Top); focused = $true }',
          '}',
        ].join(' ');
        const { stdout } = await runPs(ps, 4000, caps.powershellBin || 'powershell');
        const trimmed = stdout.trim();
        if (!trimmed || trimmed === 'null') return null;
        return JSON.parse(trimmed) as HostWindowInfo;
      } catch {
        return null;
      }
    }

    if (platform === 'linux' && caps.hasXdotool) {
      try {
        const { stdout: idOut } = await runner('xdotool', ['getactivewindow'], { timeoutMs: 2000, env });
        const id = idOut.trim();
        if (!id) return null;
        const { stdout: nameOut } = await runner('xdotool', ['getwindowname', id], { timeoutMs: 2000, env });
        let x = 0;
        let y = 0;
        let width = 0;
        let height = 0;
        try {
          const { stdout: geomOut } = await runner('xdotool', ['getwindowgeometry', '--shell', id], { timeoutMs: 2000, env });
          const get = (k: string) => Number(new RegExp(`^${k}=(-?\\d+)`, 'm').exec(geomOut)?.[1] ?? 0);
          x = get('X');
          y = get('Y');
          width = get('WIDTH');
          height = get('HEIGHT');
        } catch {
          // ignore geometry errors
        }
        const title = nameOut.trim();
        return {
          id: `0x${Number(id).toString(16)}`,
          appName: title,
          title,
          x,
          y,
          width,
          height,
          focused: true,
        };
      } catch {
        return null;
      }
    }

    return null;
  };

  const focusWindow = async (opts: { windowId?: string; appName?: string; title?: string }): Promise<boolean> => {
    const caps = getCapabilities(true);
    if (!caps.available) throw new Error('Host GUI is unavailable');
    const target = opts.appName?.trim() || opts.title?.trim() || opts.windowId?.trim() || '';
    if (!target) throw new Error('focusWindow requires windowId, appName, or title');

    if (tryCuaClient) {
      try {
        let targetPid: number | undefined;
        let targetWinId: number | undefined =
          opts.windowId && /^\d+$/.test(opts.windowId) ? Number(opts.windowId) : undefined;
        if (!targetWinId && (opts.appName || opts.title || opts.windowId)) {
          const listRes = await tryCuaClient.callTool(
            'list_windows',
            opts.appName ? { app: opts.appName } : {},
            { timeoutMs: 4000 },
          );
          const rawWins = listRes.ok && Array.isArray(listRes.structured?.windows)
            ? (listRes.structured.windows as Array<Record<string, unknown>>)
            : [];
          const needleTitle = opts.title?.toLowerCase() ?? '';
          const needleApp = opts.appName?.toLowerCase() ?? '';
          const matched = rawWins.find((w) => {
            if (opts.windowId && String(w.window_id ?? '') === opts.windowId) return true;
            const wt = String(w.title ?? '').toLowerCase();
            const wa = String(w.app_name ?? '').toLowerCase();
            if (needleApp && !wa.includes(needleApp)) return false;
            if (needleTitle && !wt.includes(needleTitle)) return false;
            return Boolean(needleApp || needleTitle);
          });
          if (matched) {
            if (typeof matched.pid === 'number') targetPid = matched.pid;
            if (typeof matched.window_id === 'number') targetWinId = matched.window_id;
          }
        }
        if (targetWinId !== undefined || targetPid !== undefined) {
          const focusRes = await tryCuaClient.callTool(
            'bring_to_front',
            {
              ...(targetPid !== undefined ? { pid: targetPid } : {}),
              ...(targetWinId !== undefined ? { window_id: targetWinId } : {}),
            },
            { timeoutMs: 4000 },
          );
          if (focusRes.ok) return true;
        }
      } catch {
        // fallback below
      }
    }

    if (platform === 'darwin') {
      const dResp = await callMacDaemon(
        'focus-window',
        {
          'window-id': opts.windowId,
          'app-name': opts.appName,
          title: opts.title,
        },
        4000,
      );
      if (dResp && typeof dResp.focused === 'boolean' && dResp.focused) {
        return true;
      }
      await runner(
        'osascript',
        ['-e', 'on run argv\n  tell application (item 1 of argv) to activate\nend run', '--', target],
        { timeoutMs: 4000, env },
      );
      return true;
    }

    if (platform === 'win32') {
      if (winWorker) {
        try {
          const numericHandle = opts.windowId && /^\d+$/.test(opts.windowId.trim()) ? Number(opts.windowId.trim()) : 0;
          const wResp = await winWorker.call({ cmd: 'focusWindow', needle: target, hwnd: numericHandle }, 4000);
          if (wResp.ok === true && typeof wResp.focused === 'boolean') return wResp.focused;
        } catch {
          // fallback below
        }
      }
      const targetB64 = encodeUtf8Base64(target);
      const numericHandle = opts.windowId && /^\d+$/.test(opts.windowId.trim()) ? opts.windowId.trim() : '0';
      const ps = [
        'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);\' -Name RokBotFocus -Namespace RokBot -ErrorAction SilentlyContinue;',
        `$needle = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${targetB64}'));`,
        `$hwnd = [IntPtr]::new([long]${numericHandle});`,
        'if ($hwnd -ne [IntPtr]::Zero) { [RokBot.RokBotFocus]::ShowWindow($hwnd, 9) | Out-Null; [RokBot.RokBotFocus]::SetForegroundWindow($hwnd) | Out-Null; "OK" } else {',
        '  $p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.ProcessName -like "*$needle*" -or $_.MainWindowTitle -like "*$needle*") } | Select-Object -First 1;',
        '  if ($p) { [RokBot.RokBotFocus]::ShowWindow($p.MainWindowHandle, 9) | Out-Null; [RokBot.RokBotFocus]::SetForegroundWindow($p.MainWindowHandle) | Out-Null; "OK" } else { "MISS" }',
        '}',
      ].join(' ');
      const { stdout } = await runPs(ps, 4000, caps.powershellBin || 'powershell');
      return stdout.trim() === 'OK';
    }

    if (platform === 'linux') {
      if (caps.hasWmctrl) {
        if (opts.windowId && /^0x[0-9a-f]+$/i.test(opts.windowId.trim())) {
          await runner('wmctrl', ['-ia', opts.windowId.trim()], { timeoutMs: 3000, env });
          return true;
        }
        await runner('wmctrl', ['-a', opts.title?.trim() || opts.appName?.trim() || opts.windowId!.trim()], {
          timeoutMs: 3000,
          env,
        });
        return true;
      }
      if (caps.hasXdotool && opts.windowId) {
        await runner('xdotool', ['windowactivate', opts.windowId.trim()], { timeoutMs: 3000, env });
        return true;
      }
    }

    throw new Error('Focusing windows is not supported on this Host');
  };

  const launchApp = async (opts: {
    appName?: string;
    path?: string;
    args?: string[];
  }): Promise<{ launched: boolean; appName: string }> => {
    const target = (opts.path?.trim() || opts.appName?.trim() || '').trim();
    if (!target) throw new Error('launchApp requires appName or path');
    const launchArgs = Array.isArray(opts.args) ? opts.args.map(String) : [];

    if (tryCuaClient) {
      try {
        const res = await tryCuaClient.callTool(
          'launch_app',
          {
            name: target,
            ...(launchArgs.length > 0 ? { additional_arguments: launchArgs } : {}),
          },
          { timeoutMs: 8000 },
        );
        if (res.ok) return { launched: true, appName: target };
      } catch {
        // fallback below
      }
    }

    if (platform === 'darwin') {
      const openArgs = opts.path?.trim()
        ? [target, ...(launchArgs.length > 0 ? ['--args', ...launchArgs] : [])]
        : ['-a', target, ...(launchArgs.length > 0 ? ['--args', ...launchArgs] : [])];
      await runner('open', openArgs, { timeoutMs: 5000, env });
      return { launched: true, appName: target };
    }

    if (platform === 'win32') {
      const caps = getCapabilities(true);
      const targetB64 = encodeUtf8Base64(target);
      const argsJsonB64 = encodeUtf8Base64(JSON.stringify(launchArgs));
      const ps = [
        `$fp = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${targetB64}'));`,
        `$al = @(ConvertFrom-Json ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${argsJsonB64}'))));`,
        'if ($al.Count -gt 0) { Start-Process -FilePath $fp -ArgumentList $al } else { Start-Process -FilePath $fp }',
      ].join(' ');
      await runPs(ps, 6000, caps.powershellBin || 'powershell');
      return { launched: true, appName: target };
    }

    if (platform === 'linux') {
      const child = spawn(target, launchArgs, {
        env,
        stdio: 'ignore',
        detached: true,
      });
      child.unref();
      return { launched: true, appName: target };
    }

    throw new Error(`launchApp not supported on platform: ${platform}`);
  };

  const getUiTree = async (opts: { maxDepth?: number; maxNodes?: number; pid?: number } = {}): Promise<{
    appName: string;
    windowTitle: string;
    nodes: HostUiNode[];
  }> => {
    const maxDepth = Math.min(8, Math.max(1, Math.round(Number(opts.maxDepth ?? 4))));
    const maxNodes = Math.min(500, Math.max(10, Math.round(Number(opts.maxNodes ?? 120))));
    const caps = getCapabilities(true);
    if (!caps.available) return { appName: '', windowTitle: '', nodes: [] };

    if (platform === 'darwin' && !isMocked && macDaemon) {
      const parsed = await callMacDaemon(
        'ui-tree',
        {
          'max-depth': maxDepth,
          'max-nodes': maxNodes,
          pid: typeof opts.pid === 'number' && Number.isFinite(opts.pid) ? Math.round(opts.pid) : undefined,
        },
        8_000,
      );
      if (parsed && Array.isArray(parsed.nodes)) {
        return {
          appName: String(parsed.appName ?? ''),
          windowTitle: String(parsed.windowTitle ?? ''),
          nodes: parsed.nodes as HostUiNode[],
        };
      }
    }

    if (platform === 'darwin') {
      try {
        const script = [
          'tell application "System Events"',
          'set p to first application process whose frontmost is true',
          'set aname to name of p',
          'set wname to ""',
          'try',
          '  set wname to name of front window of p',
          'end try',
          'set elems to every UI element of front window of p',
          'set out to aname & "\\n" & wname & "\\n"',
          'set cnt to 0',
          'repeat with el in elems',
          `  if cnt >= ${maxNodes} then exit repeat`,
          '  set r to ""',
          '  set t to ""',
          '  set d to ""',
          '  set px to 0',
          '  set py to 0',
          '  set sw to 0',
          '  set sh to 0',
          '  try',
          '    set r to role of el',
          '  end try',
          '  try',
          '    set t to title of el',
          '  end try',
          '  try',
          '    set d to description of el',
          '  end try',
          '  try',
          '    set {px, py} to position of el',
          '    set {sw, sh} to size of el',
          '  end try',
          '  set out to out & r & "\\t" & t & "\\t" & d & "\\t" & px & "\\t" & py & "\\t" & sw & "\\t" & sh & "\\n"',
          '  set cnt to cnt + 1',
          'end repeat',
          'return out',
          'end tell',
        ].join('\n');
        const { stdout } = await runner('osascript', ['-e', script], { timeoutMs: 5000, env });
        const lines = stdout.split(/\r?\n/);
        const appName = lines[0] ?? '';
        const windowTitle = lines[1] ?? '';
        const nodes: HostUiNode[] = lines
          .slice(2)
          .filter(Boolean)
          .map((l) => {
            const [role = 'AXUnknown', title = '', description = '', x = '0', y = '0', w = '0', h = '0'] = l.split('\t');
            return {
              role,
              ...(title ? { title } : {}),
              ...(description ? { description } : {}),
              ...(Number(w) > 0 && Number(h) > 0
                ? { x: Number(x) || 0, y: Number(y) || 0, width: Number(w) || 0, height: Number(h) || 0 }
                : {}),
            };
          });
        return { appName, windowTitle, nodes };
      } catch {
        return { appName: '', windowTitle: '', nodes: [] };
      }
    }

    if (platform === 'win32') {
      if (winWorker) {
        try {
          const wResp = await winWorker.call({ cmd: 'uiTree', maxDepth, maxNodes }, 8000);
          if (wResp.ok === true && Array.isArray(wResp.nodes)) {
            return {
              appName: String(wResp.appName ?? ''),
              windowTitle: String(wResp.windowTitle ?? ''),
              nodes: wResp.nodes as HostUiNode[],
            };
          }
        } catch {
          // fallback below
        }
      }
      try {
        const ps = [
          '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $OutputEncoding = [Console]::OutputEncoding;',
          WIN_DPI_PREAMBLE,
          'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes;',
          'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();\' -Name RokBotUiFg -Namespace RokBot -ErrorAction SilentlyContinue;',
          '$h = [RokBot.RokBotUiFg]::GetForegroundWindow();',
          'if ($h -eq [IntPtr]::Zero) { ConvertTo-Json -Compress @{ appName = ""; windowTitle = ""; nodes = @() } } else {',
          '  $root = [System.Windows.Automation.AutomationElement]::FromHandle($h);',
          '  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker;',
          '  $nodes = New-Object System.Collections.ArrayList;',
          '  $queue = New-Object System.Collections.Queue;',
          '  $queue.Enqueue(@{ el = $root; depth = 0 });',
          `  while ($queue.Count -gt 0 -and $nodes.Count -lt ${maxNodes}) {`,
          '    $item = $queue.Dequeue();',
          '    $el = $item.el; $d = $item.depth;',
          '    try {',
          '      $ct = $el.Current.ControlType.ProgrammaticName;',
          '      $nm = $el.Current.Name;',
          '      $br = $el.Current.BoundingRectangle;',
          '      if ($d -gt 0) {',
          '        [void]$nodes.Add(@{ role = $ct; title = $nm; x = [int]$br.X; y = [int]$br.Y; width = [int]$br.Width; height = [int]$br.Height });',
          '      }',
          `      if ($d -lt ${maxDepth}) {`,
          '        $child = $walker.GetFirstChild($el);',
          '        while ($child -ne $null -and $queue.Count -lt 1000) {',
          '          $queue.Enqueue(@{ el = $child; depth = $d + 1 });',
          '          $child = $walker.GetNextSibling($child);',
          '        }',
          '      }',
          '    } catch {}',
          '  }',
          '  ConvertTo-Json -Compress -Depth 4 @{ appName = ""; windowTitle = $root.Current.Name; nodes = @($nodes) }',
          '}',
        ].join(' ');
        const { stdout } = await runPs(ps, 8000, caps.powershellBin || 'powershell');
        return JSON.parse(stdout.trim()) as { appName: string; windowTitle: string; nodes: HostUiNode[] };
      } catch {
        return { appName: '', windowTitle: '', nodes: [] };
      }
    }

    const active = await getActiveWindow().catch(() => null);
    return {
      appName: active?.appName ?? '',
      windowTitle: active?.title ?? '',
      nodes: [],
    };
  };

  const executeInput = async (
    action: HostOsAction,
    opts?: { allowDangerous?: boolean },
  ): Promise<{ method?: string }> => {
    const caps = getCapabilities(true);
    if (!caps.available) {
      throw new Error('Host GUI is unavailable on this machine (headless/disabled)');
    }
    if (action.type === 'hotkey') {
      assertSafeHotkey(action.keys, opts?.allowDangerous === true);
    }

    if (platform === 'darwin') {
      if (macDaemon) {
        let daemonCmd = '';
        let daemonFlags: Record<string, string | number | boolean | undefined> = {};
        if (action.type === 'mouseMove') {
          daemonCmd = 'mouse-move';
          daemonFlags = { x: Math.round(action.x), y: Math.round(action.y) };
        } else if (action.type === 'mouseClick') {
          daemonCmd = 'mouse-click';
          daemonFlags = {
            x: Math.round(action.x),
            y: Math.round(action.y),
            button: action.button,
            count: action.clickCount,
          };
        } else if (action.type === 'mouseDrag') {
          daemonCmd = 'mouse-drag';
          daemonFlags = {
            'from-x': Math.round(action.fromX),
            'from-y': Math.round(action.fromY),
            'to-x': Math.round(action.toX),
            'to-y': Math.round(action.toY),
            button: action.button,
            'duration-ms': Math.min(5000, Math.max(0, Math.round(action.durationMs))),
          };
        } else if (action.type === 'mouseScroll') {
          daemonCmd = 'mouse-scroll';
          daemonFlags = {
            x: Math.round(action.x),
            y: Math.round(action.y),
            'delta-x': Math.round(action.deltaX),
            'delta-y': Math.round(action.deltaY),
          };
        } else if (action.type === 'typeText') {
          daemonCmd = 'type-text';
          daemonFlags = {
            'text-b64': encodeUtf8Base64(action.text),
            'delay-ms': Math.min(200, Math.max(0, Math.round(action.delayMs))),
          };
        } else if (action.type === 'hotkey') {
          daemonCmd = 'hotkey';
          daemonFlags = { keys: action.keys.join(',') };
        }
        if (daemonCmd) {
          const timeoutMs =
            action.type === 'mouseDrag'
              ? clampTimeout(DEFAULT_HOST_OS_TIMEOUT_MS + action.durationMs)
              : action.type === 'typeText'
                ? clampTimeout(DEFAULT_HOST_OS_TIMEOUT_MS + action.text.length * Math.min(200, action.delayMs))
                : DEFAULT_HOST_OS_TIMEOUT_MS;
          const dResp = await callMacDaemon(daemonCmd, daemonFlags, timeoutMs);
          if (dResp) {
            return {
              method: typeof dResp.method === 'string' ? dResp.method : 'macos-daemon',
            };
          }
        }
      }
      const spec = buildMacOsascriptCommand(action);
      await runner(spec.file, spec.args, { timeoutMs: spec.timeoutMs, env });
      return { method: 'macos-cgevent' };
    }

    if (platform === 'win32') {
      if (winWorker) {
        try {
          let payload: Record<string, unknown> | null = null;
          if (action.type === 'mouseMove') {
            payload = { cmd: 'mouseMove', x: assertCoordinate(action.x, 'x'), y: assertCoordinate(action.y, 'y') };
          } else if (action.type === 'mouseClick') {
            payload = {
              cmd: 'mouseClick',
              x: assertCoordinate(action.x, 'x'),
              y: assertCoordinate(action.y, 'y'),
              button: assertButton(action.button),
              count: action.clickCount >= 3 ? 3 : action.clickCount === 2 ? 2 : 1,
            };
          } else if (action.type === 'mouseDrag') {
            payload = {
              cmd: 'mouseDrag',
              fromX: assertCoordinate(action.fromX, 'x'),
              fromY: assertCoordinate(action.fromY, 'y'),
              toX: assertCoordinate(action.toX, 'x'),
              toY: assertCoordinate(action.toY, 'y'),
              button: action.button === 'right' ? 'right' : 'left',
              durationMs: Math.min(5000, Math.max(0, Math.round(action.durationMs))),
            };
          } else if (action.type === 'mouseScroll') {
            payload = {
              cmd: 'mouseScroll',
              x: assertCoordinate(action.x, 'x'),
              y: assertCoordinate(action.y, 'y'),
              deltaX: Math.max(-5000, Math.min(5000, Math.round(action.deltaX))),
              deltaY: Math.max(-5000, Math.min(5000, Math.round(action.deltaY))),
            };
          } else if (action.type === 'typeText') {
            if (!action.text) throw new Error('typeText requires non-empty text');
            payload = {
              cmd: 'typeText',
              textB64: encodeUtf8Base64(action.text),
              delayMs: Math.min(200, Math.max(0, Math.round(action.delayMs))),
            };
          } else if (action.type === 'hotkey') {
            payload = { cmd: 'hotkey', vks: action.keys.map((k) => resolveWindowsVkCode(k)) };
          }
          if (payload) {
            const wResp = await winWorker.call(payload, DEFAULT_HOST_OS_TIMEOUT_MS);
            if (wResp.ok === true) return { method: 'win32-worker' };
          }
        } catch {
          // fallback to one-shot powershell below
        }
      }
      const spec = buildWindowsPowerShellCommand(action, caps.powershellBin || 'powershell');
      await runner(spec.file, spec.args, { timeoutMs: spec.timeoutMs, env });
      return { method: 'win32-sendinput' };
    }

    if (platform === 'linux') {
      if (caps.backend === 'x11' && caps.hasXdotool) {
        if (action.type === 'typeText' && /[^\x00-\x7f]/.test(action.text)) {
          const prev = await clipboardGet().catch(() => ({ text: '' }));
          await clipboardSet(action.text);
          try {
            const pasteSpec = buildLinuxXdotoolCommand({ type: 'hotkey', keys: ['ctrl', 'v'] });
            await runner(pasteSpec.file, pasteSpec.args, { timeoutMs: pasteSpec.timeoutMs, env });
          } finally {
            if (prev.text) {
              const delayMs = options.clipboardPasteRestoreDelayMs ?? 150;
              if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
              await clipboardSet(prev.text).catch(() => undefined);
            }
          }
          return { method: 'clipboard-paste' };
        }
        const spec = buildLinuxXdotoolCommand(action);
        await runner(spec.file, spec.args, { timeoutMs: spec.timeoutMs, env });
        return { method: 'xdotool' };
      }

      if (caps.backend === 'wayland' && (caps.hasYdotool || caps.hasWtype)) {
        if (action.type === 'typeText' && /[^\x00-\x7f]/.test(action.text) && !caps.hasWtype && caps.hasWlClipboard) {
          const prev = await clipboardGet().catch(() => ({ text: '' }));
          await clipboardSet(action.text);
          try {
            const cmds = buildLinuxWaylandCommand({ type: 'hotkey', keys: ['ctrl', 'v'] }, caps);
            for (const cmd of cmds) {
              await runner(cmd.file, cmd.args, { timeoutMs: cmd.timeoutMs, env });
            }
          } finally {
            if (prev.text) {
              const delayMs = options.clipboardPasteRestoreDelayMs ?? 150;
              if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
              await clipboardSet(prev.text).catch(() => undefined);
            }
          }
          return { method: 'clipboard-paste' };
        }
        const cmds = buildLinuxWaylandCommand(action, caps);
        for (const cmd of cmds) {
          await runner(cmd.file, cmd.args, { timeoutMs: cmd.timeoutMs, env });
        }
        return { method: caps.hasWtype && (action.type === 'typeText' || action.type === 'hotkey') ? 'wtype' : 'ydotool' };
      }

      if (caps.hasXdotool && env.DISPLAY) {
        const spec = buildLinuxXdotoolCommand(action);
        await runner(spec.file, spec.args, { timeoutMs: spec.timeoutMs, env });
        return { method: 'xdotool' };
      }

      throw new Error(`No supported Linux input tool found for ${caps.backend} (install xdotool, ydotool, or wtype)`);
    }

    throw new Error(`Host GUI input not supported on platform: ${platform}`);
  };

  const openUrl = async (rawUrl: string): Promise<{ ok: boolean; url: string }> => {
    let parsed: URL;
    try {
      parsed = new URL(String(rawUrl).trim());
    } catch {
      throw new Error(`Invalid URL: ${rawUrl}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('openUrl requires an http:// or https:// URL');
    }
    const safeUrl = parsed.toString();
    const caps = getCapabilities(true);

    if (platform === 'darwin') {
      await runner('open', [safeUrl], { timeoutMs: 4000, env });
      return { ok: true, url: safeUrl };
    }
    if (platform === 'win32') {
      const b64 = encodeUtf8Base64(safeUrl);
      await runPs(
        `$u = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); Start-Process $u`,
        5000,
        caps.powershellBin || 'powershell',
      );
      return { ok: true, url: safeUrl };
    }
    if (platform === 'linux') {
      if (caps.hasXdgOpen) {
        const child = spawn('xdg-open', [safeUrl], { env, stdio: 'ignore', detached: true });
        child.unref();
        return { ok: true, url: safeUrl };
      }
      const fallback = ['chromium', 'chromium-browser', 'google-chrome', 'firefox'].find((b) => commandExists(b));
      if (fallback) {
        const child = spawn(fallback, [safeUrl], { env, stdio: 'ignore', detached: true });
        child.unref();
        return { ok: true, url: safeUrl };
      }
      throw new Error('No URL opener available on Linux (install xdg-open or a browser)');
    }
    throw new Error(`openUrl not supported on platform: ${platform}`);
  };

  const axPress = async (opts: {
    pid?: number;
    role?: string;
    title?: string;
    x?: number;
    y?: number;
  }): Promise<{
    ok: boolean;
    pressed?: boolean;
    fallbackRequired?: boolean;
    detail?: string;
    role?: string;
    title?: string;
  }> => {
    if (platform === 'darwin' && !isMocked && macDaemon) {
      try {
        const parsed = await macDaemon.call(
          'ax-press',
          {
            pid: typeof opts.pid === 'number' && Number.isFinite(opts.pid) ? Math.round(opts.pid) : undefined,
            role: typeof opts.role === 'string' && opts.role.trim() ? opts.role.trim() : undefined,
            title: typeof opts.title === 'string' && opts.title.trim() ? opts.title.trim() : undefined,
            x: typeof opts.x === 'number' && Number.isFinite(opts.x) ? Math.round(opts.x) : undefined,
            y: typeof opts.y === 'number' && Number.isFinite(opts.y) ? Math.round(opts.y) : undefined,
          },
          6_000,
        );
        if (parsed?.ok) {
          return {
            ok: true,
            pressed: Boolean(parsed.pressed ?? true),
            role: typeof parsed.role === 'string' ? parsed.role : undefined,
            title: typeof parsed.title === 'string' ? parsed.title : undefined,
          };
        }
        return {
          ok: false,
          fallbackRequired: parsed?.fallbackRequired !== false,
          detail: typeof parsed?.reason === 'string' ? parsed.reason : 'AXPress element not found',
        };
      } catch (err) {
        return {
          ok: false,
          fallbackRequired: true,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    }
    return {
      ok: false,
      fallbackRequired: true,
      detail: 'Native AXPress helper is unavailable on this platform',
    };
  };

  const cropAndScaleImage = async (
    bytes: Buffer,
    mimeType: string,
    crop: { x: number; y: number; width: number; height: number },
    sourceLogical: { width: number; height: number },
    opts: { targetWidth?: number; format?: 'png' | 'jpeg'; quality?: number } = {},
  ): Promise<{ bytes: Buffer; contentType: string; width: number; height: number; cropApplied: boolean }> => {
    const outFormat: 'png' | 'jpeg' = opts.format === 'jpeg' ? 'jpeg' : 'png';
    const quality =
      typeof opts.quality === 'number' && Number.isFinite(opts.quality)
        ? Math.min(100, Math.max(10, Math.round(opts.quality)))
        : 85;
    const rawDims = readImageDimensions(bytes);
    const srcW = rawDims?.width ?? sourceLogical.width;
    const srcH = rawDims?.height ?? sourceLogical.height;
    const scaleX = srcW / Math.max(1, sourceLogical.width);
    const scaleY = srcH / Math.max(1, sourceLogical.height);
    const cx = Math.max(0, Math.min(srcW - 1, Math.round(crop.x * scaleX)));
    const cy = Math.max(0, Math.min(srcH - 1, Math.round(crop.y * scaleY)));
    const cw = Math.max(1, Math.min(srcW - cx, Math.round(crop.width * scaleX)));
    const ch = Math.max(1, Math.min(srcH - cy, Math.round(crop.height * scaleY)));
    const targetW = Math.max(1, Math.min(2560, Math.round(opts.targetWidth ?? Math.max(cw, 1024))));
    const targetH = Math.max(1, Math.round((ch / Math.max(1, cw)) * targetW));
    const caps = getCapabilities(true);
    const ext = outFormat === 'jpeg' ? 'jpg' : 'png';
    const tmpIn = path.join(os.tmpdir(), `rokbot-zoom-in-${uuid()}.${mimeType.includes('jpeg') ? 'jpg' : 'png'}`);
    const tmpOut = path.join(os.tmpdir(), `rokbot-zoom-out-${uuid()}.${ext}`);

    if (platform === 'darwin' && caps.hasSips) {
      try {
        await fs.promises.writeFile(tmpIn, bytes);
        const sipsArgs = [
          '--cropOffset',
          String(cy),
          String(cx),
          '-c',
          String(ch),
          String(cw),
          '--resampleWidth',
          String(targetW),
          '-s',
          'format',
          outFormat === 'jpeg' ? 'jpeg' : 'png',
          ...(outFormat === 'jpeg' ? ['-s', 'formatOptions', String(quality)] : []),
          tmpIn,
          '--out',
          tmpOut,
        ];
        await runner('sips', sipsArgs, { timeoutMs: 8000, env });
        const outBytes = await readFileAsync(tmpOut);
        const outDims = readImageDimensions(outBytes);
        return {
          bytes: outBytes,
          contentType: outFormat === 'jpeg' ? 'image/jpeg' : 'image/png',
          width: outDims?.width ?? targetW,
          height: outDims?.height ?? targetH,
          cropApplied: true,
        };
      } catch {
        // fallback below
      } finally {
        rmFile(tmpIn);
        rmFile(tmpOut);
      }
    }

    if (platform === 'win32' && caps.hasPowerShell) {
      try {
        await fs.promises.writeFile(tmpIn, bytes);
        const safeIn = tmpIn.replace(/'/g, "''");
        const safeOut = tmpOut.replace(/'/g, "''");
        const ps = [
          'Add-Type -AssemblyName System.Drawing;',
          `$src = [System.Drawing.Bitmap]::FromFile('${safeIn}');`,
          `$rect = New-Object System.Drawing.Rectangle(${cx}, ${cy}, ${cw}, ${ch});`,
          '$cropped = $src.Clone($rect, $src.PixelFormat);',
          `$dst = New-Object System.Drawing.Bitmap(${targetW}, ${targetH});`,
          '$g = [System.Drawing.Graphics]::FromImage($dst);',
          '$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic;',
          `$g.DrawImage($cropped, 0, 0, ${targetW}, ${targetH});`,
          '$g.Dispose(); $cropped.Dispose(); $src.Dispose();',
          `$dst.Save('${safeOut}', [System.Drawing.Imaging.ImageFormat]::${outFormat === 'jpeg' ? 'Jpeg' : 'Png'});`,
          '$dst.Dispose();',
        ].join(' ');
        await runPs(ps, 8000, caps.powershellBin || 'powershell');
        const outBytes = await readFileAsync(tmpOut);
        const outDims = readImageDimensions(outBytes);
        return {
          bytes: outBytes,
          contentType: outFormat === 'jpeg' ? 'image/jpeg' : 'image/png',
          width: outDims?.width ?? targetW,
          height: outDims?.height ?? targetH,
          cropApplied: true,
        };
      } catch {
        // fallback below
      } finally {
        rmFile(tmpIn);
        rmFile(tmpOut);
      }
    }

    return {
      bytes,
      contentType: mimeType,
      width: srcW,
      height: srcH,
      cropApplied: false,
    };
  };

  return {
    platform,
    hasTryCuaDriver: Boolean(tryCuaClient),
    getCapabilities,
    ...(tryCuaClient
      ? {
          callTryCuaDriver: (tool, args, opts) => tryCuaClient.callTool(tool, args, opts),
          dispose: () => {
            tryCuaClient.dispose();
            macDaemon?.dispose();
            winWorker?.dispose();
          },
        }
      : macDaemon || winWorker
        ? {
            dispose: () => {
              macDaemon?.dispose();
              winWorker?.dispose();
            },
          }
        : {}),
    getDisplays,
    getPermissions,
    screenshot,
    listWindows,
    getActiveWindow,
    focusWindow,
    launchApp,
    getUiTree,
    axPress,
    cropAndScaleImage,
    executeInput,
    openUrl,
    clipboardGet,
    clipboardSet,
  };
}
