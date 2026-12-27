import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface DiskAssetMeta {
  contentType: string;
  etag?: string;
  lastModified?: string;
  savedAt: number;
  size: number;
  immutable?: boolean;
}

export interface DiskAssetHit {
  bytes: Buffer;
  meta: DiskAssetMeta;
  filePath: string;
}

const MAX_CACHEABLE_BYTES = 32 * 1024 * 1024; // 32 MiB per avatar/chat image asset
const MAX_MEM_BYTES = 48 * 1024 * 1024; // 48 MiB RAM LRU tier
const MAX_MEM_ENTRIES = 160;
const MAX_MEM_ITEM_BYTES = 4 * 1024 * 1024; // 4 MiB per RAM-cached entry
const PRUNE_HIGH_WATER_BYTES = 256 * 1024 * 1024; // 256 MiB
const PRUNE_LOW_WATER_BYTES = 192 * 1024 * 1024; // 192 MiB
const REVALIDATE_MIN_INTERVAL_MS = 30_000;

export function isImmutableAttachmentStreamUrl(url: URL): boolean {
  return url.pathname.includes('/local/attachments/stream');
}

export function isCacheableAssetUrl(url: URL, method: string): boolean {
  if (method.toUpperCase() !== 'GET') return false;
  const p = url.pathname;
  return (
    p.includes('/avatars/') ||
    p.includes('/local/avatars/') ||
    p.includes('/local/user/avatar') ||
    p.includes('/api/avatar') ||
    p.includes('/local/attachments/stream')
  );
}

export function isImmutableVersionedAvatarUrl(url: URL): boolean {
  const p = url.pathname;
  const isAvatar =
    p.includes('/avatars/') ||
    p.includes('/local/avatars/') ||
    p.includes('/local/user/avatar') ||
    p.includes('/api/avatar');
  if (!isAvatar) return false;
  const v = url.searchParams.get('v');
  return Boolean(v && v.trim() && v.trim() !== '0');
}

export class DiskAssetCache {
  readonly dir: string;
  private readonly lastRevalidateAt = new Map<string, number>();
  private readonly memCache = new Map<string, DiskAssetHit>();
  private memCacheBytes = 0;
  private writeCount = 0;
  private pruning = false;

  constructor(cacheDir: string) {
    this.dir = cacheDir;
  }

  private setMemEntry(key: string, hit: DiskAssetHit): void {
    if (hit.bytes.length === 0 || hit.bytes.length > MAX_MEM_ITEM_BYTES) return;
    const prev = this.memCache.get(key);
    if (prev) {
      this.memCacheBytes -= prev.bytes.length;
      this.memCache.delete(key);
    }
    while (
      this.memCache.size > 0 &&
      (this.memCache.size >= MAX_MEM_ENTRIES ||
        this.memCacheBytes + hit.bytes.length > MAX_MEM_BYTES)
    ) {
      const oldestKey = this.memCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.memCache.get(oldestKey);
      this.memCache.delete(oldestKey);
      if (oldest) this.memCacheBytes -= oldest.bytes.length;
    }
    this.memCache.set(key, hit);
    this.memCacheBytes += hit.bytes.length;
  }

  private deleteMemEntry(key: string): void {
    const prev = this.memCache.get(key);
    if (!prev) return;
    this.memCacheBytes -= prev.bytes.length;
    this.memCache.delete(key);
  }

  private computeKey(accountKey: string, url: URL): string {
    const raw = `${accountKey}|${url.pathname}${url.search}`;
    return crypto.createHash('sha256').update(raw).digest('hex');
  }

  private pathsFor(key: string): { binPath: string; metaPath: string } {
    return {
      binPath: path.join(this.dir, `${key}.bin`),
      metaPath: path.join(this.dir, `${key}.json`),
    };
  }

  async get(accountKey: string, url: URL): Promise<DiskAssetHit | null> {
    const key = this.computeKey(accountKey, url);
    const memHit = this.memCache.get(key);
    if (memHit) {
      this.memCache.delete(key);
      this.memCache.set(key, memHit);
      return memHit;
    }
    const { binPath, metaPath } = this.pathsFor(key);
    try {
      const [metaRaw, bytes] = await Promise.all([
        fs.readFile(metaPath, 'utf8'),
        fs.readFile(binPath),
      ]);
      const meta = JSON.parse(metaRaw) as DiskAssetMeta;
      if (!meta || typeof meta.contentType !== 'string' || !meta.contentType.toLowerCase().startsWith('image/')) {
        return null;
      }
      if (bytes.length === 0 || bytes.length > MAX_CACHEABLE_BYTES) return null;
      const hit: DiskAssetHit = { bytes, meta, filePath: binPath };
      this.setMemEntry(key, hit);
      return hit;
    } catch {
      return null;
    }
  }

  async put(
    accountKey: string,
    url: URL,
    bytes: Buffer,
    meta: { contentType: string; etag?: string; lastModified?: string; immutable?: boolean },
  ): Promise<boolean> {
    if (!meta.contentType.toLowerCase().startsWith('image/')) return false;
    if (bytes.length === 0 || bytes.length > MAX_CACHEABLE_BYTES) return false;
    const key = this.computeKey(accountKey, url);
    const { binPath, metaPath } = this.pathsFor(key);
    const payload: DiskAssetMeta = {
      contentType: meta.contentType,
      ...(meta.etag ? { etag: meta.etag } : {}),
      ...(meta.lastModified ? { lastModified: meta.lastModified } : {}),
      savedAt: Date.now(),
      size: bytes.length,
      ...(meta.immutable ? { immutable: true } : {}),
    };
    try {
      await fs.mkdir(this.dir, { recursive: true });
      const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const tmpBin = `${binPath}.tmp-${suffix}`;
      const tmpMeta = `${metaPath}.tmp-${suffix}`;
      await fs.writeFile(tmpBin, bytes);
      await fs.rename(tmpBin, binPath);
      await fs.writeFile(tmpMeta, JSON.stringify(payload), 'utf8');
      await fs.rename(tmpMeta, metaPath);
      this.setMemEntry(key, { bytes, meta: payload, filePath: binPath });
      this.writeCount += 1;
      if (this.writeCount % 25 === 0) {
        void this.pruneIfNeeded();
      }
      return true;
    } catch {
      return false;
    }
  }

  shouldRevalidate(accountKey: string, url: URL, nowMs = Date.now()): boolean {
    if (isImmutableVersionedAvatarUrl(url) || isImmutableAttachmentStreamUrl(url)) return false;
    const key = this.computeKey(accountKey, url);
    const prev = this.lastRevalidateAt.get(key) ?? 0;
    if (nowMs - prev < REVALIDATE_MIN_INTERVAL_MS) return false;
    this.lastRevalidateAt.set(key, nowMs);
    return true;
  }

  toResponse(hit: DiskAssetHit, immutable: boolean): Response {
    const headers = new Headers();
    headers.set('content-type', hit.meta.contentType);
    headers.set('content-length', String(hit.bytes.length));
    headers.set('accept-ranges', 'bytes');
    headers.set(
      'cache-control',
      immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=86400',
    );
    if (hit.meta.etag) headers.set('etag', hit.meta.etag);
    if (hit.meta.lastModified) headers.set('last-modified', hit.meta.lastModified);
    headers.set('x-rokbot-asset-cache', 'hit');
    return new Response(new Uint8Array(hit.bytes), { status: 200, headers });
  }

  async pruneIfNeeded(): Promise<void> {
    if (this.pruning) return;
    this.pruning = true;
    try {
      const entries = await fs.readdir(this.dir);
      const bins: Array<{ key: string; binPath: string; metaPath: string; size: number; mtimeMs: number }> = [];
      let total = 0;
      for (const name of entries) {
        if (!name.endsWith('.bin')) continue;
        const key = name.slice(0, -4);
        const binPath = path.join(this.dir, name);
        const metaPath = path.join(this.dir, `${key}.json`);
        try {
          const st = await fs.stat(binPath);
          total += st.size;
          bins.push({ key, binPath, metaPath, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // ignore race
        }
      }
      if (total <= PRUNE_HIGH_WATER_BYTES) return;
      bins.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of bins) {
        if (total <= PRUNE_LOW_WATER_BYTES) break;
        await fs.rm(item.binPath, { force: true }).catch(() => undefined);
        await fs.rm(item.metaPath, { force: true }).catch(() => undefined);
        this.deleteMemEntry(item.key);
        total -= item.size;
      }
    } catch {
      // ignore missing dir
    } finally {
      this.pruning = false;
    }
  }
}
