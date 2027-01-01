export const LIFECYCLE_JS: string = `
  function schedulePostConnectAdjust() {
    var delays = [80, 250, 600];
    for (var i = 0; i < delays.length; i++) {
      setTimeout(function () {
        syncControls();
        ensureClipboardObserved();
        try { window.dispatchEvent(new Event('resize')); } catch (_e) {}
        focusCanvas();
        applyViewportTransform();
        ensureVisibleCanvasCursor(getCanvas());
        emitState();
      }, delays[i]);
    }
  }

  var seenCanvas = null;
  var pendingResizeRaf = 0;
  var lastStageW = -1;
  var lastStageH = -1;

  function runStageResizeSync() {
    pendingResizeRaf = 0;
    var m = getStageMetrics();
    var nextW = Math.round(m.stageW);
    var nextH = Math.round(m.stageH);
    var nextCanvasW = Math.round(m.fbWidth * m.baseScale);
    var nextCanvasH = Math.round(m.fbHeight * m.baseScale);
    if (
      lastStageW !== nextW ||
      lastStageH !== nextH ||
      lastCanvasW !== nextCanvasW ||
      lastCanvasH !== nextCanvasH
    ) {
      lastStageW = nextW;
      lastStageH = nextH;
      applyViewportTransform();
      if (document.readyState !== 'loading' || isConnected()) {
        emitState();
      }
    }
  }

  function scheduleStageResizeSync() {
    if (typeof requestAnimationFrame === 'function') {
      if (pendingResizeRaf) return;
      pendingResizeRaf = requestAnimationFrame(runStageResizeSync);
    } else {
      runStageResizeSync();
    }
  }

  var resizeObserver = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(function () {
        scheduleStageResizeSync();
      })
    : null;

  // Observe ONLY the stage/document container — never m.canvas — to prevent ResizeObserver layout feedback loops.
  if (resizeObserver && docEl) {
    resizeObserver.observe(docEl);
  }
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('resize', scheduleStageResizeSync);
  }

  var cursorStyleObserver = typeof MutationObserver !== 'undefined'
    ? new MutationObserver(function () {
        ensureVisibleCanvasCursor(seenCanvas || getCanvas());
      })
    : null;

  function ensureCanvasObserved() {
    var canvas = getCanvas();
    if (canvas && canvas !== seenCanvas) {
      seenCanvas = canvas;
      if (cursorStyleObserver) {
        try {
          cursorStyleObserver.disconnect();
          cursorStyleObserver.observe(canvas, { attributes: true, attributeFilter: ['style'] });
        } catch (_e) {}
      }
      ensureVisibleCanvasCursor(canvas);
      scheduleStageResizeSync();
    } else if (canvas) {
      ensureVisibleCanvasCursor(canvas);
    }
  }

  var classObserver = new MutationObserver(function () {
    var nowConnected = isConnected();
    if (nowConnected !== lastConnected) {
      lastConnected = nowConnected;
      if (nowConnected) {
        var wasReconnect = hasConnectedOnce;
        currentPhase = wasReconnect ? 'reconnected' : 'connected';
        hasConnectedOnce = true;
        releaseHoldFrame();
        syncControls();
        ensureCanvasObserved();
        ensureClipboardObserved();
        schedulePostConnectAdjust();
        if (wasReconnect) {
          postBridgeEvent({ rokbotVnc: 1, event: 'reconnected', phase: 'reconnected', holdFrame: false });
          emitHaptic('success');
        }
      } else {
        lastAppliedConnectedViewOnly = null;
        if (hasConnectedOnce) {
          captureHoldFrame();
          currentPhase = 'reconnecting';
          postBridgeEvent({ rokbotVnc: 1, event: 'reconnecting', phase: 'reconnecting', holdFrame: holdFrameActive });
          emitHaptic('detent');
        } else {
          currentPhase = 'disconnected';
          emitHaptic('error');
        }
      }
      emitState();
    }
  });
  classObserver.observe(docEl, { attributes: true, attributeFilter: ['class'] });

  var lastCredentialsOpen = false;
  function syncCredentialsState() {
    var open = isCredentialsOpen();
    if (open === lastCredentialsOpen) return;
    lastCredentialsOpen = open;
    if (open) {
      currentPhase = 'credentials';
      postBridgeEvent({
        rokbotVnc: 1,
        event: 'credentials',
        phase: 'credentials',
        credentialsRequired: true,
        connected: false,
      });
      emitState();
    } else if (!isConnected() && currentPhase === 'credentials') {
      currentPhase = hasConnectedOnce ? 'reconnecting' : 'connecting';
      emitState();
    }
  }
  var credObserver = new MutationObserver(syncCredentialsState);
  var observedCredDlgs = [];
  function ensureCredDialogsObserved() {
    var dlgs = getCredentialsDialogs();
    for (var di = 0; di < dlgs.length; di++) {
      if (observedCredDlgs.indexOf(dlgs[di]) === -1) {
        observedCredDlgs.push(dlgs[di]);
        credObserver.observe(dlgs[di], { attributes: true, attributeFilter: ['class', 'style'] });
      }
    }
    syncCredentialsState();
  }
  ensureCredDialogsObserved();
  var credPollTimer = typeof setInterval === 'function' ? setInterval(function () {
    if (isConnected()) {
      if (typeof clearInterval === 'function') clearInterval(credPollTimer);
      return;
    }
    ensureCredDialogsObserved();
  }, 400) : null;

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') {
        if (!isConnected() && hasConnectedOnce) triggerReconnect();
        if (isConnected()) {
          syncRemoteClipboardValue();
          tryAutoPullLocalClipboard();
        }
      }
    });
  }
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('focus', function () {
      if (isConnected()) {
        syncRemoteClipboardValue();
        tryAutoPullLocalClipboard();
      }
    });
  }

  function onReady() {
    var vncErr = typeof getVncErrorMeta === 'function' ? getVncErrorMeta() : null;
    if (vncErr) {
      currentPhase = 'error';
      postBridgeEvent({
        rokbotVnc: 1,
        event: 'error',
        phase: 'error',
        connected: false,
        errorCode: vncErr.code || 'vnc_upstream_unreachable',
        errorReason: vncErr.reason || '',
        error: vncErr.messageZh || vncErr.message || vncErr.reason || 'Desktop stream unavailable',
        messageZh: vncErr.messageZh || vncErr.message || '',
        messageEn: vncErr.messageEn || '',
        hintZh: vncErr.hintZh || '',
        hintEn: vncErr.hintEn || '',
        httpStatus: vncErr.status || 502,
        retryable: vncErr.retryable !== false,
      }, 'onState');
      emitState();
      return;
    }
    installGestureHandlers();
    syncControls();
    ensureCanvasObserved();
    ensureClipboardObserved();
    if (document.body) {
      var domObserver = new MutationObserver(function () {
        ensureCanvasObserved();
        ensureClipboardObserved();
      });
      domObserver.observe(document.body, { childList: true, subtree: true });
    }
    if (isConnected()) {
      schedulePostConnectAdjust();
      emitState();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onReady);
  } else {
    onReady();
  }`;
