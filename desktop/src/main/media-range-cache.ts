import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { parseHttpRange } from './legacy-media-stream.js';

export interface MediaRangeMeta {
  totalSize: number;
  contentType: string;
  ranges: Array<[number, number]>;
  complete: boolean;
  savedAt: number;
}

const PRUNE_HIGH_WATER_BYTES = 512 * 1024 * 1024; // 512 MiB
const PRUNE_LOW_WATER_BYTES = 384 * 1024 * 1024; // 384 MiB
const MAX_ENTRY_BYTES = 256 * 1024 * 1024; // 256 MiB per media item

export function mergeByteRanges(
  ranges: Array<[number, number]>,
  next: [number, number],
): Array<[number, number]> {
  const [rawStart, rawEnd] = next;
  if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawEnd < rawStart) {
    return ranges.slice();
  }
  const all: Array<[number, number]> = [...ranges, [Math.max(0, Math.floor(rawStart)), Math.floor(rawEnd)]];
  all.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of all) {
    const prev = merged[merged.length - 1];
    if (!prev || s > prev[1] + 1) {
      merged.push([s, e]);
    } else if (e > prev[1]) {
      prev[1] = e;
    }
  }
  return merged;
}

export function isRangeCovered(
  ranges: Array<[number, number]>,
  start: number,
  end: number,
): boolean {
  if (end < start) return true;
  let cursor = start;
  const sorted = ranges.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (const [s, e] of sorted) {
    if (e < cursor) continue;
    if (s > cursor) return false;
    cursor = e + 1;
    if (cursor > end) return true;
  }
  return cursor > end;
}

export function normalizeCacheUrl(url: URL): string {
  const copy = new URL(url.toString());
  copy.searchParams.delete('ticket');
  copy.searchParams.delete('exp');
  copy.searchParams.delete('download');
  copy.searchParams.sort();
  return `${copy.pathname}${copy.search}`;
}

export class DiskMediaRangeCache {
  readonly dir: string;
  private writeCount = 0;
  private pruning = false;
  private readonly metaWriteLocks = new Map<string, Promise<void>>();

  constructor(cacheDir: string) {
    this.dir = cacheDir;
  }

  private keyFor(accountKey: string, url: URL): string {
    const raw = `${accountKey}|${normalizeCacheUrl(url)}`;
    return crypto.createHash('sha256').update(raw).digest('hex');
  }

  private pathsFor(key: string): { binPath: string; metaPath: string } {
    return {
      binPath: path.join(this.dir, `${key}.bin`),
      metaPath: path.join(this.dir, `${key}.meta.json`),
    };
  }

  private enqueueMetaOp(key: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.metaWriteLocks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn).finally(() => {
      if (this.metaWriteLocks.get(key) === next) {
        this.metaWriteLocks.delete(key);
      }
    });
    this.metaWriteLocks.set(key, next);
    return next;
  }

  async getMetadata(accountKey: string, url: URL): Promise<MediaRangeMeta | null> {
    const key = this.keyFor(accountKey, url);
    return this.readMetaByKey(key);
  }

  private async readMetaByKey(key: string): Promise<MediaRangeMeta | null> {
    const { binPath, metaPath } = this.pathsFor(key);
    try {
      const [metaRaw, st] = await Promise.all([
        fsp.readFile(metaPath, 'utf8'),
        fsp.stat(binPath),
      ]);
      if (!st.isFile()) return null;
      const meta = JSON.parse(metaRaw) as MediaRangeMeta;
      if (!meta || !Number.isFinite(meta.totalSize) || meta.totalSize <= 0 || !Array.isArray(meta.ranges)) {
        return null;
      }
      return meta;
    } catch {
      return null;
    }
  }

  async serveCachedRange(
    accountKey: string,
    url: URL,
    method: string,
    rangeHeader: string | null,
  ): Promise<Response | null> {
    const key = this.keyFor(accountKey, url);
    const meta = await this.readMetaByKey(key);
    if (!meta || meta.totalSize <= 0) return null;

    const upperMethod = method.toUpperCase();
    const parsedRange = parseHttpRange(rangeHeader, meta.totalSize);
    if (parsedRange === 'unsatisfiable') {
      return new Response(null, {
        status: 416,
        headers: {
          'Content-Range': `bytes */${meta.totalSize}`,
          'Accept-Ranges': 'bytes',
        },
      });
    }

    const start = parsedRange ? parsedRange.start : 0;
    const end = parsedRange ? parsedRange.end : meta.totalSize - 1;
    const status = parsedRange ? 206 : 200;
    const headers = new Headers({
      'Content-Type': meta.contentType || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1),
      'Cache-Control': 'private, max-age=86400, immutable',
      'X-RokBot-Media-Cache': 'hit',
    });
    if (parsedRange) {
      headers.set('Content-Range', `bytes ${start}-${end}/${meta.totalSize}`);
    }

    if (upperMethod === 'HEAD') {
      return new Response(null, { status, headers });
    }
    if (!isRangeCovered(meta.ranges, start, end)) {
      return null;
    }

    const { binPath } = this.pathsFor(key);
    const now = new Date();
    void fsp.utimes(binPath, now, now).catch(() => undefined);
    const nodeStream = fs.createReadStream(binPath, { start, end });
    const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
    return new Response(webStream, { status, headers });
  }

  teeStreamToCache(
    accountKey: string,
    url: URL,
    metaInit: { totalSize: number; contentType: string },
    startOffset: number,
    sourceStream: ReadableStream<Uint8Array>,
  ): ReadableStream<Uint8Array> {
    if (
      !Number.isFinite(metaInit.totalSize) ||
      metaInit.totalSize <= 0 ||
      metaInit.totalSize > MAX_ENTRY_BYTES ||
      startOffset < 0 ||
      startOffset >= metaInit.totalSize
    ) {
      return sourceStream;
    }

    const key = this.keyFor(accountKey, url);
    const { binPath, metaPath } = this.pathsFor(key);
    let cursor = startOffset;
    let fhPromise: Promise<fsp.FileHandle | null> | null = null;
    let writeChain: Promise<void> = Promise.resolve();
    let finalized = false;

    const ensureHandle = (): Promise<fsp.FileHandle | null> => {
      if (!fhPromise) {
        fhPromise = (async () => {
          try {
            await fsp.mkdir(this.dir, { recursive: true });
            try {
              return await fsp.open(binPath, 'r+');
            } catch {
              return await fsp.open(binPath, 'w+');
            }
          } catch {
            return null;
          }
        })();
      }
      return fhPromise;
    };

    const finalize = (writtenBytes: number): void => {
      if (finalized) return;
      finalized = true;
      void writeChain.finally(async () => {
        const fh = fhPromise ? await fhPromise.catch(() => null) : null;
        if (fh) await fh.close().catch(() => undefined);
        if (writtenBytes <= 0) return;
        const rangeEnd = Math.min(metaInit.totalSize - 1, startOffset + writtenBytes - 1);
        await this.enqueueMetaOp(key, async () => {
          try {
            const existing = await this.readMetaByKey(key);
            const baseRanges = existing && existing.totalSize === metaInit.totalSize ? existing.ranges : [];
            const merged = mergeByteRanges(baseRanges, [startOffset, rangeEnd]);
            const complete = isRangeCovered(merged, 0, metaInit.totalSize - 1);
            const nextMeta: MediaRangeMeta = {
              totalSize: metaInit.totalSize,
              contentType: metaInit.contentType || existing?.contentType || 'application/octet-stream',
              ranges: merged,
              complete,
              savedAt: Date.now(),
            };
            const tmpMeta = `${metaPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
            await fsp.writeFile(tmpMeta, JSON.stringify(nextMeta), 'utf8');
            await fsp.rename(tmpMeta, metaPath);
            this.writeCount += 1;
            if (this.writeCount % 16 === 0) {
              void this.pruneIfNeeded();
            }
          } catch {
            // best-effort disk cache
          }
        });
      });
    };

    const reader = sourceStream.getReader();
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            finalize(cursor - startOffset);
            controller.close();
            return;
          }
          if (value && value.byteLength > 0) {
            const chunkPos = cursor;
            const copy = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            cursor += value.byteLength;
            writeChain = writeChain.then(async () => {
              const fh = await ensureHandle();
              if (!fh) return;
              try {
                await fh.write(copy, 0, copy.byteLength, chunkPos);
              } catch {
                // ignore write failures
              }
            });
            controller.enqueue(value);
          }
        } catch (err) {
          finalize(cursor - startOffset);
          controller.error(err);
        }
      },
      async cancel(reason) {
        finalize(cursor - startOffset);
        await reader.cancel(reason).catch(() => undefined);
      },
    });
  }

  async pruneIfNeeded(): Promise<void> {
    if (this.pruning) return;
    this.pruning = true;
    try {
      const entries = await fsp.readdir(this.dir);
      const bins: Array<{ binPath: string; metaPath: string; size: number; mtimeMs: number }> = [];
      let total = 0;
      for (const name of entries) {
        if (!name.endsWith('.bin')) continue;
        const key = name.slice(0, -4);
        const binPath = path.join(this.dir, name);
        const metaPath = path.join(this.dir, `${key}.meta.json`);
        try {
          const st = await fsp.stat(binPath);
          total += st.size;
          bins.push({ binPath, metaPath, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // ignore race
        }
      }
      if (total <= PRUNE_HIGH_WATER_BYTES) return;
      bins.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of bins) {
        if (total <= PRUNE_LOW_WATER_BYTES) break;
        await fsp.rm(item.binPath, { force: true }).catch(() => undefined);
        await fsp.rm(item.metaPath, { force: true }).catch(() => undefined);
        total -= item.size;
      }
    } catch {
      // ignore missing dir
    } finally {
      this.pruning = false;
    }
  }
}
