/**
 * Encode a printable BMP Unicode code point (U+0100..U+FFFF, excluding UTF-16 surrogates)
 * as a standard X11 Unicode keysym (`0x01000000 | cp`). Returns null for ASCII/Latin-1 or astral (> 0xFFFF).
 */
export function encodeX11UnicodeKeysym(cp: number): number | null {
  if (!Number.isInteger(cp) || cp < 0x100 || cp > 0xffff) return null;
  if (cp >= 0xd800 && cp <= 0xdfff) return null;
  return 0x01000000 | cp;
}

/**
 * Return true if the string requires clipboard-write + Ctrl+V fallback
 * (astral code points > 0xFFFF such as emoji, or multi-codepoint emoji clusters).
 */
export function requiresClipboardFallback(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp > 0xffff || cp === 0x200d || cp === 0xfe0f || cp === 0x20e3) {
      return true;
    }
  }
  return false;
}

export const KEYBOARD_JS: string = `
  function focusCanvas() {
    if (getViewOnly()) return false;
    var canvas = getCanvas();
    if (!canvas) return false;
    try {
      canvas.focus({ preventScroll: true });
    } catch (_e) {
      try { canvas.focus(); } catch (_e2) {}
    }
    return true;
  }

  function syncControls() {
    var vo = getViewOnlyInput();
    var connected = isConnected();
    if (desiredViewOnly !== null && vo) {
      if (vo.checked !== desiredViewOnly || (connected && lastAppliedConnectedViewOnly !== desiredViewOnly)) {
        vo.checked = desiredViewOnly;
        vo.dispatchEvent(new Event('change', { bubbles: true }));
      }
      if (connected) {
        lastAppliedConnectedViewOnly = desiredViewOnly;
      }
      controlsSyncedOnce = true;
    } else if (desiredViewOnly === null && vo) {
      controlsSyncedOnce = true;
    }
    var rs = getResizeSelect();
    if (rs && rs.value !== desiredResizeMode) {
      rs.value = desiredResizeMode;
      rs.dispatchEvent(new Event('change', { bubbles: true }));
    }
    applyFitAttr(desiredResizeMode);
    applyViewportTransform();
    ensureVisibleCanvasCursor(getCanvas());
  }

  var KEYSYM_MAP = {
    0xff1b: { key: 'Escape', code: 'Escape' },
    0xff09: { key: 'Tab', code: 'Tab' },
    0xff0d: { key: 'Enter', code: 'Enter' },
    0xff8d: { key: 'Enter', code: 'NumpadEnter' },
    0xff08: { key: 'Backspace', code: 'Backspace' },
    0xffff: { key: 'Delete', code: 'Delete' },
    0xff50: { key: 'Home', code: 'Home' },
    0xff57: { key: 'End', code: 'End' },
    0xff55: { key: 'PageUp', code: 'PageUp' },
    0xff56: { key: 'PageDown', code: 'PageDown' },
    0xff51: { key: 'ArrowLeft', code: 'ArrowLeft' },
    0xff52: { key: 'ArrowUp', code: 'ArrowUp' },
    0xff53: { key: 'ArrowRight', code: 'ArrowRight' },
    0xff54: { key: 'ArrowDown', code: 'ArrowDown' },
    0xffe1: { key: 'Shift', code: 'ShiftLeft' },
    0xffe2: { key: 'Shift', code: 'ShiftRight' },
    0xffe3: { key: 'Control', code: 'ControlLeft' },
    0xffe4: { key: 'Control', code: 'ControlRight' },
    0xffe9: { key: 'Alt', code: 'AltLeft' },
    0xffea: { key: 'Alt', code: 'AltRight' },
    0xffeb: { key: 'Meta', code: 'MetaLeft' },
    0xffec: { key: 'Meta', code: 'MetaRight' },
    0xffbe: { key: 'F1', code: 'F1' },
    0xffbf: { key: 'F2', code: 'F2' },
    0xffc0: { key: 'F3', code: 'F3' },
    0xffc1: { key: 'F4', code: 'F4' },
    0xffc2: { key: 'F5', code: 'F5' },
    0xffc3: { key: 'F6', code: 'F6' },
    0xffc4: { key: 'F7', code: 'F7' },
    0xffc5: { key: 'F8', code: 'F8' },
    0xffc6: { key: 'F9', code: 'F9' },
    0xffc7: { key: 'F10', code: 'F10' },
    0xffc8: { key: 'F11', code: 'F11' },
    0xffc9: { key: 'F12', code: 'F12' },
    0x0020: { key: ' ', code: 'Space' },
  };

  var X11_KEY_ALIASES = {
    Return: 'Enter',
    BackSpace: 'Backspace',
    Control_L: 'Control',
    Control_R: 'Control',
    Alt_L: 'Alt',
    Alt_R: 'Alt',
    Shift_L: 'Shift',
    Shift_R: 'Shift',
    Super_L: 'Meta',
    Super_R: 'Meta',
    Meta_L: 'Meta',
    Meta_R: 'Meta',
    Left: 'ArrowLeft',
    Up: 'ArrowUp',
    Right: 'ArrowRight',
    Down: 'ArrowDown',
    Prior: 'PageUp',
    Next: 'PageDown',
  };

  function encodeUnicodeKeysym(cp) {
    if (typeof cp !== 'number' || cp < 0x100 || cp > 0xffff) return null;
    if (cp >= 0xd800 && cp <= 0xdfff) return null;
    return 0x01000000 | cp;
  }

  function requiresClipboardFallbackText(text) {
    var chars = Array.from(text);
    for (var i = 0; i < chars.length; i++) {
      var ch = chars[i];
      var cp = ch.codePointAt(0) || 0;
      if (cp > 0xffff || cp === 0x200d || cp === 0xfe0f || cp === 0x20e3) {
        return true;
      }
    }
    return false;
  }

  function resolveKeyInfo(keyOrSym, explicitCode) {
    if (typeof keyOrSym === 'number') {
      if (KEYSYM_MAP[keyOrSym]) return KEYSYM_MAP[keyOrSym];
      if ((keyOrSym >= 0x0020 && keyOrSym <= 0x007e) || (keyOrSym >= 0x00a0 && keyOrSym <= 0x00ff)) {
        var ch = String.fromCharCode(keyOrSym);
        return { key: ch, code: resolveKeyCode(ch, explicitCode), keysym: keyOrSym };
      }
      if (keyOrSym >= 0x01000000 && keyOrSym <= 0x0110ffff) {
        var ucp = keyOrSym - 0x01000000;
        var uch = String.fromCodePoint(ucp);
        return { key: uch, code: explicitCode || '', keysym: keyOrSym };
      }
      return { key: '', code: explicitCode || '' };
    }
    var raw = typeof keyOrSym === 'string' ? keyOrSym : '';
    var normalized = X11_KEY_ALIASES[raw] || raw;
    return { key: normalized, code: resolveKeyCode(normalized, explicitCode) };
  }

  function resolveKeyCode(key, explicitCode) {
    if (explicitCode) return explicitCode;
    var map = {
      Escape: 'Escape',
      Tab: 'Tab',
      Enter: 'Enter',
      Backspace: 'Backspace',
      Delete: 'Delete',
      Space: 'Space',
      ' ': 'Space',
      ArrowUp: 'ArrowUp',
      ArrowDown: 'ArrowDown',
      ArrowLeft: 'ArrowLeft',
      ArrowRight: 'ArrowRight',
      Home: 'Home',
      End: 'End',
      PageUp: 'PageUp',
      PageDown: 'PageDown',
      Control: 'ControlLeft',
      Alt: 'AltLeft',
      Shift: 'ShiftLeft',
      Meta: 'MetaLeft',
      F1: 'F1', F2: 'F2', F3: 'F3', F4: 'F4',
      F5: 'F5', F6: 'F6', F7: 'F7', F8: 'F8',
      F9: 'F9', F10: 'F10', F11: 'F11', F12: 'F12',
    };
    if (map[key]) return map[key];
    if (typeof key === 'string' && key.length === 1) {
      var up = key.toUpperCase();
      if (up >= 'A' && up <= 'Z') return 'Key' + up;
      if (key >= '0' && key <= '9') return 'Digit' + key;
    }
    return '';
  }

  function dispatchKeyEvt(target, type, opts) {
    var evt = new KeyboardEvent(type, {
      key: opts.key,
      code: opts.code || '',
      ctrlKey: Boolean(opts.ctrlKey),
      altKey: Boolean(opts.altKey),
      shiftKey: Boolean(opts.shiftKey),
      metaKey: Boolean(opts.metaKey),
      bubbles: true,
      cancelable: true,
    });
    if (opts.keysym != null) {
      try { evt.keysym = opts.keysym; } catch (_e) {}
    }
    return target.dispatchEvent(evt);
  }

  function sendKeySym(keysymOrKey, downOrOpts) {
    var info = resolveKeyInfo(keysymOrKey);
    if (!info.key) return { ok: false };
    var target = getCanvas() || getKeyboardInput() || document;
    var modFlags = {
      ctrlKey: info.key === 'Control',
      altKey: info.key === 'Alt',
      shiftKey: info.key === 'Shift',
      metaKey: info.key === 'Meta',
    };
    if (downOrOpts === true) {
      dispatchKeyEvt(target, 'keydown', { key: info.key, code: info.code, keysym: info.keysym, ctrlKey: modFlags.ctrlKey, altKey: modFlags.altKey, shiftKey: modFlags.shiftKey, metaKey: modFlags.metaKey });
    } else if (downOrOpts === false) {
      dispatchKeyEvt(target, 'keyup', { key: info.key, code: info.code, keysym: info.keysym, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false });
    } else {
      dispatchKeyEvt(target, 'keydown', { key: info.key, code: info.code, keysym: info.keysym, ctrlKey: modFlags.ctrlKey, altKey: modFlags.altKey, shiftKey: modFlags.shiftKey, metaKey: modFlags.metaKey });
      dispatchKeyEvt(target, 'keyup', { key: info.key, code: info.code, keysym: info.keysym, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false });
    }
    emitState();
    return { ok: true, keysym: info.keysym };
  }

  function sendCombo(keysList, modifiers) {
    var target = getCanvas() || getKeyboardInput() || document;
    var list = Array.isArray(keysList) ? keysList : [];
    if (typeof keysList === 'string' && keysList.length > 0) {
      list = keysList.split('+').map(function (s) { return s.trim(); }).filter(Boolean);
    }
    var ctrl = Boolean(modifiers && modifiers.ctrl);
    var alt = Boolean(modifiers && modifiers.alt);
    var shift = Boolean(modifiers && modifiers.shift);
    var meta = Boolean(modifiers && modifiers.meta);

    var resolved = [];
    for (var i = 0; i < list.length; i++) {
      var info = resolveKeyInfo(list[i]);
      if (!info.key) continue;
      if (info.key === 'Control') ctrl = true;
      else if (info.key === 'Alt') alt = true;
      else if (info.key === 'Shift') shift = true;
      else if (info.key === 'Meta') meta = true;
      resolved.push(info);
    }

    // Prepend any modifier flags that were passed in modifiers object without being in list
    var hasCtrl = resolved.some(function (r) { return r.key === 'Control'; });
    var hasAlt = resolved.some(function (r) { return r.key === 'Alt'; });
    var hasShift = resolved.some(function (r) { return r.key === 'Shift'; });
    var hasMeta = resolved.some(function (r) { return r.key === 'Meta'; });
    var seq = [];
    if (ctrl && !hasCtrl) seq.push({ key: 'Control', code: 'ControlLeft' });
    if (alt && !hasAlt) seq.push({ key: 'Alt', code: 'AltLeft' });
    if (shift && !hasShift) seq.push({ key: 'Shift', code: 'ShiftLeft' });
    if (meta && !hasMeta) seq.push({ key: 'Meta', code: 'MetaLeft' });
    for (var k = 0; k < resolved.length; k++) seq.push(resolved[k]);

    if (seq.length === 0) return { ok: false };

    var activeCtrl = false, activeAlt = false, activeShift = false, activeMeta = false;
    for (var d = 0; d < seq.length; d++) {
      var item = seq[d];
      if (item.key === 'Control') activeCtrl = true;
      if (item.key === 'Alt') activeAlt = true;
      if (item.key === 'Shift') activeShift = true;
      if (item.key === 'Meta') activeMeta = true;
      dispatchKeyEvt(target, 'keydown', {
        key: item.key,
        code: item.code,
        ctrlKey: activeCtrl,
        altKey: activeAlt,
        shiftKey: activeShift,
        metaKey: activeMeta,
      });
    }
    for (var u = seq.length - 1; u >= 0; u--) {
      var rel = seq[u];
      if (rel.key === 'Control') activeCtrl = false;
      if (rel.key === 'Alt') activeAlt = false;
      if (rel.key === 'Shift') activeShift = false;
      if (rel.key === 'Meta') activeMeta = false;
      dispatchKeyEvt(target, 'keyup', {
        key: rel.key,
        code: rel.code,
        ctrlKey: activeCtrl,
        altKey: activeAlt,
        shiftKey: activeShift,
        metaKey: activeMeta,
      });
    }
    emitState();
    return { ok: true };
  }

  function sendKey(cmd) {
    if (Array.isArray(cmd.keys) && cmd.keys.length > 0) {
      return sendCombo(cmd.keys, { ctrl: cmd.ctrl, alt: cmd.alt, shift: cmd.shift, meta: cmd.meta });
    }
    if (Array.isArray(cmd.keysyms) && cmd.keysyms.length > 0) {
      return sendCombo(cmd.keysyms, { ctrl: cmd.ctrl, alt: cmd.alt, shift: cmd.shift, meta: cmd.meta });
    }
    var key = typeof cmd.key === 'string' ? (X11_KEY_ALIASES[cmd.key] || cmd.key) : '';
    if (!key) return { ok: false };
    var target = getCanvas() || getKeyboardInput() || document;
    var code = resolveKeyCode(key, cmd.code);
    var mods = [];
    if (cmd.ctrl && key !== 'Control') mods.push({ key: 'Control', code: 'ControlLeft' });
    if (cmd.alt && key !== 'Alt') mods.push({ key: 'Alt', code: 'AltLeft' });
    if (cmd.shift && key !== 'Shift') mods.push({ key: 'Shift', code: 'ShiftLeft' });
    if (cmd.meta && key !== 'Meta') mods.push({ key: 'Meta', code: 'MetaLeft' });

    for (var i = 0; i < mods.length; i++) {
      dispatchKeyEvt(target, 'keydown', {
        key: mods[i].key,
        code: mods[i].code,
        ctrlKey: cmd.ctrl,
        altKey: cmd.alt,
        shiftKey: cmd.shift,
        metaKey: cmd.meta,
      });
    }
    dispatchKeyEvt(target, 'keydown', {
      key: key,
      code: code,
      ctrlKey: cmd.ctrl,
      altKey: cmd.alt,
      shiftKey: cmd.shift,
      metaKey: cmd.meta,
    });
    dispatchKeyEvt(target, 'keyup', {
      key: key,
      code: code,
      ctrlKey: cmd.ctrl,
      altKey: cmd.alt,
      shiftKey: cmd.shift,
      metaKey: cmd.meta,
    });
    for (var j = mods.length - 1; j >= 0; j--) {
      dispatchKeyEvt(target, 'keyup', {
        key: mods[j].key,
        code: mods[j].code,
        ctrlKey: cmd.ctrl,
        altKey: cmd.alt,
        shiftKey: cmd.shift,
        metaKey: cmd.meta,
      });
    }
    emitState();
    return { ok: true };
  }`;

export const TEXT_AND_POINTER_JS: string = `
  function typeText(cmd) {
    var text = typeof cmd.text === 'string' ? cmd.text : String(cmd.text == null ? '' : cmd.text);
    if (!text) return { ok: true, length: 0 };
    var canvas = getCanvas();
    var kbi = getKeyboardInput();
    if (canvas && requiresClipboardFallbackText(text)) {
      var pasteRes = pasteText({ text: text, autoPaste: true });
      return { ok: pasteRes.ok, length: text.length, method: 'clipboard' };
    }
    var encodedKeysyms = [];
    if (canvas) {
      var chars = Array.from(text);
      for (var i = 0; i < chars.length; i++) {
        var ch = chars[i];
        if (ch === '\\n' || ch === '\\r') {
          dispatchKeyEvt(canvas, 'keydown', { key: 'Enter', code: 'Enter' });
          dispatchKeyEvt(canvas, 'keyup', { key: 'Enter', code: 'Enter' });
        } else if (ch === '\\t') {
          dispatchKeyEvt(canvas, 'keydown', { key: 'Tab', code: 'Tab' });
          dispatchKeyEvt(canvas, 'keyup', { key: 'Tab', code: 'Tab' });
        } else {
          var cp = ch.codePointAt(0) || 0;
          var uSym = encodeUnicodeKeysym(cp);
          if (uSym !== null) {
            encodedKeysyms.push(uSym);
            dispatchKeyEvt(canvas, 'keydown', { key: ch, code: '', keysym: uSym });
            dispatchKeyEvt(canvas, 'keyup', { key: ch, code: '', keysym: uSym });
          } else {
            dispatchKeyEvt(canvas, 'keydown', { key: ch, code: '' });
            dispatchKeyEvt(canvas, 'keyup', { key: ch, code: '' });
          }
        }
      }
    } else if (kbi) {
      kbi.value = (kbi.value || '') + text;
      kbi.dispatchEvent(new Event('input', { bubbles: true }));
    }
    emitState();
    var out = { ok: Boolean(canvas || kbi), length: text.length };
    if (encodedKeysyms.length > 0) out.keysyms = encodedKeysyms;
    return out;
  }

  function clearCaptureElem() {
    var cap = document.getElementById('noVNC_mouse_capture_elem');
    if (cap && cap.style) {
      cap.style.display = 'none';
    }
  }

  function dispatchCanvasMouse(type, fbX, fbY, button, buttons) {
    var canvas = getCanvas();
    if (!canvas || typeof MouseEvent !== 'function') return;
    var pt = fbToCanvasEventClient(fbX, fbY);
    var evt = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: pt.x,
      clientY: pt.y,
      screenX: pt.x,
      screenY: pt.y,
      button: button || 0,
      buttons: buttons != null ? buttons : (type === 'mouseup' || type === 'mousemove' ? 0 : (button === 2 ? 2 : 1)),
    });
    if (
      type === 'mouseup' &&
      typeof document !== 'undefined' &&
      document.captureElement === canvas &&
      typeof canvas.setCapture !== 'function' &&
      typeof window !== 'undefined' &&
      typeof window.dispatchEvent === 'function'
    ) {
      window.dispatchEvent(evt);
    } else {
      canvas.dispatchEvent(evt);
    }
    if (type === 'mousedown' || type === 'mouseup') {
      clearCaptureElem();
    }
  }

  function dispatchCanvasWheel(fbX, fbY, deltaX, deltaY) {
    var canvas = getCanvas();
    if (!canvas || typeof WheelEvent !== 'function') return;
    var pt = fbToCanvasEventClient(fbX, fbY);
    var evt = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: pt.x,
      clientY: pt.y,
      deltaX: deltaX,
      deltaY: deltaY,
      deltaMode: 0,
    });
    canvas.dispatchEvent(evt);
  }

  function setViewOnly(value) {
    desiredViewOnly = Boolean(value);
    var vo = getViewOnlyInput();
    if (vo) {
      vo.checked = desiredViewOnly;
      vo.dispatchEvent(new Event('change', { bubbles: true }));
    }
    lastAppliedConnectedViewOnly = isConnected() ? desiredViewOnly : null;
    if (!desiredViewOnly) {
      focusCanvas();
      setTimeout(focusCanvas, 32);
    }
    renderCursorOverlay();
    ensureVisibleCanvasCursor(getCanvas());
    emitHaptic('detent');
    return emitState();
  }`;
