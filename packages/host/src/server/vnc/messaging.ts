export const CONNECTION_STATE_JS: string = `
  function buildState() {
    var canvas = getCanvas();
    var width = canvas && canvas.width ? canvas.width : 0;
    var height = canvas && canvas.height ? canvas.height : 0;
    var connected = isConnected();
    if (connected) {
      hasConnectedOnce = true;
      lastConnected = true;
      if (currentPhase === 'disconnected' || currentPhase === 'connecting') {
        currentPhase = 'connected';
      }
    }
    return {
      rokbotVnc: 1,
      phase: currentPhase,
      connected: connected,
      credentialsRequired: isCredentialsOpen(),
      width: width,
      height: height,
      viewOnly: getViewOnly(),
      resizeMode: getResizeMode(),
    };
  }`;

export const MESSAGING_JS: string = `
  function buildFullState() {
    syncRemoteClipboardValue();
    var base = buildState();
    base.zoom = Math.round(zoomScale * 100) / 100;
    base.zoomPercent = Math.round(zoomScale * 100);
    base.panX = Math.round(panX * 10) / 10;
    base.panY = Math.round(panY * 10) / 10;
    base.pointerMode = pointerMode;
    base.remoteClipboard = lastRemoteClipboard;
    base.holdFrame = holdFrameActive;
    return base;
  }

  function getAndroidBridges() {
    var bridges = [];
    var candidates = [window.RokBotVNCBridge, window.RokBotVncBridge];
    for (var i = 0; i < candidates.length; i++) {
      var b = candidates[i];
      if (b && bridges.indexOf(b) === -1) bridges.push(b);
    }
    return bridges;
  }

  var TRUSTED_PARENT_SCHEMES_RE = /^(?:https?|rokbot-app|rokbot-host|capacitor|ionic|app):\\/\\//i;
  var learnedParentOrigin = '';

  function resolveExpectedParentOrigin() {
    try {
      var ancList = window.location && window.location.ancestorOrigins;
      if (ancList && ancList.length > 0) {
        var anc = String(ancList[0] || '');
        if (anc && anc !== 'null' && TRUSTED_PARENT_SCHEMES_RE.test(anc)) {
          return anc;
        }
      }
    } catch (_e) {}
    try {
      var ref = document.referrer || '';
      if (TRUSTED_PARENT_SCHEMES_RE.test(ref)) {
        return new URL(ref).origin;
      }
    } catch (_e) {}
    return '';
  }

  function resolveParentTargetOrigin() {
    if (learnedParentOrigin && learnedParentOrigin !== 'null') {
      return learnedParentOrigin;
    }
    var expected = resolveExpectedParentOrigin();
    if (expected) return expected;
    try {
      var ancList = window.location && window.location.ancestorOrigins;
      if (ancList && ancList.length > 0 && ancList[0] === 'null') {
        return '*';
      }
    } catch (_e) {}
    try {
      if (window.parent && window.parent !== window) {
        if (window.parent.location && window.parent.location.origin === window.location.origin) {
          return window.location.origin;
        }
      }
    } catch (_crossOrigin) {
      return '*';
    }
    return window.location.origin || '*';
  }

  function isTrustedParentMessageEvent(e) {
    if (!e) return false;
    if (window.parent && window.parent !== window && e.source && e.source !== window.parent) {
      return false;
    }
    var origin = typeof e.origin === 'string' ? e.origin : '';
    if (!origin) return true;
    if (origin === 'null') {
      return !window.parent || window.parent === window || e.source === window.parent;
    }
    if (origin === window.location.origin) return true;
    if (TRUSTED_PARENT_SCHEMES_RE.test(origin)) {
      var expected = resolveExpectedParentOrigin();
      if (expected && origin !== expected) {
        return false;
      }
      if (window.parent && window.parent !== window && e.source === window.parent) {
        learnedParentOrigin = origin;
      }
      return true;
    }
    return false;
  }

  function postBridgeEvent(msg, androidMethod) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(msg, resolveParentTargetOrigin());
      }
    } catch (_e) {}
    try {
      var bridges = getAndroidBridges();
      for (var i = 0; i < bridges.length; i++) {
        var b = bridges[i];
        var payload = JSON.stringify(msg);
        if (androidMethod && typeof b[androidMethod] === 'function') {
          b[androidMethod](payload);
        } else if (typeof b.onEvent === 'function') {
          b.onEvent(payload);
        } else if (typeof b.postMessage === 'function') {
          b.postMessage(payload);
        } else if (typeof b.onState === 'function') {
          b.onState(payload);
        }
      }
    } catch (_e) {}
    try {
      if (
        window.webkit &&
        window.webkit.messageHandlers &&
        window.webkit.messageHandlers.rokbotVnc &&
        typeof window.webkit.messageHandlers.rokbotVnc.postMessage === 'function'
      ) {
        window.webkit.messageHandlers.rokbotVnc.postMessage(msg);
      }
    } catch (_e) {}
    return msg;
  }

  function emitHaptic(kind) {
    var normalized = kind || 'tap';
    return postBridgeEvent({ rokbotVnc: 1, event: 'haptic', haptic: normalized, kind: normalized }, 'onHaptic');
  }

  function emitState() {
    if (!controlsSyncedOnce && (getViewOnlyInput() || getResizeSelect())) {
      syncControls();
    }
    var state = buildFullState();
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(state, resolveParentTargetOrigin());
      }
    } catch (_e) {}
    try {
      var bridges = getAndroidBridges();
      for (var i = 0; i < bridges.length; i++) {
        if (typeof bridges[i].onState === 'function') {
          bridges[i].onState(JSON.stringify(state));
        }
      }
    } catch (_e) {}
    try {
      if (
        window.webkit &&
        window.webkit.messageHandlers &&
        window.webkit.messageHandlers.rokbotVnc &&
        typeof window.webkit.messageHandlers.rokbotVnc.postMessage === 'function'
      ) {
        window.webkit.messageHandlers.rokbotVnc.postMessage(state);
      }
    } catch (_e) {}
    return state;
  }`;
