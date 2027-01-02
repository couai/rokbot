import { AGY_REMOTE_MOUNT_PREFIX } from './constants.js';

export function buildAgyMountShimScript(
  mountPrefix = AGY_REMOTE_MOUNT_PREFIX,
  defaultLang = 'zh',
  machineId?: string | null,
): string {
  const safePrefix = JSON.stringify(mountPrefix);
  const safeLang = JSON.stringify(defaultLang === 'en' ? 'en' : 'zh');
  const safeMachine = JSON.stringify(typeof machineId === 'string' ? machineId.trim() : '');
  return `<script>(function(){
  if (window.__rokbotAgyMountShim) return;
  window.__rokbotAgyMountShim = true;
  var BASE = ${safePrefix};
  var DEFAULT_LANG = ${safeLang};

  // Seed default language cookie and sync RokBot theme/lang query params + live postMessage updates
  var INIT_MACHINE = ${safeMachine};
  var inIframe = false;
  try { inIframe = window.self !== window.top; } catch (e) { inIframe = true; }
  var isSecureOrLoopback =
    location.protocol === 'https:' ||
    location.hostname === '127.0.0.1' ||
    location.hostname === 'localhost' ||
    location.hostname === '[::1]';
  var upgradeIframeCookie = function (raw) {
    if (!inIframe || !isSecureOrLoopback || typeof raw !== 'string') return raw;
    var s = raw.replace(/;\\s*SameSite=[^;]*/gi, '');
    s += '; SameSite=None';
    if (!/;\\s*Secure\\b/i.test(s)) s += '; Secure';
    return s;
  };
  var cookieSameSite = (inIframe && isSecureOrLoopback) ? '; SameSite=None; Secure' : '; SameSite=Lax';
  if (inIframe && isSecureOrLoopback) {
    try {
      var cookieDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
      if (cookieDesc && cookieDesc.get && cookieDesc.set && cookieDesc.configurable) {
        Object.defineProperty(document, 'cookie', {
          configurable: true,
          enumerable: true,
          get: function () { return cookieDesc.get.call(this); },
          set: function (val) { return cookieDesc.set.call(this, upgradeIframeCookie(String(val))); }
        });
      }
    } catch (e) {}
  }
  function applyBootTheme(theme) {
    if (theme !== 'dark' && theme !== 'light') return;
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle('dark', theme === 'dark');
    document.documentElement.style.colorScheme = theme;
    var bg = theme === 'dark' ? '#0f1115' : '#f5f5f7';
    var fg = theme === 'dark' ? '#d1d5db' : '#374151';
    var styleId = 'rokbot-agy-theme-boot';
    var styleEl = document.getElementById(styleId);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = styleId;
      (document.head || document.documentElement).appendChild(styleEl);
    }
    styleEl.textContent =
      'html,body,#root{background:' + bg + '!important;color:' + fg + '!important;}' +
      '#__agy_boot{background:' + bg + '!important;color:' + fg + '!important;}';
  }
  try {
    var initParams = new URL(location.href).searchParams;
    INIT_MACHINE = initParams.get('machine') || INIT_MACHINE;
    var initTheme = initParams.get('theme') || initParams.get('hostTheme');
    if (initTheme === 'dark' || initTheme === 'light') {
      applyBootTheme(initTheme);
    }
    var initLang = initParams.get('lang');
    var effectiveLang = (initLang === 'en' || initLang === 'zh') ? initLang : DEFAULT_LANG;
    if (initLang === 'en' || initLang === 'zh' || !/(?:^|;\\s*)agy_lang=(?:en|zh)\\b/.test(document.cookie || '')) {
      document.cookie = 'agy_lang=' + effectiveLang + '; Path=' + BASE + cookieSameSite + '; Max-Age=31536000';
      document.cookie = 'agy_lang=' + effectiveLang + '; Path=/' + cookieSameSite + '; Max-Age=31536000';
    }
    window.addEventListener('message', function (ev) {
      var d = ev && ev.data;
      if (!d || d.type !== 'rokbot:theme') return;
      if (d.theme === 'dark' || d.theme === 'light') {
        applyBootTheme(d.theme);
      }
      if (d.lang === 'en' || d.lang === 'zh') {
        document.cookie = 'agy_lang=' + d.lang + '; Path=' + BASE + cookieSameSite + '; Max-Age=31536000';
        document.cookie = 'agy_lang=' + d.lang + '; Path=/' + cookieSameSite + '; Max-Age=31536000';
      }
    });
  } catch (e) {}

  // Save unbound/native history methods BEFORE wrapping so we can strip/restore BASE cleanly.
  var origPushState = window.history && window.history.pushState ? window.history.pushState.bind(window.history) : null;
  var origReplaceState = window.history && window.history.replaceState ? window.history.replaceState.bind(window.history) : null;

  function stripBase(p) {
    if (typeof p !== 'string' || !p) return '/';
    if (p === BASE) return '/';
    if (p.indexOf(BASE + '/') === 0) return p.slice(BASE.length) || '/';
    return p;
  }

  var isEmbeddedSurface = false;
  try {
    var ua = navigator.userAgent || '';
    isEmbeddedSurface = (window.self !== window.top) ||
      Boolean(window.WebViewDownloadBridge) ||
      Boolean(window.webkit && window.webkit.messageHandlers) ||
      /RokBot|Android|iPhone|iPad|iPod/i.test(ua) ||
      ua.indexOf('; wv)') >= 0;
  } catch (e) {
    isEmbeddedSurface = true;
  }

  // Strip one-time ?ticket=... AND handoff query params AND the BASE mount prefix before Antigravity's router boots
  // so it sees '/' instead of '/plugins/agy-remote/' (avoiding '/plugins/:id' route mismatch).
  var INIT_HANDOFF_PROMPT = '';
  var INIT_HANDOFF_ID = '';
  try {
    var cur = new URL(location.href);
    INIT_HANDOFF_PROMPT = cur.searchParams.get('prompt') || '';
    INIT_HANDOFF_ID = cur.searchParams.get('handoffId') || '';
    cur.searchParams.delete('ticket');
    cur.searchParams.delete('prompt');
    cur.searchParams.delete('handoffId');
    var appPath = stripBase(cur.pathname);
    var clean = appPath + (cur.search || '') + (cur.hash || '');
    if (origReplaceState) {
      origReplaceState(window.history.state, '', clean);
    }
  } catch (e) {}

  // RokBot Handoff auto-prefill + resilient floating banner fallback
  var lastPrefillKey = '';
  var activePrefillPrompt = '';
  var activePrefillId = '';
  var prefillObserver = null;
  var prefillTimer = null;

  function findComposerInput() {
    var candidates = [];
    var tas = document.querySelectorAll('textarea:not([disabled]):not([readonly])');
    for (var i = 0; i < tas.length; i++) {
      var r = tas[i].getBoundingClientRect();
      if (r.width >= 80 && r.height >= 20) candidates.push(tas[i]);
    }
    if (candidates.length > 0) return candidates[candidates.length - 1];
    var ces = document.querySelectorAll('[contenteditable="true"][role="textbox"], [contenteditable="true"]');
    for (var j = 0; j < ces.length; j++) {
      var rc = ces[j].getBoundingClientRect();
      if (rc.width >= 80 && rc.height >= 20) candidates.push(ces[j]);
    }
    return candidates.length > 0 ? candidates[candidates.length - 1] : null;
  }

  function fillComposerElement(el, text) {
    if (!el || !text) return false;
    try {
      el.focus();
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        var setter = Object.getOwnPropertyDescriptor(proto, 'value');
        if (setter && setter.set) setter.set.call(el, text);
        else el.value = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
      if (el.isContentEditable) {
        var sel = window.getSelection();
        var range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
        var ok = false;
        try { ok = document.execCommand('insertText', false, text); } catch (e) {}
        if (!ok) {
          el.textContent = text;
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        }
        return true;
      }
    } catch (e) {}
    return false;
  }

  function removeHandoffBanner() {
    var old = document.getElementById('rokbot-handoff-bar');
    if (old && old.parentNode) old.parentNode.removeChild(old);
  }

  function showHandoffBanner(prompt, handoffId, filled) {
    try {
      if (!document.body) return;
      removeHandoffBanner();
      var bar = document.createElement('div');
      bar.id = 'rokbot-handoff-bar';
      var isDark = document.documentElement.classList.contains('dark') || document.documentElement.dataset.theme === 'dark';
      bar.setAttribute('style', [
        'position:fixed',
        'top:12px',
        'right:12px',
        'z-index:2147483000',
        'display:flex',
        'align-items:center',
        'gap:8px',
        'max-width:min(460px,calc(100vw - 24px))',
        'padding:8px 10px',
        'border-radius:12px',
        'font:12.5px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif',
        'box-shadow:0 8px 28px rgba(0,0,0,.18)',
        'border:1px solid ' + (isDark ? 'rgba(255,255,255,.16)' : 'rgba(0,0,0,.12)'),
        'background:' + (isDark ? 'rgba(24,27,34,.96)' : 'rgba(255,255,255,.97)'),
        'color:' + (isDark ? '#f3f4f6' : '#111827'),
      ].join(';'));

      var label = document.createElement('span');
      label.textContent = (filled ? '已填入交接上下文' : '交接上下文已就绪') + (handoffId ? ' (' + handoffId + ')' : '');
      label.setAttribute('style', 'font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;');

      var btnStyle = 'appearance:none;border:none;border-radius:8px;padding:4px 9px;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap;';
      var fillBtn = document.createElement('button');
      fillBtn.type = 'button';
      fillBtn.textContent = '填入输入框';
      fillBtn.setAttribute('style', btnStyle + 'background:#2563eb;color:#fff;');
      fillBtn.onclick = function () {
        var el = findComposerInput();
        if (el && fillComposerElement(el, prompt)) {
          label.textContent = '已填入交接上下文' + (handoffId ? ' (' + handoffId + ')' : '');
        }
      };

      var copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.textContent = '复制';
      copyBtn.setAttribute('style', btnStyle + 'background:' + (isDark ? 'rgba(255,255,255,.12)' : 'rgba(0,0,0,.08)') + ';color:inherit;');
      copyBtn.onclick = function () {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(prompt).then(function () { copyBtn.textContent = '已复制'; });
          } else {
            var tmp = document.createElement('textarea');
            tmp.value = prompt;
            document.body.appendChild(tmp);
            tmp.select();
            document.execCommand('copy');
            document.body.removeChild(tmp);
            copyBtn.textContent = '已复制';
          }
        } catch (e) {}
      };

      var closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.setAttribute('style', btnStyle + 'background:transparent;color:inherit;opacity:.7;padding:2px 6px;font-size:15px;');
      closeBtn.onclick = removeHandoffBanner;

      bar.appendChild(label);
      bar.appendChild(fillBtn);
      bar.appendChild(copyBtn);
      bar.appendChild(closeBtn);
      document.body.appendChild(bar);
    } catch (e) {}
  }

  function stopPrefillWatch() {
    if (prefillObserver) { try { prefillObserver.disconnect(); } catch (e) {} prefillObserver = null; }
    if (prefillTimer) { clearInterval(prefillTimer); prefillTimer = null; }
  }

  function applyRokbotPrefill(prompt, handoffId, nonce) {
    if (!prompt || typeof prompt !== 'string') return;
    var key = String(nonce || '') + '|' + String(handoffId || '') + '|' + prompt.slice(0, 64);
    if (key && key === lastPrefillKey) return;
    lastPrefillKey = key;
    activePrefillPrompt = prompt;
    activePrefillId = String(handoffId || '');
    stopPrefillWatch();

    var tryFill = function () {
      var el = findComposerInput();
      if (el && fillComposerElement(el, activePrefillPrompt)) {
        stopPrefillWatch();
        showHandoffBanner(activePrefillPrompt, activePrefillId, true);
        return true;
      }
      return false;
    };

    if (tryFill()) return;
    showHandoffBanner(activePrefillPrompt, activePrefillId, false);
    var startedAt = Date.now();
    try {
      prefillObserver = new MutationObserver(function () {
        if (tryFill()) return;
        if (Date.now() - startedAt > 8000) stopPrefillWatch();
      });
      if (document.documentElement) {
        prefillObserver.observe(document.documentElement, { childList: true, subtree: true });
      }
    } catch (e) {}
    prefillTimer = setInterval(function () {
      if (tryFill() || Date.now() - startedAt > 8000) stopPrefillWatch();
    }, 350);
  }

  window.addEventListener('message', function (ev) {
    var d = ev && ev.data;
    if (!d || d.type !== 'rokbot:prefill-prompt') return;
    if (typeof d.prompt === 'string' && d.prompt.trim()) {
      applyRokbotPrefill(d.prompt, d.handoffId || '', d.nonce || Date.now());
    }
  });

  if (INIT_HANDOFF_PROMPT) {
    var bootPrefill = function () { applyRokbotPrefill(INIT_HANDOFF_PROMPT, INIT_HANDOFF_ID, 'init'); };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { setTimeout(bootPrefill, 150); }, { once: true });
    } else {
      setTimeout(bootPrefill, 150);
    }
  }

  // Keep browser Back/Forward aligned with the SPA router's unprefixed routes.
  window.addEventListener('popstate', function () {
    try {
      if (origReplaceState && (location.pathname === BASE || location.pathname.indexOf(BASE + '/') === 0)) {
        var stripped = stripBase(location.pathname) + (location.search || '') + (location.hash || '');
        origReplaceState(window.history.state, '', stripped);
        if (!isEmbeddedSurface) {
          Promise.resolve().then(function () {
            try {
              var now = location.pathname + (location.search || '') + (location.hash || '');
              var prefixed = prefixPath(now);
              if (prefixed !== now) origReplaceState(window.history.state, '', prefixed);
            } catch (e) {}
          });
        }
      }
    } catch (e) {}
  });

  function prefixPath(p) {
    if (typeof p !== 'string' || !p) return p;
    if (p.charAt(0) !== '/' || p.indexOf('//') === 0) return p;
    if (p === BASE || p.indexOf(BASE + '/') === 0 || p.indexOf(BASE + '?') === 0) return p;
    return BASE + p;
  }

  function appendMachine(p) {
    if (!INIT_MACHINE || typeof p !== 'string' || !p) return p;
    var hashIdx = p.indexOf('#');
    var basePart = hashIdx >= 0 ? p.slice(0, hashIdx) : p;
    var hashPart = hashIdx >= 0 ? p.slice(hashIdx) : '';
    if (basePart !== BASE && basePart.indexOf(BASE + '/') !== 0 && basePart.indexOf(BASE + '?') !== 0) {
      return p;
    }
    if (/[?&]machine=/.test(basePart)) return p;
    return basePart + (basePart.indexOf('?') >= 0 ? '&' : '?') + 'machine=' + encodeURIComponent(INIT_MACHINE) + hashPart;
  }

  function mapUrl(u) {
    try {
      if (typeof u !== 'string' || !u) return null;
      if (/^(?:data:|blob:|mailto:|tel:|javascript:|#)/i.test(u)) return null;
      if (u.charAt(0) === '/' && u.indexOf('//') !== 0) {
        var np = appendMachine(prefixPath(u));
        return np !== u ? np : null;
      }
      var abs = new URL(u, location.href);
      if (abs.origin === location.origin) {
        var origRel = abs.pathname + abs.search + abs.hash;
        var mapped = appendMachine(prefixPath(origRel));
        if (mapped !== origRel) {
          return location.origin + mapped;
        }
      }
    } catch (e) {}
    return null;
  }

  function mapWsUrl(u) {
    try {
      var abs = new URL(String(u), location.href);
      var wsProto = (abs.protocol === 'ws:' || abs.protocol === 'wss:')
        ? abs.protocol
        : (abs.protocol === 'https:' ? 'wss:' : (abs.protocol === 'http:' ? 'ws:' : ''));
      if (wsProto && abs.host === location.host) {
        var origRel = abs.pathname + abs.search + abs.hash;
        var mapped = appendMachine(prefixPath(origRel));
        if (mapped !== origRel || wsProto !== abs.protocol) {
          return wsProto + '//' + abs.host + mapped;
        }
      }
    } catch (e) {}
    return null;
  }

  function patchSrcdoc(v) {
    try {
      var s = typeof v === 'string' ? v : String(v || '');
      return s
        .replace(/(["'])\\/__agy_brain\\//g, '$1' + BASE + '/__agy_brain/')
        .replace(/(["'])\\/__lan\\//g, '$1' + BASE + '/__lan/');
    } catch (e) {
      return v;
    }
  }

  function patchProp(Ctor, prop, transform) {
    try {
      if (!Ctor || !Ctor.prototype) return;
      var d = Object.getOwnPropertyDescriptor(Ctor.prototype, prop);
      if (!d || !d.set) return;
      Object.defineProperty(Ctor.prototype, prop, {
        get: d.get,
        set: function (v) {
          return d.set.call(this, transform(v));
        },
        configurable: true
      });
    } catch (e) {}
  }

  var rewriteVal = function (v) { var n = mapUrl(String(v)); return n || v; };
  patchProp(window.HTMLImageElement, 'src', rewriteVal);
  patchProp(window.HTMLScriptElement, 'src', rewriteVal);
  patchProp(window.HTMLLinkElement, 'href', rewriteVal);
  patchProp(window.HTMLMediaElement, 'src', rewriteVal);
  patchProp(window.HTMLSourceElement, 'src', rewriteVal);
  patchProp(window.HTMLIFrameElement, 'src', rewriteVal);
  patchProp(window.HTMLTrackElement, 'src', rewriteVal);
  patchProp(window.HTMLObjectElement, 'data', rewriteVal);
  patchProp(window.HTMLEmbedElement, 'src', rewriteVal);
  patchProp(window.HTMLIFrameElement, 'srcdoc', patchSrcdoc);

  try {
    var origSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (k, v) {
      var kl = String(k).toLowerCase();
      if (kl === 'srcdoc') return origSetAttr.call(this, k, patchSrcdoc(v));
      if (kl === 'src' || kl === 'href' || kl === 'poster' || kl === 'data' || kl === 'action') {
        var n = mapUrl(String(v));
        if (n) v = n;
      }
      return origSetAttr.call(this, k, v);
    };
  } catch (e) {}

  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      try {
        if (typeof input === 'string') {
          var nf = mapUrl(input);
          if (nf) return origFetch.call(window, nf, init);
        } else if (typeof URL !== 'undefined' && input instanceof URL) {
          var nu = mapUrl(input.href);
          if (nu) return origFetch.call(window, nu, init);
        } else if (typeof Request !== 'undefined' && input instanceof Request) {
          var nr = mapUrl(input.url);
          if (nr) {
            var methodUpper = String((init && init.method) || input.method || 'GET').toUpperCase();
            var hasInitBody = Boolean(init && init.body !== undefined);
            var buildInit = function (bodyOverride) {
              var opts = {
                method: (init && init.method) || input.method,
                headers: (init && init.headers) || input.headers,
                credentials: (init && init.credentials) || input.credentials,
                cache: (init && init.cache) || input.cache,
                redirect: (init && init.redirect) || input.redirect,
                referrer: (init && init.referrer) || input.referrer,
                referrerPolicy: (init && init.referrerPolicy) || input.referrerPolicy,
                integrity: (init && init.integrity) || input.integrity,
                keepalive: (init && init.keepalive !== undefined) ? init.keepalive : input.keepalive,
                signal: (init && init.signal) || input.signal
              };
              var mode = (init && init.mode) || input.mode;
              if (mode && mode !== 'navigate') opts.mode = mode;
              if (bodyOverride !== undefined) opts.body = bodyOverride;
              else if (hasInitBody) opts.body = init.body;
              return opts;
            };
            if (hasInitBody || methodUpper === 'GET' || methodUpper === 'HEAD' || input.body === null) {
              return origFetch.call(window, new Request(nr, buildInit(undefined)));
            }
            // Buffer Request.body before cloning onto the rewritten URL so Chromium WebView
            // does not treat it as a ReadableStream upload (which rejects on HTTP/1.1).
            return input.clone().arrayBuffer().then(function (buf) {
              return origFetch.call(window, new Request(nr, buildInit(buf)));
            }, function () {
              return origFetch.call(window, new Request(nr, input), init);
            });
          }
        }
      } catch (e) {}
      return origFetch.apply(window, arguments);
    };
  }

  var OrigXHR = window.XMLHttpRequest;
  if (OrigXHR && OrigXHR.prototype && OrigXHR.prototype.open) {
    var origOpen = OrigXHR.prototype.open;
    OrigXHR.prototype.open = function () {
      try {
        if (typeof arguments[1] === 'string') {
          var nx = mapUrl(arguments[1]);
          if (nx) arguments[1] = nx;
        }
      } catch (e) {}
      return origOpen.apply(this, arguments);
    };
  }

  var OrigES = window.EventSource;
  if (OrigES) {
    var WrappedES = function (url, conf) {
      try {
        var nes = mapUrl(String(url));
        if (nes) url = nes;
      } catch (e) {}
      return conf !== undefined ? new OrigES(url, conf) : new OrigES(url);
    };
    WrappedES.prototype = OrigES.prototype;
    WrappedES.CONNECTING = OrigES.CONNECTING;
    WrappedES.OPEN = OrigES.OPEN;
    WrappedES.CLOSED = OrigES.CLOSED;
    window.EventSource = WrappedES;
  }

  var OrigWS = window.WebSocket;
  if (OrigWS) {
    var WrappedWS = function (url, protos) {
      try {
        var nw = mapWsUrl(url);
        if (nw) url = nw;
      } catch (e) {}
      return protos !== undefined ? new OrigWS(url, protos) : new OrigWS(url);
    };
    WrappedWS.prototype = OrigWS.prototype;
    WrappedWS.CONNECTING = OrigWS.CONNECTING;
    WrappedWS.OPEN = OrigWS.OPEN;
    WrappedWS.CLOSING = OrigWS.CLOSING;
    WrappedWS.CLOSED = OrigWS.CLOSED;
    window.WebSocket = WrappedWS;
  }

  var OrigWorker = window.Worker;
  if (OrigWorker) {
    var WrappedWorker = function (scriptURL, options) {
      try {
        var rawUrl = (typeof URL !== 'undefined' && scriptURL instanceof URL) ? scriptURL.href : String(scriptURL);
        var nw = mapUrl(rawUrl);
        if (nw) scriptURL = nw;
      } catch (e) {}
      return options !== undefined ? new OrigWorker(scriptURL, options) : new OrigWorker(scriptURL);
    };
    WrappedWorker.prototype = OrigWorker.prototype;
    window.Worker = WrappedWorker;
  }

  if (navigator.serviceWorker && navigator.serviceWorker.register) {
    var origSwReg = navigator.serviceWorker.register.bind(navigator.serviceWorker);
    navigator.serviceWorker.register = function (scriptUrl, opts) {
      try {
        var mappedScript = mapUrl(String(scriptUrl)) || scriptUrl;
        var nextOpts = opts ? Object.assign({}, opts) : {};
        nextOpts.scope = BASE + '/';
        return origSwReg(mappedScript, nextOpts);
      } catch (e) {
        return origSwReg(scriptUrl, opts);
      }
    };
  }

  try {
    function normalizeHistoryUrl(url) {
      if (url === undefined || url === null) return url;
      var s = String(url);
      if (isEmbeddedSurface) {
        if (s === BASE || s.indexOf(BASE + '/') === 0) return stripBase(s);
        try {
          var parsed = new URL(s, location.href);
          if (parsed.origin === location.origin && (parsed.pathname === BASE || parsed.pathname.indexOf(BASE + '/') === 0)) {
            return stripBase(parsed.pathname) + (parsed.search || '') + (parsed.hash || '');
          }
        } catch (e) {}
        return url;
      }
      return mapUrl(s) || url;
    }
    if (origPushState) {
      window.history.pushState = function (state, title, url) {
        return origPushState(state, title, normalizeHistoryUrl(url));
      };
    }
    if (origReplaceState) {
      window.history.replaceState = function (state, title, url) {
        return origReplaceState(state, title, normalizeHistoryUrl(url));
      };
    }
  } catch (e) {}

  // Restore BASE prefix in top-level desktop address bar only after Antigravity finishes booting,
  // so F5 stays mounted without racing the SPA router or breaking embedded mobile WebViews/iframes.
  if (!isEmbeddedSurface) {
    window.addEventListener('load', function () {
      var attempts = 0;
      var maxAttempts = 67; // ~20s at 300ms
      var restorePrefix = function () {
        try {
          if (!origReplaceState) return;
          if (location.pathname === BASE || location.pathname.indexOf(BASE + '/') === 0) return;
          var now = location.pathname + (location.search || '') + (location.hash || '');
          var prefixed = prefixPath(now);
          if (prefixed !== now) origReplaceState(window.history.state, '', prefixed);
        } catch (e) {}
      };
      var pollBoot = function () {
        attempts++;
        var bootEl = document.getElementById('__agy_boot');
        var rootEl = document.getElementById('root');
        var rootReady = Boolean(rootEl && rootEl.childElementCount > 0);
        if (!bootEl && rootReady) {
          setTimeout(restorePrefix, 1000);
          return;
        }
        if (attempts < maxAttempts) {
          setTimeout(pollBoot, 300);
        }
      };
      setTimeout(pollBoot, 300);
    });
  }

  try {
    var origWinOpen = window.open;
    if (origWinOpen) {
      window.open = function (u, t, f) {
        var mapped = typeof u === 'string' ? mapUrl(u) : null;
        return origWinOpen.call(window, mapped || u, t, f);
      };
    }
  } catch (e) {}

  try {
    var origAnchorClick = window.HTMLAnchorElement && window.HTMLAnchorElement.prototype && window.HTMLAnchorElement.prototype.click;
    if (origAnchorClick) {
      window.HTMLAnchorElement.prototype.click = function () {
        try {
          var rawHref = this.getAttribute('href');
          if (rawHref) {
            var mappedHref = mapUrl(rawHref);
            if (mappedHref && mappedHref !== rawHref) {
              origSetAttr.call(this, 'href', mappedHref);
            }
          }
        } catch (e) {}
        return origAnchorClick.apply(this, arguments);
      };
    }
    document.addEventListener('click', function (ev) {
      try {
        var target = ev.target;
        var a = target && target.closest ? target.closest('a[href]') : null;
        if (!a) return;
        if (a.hasAttribute('download') || a.getAttribute('target') === '_blank') {
          var rawHref = a.getAttribute('href');
          if (rawHref) {
            var mappedHref = mapUrl(rawHref);
            if (mappedHref && mappedHref !== rawHref) {
              origSetAttr.call(a, 'href', mappedHref);
            }
          }
        }
      } catch (e) {}
    }, true);
  } catch (e) {}

  try {
    if (navigator.sendBeacon) {
      var origSendBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function (url, data) {
        try {
          var mappedBeacon = typeof url === 'string' ? mapUrl(url) : null;
          return origSendBeacon(mappedBeacon || url, data);
        } catch (e) {
          return origSendBeacon(url, data);
        }
      };
    }
  } catch (e) {}

  try {
    document.addEventListener('submit', function (ev) {
      var form = ev.target;
      if (!form || form.tagName !== 'FORM') return;
      var act = form.getAttribute('action');
      if (act && act.charAt(0) === '/') {
        var mapped = prefixPath(act);
        if (mapped !== act) form.setAttribute('action', mapped);
      }
    }, true);
  } catch (e) {}
})();</script>`;
}
