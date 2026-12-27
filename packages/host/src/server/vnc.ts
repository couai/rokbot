import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { BoxManager } from '../box/client.js';
import type { HostDatabase } from '../storage/db.js';
import { cookie, isHttpsRequest, parseCookies, resolveAllowedCorsOrigin } from '../util/http.js';
import { bridgeWebSocketRfbAuth } from './rfb-ws-auth.js';

const VNC_SAFE_CHARS_RE = /^[a-zA-Z0-9_.@/-]+$/;
const VNC_STATIC_EXT_RE =
  '(?:html|js|mjs|css|json|svg|png|gif|jpg|jpeg|webp|ico|woff|woff2|ttf|otf|mp3|ogg|oga|wav|map)';
const VNC_ASSET_RE = new RegExp(
  `^(?:[a-zA-Z0-9_.-]+\\.(?:html|json)|(?:app|core|vendor|include|utils)\\/.+\\.${VNC_STATIC_EXT_RE})$`,
);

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

const MIME_BY_EXT: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  mjs: 'application/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  gif: 'image/gif',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  wav: 'audio/wav',
  map: 'application/json',
};

const VNC_EMBED_STYLE = `<style id="rokbot-vnc-embed-style">
html, body, #noVNC_container, #noVNC_screen {
  margin: 0 !important;
  padding: 0 !important;
  width: 100% !important;
  height: 100% !important;
  overflow: hidden !important;
  background: #000000 !important;
  border-radius: 0 !important;
  touch-action: none !important;
  overscroll-behavior: none !important;
  user-select: none !important;
  -webkit-user-select: none !important;
}
#noVNC_container > div,
#noVNC_screen > div {
  margin: 0 !important;
  padding: 0 !important;
  width: 100% !important;
  height: 100% !important;
  display: flex !important;
  align-items: center !important;
  justify-content: center !important;
  overflow: hidden !important;
  background: #000000 !important;
  touch-action: none !important;
}
#noVNC_container canvas,
#noVNC_screen canvas {
  flex: 0 0 auto !important;
  max-width: none !important;
  max-height: none !important;
  margin: 0 !important;
  transform-origin: 50% 50% !important;
  will-change: transform !important;
  touch-action: none !important;
}
#rokbot-vnc-cursor-layer {
  position: fixed !important;
  inset: 0 !important;
  pointer-events: none !important;
  z-index: 9999 !important;
  overflow: hidden !important;
}
#rokbot-vnc-virtual-cursor {
  position: absolute !important;
  left: 0 !important;
  top: 0 !important;
  width: 24px !important;
  height: 24px !important;
  pointer-events: none !important;
  transform: translate3d(-9999px, -9999px, 0) !important;
  filter: drop-shadow(0 1.5px 2.5px rgba(0, 0, 0, 0.72)) !important;
  transition: opacity 120ms ease !important;
}
#rokbot-vnc-hold-frame {
  position: fixed !important;
  left: 50% !important;
  top: 50% !important;
  transform-origin: 50% 50% !important;
  pointer-events: none !important;
  z-index: 9998 !important;
  display: none;
  object-fit: contain !important;
}
.rokbot-vnc-ripple {
  position: fixed !important;
  width: 28px !important;
  height: 28px !important;
  margin-left: -14px !important;
  margin-top: -14px !important;
  border-radius: 9999px !important;
  border: 2px solid rgba(59, 130, 246, 0.92) !important;
  background: rgba(59, 130, 246, 0.22) !important;
  pointer-events: none !important;
  transform: scale(0.4) !important;
  opacity: 0.95 !important;
  transition: transform 260ms cubic-bezier(0.22, 1, 0.36, 1), opacity 260ms ease-out !important;
}
.rokbot-vnc-ripple.watch {
  border-color: rgba(245, 158, 11, 0.95) !important;
  background: rgba(245, 158, 11, 0.24) !important;
}
#noVNC_control_bar_anchor,
#noVNC_hint_anchor,
#noVNC_control_bar_hint,
#noVNC_status,
#noVNC_transition,
#noVNC_connect_dlg {
  position: fixed !important;
  left: -9999px !important;
  top: -9999px !important;
  width: 1px !important;
  height: 1px !important;
  opacity: 0 !important;
  pointer-events: none !important;
  overflow: hidden !important;
}
#noVNC_credentials_dlg.noVNC_open,
#noVNC_password_dlg.noVNC_open,
#noVNC_credentials_dlg.noVNC_open *,
#noVNC_password_dlg.noVNC_open * {
  pointer-events: auto !important;
}
#noVNC_credentials_dlg.noVNC_open,
#noVNC_password_dlg.noVNC_open {
  z-index: 10000 !important;
}
</style>`;

const VNC_EMBED_SCRIPT = `<script id="rokbot-vnc-embed-bridge">
(function () {
  if (window.__rokbotVncBridgeInstalled) return;
  window.__rokbotVncBridgeInstalled = true;
  window.__rokbotVncBridgeParentOriginAware = true;

  // Suppress benign Chromium ResizeObserver loop notifications in capture phase before noVNC error overlay catches them.
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('error', function (evt) {
      var msg = (evt && typeof evt.message === 'string') ? evt.message : '';
      if (msg.indexOf('ResizeObserver loop') !== -1) {
        if (typeof evt.stopImmediatePropagation === 'function') evt.stopImmediatePropagation();
        if (typeof evt.preventDefault === 'function') evt.preventDefault();
        return false;
      }
    }, true);
  }

  var docEl = document.documentElement;
  var params = new URLSearchParams(window.location.search || '');
  var resizeParam = params.get('resize');
  var viewOnlyParamRaw = params.get('view_only');
  var pointerModeParam = params.get('pointer_mode');
  var desiredViewOnly =
    viewOnlyParamRaw === 'true' || viewOnlyParamRaw === '1'
      ? true
      : viewOnlyParamRaw === 'false' || viewOnlyParamRaw === '0'
        ? false
        : null;
  var desiredResizeMode =
    resizeParam === 'off' ? 'off' : resizeParam === 'remote' ? 'remote' : 'scale';

  var POINTER_MODE_STORAGE_KEY = 'rokbot.vncPointerMode';
  var MIN_ZOOM = 1.0;
  var MAX_ZOOM = 4.0;
  var MOVE_SENSITIVITY = 1.5;
  var SCROLL_SENSITIVITY = 2;
  var TAP_SLOP_PX = 8;
  var DOUBLE_TAP_MS = 300;
  var DOUBLE_TAP_SLOP_PX = 24;
  var LONG_PRESS_MS = 480;
  var PINCH_SLOP_PX = 12;
  var PINCH_DECISIVE_PX = 40;
  var PAN_SLOP_PX = 12;
  var PAN_OVERSCROLL = 0.5;
  var COAST_BRAKE_PER_MS = 0.0042;
  var COAST_REST_SPEED = 0.04;

  function detectTouchDevice() {
    try {
      if (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0) return true;
      if ('ontouchstart' in window) return true;
    } catch (_e) {}
    return false;
  }

  function loadPointerMode() {
    if (pointerModeParam === 'trackpad' || pointerModeParam === 'direct') {
      return pointerModeParam;
    }
    try {
      if (window.localStorage) {
        var saved = window.localStorage.getItem(POINTER_MODE_STORAGE_KEY);
        if (saved === 'trackpad' || saved === 'direct') return saved;
      }
    } catch (_e) {}
    return 'direct';
  }

  function savePointerMode(mode) {
    try {
      if (window.localStorage) {
        window.localStorage.setItem(POINTER_MODE_STORAGE_KEY, mode);
      }
    } catch (_e) {}
  }

  var pointerMode = loadPointerMode();
  var zoomScale = 1.0;
  var panX = 0;
  var panY = 0;
  var cursorFbX = -1;
  var cursorFbY = -1;
  var lastRemoteClipboard = '';
  var lastSentClipboard = null;
  var activeAnimId = 0;
  var activeScrollAnimId = 0;
  var holdFrameActive = false;
  var holdFrameEl = null;
  var holdFrameSrc = '';

  function applyFitAttr(mode) {
    docEl.setAttribute('data-rokbot-fit', mode === 'off' ? 'off' : mode === 'remote' ? 'remote' : 'scale');
  }
  applyFitAttr(desiredResizeMode);

  function getCanvas() {
    return document.querySelector('#noVNC_container canvas, #noVNC_screen canvas');
  }
  function getViewOnlyInput() {
    return document.getElementById('noVNC_setting_view_only') || document.getElementById('noVNC_view_only_input');
  }
  function getResizeSelect() {
    return document.getElementById('noVNC_setting_resize');
  }
  function getClipboardInput() {
    return document.getElementById('noVNC_clipboard_text');
  }
  function getKeyboardInput() {
    return document.getElementById('noVNC_keyboardinput');
  }
  function getCtrlAltDelButton() {
    return document.getElementById('noVNC_send_ctrl_alt_del_button') || document.getElementById('noVNC_ctrl_alt_del_button');
  }

  var controlsSyncedOnce = false;
  var lastAppliedConnectedViewOnly = null;

  function isConnected() {
    return docEl.classList.contains('noVNC_connected');
  }
  function getCredentialsDialogs() {
    var out = [];
    var a = document.getElementById('noVNC_credentials_dlg');
    var b = document.getElementById('noVNC_password_dlg');
    if (a) out.push(a);
    if (b) out.push(b);
    return out;
  }
  function isCredentialsOpen() {
    if (isConnected()) return false;
    var dlgs = getCredentialsDialogs();
    for (var i = 0; i < dlgs.length; i++) {
      if (dlgs[i].classList && dlgs[i].classList.contains('noVNC_open')) return true;
    }
    return false;
  }
  function getViewOnly() {
    if (desiredViewOnly !== null && !controlsSyncedOnce) return desiredViewOnly;
    var input = getViewOnlyInput();
    if (input && typeof input.checked === 'boolean') return input.checked;
    return desiredViewOnly === true;
  }
  function getResizeMode() {
    var sel = getResizeSelect();
    if (sel && sel.value) return sel.value;
    return desiredResizeMode;
  }

  var hasConnectedOnce = isConnected();
  var lastConnected = hasConnectedOnce;
  var currentPhase = hasConnectedOnce ? 'connected' : 'disconnected';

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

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
  }

  function triggerReconnect() {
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
  });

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
  }
})();
</script>`;

export function injectVncEmbedBridge(html: string): string {
  const payload = `${VNC_EMBED_STYLE}\n${VNC_EMBED_SCRIPT}`;
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, (match) => `${payload}\n${match}`);
  }
  return `${payload}\n${html}`;
}

/**
 * noVNC 1.3 builds its websocket URL as `ws://host/` + `path`, so a `path` that already
 * carries a leading slash yields `//vnc/<slot>/websockify?...`. Browsers resolve that
 * against the page origin and send it as a protocol-relative URL (`GET //vnc/...`), which
 * Node's `new URL()` would otherwise parse as hostname=`vnc`. Fold only the known upgrade
 * path back to a single slash; never rewrite arbitrary protocol-relative URLs.
 */
export function normalizeVncUpgradeUrl(rawUrl: string | undefined | null): string {
  return rawUrl ? rawUrl.replace(/^\/\/(?=vnc\/(?:desktop|fork)\/websockify(?:\?|$))/, '/') : '/';
}

export function parseVncPath(rawPathname: string): { slot: 'desktop' | 'fork'; asset: string; isWs: boolean } | null {
  // Normalize legacy double-slash //vnc/...
  const pathname = rawPathname.replace(/^\/+/, '/');
  const m = /^\/vnc\/(desktop|fork)\/(.+)$/.exec(pathname);
  if (!m) return null;
  const slot = m[1] as 'desktop' | 'fork';
  const asset = m[2]!;
  if (asset.includes('..') || asset.includes('\\') || !VNC_SAFE_CHARS_RE.test(asset)) return null;
  const segments = asset.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null;
  if (asset === 'websockify') return { slot, asset, isWs: true };
  if (!VNC_ASSET_RE.test(asset)) return null;
  return { slot, asset, isWs: false };
}

export class VncProxy {
  constructor(
    private readonly boxManager: BoxManager,
    private readonly db?: HostDatabase,
  ) {}

  private isTicketAdmin(userId?: string): boolean {
    if (!userId) return false;
    const db = this.db ?? (this.boxManager as unknown as { db?: HostDatabase }).db;
    if (!db || typeof db.getUserById !== 'function') return false;
    return db.getUserById(userId)?.role === 'admin';
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const parsed = parseVncPath(url.pathname);
    if (!parsed || parsed.isWs) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid vnc path' }));
      return true;
    }

    const cookies = parseCookies(req.headers.cookie);
    // Extract query ticket (direct `?ticket=` or nested inside `?path=vnc/...?ticket=...`)
    // BEFORE falling back to cookies so a stale cookie never overrides a fresh URL ticket.
    let queryTicket = url.searchParams.get('ticket') ?? undefined;
    const nestedPath = url.searchParams.get('path');
    if (!queryTicket && nestedPath) {
      const qIdx = nestedPath.indexOf('?');
      if (qIdx >= 0) {
        const sp = new URLSearchParams(nestedPath.slice(qIdx + 1));
        queryTicket = sp.get('ticket') ?? undefined;
      }
    }
    const effectiveTicket = queryTicket ?? cookies[`rokbot_vnc_${parsed.slot}`];

    const valid = this.boxManager.validateVncTicket(effectiveTicket);
    if (!valid && this.boxManager.isBoxDisabled()) {
      const htmlBuf = Buffer.from(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>RokBot — No-Box Mode</title><style>body{margin:0;background:#111318;color:#e5e7eb;font:14px/1.5 system-ui,sans-serif;display:grid;place-items:center;height:100vh}.card{padding:24px 28px;border:1px solid #2a2f3a;border-radius:14px;background:#1a1e26;max-width:460px;text-align:center}code{background:#0f1217;padding:2px 6px;border-radius:6px}</style></head><body><div class="card"><h2>No-Box Mode</h2><p>Cloud Computer (Box) is disabled on this Host (<code>mode=none</code>).</p><p>Switch to <code>local</code>, <code>host</code>, or <code>remote</code> mode in the Admin Console to enable it.</p></div></body></html>`,
        'utf8',
      );
      res.writeHead(503, {
        'Content-Type': MIME_BY_EXT.html!,
        'Cache-Control': 'no-store',
        'Content-Length': String(htmlBuf.length),
      });
      res.end(htmlBuf);
      return true;
    }
    if (!valid || valid.slot !== parsed.slot) {
      res.writeHead(effectiveTicket ? 403 : 401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: effectiveTicket ? 'invalid or expired vnc ticket' : 'missing vnc ticket' }));
      return true;
    }

    const vncTarget = this.boxManager.getVncTargetForTicket(valid);
    if (vncTarget.isHost && !this.isTicketAdmin(valid.userId)) {
      res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'admin permission required for host VNC' }));
      return true;
    }
    if (vncTarget.isDisabled) {
      const htmlBuf = Buffer.from(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>RokBot — No-Box Mode</title><style>body{margin:0;background:#111318;color:#e5e7eb;font:14px/1.5 system-ui,sans-serif;display:grid;place-items:center;height:100vh}.card{padding:24px 28px;border:1px solid #2a2f3a;border-radius:14px;background:#1a1e26;max-width:460px;text-align:center}code{background:#0f1217;padding:2px 6px;border-radius:6px}</style></head><body><div class="card"><h2>No-Box Mode</h2><p>Cloud Computer (Box) is disabled for this Bot or user (<code>mode=none</code>).</p></div></body></html>`,
        'utf8',
      );
      res.writeHead(503, {
        'Content-Type': MIME_BY_EXT.html!,
        'Cache-Control': 'no-store',
        'Content-Length': String(htmlBuf.length),
      });
      res.end(htmlBuf);
      return true;
    }

    const isHtmlAsset = parsed.asset.endsWith('.html');
    const shouldInjectBridge = isHtmlAsset && url.searchParams.get('raw') !== '1';

    const remoteOrigin = vncTarget.origin;
    if (remoteOrigin) {
      try {
        const target = new URL(`${remoteOrigin.replace(/\/+$/, '')}/${parsed.asset}${url.search}`);
        const upHeaders: Record<string, string> = { Accept: req.headers.accept ?? '*/*' };
        if (vncTarget.edgeCookie) upHeaders.Cookie = vncTarget.edgeCookie;
        if (vncTarget.token) upHeaders.Authorization = `Bearer ${vncTarget.token}`;
        const upstream = await this.boxManager.getFetchImpl()(target, { headers: upHeaders });
        let buf = Buffer.from(await upstream.arrayBuffer());
        const ext = parsed.asset.split('.').pop() ?? '';
        const contentType = upstream.headers.get('content-type') ?? MIME_BY_EXT[ext] ?? 'application/octet-stream';
        if (shouldInjectBridge && upstream.status >= 200 && upstream.status < 300) {
          buf = Buffer.from(injectVncEmbedBridge(buf.toString('utf8')), 'utf8');
        }
        const headers: Record<string, string | string[]> = {
          'Content-Type': contentType,
          'Cache-Control': 'no-store',
          'Content-Length': String(buf.length),
        };
        if (effectiveTicket && valid) {
          headers['Set-Cookie'] = cookie(`rokbot_vnc_${parsed.slot}`, effectiveTicket, {
            path: `/vnc/${parsed.slot}/`,
            maxAgeSec: 600,
            sameSite: 'Strict',
            secure: isHttpsRequest(req),
          });
        }
        res.writeHead(upstream.status, headers);
        res.end(buf);
        return true;
      } catch {
        // Fall through to cleanroom built-in viewer when remote noVNC is not running
      }
    }

    if (parsed.asset.endsWith('.html')) {
      const isHost = vncTarget.isHost;
      const baseHtml = isHost
        ? `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>RokBot Host Box (${parsed.slot})</title><link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>body{margin:0;background:#111318;color:#e5e7eb;font:14px/1.5 system-ui,sans-serif;display:grid;place-items:center;height:100vh}
.card{padding:24px 28px;border:1px solid #2a2f3a;border-radius:14px;background:#1a1e26;max-width:460px;text-align:center}
code{background:#0f1217;padding:2px 6px;border-radius:6px}</style></head>
<body><div class="card"><h2>Host Box Mode</h2>
<p>This Host is running directly on the deployment machine (<code>mode=host</code>).</p>
<p>Shell and file tools are active; configure <code>ROKBOT_HOST_BOX_VNC_URL</code> for live desktop streaming.</p></div></body></html>`
        : `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>RokBot Box Viewer (${parsed.slot})</title><link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>body{margin:0;background:#111318;color:#e5e7eb;font:14px/1.5 system-ui,sans-serif;display:grid;place-items:center;height:100vh}
.card{padding:24px 28px;border:1px solid #2a2f3a;border-radius:14px;background:#1a1e26;max-width:460px;text-align:center}
code{background:#0f1217;padding:2px 6px;border-radius:6px}</style></head>
<body><div class="card"><h2>RokBot Computer (${parsed.slot})</h2>
<p>VNC proxy slot <code>${parsed.slot}</code> is active.</p>
<p>Start <code>boxd</code> with noVNC or configure <code>ROKBOT_BOX_VNC_URL</code> for live framebuffer streaming.</p></div></body></html>`;
      const html = shouldInjectBridge ? injectVncEmbedBridge(baseHtml) : baseHtml;
      const htmlBuf = Buffer.from(html, 'utf8');
      const headers: Record<string, string> = {
        'Content-Type': MIME_BY_EXT.html!,
        'Cache-Control': 'no-store',
        'Content-Length': String(htmlBuf.length),
      };
      if (effectiveTicket && valid) {
        headers['Set-Cookie'] = cookie(`rokbot_vnc_${parsed.slot}`, effectiveTicket, {
          path: `/vnc/${parsed.slot}/`,
          maxAgeSec: 600,
          sameSite: 'Strict',
          secure: isHttpsRequest(req),
        });
      }
      res.writeHead(200, headers);
      res.end(htmlBuf);
      return true;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'vnc asset unavailable' }));
    return true;
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): void {
    const parsed = parseVncPath(url.pathname);
    if (!parsed || !parsed.isWs) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const cookies = parseCookies(req.headers.cookie);
    const ticket = url.searchParams.get('ticket') ?? cookies[`rokbot_vnc_${parsed.slot}`];
    const valid = this.boxManager.validateVncTicket(ticket);
    if (!valid && this.boxManager.isBoxDisabled()) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!valid || valid.slot !== parsed.slot) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const extraCors = (() => {
      try {
        const db = (this.boxManager as unknown as { db?: { getJsonScope?: <T>(k: string, d: T) => T } }).db;
        const g = db?.getJsonScope?.<Record<string, unknown>>('global', {}) ?? {};
        return Array.isArray(g.corsAllowedOrigins) ? g.corsAllowedOrigins.map(String) : [];
      } catch {
        return [];
      }
    })();
    if (originHeader && !resolveAllowedCorsOrigin(req, extraCors)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const vncTarget = this.boxManager.getVncTargetForTicket(valid);
    if (vncTarget.isHost && !this.isTicketAdmin(valid.userId)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (vncTarget.isDisabled || !vncTarget.origin) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    let targetUrl: URL;
    try {
      targetUrl = new URL(vncTarget.origin);
    } catch {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const port = Number(targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80));
    const tokenParam = valid.token;
    const basePath = targetUrl.pathname.replace(/\/+$/, '');
    const upstreamPath =
      parsed.slot === 'desktop'
        ? `${basePath}/websockify`
        : `${basePath}/websockify${tokenParam ? `?token=${encodeURIComponent(tokenParam)}` : ''}`;

    const upstreamHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lk = k.toLowerCase();
      if (lk === 'host' || lk === 'origin' || lk === 'cookie') continue;
      upstreamHeaders[k] = v;
    }
    upstreamHeaders.host = targetUrl.host;
    upstreamHeaders.origin = targetUrl.origin;
    if (vncTarget.edgeCookie) upstreamHeaders.cookie = vncTarget.edgeCookie;
    if (vncTarget.token) upstreamHeaders.authorization = `Bearer ${vncTarget.token}`;

    const requester = targetUrl.protocol === 'https:' ? https : http;
    const upstreamReq = requester.request({
      host: targetUrl.hostname,
      port,
      path: upstreamPath,
      method: 'GET',
      headers: upstreamHeaders,
    });

    upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
      const headers = [
        `HTTP/1.1 101 Switching Protocols`,
        ...Object.entries(upstreamRes.headers).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`),
        '',
        '',
      ].join('\r\n');
      socket.write(headers);
      const viewerId = `${valid.agentId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
      this.boxManager.registerVncViewer({
        id: viewerId,
        agentId: valid.agentId,
        slot: valid.slot,
        ...(valid.userId ? { userId: valid.userId } : {}),
        ...(valid.deviceId ? { deviceId: valid.deviceId } : {}),
        connectedAtMs: Date.now(),
        remoteAddr: req.socket.remoteAddress,
      });
      const cleanupViewer = (): void => {
        this.boxManager.unregisterVncViewer(viewerId);
      };
      socket.on('close', cleanupViewer);
      upstreamSocket.on('close', cleanupViewer);
      socket.on('error', () => {
        cleanupViewer();
        upstreamSocket.destroy();
      });
      upstreamSocket.on('error', () => {
        cleanupViewer();
        socket.destroy();
      });
      if (vncTarget.isHost && vncTarget.vncPassword) {
        void bridgeWebSocketRfbAuth({
          clientSocket: socket,
          clientHead: head,
          upstreamSocket,
          upstreamHead,
          username: vncTarget.vncUsername,
          password: vncTarget.vncPassword,
          onError: (msg) => {
            console.warn(`[rokbot-vnc] Host auto-auth failed: ${msg}`);
          },
        });
      } else {
        if (upstreamHead.length > 0) socket.write(upstreamHead);
        if (head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(socket);
        socket.pipe(upstreamSocket);
      }
    });

    upstreamReq.on('response', (upstreamRes) => {
      socket.write(`HTTP/1.1 ${upstreamRes.statusCode ?? 502} Bad Gateway\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    });

    upstreamReq.on('error', () => {
      if (socket instanceof net.Socket && !socket.destroyed) {
        socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        socket.destroy();
      }
    });

    upstreamReq.end();
  }
}
