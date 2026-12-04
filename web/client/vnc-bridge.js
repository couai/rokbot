// Runs inside the Bot computer view (noVNC from the Host), on the shell's desktop
// origin. The shell injects it before the page's own scripts and prepends
// `window.__rokbotAppOrigin`. It gives the original VNC preload (vnc-preload.js,
// copied from the user's official download) the Electron functions it expects and
// answers the workspace page, which is the only peer it accepts.
(() => {
  'use strict';
  const appOrigin = window.__rokbotAppOrigin;
  if (!appOrigin || window.parent === window) return;
  const listeners = new Map();
  const post = message => { try { window.parent.postMessage({ rokbotWebview: 1, ...message }, appOrigin); } catch {} };
  // A page whose ticket the Host has forgotten keeps that ticket in noVNC's own URL, so every reconnect
  // is refused and the browser cannot mint another (issue #175). The bridge asks the Host for a retry the
  // first time, naming the window this page shows (`?vnc-bridge=1&token=N`); the answer is the same
  // upgrade's 204 with a `retry` header, and every later socket carries it. A page whose ticket is still
  // in force answers 101 instead, and the bridge stays out of the way.
  const here = (() => { try { return new URL(window.location.href); } catch { return null; } })();
  let retry = null;
  let asking = false;
  const socketUrl = url => {
    try {
      const target = new URL(url, here);
      if (!target.pathname.endsWith('/websockify')) return url;
      const window = here.searchParams.get('token');
      if (window && !target.searchParams.has('token')) target.searchParams.set('token', window);
      if (retry) { if (!target.searchParams.has('retry')) target.searchParams.set('retry', retry); }
      else target.searchParams.set('vnc-bridge', '1');
      return target.href;
    } catch { return url; }
  };
  const Native = window.WebSocket;
  if (typeof Native === 'function') {
    function BridgedSocket(url, protocols) {
      const target = String(url);
      const socket = protocols === undefined ? new Native(target) : new Native(target, protocols);
      if (target.includes('vnc-bridge=1')) {
        asking = true;
        // The Host's notice (main frame) arrives while this socket is still connecting; the first message
        // the socket itself delivers means noVNC reached a working desktop, so no asking is pending any
        // more.
        // noVNC tells a refused upgrade its own way; the Host's retry says the socket is worth reopening.
        socket.addEventListener('message', () => { if (!retry) return; asking = false; try { socket.close(); } catch {} });
      }
      return socket;
    }
    BridgedSocket.prototype = Native.prototype;
    for (const key of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) BridgedSocket[key] = Native[key];
    window.WebSocket = BridgedSocket;
  }
  // The Host's answer to a bridged socket: the retry its next sockets carry. Only a socket the Host
  // could not serve a ticket for is answered this way, and the answer is a token, never a credential.
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== appOrigin) return;
    const message = event.data;
    if (!message || message.rokbotWebview !== 1) return;
    if (message.type === 'vnc-retry' && typeof message.retry === 'string' && !retry) retry = message.retry;
    else if (message.type === 'vnc-retry-none') asking = false;
  });
  const evaluate = code => (0, eval)(code);
  const insertCSS = css => {
    const style = document.createElement('style');
    style.textContent = String(css);
    (document.head ?? document.documentElement).append(style);
    return '';
  };

  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== appOrigin) return;
    const message = event.data;
    if (!message || message.rokbotWebview !== 1) return;
    if (message.type === 'exec') {
      Promise.resolve().then(() => evaluate(message.code)).then(
        value => { try { post({ type: 'result', id: message.id, ok: true, value }); } catch { post({ type: 'result', id: message.id, ok: true, value: null }); } },
        error => post({ type: 'result', id: message.id, ok: false, error: String(error && error.message || error) }));
    } else if (message.type === 'send') {
      for (const listener of [...(listeners.get(message.channel) ?? [])]) {
        try { listener({ sender: null }, ...(Array.isArray(message.args) ? message.args : [])); } catch {}
      }
    } else if (message.type === 'css') {
      insertCSS(message.css);
    }
  });

  const ipcRenderer = {
    on(channel, listener) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(listener);
      return ipcRenderer;
    },
    once(channel, listener) {
      const wrapper = (...args) => { ipcRenderer.off(channel, wrapper); listener(...args); };
      return ipcRenderer.on(channel, wrapper);
    },
    off(channel, listener) { listeners.get(channel)?.delete(listener); return ipcRenderer; },
    removeListener(channel, listener) { return ipcRenderer.off(channel, listener); },
    removeAllListeners(channel) { listeners.delete(channel); return ipcRenderer; },
    sendToHost(channel, ...args) { post({ type: 'ipc', channel, args }); },
    send() {},
    invoke: () => Promise.resolve(null),
  };
  const electron = {
    ipcRenderer,
    // The preload hides the noVNC toolbar and status overlay through insertCSS.
    webFrame: { executeJavaScript: code => Promise.resolve().then(() => evaluate(code)), insertCSS },
    contextBridge: { exposeInMainWorld: (name, api) => { window[name] = api; } },
  };
  window.__rokbotVncPreload = {
    require: name => { if (name === 'electron') return electron; throw new Error(`Cannot find module '${name}'`); },
    process: { type: 'renderer', platform: 'linux', argv: [], env: {}, versions: {} },
  };
  const ready = () => post({ type: 'ready' });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready, { once: true });
  else ready();
})();
