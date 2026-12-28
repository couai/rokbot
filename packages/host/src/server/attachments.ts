import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import type { HostDatabase } from '../storage/db.js';
import { extractDocumentText, isRichDocumentExtension } from '../util/doc-extract.js';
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
};
const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  webp: 'image/webp',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  heic: 'image/heic',
};

const MAX_DEFAULT_BYTES = 25 * 1024 * 1024;
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const MAX_READ_CHUNK = 8 * 1024 * 1024;
const MAX_CONNECT_ATT_BYTES = 32 * 1024 * 1024;
const STALE_UPLOAD_TTL_MS = 60 * 60 * 1000;

interface DiskUploadMeta {
  agentId: string;
  filename: string;
  totalSize: number;
  updatedAtMs: number;
  ranges: Array<[number, number]>;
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
const SCALABLE_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
let thumbWriteCount = 0;
let thumbPruning = false;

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
  if (opts.size <= THUMB_MIN_ORIGINAL_BYTES) return null;

  const clampedWidth = Math.max(128, Math.min(1440, Math.round(opts.maxWidth)));
  const clampedQuality = Math.max(40, Math.min(95, Math.round(opts.quality ?? 82)));

  // Skip scaling if original image is already narrower than target width.
  try {
    const fd = fs.openSync(opts.absPath, 'r');
    try {
      const head = Buffer.alloc(Math.min(opts.size, 64 * 1024));
      const readBytes = fs.readSync(fd, head, 0, head.length, 0);
      const dims = readImageDimensions(head.subarray(0, readBytes));
      if (dims && dims.width > 0 && dims.width <= clampedWidth && dims.height <= clampedWidth) {
        return null;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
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
  },
): void {
  const safeName = opts.name.replace(/["\r\n]/g, '_');
  const encodedName = encodeURIComponent(opts.name);
  const baseHeaders: Record<string, string | number> = {
    'Accept-Ranges': 'bytes',
    'Content-Type': opts.contentType,
    'Content-Disposition': `${opts.disposition}; filename="${safeName}"; filename*=UTF-8''${encodedName}`,
    'Content-Security-Policy': 'sandbox',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': opts.cacheControl ?? 'no-store',
    ...(opts.etag ? { ETag: opts.etag } : {}),
  };

  if (req.headers['sec-fetch-site'] === 'cross-site') {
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
    const stream = fs.createReadStream(opts.absPath, { start, end });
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
  const stream = fs.createReadStream(opts.absPath);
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

export function maxSizeForFilename(_name: string): number {
  return Number.MAX_SAFE_INTEGER;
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

export class AttachmentService {
  readonly dataDir: string;
  private readonly stagingRoot: string;

  constructor(private readonly db: HostDatabase) {
    this.dataDir = this.db.dataDir;
    this.stagingRoot = path.join(path.dirname(this.db.agentsDir), '.uploads');
  }

  private assertRealContained(targetPath: string, baseRoot: string): string {
    const realBase = fs.existsSync(baseRoot) ? fs.realpathSync(baseRoot) : baseRoot;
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
      return targetPath;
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
    return targetPath;
  }

  resolveSafeAgentPath(rawPath: string, expectedAgentId?: string): string {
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
    const baseRoot = expectedAgentId
      ? path.resolve(this.db.agentsDir, expectedAgentId)
      : path.resolve(this.db.agentsDir);
    const realBase = fs.existsSync(baseRoot) ? fs.realpathSync(baseRoot) : baseRoot;
    const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseRoot, rawPath);
    const inLogicalBase = resolved.startsWith(baseRoot + path.sep) || resolved === baseRoot;
    const inRealBase = resolved.startsWith(realBase + path.sep) || resolved === realBase;
    if (!inLogicalBase && !inRealBase) {
      throw forbidden('path outside allowed agent data root');
    }
    return this.assertRealContained(resolved, baseRoot);
  }

  private gcStaleUploads(): void {
    try {
      if (!fs.existsSync(this.stagingRoot)) return;
      const cutoff = Date.now() - STALE_UPLOAD_TTL_MS;
      for (const name of fs.readdirSync(this.stagingRoot)) {
        if (!name.endsWith('.meta.json')) continue;
        const metaPath = path.join(this.stagingRoot, name);
        const st = fs.statSync(metaPath);
        if (st.mtimeMs < cutoff) {
          const stem = name.slice(0, -'.meta.json'.length);
          fs.rmSync(metaPath, { force: true });
          fs.rmSync(path.join(this.stagingRoot, `${stem}.part`), { force: true });
        }
      }
    } catch {
      // ignore cleanup failures
    }
  }

  uploadSingle(agentId: string, userId: string, filenameRaw: string, bytesBase64: string): { path: string } {
    const filename = validateFilename(filenameRaw);
    const buf = Buffer.from(bytesBase64, 'base64');
    return this.commitBuffer(agentId, userId, filename, buf);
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
    const filename = validateFilename(params.filename);
    if (params.totalSize < 0 || !Number.isSafeInteger(params.totalSize)) {
      throw badRequest('invalid totalSize');
    }
    if (params.offset < 0 || !Number.isInteger(params.offset)) {
      throw badRequest('invalid offset');
    }
    const chunk = Buffer.from(params.bytesBase64, 'base64');
    if (params.offset + chunk.length > params.totalSize) {
      throw badRequest('chunk exceeds totalSize');
    }

    this.gcStaleUploads();
    fs.mkdirSync(this.stagingRoot, { recursive: true });
    const safeStem = sha256Hex(Buffer.from(`${params.agentId}:${params.uploadId}`, 'utf8'));
    const metaPath = path.join(this.stagingRoot, `${safeStem}.meta.json`);
    const partPath = path.join(this.stagingRoot, `${safeStem}.part`);

    let meta: DiskUploadMeta;
    if (!fs.existsSync(metaPath)) {
      meta = {
        agentId: params.agentId,
        filename,
        totalSize: params.totalSize,
        updatedAtMs: Date.now(),
        ranges: [],
      };
      const fdInit = fs.openSync(partPath, 'w');
      fs.closeSync(fdInit);
    } else {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as DiskUploadMeta;
      if (meta.agentId !== params.agentId || meta.totalSize !== params.totalSize || meta.filename !== filename) {
        throw badRequest('chunk metadata mismatch');
      }
      meta.updatedAtMs = Date.now();
    }

    const fd = fs.openSync(partPath, 'r+');
    try {
      if (chunk.length > 0) {
        fs.writeSync(fd, chunk, 0, chunk.length, params.offset);
      }
    } finally {
      fs.closeSync(fd);
    }

    // Merge uploaded ranges
    const end = params.offset + chunk.length;
    const rawRanges = [...meta.ranges, [params.offset, end] as [number, number]].sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const [s, e] of rawRanges) {
      if (merged.length === 0 || s > merged[merged.length - 1]![1]) {
        merged.push([s, e]);
      } else {
        merged[merged.length - 1]![1] = Math.max(merged[merged.length - 1]![1], e);
      }
    }
    meta.ranges = merged;

    const complete =
      params.totalSize === 0 ||
      (merged.length === 1 && merged[0]![0] === 0 && merged[0]![1] >= params.totalSize);
    if (params.offset + chunk.length === params.totalSize && !complete) {
      throw badRequest('incomplete or out-of-order chunk sequence');
    }

    if (complete && params.offset + chunk.length === params.totalSize) {
      fs.rmSync(metaPath, { force: true });
      const { path: committedPath } = this.commitStagedFile(
        params.agentId,
        params.userId,
        filename,
        partPath,
        params.totalSize,
      );
      return { committedPath };
    }

    fs.writeFileSync(metaPath, JSON.stringify(meta));
    return {};
  }

  private commitStagedFile(
    agentId: string,
    userId: string,
    filename: string,
    partPath: string,
    totalSize: number,
  ): { path: string } {
    const dir = path.join(this.db.agentsDir, agentId, 'attachments');
    fs.mkdirSync(dir, { recursive: true });
    const stored = `${Date.now()}-${uuid().slice(0, 8)}-${filename}`;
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
    const mime = mimeForFilename(filename);
    this.db.db
      .prepare(
        `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(uuid(), agentId, userId, filename, absPath, mime, totalSize, sha, Date.now());
    return { path: absPath };
  }

  private commitBuffer(agentId: string, userId: string, filename: string, buf: Buffer): { path: string } {
    const dir = path.join(this.db.agentsDir, agentId, 'attachments');
    fs.mkdirSync(dir, { recursive: true });
    const stored = `${Date.now()}-${uuid().slice(0, 8)}-${filename}`;
    const absPath = path.join(dir, stored);
    fs.writeFileSync(absPath, buf);
    const mime = mimeForFilename(filename);
    this.db.db
      .prepare(
        `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(uuid(), agentId, userId, filename, absPath, mime, buf.length, sha256Hex(buf), Date.now());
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

  private readImageDimensions(buf: Buffer): { width: number; height: number } | null {
    return readImageDimensions(buf);
  }

  readImageDataUrl(rawPath: string, enforceImageMime = false, expectedAgentId?: string): {
    dataUrl: string;
    width?: number;
    height?: number;
    scale: number;
  } {
    const cleaned = rawPath.startsWith('file://') ? rawPath.slice(7) : rawPath;
    const resolved = this.resolveSafeAgentPath(cleaned, expectedAgentId);
    if (!fs.existsSync(resolved)) throw notFound('image not found');
    const ext = path.extname(resolved).toLowerCase().replace(/^\./, '');
    const mime = IMAGE_MIME[ext];
    if (enforceImageMime && !mime) {
      throw new HttpError(415, 'unsupported image media type');
    }
    const stat = fs.statSync(resolved);
    if (stat.size > MAX_CONNECT_ATT_BYTES) {
      throw new HttpError(413, 'image exceeds 32 MB limit');
    }
    const buf = fs.readFileSync(resolved);
    const dims = this.readImageDimensions(buf);
    return {
      dataUrl: `data:${mime ?? mimeForFilename(resolved)};base64,${buf.toString('base64')}`,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
      scale: 1,
    };
  }

  readText(agentId: string, rawPath: string, maxBytes = 256 * 1024): {
    kind: 'text' | 'binary';
    text: string;
    truncated: boolean;
    bytes: number;
  } {
    const resolved = this.resolveSafeAgentPath(rawPath, agentId);
    if (!fs.existsSync(resolved)) throw notFound('attachment not found');
    const stat = fs.statSync(resolved);
    if (isRichDocumentExtension(resolved) && stat.size <= 32 * 1024 * 1024) {
      const fullBuf = fs.readFileSync(resolved);
      const doc = extractDocumentText(fullBuf, resolved);
      if (doc && doc.kind === 'text') {
        const sliced = doc.text.length > maxBytes ? doc.text.slice(0, maxBytes) : doc.text;
        return {
          kind: 'text',
          text: sliced,
          truncated: doc.truncated || doc.text.length > maxBytes,
          bytes: stat.size,
        };
      }
    }
    const cap = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(cap);
    const fd = fs.openSync(resolved, 'r');
    try {
      if (cap > 0) fs.readSync(fd, buf, 0, cap, 0);
    } finally {
      fs.closeSync(fd);
    }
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
    return {
      kind: isBinary ? 'binary' : 'text',
      text: isBinary ? '' : buf.toString('utf8'),
      truncated: stat.size > cap,
      bytes: stat.size,
    };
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

  saveLibraryFile(agentId: string, fileNameRaw: string, base64: string, contentType?: string) {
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
    fs.mkdirSync(dir, { recursive: true });
    const absPath = path.join(dir, name);
    fs.writeFileSync(absPath, buf);
    const now = Date.now();
    const etag = sha256Hex(buf).slice(0, 16);
    const ct = contentType || mimeForFilename(name);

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
      .run(uuid(), agentId, name, name, buf.length, ct, etag, now);

    return {
      ok: true,
      file: { name, path: name, sizeBytes: buf.length, contentType: ct, updatedAtMs: now, etag },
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
    if (!fs.existsSync(resolved)) throw notFound('attachment not found');
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) throw notFound('attachment not found');
    return {
      absPath: resolved,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      contentType: mimeForFilename(resolved),
      name: path.basename(resolved),
    };
  }

  resolveLibraryFile(agentId: string, fileNameRaw: string): {
    absPath: string;
    size: number;
    contentType: string;
    name: string;
  } {
    const name = validateFilename(fileNameRaw);
    const absPath = path.join(this.db.agentsDir, agentId, 'library', name);
    if (!fs.existsSync(absPath)) throw notFound('library file not found');
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) throw notFound('library file not found');
    const row = this.db.db
      .prepare('SELECT content_type FROM library_files WHERE agent_id = ? AND name = ?')
      .get(agentId, name) as { content_type?: string } | undefined;
    return {
      absPath,
      size: stat.size,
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
    const absPath = path.join(this.db.agentsDir, agentId, 'library', name);
    if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
    this.db.db.prepare('DELETE FROM library_files WHERE agent_id = ? AND name = ?').run(agentId, name);
  }
}
