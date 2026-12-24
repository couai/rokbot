import fs from 'node:fs';
import path from 'node:path';

export interface VncEmbedBridgeAssets {
  css: string;
  script: string;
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
