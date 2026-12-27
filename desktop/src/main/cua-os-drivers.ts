import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { DesktopPlatform } from '../shared/desktop-bridge.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_CUA_OS_TIMEOUT_MS = 8000;
export const MAX_CUA_OS_TIMEOUT_MS = 15_000;
export const MIN_COORD = -32_768;
export const MAX_COORD = 32_768;

export interface OsCommandSpec {
  file: string;
  args: string[];
  timeoutMs: number;
}

export type OsExecRunner = (
  file: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

export async function defaultOsExecRunner(
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  const bounded = clampTimeout(timeoutMs);
  const { stdout, stderr } = await execFileAsync(file, args, {
    timeout: bounded,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
}

export function clampTimeout(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs)) return DEFAULT_CUA_OS_TIMEOUT_MS;
  return Math.min(MAX_CUA_OS_TIMEOUT_MS, Math.max(1000, Math.round(timeoutMs)));
}

export function assertCoordinate(value: number, axis: 'x' | 'y'): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid ${axis} coordinate: ${String(value)}`);
  }
  const rounded = Math.round(value);
  if (rounded < MIN_COORD || rounded > MAX_COORD) {
    throw new Error(`Coordinate ${axis}=${rounded} out of safe bounds [${MIN_COORD}, ${MAX_COORD}]`);
  }
  return rounded;
}

export function assertButton(button: string): 'left' | 'right' | 'middle' {
  if (button === 'left' || button === 'right' || button === 'middle') return button;
  throw new Error(`Unsupported mouse button: ${String(button)}`);
}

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
  shift: 0x10, ctrl: 0x11, control: 0x11, alt: 0x12, option: 0x12,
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

function encodeUtf8Base64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export type CuaOsAction =
  | { type: 'mouseMove'; x: number; y: number }
  | { type: 'mouseClick'; x: number; y: number; button: 'left' | 'right' | 'middle'; clickCount: 1 | 2 | 3 }
  | { type: 'mouseDrag'; fromX: number; fromY: number; toX: number; toY: number; button: 'left' | 'right'; durationMs: number }
  | { type: 'mouseScroll'; x: number; y: number; deltaX: number; deltaY: number }
  | { type: 'typeText'; text: string; delayMs: number }
  | { type: 'hotkey'; keys: string[] };

/**
 * Builds a cleanroom macOS JXA CoreGraphics `CGEventPost` script with safe data encoding.
 */
export function buildMacCgEventScript(action: CuaOsAction): string {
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
        if (m === 'cmd' || m === 'command' || m === 'meta' || m === 'super') {
          modFlags.push('$.kCGEventFlagMaskCommand');
        } else if (m === 'ctrl' || m === 'control') {
          modFlags.push('$.kCGEventFlagMaskControl');
        } else if (m === 'alt' || m === 'option') {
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

export function buildMacOsascriptCommand(action: CuaOsAction): OsCommandSpec {
  const script = buildMacCgEventScript(action);
  const timeoutMs =
    action.type === 'mouseDrag'
      ? clampTimeout(DEFAULT_CUA_OS_TIMEOUT_MS + action.durationMs)
      : action.type === 'typeText'
        ? clampTimeout(DEFAULT_CUA_OS_TIMEOUT_MS + action.text.length * Math.min(200, action.delayMs))
        : DEFAULT_CUA_OS_TIMEOUT_MS;
  return {
    file: 'osascript',
    args: ['-l', 'JavaScript', '-e', script],
    timeoutMs,
  };
}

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

  static void NormCoords(int x, int y, out int nx, out int ny) {
    int vx = GetSystemMetrics(76);
    int vy = GetSystemMetrics(77);
    int vw = Math.Max(1, GetSystemMetrics(78));
    int vh = Math.Max(1, GetSystemMetrics(79));
    nx = (int)Math.Round((double)(x - vx) * 65535.0 / Math.Max(1, vw - 1));
    ny = (int)Math.Round((double)(y - vy) * 65535.0 / Math.Max(1, vh - 1));
  }

  public static void Move(int x, int y) {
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
    foreach (char c in text) {
      var inp = new INPUT[] {
        new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wScan = (ushort)c, dwFlags = KEYEVENTF_UNICODE } } },
        new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wScan = (ushort)c, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP } } }
      };
      SendInput(2, inp, Marshal.SizeOf(typeof(INPUT)));
      if (delayMs > 0) System.Threading.Thread.Sleep(delayMs);
    }
  }

  public static void Hotkey(ushort[] vks) {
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

export function buildWindowsSendInputScript(action: CuaOsAction): string {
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

export function buildWindowsPowerShellCommand(action: CuaOsAction): OsCommandSpec {
  const script = buildWindowsSendInputScript(action);
  const encoded = encodePowerShellCommand(script);
  const timeoutMs =
    action.type === 'mouseDrag'
      ? clampTimeout(DEFAULT_CUA_OS_TIMEOUT_MS + action.durationMs)
      : action.type === 'typeText'
        ? clampTimeout(DEFAULT_CUA_OS_TIMEOUT_MS + action.text.length * Math.min(200, action.delayMs))
        : DEFAULT_CUA_OS_TIMEOUT_MS;
  return {
    file: 'powershell',
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    timeoutMs,
  };
}

export function buildLinuxXdotoolCommand(action: CuaOsAction): OsCommandSpec {
  switch (action.type) {
    case 'mouseMove': {
      const x = assertCoordinate(action.x, 'x');
      const y = assertCoordinate(action.y, 'y');
      return { file: 'xdotool', args: ['mousemove', String(x), String(y)], timeoutMs: DEFAULT_CUA_OS_TIMEOUT_MS };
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
        timeoutMs: DEFAULT_CUA_OS_TIMEOUT_MS,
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
        timeoutMs: clampTimeout(DEFAULT_CUA_OS_TIMEOUT_MS + action.durationMs),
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
      return {
        file: 'xdotool',
        args,
        timeoutMs: DEFAULT_CUA_OS_TIMEOUT_MS,
      };
    }
    case 'typeText': {
      if (!action.text) throw new Error('typeText requires non-empty text');
      const delayMs = Math.min(200, Math.max(0, Math.round(action.delayMs)));
      return {
        file: 'xdotool',
        args: ['type', '--clearmodifiers', '--delay', String(delayMs), '--', action.text],
        timeoutMs: clampTimeout(DEFAULT_CUA_OS_TIMEOUT_MS + action.text.length * delayMs),
      };
    }
    case 'hotkey': {
      if (!Array.isArray(action.keys) || action.keys.length === 0) {
        throw new Error('hotkey requires non-empty keys');
      }
      const sanitized = action.keys.map((k) => {
        const clean = k.trim();
        if (!clean || /[\s\r\n]/.test(clean)) {
          throw new Error(`Invalid hotkey token: ${k}`);
        }
        return clean;
      });
      return {
        file: 'xdotool',
        args: ['key', '--clearmodifiers', sanitized.join('+')],
        timeoutMs: DEFAULT_CUA_OS_TIMEOUT_MS,
      };
    }
  }
}

export function buildOsInputCommand(platform: DesktopPlatform, action: CuaOsAction): OsCommandSpec {
  if (platform === 'darwin') return buildMacOsascriptCommand(action);
  if (platform === 'win32') return buildWindowsPowerShellCommand(action);
  return buildLinuxXdotoolCommand(action);
}

export interface OsInputDriver {
  execute(action: CuaOsAction): Promise<void>;
}

export function createOsInputDriver(
  platform: DesktopPlatform,
  runner: OsExecRunner = defaultOsExecRunner,
): OsInputDriver {
  return {
    async execute(action: CuaOsAction): Promise<void> {
      const spec = buildOsInputCommand(platform, action);
      await runner(spec.file, spec.args, spec.timeoutMs);
    },
  };
}
