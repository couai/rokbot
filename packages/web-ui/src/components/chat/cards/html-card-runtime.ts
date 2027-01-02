import { useSyncExternalStore } from 'react';

export const DEFAULT_MAX_ACTIVE_IFRAMES = 2;

const FORBIDDEN_ELEMENTS = [
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'base',
  'meta',
  'link',
  'foreignObject',
  'portal',
  'noscript',
];

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

function sanitizeCssText(rawCss: string): string {
  return rawCss
    .replace(/@import\b[^;]*;?/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/behavior\s*:[^;"]*;?/gi, '')
    .replace(/-moz-binding\s*:[^;"]*;?/gi, '')
    .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (_match, quote, rawUrl: string) => {
      const trimmed = rawUrl.trim();
      if (trimmed.startsWith('#') || SAFE_DATA_IMAGE_RE.test(trimmed)) {
        return `url(${quote}${trimmed}${quote})`;
      }
      return 'none';
    });
}

function isSafeLinkUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return true;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('mailto:')) {
    return true;
  }
  return false;
}

function sanitizeStaticHtmlFallback(rawHtml: string): string {
  let out = rawHtml;
  for (const tag of FORBIDDEN_ELEMENTS) {
    out = out.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'), '');
    out = out.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi'), '');
  }
  out = out.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  out = out.replace(/\s+(?:srcdoc|formaction)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  out = out.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (_m, attrs: string, css: string) => {
    return `<style${attrs}>${sanitizeCssText(css)}</style>`;
  });
  out = out.replace(/\s+style\s*=\s*("([^"]*)"|'([^']*)')/gi, (_m, _full: string, d: string, s: string) => {
    const val = sanitizeCssText(d ?? s ?? '');
    return ` style="${val.replace(/"/g, '&quot;')}"`;
  });
  out = out.replace(/\s+(href|src|xlink:href|poster|action)\s*=\s*("([^"]*)"|'([^']*)')/gi, (_m, attr: string, _full: string, d: string, s: string) => {
    const val = (d ?? s ?? '').trim();
    const lowAttr = attr.toLowerCase();
    if (lowAttr === 'href') {
      return isSafeLinkUrl(val) ? ` href="${val.replace(/"/g, '&quot;')}"` : ' href="#"';
    }
    if (lowAttr === 'src' || lowAttr === 'poster') {
      if (SAFE_DATA_IMAGE_RE.test(val) || val.startsWith('#')) {
        return ` ${attr}="${val.replace(/"/g, '&quot;')}"`;
      }
      return '';
    }
    return '';
  });
  return out;
}

/**
 * Strictly sanitizes static HTML/CSS for direct rendering inside a Shadow DOM host.
 * Strips scripts, iframes, event handlers, `@import`, and external network fetches.
 */
export function sanitizeStaticCardHtml(rawHtml: string): string {
  if (!rawHtml) return '';
  if (typeof DOMParser === 'undefined') {
    return sanitizeStaticHtmlFallback(rawHtml);
  }
  const doc = new DOMParser().parseFromString(rawHtml, 'text/html');
  for (const tag of FORBIDDEN_ELEMENTS) {
    doc.querySelectorAll(tag).forEach((el) => el.remove());
  }
  doc.querySelectorAll('style').forEach((styleEl) => {
    styleEl.textContent = sanitizeCssText(styleEl.textContent ?? '');
  });
  doc.querySelectorAll('*').forEach((el) => {
    const tag = el.tagName.toLowerCase();
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value;
      if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction' || name === 'xmlns:xlink') {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'style') {
        el.setAttribute('style', sanitizeCssText(val));
        continue;
      }
      if (name === 'href') {
        if (tag === 'a') {
          if (isSafeLinkUrl(val)) {
            el.setAttribute('target', '_blank');
            el.setAttribute('rel', 'noopener noreferrer');
          } else {
            el.setAttribute('href', '#');
          }
        } else {
          el.removeAttribute(attr.name);
        }
        continue;
      }
      if (name === 'xlink:href' || name === 'action') {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'src' || name === 'poster') {
        const trimmed = val.trim();
        const isSafeInline = SAFE_DATA_IMAGE_RE.test(trimmed) || trimmed.startsWith('#');
        if (!isSafeInline) {
          el.removeAttribute(attr.name);
        }
      }
    }
  });

  // Preserve sanitized <style> elements declared in <head> alongside <body> markup.
  const headStyles = Array.from(doc.head?.querySelectorAll('style') ?? [])
    .map((s) => s.outerHTML)
    .join('\n');
  const bodyHtml = doc.body?.innerHTML ?? '';
  return headStyles ? `${headStyles}\n${bodyHtml}` : bodyHtml;
}

export function buildShadowCardStylesheet(theme: 'light' | 'dark'): string {
  const isDark = theme === 'dark';
  return `
:host {
  display: block;
  contain: layout style paint;
  color-scheme: ${theme};
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif;
  font-size: 13px;
  line-height: 1.45;
  --rok-bg-card: ${isDark ? '#1c1c1e' : '#ffffff'};
  --rok-bg-surface-2: ${isDark ? '#26262a' : '#f4f4f6'};
  --rok-text-primary: ${isDark ? '#f5f5f7' : '#111827'};
  --rok-text-secondary: ${isDark ? '#c4c4cc' : '#4b5563'};
  --rok-text-muted: ${isDark ? '#8e8e98' : '#6b7280'};
  --rok-border: ${isDark ? 'rgba(255,255,255,0.12)' : 'rgba(17,24,39,0.10)'};
  --rok-hairline-ring: ${isDark ? 'rgba(255,255,255,0.08)' : 'rgba(17,24,39,0.08)'};
  --rok-blue-accent: #2563eb;
  --rok-accent: ${isDark ? '#f5f5f7' : '#111827'};
  --rok-accent-text: ${isDark ? '#111827' : '#ffffff'};
  color: var(--rok-text-primary);
}
*, *::before, *::after { box-sizing: border-box; }
.rok-shadow-root {
  width: 100%;
  overflow-wrap: break-word;
  color: var(--rok-text-primary);
}
.rok-shadow-root img { max-width: 100%; height: auto; border-radius: 8px; }
.rok-shadow-root a { color: var(--rok-blue-accent); text-decoration: none; }
.rok-shadow-root a:hover { text-decoration: underline; }
`.trim();
}

export function detectInteractiveHtmlClient(html: string): boolean {
  if (!html) return false;
  if (/<script\b/i.test(html)) return true;
  if (/\bon[a-z]+\s*=/i.test(html)) return true;
  if (/<(?:canvas|form|input|select|textarea)\b/i.test(html)) return true;
  return false;
}

class InteractiveIframePoolImpl {
  private order: string[] = [];
  private listeners = new Set<() => void>();
  private maxActive = DEFAULT_MAX_ACTIVE_IFRAMES;

  private emit() {
    for (const fn of this.listeners) fn();
  }

  activate(key: string, maxActive = DEFAULT_MAX_ACTIVE_IFRAMES) {
    this.maxActive = Math.max(1, maxActive);
    const existingIdx = this.order.indexOf(key);
    if (existingIdx !== -1) {
      this.order.splice(existingIdx, 1);
    }
    this.order.push(key);
    while (this.order.length > this.maxActive) {
      this.order.shift();
    }
    this.emit();
  }

  deactivate(key: string) {
    const idx = this.order.indexOf(key);
    if (idx === -1) return;
    this.order.splice(idx, 1);
    this.emit();
  }

  isActive(key: string): boolean {
    return this.order.includes(key);
  }

  activeKeys(): readonly string[] {
    return this.order;
  }

  clear() {
    if (this.order.length === 0) return;
    this.order = [];
    this.emit();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
}

export const InteractiveIframePool = new InteractiveIframePoolImpl();

export function useInteractiveIframeSlot(
  cardKey: string,
  maxActive = DEFAULT_MAX_ACTIVE_IFRAMES,
): {
  active: boolean;
  activate: () => void;
  deactivate: () => void;
} {
  const active = useSyncExternalStore(
    InteractiveIframePool.subscribe,
    () => InteractiveIframePool.isActive(cardKey),
    () => false,
  );
  return {
    active,
    activate: () => InteractiveIframePool.activate(cardKey, maxActive),
    deactivate: () => InteractiveIframePool.deactivate(cardKey),
  };
}
