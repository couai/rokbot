export const GESTURES_JS: string = `
  // Gesture Engine (Trackpad virtual cursor, Direct Touch, Focal Pinch-to-Zoom, Inertial Pan)
  var gestureInstalled = false;
  function installGestureHandlers() {
    if (gestureInstalled || typeof document.addEventListener !== 'function') return;
    gestureInstalled = true;

    var g = {
      mode: 'idle', // 'idle' | 'one' | 'two'
      startTime: 0,
      startX: 0,
      startY: 0,
      lastX: 0,
      lastY: 0,
      moved: false,
      dragLocked: false,
      directDownSent: false,
      longPressFired: false,
      longPressTimer: 0,
      lastTapTime: 0,
      lastTapX: 0,
      lastTapY: 0,
      // 2-finger state
      twoStartDist: 0,
      twoLastDist: 0,
      twoStartZoom: 1,
      twoStartPanX: 0,
      twoStartPanY: 0,
      twoStartMidX: 0,
      twoStartMidY: 0,
      twoLastMidX: 0,
      twoLastMidY: 0,
      twoStartTime: 0,
      twoMoved: false,
      twoPinching: false,
      twoScrollActive: false,
      velX: 0,
      velY: 0,
      scrollVelX: 0,
      scrollVelY: 0,
      scrollFbX: 0,
      scrollFbY: 0,
      lastMoveTs: 0,
    };

    function clearLongPress() {
      if (g.longPressTimer) {
        clearTimeout(g.longPressTimer);
        g.longPressTimer = 0;
      }
    }

    function cancelDirectPending() {
      clearLongPress();
      if (g.directDownSent && !getViewOnly()) {
        dispatchCanvasMouse('mouseup', cursorFbX, cursorFbY, 0, 0);
      }
      g.directDownSent = false;
      g.dragLocked = false;
    }

    function getTouchCenterAndDist(t0, t1) {
      var midX = (t0.clientX + t1.clientX) / 2;
      var midY = (t0.clientY + t1.clientY) / 2;
      var dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      return { midX: midX, midY: midY, dist: Math.max(1, dist) };
    }

    function isStageEvent(e) {
      var canvas = getCanvas();
      if (!canvas) return false;
      var target = e.target;
      if (target === canvas || target === document.body || target === docEl) return true;
      if (target && (target.id === 'rokbot-vnc-cursor-layer' || target.id === 'noVNC_mouse_capture_elem')) return true;
      var controlBar = document.getElementById('noVNC_control_bar');
      if (controlBar && typeof controlBar.contains === 'function' && controlBar.contains(target)) {
        return false;
      }
      var credDlgs = getCredentialsDialogs();
      for (var ci = 0; ci < credDlgs.length; ci++) {
        if (credDlgs[ci] && typeof credDlgs[ci].contains === 'function' && credDlgs[ci].contains(target)) {
          return false;
        }
      }
      if (isCredentialsOpen()) return false;
      var container = document.getElementById('noVNC_container') || document.getElementById('noVNC_screen');
      if (container && typeof container.contains === 'function' && container.contains(target)) {
        return true;
      }
      return false;
    }

    // Capture pointer touch events so noVNC does not double-handle touches
    var pointerCaptureTypes = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'];
    for (var pi = 0; pi < pointerCaptureTypes.length; pi++) {
      document.addEventListener(pointerCaptureTypes[pi], function (e) {
        if (!e || !e.isTrusted) return;
        if (e.type === 'pointerdown' && e.pointerType !== 'touch' && getViewOnly() && isStageEvent(e)) {
          showTapRipple(e.clientX, e.clientY, 'watch');
          postBridgeEvent({ rokbotVnc: 1, event: 'watchClick' });
          emitHaptic('tap');
        }
        if (e.pointerType === 'touch' && isStageEvent(e)) {
          e.preventDefault();
          e.stopImmediatePropagation();
        }
      }, { capture: true, passive: false });
    }

    document.addEventListener('touchstart', function (e) {
      if (!e || !e.touches || !isStageEvent(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      cancelViewportAnim();

      var touches = e.touches;
      var now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      var m = getStageMetrics();
      ensureCursorInitialized(m);

      if (touches.length === 1) {
        var t = touches[0];
        clearLongPress();
        g.mode = 'one';
        g.startTime = now;
        g.startX = t.clientX;
        g.startY = t.clientY;
        g.lastX = t.clientX;
        g.lastY = t.clientY;
        g.lastMoveTs = now;
        g.velX = 0;
        g.velY = 0;
        g.moved = false;
        g.dragLocked = false;
        g.directDownSent = false;
        g.longPressFired = false;

        if (!getViewOnly()) {
          if (pointerMode === 'trackpad') {
            var isDoubleTapArm =
              (now - g.lastTapTime) <= DOUBLE_TAP_MS &&
              Math.hypot(t.clientX - g.lastTapX, t.clientY - g.lastTapY) <= DOUBLE_TAP_SLOP_PX;
            if (isDoubleTapArm) {
              g.dragLocked = true;
              dispatchCanvasMouse('mousedown', cursorFbX, cursorFbY, 0, 1);
            }
          } else {
            var pt = clientToFb(t.clientX, t.clientY);
            cursorFbX = pt.x;
            cursorFbY = pt.y;
            g.longPressTimer = setTimeout(function () {
              if (g.mode === 'one' && !g.moved && !getViewOnly() && !g.directDownSent) {
                g.longPressFired = true;
                var lpPt = clientToFb(g.startX, g.startY);
                dispatchCanvasMouse('mousemove', lpPt.x, lpPt.y, 0, 0);
                dispatchCanvasMouse('mousedown', lpPt.x, lpPt.y, 2, 2);
                dispatchCanvasMouse('mouseup', lpPt.x, lpPt.y, 2, 0);
                dispatchCanvasMouse('contextmenu', lpPt.x, lpPt.y, 2, 0);
                showTapRipple(g.startX, g.startY, 'interactive');
                emitHaptic('click');
                try { if (navigator.vibrate) navigator.vibrate(15); } catch (_v) {}
              }
            }, LONG_PRESS_MS);
          }
        }
      } else if (touches.length >= 2) {
        // Multi-finger gesture mutes any pending single-finger tap/drag/long-press
        if (g.dragLocked && !getViewOnly()) {
          dispatchCanvasMouse('mouseup', cursorFbX, cursorFbY, 0, 0);
        }
        cancelDirectPending();
        g.mode = 'two';
        var pair = getTouchCenterAndDist(touches[0], touches[1]);
        g.twoStartDist = pair.dist;
        g.twoLastDist = pair.dist;
        g.twoStartZoom = zoomScale;
        g.twoStartPanX = panX;
        g.twoStartPanY = panY;
        g.twoStartMidX = pair.midX;
        g.twoStartMidY = pair.midY;
        g.twoLastMidX = pair.midX;
        g.twoLastMidY = pair.midY;
        g.twoStartTime = now;
        g.twoMoved = false;
        g.twoPinching = false;
        g.twoScrollActive = false;
        g.velX = 0;
        g.velY = 0;
        g.scrollVelX = 0;
        g.scrollVelY = 0;
        g.lastMoveTs = now;
      }
    }, { capture: true, passive: false });

    document.addEventListener('touchmove', function (e) {
      if (!e || !e.touches || !isStageEvent(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();

      var touches = e.touches;
      var now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      var dt = Math.max(1, now - g.lastMoveTs);
      var m = getStageMetrics();
      ensureCursorInitialized(m);

      if (touches.length === 1 && g.mode === 'one') {
        var t = touches[0];
        var dx = t.clientX - g.lastX;
        var dy = t.clientY - g.lastY;
        var totalMove = Math.hypot(t.clientX - g.startX, t.clientY - g.startY);
        if (totalMove > TAP_SLOP_PX) {
          g.moved = true;
          clearLongPress();
        }

        if (getViewOnly()) {
          if (zoomScale > 1.01 || getResizeMode() === 'off') {
            var nextP = clampPan(panX + dx, panY + dy, zoomScale, true);
            panX = nextP.x;
            panY = nextP.y;
            g.velX = dx / dt;
            g.velY = dy / dt;
            applyViewportTransform();
          }
        } else if (pointerMode === 'trackpad') {
          var effScale = m.baseScale * zoomScale;
          var dfbX = (dx / effScale) * MOVE_SENSITIVITY;
          var dfbY = (dy / effScale) * MOVE_SENSITIVITY;
          cursorFbX = Math.max(0, Math.min(m.fbWidth - 1, cursorFbX + dfbX));
          cursorFbY = Math.max(0, Math.min(m.fbHeight - 1, cursorFbY + dfbY));
          if (zoomScale > 1.01) {
            var curPt = fbToClient(cursorFbX, cursorFbY);
            var pad = 16;
            var leftEdge = (m.canvasCenterX - m.stageW / 2) + pad;
            var rightEdge = (m.canvasCenterX + m.stageW / 2) - pad;
            var topEdge = (m.canvasCenterY - m.stageH / 2) + pad;
            var bottomEdge = (m.canvasCenterY + m.stageH / 2) - pad;
            var adjPanX = panX;
            var adjPanY = panY;
            if (curPt.x < leftEdge) adjPanX += (leftEdge - curPt.x);
            else if (curPt.x > rightEdge) adjPanX -= (curPt.x - rightEdge);
            if (curPt.y < topEdge) adjPanY += (topEdge - curPt.y);
            else if (curPt.y > bottomEdge) adjPanY -= (curPt.y - bottomEdge);
            if (adjPanX !== panX || adjPanY !== panY) {
              var autoPanned = clampPan(adjPanX, adjPanY, zoomScale, false);
              panX = autoPanned.x;
              panY = autoPanned.y;
              applyViewportTransform();
            }
          }
          dispatchCanvasMouse('mousemove', cursorFbX, cursorFbY, 0, g.dragLocked ? 1 : 0);
          renderCursorOverlay();
        } else if (!g.longPressFired) {
          var fb = clientToFb(t.clientX, t.clientY);
          cursorFbX = fb.x;
          cursorFbY = fb.y;
          if (!g.directDownSent && g.moved) {
            g.directDownSent = true;
            var startFb = clientToFb(g.startX, g.startY);
            dispatchCanvasMouse('mousemove', startFb.x, startFb.y, 0, 0);
            dispatchCanvasMouse('mousedown', startFb.x, startFb.y, 0, 1);
          }
          if (g.directDownSent) {
            dispatchCanvasMouse('mousemove', fb.x, fb.y, 0, 1);
          }
        }

        g.lastX = t.clientX;
        g.lastY = t.clientY;
        g.lastMoveTs = now;
      } else if (touches.length >= 2) {
        g.mode = 'two';
        var pair = getTouchCenterAndDist(touches[0], touches[1]);
        var dMidX = pair.midX - g.twoLastMidX;
        var dMidY = pair.midY - g.twoLastMidY;
        var spread = Math.abs(pair.dist - g.twoStartDist);
        var travelled = Math.hypot(pair.midX - g.twoStartMidX, pair.midY - g.twoStartMidY);
        if (!g.twoPinching && (spread > PINCH_DECISIVE_PX || (spread > PINCH_SLOP_PX && spread > travelled))) {
          g.twoPinching = true;
          g.twoMoved = true;
        }
        if (travelled > PAN_SLOP_PX) {
          g.twoMoved = true;
        }

        if (g.twoPinching) {
          var ratio = pair.dist / g.twoStartDist;
          var z0 = Math.max(0.01, g.twoStartZoom);
          var nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(z0 * ratio * 1000) / 1000));
          var anchorX = (g.twoStartMidX - m.canvasCenterX - g.twoStartPanX) / z0;
          var anchorY = (g.twoStartMidY - m.canvasCenterY - g.twoStartPanY) / z0;
          var rawPanX = (pair.midX - m.canvasCenterX) - anchorX * nextZoom;
          var rawPanY = (pair.midY - m.canvasCenterY) - anchorY * nextZoom;
          var clampedPinch = clampPan(rawPanX, rawPanY, nextZoom, true);
          zoomScale = nextZoom;
          panX = clampedPinch.x;
          panY = clampedPinch.y;
          applyViewportTransform();
          g.velX = dMidX / dt;
          g.velY = dMidY / dt;
        } else if (g.twoMoved) {
          if (zoomScale > 1.02 || getResizeMode() === 'off' || getViewOnly()) {
            var nextPan = clampPan(panX + dMidX, panY + dMidY, zoomScale, true);
            panX = nextPan.x;
            panY = nextPan.y;
            g.velX = dMidX / dt;
            g.velY = dMidY / dt;
            g.twoScrollActive = false;
            applyViewportTransform();
          } else if (!getViewOnly()) {
            var scrollFb = pointerMode === 'trackpad'
              ? { x: cursorFbX, y: cursorFbY }
              : clientToFb(pair.midX, pair.midY);
            var wheelDx = -dMidX * SCROLL_SENSITIVITY;
            var wheelDy = -dMidY * SCROLL_SENSITIVITY;
            dispatchCanvasWheel(scrollFb.x, scrollFb.y, wheelDx, wheelDy);
            g.scrollVelX = g.scrollVelX * 0.4 + (wheelDx / dt) * 0.6;
            g.scrollVelY = g.scrollVelY * 0.4 + (wheelDy / dt) * 0.6;
            g.scrollFbX = scrollFb.x;
            g.scrollFbY = scrollFb.y;
            g.twoScrollActive = true;
          }
        }

        g.twoLastDist = pair.dist;
        g.twoLastMidX = pair.midX;
        g.twoLastMidY = pair.midY;
        g.lastMoveTs = now;
      }
    }, { capture: true, passive: false });

    function handleTouchEnd(e) {
      if (!e || !isStageEvent(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();

      var remaining = e.touches ? e.touches.length : 0;
      var now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      var m = getStageMetrics();
      ensureCursorInitialized(m);

      if (g.mode === 'one' && remaining === 0) {
        clearLongPress();
        if (getViewOnly()) {
          if (g.moved && (zoomScale > 1.01 || getResizeMode() === 'off')) {
            startInertiaCoast(g.velX, g.velY);
          } else if (!g.moved && (now - g.startTime) < LONG_PRESS_MS) {
            showTapRipple(g.startX, g.startY, 'watch');
            postBridgeEvent({ rokbotVnc: 1, event: 'watchClick' });
            emitHaptic('tap');
          }
        } else if (pointerMode === 'trackpad') {
          var cursorClientPt = fbToClient(cursorFbX, cursorFbY);
          if (g.dragLocked) {
            dispatchCanvasMouse('mouseup', cursorFbX, cursorFbY, 0, 0);
            if (!g.moved && (now - g.startTime) < DOUBLE_TAP_MS) {
              dispatchCanvasMouse('dblclick', cursorFbX, cursorFbY, 0, 0);
            }
            showTapRipple(cursorClientPt.x, cursorClientPt.y, 'interactive');
            emitHaptic('click');
            g.dragLocked = false;
            g.lastTapTime = 0;
          } else if (!g.moved && (now - g.startTime) < LONG_PRESS_MS) {
            dispatchCanvasMouse('mousemove', cursorFbX, cursorFbY, 0, 0);
            dispatchCanvasMouse('mousedown', cursorFbX, cursorFbY, 0, 1);
            dispatchCanvasMouse('mouseup', cursorFbX, cursorFbY, 0, 0);
            showTapRipple(cursorClientPt.x, cursorClientPt.y, 'interactive');
            emitHaptic('tap');
            g.lastTapTime = now;
            g.lastTapX = g.startX;
            g.lastTapY = g.startY;
          }
        } else {
          if (!g.longPressFired) {
            if (g.directDownSent) {
              var endFb = clientToFb(g.lastX, g.lastY);
              dispatchCanvasMouse('mouseup', endFb.x, endFb.y, 0, 0);
              g.directDownSent = false;
            } else if (!g.moved && (now - g.startTime) < LONG_PRESS_MS) {
              var tapFb = clientToFb(g.startX, g.startY);
              var isDirectDblTap =
                (now - g.lastTapTime) <= DOUBLE_TAP_MS &&
                Math.hypot(g.startX - g.lastTapX, g.startY - g.lastTapY) <= DOUBLE_TAP_SLOP_PX;
              dispatchCanvasMouse('mousemove', tapFb.x, tapFb.y, 0, 0);
              dispatchCanvasMouse('mousedown', tapFb.x, tapFb.y, 0, 1);
              dispatchCanvasMouse('mouseup', tapFb.x, tapFb.y, 0, 0);
              if (isDirectDblTap) {
                dispatchCanvasMouse('dblclick', tapFb.x, tapFb.y, 0, 0);
                g.lastTapTime = 0;
              } else {
                g.lastTapTime = now;
                g.lastTapX = g.startX;
                g.lastTapY = g.startY;
              }
              showTapRipple(g.startX, g.startY, 'interactive');
              emitHaptic('tap');
            }
          }
          g.longPressFired = false;
        }
        g.mode = 'idle';
      } else if (g.mode === 'two' && remaining === 0) {
        if (!g.twoMoved && !g.twoPinching && (now - g.twoStartTime) <= DOUBLE_TAP_MS && !getViewOnly()) {
          var rcFb = pointerMode === 'trackpad'
            ? { x: cursorFbX, y: cursorFbY }
            : clientToFb(g.twoLastMidX, g.twoLastMidY);
          dispatchCanvasMouse('mousemove', rcFb.x, rcFb.y, 0, 0);
          dispatchCanvasMouse('mousedown', rcFb.x, rcFb.y, 2, 2);
          dispatchCanvasMouse('mouseup', rcFb.x, rcFb.y, 2, 0);
          dispatchCanvasMouse('contextmenu', rcFb.x, rcFb.y, 2, 0);
          var rcClient = pointerMode === 'trackpad' ? fbToClient(rcFb.x, rcFb.y) : { x: g.twoLastMidX, y: g.twoLastMidY };
          showTapRipple(rcClient.x, rcClient.y, 'interactive');
          emitHaptic('click');
        } else if (g.twoScrollActive && zoomScale <= 1.02 && !getViewOnly() && getResizeMode() !== 'off') {
          startWheelInertia(g.scrollVelX, g.scrollVelY, g.scrollFbX, g.scrollFbY);
        } else {
          startInertiaCoast(g.velX, g.velY);
        }
        g.twoScrollActive = false;
        emitState();
        g.mode = 'idle';
      } else if (g.mode === 'two' && remaining === 1) {
        // One finger lifted during 2-finger gesture: keep muted until all fingers lift
        g.twoMoved = true;
      }
    }

    document.addEventListener('touchend', handleTouchEnd, { capture: true, passive: false });
    document.addEventListener('touchcancel', handleTouchEnd, { capture: true, passive: false });

    // Desktop Ctrl/Cmd + Wheel focal zoom (also handles trackpad pinch-to-zoom)
    document.addEventListener('wheel', function (e) {
      if (!e || !isStageEvent(e)) return;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopImmediatePropagation();
        var delta = -e.deltaY;
        var factor = Math.exp(delta * 0.004);
        setZoomAt(zoomScale * factor, e.clientX, e.clientY);
        return;
      }
      if (getViewOnly() && (zoomScale > 1.01 || getResizeMode() === 'off')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        var next = clampPan(panX - e.deltaX, panY - e.deltaY, zoomScale, false);
        panX = next.x;
        panY = next.y;
        applyViewportTransform();
        emitState();
      }
    }, { capture: true, passive: false });

    // Desktop mouse drag-to-pan when zoomed > 1x (in View-Only mode or Space+Drag)
    var spacePanHeld = false;
    var mousePanState = null;
    var isMacClient = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
    var CMD_CTRL_MAP = { c: 1, v: 1, x: 1, a: 1, z: 1, y: 1, s: 1, f: 1, w: 1, t: 1, r: 1, l: 1, p: 1, n: 1, k: 1 };

    document.addEventListener('keydown', function (e) {
      if (!e || !e.isTrusted) return;
      if (e.code === 'Space' && !e.ctrlKey && !e.altKey && !e.metaKey && zoomScale > 1.01) {
        spacePanHeld = true;
      }
      if (!getViewOnly()) {
        var keyLower = typeof e.key === 'string' ? e.key.toLowerCase() : '';
        if ((e.metaKey || e.ctrlKey) && !e.altKey) {
          if (keyLower === 'c' || keyLower === 'x') {
            setTimeout(function () { if (syncRemoteClipboardValue()) emitState(); }, 120);
            setTimeout(function () { if (syncRemoteClipboardValue()) emitState(); }, 300);
          } else if (keyLower === 'v') {
            tryAutoPullLocalClipboard();
          }
        }
      }
      if (isMacClient && e.metaKey && !e.ctrlKey && !e.altKey && !getViewOnly()) {
        var lowerKey = typeof e.key === 'string' ? e.key.toLowerCase() : '';
        if (CMD_CTRL_MAP[lowerKey]) {
          e.preventDefault();
          e.stopImmediatePropagation();
          var mods = e.shiftKey ? ['Control_L', 'Shift_L', lowerKey] : ['Control_L', lowerKey];
          sendCombo(mods);
          if (lowerKey === 'c' || lowerKey === 'x') {
            setTimeout(function () { if (syncRemoteClipboardValue()) emitState(); }, 120);
            setTimeout(function () { if (syncRemoteClipboardValue()) emitState(); }, 300);
          }
        }
      }
    }, { capture: true });

    document.addEventListener('keyup', function (e) {
      if (e && e.code === 'Space') spacePanHeld = false;
    }, { capture: true });

    document.addEventListener('mousedown', function (e) {
      if (!e || e.button !== 0 || !isStageEvent(e)) return;
      if (!getViewOnly() && isConnected()) {
        tryAutoPullLocalClipboard();
      }
      if (zoomScale > 1.01 && (getViewOnly() || spacePanHeld)) {
        mousePanState = { startX: e.clientX, startY: e.clientY, startPanX: panX, startPanY: panY };
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, { capture: true });

    document.addEventListener('mousemove', function (e) {
      if (!mousePanState) {
        if (!getViewOnly() && isConnected() && pointerMode !== 'trackpad') {
          ensureVisibleCanvasCursor(getCanvas());
        }
        return;
      }
      var next = clampPan(
        mousePanState.startPanX + (e.clientX - mousePanState.startX),
        mousePanState.startPanY + (e.clientY - mousePanState.startY),
        zoomScale,
        false,
      );
      panX = next.x;
      panY = next.y;
      applyViewportTransform();
      e.preventDefault();
      e.stopImmediatePropagation();
    }, { capture: true });

    document.addEventListener('mouseup', function (e) {
      if (!mousePanState) return;
      mousePanState = null;
      emitState();
      e.preventDefault();
      e.stopImmediatePropagation();
    }, { capture: true });
  }`;
