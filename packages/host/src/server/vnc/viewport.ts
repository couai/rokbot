export const VIEWPORT_JS: string = `
  function getStageMetrics() {
    var canvas = getCanvas();
    var fbW = canvas && canvas.width ? Number(canvas.width) : 1280;
    var fbH = canvas && canvas.height ? Number(canvas.height) : 800;
    if (!fbW || !isFinite(fbW) || fbW < 1) fbW = 1280;
    if (!fbH || !isFinite(fbH) || fbH < 1) fbH = 800;

    var stage = (canvas && canvas.parentElement) || docEl;
    var rect = stage && typeof stage.getBoundingClientRect === 'function'
      ? stage.getBoundingClientRect()
      : {
          left: 0,
          top: 0,
          width: (typeof window.innerWidth === 'number' && window.innerWidth > 0) ? window.innerWidth : fbW,
          height: (typeof window.innerHeight === 'number' && window.innerHeight > 0) ? window.innerHeight : fbH,
        };
    var stageW = Math.max(1, rect.width || fbW);
    var stageH = Math.max(1, rect.height || fbH);
    var canvasCenterX = (rect.left || 0) + stageW / 2;
    var canvasCenterY = (rect.top || 0) + stageH / 2;
    var mode = getResizeMode();
    var baseScale = mode === 'off' ? 1 : Math.min(stageW / fbW, stageH / fbH);
    if (!baseScale || !isFinite(baseScale) || baseScale <= 0) baseScale = 1;
    return {
      canvas: canvas,
      fbWidth: fbW,
      fbHeight: fbH,
      stageW: stageW,
      stageH: stageH,
      canvasCenterX: canvasCenterX,
      canvasCenterY: canvasCenterY,
      baseScale: baseScale,
    };
  }

  function ensureCursorInitialized(m) {
    if (cursorFbX < 0 || cursorFbY < 0) {
      cursorFbX = m.fbWidth / 2;
      cursorFbY = m.fbHeight / 2;
    } else {
      cursorFbX = Math.max(0, Math.min(m.fbWidth - 1, cursorFbX));
      cursorFbY = Math.max(0, Math.min(m.fbHeight - 1, cursorFbY));
    }
  }

  function getMaxPan(m, scale) {
    var s = scale == null ? zoomScale : scale;
    var scaledW = m.fbWidth * m.baseScale * s;
    var scaledH = m.fbHeight * m.baseScale * s;
    return {
      x: Math.max(0, (scaledW - m.stageW) / 2),
      y: Math.max(0, (scaledH - m.stageH) / 2),
    };
  }

  function clampPan(x, y, scale, allowOverscroll) {
    var m = getStageMetrics();
    var max = getMaxPan(m, scale);
    if (!allowOverscroll) {
      return {
        x: Math.max(-max.x, Math.min(max.x, x)),
        y: Math.max(-max.y, Math.min(max.y, y)),
      };
    }
    var viewW = (typeof window.innerWidth === 'number' && window.innerWidth > 0) ? window.innerWidth : m.stageW;
    var viewH = (typeof window.innerHeight === 'number' && window.innerHeight > 0) ? window.innerHeight : m.stageH;
    var maxOverX = Math.max(0, viewW * PAN_OVERSCROLL);
    var maxOverY = Math.max(0, viewH * PAN_OVERSCROLL);
    var overX = x > max.x ? max.x + Math.min(maxOverX, (x - max.x) * 0.35)
      : x < -max.x ? -max.x - Math.min(maxOverX, (-max.x - x) * 0.35) : x;
    var overY = y > max.y ? max.y + Math.min(maxOverY, (y - max.y) * 0.35)
      : y < -max.y ? -max.y - Math.min(maxOverY, (-max.y - y) * 0.35) : y;
    return { x: overX, y: overY };
  }

  function clientToFb(clientX, clientY) {
    var m = getStageMetrics();
    var rect = m.canvas && typeof m.canvas.getBoundingClientRect === 'function' ? m.canvas.getBoundingClientRect() : null;
    if (rect && rect.width > 0 && rect.height > 0) {
      var rFbX = ((clientX - rect.left) / rect.width) * m.fbWidth;
      var rFbY = ((clientY - rect.top) / rect.height) * m.fbHeight;
      return {
        x: Math.max(0, Math.min(m.fbWidth - 1, rFbX)),
        y: Math.max(0, Math.min(m.fbHeight - 1, rFbY)),
        rawX: rFbX,
        rawY: rFbY,
      };
    }
    var effScale = m.baseScale * zoomScale;
    var fbX = (clientX - m.canvasCenterX - panX) / effScale + m.fbWidth / 2;
    var fbY = (clientY - m.canvasCenterY - panY) / effScale + m.fbHeight / 2;
    return {
      x: Math.max(0, Math.min(m.fbWidth - 1, fbX)),
      y: Math.max(0, Math.min(m.fbHeight - 1, fbY)),
      rawX: fbX,
      rawY: fbY,
    };
  }

  function fbToClient(fbX, fbY) {
    var m = getStageMetrics();
    var rect = m.canvas && typeof m.canvas.getBoundingClientRect === 'function' ? m.canvas.getBoundingClientRect() : null;
    if (rect && rect.width > 0 && rect.height > 0) {
      return {
        x: rect.left + (fbX / m.fbWidth) * rect.width,
        y: rect.top + (fbY / m.fbHeight) * rect.height,
      };
    }
    var effScale = m.baseScale * zoomScale;
    return {
      x: m.canvasCenterX + panX + (fbX - m.fbWidth / 2) * effScale,
      y: m.canvasCenterY + panY + (fbY - m.fbHeight / 2) * effScale,
    };
  }

  function fbToCanvasEventClient(fbX, fbY) {
    var m = getStageMetrics();
    var rect = m.canvas && typeof m.canvas.getBoundingClientRect === 'function' ? m.canvas.getBoundingClientRect() : null;
    if (rect && rect.width > 0 && rect.height > 0) {
      var styleW = m.canvas && m.canvas.style ? parseFloat(m.canvas.style.width) : NaN;
      var styleH = m.canvas && m.canvas.style ? parseFloat(m.canvas.style.height) : NaN;
      var unscaledW = (styleW > 0 && isFinite(styleW)) ? styleW : (rect.width / Math.max(0.01, zoomScale));
      var unscaledH = (styleH > 0 && isFinite(styleH)) ? styleH : (rect.height / Math.max(0.01, zoomScale));
      return {
        x: rect.left + (fbX / m.fbWidth) * unscaledW,
        y: rect.top + (fbY / m.fbHeight) * unscaledH,
      };
    }
    return fbToClient(fbX, fbY);
  }

  var cursorEl = null;
  function ensureCursorLayer() {
    if (typeof document.createElement !== 'function' || !document.body) return null;
    var layer = document.getElementById('rokbot-vnc-cursor-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'rokbot-vnc-cursor-layer';
      document.body.appendChild(layer);
    }
    return layer;
  }

  function ensureCursorEl() {
    if (cursorEl) return cursorEl;
    if (typeof document.createElement !== 'function' || !document.body) return null;
    var existing = document.getElementById('rokbot-vnc-virtual-cursor');
    if (existing) {
      cursorEl = existing;
      return cursorEl;
    }
    var layer = ensureCursorLayer();
    if (!layer) return null;
    var wrap = document.createElement('div');
    wrap.id = 'rokbot-vnc-virtual-cursor';
    wrap.innerHTML =
      '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M4 2.5L4 19.5L8.6 15.2L12.1 21.8L14.8 20.4L11.3 13.8L17.6 13.5L4 2.5Z" fill="#FFFFFF" stroke="#0F172A" stroke-width="1.65" stroke-linejoin="round"/>' +
      '</svg>';
    layer.appendChild(wrap);
    cursorEl = wrap;
    return cursorEl;
  }

  function showTapRipple(clientX, clientY, variant) {
    var layer = ensureCursorLayer();
    if (!layer || typeof document.createElement !== 'function') return;
    var el = document.createElement('div');
    el.className = 'rokbot-vnc-ripple' + (variant === 'watch' ? ' watch' : '');
    if (el.style) {
      el.style.left = Math.round(Number(clientX) || 0) + 'px';
      el.style.top = Math.round(Number(clientY) || 0) + 'px';
    }
    layer.appendChild(el);
    var expand = function () {
      if (el.style) {
        el.style.transform = 'scale(1.65)';
        el.style.opacity = '0';
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(expand);
    } else {
      setTimeout(expand, 16);
    }
    setTimeout(function () {
      try {
        if (el.parentNode) el.parentNode.removeChild(el);
      } catch (_e) {}
    }, 280);
  }

  function ensureHoldFrameEl() {
    if (holdFrameEl) return holdFrameEl;
    if (typeof document.createElement !== 'function' || !document.body) return null;
    var existing = document.getElementById('rokbot-vnc-hold-frame');
    if (existing) {
      holdFrameEl = existing;
      return holdFrameEl;
    }
    var img = document.createElement('img');
    img.id = 'rokbot-vnc-hold-frame';
    img.alt = '';
    document.body.appendChild(img);
    holdFrameEl = img;
    return holdFrameEl;
  }

  function syncHoldFrameGeometry() {
    if (!holdFrameEl || !holdFrameEl.style || !holdFrameActive) return;
    var m = getStageMetrics();
    var baseW = Math.round(m.fbWidth * m.baseScale);
    var baseH = Math.round(m.fbHeight * m.baseScale);
    holdFrameEl.style.width = baseW + 'px';
    holdFrameEl.style.height = baseH + 'px';
    holdFrameEl.style.marginLeft = -Math.round(baseW / 2) + 'px';
    holdFrameEl.style.marginTop = -Math.round(baseH / 2) + 'px';
    holdFrameEl.style.transform =
      'translate3d(' + panX.toFixed(2) + 'px, ' + panY.toFixed(2) + 'px, 0) scale(' + zoomScale.toFixed(4) + ')';
  }

  function captureHoldFrame() {
    var canvas = getCanvas();
    var dataUrl = '';
    if (canvas && typeof canvas.toDataURL === 'function') {
      try {
        dataUrl = canvas.toDataURL('image/png') || '';
      } catch (_e) {
        dataUrl = '';
      }
    }
    holdFrameSrc = dataUrl;
    holdFrameActive = true;
    try { docEl.setAttribute('data-rokbot-hold-frame', '1'); } catch (_e) {}
    var el = ensureHoldFrameEl();
    if (el && el.style) {
      if (dataUrl) el.src = dataUrl;
      el.style.display = 'block';
      syncHoldFrameGeometry();
    }
    return { active: holdFrameActive, hasSnapshot: Boolean(dataUrl) };
  }

  function releaseHoldFrame() {
    holdFrameActive = false;
    holdFrameSrc = '';
    try { docEl.setAttribute('data-rokbot-hold-frame', '0'); } catch (_e) {}
    if (holdFrameEl && holdFrameEl.style) {
      holdFrameEl.style.display = 'none';
      holdFrameEl.src = '';
    }
    return { active: false };
  }

  var fixingCursor = false;
  var cursorProbeCache = {};
  var cursorProbeKeys = [];
  var cursorProbeCanvas = null;
  function rememberCursorProbe(key, isTransparent) {
    if (!(key in cursorProbeCache)) {
      cursorProbeKeys.push(key);
      if (cursorProbeKeys.length > 64) {
        var oldest = cursorProbeKeys.shift();
        delete cursorProbeCache[oldest];
      }
    }
    cursorProbeCache[key] = isTransparent;
  }
  function ensureVisibleCanvasCursor(canvas) {
    if (fixingCursor || !canvas || !canvas.style || pointerMode === 'trackpad' || getViewOnly() || !isConnected()) return;
    var cur = canvas.style && canvas.style.cursor ? String(canvas.style.cursor).trim() : '';
    if (!cur || cur === 'none') {
      fixingCursor = true;
      try { canvas.style.cursor = 'default'; } finally { fixingCursor = false; }
      return;
    }
    var dataIdx = cur.indexOf('data:image/');
    if (dataIdx === -1) return;
    var endIdx = cur.indexOf(')', dataIdx);
    if (endIdx === -1) return;
    var dataUrl = cur.slice(dataIdx, endIdx).trim();
    while (
      dataUrl.length > 0 &&
      (dataUrl.charAt(dataUrl.length - 1) === '"' || dataUrl.charAt(dataUrl.length - 1) === "'")
    ) {
      dataUrl = dataUrl.slice(0, -1).trim();
    }
    if (!dataUrl) return;
    if (dataUrl in cursorProbeCache) {
      if (cursorProbeCache[dataUrl]) {
        fixingCursor = true;
        try { canvas.style.cursor = 'default'; } finally { fixingCursor = false; }
      }
      return;
    }
    try {
      var img = new Image();
      img.onload = function () {
        var transparent = true;
        try {
          var w = img.naturalWidth || img.width || 0;
          var h = img.naturalHeight || img.height || 0;
          if (w > 0 && h > 0) {
            if (!cursorProbeCanvas) cursorProbeCanvas = document.createElement('canvas');
            cursorProbeCanvas.width = w;
            cursorProbeCanvas.height = h;
            var ctx = cursorProbeCanvas.getContext('2d');
            if (ctx) {
              ctx.clearRect(0, 0, w, h);
              ctx.drawImage(img, 0, 0);
              var px = ctx.getImageData(0, 0, w, h).data;
              for (var i = 3; i < px.length; i += 4) {
                if (px[i] > 16) { transparent = false; break; }
              }
            }
          }
        } catch (_e) {
          transparent = false;
        }
        rememberCursorProbe(dataUrl, transparent);
        if (transparent && canvas.style && String(canvas.style.cursor).trim() === cur) {
          ensureVisibleCanvasCursor(canvas);
        }
      };
      img.onerror = function () {
        rememberCursorProbe(dataUrl, false);
      };
      img.src = dataUrl;
    } catch (_e) {}
  }

  function renderCursorOverlay() {
    var el = ensureCursorEl();
    if (!el || !el.style) return;
    var m = getStageMetrics();
    ensureCursorInitialized(m);
    var show = pointerMode === 'trackpad' && !getViewOnly() && isConnected() && Boolean(m.canvas);
    el.style.opacity = show ? '1' : '0';
    if (!show) {
      el.style.transform = 'translate3d(-9999px, -9999px, 0)';
      return;
    }
    var pt = fbToClient(cursorFbX, cursorFbY);
    // Arrow tip is at (4, 2.5) inside the 24x24 SVG viewBox
    el.style.transform = 'translate3d(' + Math.round(pt.x - 4) + 'px, ' + Math.round(pt.y - 2.5) + 'px, 0)';
  }

  var lastStyledCanvas = null;
  var lastCanvasW = -1;
  var lastCanvasH = -1;
  var lastCanvasTransform = '';

  function applyViewportTransform() {
    var m = getStageMetrics();
    if (m.canvas && m.canvas.style) {
      if (m.canvas !== lastStyledCanvas) {
        lastStyledCanvas = m.canvas;
        lastCanvasW = -1;
        lastCanvasH = -1;
        lastCanvasTransform = '';
      }
      var baseW = Math.round(m.fbWidth * m.baseScale);
      var baseH = Math.round(m.fbHeight * m.baseScale);
      if (lastCanvasW !== baseW) {
        m.canvas.style.width = baseW + 'px';
        lastCanvasW = baseW;
      }
      if (lastCanvasH !== baseH) {
        m.canvas.style.height = baseH + 'px';
        lastCanvasH = baseH;
      }
      var nextTransform =
        'translate3d(' + panX.toFixed(2) + 'px, ' + panY.toFixed(2) + 'px, 0) scale(' + zoomScale.toFixed(4) + ')';
      if (lastCanvasTransform !== nextTransform) {
        m.canvas.style.transformOrigin = '50% 50%';
        m.canvas.style.transform = nextTransform;
        lastCanvasTransform = nextTransform;
      }
    }
    renderCursorOverlay();
    syncHoldFrameGeometry();
  }

  function cancelWheelInertia() {
    if (activeScrollAnimId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(activeScrollAnimId);
    }
    activeScrollAnimId = 0;
  }

  function cancelViewportAnim() {
    if (activeAnimId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(activeAnimId);
    }
    activeAnimId = 0;
    cancelWheelInertia();
  }

  function animateSnapBack() {
    cancelViewportAnim();
    var target = clampPan(panX, panY, zoomScale, false);
    if (Math.abs(target.x - panX) < 0.5 && Math.abs(target.y - panY) < 0.5) {
      panX = target.x;
      panY = target.y;
      applyViewportTransform();
      return;
    }
    if (typeof requestAnimationFrame !== 'function') {
      panX = target.x;
      panY = target.y;
      applyViewportTransform();
      return;
    }
    var startX = panX;
    var startY = panY;
    var startTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    var dur = 180;
    function step(now) {
      var t = Math.min(1, ((now || Date.now()) - startTs) / dur);
      var ease = 1 - Math.pow(1 - t, 3);
      panX = startX + (target.x - startX) * ease;
      panY = startY + (target.y - startY) * ease;
      applyViewportTransform();
      if (t < 1) {
        activeAnimId = requestAnimationFrame(step);
      } else {
        activeAnimId = 0;
        emitState();
      }
    }
    activeAnimId = requestAnimationFrame(step);
  }

  function startInertiaCoast(vx, vy) {
    cancelViewportAnim();
    var clamped = clampPan(panX, panY, zoomScale, false);
    if (Math.abs(clamped.x - panX) > 0.5 || Math.abs(clamped.y - panY) > 0.5) {
      animateSnapBack();
      return;
    }
    var speed = Math.hypot(vx, vy);
    if (speed < COAST_REST_SPEED || typeof requestAnimationFrame !== 'function') {
      return;
    }
    var lastTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    function step(now) {
      var curTs = now || Date.now();
      var dt = Math.max(1, Math.min(40, curTs - lastTs));
      lastTs = curTs;
      var decay = Math.exp(-COAST_BRAKE_PER_MS * dt);
      vx *= decay;
      vy *= decay;
      var nextX = panX + vx * dt;
      var nextY = panY + vy * dt;
      var nextClamped = clampPan(nextX, nextY, zoomScale, false);
      if (nextClamped.x !== nextX) vx = 0;
      if (nextClamped.y !== nextY) vy = 0;
      panX = nextClamped.x;
      panY = nextClamped.y;
      applyViewportTransform();
      if (Math.hypot(vx, vy) >= COAST_REST_SPEED) {
        activeAnimId = requestAnimationFrame(step);
      } else {
        activeAnimId = 0;
        emitState();
      }
    }
    activeAnimId = requestAnimationFrame(step);
  }

  function startWheelInertia(vx, vy, fbX, fbY) {
    cancelWheelInertia();
    var speed = Math.hypot(vx, vy);
    if (speed < COAST_REST_SPEED || typeof requestAnimationFrame !== 'function') {
      return;
    }
    var lastTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    function step(now) {
      var curTs = now || Date.now();
      var dt = Math.max(1, Math.min(40, curTs - lastTs));
      lastTs = curTs;
      var decay = Math.exp(-COAST_BRAKE_PER_MS * dt);
      vx *= decay;
      vy *= decay;
      if (!getViewOnly() && zoomScale <= 1.02) {
        dispatchCanvasWheel(fbX, fbY, vx * dt, vy * dt);
      }
      if (Math.hypot(vx, vy) >= COAST_REST_SPEED && !getViewOnly() && zoomScale <= 1.02) {
        activeScrollAnimId = requestAnimationFrame(step);
      } else {
        activeScrollAnimId = 0;
      }
    }
    activeScrollAnimId = requestAnimationFrame(step);
  }

  function setZoomAt(nextZoom, focalClientX, focalClientY, opts) {
    cancelViewportAnim();
    var m = getStageMetrics();
    var z0 = zoomScale;
    var z1 = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(nextZoom) || 1.0));
    z1 = Math.round(z1 * 1000) / 1000;
    var fx = typeof focalClientX === 'number' && isFinite(focalClientX) ? focalClientX : m.canvasCenterX;
    var fy = typeof focalClientY === 'number' && isFinite(focalClientY) ? focalClientY : m.canvasCenterY;
    var dx = fx - m.canvasCenterX;
    var dy = fy - m.canvasCenterY;
    var u = (dx - panX) / z0;
    var v = (dy - panY) / z0;
    zoomScale = z1;
    var rawPanX = dx - u * z1;
    var rawPanY = dy - v * z1;
    var clamped = clampPan(rawPanX, rawPanY, z1, Boolean(opts && opts.allowOverscroll));
    panX = clamped.x;
    panY = clamped.y;
    applyViewportTransform();
    if (!opts || !opts.silent) {
      if ((z0 > MIN_ZOOM && z1 === MIN_ZOOM) || (z0 < MAX_ZOOM && z1 === MAX_ZOOM)) {
        emitHaptic('detent');
      }
      emitState();
    }
    return zoomScale;
  }

  function resetZoom() {
    cancelViewportAnim();
    zoomScale = 1.0;
    panX = 0;
    panY = 0;
    applyViewportTransform();
    emitHaptic('detent');
    emitState();
    return zoomScale;
  }

  function setPointerMode(mode) {
    var normalized = mode === 'trackpad' ? 'trackpad' : 'direct';
    pointerMode = normalized;
    savePointerMode(normalized);
    if (normalized === 'trackpad') {
      var m = getStageMetrics();
      ensureCursorInitialized(m);
    }
    applyViewportTransform();
    ensureVisibleCanvasCursor(getCanvas());
    emitHaptic('detent');
    emitState();
    return pointerMode;
  }

  function recenterCursor() {
    var m = getStageMetrics();
    cursorFbX = m.fbWidth / 2;
    cursorFbY = m.fbHeight / 2;
    if (!getViewOnly() && m.canvas) {
      dispatchCanvasMouse('mousemove', cursorFbX, cursorFbY, 0, 0);
    }
    renderCursorOverlay();
    emitHaptic('detent');
    emitState();
    return { x: cursorFbX, y: cursorFbY };
  }`;
