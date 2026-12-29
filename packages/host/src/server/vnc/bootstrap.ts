export const BOOTSTRAP_JS: string = `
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
  var currentPhase = hasConnectedOnce ? 'connected' : 'disconnected';`;
