import { randomBytes } from 'node:crypto';
import * as esbuild from 'esbuild';

/**
 * Cleanroom `.canvas.tsx` compiler & two-layer sandboxed canvas shell renderer.
 *
 * Uses `esbuild` to transpile interactive React/TSX canvas apps with an embedded
 * virtual `rokbot/canvas` runtime SDK (theme, resize, postMessage bridge, card helpers)
 * into a self-contained script inside a CSP-nonced `sandbox allow-scripts` iframe.
 */

const VIRTUAL_ROKBOT_CANVAS_SDK = `
const state = {
  theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
  canvasId: document.documentElement.dataset.canvasId || '',
};

let _hooks = [];
let _hookIdx = 0;
let _pendingEffects = [];
let _activeRender = null;
let _renderQueued = false;

function scheduleRerender() {
  if (!_activeRender || _renderQueued) return;
  _renderQueued = true;
  queueMicrotask(() => {
    _renderQueued = false;
    if (_activeRender) _activeRender();
  });
}

export function _nextHookSlot(initFn) {
  const idx = _hookIdx++;
  if (!(idx in _hooks)) _hooks[idx] = initFn();
  return _hooks[idx];
}

export function _scheduleEffect(fn) {
  _pendingEffects.push(fn);
}

export function _notifyRerender() {
  scheduleRerender();
}

export function getTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

export function onThemeChange(cb) {
  const handler = (ev) => {
    if (ev && ev.data && ev.data.type === 'rokbot:canvas:theme') {
      const next = ev.data.theme === 'dark' ? 'dark' : 'light';
      document.documentElement.dataset.theme = next;
      state.theme = next;
      cb(next);
    }
  };
  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}

export function emitEvent(name, payload = {}) {
  try {
    window.parent.postMessage({ type: 'rokbot:canvas:event', canvasId: state.canvasId, name, payload }, '*');
  } catch {}
}

export function setTitle(title) {
  document.title = String(title || 'Canvas');
  emitEvent('title', { title: document.title });
}

export function h(tag, props, ...children) {
  if (typeof tag === 'function') return tag({ ...(props || {}), children });
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (k === 'style' && v && typeof v === 'object') {
        Object.assign(el.style, v);
      } else if (k === 'ref' && v && typeof v === 'object') {
        v.current = el;
      } else if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === 'className') {
        el.className = String(v);
      } else if (k === 'htmlFor') {
        el.setAttribute('for', String(v));
      } else if (k === 'value' && ('value' in el)) {
        el.value = v == null ? '' : String(v);
      } else if (k === 'checked' && ('checked' in el)) {
        el.checked = Boolean(v);
      } else if (v !== false && v !== null && v !== undefined) {
        el.setAttribute(k, v === true ? '' : String(v));
      }
    }
  }
  const flat = children.flat(Infinity);
  for (const c of flat) {
    if (c === null || c === undefined || c === false || c === true) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export const Fragment = ({ children }) => {
  const frag = document.createDocumentFragment();
  for (const c of (children || []).flat(Infinity)) {
    if (c === null || c === undefined || c === false || c === true) continue;
    frag.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return frag;
};

export function mount(rootSelectorOrEl, nodeOrFn) {
  const root = typeof rootSelectorOrEl === 'string'
    ? document.querySelector(rootSelectorOrEl)
    : rootSelectorOrEl;
  if (!root) return;
  _hooks = [];
  const render = () => {
    _hookIdx = 0;
    _pendingEffects = [];
    const vnode = typeof nodeOrFn === 'function' ? nodeOrFn() : nodeOrFn;
    root.innerHTML = '';
    if (vnode instanceof Node) root.appendChild(vnode);
    else if (vnode != null) root.textContent = String(vnode);
    const effects = _pendingEffects.splice(0, _pendingEffects.length);
    for (const fx of effects) {
      try { fx(); } catch {}
    }
  };
  _activeRender = render;
  render();
  onThemeChange(() => render());
}

export default { getTheme, onThemeChange, emitEvent, setTitle, h, Fragment, mount };
`;

const VIRTUAL_REACT_RUNTIME = `
import {
  h,
  Fragment,
  mount,
  _nextHookSlot,
  _scheduleEffect,
  _notifyRerender,
} from 'rokbot/canvas';
export { h, Fragment, mount };
export const createElement = h;

function depsEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

export function useState(init) {
  const slot = _nextHookSlot(() => ({
    value: typeof init === 'function' ? init() : init,
  }));
  const setState = (next) => {
    const resolved = typeof next === 'function' ? next(slot.value) : next;
    if (!Object.is(resolved, slot.value)) {
      slot.value = resolved;
      _notifyRerender();
    }
  };
  return [slot.value, setState];
}

export function useReducer(reducer, initArg, initFn) {
  const slot = _nextHookSlot(() => ({
    value: initFn ? initFn(initArg) : initArg,
  }));
  const dispatch = (action) => {
    const next = reducer(slot.value, action);
    if (!Object.is(next, slot.value)) {
      slot.value = next;
      _notifyRerender();
    }
  };
  return [slot.value, dispatch];
}

export function useEffect(effect, deps) {
  const slot = _nextHookSlot(() => ({ deps: undefined, cleanup: undefined, mounted: false }));
  const shouldRun = !slot.mounted || deps === undefined || !depsEqual(slot.deps, deps);
  if (shouldRun) {
    slot.deps = deps;
    slot.mounted = true;
    _scheduleEffect(() => {
      if (typeof slot.cleanup === 'function') {
        try { slot.cleanup(); } catch {}
      }
      const res = effect();
      slot.cleanup = typeof res === 'function' ? res : undefined;
    });
  }
}

export function useMemo(fn, deps) {
  const slot = _nextHookSlot(() => ({ deps: undefined, value: undefined, init: false }));
  if (!slot.init || deps === undefined || !depsEqual(slot.deps, deps)) {
    slot.value = fn();
    slot.deps = deps;
    slot.init = true;
  }
  return slot.value;
}

export function useCallback(fn, deps) {
  return useMemo(() => fn, deps);
}

export function useRef(init) {
  return _nextHookSlot(() => ({ current: init }));
}

export default { h, Fragment, createElement, mount, useState, useReducer, useEffect, useMemo, useCallback, useRef };
`;

export async function compileCanvasTsx(source: string, title = 'Interactive Canvas'): Promise<{
  html: string;
  js: string;
  warnings: string[];
}> {
  const injectedPrelude =
    "import { h as __rok_h, Fragment as __rok_Fragment, mount as __rok_mount } from 'rokbot/canvas';\n" +
    "if (typeof window !== 'undefined') { window.__rokCanvasMount = __rok_mount; window.__rokCanvasH = __rok_h; }\n";
  const result = await esbuild.build({
    stdin: {
      contents: `${injectedPrelude}${source}`,
      loader: 'tsx',
      resolveDir: '/__rokbot_virtual_canvas__',
      sourcefile: 'App.canvas.tsx',
    },
    nodePaths: [],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: '__RokCanvasExports',
    platform: 'browser',
    target: 'es2022',
    jsx: 'transform',
    jsxFactory: '__rok_h',
    jsxFragment: '__rok_Fragment',
    plugins: [
      {
        name: 'rokbot-canvas-virtual',
        setup(build) {
          build.onResolve({ filter: /^(rokbot\/canvas|react|react-dom)$/ }, (args) => ({
            path: args.path,
            namespace: 'rokbot-canvas-sdk',
          }));
          build.onResolve({ filter: /.*/ }, (args) => ({
            errors: [
              {
                text: `Forbidden import in canvas source: ${args.path}`,
              },
            ],
          }));
          build.onLoad({ filter: /.*/, namespace: 'rokbot-canvas-sdk' }, (args) => {
            if (args.path === 'rokbot/canvas') {
              return { contents: VIRTUAL_ROKBOT_CANVAS_SDK, loader: 'js' };
            }
            return { contents: VIRTUAL_REACT_RUNTIME, loader: 'js' };
          });
        },
      },
    ],
  });

  const compiledBundle = result.outputFiles?.[0]?.text ?? '';
  const js = `${compiledBundle}\n;(function(){try{var r=document.getElementById('root');if(r&&!r.hasChildNodes()&&typeof __RokCanvasExports==='object'&&__RokCanvasExports&&typeof window.__rokCanvasMount==='function'&&typeof window.__rokCanvasH==='function'){var Comp=__RokCanvasExports.default||__RokCanvasExports.App;if(typeof Comp==='function'){window.__rokCanvasMount('#root',function(){return window.__rokCanvasH(Comp,null);});}}}catch{}})();`;
  const safeTitle = escapeHtml(title);
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>
  html,body{margin:0;padding:0;min-height:100%;font-family:system-ui,-apple-system,sans-serif;}
  html[data-theme="dark"],html[data-theme="dark"] body{background:#141414;color:#F5F5F7;}
  html[data-theme="light"],html[data-theme="light"] body{background:#FCFCFC;color:#141414;}
</style>
</head>
<body>
<div id="root"></div>
<script>${js.replace(/<\/script>/gi, '<\\/script>')}</script>
</body>
</html>`;

  return {
    html,
    js,
    warnings: result.warnings.map((w) => w.text),
  };
}

function escapeHtml(s: string): string {
  return s.replace(/[<>&"]/g, (ch) =>
    ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '&' ? '&amp;' : '&quot;',
  );
}

/** Inner sandboxed frame HTML + CSP header (`sandbox allow-scripts`, per-render nonce). */
export function renderSandboxedCanvasFrame(
  rawHtml: string,
  title: string,
  theme: 'light' | 'dark',
  canvasId = '',
): { html: string; csp: string } {
  const nonce = randomBytes(16).toString('base64');
  const withNonce = rawHtml.replace(/<script\b(?![^>]*\bnonce=)([^>]*)>/gi, `<script nonce="${nonce}"$1>`);
  const safeTitle = escapeHtml(title);
  const safeId = escapeHtml(canvasId);
  const bg = theme === 'dark' ? '#141414' : '#FCFCFC';
  const fg = theme === 'dark' ? '#F5F5F7' : '#141414';
  const hasDocShell = /<!doctype|<html\b/i.test(withNonce);
  const html = hasDocShell
    ? withNonce.replace(/<html\b([^>]*)>/i, `<html$1 data-theme="${theme}" data-canvas-id="${safeId}">`)
    : `<!doctype html>
<html lang="en" data-theme="${theme}" data-canvas-id="${safeId}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>html,body{margin:0;padding:0;background:${bg};color:${fg};font-family:system-ui,-apple-system,sans-serif;}</style>
</head>
<body>${withNonce}</body>
</html>`;
  const csp =
    `sandbox allow-scripts; default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; ` +
    `img-src 'self' data: blob:; media-src 'self' data: blob:; font-src data:; connect-src 'none'; form-action 'none'; ` +
    `base-uri 'none'; frame-ancestors 'self'`;
  return { html, csp };
}

/** Two-layer outer shell HTML that hosts `<iframe sandbox="allow-scripts" src=".../frame">`. */
export function renderCanvasShellHtml(params: {
  title: string;
  frameSrc: string;
  theme: 'light' | 'dark';
  version?: number;
}): string {
  const safeTitle = escapeHtml(params.title || 'Canvas');
  const safeSrc = escapeHtml(params.frameSrc);
  const bg = params.theme === 'dark' ? '#0e0f12' : '#f7f8fa';
  const border = params.theme === 'dark' ? '#262932' : '#e5e7eb';
  const fg = params.theme === 'dark' ? '#f3f4f6' : '#111827';
  const verBadge = params.version ? `v${params.version}` : '';
  return `<!doctype html>
<html lang="en" data-theme="${params.theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<style>
  html,body{margin:0;padding:0;height:100%;display:flex;flex-direction:column;background:${bg};color:${fg};font-family:system-ui,-apple-system,sans-serif}
  header{display:flex;align-items:center;justify-content:space-between;padding:8px 14px;border-bottom:1px solid ${border};font-size:13px;font-weight:600}
  iframe{flex:1;width:100%;border:0;display:block}
</style>
</head>
<body>
<header><span>${safeTitle}</span><span>${escapeHtml(verBadge)}</span></header>
<iframe sandbox="allow-scripts" src="${safeSrc}" title="${safeTitle}"></iframe>
</body>
</html>`;
}
