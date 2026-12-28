/**
 * Cloudflare Edge CDN Worker for updates.rokbot.cosfoc.com (R2 bucket: rokbot-updates).
 *
 * Features:
 * - Rewrites `/` and trailing-slash directories to `index.html`, `/favicon.ico` to site favicon.
 * - Enforces explicit edge CDN Cache-Control policies (immutable versioned assets/releases,
 *   short-TTL SWR HTML, 60s revalidated manifests).
 * - Uses Cloudflare Cache API (`caches.default`) with canonical cache keys.
 * - Streams HTTP Range (`206 Partial Content`) directly from R2 without caching partial bodies
 *   or buffering whole objects in Worker memory.
 * - Preserves R2 httpMetadata (including versioned Content-Disposition), ETag/304, HEAD, and CORS.
 */

const MAX_CACHEABLE_BYTES = 256 * 1024 * 1024;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, If-None-Match',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Disposition, ETag, X-RokBot-CDN, X-RokBot-Latest-Target',
  'Access-Control-Max-Age': '86400',
};

export const LATEST_ALIAS_MAP = {
  'latest/RokBot-android-latest.apk': { manifestKey: 'android.json', urlPaths: [['apkUrl'], ['url']] },
  'latest/RokBot-mac-arm64-latest.dmg': { manifestKey: 'mac.json', urlPaths: [['dmgUrl'], ['url']] },
  'latest/RokBot-mac-arm64-latest.zip': { manifestKey: 'mac.json', urlPaths: [['zipUrl']] },
  'latest/RokBot-ios-latest.ipa': { manifestKey: 'ios.json', urlPaths: [['ipaUrl'], ['url']] },
  'latest/rokbot-web-latest.tar.gz': { manifestKey: 'web.json', urlPaths: [['url'], ['downloadUrl']] },
  'latest/rokbot-host-latest.tar.gz': { manifestKey: 'host.json', urlPaths: [['url'], ['downloadUrl']] },
  'latest/RokBot-win-x64-latest-setup.exe': { manifestKey: 'win.json', urlPaths: [['exeUrl'], ['installerUrl'], ['url']] },
  'latest/RokBot-win-x64-latest-portable.exe': { manifestKey: 'win.json', urlPaths: [['portableUrl']] },
  'latest/RokBot-win-x64-latest.zip': { manifestKey: 'win.json', urlPaths: [['zipUrl']] },
  'latest/RokBot-linux-x64-latest.AppImage': { manifestKey: 'linux.json', urlPaths: [['appImageUrl'], ['url']] },
  'latest/RokBot-linux-x64-latest.deb': { manifestKey: 'linux.json', urlPaths: [['debUrl']] },
  'latest/RokBot-linux-arm64-latest.AppImage': { manifestKey: 'linux.json', urlPaths: [['arm64', 'appImageUrl']] },
  'latest/RokBot-linux-arm64-latest.deb': { manifestKey: 'linux.json', urlPaths: [['arm64', 'debUrl']] },
};

const EXT_CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.sh': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.plist': 'application/xml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.apk': 'application/vnd.android.package-archive',
  '.dmg': 'application/x-apple-diskimage',
  '.zip': 'application/zip',
  '.ipa': 'application/octet-stream',
  '.exe': 'application/octet-stream',
  '.gz': 'application/gzip',
  '.rbdelta': 'application/octet-stream',
};

function guessContentType(key) {
  const lower = String(key || '').toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  return EXT_CONTENT_TYPES[lower.slice(dot)] || 'application/octet-stream';
}

function isCompressibleContentType(contentType) {
  const ct = String(contentType || '').toLowerCase();
  return (
    ct.startsWith('text/') ||
    ct.includes('application/json') ||
    ct.includes('application/xml') ||
    ct.includes('application/javascript') ||
    ct.includes('image/svg+xml')
  );
}

/**
 * Safely maps a request URL pathname to an R2 object key.
 * Returns null when the path is malformed or attempts traversal.
 */
export function resolveObjectKey(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(String(pathname ?? ''));
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    return null;
  }
  const trimmed = decoded.replace(/^\/+/, '');
  if (trimmed === '') {
    return 'index.html';
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (seg === '..') return null;
  }
  if (trimmed === 'favicon.ico') {
    return 'assets/site/favicon-32.png';
  }
  if (trimmed.endsWith('/')) {
    return `${trimmed}index.html`;
  }
  return trimmed;
}

/**
 * Returns the Cache-Control directive for a given R2 key and query parameters.
 */
export function getCachePolicy(key, searchParams) {
  if (key.startsWith('releases/')) {
    return 'public, max-age=31536000, s-maxage=31536000, immutable';
  }
  if (key.startsWith('assets/site/')) {
    const version = searchParams && typeof searchParams.get === 'function' ? searchParams.get('v') : '';
    if (version && version.trim().length > 0) {
      return 'public, max-age=31536000, s-maxage=31536000, immutable';
    }
    return 'public, max-age=604800, s-maxage=2592000';
  }
  if (key.startsWith('latest/')) {
    return 'public, max-age=300, s-maxage=300';
  }
  if (key === 'index.html' || key.endsWith('/index.html')) {
    return 'public, max-age=60, s-maxage=300, stale-while-revalidate=600';
  }
  if (key.endsWith('.json') || key === 'ios/manifest.plist' || key === 'install-host.sh') {
    return 'public, max-age=60, s-maxage=60, must-revalidate';
  }
  return 'public, max-age=300, s-maxage=300';
}

/**
 * Normalizes an ETag value for RFC 9110 weak comparison.
 */
export function normalizeEtag(etag) {
  if (!etag) return '';
  let s = String(etag).trim();
  if (s.startsWith('W/') || s.startsWith('w/')) {
    s = s.slice(2).trim();
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1);
  }
  return s;
}

function ifNoneMatchMatches(headerVal, etag) {
  if (!headerVal || !etag) return false;
  const target = normalizeEtag(etag);
  if (!target) return false;
  for (const part of String(headerVal).split(',')) {
    const candidate = part.trim();
    if (candidate === '*') return true;
    if (normalizeEtag(candidate) === target) return true;
  }
  return false;
}

/**
 * Computes normalized byte range bounds from an R2Range object and total object size.
 */
export function computeByteRange(rangeObj, totalSize) {
  if (!Number.isFinite(totalSize) || totalSize <= 0) {
    return { start: 0, end: -1, length: 0, satisfiable: false };
  }
  if (!rangeObj || typeof rangeObj !== 'object') {
    return { start: 0, end: totalSize - 1, length: totalSize, satisfiable: true };
  }
  if (Object.prototype.hasOwnProperty.call(rangeObj, 'suffix') && rangeObj.suffix !== undefined) {
    const suffix = Number(rangeObj.suffix);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      return { start: 0, end: -1, length: 0, satisfiable: false };
    }
    const length = Math.min(Math.floor(suffix), totalSize);
    const start = totalSize - length;
    return { start, end: totalSize - 1, length, satisfiable: true };
  }
  const start = Number(rangeObj.offset ?? 0);
  if (!Number.isFinite(start) || start < 0 || start >= totalSize) {
    return { start: 0, end: -1, length: 0, satisfiable: false };
  }
  const startInt = Math.floor(start);
  const rawLen = rangeObj.length !== undefined ? Number(rangeObj.length) : totalSize - startInt;
  if (!Number.isFinite(rawLen) || rawLen <= 0) {
    return { start: 0, end: -1, length: 0, satisfiable: false };
  }
  const length = Math.min(Math.floor(rawLen), totalSize - startInt);
  const end = startInt + length - 1;
  return { start: startInt, end, length, satisfiable: true };
}

/**
 * Builds response headers combining R2 object metadata with CDN cache, CORS, and security headers.
 */
export function buildResponseHeaders(object, key, searchParams, cdnStatus) {
  const headers = new Headers();
  if (object && typeof object.writeHttpMetadata === 'function') {
    object.writeHttpMetadata(headers);
  }
  if (!headers.get('Content-Type')) {
    headers.set('Content-Type', guessContentType(key));
  }
  if (object && object.httpEtag) {
    headers.set('ETag', object.httpEtag);
  }
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Cache-Control', getCachePolicy(key, searchParams));
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  headers.set('Access-Control-Expose-Headers', CORS_HEADERS['Access-Control-Expose-Headers']);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (isCompressibleContentType(headers.get('Content-Type'))) {
    headers.set('Vary', 'Accept-Encoding');
  }
  if (cdnStatus) {
    headers.set('X-RokBot-CDN', cdnStatus);
  }
  return headers;
}

function buildCanonicalCacheUrl(url, key) {
  const encodedPath = key.split('/').map(encodeURIComponent).join('/');
  const v = url.searchParams.get('v');
  if (key.startsWith('assets/site/') && v && v.trim().length > 0) {
    return `https://${url.hostname}/${encodedPath}?v=${encodeURIComponent(v.trim())}`;
  }
  return `https://${url.hostname}/${encodedPath}`;
}

function cancelBodyQuietly(body) {
  if (body && typeof body.cancel === 'function') {
    body.cancel().catch(() => {});
  }
}

export async function resolveLatestAliasTargetKey(aliasKey, bucket) {
  if (!Object.prototype.hasOwnProperty.call(LATEST_ALIAS_MAP, aliasKey)) {
    return null;
  }
  const spec = LATEST_ALIAS_MAP[aliasKey];
  const manifestObj = await bucket.get(spec.manifestKey);
  if (!manifestObj) {
    return null;
  }
  let manifest;
  try {
    manifest =
      typeof manifestObj.text === 'function'
        ? JSON.parse(await manifestObj.text())
        : await new Response(manifestObj.body).json();
  } catch {
    cancelBodyQuietly(manifestObj.body);
    return null;
  }
  if (!manifest || typeof manifest !== 'object' || manifest.disabled === true) {
    return null;
  }
  for (const urlPath of spec.urlPaths) {
    let cur = manifest;
    for (const seg of urlPath) {
      if (!cur || typeof cur !== 'object') {
        cur = undefined;
        break;
      }
      cur = cur[seg];
    }
    if (typeof cur !== 'string' || !cur.trim()) {
      continue;
    }
    const rawUrl = cur.trim();
    let pathname = rawUrl;
    if (/^https?:\/\//i.test(rawUrl)) {
      try {
        pathname = new URL(rawUrl).pathname;
      } catch {
        continue;
      }
    }
    const targetKey = resolveObjectKey(pathname);
    if (targetKey && targetKey !== aliasKey && !targetKey.startsWith('latest/')) {
      return targetKey;
    }
  }
  return null;
}

function buildNotModifiedResponse(sourceHeaders, cdnStatus) {
  const headers = new Headers();
  for (const name of ['ETag', 'Cache-Control', 'Vary']) {
    const val = sourceHeaders.get(name);
    if (val) headers.set(name, val);
  }
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  headers.set('Access-Control-Expose-Headers', CORS_HEADERS['Access-Control-Expose-Headers']);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('X-RokBot-CDN', cdnStatus);
  return new Response(null, { status: 304, headers });
}

function buildNotFoundResponse() {
  return new Response('Not Found', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=10, s-maxage=10',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
      'X-RokBot-CDN': 'cf-r2-404',
    },
  });
}

/**
 * Main Worker request handler. Accepts optional `options.cache` for testing.
 */
export async function handleRequest(request, env, ctx, options = {}) {
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        ...CORS_HEADERS,
        'X-RokBot-CDN': 'cf-preflight',
      },
    });
  }

  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: {
        Allow: 'GET, HEAD, OPTIONS',
        'Content-Type': 'text/plain; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  const url = new URL(request.url);
  const key = resolveObjectKey(url.pathname);
  if (!key) {
    return new Response('Bad Request', {
      status: 400,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  const cache = options.cache !== undefined ? options.cache : globalThis.caches?.default;
  const rangeHeader = request.headers.get('Range');
  const ifNoneMatch = request.headers.get('If-None-Match');
  const canonicalCacheUrl = buildCanonicalCacheUrl(url, key);

  // 1. Check Cloudflare Edge Cache API first
  if (cache) {
    const matchReq = new Request(canonicalCacheUrl, {
      method: 'GET',
      headers: rangeHeader ? { Range: rangeHeader } : undefined,
    });
    let cached = null;
    try {
      cached = await cache.match(matchReq);
    } catch {
      cached = null;
    }
    if (cached) {
      if (!rangeHeader && ifNoneMatchMatches(ifNoneMatch, cached.headers.get('ETag'))) {
        cancelBodyQuietly(cached.body);
        return buildNotModifiedResponse(cached.headers, 'cf-edge-hit-304');
      }
      const headers = new Headers(cached.headers);
      headers.set('X-RokBot-CDN', 'cf-edge-hit');
      if (method === 'HEAD') {
        cancelBodyQuietly(cached.body);
        return new Response(null, { status: cached.status, statusText: cached.statusText, headers });
      }
      return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers });
    }
  }

  const bucket = env?.UPDATES_BUCKET;
  if (!bucket) {
    return new Response('R2 binding unavailable', {
      status: 500,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  let resolvedAliasTarget = null;
  if (Object.prototype.hasOwnProperty.call(LATEST_ALIAS_MAP, key)) {
    resolvedAliasTarget = await resolveLatestAliasTargetKey(key, bucket);
  }

  // 2. HEAD miss -> metadata only from R2
  if (method === 'HEAD') {
    let headObj = null;
    if (resolvedAliasTarget) {
      headObj = await bucket.head(resolvedAliasTarget);
      if (!headObj) resolvedAliasTarget = null;
    }
    if (!headObj) {
      headObj = await bucket.head(key);
    }
    if (!headObj) return buildNotFoundResponse();
    const headers = buildResponseHeaders(headObj, key, url.searchParams, 'cf-edge-miss');
    if (resolvedAliasTarget) {
      headers.set('X-RokBot-Latest-Target', resolvedAliasTarget);
    }
    headers.set('Content-Length', String(headObj.size));
    if (ifNoneMatchMatches(ifNoneMatch, headObj.httpEtag)) {
      return buildNotModifiedResponse(headers, 'cf-edge-304');
    }
    return new Response(null, { status: 200, headers });
  }

  // 3. Range GET miss -> stream partial content directly from R2 (never cache 206)
  if (rangeHeader) {
    let obj = null;
    if (resolvedAliasTarget) {
      obj = await bucket.get(resolvedAliasTarget, { range: request.headers });
      if (!obj) resolvedAliasTarget = null;
    }
    if (!obj) {
      obj = await bucket.get(key, { range: request.headers });
    }
    if (!obj) return buildNotFoundResponse();
    const headers = buildResponseHeaders(obj, key, url.searchParams, 'cf-r2-range');
    if (resolvedAliasTarget) {
      headers.set('X-RokBot-Latest-Target', resolvedAliasTarget);
    }
    if (obj.range) {
      const range = computeByteRange(obj.range, obj.size);
      if (!range.satisfiable) {
        cancelBodyQuietly(obj.body);
        headers.set('Content-Range', `bytes */${obj.size}`);
        headers.set('Content-Length', '0');
        return new Response(null, { status: 416, headers });
      }
      headers.set('Content-Range', `bytes ${range.start}-${range.end}/${obj.size}`);
      headers.set('Content-Length', String(range.length));
      return new Response(obj.body, { status: 206, headers });
    }
    headers.set('Content-Length', String(obj.size));
    return new Response(obj.body, { status: 200, headers });
  }

  // 4. Full GET miss -> fetch from R2, cache full 200 asynchronously, return response
  let obj = null;
  if (resolvedAliasTarget) {
    obj = await bucket.get(resolvedAliasTarget);
    if (!obj) resolvedAliasTarget = null;
  }
  if (!obj) {
    obj = await bucket.get(key);
  }
  if (!obj) return buildNotFoundResponse();
  const headers = buildResponseHeaders(obj, key, url.searchParams, 'cf-edge-miss');
  if (resolvedAliasTarget) {
    headers.set('X-RokBot-Latest-Target', resolvedAliasTarget);
  }
  headers.set('Content-Length', String(obj.size));
  const fullRes = new Response(obj.body, { status: 200, headers });

  if (cache && obj.size <= MAX_CACHEABLE_BYTES) {
    const cachePutReq = new Request(canonicalCacheUrl, { method: 'GET' });
    const cacheCopy = fullRes.clone();
    const putPromise = Promise.resolve()
      .then(() => cache.put(cachePutReq, cacheCopy))
      .catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(putPromise);
    } else {
      await putPromise;
    }
  }

  if (ifNoneMatchMatches(ifNoneMatch, obj.httpEtag)) {
    cancelBodyQuietly(fullRes.body);
    return buildNotModifiedResponse(headers, 'cf-edge-304');
  }

  return fullRes;
}

export default {
  fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
