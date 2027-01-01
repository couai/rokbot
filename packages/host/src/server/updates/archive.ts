import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { badRequest, HttpError } from '../../util/http.js';

const MAX_WEB_EXTRACTED_BYTES = 256 * 1024 * 1024;

function parseOctal(buf: Buffer): number {
  const str = buf.toString('ascii').replace(/\0.*$/, '').trim();
  if (!str) return 0;
  return Number.parseInt(str, 8) || 0;
}

export function parsePaxPath(buf: Buffer): string | null {
  let pos = 0;
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos);
    if (sp < 0) break;
    const len = Number.parseInt(buf.subarray(pos, sp).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= sp - pos + 1 || pos + len > buf.length) break;
    let recEnd = pos + len;
    if (buf[recEnd - 1] === 0x0a) {
      recEnd -= 1;
    }
    const rec = buf.subarray(sp + 1, recEnd).toString('utf8');
    if (rec.startsWith('path=')) {
      return rec.slice(5);
    }
    pos += len;
  }
  return null;
}

function validateSafeTarRelPath(rawName: string): string {
  const normalized = rawName.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized === '.') return '';
  if (normalized.includes('\0')) throw badRequest('web update archive contains null byte in path');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw badRequest(`web update archive contains absolute path: ${rawName}`);
  }
  const parts = normalized.split('/').filter((p) => p.length > 0);
  for (const part of parts) {
    if (part === '..' || part === '.') {
      throw badRequest(`web update archive contains invalid path segment: ${rawName}`);
    }
  }
  return parts.join('/');
}

export function extractSafeTarGz(tarGzBuf: Buffer, destDir: string): void {
  let tar: Buffer;
  try {
    tar = zlib.gunzipSync(tarGzBuf, { maxOutputLength: MAX_WEB_EXTRACTED_BYTES });
  } catch (err) {
    throw badRequest(`invalid web update gzip archive: ${err instanceof Error ? err.message : String(err)}`);
  }

  fs.mkdirSync(destDir, { recursive: true });
  const resolvedDest = path.resolve(destDir);
  let offset = 0;
  let totalExtracted = 0;
  let gnuLongName: string | null = null;
  let paxPath: string | null = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((b) => b === 0)) break;

    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const size = parseOctal(header.subarray(124, 136));
    const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]!);
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const dataEnd = offset + size;
    const paddedEnd = offset + Math.ceil(size / 512) * 512;
    if (size < 0 || dataEnd > tar.length || paddedEnd > tar.length) {
      throw badRequest('truncated web update tar archive');
    }
    const body = tar.subarray(offset, dataEnd);
    offset = paddedEnd;

    if (typeFlag === 'L') {
      gnuLongName = body.toString('utf8').replace(/\0.*$/, '');
      continue;
    }
    if (typeFlag === 'x') {
      paxPath = parsePaxPath(body);
      continue;
    }
    if (typeFlag === 'g' || typeFlag === 'X') {
      continue;
    }

    const fullRaw = paxPath ?? gnuLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    paxPath = null;
    gnuLongName = null;

    if (typeFlag === '1' || typeFlag === '2' || typeFlag === '3' || typeFlag === '4' || typeFlag === '6') {
      throw badRequest(`web update archive contains disallowed entry type: ${typeFlag}`);
    }

    const rel = validateSafeTarRelPath(fullRaw);
    if (!rel) continue;
    const targetPath = path.resolve(resolvedDest, rel);
    if (targetPath !== resolvedDest && !targetPath.startsWith(resolvedDest + path.sep)) {
      throw badRequest(`web update archive path escapes destination: ${fullRaw}`);
    }

    if (typeFlag === '5') {
      fs.mkdirSync(targetPath, { recursive: true });
      continue;
    }
    if (typeFlag !== '0') continue;

    totalExtracted += body.length;
    if (totalExtracted > MAX_WEB_EXTRACTED_BYTES) {
      throw new HttpError(413, 'extracted web update exceeds size limit');
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, body);
  }
}

export function findExtractedWebRoot(stagingDir: string): string | null {
  if (fs.existsSync(path.join(stagingDir, 'index.html'))) {
    return stagingDir;
  }
  const entries = fs.readdirSync(stagingDir, { withFileTypes: true });
  const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.'));
  if (dirs.length === 1) {
    const candidate = path.join(stagingDir, dirs[0]!.name);
    if (fs.existsSync(path.join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  for (const d of dirs) {
    const candidate = path.join(stagingDir, d.name);
    if (fs.existsSync(path.join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  return null;
}

function isValidHostRoot(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, 'dist', 'cli.standalone.mjs')) &&
    fs.existsSync(path.join(dir, 'dist', 'doc-extract-worker.mjs'))
  );
}

export function findExtractedHostRoot(stagingDir: string): string | null {
  if (isValidHostRoot(stagingDir)) {
    return stagingDir;
  }
  const entries = fs.readdirSync(stagingDir, { withFileTypes: true });
  for (const d of entries.filter((e) => e.isDirectory() && !e.name.startsWith('.'))) {
    const candidate = path.join(stagingDir, d.name);
    if (isValidHostRoot(candidate)) {
      return candidate;
    }
  }
  return null;
}
