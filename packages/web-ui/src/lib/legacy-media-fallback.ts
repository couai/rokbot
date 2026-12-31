import { api } from '@/transport';
import { useSessionStore } from '@/stores/session-store';

const CHUNK_SIZE = 512 * 1024;
const MAX_VIDEO_BYTES = 120 * 1024 * 1024;
const DEFAULT_MAX_CACHE_ENTRIES = 24;
const DEFAULT_MAX_CACHE_BYTES = 256 * 1024 * 1024;

interface CachedBlobEntry {
  url: string;
  bytes: number;
}

const blobUrlCache = new Map<string, CachedBlobEntry>();
const inFlight = new Map<string, Promise<string | null>>();
let totalCachedBytes = 0;
let maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES;
let maxCacheBytes = DEFAULT_MAX_CACHE_BYTES;
let cacheEpoch = 0;
let cleanupWired = false;

function safeRevokeObjectUrl(url: string | undefined): void {
  if (!url || !url.startsWith('blob:')) return;
  if (typeof URL.revokeObjectURL !== 'function') return;
  for (const entry of blobUrlCache.values()) {
    if (entry.url === url) return;
  }
  URL.revokeObjectURL(url);
}

/**
 * Revokes all cached legacy attachment Object URLs and clears the in-memory LRU cache.
 */
export function clearLegacyMediaBlobCache(): void {
  cacheEpoch += 1;
  const urls = Array.from(blobUrlCache.values(), (entry) => entry.url);
  blobUrlCache.clear();
  totalCachedBytes = 0;
  for (const url of new Set(urls)) {
    safeRevokeObjectUrl(url);
  }
}

export function setLegacyBlobCacheLimitsForTesting(opts?: {
  maxEntries?: number;
  maxBytes?: number;
}): void {
  maxCacheEntries =
    typeof opts?.maxEntries === 'number' && opts.maxEntries > 0
      ? Math.floor(opts.maxEntries)
      : DEFAULT_MAX_CACHE_ENTRIES;
  maxCacheBytes =
    typeof opts?.maxBytes === 'number' && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : DEFAULT_MAX_CACHE_BYTES;
}

export function getLegacyBlobCacheStatsForTesting(): {
  entries: number;
  totalBytes: number;
} {
  return {
    entries: blobUrlCache.size,
    totalBytes: totalCachedBytes,
  };
}

function ensureCleanupWired(): void {
  if (cleanupWired) return;
  cleanupWired = true;
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', clearLegacyMediaBlobCache);
  }
  try {
    let prevAuth = useSessionStore.getState().authenticated;
    let prevScope =
      useSessionStore.getState().hostId || useSessionStore.getState().activeAccount?.id || '';
    useSessionStore.subscribe((state) => {
      const nextAuth = state.authenticated;
      const nextScope = state.hostId || state.activeAccount?.id || '';
      if ((prevAuth && !nextAuth) || (prevScope && nextScope !== prevScope)) {
        clearLegacyMediaBlobCache();
      }
      prevAuth = nextAuth;
      prevScope = nextScope;
    });
  } catch {
    // ignore if store not available in isolated environments
  }
}

function storeBlobUrlInCache(key: string, url: string, bytes: number): void {
  if (bytes > maxCacheBytes) return;
  const existing = blobUrlCache.get(key);
  if (existing) {
    blobUrlCache.delete(key);
    totalCachedBytes = Math.max(0, totalCachedBytes - existing.bytes);
    if (existing.url !== url) {
      safeRevokeObjectUrl(existing.url);
    }
  }
  while (
    blobUrlCache.size > 0 &&
    (blobUrlCache.size >= maxCacheEntries || totalCachedBytes + bytes > maxCacheBytes)
  ) {
    const oldestKey = blobUrlCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = blobUrlCache.get(oldestKey);
    blobUrlCache.delete(oldestKey);
    if (oldest) {
      totalCachedBytes = Math.max(0, totalCachedBytes - oldest.bytes);
      safeRevokeObjectUrl(oldest.url);
    }
  }
  blobUrlCache.set(key, { url, bytes });
  totalCachedBytes += bytes;
}

function stripFileScheme(p: string): string {
  if (!/^file:\/\//i.test(p)) return p;
  let stripped = p.replace(/^file:\/\//i, '');
  if (/^\/[A-Za-z]:\//.test(stripped)) stripped = stripped.slice(1);
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

function inferMime(filePath: string, rpcMime?: string): string {
  const clean = (rpcMime ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (clean && clean !== 'application/octet-stream') return clean;
  const ext = (filePath.split('?')[0] ?? filePath).split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'mp4') return 'video/mp4';
  if (ext === 'mov') return 'video/quicktime';
  if (ext === 'webm') return 'video/webm';
  if (ext === 'm4v') return 'video/x-m4v';
  if (ext === 'mkv') return 'video/x-matroska';
  if (ext === 'ogv') return 'video/ogg';
  return clean || 'video/mp4';
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

/**
 * Browser-mode fallback when a Legacy Host returns 404 on `/local/attachments/stream`:
 * downloads the attachment in 512 KB chunks via `readAttachmentChunk` and caches an Object URL.
 */
export function loadAttachmentBlobUrlViaChunks(
  agentId: string,
  rawPath: string,
  mimeHint?: string,
): Promise<string | null> {
  if (!agentId || !rawPath || typeof api.readAttachmentChunk !== 'function') {
    return Promise.resolve(null);
  }
  ensureCleanupWired();
  const cacheKey = `${agentId}|${rawPath}`;
  const cached = blobUrlCache.get(cacheKey);
  if (cached) {
    blobUrlCache.delete(cacheKey);
    blobUrlCache.set(cacheKey, cached);
    return Promise.resolve(cached.url);
  }
  const existing = inFlight.get(cacheKey);
  if (existing) return existing;

  const startEpoch = cacheEpoch;
  const task = (async (): Promise<string | null> => {
    const stripped = stripFileScheme(rawPath);
    const candidates = Array.from(new Set([rawPath, stripped, `file://${stripped}`].filter(Boolean)));
    for (const candidate of candidates) {
      if (startEpoch !== cacheEpoch) return null;
      try {
        const parts: Uint8Array[] = [];
        let offset = 0;
        let total = Number.POSITIVE_INFINITY;
        let mime = mimeHint;
        while (offset < total && offset < MAX_VIDEO_BYTES) {
          if (startEpoch !== cacheEpoch) return null;
          const chunk = await api.readAttachmentChunk(agentId, candidate, offset, CHUNK_SIZE);
          if (!chunk?.bytesBase64) break;
          const bytes = decodeBase64ToBytes(chunk.bytesBase64);
          if (bytes.byteLength === 0) break;
          parts.push(bytes);
          offset += bytes.byteLength;
          if (chunk.mime) mime = chunk.mime;
          if (typeof chunk.totalSize === 'number' && Number.isFinite(chunk.totalSize)) {
            total = chunk.totalSize;
          } else {
            break;
          }
        }
        if (parts.length > 0 && offset <= MAX_VIDEO_BYTES) {
          if (startEpoch !== cacheEpoch) return null;
          const url = URL.createObjectURL(
            new Blob(parts as unknown as BlobPart[], { type: inferMime(candidate, mime) }),
          );
          if (startEpoch !== cacheEpoch) {
            safeRevokeObjectUrl(url);
            return null;
          }
          storeBlobUrlInCache(cacheKey, url, offset);
          return url;
        }
      } catch {
        // try next candidate path
      }
    }
    return null;
  })().finally(() => {
    if (inFlight.get(cacheKey) === task) {
      inFlight.delete(cacheKey);
    }
  });

  inFlight.set(cacheKey, task);
  return task;
}
