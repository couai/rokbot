import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '../../util/ids.js';
import { BoxdError } from '../boxd-types.js';
import type { BoxClientLike } from './types.js';

export const MAX_CHUNK_BYTES = 8 * 1024 * 1024;

interface FilePaths {
  resolvePath(input: string): string;
  resolveWorkspaceFile(input: string, openedFd?: number): string;
}

function formatOctalMode(mode: number): string {
  return '0' + (mode & 0o777).toString(8).padStart(3, '0');
}

function statType(st: fs.Stats): 'file' | 'dir' | 'symlink' | 'other' {
  if (st.isSymbolicLink()) return 'symlink';
  if (st.isDirectory()) return 'dir';
  if (st.isFile()) return 'file';
  return 'other';
}

export function statFile(paths: FilePaths, filePath: string, hash: boolean): Record<string, unknown> {
  const resolved = paths.resolvePath(filePath);
  if (!fs.existsSync(resolved)) {
    return { path: filePath, exists: false };
  }
  const st = fs.lstatSync(resolved);
  const out: Record<string, unknown> = {
    path: filePath,
    exists: true,
    type: statType(st),
    size: st.size,
    mode: formatOctalMode(st.mode),
    mtimeMs: Math.round(st.mtimeMs),
  };
  if (hash && st.isFile()) {
    out.sha256 = sha256Hex(fs.readFileSync(resolved));
  }
  return out;
}

export function listFiles(paths: FilePaths, dirPath: string, hidden: boolean): Record<string, unknown> {
  const resolved = paths.resolvePath(dirPath);
  if (!fs.existsSync(resolved)) {
    throw new BoxdError(404, 'not_found', `Directory not found: ${dirPath}`);
  }
  const st = fs.statSync(resolved);
  if (!st.isDirectory()) {
    throw new BoxdError(400, 'bad_request', `Not a directory: ${dirPath}`);
  }
  const names = fs.readdirSync(resolved).sort((a, b) => a.localeCompare(b));
  const entries: Record<string, unknown>[] = [];
  for (const name of names) {
    if (!hidden && name.startsWith('.')) continue;
    const full = path.join(resolved, name);
    try {
      const est = fs.lstatSync(full);
      entries.push({
        name,
        type: statType(est),
        size: est.size,
        mode: formatOctalMode(est.mode),
        mtimeMs: Math.round(est.mtimeMs),
      });
    } catch {
      // skip unreadable entry
    }
  }
  return { path: dirPath, entries };
}

export function readFileChunk(
  paths: FilePaths,
  filePath: string,
  offset: number,
  length: number,
  workspaceOnly: boolean,
): Awaited<ReturnType<BoxClientLike['readFileChunk']>> {
  const resolved = workspaceOnly ? paths.resolveWorkspaceFile(filePath) : paths.resolvePath(filePath);
  if (!fs.existsSync(resolved)) {
    throw new BoxdError(404, 'not_found', `File not found: ${filePath}`);
  }
  const st = fs.statSync(resolved);
  if (!st.isFile()) {
    throw new BoxdError(400, 'bad_request', `Not a regular file: ${filePath}`);
  }
  const safeOffset = Math.max(0, Math.floor(offset));
  const safeLength = Math.max(1, Math.min(MAX_CHUNK_BYTES, Math.floor(length)));
  if (safeOffset >= st.size) {
    const empty = Buffer.alloc(0);
    return {
      path: filePath,
      offset: safeOffset,
      length: 0,
      size: st.size,
      eof: true,
      data: '',
      sha256: sha256Hex(empty),
    };
  }
  const toRead = Math.min(safeLength, st.size - safeOffset);
  const buf = Buffer.alloc(toRead);
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (workspaceOnly) paths.resolveWorkspaceFile(resolved, fd);
    const read = fs.readSync(fd, buf, 0, toRead, safeOffset);
    if (workspaceOnly && read !== toRead) throw new BoxdError(409, 'short_read', 'Incomplete workspace read');
  } finally {
    fs.closeSync(fd);
  }
  return {
    path: filePath,
    offset: safeOffset,
    length: buf.length,
    size: st.size,
    eof: safeOffset + buf.length >= st.size,
    data: buf.toString('base64'),
    sha256: sha256Hex(buf),
  };
}

export function writeFileChunk(
  paths: FilePaths,
  params: Parameters<BoxClientLike['writeFileChunk']>[0] & { workspaceOnly?: boolean },
): Record<string, unknown> {
  const resolved = params.workspaceOnly ? paths.resolveWorkspaceFile(params.path) : paths.resolvePath(params.path);
  const buf = Buffer.from(params.data ?? '', 'base64');
  if (buf.length > MAX_CHUNK_BYTES) {
    throw new BoxdError(413, 'too_large', `Chunk exceeds ${MAX_CHUNK_BYTES} bytes`);
  }
  const chunkSha = sha256Hex(buf);
  if (params.sha256 && params.sha256.toLowerCase() !== chunkSha.toLowerCase()) {
    throw new BoxdError(409, 'checksum_mismatch', 'Chunk sha256 mismatch');
  }
  if (params.mkdirs !== false) {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
  }
  const safeOffset = Math.max(0, Math.floor(params.offset ?? 0));
  const fd = fs.openSync(resolved, fs.constants.O_RDWR | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (params.workspaceOnly) paths.resolveWorkspaceFile(resolved, fd);
    if (params.truncate) {
      fs.ftruncateSync(fd, safeOffset);
    }
    if (buf.length > 0) {
      const written = fs.writeSync(fd, buf, 0, buf.length, safeOffset);
      if (params.workspaceOnly && written !== buf.length) throw new BoxdError(409, 'short_write', 'Incomplete workspace write');
    }
    if (params.final) {
      fs.ftruncateSync(fd, safeOffset + buf.length);
    }
  } finally {
    fs.closeSync(fd);
  }
  const st = fs.statSync(resolved);
  const out: Record<string, unknown> = {
    path: params.path,
    offset: safeOffset,
    written: buf.length,
    size: st.size,
    sha256: chunkSha,
  };
  if (params.final && params.fileSha256) {
    const actual = createHash('sha256').update(fs.readFileSync(resolved)).digest('hex');
    if (actual.toLowerCase() !== params.fileSha256.toLowerCase()) {
      throw new BoxdError(409, 'checksum_mismatch', 'Final file sha256 mismatch');
    }
    out.fileSha256 = actual;
  }
  return out;
}

export function mkdir(paths: FilePaths, dirPath: string, parents: boolean): { ok: boolean } {
  const resolved = paths.resolvePath(dirPath);
  fs.mkdirSync(resolved, { recursive: parents });
  return { ok: true };
}

export function removeFile(
  paths: FilePaths,
  allowedRoots: readonly string[],
  filePath: string,
  recursive: boolean,
  workspaceOnly: boolean,
): { ok: boolean } {
  const resolved = workspaceOnly ? paths.resolveWorkspaceFile(filePath) : paths.resolvePath(filePath);
  if (allowedRoots.some((r) => path.resolve(r) === path.resolve(resolved))) {
    throw new BoxdError(403, 'path_forbidden', 'Cannot remove allowed root directory itself');
  }
  if (!fs.existsSync(resolved)) {
    throw new BoxdError(404, 'not_found', `Path not found: ${filePath}`);
  }
  fs.rmSync(resolved, { recursive, force: false });
  return { ok: true };
}
