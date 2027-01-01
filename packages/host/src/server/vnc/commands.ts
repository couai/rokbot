export const COMMANDS_JS: string = `
  function triggerReconnect() {
    if (typeof getVncErrorMeta === 'function' && getVncErrorMeta()) {
      currentPhase = 'connecting';
      postBridgeEvent({
        rokbotVnc: 1,
        event: 'connecting',
        phase: 'connecting',
      });
      try {
        if (window.location && typeof window.location.reload === 'function') {
          window.location.reload();
        }
      } catch (_e) {}
      return { ok: true, phase: 'connecting', reloaded: true };
    }
    if (isConnected()) {
      return { ok: true, alreadyConnected: true };
    }
    if (hasConnectedOnce && !holdFrameActive) {
      captureHoldFrame();
    }
    currentPhase = hasConnectedOnce ? 'reconnecting' : 'connecting';
    postBridgeEvent({
      rokbotVnc: 1,
      event: 'reconnecting',
      phase: currentPhase,
      holdFrame: holdFrameActive,
    });
    var connectBtn = document.getElementById('noVNC_connect_button');
    if (connectBtn && typeof connectBtn.click === 'function' && !connectBtn.disabled) {
      try { connectBtn.click(); } catch (_e) {}
    }
    try {
      if (typeof CustomEvent === 'function' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('rokbot:vnc-reconnect'));
      }
    } catch (_e) {}
    emitState();
    return { ok: true, phase: currentPhase, holdFrame: holdFrameActive };
  }

  window.__rokbotVnc = {
    setMode: setPointerMode,
    getMode: function () { return pointerMode; },
    setZoom: function (scale, focalX, focalY) { return setZoomAt(scale, focalX, focalY); },
    zoomIn: function (step) { return setZoomAt(zoomScale + (typeof step === 'number' ? step : 0.25)); },
    zoomOut: function (step) { return setZoomAt(zoomScale - (typeof step === 'number' ? step : 0.25)); },
    resetZoom: resetZoom,
    recenter: recenterCursor,
    setViewOnly: setViewOnly,
    sendKeySym: sendKeySym,
    encodeUnicodeKeysym: encodeUnicodeKeysym,
    sendText: function (text) { return typeText({ text: text }); },
    pasteText: function (text, autoPaste) { return pasteText({ text: text, autoPaste: autoPaste }); },
    copySelection: copySelection,
    sendCombo: sendCombo,
    holdFrame: captureHoldFrame,
    releaseHoldFrame: releaseHoldFrame,
    reconnect: triggerReconnect,
    getState: buildFullState,
    clientToFb: clientToFb,
    fbToClient: fbToClient,
  };

  window.__rokbotVncExec = function (cmd) {
    if (!cmd || typeof cmd !== 'object') return { ok: false };
    var action = cmd.rokbotVncCmd || cmd.cmd || cmd.type;
    switch (action) {
      case 'setViewOnly':
        return setViewOnly(cmd.value);
      case 'setResizeMode': {
        var normalized = cmd.mode === 'off' ? 'off' : cmd.mode === 'remote' ? 'remote' : 'scale';
        desiredResizeMode = normalized;
        applyFitAttr(normalized);
        var rs = getResizeSelect();
        if (rs) {
          rs.value = normalized;
          rs.dispatchEvent(new Event('change', { bubbles: true }));
        }
        panX = 0;
        panY = 0;
        applyViewportTransform();
        try { window.dispatchEvent(new Event('resize')); } catch (_e) {}
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(function () {
            try { window.dispatchEvent(new Event('resize')); } catch (_e) {}
            applyViewportTransform();
            emitState();
          });
        }
        return emitState();
      }
      case 'setMode':
      case 'setPointerMode':
        setPointerMode(cmd.mode || cmd.value);
        return buildFullState();
      case 'setZoom':
        setZoomAt(cmd.scale != null ? cmd.scale : cmd.zoom, cmd.focalX, cmd.focalY);
        return buildFullState();
      case 'zoomIn':
        setZoomAt(zoomScale + (typeof cmd.step === 'number' ? cmd.step : 0.25));
        return buildFullState();
      case 'zoomOut':
        setZoomAt(zoomScale - (typeof cmd.step === 'number' ? cmd.step : 0.25));
        return buildFullState();
      case 'resetZoom':
        resetZoom();
        return buildFullState();
      case 'recenter':
        recenterCursor();
        return buildFullState();
      case 'rightClick': {
        if (getViewOnly()) return { ok: false, reason: 'viewOnly' };
        var rcm = getStageMetrics();
        ensureCursorInitialized(rcm);
        dispatchCanvasMouse('mousemove', cursorFbX, cursorFbY, 0, 0);
        dispatchCanvasMouse('mousedown', cursorFbX, cursorFbY, 2, 2);
        dispatchCanvasMouse('mouseup', cursorFbX, cursorFbY, 2, 0);
        dispatchCanvasMouse('contextmenu', cursorFbX, cursorFbY, 2, 0);
        emitHaptic('click');
        return { ok: true };
      }
      case 'doubleClick': {
        if (getViewOnly()) return { ok: false, reason: 'viewOnly' };
        var dcm = getStageMetrics();
        ensureCursorInitialized(dcm);
        dispatchCanvasMouse('mousemove', cursorFbX, cursorFbY, 0, 0);
        dispatchCanvasMouse('mousedown', cursorFbX, cursorFbY, 0, 1);
        dispatchCanvasMouse('mouseup', cursorFbX, cursorFbY, 0, 0);
        dispatchCanvasMouse('mousedown', cursorFbX, cursorFbY, 0, 1);
        dispatchCanvasMouse('mouseup', cursorFbX, cursorFbY, 0, 0);
        dispatchCanvasMouse('dblclick', cursorFbX, cursorFbY, 0, 0);
        emitHaptic('click');
        return { ok: true };
      }
      case 'sendClipboard': {
        var str = typeof cmd.text === 'string' ? cmd.text : String(cmd.text == null ? '' : cmd.text);
        var cbOk = writeClientClipboard(str);
        emitHaptic(cbOk ? 'success' : 'error');
        return { ok: cbOk, length: str.length };
      }
      case 'pasteText':
        return pasteText(cmd);
      case 'copySelection':
        return copySelection(cmd);
      case 'holdFrame':
        return captureHoldFrame();
      case 'releaseHoldFrame':
        return releaseHoldFrame();
      case 'reconnect':
        return triggerReconnect();
      case 'sendCtrlAltDel': {
        var btn = getCtrlAltDelButton();
        if (btn) {
          btn.click();
          emitHaptic('click');
          emitState();
          return { ok: true };
        }
        return sendKey({ key: 'Delete', code: 'Delete', ctrl: true, alt: true });
      }
      case 'focus': {
        var focused = focusCanvas();
        emitState();
        return { ok: focused };
      }
      case 'typeText':
      case 'sendText':
        return typeText(cmd);
      case 'sendKey':
        return sendKey(cmd);
      case 'sendKeySym':
        return sendKeySym(cmd.keysym != null ? cmd.keysym : cmd.key, cmd.down);
      case 'sendCombo':
        return sendCombo(cmd.keys || cmd.keysyms || cmd.combo, cmd);
      case 'probeFirstPaint':
        emitState();
        return buildFullState();
      case 'getFullState':
        return buildFullState();
      case 'getState':
        return buildState();
      default:
        emitHaptic('error');
        return { ok: false, error: 'unknown command' };
    }
  };

  window.addEventListener('message', function (e) {
    if (!isTrustedParentMessageEvent(e)) return;
    var data = e && e.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch (_e) { return; }
    }
    if (data && data.rokbotVncCmd) {
      window.__rokbotVncExec(data);
      if (data.rokbotVncCmd === 'getState' || data.rokbotVncCmd === 'getFullState') {
        emitState();
      }
    }
  });`;
