import fs from 'node:fs/promises';
import path from 'node:path';
import type { HostBridge } from './host-bridge.js';

const SAFE_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;

export interface ResolvedCanvasTarget {
  agentId: string;
  canvasId: string;
  assetPath: string;
  theme?: 'light' | 'dark';
}

export function buildCanvasUrl(agentId: string, canvasId: string): string {
  if (!SAFE_SEGMENT.test(agentId) || !SAFE_SEGMENT.test(canvasId)) {
    throw new Error('Invalid canvas URL identifier');
  }
  return `rokbot-canvas://${agentId}/${canvasId}/index.html`;
}

export function parseCanvasUrl(rawUrl: string): ResolvedCanvasTarget | null {
  if (/(?:^|[\\/])\.\.(?:[\\/?#]|$)/.test(rawUrl) || rawUrl.includes('\\')) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'rokbot-canvas:') return null;

  const rawHostMatch = /^rokbot-canvas:\/\/([^/?#]+)/i.exec(rawUrl);
  const agentId = rawHostMatch?.[1] || parsed.hostname;
  if (!SAFE_SEGMENT.test(agentId)) return null;

  const rawParts = parsed.pathname.split('/').filter(Boolean);
  if (rawParts.length === 0) return null;

  const canvasId = rawParts[0] ?? '';
  if (!SAFE_SEGMENT.test(canvasId)) return null;

  const rest = rawParts.slice(1).join('/') || 'index.html';
  const normalized = path.posix.normalize(rest);
  if (!normalized || normalized.startsWith('..') || normalized.includes('\0') || path.posix.isAbsolute(normalized)) {
    return null;
  }

  const rawTheme = parsed.searchParams.get('theme')?.trim().toLowerCase();
  const theme = rawTheme === 'dark' || rawTheme === 'light' ? rawTheme : undefined;

  return { agentId, canvasId, assetPath: normalized, ...(theme ? { theme } : {}) };
}

function injectCanvasThemeHint(html: string, theme?: 'light' | 'dark'): string {
  if (!theme) return html;
  const styleTag = `<style id="rokbot-canvas-theme">:root{color-scheme:${theme};}</style>`;
  if (/<html\b([^>]*)>/i.test(html)) {
    const withAttr = html.replace(/<html\b([^>]*)>/i, (_m, attrs: string) => {
      if (/\bdata-theme\s*=/i.test(attrs)) {
        return `<html${attrs.replace(/\bdata-theme\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, `data-theme="${theme}"`)}>`;
      }
      return `<html${attrs} data-theme="${theme}">`;
    });
    return /<head\b/i.test(withAttr)
      ? withAttr.replace(/<head\b([^>]*)>/i, `<head$1>${styleTag}`)
      : `${styleTag}${withAttr}`;
  }
  return `<!doctype html><html data-theme="${theme}"><head><meta charset="utf-8">${styleTag}</head><body>${html}</body></html>`;
}

export function mimeTypeForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.ico':
      return 'image/x-icon';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.wav':
      return 'audio/wav';
    case '.woff2':
      return 'font/woff2';
    default:
      return 'application/octet-stream';
  }
}

export const CANVAS_CSP =
  "default-src 'self' rokbot-canvas: data: blob:; script-src 'self' 'unsafe-inline' rokbot-canvas:; style-src 'self' 'unsafe-inline' rokbot-canvas:; img-src 'self' rokbot-canvas: data: blob:; connect-src 'none';";

/**
 * Serves sandboxed canvas content either from the paired Host (`/local/canvases/:id`)
 * or a local canvas cache directory, enforcing CSP and path containment.
 */
export async function handleCanvasProtocolRequest(
  rawUrl: string,
  options: { hostBridge: HostBridge; localCanvasesDir?: string },
): Promise<Response> {
  const target = parseCanvasUrl(rawUrl);
  if (!target) {
    return new Response('Forbidden canvas URL', { status: 403 });
  }

  // Try paired Host first so dynamic bot canvases work seamlessly.
  try {
    const resp = await options.hostBridge.request({
      method: 'GET',
      path: `/local/canvases/${encodeURIComponent(target.canvasId)}`,
      responseType: 'json',
    });
    if (resp.status >= 200 && resp.status < 300 && resp.body && typeof resp.body === 'object') {
      const bodyObj = resp.body as Record<string, unknown>;
      const canvasObj =
        bodyObj.canvas && typeof bodyObj.canvas === 'object'
          ? (bodyObj.canvas as Record<string, unknown>)
          : bodyObj;
      const html = typeof canvasObj?.html === 'string' ? canvasObj.html : null;
      const isEntryDocument = target.assetPath === 'index.html' || target.assetPath === 'frame';
      if (html && isEntryDocument) {
        return new Response(injectCanvasThemeHint(html, target.theme), {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': CANVAS_CSP,
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }
      const rawAppUrl = typeof canvasObj?.appUrl === 'string' ? canvasObj.appUrl : null;
      if (rawAppUrl) {
        let baseRelPath = rawAppUrl;
        if (/^https?:\/\//i.test(rawAppUrl)) {
          try {
            const parsedApp = new URL(rawAppUrl);
            baseRelPath = parsedApp.pathname;
          } catch {
            baseRelPath = rawAppUrl;
          }
        }
        const trimmedBase = baseRelPath.replace(/\/+$/, '');
        let reqPath: string;
        if (isEntryDocument && /\.(?:html?|htm)$/i.test(trimmedBase)) {
          reqPath = trimmedBase;
        } else if (isEntryDocument) {
          reqPath = trimmedBase.endsWith('/frame') ? trimmedBase : `${trimmedBase}/frame`;
        } else {
          reqPath = `${trimmedBase}/${target.assetPath}`;
        }
        const themeQuery = isEntryDocument && target.theme ? `?theme=${target.theme}` : '';
        const assetResp = await options.hostBridge.request({
          method: 'GET',
          path: `${reqPath.startsWith('/') ? reqPath : `/${reqPath}`}${themeQuery}`,
          responseType: 'base64',
        });
        if (assetResp.status >= 200 && assetResp.status < 300 && typeof assetResp.body === 'string') {
          const buf = Buffer.from(assetResp.body, 'base64');
          const contentType = target.assetPath === 'frame' ? 'text/html; charset=utf-8' : mimeTypeForPath(target.assetPath);
          const payload = contentType.startsWith('text/html') && target.theme
            ? injectCanvasThemeHint(buf.toString('utf8'), target.theme)
            : buf;
          return new Response(payload, {
            status: 200,
            headers: {
              'Content-Type': contentType,
              'Content-Security-Policy': CANVAS_CSP,
              'X-Content-Type-Options': 'nosniff',
            },
          });
        }
      }
    }
  } catch {
    // Fall through to local directory lookup if unpaired or offline.
  }

  if (options.localCanvasesDir) {
    const baseDir = path.resolve(options.localCanvasesDir, target.agentId, target.canvasId);
    const fullPath = path.resolve(baseDir, target.assetPath);
    const rel = path.relative(baseDir, fullPath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      try {
        const [realBaseDir, realFullPath] = await Promise.all([
          fs.realpath(baseDir),
          fs.realpath(fullPath),
        ]);
        const realRel = path.relative(realBaseDir, realFullPath);
        if (
          !realRel ||
          realRel === '..' ||
          realRel.startsWith(`..${path.sep}`) ||
          path.isAbsolute(realRel)
        ) {
          return new Response('Forbidden canvas path', { status: 403 });
        }
        const buf = await fs.readFile(realFullPath);
        return new Response(buf, {
          status: 200,
          headers: {
            'Content-Type': mimeTypeForPath(realFullPath),
            'Content-Security-Policy': CANVAS_CSP,
            'X-Content-Type-Options': 'nosniff',
          },
        });
      } catch {
        // Not found locally
      }
    }
  }

  return new Response('Canvas not found', { status: 404 });
}
