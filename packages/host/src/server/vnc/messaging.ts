export const CONNECTION_STATE_JS: string = `
  function getVncErrorMeta() {
    try {
      if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null;
      var meta = document.querySelector('meta[name="rokbot-vnc-error"]');
      var raw = meta && typeof meta.getAttribute === 'function' ? meta.getAttribute('content') : '';
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_e) {
      return null;
    }
  }

  function buildState() {
    var vncErr = getVncErrorMeta();
    if (vncErr) {
      currentPhase = 'error';
      return {
        rokbotVnc: 1,
        phase: 'error',
        connected: false,
        credentialsRequired: false,
        width: 0,
        height: 0,
        viewOnly: getViewOnly(),
        resizeMode: getResizeMode(),
        errorCode: vncErr.code || 'vnc_upstream_unreachable',
        errorReason: vncErr.reason || '',
        error: vncErr.messageZh || vncErr.message || vncErr.reason || 'Desktop stream unavailable',
        messageZh: vncErr.messageZh || vncErr.message || '',
        messageEn: vncErr.messageEn || '',
        hintZh: vncErr.hintZh || '',
        hintEn: vncErr.hintEn || '',
        httpStatus: vncErr.status || 502,
        retryable: vncErr.retryable !== false,
      };
    }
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

  var LOOPBACK_ORIGIN_RE = /^https?:\\/\\/(?:127\\.0\\.0\\.1|localhost|\\[::1\\])(?::\\d+)?$/i;
  var APP_SHELL_ORIGIN_RE = /^(?:capacitor:\\/\\/localhost|ionic:\\/\\/localhost|rokbot-app:\\/\\/app)(?::\\d+)?$/i;
  var learnedParentOrigin = '';

  function getInjectedTrustedOrigins() {
    var out = [];
    try {
      if (Array.isArray(window.__rokbotVncTrustedOrigins)) {
        for (var i = 0; i < window.__rokbotVncTrustedOrigins.length; i++) {
          var v = window.__rokbotVncTrustedOrigins[i];
          if (typeof v === 'string' && v && v !== '*' && v !== 'null' && out.indexOf(v) === -1) {
            out.push(v);
          }
        }
      }
    } catch (_e) {}
    try {
      if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
        var meta = document.querySelector('meta[name="rokbot-vnc-trusted-origins"]');
        var raw = meta && typeof meta.getAttribute === 'function' ? meta.getAttribute('content') : '';
        if (raw) {
          var parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            for (var j = 0; j < parsed.length; j++) {
              var item = parsed[j];
              if (typeof item === 'string' && item && item !== '*' && item !== 'null' && out.indexOf(item) === -1) {
                out.push(item);
              }
            }
          }
        }
      }
    } catch (_e) {}
    return out;
  }

  function isTrustedParentOrigin(origin) {
    if (typeof origin !== 'string' || !origin || origin === 'null' || origin === '*') {
      return false;
    }
    try {
      var locOrigin = window.location && typeof window.location.origin === 'string' ? window.location.origin : '';
      if (locOrigin && locOrigin !== 'null' && origin === locOrigin) {
        return true;
      }
    } catch (_e) {}
    var injected = getInjectedTrustedOrigins();
    if (injected.indexOf(origin) !== -1) {
      return true;
    }
    if (LOOPBACK_ORIGIN_RE.test(origin) || APP_SHELL_ORIGIN_RE.test(origin)) {
      return true;
    }
    return false;
  }

  function resolveExpectedParentOrigin() {
    try {
      var ancList = window.location && window.location.ancestorOrigins;
      if (ancList && ancList.length > 0) {
        var anc = String(ancList[0] || '');
        if (isTrustedParentOrigin(anc)) {
          return anc;
        }
      }
    } catch (_e) {}
    try {
      var ref = document.referrer || '';
      if (ref) {
        var refOrigin = new URL(ref).origin;
        if (isTrustedParentOrigin(refOrigin)) {
          return refOrigin;
        }
      }
    } catch (_e) {}
    return '';
  }

  function resolveParentTargetOrigin() {
    if (learnedParentOrigin && isTrustedParentOrigin(learnedParentOrigin)) {
      return learnedParentOrigin;
    }
    var expected = resolveExpectedParentOrigin();
    if (expected) return expected;
    try {
      if (window.parent && window.parent !== window) {
        if (
          window.parent.location &&
          window.parent.location.origin &&
          window.parent.location.origin !== 'null' &&
          window.parent.location.origin === window.location.origin
        ) {
          return window.location.origin;
        }
      }
    } catch (_crossOrigin) {}
    try {
      var locOrigin = window.location && typeof window.location.origin === 'string' ? window.location.origin : '';
      if (locOrigin && locOrigin !== 'null') {
        return locOrigin;
      }
    } catch (_e) {}
    var injected = getInjectedTrustedOrigins();
    if (injected.length > 0) {
      return injected[0];
    }
    return '';
  }

  function isTrustedParentMessageEvent(e) {
    if (!e) return false;
    if (window.parent && window.parent !== window && 'source' in e && e.source !== window.parent) {
      return false;
    }
    if (typeof e.origin !== 'string') {
      return !window.parent || window.parent === window || !('source' in e) || e.source === window.parent;
    }
    var origin = e.origin;
    if (!origin || origin === 'null') {
      return false;
    }
    if (!isTrustedParentOrigin(origin)) {
      return false;
    }
    var expected = resolveExpectedParentOrigin();
    if (expected && origin !== expected) {
      return false;
    }
    if (window.parent && window.parent !== window && e.source === window.parent) {
      learnedParentOrigin = origin;
    }
    return true;
  }

  function postToParent(msg) {
    try {
      if (window.parent && window.parent !== window) {
        var targetOrigin = resolveParentTargetOrigin();
        var hasStringLocOrigin = window.location && typeof window.location.origin === 'string';
        if (targetOrigin || !hasStringLocOrigin) {
          window.parent.postMessage(msg, targetOrigin);
        }
      }
    } catch (_e) {}
  }

  function postBridgeEvent(msg, androidMethod) {
    postToParent(msg);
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
    postToParent(state);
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
