import { encodeUtf8Base64 } from './commands.js';
import { assertButton, assertCoordinate, clampTimeout, DEFAULT_HOST_OS_TIMEOUT_MS } from './safety.js';
import type { HostOsAction, OsCommandSpec } from './types.js';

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

export function resolveMacKeyCode(key: string): number {
  const norm = key.trim().toLowerCase();
  if (!norm) throw new Error('Empty key name');
  const mapped = MAC_KEYCODE_MAP[norm];
  if (mapped !== undefined) return mapped;
  throw new Error(`Unsupported macOS key name: ${key}`);
}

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
