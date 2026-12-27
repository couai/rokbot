import fs from 'node:fs';
import path from 'node:path';

export interface VncEmbedBridgeAssets {
  css: string;
  script: string;
}

export const DEFAULT_VNC_EXIT_SHORTCUT = 'Ctrl+Shift+Escape';

export interface VncExitShortcutSpec {
  raw: string;
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
}

/**
 * Parses a human-readable shortcut like "Ctrl+Shift+Escape" or "Alt+Shift+Q"
 * into normalized modifier flags and lowercase key name.
 */
export function parseExitShortcutSpec(raw: string | null | undefined): VncExitShortcutSpec {
  const input = String(raw || '').trim() || DEFAULT_VNC_EXIT_SHORTCUT;
  const parts = input
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  let ctrl = false;
  let meta = false;
  let alt = false;
  let shift = false;
  let key = 'escape';
  for (const part of parts) {
    const low = part.toLowerCase();
    if (low === 'ctrl' || low === 'control') ctrl = true;
    else if (low === 'cmd' || low === 'meta' || low === 'super' || low === 'command') meta = true;
    else if (low === 'cmdorctrl' || low === 'commandorcontrol') {
      ctrl = true;
      meta = true;
    } else if (low === 'alt' || low === 'option') alt = true;
    else if (low === 'shift') shift = true;
    else if (low === 'esc') key = 'escape';
    else if (low === 'space') key = ' ';
    else key = low;
  }
  return { raw: input, ctrl, meta, alt, shift, key };
}

export const FALLBACK_VNC_HIDE_CHROME_CSS = [
  'html,body,#noVNC_container,#noVNC_screen{overflow:hidden!important;margin:0!important;padding:0!important;width:100%!important;height:100%!important;background:#000!important;}',
  '#noVNC_control_bar_anchor,#noVNC_hint_anchor,#noVNC_control_bar_hint,#noVNC_status,#noVNC_transition,#noVNC_connect_dlg{position:fixed!important;left:-9999px!important;top:-9999px!important;width:1px!important;height:1px!important;opacity:0!important;pointer-events:none!important;overflow:hidden!important;}',
].join('\n');

const VNC_STYLE_RE = /<style[^>]*id=["']rokbot-vnc-embed-style["'][^>]*>([\s\S]*?)<\/style>/i;
const VNC_SCRIPT_RE = /<script[^>]*id=["']rokbot-vnc-embed-bridge["'][^>]*>([\s\S]*?)<\/script>/i;
const VNC_VIEWER_PATH_RE = /^\/vnc\/[^/]+\/vnc(?:_lite|_auto)?\.html$/i;

const assetsCache = new Map<string, VncEmbedBridgeAssets>();

export function isVncViewerFrameUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return VNC_VIEWER_PATH_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function parseVncEmbedBridgeHtml(html: string): VncEmbedBridgeAssets | null {
  if (!html) return null;
  const styleMatch = VNC_STYLE_RE.exec(html);
  const scriptMatch = VNC_SCRIPT_RE.exec(html);
  const css = styleMatch?.[1]?.trim() ?? '';
  const script = scriptMatch?.[1]?.trim() ?? '';
  if (!css || !script) return null;
  return { css, script };
}

export function loadVncEmbedBridgeAssets(baseDir = __dirname): VncEmbedBridgeAssets | null {
  const candidates = [
    path.join(baseDir, 'vnc_embed_bridge.html'),
    path.resolve(baseDir, '../../../android/app/src/main/assets/vnc_embed_bridge.html'),
  ];
  for (const candidate of candidates) {
    const cached = assetsCache.get(candidate);
    if (cached) return cached;
    try {
      const html = fs.readFileSync(candidate, 'utf8');
      const parsed = parseVncEmbedBridgeHtml(html);
      if (parsed) {
        assetsCache.set(candidate, parsed);
        return parsed;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function buildVncSubframeInjectionCode(assets: VncEmbedBridgeAssets): string {
  const cssLiteral = JSON.stringify(assets.css);
  return `(() => {
  const old = document.getElementById('rokbot-vnc-noscroll');
  if (old && old.parentNode) old.parentNode.removeChild(old);
  if (!document.getElementById('rokbot-vnc-embed-style')) {
    const s = document.createElement('style');
    s.id = 'rokbot-vnc-embed-style';
    s.textContent = ${cssLiteral};
    (document.head || document.documentElement)?.appendChild(s);
  }
  if (!window.__rokbotVncBridgeInstalled) {
    try {
${assets.script}
    } catch (_e) {}
  }
  if (!window.__rokbotVncEnhancementsInstalled) {
    window.__rokbotVncEnhancementsInstalled = true;
    try {
      const parseSpec = (raw) => {
        const input = String(raw || '').trim() || ${JSON.stringify(DEFAULT_VNC_EXIT_SHORTCUT)};
        const parts = input.split('+').map((p) => p.trim()).filter(Boolean);
        let ctrl = false, meta = false, alt = false, shift = false, key = 'escape';
        for (const p of parts) {
          const low = p.toLowerCase();
          if (low === 'ctrl' || low === 'control') ctrl = true;
          else if (low === 'cmd' || low === 'meta' || low === 'super' || low === 'command') meta = true;
          else if (low === 'cmdorctrl' || low === 'commandorcontrol') { ctrl = true; meta = true; }
          else if (low === 'alt' || low === 'option') alt = true;
          else if (low === 'shift') shift = true;
          else if (low === 'esc') key = 'escape';
          else if (low === 'space') key = ' ';
          else key = low;
        }
        return { ctrl, meta, alt, shift, key };
      };
      let exitSpec = parseSpec(${JSON.stringify(DEFAULT_VNC_EXIT_SHORTCUT)});
      const matchesExit = (e) => {
        const k = String(e.key || '').toLowerCase();
        if (k !== exitSpec.key) return false;
        if (exitSpec.ctrl && exitSpec.meta) {
          if (!(e.ctrlKey || e.metaKey)) return false;
        } else {
          if (Boolean(e.ctrlKey) !== exitSpec.ctrl) return false;
          if (Boolean(e.metaKey) !== exitSpec.meta) return false;
        }
        return Boolean(e.altKey) === exitSpec.alt && Boolean(e.shiftKey) === exitSpec.shift;
      };
      const isViewOnlyNow = () => {
        try {
          if (window.__rokbotVnc && typeof window.__rokbotVnc.getState === 'function') {
            const st = window.__rokbotVnc.getState();
            if (st && typeof st.viewOnly === 'boolean') return st.viewOnly;
          }
        } catch (_e) {}
        return false;
      };
      const readNormalizedState = () => {
        if (!window.__rokbotVnc || typeof window.__rokbotVnc.getState !== 'function') return null;
        const st = window.__rokbotVnc.getState();
        if (!st || typeof st !== 'object') return null;
        if (st.connected === true && (st.phase === 'disconnected' || st.phase === 'connecting')) {
          return { ...st, phase: 'connected' };
        }
        return st;
      };
      const relayLegacyState = () => {
        try {
          if (window.__rokbotVncBridgeParentOriginAware) return;
          const st = readNormalizedState();
          if (st && window.parent && window.parent !== window) {
            window.parent.postMessage(st, '*');
          }
        } catch (_e) {}
      };
      if (!window.__rokbotVncBridgeParentOriginAware && typeof document !== 'undefined' && document.documentElement) {
        let lastRelayedConnected = document.documentElement.classList.contains('noVNC_connected');
        const checkLegacyConnection = (force) => {
          try {
            if (window.__rokbotVncBridgeParentOriginAware) return;
            const nowConnected = document.documentElement.classList.contains('noVNC_connected');
            if (nowConnected !== lastRelayedConnected || (force && nowConnected)) {
              lastRelayedConnected = nowConnected;
              relayLegacyState();
            }
          } catch (_e) {}
        };
        if (typeof MutationObserver !== 'undefined') {
          const legacyObserver = new MutationObserver(() => checkLegacyConnection(false));
          legacyObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
        }
        setTimeout(() => checkLegacyConnection(true), 300);
        setTimeout(() => checkLegacyConnection(true), 1200);
      }
      window.addEventListener('message', (ev) => {
        const d = ev && ev.data;
        if (!d || typeof d !== 'object') return;
        if (d.rokbotVncCmd === 'setExitShortcut' && typeof d.shortcut === 'string') {
          exitSpec = parseSpec(d.shortcut);
        } else if (d.rokbotVncCmd === 'captureThumbnail') {
          try {
            const canvas = document.querySelector('#noVNC_screen canvas') || document.querySelector('canvas');
            if (!canvas || !canvas.width || !canvas.height) return;
            const maxW = 480;
            const scale = canvas.width > maxW ? maxW / canvas.width : 1;
            const w = Math.max(1, Math.round(canvas.width * scale));
            const h = Math.max(1, Math.round(canvas.height * scale));
            const off = document.createElement('canvas');
            off.width = w;
            off.height = h;
            const ctx = off.getContext('2d');
            if (!ctx) return;
            ctx.drawImage(canvas, 0, 0, w, h);
            const dataUrl = off.toDataURL('image/jpeg', 0.68);
            if (window.parent && window.parent !== window) {
              window.parent.postMessage({ rokbotVnc: 1, event: 'thumbnail', dataUrl, width: w, height: h }, '*');
            }
          } catch (_e) {}
        } else if (
          !window.__rokbotVncBridgeParentOriginAware &&
          d.rokbotVncCmd &&
          ev.source === window.parent &&
          typeof window.__rokbotVncExec === 'function'
        ) {
          try {
            window.__rokbotVncExec(d);
            relayLegacyState();
          } catch (_e) {}
        }
      });
      window.addEventListener('keydown', (e) => {
        try {
          if (!isViewOnlyNow() && matchesExit(e)) {
            e.preventDefault();
            e.stopPropagation();
            if (window.parent && window.parent !== window) {
              window.parent.postMessage({ rokbotVnc: 1, event: 'exitShortcut' }, '*');
            }
            return;
          }
          if (isViewOnlyNow() && (e.metaKey || e.ctrlKey) && !e.altKey) {
            const low = String(e.key || '').toLowerCase();
            if (low === 'l' || low === 'k' || low === 'w') {
              e.preventDefault();
              e.stopPropagation();
              if (window.parent && window.parent !== window) {
                window.parent.postMessage({
                  rokbotVnc: 1,
                  event: 'hostKeyEvent',
                  key: e.key,
                  code: e.code,
                  ctrlKey: e.ctrlKey,
                  metaKey: e.metaKey,
                  shiftKey: e.shiftKey,
                  altKey: e.altKey,
                }, '*');
              }
            }
          }
        } catch (_e) {}
      }, true);
    } catch (_e) {}
  }
  try {
    if (window.parent && window.parent !== window && window.__rokbotVnc && typeof window.__rokbotVnc.getState === 'function') {
      window.parent.postMessage(window.__rokbotVnc.getState(), '*');
    }
  } catch (_e) {}
})();`;
}

export function buildVncFallbackStyleInjectionCode(): string {
  const cssLiteral = JSON.stringify(FALLBACK_VNC_HIDE_CHROME_CSS);
  return `(() => {
  if (document.getElementById('rokbot-vnc-embed-style')) return;
  const old = document.getElementById('rokbot-vnc-noscroll');
  if (old && old.parentNode) old.parentNode.removeChild(old);
  const s = document.createElement('style');
  s.id = 'rokbot-vnc-embed-style';
  s.textContent = ${cssLiteral};
  (document.head || document.documentElement)?.appendChild(s);
})();`;
}
