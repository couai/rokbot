import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

export interface TarExtractOptions {
  maxFiles?: number;
  maxTotalBytes?: number;
}

export interface TarExtractResult {
  filesExtracted: number;
  totalBytes: number;
  skippedEntries: number;
}

const DEFAULT_MAX_FILES = 50_000;
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;

function readCString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const zeroIdx = slice.indexOf(0);
  return slice.subarray(0, zeroIdx >= 0 ? zeroIdx : slice.length).toString('utf8');
}

function parseOctal(raw: string): number {
  const trimmed = raw.trim().replace(/\0/g, '');
  if (!trimmed) return 0;
  const val = Number.parseInt(trimmed, 8);
  return Number.isFinite(val) && val >= 0 ? val : 0;
}

function parseTarSize(header: Buffer): number {
  // Handle GNU base-256 size encoding (high bit set on byte 124)
  if ((header[124]! & 0x80) !== 0) {
    let val = 0n;
    for (let i = 125; i < 136; i++) {
      val = (val << 8n) | BigInt(header[i]!);
    }
    const num = Number(val);
    return Number.isSafeInteger(num) && num >= 0 ? num : 0;
  }
  return parseOctal(readCString(header, 124, 12));
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < 512; i++) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const spaceIdx = data.indexOf(0x20 /* ' ' */, offset);
    if (spaceIdx < 0) break;
    const lenStr = data.subarray(offset, spaceIdx).toString('ascii');
    if (!/^\d+$/.test(lenStr)) break;
    const len = Number.parseInt(lenStr, 10);
    const headerLen = spaceIdx - offset + 1;
    if (!Number.isFinite(len) || len <= headerLen) break;
    const recordEnd = offset + len;
    if (recordEnd > data.length) break;
    const contentEnd = data[recordEnd - 1] === 0x0a ? recordEnd - 1 : recordEnd;
    const eqIdx = data.indexOf(0x3d /* '=' */, spaceIdx + 1);
    if (eqIdx > spaceIdx + 1 && eqIdx < contentEnd) {
      const key = data.subarray(spaceIdx + 1, eqIdx).toString('utf8');
      const val = data.subarray(eqIdx + 1, contentEnd).toString('utf8');
      out[key] = val;
    }
    offset = recordEnd;
  }
  return out;
}

function lstatSafe(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

function ensureSafeTarDirectory(
  absRoot: string,
  realRoot: string,
  relParts: string[],
  entryName: string,
): void {
  let cur = absRoot;
  for (const seg of relParts) {
    cur = path.join(cur, seg);
    const lst = lstatSafe(cur);
    if (lst) {
      if (lst.isSymbolicLink()) {
        throw new Error(`Tar entry traverses symlinked directory: ${entryName}`);
      }
      if (!lst.isDirectory()) {
        throw new Error(`Tar entry parent is not a directory: ${entryName}`);
      }
    } else {
      fs.mkdirSync(cur);
    }
    const realCur = fs.realpathSync(cur);
    if (realCur !== realRoot && !realCur.startsWith(realRoot + path.sep)) {
      throw new Error(`Tar entry escapes target directory: ${entryName}`);
    }
  }
}

function prepareSafeTarFileParentAndTarget(
  absRoot: string,
  realRoot: string,
  safeRel: string,
  targetPath: string,
  entryName: string,
): void {
  const parts = safeRel.split('/');
  ensureSafeTarDirectory(absRoot, realRoot, parts.slice(0, -1), entryName);
  // Check with lstatSafe (unlike existsSync) so dangling symlinks are also detected and never followed
  const lst = lstatSafe(targetPath);
  if (lst?.isSymbolicLink()) {
    fs.rmSync(targetPath, { force: true });
  }
}

export function normalizeSafeTarPath(rawName: string): string | null {
  if (!rawName || rawName.includes('\0')) return null;
  // Reject control characters and Windows drive letters
  if (/[\x00-\x1f\x7f]/.test(rawName)) return null;
  if (/^[A-Za-z]:/.test(rawName)) return null;
  let cleaned = rawName.replace(/\\/g, '/');
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  while (cleaned.startsWith('/')) cleaned = cleaned.slice(1);
  if (!cleaned || cleaned === '.') return null;
  const parts = cleaned.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  if (parts.length === 0) return null;
  if (parts.some((seg) => seg === '..')) {
    throw new Error(`Tar entry contains forbidden path traversal: ${rawName}`);
  }
  return parts.join('/');
}

/**
 * Extracts a raw (uncompressed) TAR buffer safely into `destDir`.
 * Supports POSIX USTAR (`prefix + name`), GNU LongName (`L`), and PAX headers (`x`/`g`).
 * Rejects path traversal and skips symlinks, hardlinks, and device nodes.
 */
export function extractTarArchiveToDir(
  rawBuf: Buffer,
  destDir: string,
  opts: TarExtractOptions = {},
): TarExtractResult {
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const absRoot = path.resolve(destDir);
  fs.mkdirSync(absRoot, { recursive: true });
  const realRoot = fs.realpathSync(absRoot);

  let offset = 0;
  let filesExtracted = 0;
  let totalBytes = 0;
  let skippedEntries = 0;
  let pendingGnuLongName: string | null = null;
  let pendingPax: Record<string, string> = {};
  let globalPax: Record<string, string> = {};

  while (offset + 512 <= rawBuf.length) {
    if (isZeroBlock(rawBuf, offset)) break;

    const header = rawBuf.subarray(offset, offset + 512);
    offset += 512;

    const typeByte = header[156]!;
    const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const rawHeaderName = readCString(header, 0, 100);
    const rawPrefix = readCString(header, 345, 155);
    let size = parseTarSize(header);
    if (pendingPax.size) {
      const pSize = Number.parseInt(pendingPax.size, 10);
      if (Number.isFinite(pSize) && pSize >= 0) size = pSize;
    }

    const paddedSize = Math.ceil(size / 512) * 512;
    if (offset + size > rawBuf.length) {
      throw new Error('Truncated tar archive entry');
    }
    const data = rawBuf.subarray(offset, offset + size);
    offset += Math.min(paddedSize, rawBuf.length - offset);

    if (typeFlag === 'L') {
      pendingGnuLongName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeFlag === 'K') {
      // GNU LongLink target (we skip symlinks/hardlinks anyway)
      continue;
    }
    if (typeFlag === 'x') {
      pendingPax = { ...pendingPax, ...parsePaxRecords(data) };
      continue;
    }
    if (typeFlag === 'g') {
      globalPax = { ...globalPax, ...parsePaxRecords(data) };
      continue;
    }

    const effectivePax = { ...globalPax, ...pendingPax };
    pendingPax = {};
    const entryName =
      pendingGnuLongName ??
      effectivePax.path ??
      (rawPrefix ? `${rawPrefix}/${rawHeaderName}` : rawHeaderName);
    pendingGnuLongName = null;

    // Skip symlinks ('2'), hardlinks ('1'), char/block devices ('3','4'), FIFO ('6'), PAX/GNU meta
    if (typeFlag === '1' || typeFlag === '2' || typeFlag === '3' || typeFlag === '4' || typeFlag === '6') {
      skippedEntries += 1;
      continue;
    }

    const safeRel = normalizeSafeTarPath(entryName);
    if (!safeRel) {
      skippedEntries += 1;
      continue;
    }

    const targetPath = path.resolve(absRoot, safeRel);
    if (!targetPath.startsWith(absRoot + path.sep) && targetPath !== absRoot) {
      throw new Error(`Tar entry escapes target directory: ${entryName}`);
    }

    if (typeFlag === '5' || entryName.endsWith('/')) {
      ensureSafeTarDirectory(absRoot, realRoot, safeRel.split('/'), entryName);
      continue;
    }

    if (typeFlag !== '0' && typeFlag !== '7') {
      skippedEntries += 1;
      continue;
    }

    filesExtracted += 1;
    if (filesExtracted > maxFiles) {
      throw new Error(`Tar archive exceeds maxFiles limit (${maxFiles})`);
    }
    totalBytes += size;
    if (totalBytes > maxTotalBytes) {
      throw new Error(`Tar archive exceeds maxTotalBytes limit (${maxTotalBytes})`);
    }

    prepareSafeTarFileParentAndTarget(absRoot, realRoot, safeRel, targetPath, entryName);
    fs.writeFileSync(targetPath, data);
  }

  return { filesExtracted, totalBytes, skippedEntries };
}

/**
 * Extracts a `.tar`, `.tar.gz`, or `.tgz` file safely into `destDir`.
 * Streams gzip decompression to a temporary file before parsing headers to keep peak RAM bounded.
 */
export async function extractTarFileToDir(
  archivePath: string,
  destDir: string,
  opts: TarExtractOptions = {},
): Promise<TarExtractResult> {
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const absRoot = path.resolve(destDir);
  fs.mkdirSync(absRoot, { recursive: true });
  const realRoot = fs.realpathSync(absRoot);

  const magic = Buffer.alloc(2);
  const fd = fs.openSync(archivePath, 'r');
  try {
    fs.readSync(fd, magic, 0, 2, 0);
  } finally {
    fs.closeSync(fd);
  }
  const isGzip = magic[0] === 0x1f && magic[1] === 0x8b;

  if (!isGzip) {
    return extractTarFileStreamToDir(archivePath, absRoot, maxFiles, maxTotalBytes);
  }

  // Stream gunzip into a sibling temp tar file so we never double-buffer in RAM.
  const tmpTar = `${absRoot}.__gunzip-${process.pid}-${Date.now()}.tar`;
  try {
    let decompressedBytes = 0;
    const gunzip = createGunzip();
    gunzip.on('data', (chunk: Buffer) => {
      decompressedBytes += chunk.length;
      // Allow slight overhead for tar headers above maxTotalBytes
      if (decompressedBytes > maxTotalBytes + maxFiles * 1024 + 16 * 1024 * 1024) {
        gunzip.destroy(new Error(`Decompressed tar exceeds size limit (${maxTotalBytes})`));
      }
    });
    await pipeline(fs.createReadStream(archivePath), gunzip, fs.createWriteStream(tmpTar));
    return extractTarFileStreamToDir(tmpTar, absRoot, maxFiles, maxTotalBytes);
  } finally {
    fs.rmSync(tmpTar, { force: true });
  }
}

function extractTarFileStreamToDir(
  tarPath: string,
  absRoot: string,
  maxFiles: number,
  maxTotalBytes: number,
): TarExtractResult {
  const fd = fs.openSync(tarPath, 'r');
  const headerBuf = Buffer.alloc(512);
  const copyChunk = Buffer.alloc(256 * 1024);
  let filesExtracted = 0;
  let totalBytes = 0;
  let skippedEntries = 0;
  let offset = 0;
  const fileSize = fs.fstatSync(fd).size;
  const realRoot = fs.realpathSync(absRoot);

  let pendingGnuLongName: string | null = null;
  let pendingPax: Record<string, string> = {};
  let globalPax: Record<string, string> = {};

  try {
    while (offset + 512 <= fileSize) {
      const readN = fs.readSync(fd, headerBuf, 0, 512, offset);
      if (readN < 512) break;
      if (isZeroBlock(headerBuf, 0)) break;
      offset += 512;

      const typeByte = headerBuf[156]!;
      const typeFlag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
      const rawHeaderName = readCString(headerBuf, 0, 100);
      const rawPrefix = readCString(headerBuf, 345, 155);
      let size = parseTarSize(headerBuf);
      if (pendingPax.size) {
        const pSize = Number.parseInt(pendingPax.size, 10);
        if (Number.isFinite(pSize) && pSize >= 0) size = pSize;
      }
      const paddedSize = Math.ceil(size / 512) * 512;
      if (offset + size > fileSize) {
        throw new Error('Truncated tar archive entry');
      }

      if (typeFlag === 'L' || typeFlag === 'K' || typeFlag === 'x' || typeFlag === 'g') {
        const metaBuf = Buffer.alloc(Math.min(size, 4 * 1024 * 1024));
        if (size > metaBuf.length) {
          throw new Error('Tar metadata entry exceeds 4 MiB');
        }
        if (size > 0) fs.readSync(fd, metaBuf, 0, size, offset);
        offset += paddedSize;
        if (typeFlag === 'L') pendingGnuLongName = metaBuf.toString('utf8').replace(/\0+$/, '');
        else if (typeFlag === 'x') pendingPax = { ...pendingPax, ...parsePaxRecords(metaBuf) };
        else if (typeFlag === 'g') globalPax = { ...globalPax, ...parsePaxRecords(metaBuf) };
        continue;
      }

      const effectivePax = { ...globalPax, ...pendingPax };
      pendingPax = {};
      const entryName =
        pendingGnuLongName ??
        effectivePax.path ??
        (rawPrefix ? `${rawPrefix}/${rawHeaderName}` : rawHeaderName);
      pendingGnuLongName = null;

      if (typeFlag === '1' || typeFlag === '2' || typeFlag === '3' || typeFlag === '4' || typeFlag === '6') {
        skippedEntries += 1;
        offset += paddedSize;
        continue;
      }

      const safeRel = normalizeSafeTarPath(entryName);
      if (!safeRel) {
        skippedEntries += 1;
        offset += paddedSize;
        continue;
      }

      const targetPath = path.resolve(absRoot, safeRel);
      if (!targetPath.startsWith(absRoot + path.sep) && targetPath !== absRoot) {
        throw new Error(`Tar entry escapes target directory: ${entryName}`);
      }

      if (typeFlag === '5' || entryName.endsWith('/')) {
        ensureSafeTarDirectory(absRoot, realRoot, safeRel.split('/'), entryName);
        offset += paddedSize;
        continue;
      }

      if (typeFlag !== '0' && typeFlag !== '7') {
        skippedEntries += 1;
        offset += paddedSize;
        continue;
      }

      filesExtracted += 1;
      if (filesExtracted > maxFiles) {
        throw new Error(`Tar archive exceeds maxFiles limit (${maxFiles})`);
      }
      totalBytes += size;
      if (totalBytes > maxTotalBytes) {
        throw new Error(`Tar archive exceeds maxTotalBytes limit (${maxTotalBytes})`);
      }

      prepareSafeTarFileParentAndTarget(absRoot, realRoot, safeRel, targetPath, entryName);

      const outFd = fs.openSync(targetPath, 'w');
      try {
        let remaining = size;
        let readPos = offset;
        while (remaining > 0) {
          const toRead = Math.min(remaining, copyChunk.length);
          const got = fs.readSync(fd, copyChunk, 0, toRead, readPos);
          if (got <= 0) throw new Error('Unexpected EOF reading tar entry');
          fs.writeSync(outFd, copyChunk, 0, got);
          readPos += got;
          remaining -= got;
        }
      } finally {
        fs.closeSync(outFd);
      }

      offset += paddedSize;
    }
  } finally {
    fs.closeSync(fd);
  }

  return { filesExtracted, totalBytes, skippedEntries };
}
