import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sendJson } from '../../util/http.js';
import { ROKBOT_FAVICON_SVG } from '../admin-ui-svg.js';
import { ADMIN_HTML } from '../admin-ui.js';
import type { HttpContext, RequestContext } from './context.js';

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  return raw
    .split(',')
    .map((part) => part.trim())
    .some((part) => {
      if (part === '*') return true;
      const normalized = part.startsWith('W/') ? part.slice(2).trim() : part;
      return normalized === etag;
    });
}

function isHashedStaticAsset(relPath: string, ext: string): boolean {
  if (ext === '.html' || ext === '') return false;
  if (relPath.startsWith('assets/')) return true;
  return /(?:^|\/)[^/]+[-.][a-f0-9A-F_-]{8,}\.[a-z0-9]+$/i.test(relPath);
}

export function resolveWebDistDir(ctx: HttpContext): string {
  return ctx.services.updates.getActiveWebDistDir() ?? ctx.webDistDir;
}

const ADMIN_HTML_ETAG = `"admin-${createHash('sha256').update(ADMIN_HTML).digest('hex').slice(0, 16)}"`;
const ADMIN_HTML_CACHE_HEADERS = { 'Cache-Control': 'no-cache', ETag: ADMIN_HTML_ETAG };

export function handleAdminUi(ctx: RequestContext): boolean {
  const { req, res, url, method } = ctx;
  const { pathname } = url;
  if (
    (pathname === '/favicon.svg' ||
      pathname === '/favicon.ico' ||
      pathname === '/web/favicon.svg' ||
      pathname === '/web/favicon.ico') &&
    (method === 'GET' || method === 'HEAD')
  ) {
    res.writeHead(200, {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(method === 'HEAD' ? undefined : ROKBOT_FAVICON_SVG);
    return true;
  }

  if (pathname === '/admin' && (method === 'GET' || method === 'HEAD')) {
    res.writeHead(302, { Location: `/admin/${url.search}`, 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }

  if (pathname === '/admin/' && (method === 'GET' || method === 'HEAD')) {
    if (matchesIfNoneMatch(req.headers['if-none-match'], ADMIN_HTML_ETAG)) {
      res.writeHead(304, ADMIN_HTML_CACHE_HEADERS);
      res.end();
      return true;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...ADMIN_HTML_CACHE_HEADERS });
    res.end(method === 'HEAD' ? undefined : ADMIN_HTML);
    return true;
  }
  return false;
}

export function serveWebUi(ctx: RequestContext): void {
  const { req, res, url: { pathname } } = ctx;
  const rel = pathname === '/web' || pathname === '/web/' ? 'index.html' : pathname.slice('/web/'.length);
  const cleaned = rel.split('?')[0]!.replace(/^\/+/, '');
  if (cleaned.includes('..') || /%2e%2e/i.test(cleaned) || cleaned.includes('\0')) {
    sendJson(res, 403, { error: 'forbidden' });
    return;
  }

  const sendCachedStatic = (filePath: string, relKey: string): void => {
    const ext = path.extname(filePath).toLowerCase();
    const buf = fs.readFileSync(filePath);
    const hash = createHash('sha256').update(buf).digest('hex').slice(0, 16);
    const etag = `"web-${hash}"`;
    const hashed = isHashedStaticAsset(relKey, ext);
    const cacheControl = hashed
      ? 'public, max-age=31536000, immutable'
      : ext === '.html'
        ? 'no-cache, must-revalidate'
        : 'public, max-age=3600, must-revalidate';

    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      res.writeHead(304, {
        'Cache-Control': cacheControl,
        ETag: etag,
      });
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': STATIC_MIME[ext] ?? 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': cacheControl,
      ETag: etag,
    });
    res.end(req.method === 'HEAD' ? undefined : buf);
  };

  const activeWebDistDir = resolveWebDistDir(ctx);
  if (fs.existsSync(activeWebDistDir)) {
    const rootDir = path.resolve(activeWebDistDir);
    const isSafeWebFile = (absPath: string): boolean =>
      (absPath === rootDir || absPath.startsWith(rootDir + path.sep)) &&
      fs.existsSync(absPath) &&
      fs.statSync(absPath).isFile();

    const targetRel = cleaned || 'index.html';
    const candidate = path.resolve(rootDir, targetRel);
    if (isSafeWebFile(candidate)) {
      sendCachedStatic(candidate, targetRel);
      return;
    }

    // Resolve relative Vite assets (base: './') requested under deep SPA routes, e.g.:
    // /web/chat/assets/index-XYZ.js -> assets/index-XYZ.js
    // /web/chat/main/rokbot-icon-192.png -> rokbot-icon-192.png
    const assetsMatch = /(?:^|\/)(assets\/.+)$/.exec(cleaned);
    if (assetsMatch?.[1]) {
      const assetRel = assetsMatch[1];
      const assetAbs = path.resolve(rootDir, assetRel);
      if (isSafeWebFile(assetAbs)) {
        sendCachedStatic(assetAbs, assetRel);
        return;
      }
    }
    if (cleaned.includes('/')) {
      const baseName = path.posix.basename(cleaned);
      const baseExt = path.extname(baseName).toLowerCase();
      if (baseName && baseExt && baseExt !== '.html' && STATIC_MIME[baseExt]) {
        const rootAssetAbs = path.resolve(rootDir, baseName);
        if (isSafeWebFile(rootAssetAbs)) {
          sendCachedStatic(rootAssetAbs, baseName);
          return;
        }
      }
    }

    // SPA fallback to index.html for /web/login, /web/chat/...
    const indexHtml = path.join(rootDir, 'index.html');
    if (fs.existsSync(indexHtml)) {
      sendCachedStatic(indexHtml, 'index.html');
      return;
    }
  }

  // Fallback clean HTML when web-ui/dist is not built yet
  const placeholder = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>RokBot Web UI</title><link rel="icon" type="image/svg+xml" href="/favicon.svg" /></head>
<body style="font-family:system-ui,sans-serif;max-width:520px;margin:64px auto;padding:0 16px">
  <h2>RokBot Host Ready</h2>
  <p>Web UI dist was not found at <code>${ctx.webDistDir}</code>.</p>
  <p>Build <code>@rokbot/web-ui</code> or set <code>ROKBOT_WEB_DIST</code>, or open <a href="/admin/">Host Admin</a>.</p>
</body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(req.method === 'HEAD' ? undefined : placeholder);
}
