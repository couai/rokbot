/**
 * Persistent two-tier browser/renderer media cache:
 * - In-memory LRU map for instant synchronous image hits.
 * - localStorage-backed image dimension map (`rokbot.media.dims.v1`) to eliminate layout shift after restart.
 * - Cache API (`rokbot-media-v1`) persistent storage for images and video poster thumbnails.
 */

const MEDIA_CACHE_NAME = 'rokbot-media-v1';
const DIMS_STORAGE_KEY_PREFIX = 'rokbot.media.dims.v2:';
const MAX_MEMORY_ENTRIES = 320;
const MAX_DIMS_ENTRIES = 1500;
const MAX_LOADED_SRC_ENTRIES = 500;

let activeMediaScope = 'default';
const memUrlCache = new Map<string, string>();
const loadedSrcCache = new Set<string>();
let dimsCacheLoaded = false;
const dimsCache = new Map<string, { w: number; h: number }>();

function dimsStorageKey(scope = activeMediaScope): string {
  return `${DIMS_STORAGE_KEY_PREFIX}${scope}`;
}

function scopedMediaKey(key: string, scope = activeMediaScope): string {
  return `${scope}::${key}`;
}

function safeCacheUrl(key: string, scope = activeMediaScope): string {
  return `https://rokbot-media-cache.local/${encodeURIComponent(scope)}/${encodeURIComponent(key)}`;
}

function revokeBlobUrlIfUnused(url: string | undefined): void {
  if (!url || !url.startsWith('blob:')) return;
  if (typeof URL.revokeObjectURL !== 'function') return;
  for (const activeUrl of memUrlCache.values()) {
    if (activeUrl === url) return;
  }
  URL.revokeObjectURL(url);
}

function revokeUnusedBlobUrls(urls: Iterable<string>): void {
  for (const url of new Set(urls)) {
    revokeBlobUrlIfUnused(url);
  }
}

export function setActiveMediaCacheScope(scope: string | null | undefined): void {
  const next = scope && scope.trim() ? scope.trim() : 'default';
  if (next === activeMediaScope) return;
  const oldUrls = Array.from(memUrlCache.values());
  activeMediaScope = next;
  memUrlCache.clear();
  loadedSrcCache.clear();
  dimsCache.clear();
  dimsCacheLoaded = false;
  if (persistDimsTimer !== null) {
    clearTimeout(persistDimsTimer);
    persistDimsTimer = null;
  }
  revokeUnusedBlobUrls(oldUrls);
}

export function getActiveMediaCacheScope(): string {
  return activeMediaScope;
}

function loadDimsIfNeeded(): void {
  if (dimsCacheLoaded) return;
  dimsCacheLoaded = true;
  if (typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(dimsStorageKey());
    if (!raw) return;
    const parsed = JSON.parse(raw) as Array<[string, number, number]>;
    if (!Array.isArray(parsed)) return;
    for (const item of parsed) {
      if (Array.isArray(item) && typeof item[0] === 'string' && item[1] > 0 && item[2] > 0) {
        dimsCache.set(item[0], { w: item[1], h: item[2] });
      }
    }
  } catch {
    // ignore storage errors
  }
}

let persistDimsTimer: ReturnType<typeof setTimeout> | null = null;

function schedulePersistDims(): void {
  if (typeof localStorage === 'undefined') return;
  if (persistDimsTimer !== null) return;
  const scopeSnapshot = activeMediaScope;
  persistDimsTimer = setTimeout(() => {
    persistDimsTimer = null;
    if (scopeSnapshot !== activeMediaScope) return;
    try {
      const entries = Array.from(dimsCache.entries())
        .slice(-MAX_DIMS_ENTRIES)
        .map(([k, v]) => [k, v.w, v.h] as [string, number, number]);
      localStorage.setItem(dimsStorageKey(scopeSnapshot), JSON.stringify(entries));
    } catch {
      // ignore quota errors
    }
  }, 400);
}

export function getCachedMediaDims(key: string): { w: number; h: number } | null {
  if (!key) return null;
  loadDimsIfNeeded();
  return dimsCache.get(key) ?? null;
}

export function setCachedMediaDims(key: string, w: number, h: number): void {
  if (!key || !(w > 0) || !(h > 0)) return;
  loadDimsIfNeeded();
  const existing = dimsCache.get(key);
  if (existing && existing.w === w && existing.h === h) {
    return;
  }
  if (existing) dimsCache.delete(key);
  while (dimsCache.size >= MAX_DIMS_ENTRIES) {
    const oldest = dimsCache.keys().next().value;
    if (oldest === undefined) break;
    dimsCache.delete(oldest);
  }
  dimsCache.set(key, { w, h });
  schedulePersistDims();
}

export function markImageSrcLoaded(src: string): void {
  if (!src) return;
  if (loadedSrcCache.has(src)) {
    loadedSrcCache.delete(src);
  } else {
    while (loadedSrcCache.size >= MAX_LOADED_SRC_ENTRIES) {
      const oldest = loadedSrcCache.values().next().value;
      if (oldest === undefined) break;
      loadedSrcCache.delete(oldest);
    }
  }
  loadedSrcCache.add(src);
}

export function isImageSrcLoaded(src: string): boolean {
  if (!src) return false;
  return loadedSrcCache.has(src);
}

export function computeConstrainedImageBox(
  w?: number,
  h?: number,
  maxW = 360,
  maxH = 380,
): { width: number; height: number } | null {
  if (!w || !h || w <= 0 || h <= 0) return null;
  const scale = Math.min(1, maxW / w, maxH / h);
  return {
    width: Math.max(1, Math.floor(w * scale)),
    height: Math.max(1, Math.floor(h * scale)),
  };
}

export function appendThumbnailWidthParam(url: string, maxWidth = 720): string {
  if (!url || !url.includes('/local/attachments/stream')) return url;
  if (/[?&]w=/.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}w=${maxWidth}`;
}

export function getMemoryMediaUrl(key: string): string | null {
  if (!key) return null;
  const sk = scopedMediaKey(key);
  const hit = memUrlCache.get(sk) ?? null;
  if (hit !== null) {
    memUrlCache.delete(sk);
    memUrlCache.set(sk, hit);
  }
  return hit;
}

export function setMemoryMediaUrl(key: string, url: string): void {
  if (!key || !url) return;
  const sk = scopedMediaKey(key);
  const prevUrl = memUrlCache.get(sk);
  if (prevUrl !== undefined) memUrlCache.delete(sk);
  const evictedUrls: string[] = [];
  while (memUrlCache.size >= MAX_MEMORY_ENTRIES) {
    const oldest = memUrlCache.keys().next().value;
    if (oldest === undefined) break;
    const oldestUrl = memUrlCache.get(oldest);
    memUrlCache.delete(oldest);
    if (oldestUrl) evictedUrls.push(oldestUrl);
  }
  memUrlCache.set(sk, url);
  if (prevUrl && prevUrl !== url) {
    revokeBlobUrlIfUnused(prevUrl);
  }
  if (evictedUrls.length > 0) {
    revokeUnusedBlobUrls(evictedUrls);
  }
}

function hasCacheApi(): boolean {
  return typeof caches !== 'undefined' && typeof caches?.open === 'function';
}

export async function readCachedMediaBlobUrl(key: string): Promise<string | null> {
  if (!key) return null;
  const hit = getMemoryMediaUrl(key);
  if (hit) return hit;
  if (!hasCacheApi()) return null;
  try {
    const cache = await caches.open(MEDIA_CACHE_NAME);
    const resp = await cache.match(safeCacheUrl(key));
    if (!resp) return null;
    const blob = await resp.blob();
    if (!blob || blob.size === 0) return null;
    const raceHit = getMemoryMediaUrl(key);
    if (raceHit) return raceHit;
    const objectUrl = URL.createObjectURL(blob);
    setMemoryMediaUrl(key, objectUrl);
    return objectUrl;
  } catch {
    return null;
  }
}

export async function writeCachedMediaBlob(key: string, blob: Blob, contentType?: string): Promise<void> {
  if (!key || !blob || blob.size === 0 || !hasCacheApi()) return;
  try {
    const cache = await caches.open(MEDIA_CACHE_NAME);
    const headers = new Headers({
      'Content-Type': contentType || blob.type || 'application/octet-stream',
      'Cache-Control': 'public, max-age=86400',
    });
    await cache.put(safeCacheUrl(key), new Response(blob, { status: 200, headers }));
  } catch {
    // ignore quota / opaque errors
  }
}

export async function writeCachedMediaDataUrl(key: string, dataUrl: string): Promise<void> {
  if (!key || !dataUrl || !dataUrl.startsWith('data:') || !hasCacheApi()) return;
  try {
    const resp = await fetch(dataUrl);
    if (!resp.ok) return;
    const blob = await resp.blob();
    await writeCachedMediaBlob(key, blob, blob.type);
  } catch {
    // ignore
  }
}

export async function clearMediaCacheForScope(scope = activeMediaScope): Promise<void> {
  const target = scope && scope.trim() ? scope.trim() : 'default';
  const removedUrls: string[] = [];
  if (target === activeMediaScope) {
    removedUrls.push(...memUrlCache.values());
    memUrlCache.clear();
    loadedSrcCache.clear();
    dimsCache.clear();
    dimsCacheLoaded = false;
  } else {
    const keyPrefix = `${target}::`;
    for (const [k, v] of memUrlCache.entries()) {
      if (k.startsWith(keyPrefix)) {
        memUrlCache.delete(k);
        removedUrls.push(v);
      }
    }
  }
  if (removedUrls.length > 0) {
    revokeUnusedBlobUrls(removedUrls);
  }
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(dimsStorageKey(target));
    } catch {
      // ignore
    }
  }
  if (!hasCacheApi()) return;
  try {
    const cache = await caches.open(MEDIA_CACHE_NAME);
    const prefix = `https://rokbot-media-cache.local/${encodeURIComponent(target)}/`;
    const reqs = await cache.keys();
    await Promise.all(
      reqs.filter((r) => r.url.startsWith(prefix)).map((r) => cache.delete(r)),
    );
  } catch {
    // ignore
  }
}

export function clearMemoryMediaCacheForTest(): void {
  const oldUrls = Array.from(memUrlCache.values());
  memUrlCache.clear();
  loadedSrcCache.clear();
  dimsCache.clear();
  dimsCacheLoaded = false;
  activeMediaScope = 'default';
  revokeUnusedBlobUrls(oldUrls);
}
