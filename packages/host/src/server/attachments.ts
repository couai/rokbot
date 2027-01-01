import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { HostDatabase } from '../storage/db.js';
import { extractDocumentText, extractDocumentTextAsync, isRichDocumentExtension } from '../util/doc-extract.js';
import { HttpError, badRequest, forbidden, notFound } from '../util/http.js';
import { sha256Hex, uuid } from '../util/ids.js';

const VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', 'mpeg', 'mpg', 'ogv']);
const AUDIO_MIME: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  aac: 'audio/aac',
  flac: 'audio/flac',
  opus: 'audio/opus',
  weba: 'audio/webm',
  '3gp': 'audio/3gpp',
  '3g2': 'audio/3gpp2',
  amr: 'audio/amr',
};
const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  webp: 'image/webp',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  ico: 'image/x-icon',
};

export const MAX_ATTACHMENT_DEFAULT_BYTES = 512 * 1024 * 1024;
export const MAX_ATTACHMENT_VIDEO_BYTES = 1024 * 1024 * 1024;
export const MAX_ATTACHMENT_AUDIO_BYTES = 512 * 1024 * 1024;
export const MAX_ATTACHMENT_IMAGE_BYTES = 256 * 1024 * 1024;
const MAX_READ_CHUNK = 8 * 1024 * 1024;
const MAX_CONNECT_ATT_BYTES = 32 * 1024 * 1024;
const STALE_UPLOAD_TTL_MS = 60 * 60 * 1000;
const COMPLETED_UPLOAD_TTL_MS = 15 * 60 * 1000;
const MAX_COMPLETED_UPLOAD_ENTRIES = 512;

interface CompletedUploadRecord {
  filename: string;
  totalSize: number;
  committedPath: string;
  committedAtMs: number;
}

interface DiskUploadMeta {
  userId?: string;
  agentId: string;
  filename: string;
  totalSize: number;
  updatedAtMs: number;
  ranges: Array<[number, number]>;
  writtenBytes?: number;
}

export function clampStoredBasename(name: string, maxUtf8Bytes = 180): string {
  if (Buffer.byteLength(name, 'utf8') <= maxUtf8Bytes) return name;
  const ext = path.extname(name);
  const safeExt = ext && Buffer.byteLength(ext, 'utf8') <= 32 ? ext : '';
  const stem = safeExt ? name.slice(0, -safeExt.length) : name;
  const stemBudget = Math.max(16, maxUtf8Bytes - Buffer.byteLength(safeExt, 'utf8'));
  let acc = '';
  let used = 0;
  for (const ch of stem) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (used + b > stemBudget) break;
    acc += ch;
    used += b;
  }
  return `${acc}${safeExt}`;
}

export function validateFilename(name: string): string {
  if (
    !name ||
    name.length > 220 ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    name.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(name)
  ) {
    throw badRequest('invalid filename');
  }
  return name;
}

export function mimeForFilename(name: string): string {
  const ext = path.extname(name).toLowerCase().replace(/^\./, '');
  if (IMAGE_MIME[ext]) return IMAGE_MIME[ext]!;
  if (AUDIO_MIME[ext]) return AUDIO_MIME[ext]!;
  if (ext === 'mp4' || ext === 'm4v') return 'video/mp4';
  if (ext === 'webm') return 'video/webm';
  if (ext === 'mov') return 'video/quicktime';
  if (ext === 'mkv') return 'video/x-matroska';
  if (ext === 'avi') return 'video/x-msvideo';
  if (ext === 'mpeg' || ext === 'mpg') return 'video/mpeg';
  if (ext === 'ogv') return 'video/ogg';
  if (ext === 'pdf') return 'application/pdf';
  if (ext === 'docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (ext === 'xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (ext === 'pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  if (ext === 'zip') return 'application/zip';
  if (ext === 'json') return 'application/json';
  if (ext === 'md' || ext === 'markdown') return 'text/markdown';
  if (ext === 'csv') return 'text/csv';
  if (ext === 'txt' || ext === 'log') return 'text/plain';
  return 'application/octet-stream';
}

export interface ParsedByteRange {
  start: number;
  end: number;
}

/**
 * Parses an RFC 7233 single byte range header (e.g. `bytes=0-1023`, `bytes=512-`, `bytes=-256`).
 * Returns `null` when no `Range` header is present, `'unsatisfiable'` when malformed or out of bounds.
 */
export function parseByteRangeHeader(rangeHeader: string | string[] | undefined, totalSize: number): ParsedByteRange | null | 'unsatisfiable' {
  const raw = Array.isArray(rangeHeader) ? rangeHeader[0] : rangeHeader;
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  const match = /^bytes\s*=\s*(.+)$/i.exec(trimmed);
  if (!match) return 'unsatisfiable';
  if (totalSize <= 0) return 'unsatisfiable';

  // Use the first range spec if comma-separated, validating it strictly.
  const firstSpec = match[1]!.split(',')[0]!.trim();
  const dashIdx = firstSpec.indexOf('-');
  if (dashIdx === -1) return 'unsatisfiable';

  const startStr = firstSpec.slice(0, dashIdx).trim();
  const endStr = firstSpec.slice(dashIdx + 1).trim();

  if (startStr === '') {
    // Suffix-byte-range-spec: -<suffix-length>
    if (!/^\d+$/.test(endStr)) return 'unsatisfiable';
    const suffixLen = Number(endStr);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return 'unsatisfiable';
    const start = Math.max(0, totalSize - suffixLen);
    return { start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(startStr)) return 'unsatisfiable';
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return 'unsatisfiable';
  }

  if (endStr === '') {
    return { start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(endStr)) return 'unsatisfiable';
  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) {
    return 'unsatisfiable';
  }
  return { start, end: Math.min(rawEnd, totalSize - 1) };
}

const execFileAsync = promisify(execFile);
const THUMB_MIN_ORIGINAL_BYTES = 48 * 1024;
const THUMB_CACHE_HIGH_WATER_BYTES = 128 * 1024 * 1024;
const THUMB_CACHE_LOW_WATER_BYTES = 96 * 1024 * 1024;
const SCALABLE_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);
const THUMB_CONCURRENCY = 2;
let thumbWriteCount = 0;
let thumbPruning = false;
let thumbActiveCount = 0;
const thumbWaitQueue: Array<() => void> = [];
const thumbInFlight = new Map<
  string,
  Promise<{ absPath: string; size: number; contentType: string; etag: string } | null>
>();

async function runWithThumbSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (thumbActiveCount >= THUMB_CONCURRENCY) {
    await new Promise<void>((resolve) => thumbWaitQueue.push(resolve));
  }
  thumbActiveCount += 1;
  try {
    return await fn();
  } finally {
    thumbActiveCount -= 1;
    const next = thumbWaitQueue.shift();
    if (next) next();
  }
}

export function computeFileEtag(absPath: string, size: number, mtimeMs: number): string {
  return `"${sha256Hex(`${absPath}|${size}|${Math.floor(mtimeMs)}`).slice(0, 20)}"`;
}

function etagMatchesHeader(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch;
  if (!raw || !raw.trim()) return false;
  return raw
    .split(',')
    .map((part) => part.trim())
    .some((part) => part === '*' || part === etag || part === `W/${etag}` || `W/${part}` === etag);
}

async function pruneThumbCacheIfNeeded(cacheDir: string): Promise<void> {
  if (thumbPruning) return;
  thumbPruning = true;
  try {
    const names = await fs.promises.readdir(cacheDir);
    const entries: Array<{ filePath: string; size: number; mtimeMs: number }> = [];
    let total = 0;
    for (const name of names) {
      if (!name.endsWith('.jpg')) continue;
      const filePath = path.join(cacheDir, name);
      try {
        const st = await fs.promises.stat(filePath);
        total += st.size;
        entries.push({ filePath, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // ignore race
      }
    }
    if (total <= THUMB_CACHE_HIGH_WATER_BYTES) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of entries) {
      if (total <= THUMB_CACHE_LOW_WATER_BYTES) break;
      await fs.promises.rm(item.filePath, { force: true }).catch(() => undefined);
      total -= item.size;
    }
  } catch {
    // ignore missing dir
  } finally {
    thumbPruning = false;
  }
}

export async function resolveScaledImageThumbnail(opts: {
  absPath: string;
  size: number;
  mtimeMs: number;
  contentType: string;
  maxWidth: number;
  quality?: number;
  cacheDir: string;
}): Promise<{ absPath: string; size: number; contentType: string; etag: string } | null> {
  const mime = opts.contentType.split(';')[0]!.trim().toLowerCase();
  if (!SCALABLE_IMAGE_MIMES.has(mime)) return null;
  const isHeic = mime === 'image/heic' || mime === 'image/heif';
  if (isHeic && process.platform !== 'darwin') return null;
  if (!isHeic && opts.size <= THUMB_MIN_ORIGINAL_BYTES) return null;

  const clampedWidth = Math.max(128, Math.min(1440, Math.round(opts.maxWidth)));
  const clampedQuality = Math.max(40, Math.min(95, Math.round(opts.quality ?? 82)));

  // Skip scaling if original image is already narrower than target width (except HEIC, which must transcode to JPEG for web preview).
  if (!isHeic) {
    try {
      const handle = await fs.promises.open(opts.absPath, fs.constants.O_RDONLY | O_NOFOLLOW_FLAG);
      try {
        const toRead = Math.min(opts.size, 64 * 1024);
        const head = Buffer.allocUnsafe(toRead);
        let readSoFar = 0;
        while (readSoFar < toRead) {
          const { bytesRead } = await handle.read(head, readSoFar, toRead - readSoFar, readSoFar);
          if (bytesRead <= 0) break;
          readSoFar += bytesRead;
        }
        const dims = readImageDimensions(head.subarray(0, readSoFar));
        if (dims && dims.width > 0 && dims.width <= clampedWidth && dims.height <= clampedWidth) {
          return null;
        }
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      return null;
    }
  }

  const key = sha256Hex(`${opts.absPath}|${opts.size}|${Math.floor(opts.mtimeMs)}|w=${clampedWidth}|q=${clampedQuality}`).slice(0, 32);
  const cachedFile = path.join(opts.cacheDir, `${key}.jpg`);
  const thumbEtag = `"t-${key.slice(0, 18)}"`;
  try {
    const st = await fs.promises.stat(cachedFile);
    if (st.isFile() && st.size > 0) {
      return { absPath: cachedFile, size: st.size, contentType: 'image/jpeg', etag: thumbEtag };
    }
  } catch {
    // cache miss
  }

  const existing = thumbInFlight.get(cachedFile);
  if (existing) {
    return existing;
  }

  const task = runWithThumbSlot(async () => {
    try {
      const st = await fs.promises.stat(cachedFile);
      if (st.isFile() && st.size > 0) {
        return { absPath: cachedFile, size: st.size, contentType: 'image/jpeg', etag: thumbEtag };
      }
    } catch {
      // cache miss
    }

    const tmpPath = `${cachedFile}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    try {
      await fs.promises.mkdir(opts.cacheDir, { recursive: true });
      if (process.platform === 'darwin') {
        await execFileAsync(
          'sips',
          ['-Z', String(clampedWidth), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(clampedQuality), opts.absPath, '--out', tmpPath],
          { timeout: 4000, windowsHide: true },
        );
      } else {
        const ffmpegQ = Math.max(2, Math.min(31, Math.round(31 - (clampedQuality / 100) * 29)));
        await execFileAsync(
          'ffmpeg',
          ['-y', '-v', 'error', '-i', opts.absPath, '-vf', `scale='min(${clampedWidth},iw)':-2`, '-q:v', String(ffmpegQ), '-frames:v', '1', tmpPath],
          { timeout: 4000, windowsHide: true },
        );
      }
      const st = await fs.promises.stat(tmpPath);
      if (!st.isFile() || st.size === 0) {
        await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
        return null;
      }
      await fs.promises.rename(tmpPath, cachedFile);
      thumbWriteCount += 1;
      if (thumbWriteCount % 25 === 0) {
        void pruneThumbCacheIfNeeded(opts.cacheDir);
      }
      return { absPath: cachedFile, size: st.size, contentType: 'image/jpeg', etag: thumbEtag };
    } catch {
      await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
      return null;
    }
  }).finally(() => {
    if (thumbInFlight.get(cachedFile) === task) {
      thumbInFlight.delete(cachedFile);
    }
  });
  thumbInFlight.set(cachedFile, task);
  return task;
}

function buildContentDisposition(disposition: 'inline' | 'attachment', rawName: string): string {
  const sanitized = rawName.replace(/[\x00-\x1f\x7f]+/g, '_').trim();
  // Round-trip through UTF-8 so unpaired surrogates become U+FFFD and encodeURIComponent never throws URIError.
  const cleanName = Buffer.from(sanitized, 'utf8').toString('utf8') || 'download';

  const rawExt = path.extname(cleanName).replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
  const ext = rawExt.length <= 32 ? rawExt : '';
  const asciiRaw = cleanName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
  const safeFallback =
    asciiRaw.length > 140
      ? `${asciiRaw.slice(0, Math.max(16, 140 - ext.length))}${ext}`
      : asciiRaw || 'download';

  const encodedName = encodeURIComponent(cleanName).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${safeFallback}"; filename*=UTF-8''${encodedName}`;
}

/**
 * Streams a file over HTTP with RFC 7233 `Range` (`206 Partial Content` / `416`), `ETag`/`304`, and `HEAD` support.
 */
export function serveRangeFile(
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    absPath: string;
    size: number;
    contentType: string;
    name: string;
    disposition: 'inline' | 'attachment';
    cacheControl?: string;
    etag?: string;
    allowCrossSite?: boolean;
  },
): void {
  const safeContentType = opts.contentType.replace(/[\x00-\x1f\x7f]+/g, '') || 'application/octet-stream';
  const baseHeaders: Record<string, string | number> = {
    'Accept-Ranges': 'bytes',
    'Content-Type': safeContentType,
    'Content-Disposition': buildContentDisposition(opts.disposition, opts.name),
    'Content-Security-Policy': 'sandbox',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': opts.cacheControl ?? 'no-store',
    ...(opts.etag ? { ETag: opts.etag } : {}),
  };

  if (!opts.allowCrossSite && req.headers['sec-fetch-site'] === 'cross-site') {
    throw forbidden('cross-site media range access forbidden');
  }
  const method = (req.method ?? 'GET').toUpperCase();
  if (opts.etag && !req.headers.range && etagMatchesHeader(req.headers['if-none-match'], opts.etag)) {
    res.writeHead(304, {
      ETag: opts.etag,
      'Cache-Control': opts.cacheControl ?? 'no-store',
      'Accept-Ranges': 'bytes',
    });
    res.end();
    return;
  }
  const parsed = parseByteRangeHeader(req.headers.range, opts.size);

  if (parsed === 'unsatisfiable') {
    res.writeHead(416, {
      ...baseHeaders,
      'Content-Range': `bytes */${opts.size}`,
      'Content-Length': 0,
    });
    res.end();
    return;
  }

  if (parsed) {
    const { start, end } = parsed;
    const chunkLen = end - start + 1;
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${opts.size}`,
      'Content-Length': chunkLen,
    });
    if (method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(opts.absPath, {
      start,
      end,
      ...(chunkLen >= 256 * 1024 ? { highWaterMark: 256 * 1024 } : {}),
    });
    res.once('close', () => {
      if (!stream.destroyed) stream.destroy();
    });
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.destroy();
    });
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    ...baseHeaders,
    'Content-Length': opts.size,
  });
  if (method === 'HEAD' || opts.size === 0) {
    res.end();
    return;
  }
  const stream = fs.createReadStream(
    opts.absPath,
    opts.size >= 256 * 1024 ? { highWaterMark: 256 * 1024 } : undefined,
  );
  res.once('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(500);
    res.destroy();
  });
  stream.pipe(res);
}

export function readImageDimensions(buf: Buffer): { width: number; height: number } | null {
  // PNG: 8-byte sig + IHDR width/height at offsets 16, 20
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF: GIF87a / GIF89a width/height at offsets 6, 8 (LE)
  if (buf.length >= 10 && buf.toString('ascii', 0, 3) === 'GIF') {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // WebP RIFF/VP8X/VP8
  if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && buf.length >= 30) {
      const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      return { width: w, height: h };
    }
    if (chunk === 'VP8 ' && buf.length >= 30) {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
  }
  // JPEG SOF0..SOF3
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = buf[i + 1]!;
      if (marker >= 0xc0 && marker <= 0xc3) {
        return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = buf.readUInt16BE(i + 2);
      if (segLen < 2) break;
      i += 2 + segLen;
    }
  }
  return null;
}

export function maxSizeForFilename(name: string): number {
  const ext = path.extname(name).toLowerCase().replace(/^\./, '');
  if (VIDEO_EXTS.has(ext)) return MAX_ATTACHMENT_VIDEO_BYTES;
  if (AUDIO_MIME[ext]) return MAX_ATTACHMENT_AUDIO_BYTES;
  if (IMAGE_MIME[ext]) return MAX_ATTACHMENT_IMAGE_BYTES;
  return MAX_ATTACHMENT_DEFAULT_BYTES;
}

const O_NOFOLLOW_FLAG = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;

function isEnoent(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'ENOENT';
}

function isEloop(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === 'ELOOP';
}

async function pathExistsAsync(targetPath: string): Promise<boolean> {
  try {
    await fs.promises.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Streams a regular file (rejecting symlinks via O_NOFOLLOW) and computes its SHA-256 hex digest
 * without loading the full file into memory or blocking the event loop.
 */
export async function computeFileSha256(absPath: string): Promise<string> {
  if (O_NOFOLLOW_FLAG === 0) {
    const lst = await fs.promises.lstat(absPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw badRequest('invalid staged upload file');
    }
  }
  const handle = await fs.promises.open(absPath, fs.constants.O_RDONLY | O_NOFOLLOW_FLAG);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw badRequest('invalid staged upload file');
    }
    const hash = createHash('sha256');
    const stream = handle.createReadStream({ autoClose: false, highWaterMark: 256 * 1024 });
    await pipeline(stream, hash);
    return hash.digest('hex');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function computeFileSha256Sync(absPath: string): string {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(absPath, 'r');
  try {
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function utf8BoundaryEnd(buf: Buffer, maxBytes: number, totalBytes = buf.length): number {
  let end = Math.min(maxBytes, buf.length);
  // Avoid cutting inside a multi-byte UTF-8 sequence when more bytes follow in the source text/file.
  if (end < totalBytes && end > 0) {
    let start = end - 1;
    while (start > Math.max(0, end - 4) && (buf[start]! & 0xc0) === 0x80) {
      start--;
    }
    const lead = buf[start]!;
    const expectedLen =
      (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4;
    if (start + expectedLen > end) {
      end = start;
    }
  }
  return end;
}

function sliceUtf8ByByteBudget(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 };
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }
  const buf = Buffer.from(text, 'utf8');
  const end = utf8BoundaryEnd(buf, maxBytes);
  return {
    text: buf.subarray(0, end).toString('utf8'),
    truncated: true,
  };
}

const MAX_IMAGE_DATA_CACHE_ENTRIES = 64;
const MAX_IMAGE_DATA_CACHE_BYTES = 96 * 1024 * 1024;
const MAX_PLAIN_TEXT_CACHE_ENTRIES = 128;
const MAX_PLAIN_TEXT_CACHE_ENTRY_BYTES = 512 * 1024;
const MAX_DOC_EXTRACT_BYTES = 32 * 1024 * 1024;
const MAX_REAL_BASE_CACHE_ENTRIES = 256;
const MAX_SAFE_PATH_CACHE_ENTRIES = 512;
const MAX_ATTACHMENT_FILE_CACHE_ENTRIES = 512;

interface ImageDataResult {
  dataUrl: string;
  width?: number;
  height?: number;
  scale: number;
}

interface CachedSafePathEntry {
  resolved: string;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface CachedAttachmentFileEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  contentType: string;
  name: string;
}

interface CachedImageDataEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  approxBytes: number;
  result: ImageDataResult;
}

interface CachedPlainTextEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  capBytes: number;
  kind: 'text' | 'binary';
  text: string;
  truncated: boolean;
}

function openNoFollowReadSync(
  absPath: string,
  notFoundMsg: string,
): number {
  if (O_NOFOLLOW_FLAG === 0) {
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(absPath);
    } catch (err) {
      if (isEnoent(err)) throw notFound(notFoundMsg);
      throw err;
    }
    if (lst.isSymbolicLink()) {
      throw forbidden('symlinks are forbidden inside agent storage');
    }
  }
  try {
    return fs.openSync(absPath, fs.constants.O_RDONLY | O_NOFOLLOW_FLAG);
  } catch (err) {
    if (isEnoent(err)) throw notFound(notFoundMsg);
    if (isEloop(err)) throw forbidden('symlinks are forbidden inside agent storage');
    throw err;
  }
}

function readBoundedFromFdSync(fd: number, maxBytes: number): Buffer {
  if (maxBytes <= 0) return Buffer.alloc(0);
  const chunkSize = Math.min(256 * 1024, maxBytes);
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < maxBytes) {
    const toRead = Math.min(chunkSize, maxBytes - total);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, total);
    if (bytesRead <= 0) break;
    chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    total += bytesRead;
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

async function openNoFollowReadAsync(
  absPath: string,
  notFoundMsg: string,
): Promise<fs.promises.FileHandle> {
  if (O_NOFOLLOW_FLAG === 0) {
    let lst: fs.Stats;
    try {
      lst = await fs.promises.lstat(absPath);
    } catch (err) {
      if (isEnoent(err)) throw notFound(notFoundMsg);
      throw err;
    }
    if (lst.isSymbolicLink()) {
      throw forbidden('symlinks are forbidden inside agent storage');
    }
  }
  try {
    return await fs.promises.open(absPath, fs.constants.O_RDONLY | O_NOFOLLOW_FLAG);
  } catch (err) {
    if (isEnoent(err)) throw notFound(notFoundMsg);
    if (isEloop(err)) throw forbidden('symlinks are forbidden inside agent storage');
    throw err;
  }
}

async function readBoundedFromHandle(handle: fs.promises.FileHandle, maxBytes: number): Promise<Buffer> {
  if (maxBytes <= 0) return Buffer.alloc(0);
  const chunkSize = Math.min(256 * 1024, maxBytes);
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < maxBytes) {
    const toRead = Math.min(chunkSize, maxBytes - total);
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, total);
    if (bytesRead <= 0) break;
    chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    total += bytesRead;
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

function decodePlainTextAttachment(
  buf: Buffer,
  totalBytes: number,
  maxBytes: number,
): { kind: 'text' | 'binary'; text: string; truncated: boolean; bytes: number } {
  const safeMaxBytes = Math.max(0, maxBytes);
  const cap = Math.min(totalBytes, safeMaxBytes);
  const probeLen = Math.min(buf.length, 8192);
  let controlCount = 0;
  let hasNul = false;
  for (let i = 0; i < probeLen; i++) {
    const b = buf[i]!;
    if (b === 0) {
      hasNul = true;
      break;
    }
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      controlCount += 1;
    }
  }
  const isBinary = hasNul || (probeLen > 0 && controlCount / probeLen > 0.3);
  if (isBinary) {
    return {
      kind: 'binary',
      text: '',
      truncated: totalBytes > cap,
      bytes: totalBytes,
    };
  }
  const textEnd = totalBytes > cap ? utf8BoundaryEnd(buf, safeMaxBytes, totalBytes) : buf.length;
  const rawDecoded = buf.subarray(0, textEnd).toString('utf8');
  // Re-clamp when invalid UTF-8 bytes expand into multi-byte U+FFFD replacement sequences
  const budgeted = Buffer.byteLength(rawDecoded, 'utf8') > safeMaxBytes
    ? sliceUtf8ByByteBudget(rawDecoded, safeMaxBytes)
    : { text: rawDecoded, truncated: false };
  return {
    kind: 'text',
    text: budgeted.text,
    truncated: totalBytes > textEnd || budgeted.truncated,
    bytes: totalBytes,
  };
}

export class AttachmentService {
  readonly dataDir: string;
  private readonly stagingRoot: string;
  private readonly docExtractCache = new Map<
    string,
    { size: number; mtimeMs: number; ctimeMs: number; ino: number; kind: 'text' | 'binary'; text: string; truncated: boolean }
  >();
  private readonly plainTextCache = new Map<string, CachedPlainTextEntry>();
  private readonly imageDataCache = new Map<string, CachedImageDataEntry>();
  private imageDataCacheBytes = 0;
  private readonly realBaseCache = new Map<string, string>();
  private readonly safePathCache = new Map<string, CachedSafePathEntry>();
  private readonly attachmentFileCache = new Map<string, CachedAttachmentFileEntry>();

  constructor(private readonly db: HostDatabase) {
    this.dataDir = this.db.dataDir;
    this.stagingRoot = path.join(path.dirname(this.db.agentsDir), '.uploads');
  }

  private setRealBaseCache(baseRoot: string, realBase: string): void {
    if (this.realBaseCache.has(baseRoot)) {
      this.realBaseCache.delete(baseRoot);
    } else if (this.realBaseCache.size >= MAX_REAL_BASE_CACHE_ENTRIES) {
      const oldest = this.realBaseCache.keys().next().value;
      if (oldest !== undefined) this.realBaseCache.delete(oldest);
    }
    this.realBaseCache.set(baseRoot, realBase);
  }

  private getRealBaseSync(baseRoot: string): string {
    const cached = this.realBaseCache.get(baseRoot);
    if (cached !== undefined) {
      this.realBaseCache.delete(baseRoot);
      this.realBaseCache.set(baseRoot, cached);
      return cached;
    }
    if (fs.existsSync(baseRoot)) {
      const realBase = fs.realpathSync(baseRoot);
      this.setRealBaseCache(baseRoot, realBase);
      return realBase;
    }
    return baseRoot;
  }

  private async getRealBaseAsync(baseRoot: string): Promise<string> {
    const cached = this.realBaseCache.get(baseRoot);
    if (cached !== undefined) {
      this.realBaseCache.delete(baseRoot);
      this.realBaseCache.set(baseRoot, cached);
      return cached;
    }
    try {
      const realBase = await fs.promises.realpath(baseRoot);
      this.setRealBaseCache(baseRoot, realBase);
      return realBase;
    } catch (err) {
      if (!isEnoent(err)) throw err;
      return baseRoot;
    }
  }

  async getRealAgentsDirAsync(): Promise<string> {
    return this.getRealBaseAsync(path.resolve(this.db.agentsDir));
  }

  private setSafePathCache(cacheKey: string, resolved: string, stat: fs.Stats): void {
    if (this.safePathCache.has(cacheKey)) {
      this.safePathCache.delete(cacheKey);
    } else if (this.safePathCache.size >= MAX_SAFE_PATH_CACHE_ENTRIES) {
      const oldest = this.safePathCache.keys().next().value;
      if (oldest !== undefined) this.safePathCache.delete(oldest);
    }
    this.safePathCache.set(cacheKey, {
      resolved,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
    });
  }

  private deleteCachedImageData(resolved: string): void {
    const prev = this.imageDataCache.get(resolved);
    if (prev) {
      this.imageDataCacheBytes -= prev.approxBytes;
      this.imageDataCache.delete(resolved);
    }
  }

  private invalidateResolvedCaches(resolved: string, safePathKey?: string, agentId?: string): void {
    if (safePathKey !== undefined) {
      this.safePathCache.delete(safePathKey);
    } else {
      for (const [k, v] of this.safePathCache) {
        if (v.resolved === resolved) {
          this.safePathCache.delete(k);
        }
      }
    }
    this.deleteCachedImageData(resolved);
    this.plainTextCache.delete(resolved);
    this.docExtractCache.delete(resolved);
    if (agentId !== undefined) {
      this.attachmentFileCache.delete(`${agentId}\0${resolved}`);
    } else {
      const suffix = `\0${resolved}`;
      for (const k of this.attachmentFileCache.keys()) {
        if (k.endsWith(suffix)) {
          this.attachmentFileCache.delete(k);
        }
      }
    }
  }

  private setAttachmentFileCache(
    cacheKey: string,
    stat: fs.Stats,
    contentType: string,
    name: string,
  ): void {
    if (this.attachmentFileCache.has(cacheKey)) {
      this.attachmentFileCache.delete(cacheKey);
    } else if (this.attachmentFileCache.size >= MAX_ATTACHMENT_FILE_CACHE_ENTRIES) {
      const oldest = this.attachmentFileCache.keys().next().value;
      if (oldest !== undefined) this.attachmentFileCache.delete(oldest);
    }
    this.attachmentFileCache.set(cacheKey, {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino,
      contentType,
      name,
    });
  }

  private validateAgentPathInputs(rawPath: string, expectedAgentId?: string): string {
    if (!rawPath || typeof rawPath !== 'string') throw badRequest('missing path');
    if (rawPath.includes('\0')) throw badRequest('invalid path');
    const normalizedInput = rawPath.replace(/\\/g, '/');
    if (normalizedInput.split('/').includes('..')) {
      throw forbidden('path traversal forbidden');
    }
    if (expectedAgentId !== undefined) {
      if (
        !expectedAgentId ||
        expectedAgentId === '.' ||
        expectedAgentId === '..' ||
        expectedAgentId.includes('/') ||
        expectedAgentId.includes('\\') ||
        expectedAgentId.includes('..') ||
        /[\x00-\x1f\x7f]/.test(expectedAgentId)
      ) {
        throw forbidden('invalid agentId');
      }
    }
    return expectedAgentId
      ? path.resolve(this.db.agentsDir, expectedAgentId)
      : path.resolve(this.db.agentsDir);
  }

  private assertRealContainedWithStatSync(
    targetPath: string,
    baseRoot: string,
    preResolvedRealBase?: string,
  ): { targetPath: string; stat: fs.Stats | null } {
    const realBase = preResolvedRealBase ?? this.getRealBaseSync(baseRoot);
    if (fs.existsSync(targetPath)) {
      const lst = fs.lstatSync(targetPath);
      if (lst.isSymbolicLink()) {
        throw forbidden('symlinks are forbidden inside agent storage');
      }
      if (lst.isFile() && lst.nlink > 1) {
        throw forbidden('hardlinks are forbidden inside agent storage');
      }
      const realTarget = fs.realpathSync(targetPath);
      if (!realTarget.startsWith(realBase + path.sep) && realTarget !== realBase) {
        throw forbidden('resolved path escapes allowed agent data root');
      }
      return { targetPath, stat: lst };
    }
    let probe = path.dirname(targetPath);
    while (probe && !fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (fs.existsSync(probe)) {
      const realParent = fs.realpathSync(probe);
      if (!realParent.startsWith(realBase + path.sep) && realParent !== realBase) {
        throw forbidden('resolved parent escapes allowed agent data root');
      }
    }
    return { targetPath, stat: null };
  }

  private async assertRealContainedWithStatAsync(
    targetPath: string,
    baseRoot: string,
    preResolvedRealBase?: string,
  ): Promise<{ targetPath: string; stat: fs.Stats | null }> {
    const realBase = preResolvedRealBase ?? (await this.getRealBaseAsync(baseRoot));
    let lst: fs.Stats | undefined;
    try {
      lst = await fs.promises.lstat(targetPath);
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    if (lst) {
      if (lst.isSymbolicLink()) {
        throw forbidden('symlinks are forbidden inside agent storage');
      }
      if (lst.isFile() && lst.nlink > 1) {
        throw forbidden('hardlinks are forbidden inside agent storage');
      }
      const realTarget = await fs.promises.realpath(targetPath);
      if (!realTarget.startsWith(realBase + path.sep) && realTarget !== realBase) {
        throw forbidden('resolved path escapes allowed agent data root');
      }
      return { targetPath, stat: lst };
    }
    let probe = path.dirname(targetPath);
    while (probe && !(await pathExistsAsync(probe))) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (await pathExistsAsync(probe)) {
      const realParent = await fs.promises.realpath(probe);
      if (!realParent.startsWith(realBase + path.sep) && realParent !== realBase) {
        throw forbidden('resolved parent escapes allowed agent data root');
      }
    }
    return { targetPath, stat: null };
  }

  resolveSafeAgentPath(rawPath: string, expectedAgentId?: string): string {
    const baseRoot = this.validateAgentPathInputs(rawPath, expectedAgentId);
    const cacheKey = `${expectedAgentId ?? ''}\0${rawPath}`;
    const cached = this.safePathCache.get(cacheKey);
    if (cached) {
      try {
        const lst = fs.lstatSync(cached.resolved);
        if (lst.isSymbolicLink()) {
          this.invalidateResolvedCaches(cached.resolved, cacheKey, expectedAgentId);
          throw forbidden('symlinks are forbidden inside agent storage');
        }
        if (
          lst.isFile() &&
          lst.nlink <= 1 &&
          lst.ino === cached.ino &&
          lst.size === cached.size &&
          lst.mtimeMs === cached.mtimeMs &&
          lst.ctimeMs === cached.ctimeMs
        ) {
          this.safePathCache.delete(cacheKey);
          this.safePathCache.set(cacheKey, cached);
          return cached.resolved;
        }
        this.invalidateResolvedCaches(cached.resolved, cacheKey, expectedAgentId);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        this.invalidateResolvedCaches(cached.resolved, cacheKey, expectedAgentId);
      }
    }

    const realBase = this.getRealBaseSync(baseRoot);
    const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseRoot, rawPath);
    const inLogicalBase = resolved.startsWith(baseRoot + path.sep) || resolved === baseRoot;
    const inRealBase = resolved.startsWith(realBase + path.sep) || resolved === realBase;
    if (!inLogicalBase && !inRealBase) {
      throw forbidden('path outside allowed agent data root');
    }
    const { targetPath, stat } = this.assertRealContainedWithStatSync(resolved, baseRoot, realBase);
    if (stat && stat.isFile() && stat.nlink <= 1) {
      this.setSafePathCache(cacheKey, targetPath, stat);
    }
    return targetPath;
  }

  private async resolveSafeAgentPathWithStatAsync(
    rawPath: string,
    expectedAgentId?: string,
  ): Promise<{ resolved: string; stat: fs.Stats | null }> {
    const baseRoot = this.validateAgentPathInputs(rawPath, expectedAgentId);
    const cacheKey = `${expectedAgentId ?? ''}\0${rawPath}`;
    const cached = this.safePathCache.get(cacheKey);
    if (cached) {
      try {
        const lst = await fs.promises.lstat(cached.resolved);
        if (lst.isSymbolicLink()) {
          this.invalidateResolvedCaches(cached.resolved, cacheKey, expectedAgentId);
          throw forbidden('symlinks are forbidden inside agent storage');
        }
        if (
          lst.isFile() &&
          lst.nlink <= 1 &&
          lst.ino === cached.ino &&
          lst.size === cached.size &&
          lst.mtimeMs === cached.mtimeMs &&
          lst.ctimeMs === cached.ctimeMs
        ) {
          this.safePathCache.delete(cacheKey);
          this.safePathCache.set(cacheKey, cached);
          return { resolved: cached.resolved, stat: lst };
        }
        this.invalidateResolvedCaches(cached.resolved, cacheKey, expectedAgentId);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        this.invalidateResolvedCaches(cached.resolved, cacheKey, expectedAgentId);
      }
    }

    const realBase = await this.getRealBaseAsync(baseRoot);
    const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseRoot, rawPath);
    const inLogicalBase = resolved.startsWith(baseRoot + path.sep) || resolved === baseRoot;
    const inRealBase = resolved.startsWith(realBase + path.sep) || resolved === realBase;
    if (!inLogicalBase && !inRealBase) {
      throw forbidden('path outside allowed agent data root');
    }
    const { targetPath, stat } = await this.assertRealContainedWithStatAsync(resolved, baseRoot, realBase);
    if (stat && stat.isFile() && stat.nlink <= 1) {
      this.setSafePathCache(cacheKey, targetPath, stat);
    }
    return { resolved: targetPath, stat };
  }

  async resolveSafeAgentPathAsync(rawPath: string, expectedAgentId?: string): Promise<string> {
    const { resolved } = await this.resolveSafeAgentPathWithStatAsync(rawPath, expectedAgentId);
    return resolved;
  }

  private async resolveSafePathForReadAsync(
    rawPath: string,
    expectedAgentId?: string,
  ): Promise<{ resolved: string; stat: fs.Stats | null }> {
    if (this.resolveSafeAgentPathAsync !== AttachmentService.prototype.resolveSafeAgentPathAsync) {
      const resolved = await this.resolveSafeAgentPathAsync(rawPath, expectedAgentId);
      return { resolved, stat: null };
    }
    return this.resolveSafeAgentPathWithStatAsync(rawPath, expectedAgentId);
  }

  private lastUploadGcMs = 0;
  private readonly completedUploads = new Map<string, CompletedUploadRecord>();
  private readonly uploadLocks = new Map<string, Promise<void>>();

  private async withUploadLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.uploadLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current, () => current);
    this.uploadLocks.set(key, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.uploadLocks.get(key) === tail) {
        this.uploadLocks.delete(key);
      }
    }
  }

  private pruneCompletedUploads(now: number): void {
    for (const [key, entry] of this.completedUploads) {
      if (now - entry.committedAtMs > COMPLETED_UPLOAD_TTL_MS) {
        this.completedUploads.delete(key);
      }
    }
    while (this.completedUploads.size > MAX_COMPLETED_UPLOAD_ENTRIES) {
      const oldestKey = this.completedUploads.keys().next().value;
      if (oldestKey === undefined) break;
      this.completedUploads.delete(oldestKey);
    }
  }

  private gcStaleUploads(): void {
    const now = Date.now();
    if (now - this.lastUploadGcMs < 60_000) return;
    this.lastUploadGcMs = now;
    this.pruneCompletedUploads(now);
    try {
      if (!fs.existsSync(this.stagingRoot)) return;
      const cutoff = now - STALE_UPLOAD_TTL_MS;
      const entries = fs.readdirSync(this.stagingRoot);
      const entrySet = new Set(entries);
      for (const name of entries) {
        if (name.endsWith('.meta.json')) {
          const stem = name.slice(0, -'.meta.json'.length);
          if (this.isUploadStemActive(stem)) continue;
          const metaPath = path.join(this.stagingRoot, name);
          try {
            const st = fs.statSync(metaPath);
            if (st.mtimeMs < cutoff && !this.isUploadStemActive(stem)) {
              fs.rmSync(metaPath, { force: true });
              fs.rmSync(path.join(this.stagingRoot, `${stem}.part`), { force: true });
            }
          } catch {
            // ignore per-entry cleanup failures
          }
        } else if (name.endsWith('.part')) {
          const stem = name.slice(0, -'.part'.length);
          if (entrySet.has(`${stem}.meta.json`)) continue;
          if (this.isUploadStemActive(stem)) continue;
          const partPath = path.join(this.stagingRoot, name);
          try {
            const st = fs.statSync(partPath);
            if (st.mtimeMs < cutoff && !this.isUploadStemActive(stem)) {
              fs.rmSync(partPath, { force: true });
            }
          } catch {
            // ignore per-entry cleanup failures
          }
        }
      }
    } catch {
      // ignore cleanup failures
    }
  }

  private isUploadStemActive(stem: string, excludeStem?: string): boolean {
    if (excludeStem && stem === excludeStem) return true;
    for (const key of this.uploadLocks.keys()) {
      if (sha256Hex(Buffer.from(key, 'utf8')) === stem) return true;
    }
    return false;
  }

  private async gcStaleUploadsAsync(excludeStem?: string): Promise<void> {
    const now = Date.now();
    if (now - this.lastUploadGcMs < 60_000) return;
    this.lastUploadGcMs = now;
    this.pruneCompletedUploads(now);
    try {
      const cutoff = now - STALE_UPLOAD_TTL_MS;
      const entries = await fs.promises.readdir(this.stagingRoot);
      const entrySet = new Set(entries);
      for (const name of entries) {
        if (name.endsWith('.meta.json')) {
          const stem = name.slice(0, -'.meta.json'.length);
          if (this.isUploadStemActive(stem, excludeStem)) continue;
          const metaPath = path.join(this.stagingRoot, name);
          try {
            const st = await fs.promises.stat(metaPath);
            if (st.mtimeMs < cutoff && !this.isUploadStemActive(stem, excludeStem)) {
              await fs.promises.rm(metaPath, { force: true });
              await fs.promises.rm(path.join(this.stagingRoot, `${stem}.part`), { force: true });
            }
          } catch {
            // ignore per-entry cleanup failures
          }
        } else if (name.endsWith('.part')) {
          const stem = name.slice(0, -'.part'.length);
          if (entrySet.has(`${stem}.meta.json`)) continue;
          if (this.isUploadStemActive(stem, excludeStem)) continue;
          const partPath = path.join(this.stagingRoot, name);
          try {
            const st = await fs.promises.stat(partPath);
            if (st.mtimeMs < cutoff && !this.isUploadStemActive(stem, excludeStem)) {
              await fs.promises.rm(partPath, { force: true });
            }
          } catch {
            // ignore per-entry cleanup failures
          }
        }
      }
    } catch {
      // ignore cleanup failures
    }
  }

  private prepareSingleUpload(filenameRaw: string, bytesBase64: string): { filename: string; buf: Buffer } {
    const filename = validateFilename(filenameRaw);
    const buf = Buffer.from(bytesBase64, 'base64');
    const maxAllowedBytes = maxSizeForFilename(filename);
    if (buf.length > maxAllowedBytes) {
      throw new HttpError(413, `attachment exceeds size limit (${maxAllowedBytes} bytes)`);
    }
    return { filename, buf };
  }

  private buildAttachmentStoragePath(agentId: string, filename: string): { dir: string; absPath: string } {
    const dir = path.join(this.db.agentsDir, agentId, 'attachments');
    const stored = `${Date.now()}-${uuid().slice(0, 8)}-${clampStoredBasename(filename)}`;
    return { dir, absPath: path.join(dir, stored) };
  }

  uploadSingle(agentId: string, userId: string, filenameRaw: string, bytesBase64: string): { path: string } {
    const { filename, buf } = this.prepareSingleUpload(filenameRaw, bytesBase64);
    return this.commitBuffer(agentId, userId, filename, buf);
  }

  async uploadSingleAsync(
    agentId: string,
    userId: string,
    filenameRaw: string,
    bytesBase64: string,
  ): Promise<{ path: string }> {
    const { filename, buf } = this.prepareSingleUpload(filenameRaw, bytesBase64);
    return this.commitBufferAsync(agentId, userId, filename, buf);
  }

  uploadChunk(params: {
    agentId: string;
    userId: string;
    uploadId: string;
    filename: string;
    offset: number;
    totalSize: number;
    bytesBase64: string;
  }): { committedPath?: string } {
    return this.uploadChunkBuffer({
      agentId: params.agentId,
      userId: params.userId,
      uploadId: params.uploadId,
      filename: params.filename,
      offset: params.offset,
      totalSize: params.totalSize,
      chunk: Buffer.from(params.bytesBase64, 'base64'),
    });
  }

  private validateChunkUploadParams(params: {
    agentId: string;
    userId: string;
    uploadId: string;
    filename: string;
    offset: number;
    totalSize: number;
    chunk: Buffer;
  }): { filename: string; doneKey: string } {
    const filename = validateFilename(params.filename);
    if (!params.uploadId || typeof params.uploadId !== 'string') {
      throw badRequest('missing uploadId');
    }
    if (params.totalSize < 0 || !Number.isSafeInteger(params.totalSize)) {
      throw badRequest('invalid totalSize');
    }
    const maxAllowedBytes = maxSizeForFilename(filename);
    if (params.totalSize > maxAllowedBytes) {
      throw new HttpError(413, `attachment exceeds size limit (${maxAllowedBytes} bytes)`);
    }
    if (params.offset < 0 || !Number.isSafeInteger(params.offset)) {
      throw badRequest('invalid offset');
    }
    if (params.offset + params.chunk.length > params.totalSize) {
      throw badRequest('chunk exceeds totalSize');
    }
    return { filename, doneKey: `${params.userId}:${params.agentId}:${params.uploadId}` };
  }

  private getStagingPaths(userId: string, agentId: string, uploadId: string): { metaPath: string; partPath: string } {
    const safeStem = sha256Hex(Buffer.from(`${userId}:${agentId}:${uploadId}`, 'utf8'));
    return {
      metaPath: path.join(this.stagingRoot, `${safeStem}.meta.json`),
      partPath: path.join(this.stagingRoot, `${safeStem}.part`),
    };
  }

  private createInitialUploadMeta(userId: string, agentId: string, filename: string, totalSize: number): DiskUploadMeta {
    return {
      userId,
      agentId,
      filename,
      totalSize,
      updatedAtMs: Date.now(),
      ranges: [],
      writtenBytes: 0,
    };
  }

  private validateLoadedUploadMeta(
    meta: DiskUploadMeta,
    userId: string,
    agentId: string,
    filename: string,
    totalSize: number,
  ): void {
    if (
      !meta ||
      typeof meta !== 'object' ||
      Array.isArray(meta) ||
      typeof meta.agentId !== 'string' ||
      typeof meta.filename !== 'string' ||
      typeof meta.totalSize !== 'number' ||
      !Number.isSafeInteger(meta.totalSize) ||
      meta.totalSize < 0 ||
      !Array.isArray(meta.ranges) ||
      meta.ranges.some(
        (r) =>
          !Array.isArray(r) ||
          r.length !== 2 ||
          typeof r[0] !== 'number' ||
          typeof r[1] !== 'number' ||
          !Number.isSafeInteger(r[0]) ||
          !Number.isSafeInteger(r[1]) ||
          r[0] < 0 ||
          r[1] < r[0] ||
          r[1] > meta.totalSize,
      )
    ) {
      throw badRequest('corrupt upload metadata');
    }
    if (
      (meta.userId !== undefined && meta.userId !== userId) ||
      meta.agentId !== agentId ||
      meta.totalSize !== totalSize ||
      meta.filename !== filename
    ) {
      throw badRequest('chunk metadata mismatch');
    }
    if (typeof meta.writtenBytes !== 'number' || !Number.isSafeInteger(meta.writtenBytes) || meta.writtenBytes < 0) {
      meta.writtenBytes = meta.ranges.reduce((acc, [s, e]) => acc + Math.max(0, e - s), 0);
    }
    meta.updatedAtMs = Date.now();
  }

  private isChunkCovered(meta: DiskUploadMeta, offset: number, chunkLen: number): boolean {
    const end = offset + chunkLen;
    return chunkLen === 0 || meta.ranges.some(([s, e]) => s <= offset && e >= end);
  }

  private getUncoveredSubIntervals(
    ranges: ReadonlyArray<readonly [number, number]>,
    offset: number,
    chunkLen: number,
  ): Array<[number, number]> {
    if (chunkLen <= 0) return [];
    let cursor = offset;
    const end = offset + chunkLen;
    const out: Array<[number, number]> = [];
    for (const [rs, re] of ranges) {
      if (re <= cursor) continue;
      if (rs >= end) break;
      if (rs > cursor) out.push([cursor, rs]);
      cursor = Math.max(cursor, re);
      if (cursor >= end) break;
    }
    if (cursor < end) out.push([cursor, end]);
    return out;
  }

  private assertCumulativeChunkSize(
    meta: DiskUploadMeta,
    offset: number,
    chunkLen: number,
    totalSize: number,
  ): Array<[number, number]> {
    const uncovered = this.getUncoveredSubIntervals(meta.ranges, offset, chunkLen);
    const newBytes = uncovered.reduce((acc, [s, e]) => acc + (e - s), 0);
    const unionWritten = meta.ranges.reduce((acc, [s, e]) => acc + Math.max(0, e - s), 0);
    if (Math.max(meta.writtenBytes ?? 0, unionWritten) + newBytes > totalSize) {
      throw badRequest('cumulative chunk writes exceed totalSize');
    }
    return uncovered;
  }

  private recordChunkInMeta(meta: DiskUploadMeta, offset: number, chunkLen: number, totalSize: number): void {
    const end = offset + chunkLen;
    const rawRanges = [...meta.ranges, [offset, end] as [number, number]].sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const [s, e] of rawRanges) {
      if (merged.length === 0 || s > merged[merged.length - 1]![1]) {
        merged.push([s, e]);
      } else {
        merged[merged.length - 1]![1] = Math.max(merged[merged.length - 1]![1], e);
      }
    }
    meta.ranges = merged;
    meta.writtenBytes = merged.reduce((acc, [s, e]) => acc + Math.max(0, e - s), 0);
    void totalSize;
  }

  private isUploadComplete(meta: DiskUploadMeta, totalSize: number): boolean {
    return (
      totalSize === 0 ||
      (meta.ranges.length === 1 && meta.ranges[0]![0] === 0 && meta.ranges[0]![1] >= totalSize)
    );
  }

  private validateCommitInputs(filename: string, totalSize: number): { safeFilename: string; maxAllowedBytes: number } {
    const safeFilename = validateFilename(filename);
    if (!Number.isSafeInteger(totalSize) || totalSize < 0) {
      throw badRequest('invalid totalSize');
    }
    const maxAllowedBytes = maxSizeForFilename(safeFilename);
    if (totalSize > maxAllowedBytes) {
      throw new HttpError(413, `attachment exceeds size limit (${maxAllowedBytes} bytes)`);
    }
    return { safeFilename, maxAllowedBytes };
  }

  private validateStagedFileStat(stagedStat: fs.Stats, maxAllowedBytes: number, totalSize: number): void {
    if (stagedStat.isSymbolicLink() || !stagedStat.isFile()) {
      throw badRequest('invalid staged upload file');
    }
    if (stagedStat.size > maxAllowedBytes) {
      throw new HttpError(413, `attachment exceeds size limit (${maxAllowedBytes} bytes)`);
    }
    if (stagedStat.size !== totalSize) {
      throw badRequest('staged file size mismatch');
    }
  }

  private insertCommittedAttachmentRow(
    agentId: string,
    userId: string,
    safeFilename: string,
    absPath: string,
    totalSize: number,
    sha: string,
  ): string {
    const mime = mimeForFilename(safeFilename);
    this.db.db
      .prepare(
        `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(uuid(), agentId, userId, safeFilename, absPath, mime, totalSize, sha, Date.now());
    return mime;
  }

  uploadChunkBuffer(params: {
    agentId: string;
    userId: string;
    uploadId: string;
    filename: string;
    offset: number;
    totalSize: number;
    chunk: Buffer;
  }): { committedPath?: string } {
    const { filename, doneKey } = this.validateChunkUploadParams(params);
    const { chunk } = params;

    this.gcStaleUploads();
    const completed = this.completedUploads.get(doneKey);
    if (completed) {
      const now = Date.now();
      if (now - completed.committedAtMs <= COMPLETED_UPLOAD_TTL_MS && fs.existsSync(completed.committedPath)) {
        if (completed.filename !== filename || completed.totalSize !== params.totalSize) {
          throw badRequest('chunk metadata mismatch');
        }
        return { committedPath: completed.committedPath };
      }
      this.completedUploads.delete(doneKey);
    }
    fs.mkdirSync(this.stagingRoot, { recursive: true });
    const { metaPath, partPath } = this.getStagingPaths(params.userId, params.agentId, params.uploadId);

    let meta: DiskUploadMeta;
    if (!fs.existsSync(metaPath)) {
      meta = this.createInitialUploadMeta(params.userId, params.agentId, filename, params.totalSize);
      const fdInit = fs.openSync(partPath, 'w');
      fs.closeSync(fdInit);
    } else {
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as DiskUploadMeta;
        this.validateLoadedUploadMeta(meta, params.userId, params.agentId, filename, params.totalSize);
      } catch (err) {
        fs.rmSync(metaPath, { force: true });
        fs.rmSync(partPath, { force: true });
        if (err instanceof HttpError) throw err;
        throw badRequest('corrupt upload metadata');
      }
      if (!fs.existsSync(partPath)) {
        const fdInit = fs.openSync(partPath, 'w');
        fs.closeSync(fdInit);
        meta.ranges = [];
        meta.writtenBytes = 0;
      }
    }

    if (!this.isChunkCovered(meta, params.offset, chunk.length)) {
      const uncovered = this.assertCumulativeChunkSize(meta, params.offset, chunk.length, params.totalSize);
      const fd = fs.openSync(partPath, 'r+');
      try {
        for (const [subStart, subEnd] of uncovered) {
          const sliceStart = subStart - params.offset;
          const sliceLen = subEnd - subStart;
          fs.writeSync(fd, chunk, sliceStart, sliceLen, subStart);
        }
      } finally {
        fs.closeSync(fd);
      }
      this.recordChunkInMeta(meta, params.offset, chunk.length, params.totalSize);
    }

    if (this.isUploadComplete(meta, params.totalSize)) {
      try {
        const { path: committedPath } = this.commitStagedFile(
          params.agentId,
          params.userId,
          filename,
          partPath,
          params.totalSize,
        );
        fs.rmSync(metaPath, { force: true });
        const now = Date.now();
        this.completedUploads.set(doneKey, {
          filename,
          totalSize: params.totalSize,
          committedPath,
          committedAtMs: now,
        });
        this.pruneCompletedUploads(now);
        return { committedPath };
      } catch (err) {
        fs.rmSync(metaPath, { force: true });
        fs.rmSync(partPath, { force: true });
        throw err;
      }
    }

    fs.writeFileSync(metaPath, JSON.stringify(meta));
    return {};
  }

  /**
   * Non-blocking async chunked upload using fs.promises, O_NOFOLLOW staging guards,
   * and per-upload serialization so concurrent chunks do not race on metadata.
   */
  async uploadChunkBufferAsync(params: {
    agentId: string;
    userId: string;
    uploadId: string;
    filename: string;
    offset: number;
    totalSize: number;
    chunk: Buffer;
  }): Promise<{ committedPath?: string }> {
    const { filename, doneKey } = this.validateChunkUploadParams(params);
    const { chunk } = params;
    const callerStem = sha256Hex(Buffer.from(doneKey, 'utf8'));

    await this.gcStaleUploadsAsync(callerStem);

    return this.withUploadLock(doneKey, async () => {
      const completed = this.completedUploads.get(doneKey);
      if (completed) {
        const now = Date.now();
        if (now - completed.committedAtMs <= COMPLETED_UPLOAD_TTL_MS && (await pathExistsAsync(completed.committedPath))) {
          if (completed.filename !== filename || completed.totalSize !== params.totalSize) {
            throw badRequest('chunk metadata mismatch');
          }
          return { committedPath: completed.committedPath };
        }
        this.completedUploads.delete(doneKey);
      }

      await fs.promises.mkdir(this.stagingRoot, { recursive: true });
      const { metaPath, partPath } = this.getStagingPaths(params.userId, params.agentId, params.uploadId);

      const createPartFile = async (): Promise<void> => {
        if (O_NOFOLLOW_FLAG === 0) {
          try {
            const lst = await fs.promises.lstat(partPath);
            if (lst.isSymbolicLink()) {
              throw badRequest('invalid staged upload file');
            }
          } catch (err) {
            if (!isEnoent(err)) throw err;
          }
        }
        let handle: fs.promises.FileHandle;
        try {
          handle = await fs.promises.open(
            partPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW_FLAG,
            0o600,
          );
        } catch (err) {
          if (isEloop(err)) throw badRequest('invalid staged upload file');
          throw err;
        }
        await handle.close();
      };

      let meta: DiskUploadMeta;
      let rawMeta: string | null = null;
      try {
        if (O_NOFOLLOW_FLAG === 0) {
          const lst = await fs.promises.lstat(metaPath);
          if (lst.isSymbolicLink() || !lst.isFile()) {
            throw badRequest('invalid upload metadata');
          }
        }
        const metaHandle = await fs.promises.open(metaPath, fs.constants.O_RDONLY | O_NOFOLLOW_FLAG);
        try {
          rawMeta = await metaHandle.readFile('utf8');
        } finally {
          await metaHandle.close().catch(() => undefined);
        }
      } catch (err) {
        if (isEloop(err)) {
          throw badRequest('invalid upload metadata');
        }
        if (!isEnoent(err)) {
          throw err;
        }
      }

      if (rawMeta === null) {
        meta = this.createInitialUploadMeta(params.userId, params.agentId, filename, params.totalSize);
        await createPartFile();
      } else {
        try {
          meta = JSON.parse(rawMeta) as DiskUploadMeta;
          this.validateLoadedUploadMeta(meta, params.userId, params.agentId, filename, params.totalSize);
        } catch (err) {
          await fs.promises.rm(metaPath, { force: true });
          await fs.promises.rm(partPath, { force: true });
          if (err instanceof HttpError) throw err;
          throw badRequest('corrupt upload metadata');
        }
        try {
          const partStat = await fs.promises.lstat(partPath);
          if (partStat.isSymbolicLink() || !partStat.isFile()) {
            throw badRequest('invalid staged upload file');
          }
        } catch (err) {
          if (isEnoent(err)) {
            await createPartFile();
            meta.ranges = [];
            meta.writtenBytes = 0;
          } else {
            throw err;
          }
        }
      }

      if (!this.isChunkCovered(meta, params.offset, chunk.length)) {
        const uncovered = this.assertCumulativeChunkSize(meta, params.offset, chunk.length, params.totalSize);
        let handle: fs.promises.FileHandle;
        try {
          handle = await fs.promises.open(partPath, fs.constants.O_RDWR | O_NOFOLLOW_FLAG);
        } catch (err) {
          if (isEloop(err)) throw badRequest('invalid staged upload file');
          throw err;
        }
        try {
          const st = await handle.stat();
          if (!st.isFile()) {
            throw badRequest('invalid staged upload file');
          }
          for (const [subStart, subEnd] of uncovered) {
            let written = subStart - params.offset;
            const limit = subEnd - params.offset;
            while (written < limit) {
              const { bytesWritten } = await handle.write(
                chunk,
                written,
                limit - written,
                params.offset + written,
              );
              if (bytesWritten <= 0) {
                throw new Error('short write to staged upload file');
              }
              written += bytesWritten;
            }
          }
        } finally {
          await handle.close().catch(() => undefined);
        }
        this.recordChunkInMeta(meta, params.offset, chunk.length, params.totalSize);
      }

      if (this.isUploadComplete(meta, params.totalSize)) {
        try {
          const { path: committedPath } = await this.commitStagedFileAsync(
            params.agentId,
            params.userId,
            filename,
            partPath,
            params.totalSize,
          );
          await fs.promises.rm(metaPath, { force: true });
          const now = Date.now();
          this.completedUploads.set(doneKey, {
            filename,
            totalSize: params.totalSize,
            committedPath,
            committedAtMs: now,
          });
          this.pruneCompletedUploads(now);
          return { committedPath };
        } catch (err) {
          await fs.promises.rm(metaPath, { force: true });
          await fs.promises.rm(partPath, { force: true });
          throw err;
        }
      }

      if (O_NOFOLLOW_FLAG === 0) {
        try {
          const lst = await fs.promises.lstat(metaPath);
          if (lst.isSymbolicLink()) {
            throw badRequest('invalid upload metadata');
          }
        } catch (err) {
          if (!isEnoent(err)) throw err;
        }
      }
      let metaOutHandle: fs.promises.FileHandle;
      try {
        metaOutHandle = await fs.promises.open(
          metaPath,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW_FLAG,
          0o600,
        );
      } catch (err) {
        if (isEloop(err)) throw badRequest('invalid upload metadata');
        throw err;
      }
      try {
        await metaOutHandle.writeFile(JSON.stringify(meta));
      } finally {
        await metaOutHandle.close().catch(() => undefined);
      }
      return {};
    });
  }

  commitStagedFile(
    agentId: string,
    userId: string,
    filename: string,
    partPath: string,
    totalSize: number,
  ): { path: string } {
    const { safeFilename, maxAllowedBytes } = this.validateCommitInputs(filename, totalSize);
    let stagedStat: fs.Stats;
    try {
      stagedStat = fs.lstatSync(partPath);
    } catch {
      throw notFound('staged upload not found');
    }
    this.validateStagedFileStat(stagedStat, maxAllowedBytes, totalSize);
    const dir = path.join(this.db.agentsDir, agentId, 'attachments');
    fs.mkdirSync(dir, { recursive: true });
    const stored = `${Date.now()}-${uuid().slice(0, 8)}-${clampStoredBasename(safeFilename)}`;
    const absPath = path.join(dir, stored);
    fs.truncateSync(partPath, totalSize);
    const sha = computeFileSha256Sync(partPath);
    try {
      fs.renameSync(partPath, absPath);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'EXDEV') {
        fs.copyFileSync(partPath, absPath);
        fs.rmSync(partPath, { force: true });
      } else {
        throw err;
      }
    }
    let mime: string;
    try {
      mime = this.insertCommittedAttachmentRow(agentId, userId, safeFilename, absPath, totalSize, sha);
    } catch (err) {
      fs.rmSync(absPath, { force: true });
      throw err;
    }
    if ((mime === 'image/heic' || mime === 'image/heif') && process.platform === 'darwin') {
      void this.prewarmHeicFile(absPath).catch(() => undefined);
    }
    return { path: absPath };
  }

  /**
   * Non-blocking async staged file commit using fs.promises and streaming SHA-256 hashing.
   */
  async commitStagedFileAsync(
    agentId: string,
    userId: string,
    filename: string,
    partPath: string,
    totalSize: number,
  ): Promise<{ path: string }> {
    const { safeFilename, maxAllowedBytes } = this.validateCommitInputs(filename, totalSize);
    let stagedStat: fs.Stats;
    try {
      stagedStat = await fs.promises.lstat(partPath);
    } catch {
      throw notFound('staged upload not found');
    }
    this.validateStagedFileStat(stagedStat, maxAllowedBytes, totalSize);
    const dir = path.join(this.db.agentsDir, agentId, 'attachments');
    await fs.promises.mkdir(dir, { recursive: true });
    const stored = `${Date.now()}-${uuid().slice(0, 8)}-${clampStoredBasename(safeFilename)}`;
    const absPath = path.join(dir, stored);
    await fs.promises.truncate(partPath, totalSize);
    let sha: string;
    try {
      sha = await computeFileSha256(partPath);
    } catch (err) {
      if (isEloop(err)) throw badRequest('invalid staged upload file');
      throw err;
    }
    try {
      await fs.promises.rename(partPath, absPath);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'EXDEV') {
        await fs.promises.copyFile(partPath, absPath);
        await fs.promises.rm(partPath, { force: true });
      } else {
        throw err;
      }
    }
    let mime: string;
    try {
      mime = this.insertCommittedAttachmentRow(agentId, userId, safeFilename, absPath, totalSize, sha);
    } catch (err) {
      await fs.promises.rm(absPath, { force: true });
      throw err;
    }
    if ((mime === 'image/heic' || mime === 'image/heif') && process.platform === 'darwin') {
      void this.prewarmHeicFile(absPath).catch(() => undefined);
    }
    return { path: absPath };
  }

  private commitBuffer(agentId: string, userId: string, filename: string, buf: Buffer): { path: string } {
    const { dir, absPath } = this.buildAttachmentStoragePath(agentId, filename);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(absPath, buf);
    const mime = this.insertCommittedAttachmentRow(agentId, userId, filename, absPath, buf.length, sha256Hex(buf));
    if ((mime === 'image/heic' || mime === 'image/heif') && process.platform === 'darwin') {
      void this.prewarmHeicFile(absPath).catch(() => undefined);
    }
    return { path: absPath };
  }

  private async commitBufferAsync(
    agentId: string,
    userId: string,
    filename: string,
    buf: Buffer,
  ): Promise<{ path: string }> {
    const { dir, absPath } = this.buildAttachmentStoragePath(agentId, filename);
    await fs.promises.mkdir(dir, { recursive: true });
    if (O_NOFOLLOW_FLAG === 0) {
      try {
        const lst = await fs.promises.lstat(absPath);
        if (lst.isSymbolicLink()) {
          throw badRequest('invalid attachment path');
        }
      } catch (err) {
        if (!isEnoent(err)) throw err;
      }
    }
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(
        absPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW_FLAG,
        0o644,
      );
    } catch (err) {
      if (isEloop(err)) throw badRequest('invalid attachment path');
      throw err;
    }
    try {
      await handle.writeFile(buf);
    } finally {
      await handle.close().catch(() => undefined);
    }
    let mime: string;
    try {
      mime = this.insertCommittedAttachmentRow(agentId, userId, filename, absPath, buf.length, sha256Hex(buf));
    } catch (err) {
      await fs.promises.rm(absPath, { force: true }).catch(() => undefined);
      throw err;
    }
    if ((mime === 'image/heic' || mime === 'image/heif') && process.platform === 'darwin') {
      void this.prewarmHeicFile(absPath).catch(() => undefined);
    }
    return { path: absPath };
  }

  readChunk(agentId: string, rawPath: string, offset = 0, length = 65536): {
    bytesBase64: string;
    totalSize: number;
    mime: string;
    resolvedName: string;
  } {
    const resolved = this.resolveSafeAgentPath(rawPath, agentId);
    if (!fs.existsSync(resolved)) throw notFound('attachment not found');
    const stat = fs.statSync(resolved);
    const safeLen = Math.max(0, Math.min(MAX_READ_CHUNK, length));
    const safeOff = Math.max(0, Math.min(stat.size, offset));
    const toRead = Math.min(safeLen, stat.size - safeOff);
    const buf = Buffer.alloc(toRead);
    const fd = fs.openSync(resolved, 'r');
    try {
      if (toRead > 0) fs.readSync(fd, buf, 0, toRead, safeOff);
    } finally {
      fs.closeSync(fd);
    }
    return {
      bytesBase64: buf.toString('base64'),
      totalSize: stat.size,
      mime: mimeForFilename(resolved),
      resolvedName: path.basename(resolved),
    };
  }

  async readChunkAsync(agentId: string, rawPath: string, offset = 0, length = 65536): Promise<{
    bytesBase64: string;
    totalSize: number;
    mime: string;
    resolvedName: string;
  }> {
    const { resolved, stat: preStat } = await this.resolveSafePathForReadAsync(rawPath, agentId);
    if (preStat && !preStat.isFile()) {
      throw notFound('attachment not found');
    }
    const handle = await openNoFollowReadAsync(resolved, 'attachment not found');
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw notFound('attachment not found');
      }
      const safeLen = Math.max(0, Math.min(MAX_READ_CHUNK, length));
      const safeOff = Math.max(0, Math.min(stat.size, offset));
      const toRead = Math.min(safeLen, stat.size - safeOff);
      let outBuf: Buffer = Buffer.alloc(0);
      if (toRead > 0) {
        const buf = Buffer.allocUnsafe(toRead);
        let readSoFar = 0;
        while (readSoFar < toRead) {
          const { bytesRead } = await handle.read(buf, readSoFar, toRead - readSoFar, safeOff + readSoFar);
          if (bytesRead <= 0) break;
          readSoFar += bytesRead;
        }
        outBuf = readSoFar === toRead ? buf : buf.subarray(0, readSoFar);
      }
      return {
        bytesBase64: outBuf.toString('base64'),
        totalSize: stat.size,
        mime: mimeForFilename(resolved),
        resolvedName: path.basename(resolved),
      };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private readImageDimensions(buf: Buffer): { width: number; height: number } | null {
    return readImageDimensions(buf);
  }

  private readonly heicInFlight = new Map<string, Promise<Buffer | null>>();
  private heicActiveConversions = 0;
  private readonly heicWaitQueue: Array<() => void> = [];

  private async runWithHeicSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.heicActiveConversions >= 2) {
      await new Promise<void>((resolve) => this.heicWaitQueue.push(resolve));
    }
    this.heicActiveConversions += 1;
    try {
      return await fn();
    } finally {
      this.heicActiveConversions -= 1;
      const next = this.heicWaitQueue.shift();
      if (next) next();
    }
  }

  private getCachedHeicVisionPath(resolved: string, size: number, mtimeMs: number): string {
    const cacheDir = path.join(this.dataDir, 'thumb-cache');
    const key = sha256Hex(`${resolved}|${size}|${Math.floor(mtimeMs)}|vision`).slice(0, 32);
    return path.join(cacheDir, `${key}.jpg`);
  }

  private readCachedHeicJpgSync(cachedJpg: string): Buffer | null {
    try {
      if (!fs.existsSync(cachedJpg)) return null;
      const cst = fs.statSync(cachedJpg);
      if (cst.isFile() && cst.size > 0 && cst.size <= MAX_CONNECT_ATT_BYTES) {
        return fs.readFileSync(cachedJpg);
      }
    } catch {
      // ignore stale/corrupt cache read
    }
    return null;
  }

  private convertHeicForVisionAsync(resolved: string, size: number, mtimeMs: number): Promise<Buffer | null> {
    const cachedJpg = this.getCachedHeicVisionPath(resolved, size, mtimeMs);
    const existing = this.heicInFlight.get(cachedJpg);
    if (existing) return existing;
    const task = this.runWithHeicSlot(async () => {
      try {
        const st = await fs.promises.stat(cachedJpg);
        if (st.isFile() && st.size > 0 && st.size <= MAX_CONNECT_ATT_BYTES) {
          return await fs.promises.readFile(cachedJpg);
        }
      } catch {
        // cache miss
      }
      const tmpJpg = `${cachedJpg}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      try {
        await fs.promises.mkdir(path.dirname(cachedJpg), { recursive: true });
        await execFileAsync(
          'sips',
          ['-s', 'format', 'jpeg', '-s', 'formatOptions', '85', resolved, '--out', tmpJpg],
          { timeout: 5000, windowsHide: true },
        );
        const st = await fs.promises.stat(tmpJpg);
        if (st.isFile() && st.size > 0 && st.size <= MAX_CONNECT_ATT_BYTES) {
          await fs.promises.rename(tmpJpg, cachedJpg);
          thumbWriteCount += 1;
          if (thumbWriteCount % 25 === 0) {
            void pruneThumbCacheIfNeeded(path.dirname(cachedJpg));
          }
          return await fs.promises.readFile(cachedJpg);
        }
      } catch {
        // fall through
      } finally {
        await fs.promises.rm(tmpJpg, { force: true }).catch(() => undefined);
      }
      return null;
    }).finally(() => {
      this.heicInFlight.delete(cachedJpg);
    });
    this.heicInFlight.set(cachedJpg, task);
    return task;
  }

  async prewarmHeicFile(rawPath: string, expectedAgentId?: string): Promise<void> {
    if (process.platform !== 'darwin') return;
    try {
      const cleaned = rawPath.startsWith('file://') ? rawPath.slice(7) : rawPath;
      const resolved = await this.resolveSafeAgentPathAsync(cleaned, expectedAgentId);
      const ext = path.extname(resolved).toLowerCase().replace(/^\./, '');
      const mime = IMAGE_MIME[ext];
      if (mime !== 'image/heic' && mime !== 'image/heif') return;
      const stat = await fs.promises.stat(resolved);
      if (!stat.isFile() || stat.size > MAX_CONNECT_ATT_BYTES) return;
      await this.convertHeicForVisionAsync(resolved, stat.size, stat.mtimeMs);
    } catch {
      // ignore non-existent or invalid path during prewarm
    }
  }

  async prewarmHeicFiles(rawPaths: readonly string[], expectedAgentId?: string): Promise<void> {
    if (process.platform !== 'darwin' || rawPaths.length === 0) return;
    const unique = [...new Set(rawPaths.filter((p) => /\.(?:heic|heif)$/i.test(p)))];
    if (unique.length === 0) return;
    await Promise.all(unique.map((p) => this.prewarmHeicFile(p, expectedAgentId)));
  }

  readCachedImageDataIfFresh(
    resolvedPath: string,
    size: number,
    mtimeMs: number,
    ctimeMs: number,
    ino: number,
  ): ImageDataResult | null {
    const cached = this.imageDataCache.get(resolvedPath);
    if (
      !cached ||
      cached.size !== size ||
      cached.mtimeMs !== mtimeMs ||
      cached.ctimeMs !== ctimeMs ||
      cached.ino !== ino
    ) {
      return null;
    }
    this.imageDataCache.delete(resolvedPath);
    this.imageDataCache.set(resolvedPath, cached);
    return cached.result;
  }

  private getCachedImageData(resolved: string, stat: fs.Stats): ImageDataResult | null {
    return this.readCachedImageDataIfFresh(resolved, stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino);
  }

  private setCachedImageData(resolved: string, stat: fs.Stats, result: ImageDataResult): void {
    const approxBytes = Buffer.byteLength(result.dataUrl, 'utf8');
    if (approxBytes > MAX_IMAGE_DATA_CACHE_BYTES) return;
    const prev = this.imageDataCache.get(resolved);
    if (prev) {
      this.imageDataCacheBytes -= prev.approxBytes;
      this.imageDataCache.delete(resolved);
    }
    while (
      this.imageDataCache.size >= MAX_IMAGE_DATA_CACHE_ENTRIES ||
      this.imageDataCacheBytes + approxBytes > MAX_IMAGE_DATA_CACHE_BYTES
    ) {
      const oldest = this.imageDataCache.entries().next().value as [string, CachedImageDataEntry] | undefined;
      if (!oldest) break;
      this.imageDataCache.delete(oldest[0]);
      this.imageDataCacheBytes -= oldest[1].approxBytes;
    }
    this.imageDataCache.set(resolved, {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino,
      approxBytes,
      result,
    });
    this.imageDataCacheBytes += approxBytes;
  }

  private getCachedDocExtract(
    resolved: string,
    stat: fs.Stats,
    maxBytes: number,
  ): { kind: 'text' | 'binary'; text: string; truncated: boolean; bytes: number } | null {
    if (stat.size > MAX_DOC_EXTRACT_BYTES) return null;
    const cached = this.docExtractCache.get(resolved);
    if (
      !cached ||
      cached.size !== stat.size ||
      cached.mtimeMs !== stat.mtimeMs ||
      cached.ctimeMs !== stat.ctimeMs ||
      cached.ino !== stat.ino
    ) {
      return null;
    }
    this.docExtractCache.delete(resolved);
    this.docExtractCache.set(resolved, cached);
    const sliced = sliceUtf8ByByteBudget(cached.text, maxBytes);
    return {
      kind: cached.kind,
      text: sliced.text,
      truncated: cached.truncated || sliced.truncated,
      bytes: stat.size,
    };
  }

  private commitDocExtractCache(
    resolved: string,
    stat: fs.Stats,
    doc: { kind: 'text' | 'empty'; text: string; truncated: boolean } | null,
    maxBytes: number,
  ): { kind: 'text' | 'binary'; text: string; truncated: boolean; bytes: number } {
    const detachedText =
      doc && doc.kind === 'text' ? Buffer.from(doc.text, 'utf8').toString('utf8') : '';
    const entry =
      doc && doc.kind === 'text'
        ? {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            ctimeMs: stat.ctimeMs,
            ino: stat.ino,
            kind: 'text' as const,
            text: detachedText,
            truncated: doc.truncated,
          }
        : {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            ctimeMs: stat.ctimeMs,
            ino: stat.ino,
            kind: 'binary' as const,
            text: '',
            truncated: Boolean(doc?.truncated),
          };
    if (this.docExtractCache.size >= 256) {
      const oldest = this.docExtractCache.keys().next().value;
      if (oldest !== undefined) this.docExtractCache.delete(oldest);
    }
    this.docExtractCache.set(resolved, entry);
    const sliced = sliceUtf8ByByteBudget(entry.text, maxBytes);
    return {
      kind: entry.kind,
      text: sliced.text,
      truncated: entry.truncated || sliced.truncated,
      bytes: stat.size,
    };
  }

  private storeDocExtractCache(
    resolved: string,
    stat: fs.Stats,
    fullBuf: Buffer,
    isPdfMagic: boolean,
    maxBytes: number,
  ): { kind: 'text' | 'binary'; text: string; truncated: boolean; bytes: number } {
    const doc = extractDocumentText(fullBuf, isPdfMagic ? 'magic-header.pdf' : resolved);
    return this.commitDocExtractCache(resolved, stat, doc, maxBytes);
  }

  private getCachedPlainText(
    resolved: string,
    stat: fs.Stats,
    maxBytes: number,
  ): { kind: 'text' | 'binary'; text: string; truncated: boolean; bytes: number } | null {
    const safeMaxBytes = Math.max(0, maxBytes);
    const cached = this.plainTextCache.get(resolved);
    if (
      !cached ||
      cached.size !== stat.size ||
      cached.mtimeMs !== stat.mtimeMs ||
      cached.ctimeMs !== stat.ctimeMs ||
      cached.ino !== stat.ino
    ) {
      return null;
    }
    const probeEquivalent =
      (!cached.truncated && safeMaxBytes >= stat.size) ||
      safeMaxBytes <= cached.capBytes ||
      (cached.capBytes >= 8192 && safeMaxBytes >= 8192);
    const withinCachedCap = !cached.truncated || safeMaxBytes <= cached.capBytes;
    if (!probeEquivalent || !withinCachedCap) {
      return null;
    }
    this.plainTextCache.delete(resolved);
    this.plainTextCache.set(resolved, cached);
    if (cached.kind === 'binary') {
      return {
        kind: 'binary',
        text: '',
        truncated: stat.size > Math.min(stat.size, safeMaxBytes),
        bytes: stat.size,
      };
    }
    const sliced = sliceUtf8ByByteBudget(cached.text, safeMaxBytes);
    return {
      kind: 'text',
      text: sliced.text,
      truncated: cached.truncated || sliced.truncated,
      bytes: stat.size,
    };
  }

  private setCachedPlainText(
    resolved: string,
    stat: fs.Stats,
    capBytes: number,
    decoded: { kind: 'text' | 'binary'; text: string; truncated: boolean },
  ): void {
    if (capBytes > MAX_PLAIN_TEXT_CACHE_ENTRY_BYTES) return;
    if (this.plainTextCache.size >= MAX_PLAIN_TEXT_CACHE_ENTRIES) {
      const oldest = this.plainTextCache.keys().next().value;
      if (oldest !== undefined) this.plainTextCache.delete(oldest);
    }
    this.plainTextCache.set(resolved, {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino,
      capBytes,
      kind: decoded.kind,
      text: decoded.text,
      truncated: decoded.truncated,
    });
  }

  async readImageDataUrlAsync(rawPath: string, enforceImageMime = false, expectedAgentId?: string): Promise<ImageDataResult> {
    const cleaned = rawPath.startsWith('file://') ? rawPath.slice(7) : rawPath;
    const { resolved, stat: preStat } = await this.resolveSafePathForReadAsync(cleaned, expectedAgentId);
    let lst = preStat;
    if (!lst) {
      try {
        lst = await fs.promises.lstat(resolved);
      } catch {
        throw notFound('image not found');
      }
    }
    if (lst.isSymbolicLink()) {
      this.invalidateResolvedCaches(resolved, undefined, expectedAgentId);
      throw new HttpError(403, 'symbolic links are not allowed');
    }
    if (!lst.isFile()) {
      throw notFound('image not found');
    }
    const ext = path.extname(resolved).toLowerCase().replace(/^\./, '');
    const mime = IMAGE_MIME[ext];
    if (enforceImageMime && !mime) {
      throw new HttpError(415, 'unsupported image media type');
    }
    if (lst.size > MAX_CONNECT_ATT_BYTES) {
      throw new HttpError(413, 'image exceeds 32 MB limit');
    }
    const cachedBeforeOpen = this.readCachedImageDataIfFresh(
      resolved,
      lst.size,
      lst.mtimeMs,
      lst.ctimeMs,
      lst.ino,
    );
    if (cachedBeforeOpen) return cachedBeforeOpen;

    const handle = await openNoFollowReadAsync(resolved, 'image not found');
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw notFound('image not found');
      }
      if (stat.size > MAX_CONNECT_ATT_BYTES) {
        throw new HttpError(413, 'image exceeds 32 MB limit');
      }
      const cached = this.getCachedImageData(resolved, stat);
      if (cached) return cached;
      if ((mime === 'image/heic' || mime === 'image/heif') && process.platform === 'darwin') {
        const convertedBuf = await this.convertHeicForVisionAsync(resolved, stat.size, stat.mtimeMs);
        if (convertedBuf && convertedBuf.length > 0 && convertedBuf.length <= MAX_CONNECT_ATT_BYTES) {
          const dims = this.readImageDimensions(convertedBuf);
          const result: ImageDataResult = {
            dataUrl: `data:image/jpeg;base64,${convertedBuf.toString('base64')}`,
            ...(dims ? { width: dims.width, height: dims.height } : {}),
            scale: 1,
          };
          this.setCachedImageData(resolved, stat, result);
          return result;
        }
      }
      const buf = await readBoundedFromHandle(handle, MAX_CONNECT_ATT_BYTES + 1);
      if (buf.length > MAX_CONNECT_ATT_BYTES) {
        throw new HttpError(413, 'image exceeds 32 MB limit');
      }
      const dims = this.readImageDimensions(buf);
      const result: ImageDataResult = {
        dataUrl: `data:${mime ?? mimeForFilename(resolved)};base64,${buf.toString('base64')}`,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
        scale: 1,
      };
      this.setCachedImageData(resolved, stat, result);
      return result;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  readImageDataUrl(rawPath: string, enforceImageMime = false, expectedAgentId?: string): ImageDataResult {
    const cleaned = rawPath.startsWith('file://') ? rawPath.slice(7) : rawPath;
    const resolved = this.resolveSafeAgentPath(cleaned, expectedAgentId);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(resolved);
    } catch (err) {
      if (isEnoent(err)) throw notFound('image not found');
      throw err;
    }
    if (lst.isSymbolicLink()) {
      this.invalidateResolvedCaches(resolved, undefined, expectedAgentId);
      throw forbidden('symlinks are forbidden inside agent storage');
    }
    if (!lst.isFile()) {
      throw notFound('image not found');
    }
    const ext = path.extname(resolved).toLowerCase().replace(/^\./, '');
    const mime = IMAGE_MIME[ext];
    if (enforceImageMime && !mime) {
      throw new HttpError(415, 'unsupported image media type');
    }
    if (lst.size > MAX_CONNECT_ATT_BYTES) {
      throw new HttpError(413, 'image exceeds 32 MB limit');
    }
    const cachedBeforeOpen = this.readCachedImageDataIfFresh(
      resolved,
      lst.size,
      lst.mtimeMs,
      lst.ctimeMs,
      lst.ino,
    );
    if (cachedBeforeOpen) return cachedBeforeOpen;

    const fd = openNoFollowReadSync(resolved, 'image not found');
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        throw notFound('image not found');
      }
      if (stat.size > MAX_CONNECT_ATT_BYTES) {
        throw new HttpError(413, 'image exceeds 32 MB limit');
      }
      const cached = this.getCachedImageData(resolved, stat);
      if (cached) return cached;
      if ((mime === 'image/heic' || mime === 'image/heif') && process.platform === 'darwin') {
        const cachedJpg = this.getCachedHeicVisionPath(resolved, stat.size, stat.mtimeMs);
        const convertedBuf = this.readCachedHeicJpgSync(cachedJpg);
        if (convertedBuf) {
          const dims = this.readImageDimensions(convertedBuf);
          const result: ImageDataResult = {
            dataUrl: `data:image/jpeg;base64,${convertedBuf.toString('base64')}`,
            ...(dims ? { width: dims.width, height: dims.height } : {}),
            scale: 1,
          };
          this.setCachedImageData(resolved, stat, result);
          return result;
        }
      }
      const buf = readBoundedFromFdSync(fd, MAX_CONNECT_ATT_BYTES + 1);
      if (buf.length > MAX_CONNECT_ATT_BYTES) {
        throw new HttpError(413, 'image exceeds 32 MB limit');
      }
      const dims = this.readImageDimensions(buf);
      const result: ImageDataResult = {
        dataUrl: `data:${mime ?? mimeForFilename(resolved)};base64,${buf.toString('base64')}`,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
        scale: 1,
      };
      this.setCachedImageData(resolved, stat, result);
      return result;
    } finally {
      fs.closeSync(fd);
    }
  }

  async readTextAsync(agentId: string, rawPath: string, maxBytes = 256 * 1024): Promise<{
    kind: 'text' | 'binary';
    text: string;
    truncated: boolean;
    bytes: number;
  }> {
    const { resolved, stat: preStat } = await this.resolveSafePathForReadAsync(rawPath, agentId);
    let lst = preStat;
    if (!lst) {
      try {
        lst = await fs.promises.lstat(resolved);
      } catch {
        throw notFound('attachment not found');
      }
    }
    if (lst.isSymbolicLink()) {
      this.invalidateResolvedCaches(resolved, undefined, agentId);
      throw new HttpError(403, 'symbolic links are not allowed');
    }
    if (!lst.isFile()) {
      throw notFound('attachment not found');
    }
    const cachedDocBeforeOpen = this.getCachedDocExtract(resolved, lst, maxBytes);
    if (cachedDocBeforeOpen) return cachedDocBeforeOpen;
    if (!isRichDocumentExtension(resolved)) {
      const cachedPlainBeforeOpen = this.getCachedPlainText(resolved, lst, maxBytes);
      if (cachedPlainBeforeOpen) return cachedPlainBeforeOpen;
    }

    let stat: fs.Stats;
    let isPdfMagic = false;
    let docBuf: Buffer | null = null;
    let plainBuf: Buffer | null = null;
    let plainCap = 0;

    const handle = await openNoFollowReadAsync(resolved, 'attachment not found');
    try {
      stat = await handle.stat();
      if (!stat.isFile()) {
        throw notFound('attachment not found');
      }
      const cachedDoc = this.getCachedDocExtract(resolved, stat, maxBytes);
      if (cachedDoc) return cachedDoc;
      if (!isRichDocumentExtension(resolved)) {
        const cachedPlain = this.getCachedPlainText(resolved, stat, maxBytes);
        if (cachedPlain) return cachedPlain;
      }
      if (stat.size >= 5) {
        const head = Buffer.alloc(5);
        const { bytesRead } = await handle.read(head, 0, 5, 0);
        if (bytesRead === 5 && head.toString('latin1') === '%PDF-') {
          isPdfMagic = true;
        }
      }
      if (isRichDocumentExtension(resolved) || isPdfMagic) {
        if (stat.size <= MAX_DOC_EXTRACT_BYTES) {
          docBuf = await readBoundedFromHandle(handle, MAX_DOC_EXTRACT_BYTES + 1);
        }
      } else {
        plainCap = Math.max(0, Math.min(stat.size, maxBytes));
        plainBuf = plainCap > 0 ? await readBoundedFromHandle(handle, plainCap) : Buffer.alloc(0);
      }
    } finally {
      await handle.close().catch(() => undefined);
    }

    if (isRichDocumentExtension(resolved) || isPdfMagic) {
      if (docBuf !== null) {
        if (docBuf.length > MAX_DOC_EXTRACT_BYTES) {
          return {
            kind: 'binary',
            text: '',
            truncated: false,
            bytes: docBuf.length,
          };
        }
        const doc = await extractDocumentTextAsync(docBuf, isPdfMagic ? 'magic-header.pdf' : resolved);
        return this.commitDocExtractCache(resolved, stat, doc, maxBytes);
      }
      return {
        kind: 'binary',
        text: '',
        truncated: false,
        bytes: stat.size,
      };
    }

    const decoded = decodePlainTextAttachment(plainBuf ?? Buffer.alloc(0), stat.size, maxBytes);
    this.setCachedPlainText(resolved, stat, plainCap, decoded);
    return decoded;
  }

  readText(agentId: string, rawPath: string, maxBytes = 256 * 1024): {
    kind: 'text' | 'binary';
    text: string;
    truncated: boolean;
    bytes: number;
  } {
    const resolved = this.resolveSafeAgentPath(rawPath, agentId);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(resolved);
    } catch (err) {
      if (isEnoent(err)) throw notFound('attachment not found');
      throw err;
    }
    if (lst.isSymbolicLink()) {
      this.invalidateResolvedCaches(resolved, undefined, agentId);
      throw forbidden('symlinks are forbidden inside agent storage');
    }
    if (!lst.isFile()) {
      throw notFound('attachment not found');
    }
    const cachedDocBeforeOpen = this.getCachedDocExtract(resolved, lst, maxBytes);
    if (cachedDocBeforeOpen) return cachedDocBeforeOpen;
    if (!isRichDocumentExtension(resolved)) {
      const cachedPlainBeforeOpen = this.getCachedPlainText(resolved, lst, maxBytes);
      if (cachedPlainBeforeOpen) return cachedPlainBeforeOpen;
    }

    const fd = openNoFollowReadSync(resolved, 'attachment not found');
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        throw notFound('attachment not found');
      }
      const cachedDoc = this.getCachedDocExtract(resolved, stat, maxBytes);
      if (cachedDoc) return cachedDoc;
      if (!isRichDocumentExtension(resolved)) {
        const cachedPlain = this.getCachedPlainText(resolved, stat, maxBytes);
        if (cachedPlain) return cachedPlain;
      }
      let isPdfMagic = false;
      if (stat.size >= 5) {
        const head = Buffer.alloc(5);
        if (fs.readSync(fd, head, 0, 5, 0) === 5 && head.toString('latin1') === '%PDF-') {
          isPdfMagic = true;
        }
      }
      if (isRichDocumentExtension(resolved) || isPdfMagic) {
        if (stat.size <= MAX_DOC_EXTRACT_BYTES) {
          const fullBuf = readBoundedFromFdSync(fd, MAX_DOC_EXTRACT_BYTES + 1);
          if (fullBuf.length > MAX_DOC_EXTRACT_BYTES) {
            return {
              kind: 'binary',
              text: '',
              truncated: false,
              bytes: fullBuf.length,
            };
          }
          return this.storeDocExtractCache(resolved, stat, fullBuf, isPdfMagic, maxBytes);
        }
        return {
          kind: 'binary',
          text: '',
          truncated: false,
          bytes: stat.size,
        };
      }
      const cap = Math.max(0, Math.min(stat.size, maxBytes));
      const buf = cap > 0 ? readBoundedFromFdSync(fd, cap) : Buffer.alloc(0);
      const decoded = decodePlainTextAttachment(buf, stat.size, maxBytes);
      this.setCachedPlainText(resolved, stat, cap, decoded);
      return decoded;
    } finally {
      fs.closeSync(fd);
    }
  }

  /* --------------------------- Library Files ----------------------------- */

  listLibraryFiles(agentId: string) {
    const rows = this.db.db
      .prepare('SELECT name, rel_path, size_bytes, content_type, updated_at_ms, etag FROM library_files WHERE agent_id = ? ORDER BY name ASC')
      .all(agentId) as Record<string, unknown>[];
    let totalBytes = 0;
    const files = rows.map((r) => {
      const sz = Number(r.size_bytes);
      totalBytes += sz;
      return {
        name: String(r.name),
        path: String(r.rel_path),
        sizeBytes: sz,
        contentType: String(r.content_type),
        updatedAtMs: Number(r.updated_at_ms),
        etag: String(r.etag),
      };
    });
    return { files, totalBytes, canEdit: true };
  }

  private prepareLibraryFileWrite(
    agentId: string,
    fileNameRaw: string,
    base64: string,
    contentType?: string,
  ): {
    name: string;
    buf: Buffer;
    dir: string;
    absPath: string;
    now: number;
    etag: string;
    ct: string;
  } {
    const name = validateFilename(fileNameRaw);
    const buf = Buffer.from(base64, 'base64');
    if (buf.length > 20 * 1024 * 1024) {
      throw new HttpError(413, 'library file exceeds 20 MiB limit');
    }
    const existing = this.listLibraryFiles(agentId);
    const replacing = existing.files.find((f) => f.name === name);
    if (!replacing && existing.files.length >= 100) {
      throw new HttpError(413, 'library file count limit (100) reached');
    }
    const newTotal = existing.totalBytes - (replacing?.sizeBytes ?? 0) + buf.length;
    if (newTotal > 100 * 1024 * 1024) {
      throw new HttpError(413, 'library total size limit (100 MiB) reached');
    }

    const dir = path.join(this.db.agentsDir, agentId, 'library');
    const absPath = path.join(dir, name);
    const now = Date.now();
    const etag = sha256Hex(buf).slice(0, 16);
    const ct = contentType || mimeForFilename(name);
    return { name, buf, dir, absPath, now, etag, ct };
  }

  private recordLibraryFileRow(
    agentId: string,
    name: string,
    sizeBytes: number,
    ct: string,
    etag: string,
    now: number,
  ) {
    this.db.db
      .prepare(
        `INSERT INTO library_files (id, agent_id, name, rel_path, size_bytes, content_type, etag, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id, name) DO UPDATE SET
           size_bytes = excluded.size_bytes,
           content_type = excluded.content_type,
           etag = excluded.etag,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(uuid(), agentId, name, name, sizeBytes, ct, etag, now);

    return {
      ok: true as const,
      file: { name, path: name, sizeBytes, contentType: ct, updatedAtMs: now, etag },
    };
  }

  saveLibraryFile(agentId: string, fileNameRaw: string, base64: string, contentType?: string) {
    const { name, buf, dir, absPath, now, etag, ct } = this.prepareLibraryFileWrite(
      agentId,
      fileNameRaw,
      base64,
      contentType,
    );
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(absPath, buf);
    this.invalidateResolvedCaches(absPath, undefined, agentId);
    return this.recordLibraryFileRow(agentId, name, buf.length, ct, etag, now);
  }

  /**
   * Non-blocking async library file save using fs.promises with O_NOFOLLOW protection.
   */
  async saveLibraryFileAsync(agentId: string, fileNameRaw: string, base64: string, contentType?: string) {
    const { name, buf, dir, absPath, now, etag, ct } = this.prepareLibraryFileWrite(
      agentId,
      fileNameRaw,
      base64,
      contentType,
    );
    await fs.promises.mkdir(dir, { recursive: true });
    if (O_NOFOLLOW_FLAG === 0) {
      try {
        const lst = await fs.promises.lstat(absPath);
        if (lst.isSymbolicLink()) {
          throw badRequest('invalid library file path');
        }
      } catch (err) {
        if (!isEnoent(err)) throw err;
      }
    }
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(
        absPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW_FLAG,
        0o644,
      );
    } catch (err) {
      if (isEloop(err)) throw badRequest('invalid library file path');
      throw err;
    }
    try {
      await handle.writeFile(buf);
    } finally {
      await handle.close().catch(() => undefined);
    }
    this.invalidateResolvedCaches(absPath, undefined, agentId);
    return this.recordLibraryFileRow(agentId, name, buf.length, ct, etag, now);
  }

  async resolveAttachmentFileAsync(agentId: string, rawPath: string): Promise<{
    absPath: string;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    contentType: string;
    name: string;
  }> {
    const cleaned = rawPath.startsWith('file://') ? rawPath.slice(7) : rawPath;
    const { resolved } = await this.resolveSafePathForReadAsync(cleaned, agentId);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(resolved);
    } catch {
      this.invalidateResolvedCaches(resolved, undefined, agentId);
      throw notFound('attachment not found');
    }
    if (!stat.isFile()) throw notFound('attachment not found');

    const cacheKey = `${agentId}\0${resolved}`;
    const cached = this.attachmentFileCache.get(cacheKey);
    if (
      cached &&
      cached.size === stat.size &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.ino === stat.ino
    ) {
      this.attachmentFileCache.delete(cacheKey);
      this.attachmentFileCache.set(cacheKey, cached);
      return {
        absPath: resolved,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        contentType: cached.contentType,
        name: cached.name,
      };
    }

    let row = this.db.db
      .prepare('SELECT file_name FROM attachments WHERE file_path = ? AND agent_id = ? LIMIT 1')
      .get(resolved, agentId) as { file_name?: string } | undefined;
    if (!row) {
      const realResolved = await fs.promises.realpath(resolved);
      if (realResolved !== resolved) {
        row = this.db.db
          .prepare('SELECT file_name FROM attachments WHERE file_path = ? AND agent_id = ? LIMIT 1')
          .get(realResolved, agentId) as { file_name?: string } | undefined;
      }
    }
    const displayName = row?.file_name?.trim() || path.basename(resolved);
    const contentType = mimeForFilename(displayName);
    this.setAttachmentFileCache(cacheKey, stat, contentType, displayName);
    return {
      absPath: resolved,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      contentType,
      name: displayName,
    };
  }

  resolveAttachmentFile(agentId: string, rawPath: string): {
    absPath: string;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    contentType: string;
    name: string;
  } {
    const cleaned = rawPath.startsWith('file://') ? rawPath.slice(7) : rawPath;
    const resolved = this.resolveSafeAgentPath(cleaned, agentId);
    if (!fs.existsSync(resolved)) {
      this.invalidateResolvedCaches(resolved, undefined, agentId);
      throw notFound('attachment not found');
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) throw notFound('attachment not found');

    const cacheKey = `${agentId}\0${resolved}`;
    const cached = this.attachmentFileCache.get(cacheKey);
    if (
      cached &&
      cached.size === stat.size &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.ino === stat.ino
    ) {
      this.attachmentFileCache.delete(cacheKey);
      this.attachmentFileCache.set(cacheKey, cached);
      return {
        absPath: resolved,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        contentType: cached.contentType,
        name: cached.name,
      };
    }

    let row = this.db.db
      .prepare('SELECT file_name FROM attachments WHERE file_path = ? AND agent_id = ? LIMIT 1')
      .get(resolved, agentId) as { file_name?: string } | undefined;
    if (!row) {
      const realResolved = fs.realpathSync(resolved);
      if (realResolved !== resolved) {
        row = this.db.db
          .prepare('SELECT file_name FROM attachments WHERE file_path = ? AND agent_id = ? LIMIT 1')
          .get(realResolved, agentId) as { file_name?: string } | undefined;
      }
    }
    const displayName = row?.file_name?.trim() || path.basename(resolved);
    const contentType = mimeForFilename(displayName);
    this.setAttachmentFileCache(cacheKey, stat, contentType, displayName);
    return {
      absPath: resolved,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      contentType,
      name: displayName,
    };
  }

  resolveLibraryFile(agentId: string, fileNameRaw: string): {
    absPath: string;
    size: number;
    contentType: string;
    name: string;
  } {
    const name = validateFilename(fileNameRaw);
    const baseRoot = this.validateAgentPathInputs(path.join('library', name), agentId);
    const absPath = path.join(baseRoot, 'library', name);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(absPath);
    } catch (err) {
      if (isEnoent(err)) throw notFound('library file not found');
      throw err;
    }
    if (lst.isSymbolicLink()) {
      throw forbidden('symlinks are forbidden inside agent storage');
    }
    const resolved = this.resolveSafeAgentPath(absPath, agentId);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) throw notFound('library file not found');
    const row = this.db.db
      .prepare('SELECT content_type FROM library_files WHERE agent_id = ? AND name = ?')
      .get(agentId, name) as { content_type?: string } | undefined;
    return {
      absPath: resolved,
      size: stat.size,
      contentType: row?.content_type ?? mimeForFilename(name),
      name,
    };
  }

  async resolveLibraryFileAsync(agentId: string, fileNameRaw: string): Promise<{
    absPath: string;
    size: number;
    mtimeMs: number;
    contentType: string;
    name: string;
  }> {
    const name = validateFilename(fileNameRaw);
    const baseRoot = this.validateAgentPathInputs(path.join('library', name), agentId);
    const absPath = path.join(baseRoot, 'library', name);
    let lst: fs.Stats;
    try {
      lst = await fs.promises.lstat(absPath);
    } catch (err) {
      if (isEnoent(err)) throw notFound('library file not found');
      throw err;
    }
    if (lst.isSymbolicLink()) {
      throw forbidden('symlinks are forbidden inside agent storage');
    }
    const { resolved, stat: resolvedStat } = await this.resolveSafePathForReadAsync(absPath, agentId);
    const stat = resolvedStat ?? (await fs.promises.stat(resolved));
    if (!stat.isFile()) throw notFound('library file not found');
    const row = this.db.db
      .prepare('SELECT content_type FROM library_files WHERE agent_id = ? AND name = ?')
      .get(agentId, name) as { content_type?: string } | undefined;
    return {
      absPath: resolved,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      contentType: row?.content_type ?? mimeForFilename(name),
      name,
    };
  }

  readLibraryFile(agentId: string, fileNameRaw: string): { bytes: Buffer; contentType: string; name: string } {
    const resolved = this.resolveLibraryFile(agentId, fileNameRaw);
    return {
      bytes: fs.readFileSync(resolved.absPath),
      contentType: resolved.contentType,
      name: resolved.name,
    };
  }

  deleteLibraryFile(agentId: string, fileNameRaw: string): void {
    const name = validateFilename(fileNameRaw);
    const baseRoot = this.validateAgentPathInputs(path.join('library', name), agentId);
    const absPath = path.join(baseRoot, 'library', name);
    let lst: fs.Stats | undefined;
    try {
      lst = fs.lstatSync(absPath);
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    if (lst) {
      if (lst.isSymbolicLink()) {
        throw forbidden('symlinks are forbidden inside agent storage');
      }
      const { targetPath } = this.assertRealContainedWithStatSync(absPath, baseRoot);
      if (!lst.isFile()) {
        throw badRequest('library path is not a regular file');
      }
      fs.unlinkSync(targetPath);
    }
    this.invalidateResolvedCaches(absPath, undefined, agentId);
    this.db.db.prepare('DELETE FROM library_files WHERE agent_id = ? AND name = ?').run(agentId, name);
  }

  async deleteLibraryFileAsync(agentId: string, fileNameRaw: string): Promise<void> {
    const name = validateFilename(fileNameRaw);
    const baseRoot = this.validateAgentPathInputs(path.join('library', name), agentId);
    const absPath = path.join(baseRoot, 'library', name);
    let lst: fs.Stats | undefined;
    try {
      lst = await fs.promises.lstat(absPath);
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    if (lst) {
      if (lst.isSymbolicLink()) {
        throw forbidden('symlinks are forbidden inside agent storage');
      }
      const { targetPath } = await this.assertRealContainedWithStatAsync(absPath, baseRoot);
      if (!lst.isFile()) {
        throw badRequest('library path is not a regular file');
      }
      await fs.promises.unlink(targetPath);
    }
    this.invalidateResolvedCaches(absPath, undefined, agentId);
    this.db.db.prepare('DELETE FROM library_files WHERE agent_id = ? AND name = ?').run(agentId, name);
  }
}
