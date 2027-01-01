import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from '../../util/ids.js';
import { BoxdError } from '../boxd-types.js';
import { assertNotProtectedHostPath } from './paths.js';
import type { BoxClientLike } from './types.js';

export const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
export const DEFAULT_LOCAL_FS_TIMEOUT_MS = 15_000;
export const MAX_LIST_FILES_ENTRIES = 10_000;
const LIST_STAT_CONCURRENCY = 16;

const OPEN_NONBLOCK_FLAGS = (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
const HASH_READ_CHUNK_BYTES = 256 * 1024;
const pathMutationLocks = new Map<string, Promise<void>>();

/**
 * Serialize async mutating operations targeting the same path key in FIFO order
 * so overlapping async `fs.promises` writes/truncates/removals cannot interleave.
 */
export async function withPathMutationLock<T>(
  lockKey: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfFsAborted(signal);
  const prev = pathMutationLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => mine, () => mine);
  pathMutationLocks.set(lockKey, tail);
  let acquired = false;
  try {
    if (signal) {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(fsAbortError(signal));
          return;
        }
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          reject(fsAbortError(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        prev.then(
          () => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            resolve();
          },
          () => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            resolve();
          },
        );
      });
    } else {
      await prev;
    }
    acquired = true;
    throwIfFsAborted(signal);
    return await fn();
  } finally {
    release();
    if (acquired) {
      if (pathMutationLocks.get(lockKey) === tail) {
        pathMutationLocks.delete(lockKey);
      }
    } else {
      void prev.finally(() => {
        if (pathMutationLocks.get(lockKey) === tail) {
          pathMutationLocks.delete(lockKey);
        }
      });
    }
  }
}

/**
 * Acquire multiple per-path mutation locks in sorted lexicographical order to avoid deadlocks.
 */
export async function withPathMutationLocks<T>(
  lockKeys: readonly string[],
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const uniqueSorted = [...new Set(lockKeys)].sort();
  const acquireNext = (idx: number): Promise<T> => {
    if (idx >= uniqueSorted.length) return fn();
    return withPathMutationLock(uniqueSorted[idx]!, () => acquireNext(idx + 1), signal);
  };
  return acquireNext(0);
}

interface FilePaths {
  resolvePath(input: string): string;
  resolveWorkspaceFile(input: string, openedFd?: number): string;
  resolvePathAsync?(input: string): Promise<string>;
  resolveWorkspaceFileAsync?(input: string, openedStat?: fs.Stats): Promise<string>;
}

function resolveLocalFsTimeoutMs(overrideMs?: number): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) {
    return Math.max(10, Math.round(overrideMs));
  }
  const envVal = Number(process.env.ROKBOT_LOCAL_FS_TIMEOUT_MS);
  if (Number.isFinite(envVal) && envVal > 0) {
    return Math.max(10, Math.round(envVal));
  }
  return DEFAULT_LOCAL_FS_TIMEOUT_MS;
}

function fsAbortError(signal: AbortSignal, fallback = 'Filesystem operation timed out'): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return new BoxdError(504, 'fs_timeout', typeof signal.reason === 'string' && signal.reason ? signal.reason : fallback);
}

function throwIfFsAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw fsAbortError(signal);
  }
}

export async function withFsTimeout<T>(
  op: (signal: AbortSignal) => Promise<T>,
  label: string,
  timeoutMs?: number,
): Promise<T> {
  const ms = resolveLocalFsTimeoutMs(timeoutMs);
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const opPromise = Promise.resolve().then(() => op(ac.signal));
  // Prevent unhandled rejections if the timeout settles first.
  opPromise.catch(() => {});
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new BoxdError(
        504,
        'fs_timeout',
        `Filesystem operation timed out after ${ms}ms (${label}): target may be blocked by a FIFO/device, hung mount, or macOS permission prompt`,
      );
      ac.abort(err);
      reject(err);
    }, ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([opPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isMissingFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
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

async function resolvePath(paths: FilePaths, filePath: string): Promise<string> {
  return paths.resolvePathAsync ? await paths.resolvePathAsync(filePath) : paths.resolvePath(filePath);
}

async function resolveWorkspaceFile(
  paths: FilePaths,
  filePath: string,
  openedStat?: fs.Stats,
  openedFd?: number,
): Promise<string> {
  if (paths.resolveWorkspaceFileAsync) {
    return await paths.resolveWorkspaceFileAsync(filePath, openedStat);
  }
  return paths.resolveWorkspaceFile(filePath, openedFd);
}

async function lstatOptional(targetPath: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.lstat(targetPath);
  } catch (err) {
    if (isMissingFsError(err)) return undefined;
    throw err;
  }
}

async function writeAll(
  handle: fs.promises.FileHandle,
  buf: Buffer,
  targetOffset: number,
  shortWriteMessage: string,
  signal?: AbortSignal,
): Promise<void> {
  if (buf.length === 0) return;
  let writtenTotal = 0;
  while (writtenTotal < buf.length) {
    throwIfFsAborted(signal);
    const { bytesWritten } = await handle.write(
      buf,
      writtenTotal,
      buf.length - writtenTotal,
      targetOffset + writtenTotal,
    );
    if (bytesWritten <= 0) {
      throw new BoxdError(409, 'short_write', shortWriteMessage);
    }
    writtenTotal += bytesWritten;
  }
  if (writtenTotal !== buf.length) {
    throw new BoxdError(409, 'short_write', shortWriteMessage);
  }
}

async function sha256RegularFileAsync(
  resolved: string,
  expectedStat?: fs.Stats,
  signal?: AbortSignal,
): Promise<string> {
  throwIfFsAborted(signal);
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(resolved, fs.constants.O_RDONLY | OPEN_NONBLOCK_FLAGS);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') {
      throw new BoxdError(403, 'path_forbidden', 'Symlinks are not allowed');
    }
    throw err;
  }
  try {
    throwIfFsAborted(signal);
    const fst = await fh.stat();
    throwIfFsAborted(signal);
    if (!fst.isFile()) {
      throw new BoxdError(400, 'bad_request', `Not a regular file: ${resolved}`);
    }
    if (expectedStat && (fst.dev !== expectedStat.dev || fst.ino !== expectedStat.ino)) {
      throw new BoxdError(403, 'path_forbidden', 'File changed while opening');
    }
    return await new Promise<string>((resolve, reject) => {
      if (signal?.aborted) {
        reject(fsAbortError(signal));
        return;
      }
      const hash = createHash('sha256');
      const stream = fs.createReadStream(resolved, {
        fd: fh.fd,
        autoClose: false,
        highWaterMark: HASH_READ_CHUNK_BYTES,
      });
      const onAbort = () => {
        stream.destroy(fsAbortError(signal!));
      };
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      stream.on('data', (chunk) => {
        hash.update(chunk);
      });
      stream.on('error', (err) => {
        cleanup();
        reject(err);
      });
      stream.on('end', () => {
        cleanup();
        resolve(hash.digest('hex'));
      });
    });
  } finally {
    await fh.close().catch(() => {});
  }
}

export async function statFile(
  paths: FilePaths,
  filePath: string,
  hash: boolean,
  timeoutMs?: number,
): Promise<Record<string, unknown>> {
  return withFsTimeout(async (signal) => {
    const resolved = await resolvePath(paths, filePath);
    throwIfFsAborted(signal);
    const st = await lstatOptional(resolved);
    if (!st) {
      return { path: filePath, exists: false };
    }
    const out: Record<string, unknown> = {
      path: filePath,
      exists: true,
      type: statType(st),
      size: st.size,
      mode: formatOctalMode(st.mode),
      mtimeMs: Math.round(st.mtimeMs),
    };
    if (hash && st.isFile()) {
      out.sha256 = await sha256RegularFileAsync(resolved, st, signal);
    }
    return out;
  }, `statFile:${filePath}`, timeoutMs);
}

export async function listFiles(
  paths: FilePaths,
  dirPath: string,
  hidden: boolean,
  maxEntries = MAX_LIST_FILES_ENTRIES,
  timeoutMs?: number,
): Promise<Record<string, unknown>> {
  return withFsTimeout(async (signal) => {
    const resolved = await resolvePath(paths, dirPath);
    throwIfFsAborted(signal);
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(resolved);
    } catch (err) {
      if (isMissingFsError(err)) {
        throw new BoxdError(404, 'not_found', `Directory not found: ${dirPath}`);
      }
      throw err;
    }
    if (!st.isDirectory()) {
      throw new BoxdError(400, 'bad_request', `Not a directory: ${dirPath}`);
    }
    throwIfFsAborted(signal);
    const rawNames = await fs.promises.readdir(resolved);
    throwIfFsAborted(signal);
    const filtered = rawNames
      .filter((name) => hidden || !name.startsWith('.'))
      .sort((a, b) => a.localeCompare(b));
    const boundedLimit = Math.max(1, Math.floor(maxEntries));
    const truncated = filtered.length > boundedLimit;
    const names = truncated ? filtered.slice(0, boundedLimit) : filtered;
    const entries: Record<string, unknown>[] = [];
    for (let i = 0; i < names.length; i += LIST_STAT_CONCURRENCY) {
      throwIfFsAborted(signal);
      const batch = names.slice(i, i + LIST_STAT_CONCURRENCY);
      const batchResults = await Promise.all(
        batch.map(async (name): Promise<Record<string, unknown> | null> => {
          if (signal.aborted) return null;
          const full = path.join(resolved, name);
          try {
            const est = await fs.promises.lstat(full);
            return {
              name,
              type: statType(est),
              size: est.size,
              mode: formatOctalMode(est.mode),
              mtimeMs: Math.round(est.mtimeMs),
            };
          } catch {
            // skip unreadable entry
            return null;
          }
        }),
      );
      throwIfFsAborted(signal);
      for (const entry of batchResults) {
        if (entry) entries.push(entry);
      }
    }
    return truncated ? { path: dirPath, entries, truncated: true } : { path: dirPath, entries };
  }, `listFiles:${dirPath}`, timeoutMs);
}

export async function readFileChunk(
  paths: FilePaths,
  filePath: string,
  offset: number,
  length: number,
  workspaceOnly: boolean,
  timeoutMs?: number,
): Promise<Awaited<ReturnType<BoxClientLike['readFileChunk']>>> {
  return withFsTimeout(async (signal) => {
    const resolved = workspaceOnly
      ? await resolveWorkspaceFile(paths, filePath)
      : await resolvePath(paths, filePath);
    throwIfFsAborted(signal);
    const st = await lstatOptional(resolved);
    if (!st) {
      throw new BoxdError(404, 'not_found', `File not found: ${filePath}`);
    }
    if (st.isSymbolicLink()) {
      throw new BoxdError(403, 'path_forbidden', `Symlinks are not allowed: ${filePath}`);
    }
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
    throwIfFsAborted(signal);
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(resolved, fs.constants.O_RDONLY | OPEN_NONBLOCK_FLAGS);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') {
        throw new BoxdError(403, 'path_forbidden', `Symlinks are not allowed: ${filePath}`);
      }
      throw err;
    }
    let totalRead = 0;
    try {
      throwIfFsAborted(signal);
      const fst = await handle.stat();
      if (!fst.isFile()) {
        throw new BoxdError(400, 'bad_request', `Not a regular file: ${filePath}`);
      }
      if (fst.dev !== st.dev || fst.ino !== st.ino) {
        throw new BoxdError(403, 'path_forbidden', 'File changed while opening');
      }
      if (workspaceOnly) {
        await resolveWorkspaceFile(paths, resolved, fst, handle.fd);
      }
      while (totalRead < toRead) {
        throwIfFsAborted(signal);
        const { bytesRead } = await handle.read(buf, totalRead, toRead - totalRead, safeOffset + totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      if (workspaceOnly && totalRead !== toRead) {
        throw new BoxdError(409, 'short_read', 'Incomplete workspace read');
      }
    } finally {
      await handle.close().catch(() => {});
    }
    const outBuf = totalRead === toRead ? buf : buf.subarray(0, totalRead);
    return {
      path: filePath,
      offset: safeOffset,
      length: outBuf.length,
      size: st.size,
      eof: safeOffset + outBuf.length >= st.size,
      data: outBuf.toString('base64'),
      sha256: sha256Hex(outBuf),
    };
  }, `readFileChunk:${filePath}`, timeoutMs);
}

async function revalidateResolvedWritePath(
  paths: FilePaths,
  targetPath: string,
  displayPath: string,
  workspaceOnly?: boolean,
): Promise<void> {
  if (workspaceOnly) {
    await resolveWorkspaceFile(paths, targetPath);
    return;
  }
  const rechecked = await resolvePath(paths, targetPath);
  if (rechecked !== targetPath) {
    throw new BoxdError(403, 'path_forbidden', `Symlinked ancestor not allowed: ${displayPath}`);
  }
}

function nonRegularFileError(st: fs.Stats, displayPath: string): BoxdError {
  const isSpecial =
    st.isFIFO?.() ||
    st.isCharacterDevice?.() ||
    st.isBlockDevice?.() ||
    st.isSocket?.();
  if (isSpecial) {
    return new BoxdError(400, 'bad_request', `Not a regular file: ${displayPath}`);
  }
  return new BoxdError(403, 'path_forbidden', `Not a regular file: ${displayPath}`);
}

async function revalidateOpenedWriteTarget(
  paths: FilePaths,
  targetPath: string,
  displayPath: string,
  handle: fs.promises.FileHandle,
  workspaceOnly?: boolean,
  expectedStat?: fs.Stats,
): Promise<fs.Stats> {
  const fst = await handle.stat();
  if (!fst.isFile()) {
    throw nonRegularFileError(fst, displayPath);
  }
  if (workspaceOnly) {
    await resolveWorkspaceFile(paths, targetPath, fst, handle.fd);
  } else {
    await revalidateResolvedWritePath(paths, targetPath, displayPath, false);
    const curSt = await lstatOptional(targetPath);
    if (!curSt || curSt.isSymbolicLink() || !curSt.isFile()) {
      throw new BoxdError(403, 'path_forbidden', `Symlinks are not allowed: ${displayPath}`);
    }
    if (fst.dev !== curSt.dev || fst.ino !== curSt.ino) {
      throw new BoxdError(403, 'path_forbidden', 'File changed while opening');
    }
  }
  if (expectedStat && (fst.dev !== expectedStat.dev || fst.ino !== expectedStat.ino)) {
    throw new BoxdError(403, 'path_forbidden', 'File changed while opening');
  }
  return fst;
}

export async function writeFileChunk(
  paths: FilePaths,
  params: Parameters<BoxClientLike['writeFileChunk']>[0] & { workspaceOnly?: boolean },
  timeoutMs?: number,
): Promise<Record<string, unknown>> {
  return withFsTimeout(async (signal) => {
    const resolved = params.workspaceOnly
      ? await resolveWorkspaceFile(paths, params.path)
      : await resolvePath(paths, params.path);
    throwIfFsAborted(signal);
    const buf = Buffer.from(params.data ?? '', 'base64');
    if (buf.length > MAX_CHUNK_BYTES) {
      throw new BoxdError(413, 'too_large', `Chunk exceeds ${MAX_CHUNK_BYTES} bytes`);
    }
    const chunkSha = sha256Hex(buf);
    if (params.sha256 && params.sha256.toLowerCase() !== chunkSha.toLowerCase()) {
      throw new BoxdError(409, 'checksum_mismatch', 'Chunk sha256 mismatch');
    }

    return withPathMutationLock(`fs:${resolved}`, async () => {
      throwIfFsAborted(signal);
      await revalidateResolvedWritePath(paths, resolved, params.path, params.workspaceOnly);
      throwIfFsAborted(signal);
      if (params.mkdirs !== false) {
        await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
        throwIfFsAborted(signal);
        await revalidateResolvedWritePath(paths, resolved, params.path, params.workspaceOnly);
      }
      const safeOffset = Math.max(0, Math.floor(params.offset ?? 0));

      const openNoFollow = async (targetPath: string, flags: number): Promise<fs.promises.FileHandle> => {
        throwIfFsAborted(signal);
        try {
          return await fs.promises.open(targetPath, flags | OPEN_NONBLOCK_FLAGS);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === 'ELOOP') {
            throw new BoxdError(403, 'path_forbidden', `Symlinks are not allowed: ${params.path}`);
          }
          if (code === 'EISDIR') {
            throw new BoxdError(403, 'path_forbidden', `Not a regular file: ${params.path}`);
          }
          throw err;
        }
      };

      if (params.final && params.fileSha256) {
        const stagingPath = `${resolved}.${process.pid}.${randomBytes(4).toString('hex')}.part`;
        let staged = false;
        try {
          throwIfFsAborted(signal);
          const preTargetSt = await lstatOptional(resolved);
          if (preTargetSt?.isSymbolicLink()) {
            throw new BoxdError(403, 'path_forbidden', 'Refusing to write through symlink');
          }
          if (preTargetSt && !preTargetSt.isFile()) {
            throw nonRegularFileError(preTargetSt, params.path);
          }
          const needsBaseCopy = (!params.truncate || safeOffset > 0) && Boolean(preTargetSt);
          const handle = await openNoFollow(
            stagingPath,
            fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL,
          );
          staged = true;
          try {
            throwIfFsAborted(signal);
            await revalidateOpenedWriteTarget(paths, stagingPath, params.path, handle, params.workspaceOnly);
            if (needsBaseCopy) {
              const baseHandle = await openNoFollow(resolved, fs.constants.O_RDONLY);
              try {
                throwIfFsAborted(signal);
                await revalidateOpenedWriteTarget(
                  paths,
                  resolved,
                  params.path,
                  baseHandle,
                  params.workspaceOnly,
                  preTargetSt,
                );
                const copyBuf = Buffer.allocUnsafe(64 * 1024);
                let readPos = 0;
                while (true) {
                  throwIfFsAborted(signal);
                  const { bytesRead } = await baseHandle.read(copyBuf, 0, copyBuf.length, readPos);
                  if (bytesRead <= 0) break;
                  let writeOffset = 0;
                  while (writeOffset < bytesRead) {
                    throwIfFsAborted(signal);
                    const { bytesWritten } = await handle.write(
                      copyBuf,
                      writeOffset,
                      bytesRead - writeOffset,
                      readPos + writeOffset,
                    );
                    if (bytesWritten <= 0) {
                      throw new BoxdError(409, 'short_write', 'Incomplete staging copy');
                    }
                    writeOffset += bytesWritten;
                  }
                  readPos += bytesRead;
                }
              } finally {
                await baseHandle.close().catch(() => {});
              }
            }
            throwIfFsAborted(signal);
            if (params.truncate) {
              await handle.truncate(safeOffset);
            }
            await writeAll(handle, buf, safeOffset, 'Incomplete workspace write', signal);
            throwIfFsAborted(signal);
            await handle.truncate(safeOffset + buf.length);
          } finally {
            await handle.close().catch(() => {});
          }

          const actual = await sha256RegularFileAsync(stagingPath, undefined, signal);
          if (actual.toLowerCase() !== params.fileSha256.toLowerCase()) {
            throw new BoxdError(409, 'checksum_mismatch', 'Final file sha256 mismatch');
          }
          throwIfFsAborted(signal);
          await revalidateResolvedWritePath(paths, resolved, params.path, params.workspaceOnly);
          if (!params.workspaceOnly) {
            const curTargetSt = await lstatOptional(resolved);
            if (curTargetSt?.isSymbolicLink()) {
              throw new BoxdError(403, 'path_forbidden', 'Refusing to overwrite symlink');
            }
            if (curTargetSt && !curTargetSt.isFile()) {
              throw nonRegularFileError(curTargetSt, params.path);
            }
          }
          throwIfFsAborted(signal);
          await fs.promises.rename(stagingPath, resolved);
          staged = false;
          const st = await fs.promises.stat(resolved);
          return {
            path: params.path,
            offset: safeOffset,
            written: buf.length,
            size: st.size,
            sha256: chunkSha,
            fileSha256: actual,
          };
        } finally {
          if (staged) {
            await fs.promises.rm(stagingPath, { force: true }).catch(() => {});
          }
        }
      }

      throwIfFsAborted(signal);
      const preSt = await lstatOptional(resolved);
      if (preSt?.isSymbolicLink()) {
        throw new BoxdError(403, 'path_forbidden', 'Refusing to write through symlink');
      }
      if (preSt && !preSt.isFile()) {
        throw nonRegularFileError(preSt, params.path);
      }
      const handle = await openNoFollow(resolved, fs.constants.O_RDWR | fs.constants.O_CREAT);
      let finalSize = 0;
      try {
        throwIfFsAborted(signal);
        await revalidateOpenedWriteTarget(paths, resolved, params.path, handle, params.workspaceOnly, preSt);
        throwIfFsAborted(signal);
        if (params.truncate) {
          await handle.truncate(safeOffset);
        }
        await writeAll(handle, buf, safeOffset, 'Incomplete workspace write', signal);
        throwIfFsAborted(signal);
        if (params.final) {
          await handle.truncate(safeOffset + buf.length);
        }
        finalSize = (await handle.stat()).size;
      } finally {
        await handle.close().catch(() => {});
      }
      return {
        path: params.path,
        offset: safeOffset,
        written: buf.length,
        size: finalSize,
        sha256: chunkSha,
      };
    }, signal);
  }, `writeFileChunk:${params.path}`, timeoutMs);
}

export async function mkdir(
  paths: FilePaths,
  dirPath: string,
  parents: boolean,
  timeoutMs?: number,
): Promise<{ ok: boolean }> {
  return withFsTimeout(async (signal) => {
    const resolved = await resolvePath(paths, dirPath);
    throwIfFsAborted(signal);
    return withPathMutationLock(`fs:${resolved}`, async () => {
      throwIfFsAborted(signal);
      await fs.promises.mkdir(resolved, { recursive: parents });
      return { ok: true };
    }, signal);
  }, `mkdir:${dirPath}`, timeoutMs);
}

async function unlinkSymlink(symlinkPath: string): Promise<void> {
  if (process.platform === 'win32') {
    await fs.promises.rm(symlinkPath, { recursive: false, force: false });
  } else {
    await fs.promises.unlink(symlinkPath);
  }
}

export async function removeFile(
  paths: FilePaths,
  allowedRoots: readonly string[],
  filePath: string,
  recursive: boolean,
  workspaceOnly: boolean,
  blockedPaths: readonly string[] = [],
  timeoutMs?: number,
): Promise<{ ok: boolean }> {
  return withFsTimeout(async (signal) => {
    if (!workspaceOnly) {
      const trimmed = filePath.trim();
      const clean = trimmed.replace(/[\\/]+$/, '') || trimmed;
      const base = path.basename(clean);
      const parent = path.dirname(clean);
      if (base && base !== '.' && base !== '..' && parent !== clean && !/^[A-Za-z]:$/.test(clean)) {
        let resolvedParent: string | null = null;
        try {
          resolvedParent = await resolvePath(paths, parent);
        } catch (err) {
          if (err instanceof BoxdError && err.status === 403 && /protected/i.test(err.message)) {
            throw err;
          }
          // Parent may be an un-allowed ancestor of an allowed root alias; fall through to resolvePath(filePath).
        }
        throwIfFsAborted(signal);
        if (resolvedParent !== null) {
          const candidate = path.join(resolvedParent, base);
          assertNotProtectedHostPath(candidate, blockedPaths);
          if (allowedRoots.some((r) => path.resolve(r) === path.resolve(candidate))) {
            throw new BoxdError(403, 'path_forbidden', 'Cannot remove allowed root directory itself');
          }
          const lst = await lstatOptional(candidate);
          throwIfFsAborted(signal);
          if (lst?.isSymbolicLink()) {
            return withPathMutationLock(`fs:${candidate}`, async () => {
              throwIfFsAborted(signal);
              const curSt = await lstatOptional(candidate);
              if (!curSt) {
                throw new BoxdError(404, 'not_found', `Path not found: ${filePath}`);
              }
              if (curSt.isSymbolicLink()) {
                throwIfFsAborted(signal);
                await unlinkSymlink(candidate);
                return { ok: true };
              }
              throwIfFsAborted(signal);
              await fs.promises.rm(candidate, { recursive, force: false });
              return { ok: true };
            }, signal);
          }
        }
      }
    }

    const resolved = workspaceOnly
      ? await resolveWorkspaceFile(paths, filePath)
      : await resolvePath(paths, filePath);
    throwIfFsAborted(signal);
    if (allowedRoots.some((r) => path.resolve(r) === path.resolve(resolved))) {
      throw new BoxdError(403, 'path_forbidden', 'Cannot remove allowed root directory itself');
    }
    return withPathMutationLock(`fs:${resolved}`, async () => {
      throwIfFsAborted(signal);
      const st = await lstatOptional(resolved);
      if (!st) {
        throw new BoxdError(404, 'not_found', `Path not found: ${filePath}`);
      }
      if (st.isSymbolicLink()) {
        throwIfFsAborted(signal);
        await unlinkSymlink(resolved);
        return { ok: true };
      }
      throwIfFsAborted(signal);
      await fs.promises.rm(resolved, { recursive, force: false });
      return { ok: true };
    }, signal);
  }, `removeFile:${filePath}`, timeoutMs);
}
