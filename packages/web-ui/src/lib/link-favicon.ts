import { useCallback, useEffect, useState } from 'react';

export const FAILED_FAVICON_TTL_MS = 10 * 60_000;
export const PROBE_TIMEOUT_MS = 6_000;
export const MAX_CACHE_ENTRIES = 500;

const SAFE_IMAGE_DATA_URL_RE = /^data:image\/[a-z0-9.+-]+(?:;[a-z0-9=+-]+)*,.+/i;

const originFaviconCache = new Map<string, string>();
const verifiedFaviconUrls = new Set<string>();
const failedFaviconUrls = new Map<string, number>();
const inflightProbes = new Map<string, Promise<boolean>>();
const originListeners = new Map<string, Set<() => void>>();
const activeProbeTimers = new Set<ReturnType<typeof setTimeout>>();
let faviconCacheEpoch = 0;

function evictOldestMapEntry<K, V>(map: Map<K, V>): void {
  if (map.size < MAX_CACHE_ENTRIES) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

function addVerifiedFaviconUrl(src: string): void {
  if (verifiedFaviconUrls.has(src)) return;
  if (verifiedFaviconUrls.size >= MAX_CACHE_ENTRIES) {
    const oldest = verifiedFaviconUrls.values().next().value;
    if (oldest !== undefined) verifiedFaviconUrls.delete(oldest);
  }
  verifiedFaviconUrls.add(src);
}

function notifyOriginListeners(origin: string): void {
  const listeners = originListeners.get(origin);
  if (!listeners || listeners.size === 0) return;
  for (const listener of Array.from(listeners)) {
    listener();
  }
}

export function getSafeOrigin(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.origin;
  } catch {
    return '';
  }
}

export function getDirectFaviconUrl(rawUrl: string): string {
  const origin = getSafeOrigin(rawUrl);
  return origin ? `${origin}/favicon.ico` : '';
}

export function isSafeImageDataUrl(src: string): boolean {
  return SAFE_IMAGE_DATA_URL_RE.test(src.trim());
}

export function isFaviconFailed(src: string): boolean {
  const expiresAt = failedFaviconUrls.get(src);
  if (expiresAt === undefined) return false;
  if (expiresAt > Date.now()) return true;
  failedFaviconUrls.delete(src);
  return false;
}

export function markFaviconFailed(src: string, origin?: string): void {
  if (!src) return;
  verifiedFaviconUrls.delete(src);
  evictOldestMapEntry(failedFaviconUrls);
  failedFaviconUrls.set(src, Date.now() + FAILED_FAVICON_TTL_MS);
  if (origin && originFaviconCache.get(origin) === src) {
    originFaviconCache.delete(origin);
    notifyOriginListeners(origin);
  }
}

export function isFaviconReady(src: string): boolean {
  if (!src || isFaviconFailed(src)) return false;
  return isSafeImageDataUrl(src) || verifiedFaviconUrls.has(src);
}

export function getResolvedOriginFavicon(origin: string, previewFavicon?: string | null): string {
  if (previewFavicon && isFaviconReady(previewFavicon)) {
    return previewFavicon;
  }
  if (origin) {
    const cached = originFaviconCache.get(origin);
    if (cached && isFaviconReady(cached)) {
      return cached;
    }
    const direct = `${origin}/favicon.ico`;
    if (verifiedFaviconUrls.has(direct) && !isFaviconFailed(direct)) {
      return direct;
    }
  }
  return '';
}

function setOriginFaviconCache(origin: string, src: string): void {
  const existing = originFaviconCache.get(origin);
  if (existing === src) return;
  // Prefer inline data URLs over remote URLs when both are verified
  if (existing && isSafeImageDataUrl(existing) && !isSafeImageDataUrl(src)) return;
  evictOldestMapEntry(originFaviconCache);
  originFaviconCache.set(origin, src);
  notifyOriginListeners(origin);
}

export function seedOriginFavicon(origin: string, faviconSrc: string | null | undefined): void {
  if (!origin || !faviconSrc || isFaviconFailed(faviconSrc)) return;
  if (isSafeImageDataUrl(faviconSrc) || verifiedFaviconUrls.has(faviconSrc)) {
    setOriginFaviconCache(origin, faviconSrc);
  } else if (/^https?:\/\//i.test(faviconSrc)) {
    void probeFaviconUrl(faviconSrc, origin);
  }
}

export function probeFaviconUrl(src: string, origin?: string): Promise<boolean> {
  if (!src) return Promise.resolve(false);
  if (verifiedFaviconUrls.has(src)) {
    if (origin && !originFaviconCache.has(origin)) {
      setOriginFaviconCache(origin, src);
    }
    return Promise.resolve(true);
  }
  if (isFaviconFailed(src)) return Promise.resolve(false);
  if (isSafeImageDataUrl(src)) {
    if (origin) setOriginFaviconCache(origin, src);
    return Promise.resolve(true);
  }
  if (typeof Image === 'undefined') return Promise.resolve(false);

  const existing = inflightProbes.get(src);
  if (existing) return existing;

  const probeEpoch = faviconCacheEpoch;
  const promise = new Promise<boolean>((resolve) => {
    let settled = false;
    const img = new Image();
    img.decoding = 'async';

    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        activeProbeTimers.delete(timer);
        timer = null;
      }
      img.onload = null;
      img.onerror = null;
      if (inflightProbes.get(src) === promise) {
        inflightProbes.delete(src);
      }
      if (probeEpoch !== faviconCacheEpoch) {
        resolve(false);
        return;
      }
      if (ok) {
        failedFaviconUrls.delete(src);
        addVerifiedFaviconUrl(src);
        if (origin && !originFaviconCache.has(origin)) {
          setOriginFaviconCache(origin, src);
        } else if (origin) {
          notifyOriginListeners(origin);
        }
      } else {
        try {
          img.src = '';
        } catch {
          // ignore
        }
        markFaviconFailed(src, origin);
      }
      resolve(ok);
    };

    img.onload = () => {
      finish(img.naturalWidth > 0 && img.naturalHeight > 0);
    };
    img.onerror = () => {
      finish(false);
    };

    timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS);
    activeProbeTimers.add(timer);

    img.src = src;
    // Fast-path only positive cache hit; do NOT treat complete && naturalWidth === 0
    // as immediate failure because jsdom sets those synchronously on new Image().
    if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      finish(true);
    }
  });

  inflightProbes.set(src, promise);
  return promise;
}

export function subscribeOriginFavicon(origin: string, listener: () => void): () => void {
  if (!origin) return () => {};
  let listeners = originListeners.get(origin);
  if (!listeners) {
    listeners = new Set();
    originListeners.set(origin, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = originListeners.get(origin);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      originListeners.delete(origin);
    }
  };
}

export function useVerifiedFavicon(
  origin: string,
  previewFavicon?: string | null,
  opts?: { enabled?: boolean; probe?: boolean },
): { src: string; reportError: () => void } {
  const enabled = opts?.enabled ?? true;
  const probe = opts?.probe ?? enabled;
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!enabled || !origin) return;
    return subscribeOriginFavicon(origin, () => setTick((n) => n + 1));
  }, [enabled, origin]);

  useEffect(() => {
    if (!enabled || !origin) return;
    if (previewFavicon) {
      seedOriginFavicon(origin, previewFavicon);
    }
  }, [enabled, origin, previewFavicon]);

  useEffect(() => {
    if (!probe || !origin) return;
    if (getResolvedOriginFavicon(origin, previewFavicon)) return;
    const direct = `${origin}/favicon.ico`;
    if (isFaviconFailed(direct)) return;
    void probeFaviconUrl(direct, origin);
  }, [probe, origin, previewFavicon]);

  const src = enabled && origin ? getResolvedOriginFavicon(origin, previewFavicon) : '';

  const reportError = useCallback(() => {
    if (!src) return;
    markFaviconFailed(src, origin);
    setTick((n) => n + 1);
  }, [src, origin]);

  return { src, reportError };
}

export function clearLinkFaviconCache(): void {
  faviconCacheEpoch += 1;
  for (const timer of activeProbeTimers) {
    clearTimeout(timer);
  }
  activeProbeTimers.clear();
  originFaviconCache.clear();
  verifiedFaviconUrls.clear();
  failedFaviconUrls.clear();
  inflightProbes.clear();
}

export function clearLinkFaviconCacheForTesting(): void {
  clearLinkFaviconCache();
  originListeners.clear();
}

export function getLinkFaviconCacheStatsForTesting(): {
  originCount: number;
  verifiedCount: number;
  failedCount: number;
  inflightCount: number;
} {
  return {
    originCount: originFaviconCache.size,
    verifiedCount: verifiedFaviconUrls.size,
    failedCount: failedFaviconUrls.size,
    inflightCount: inflightProbes.size,
  };
}
