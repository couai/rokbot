import { assertButton, assertCoordinate, clampTimeout, DEFAULT_HOST_OS_TIMEOUT_MS } from './safety.js';
import type { HostGuiCapability, HostOsAction, OsCommandSpec } from './types.js';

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
