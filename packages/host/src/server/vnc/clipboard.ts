export const CLIPBOARD_SYNC_JS: string = `
  var lastLocalClipboardSync = null;

  function tryAutoWriteLocalClipboard(val) {
    if (!val || typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
      return;
    }
    try {
      Promise.resolve(navigator.clipboard.writeText(val)).catch(function () {});
    } catch (_e) {}
  }

  function tryAutoPullLocalClipboard() {
    if (getViewOnly() || !isConnected()) return;
    if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
      return;
    }
    try {
      Promise.resolve(navigator.clipboard.readText())
        .then(function (text) {
          if (typeof text !== 'string' || !text) return;
          if (text === lastLocalClipboardSync || text === lastRemoteClipboard) return;
          lastLocalClipboardSync = text;
          writeClientClipboard(text);
        })
        .catch(function () {});
    } catch (_e) {}
  }

  function syncRemoteClipboardValue() {
    var cb = getClipboardInput();
    if (!cb) return false;
    var val = typeof cb.value === 'string' ? cb.value : '';
    if (val !== lastRemoteClipboard) {
      if (lastSentClipboard !== null && val === lastSentClipboard) {
        lastSentClipboard = null;
        lastRemoteClipboard = val;
        return false;
      }
      lastRemoteClipboard = val;
      if (val) {
        lastLocalClipboardSync = val;
        tryAutoWriteLocalClipboard(val);
        postBridgeEvent({ rokbotVnc: 1, event: 'clipboard', remoteClipboard: val }, 'onClipboard');
      }
      return true;
    }
    return false;
  }`;

export const CLIPBOARD_COMMANDS_JS: string = `
  function writeClientClipboard(str) {
    var cb = getClipboardInput();
    lastSentClipboard = str;
    if (cb) {
      cb.value = str;
      cb.dispatchEvent(new Event('input', { bubbles: true }));
      cb.dispatchEvent(new Event('change', { bubbles: true }));
    }
    emitState();
    return Boolean(cb);
  }

  function pasteText(cmd) {
    var str = typeof cmd.text === 'string' ? cmd.text : String(cmd.text == null ? '' : cmd.text);
    var autoPaste = cmd.autoPaste !== false;
    var cbOk = writeClientClipboard(str);
    var pasted = false;
    if (autoPaste) {
      var comboRes = sendCombo(['Control_L', 'v']);
      pasted = Boolean(comboRes && comboRes.ok);
    }
    var ok = cbOk || pasted;
    emitHaptic(ok ? 'success' : 'error');
    return { ok: ok, pasted: pasted, length: str.length };
  }

  function copySelection(cmd) {
    var opts = cmd && typeof cmd === 'object' ? cmd : {};
    var cb = getClipboardInput();
    var beforeText = cb && typeof cb.value === 'string' ? cb.value : lastRemoteClipboard;
    var waitMs = typeof opts.waitMs === 'number' && opts.waitMs >= 0 ? opts.waitMs : 120;
    sendCombo(['Control_L', 'c']);
    return new Promise(function (resolve) {
      setTimeout(function () {
        var curCb = getClipboardInput();
        syncRemoteClipboardValue();
        var copiedText = curCb && typeof curCb.value === 'string' ? curCb.value : lastRemoteClipboard;
        lastRemoteClipboard = copiedText;
        emitHaptic(copiedText.length > 0 ? 'success' : 'error');
        emitState();
        var result = {
          ok: true,
          text: copiedText,
          changed: copiedText !== beforeText,
        };
        postBridgeEvent({
          rokbotVnc: 1,
          event: 'copySelection',
          requestId: opts.requestId,
          ok: result.ok,
          text: result.text,
          changed: result.changed,
        });
        resolve(result);
      }, waitMs);
    });
  }`;

export const CLIPBOARD_OBSERVER_JS: string = `
  // Track remote clipboard updates from #noVNC_clipboard_text
  var hookedClipboardEl = null;
  function checkRemoteClipboard() {
    if (syncRemoteClipboardValue()) {
      emitState();
    }
  }

  function ensureClipboardObserved() {
    var cb = getClipboardInput();
    if (!cb || cb === hookedClipboardEl) return;
    hookedClipboardEl = cb;
    if (typeof cb.addEventListener === 'function') {
      cb.addEventListener('input', checkRemoteClipboard);
      cb.addEventListener('change', checkRemoteClipboard);
    }
    try {
      var proto = Object.getPrototypeOf(cb);
      var desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.configurable !== false && desc.set && desc.get) {
        Object.defineProperty(cb, 'value', {
          configurable: true,
          get: function () { return desc.get.call(cb); },
          set: function (v) {
            desc.set.call(cb, v);
            checkRemoteClipboard();
          },
        });
      }
    } catch (_e) {}
  }`;
