import { encodeUtf8Base64 } from './commands.js';
import { assertButton, assertCoordinate, clampTimeout, DEFAULT_HOST_OS_TIMEOUT_MS } from './safety.js';
import type { HostOsAction, OsCommandSpec } from './types.js';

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

export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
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
