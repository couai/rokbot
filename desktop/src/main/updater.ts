import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { constants as fsConstants, createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const execFileAsync = promisify(execFile);
import { sanitizeReleaseNotesByLocale } from '@rokbot/protocol';
import type {
  DesktopPlatform,
  DesktopUpdateInfo,
  DesktopUpdateKind,
  DesktopUpdatePreferences,
  DesktopUpdateStatus,
  DesktopUpdateTrack,
} from '../shared/desktop-bridge.js';
import type { HostBridge } from './host-bridge.js';

export const DEFAULT_CF_UPDATES_BASE = 'https://updates.rokbot.cosfoc.com';

export interface UpdateDeltaEntry {
  format?: string;
  fromVersion?: string;
  fromSha256?: string;
  baseSha256?: string;
  sha256: string;
  size: number;
  url: string;
}

export interface UpdateAsarBundle {
  electronVersion?: string;
  sha256: string;
  size?: number;
  gzUrl?: string;
  gzSha256?: string;
  gzSize?: number;
  deltas?: UpdateDeltaEntry[];
}

export interface UpdateBundleDeltaEntry {
  format?: string;
  fromVersion?: string;
  baseFingerprint: string;
  targetFingerprint: string;
  url: string;
  sha256: string;
  size: number;
}

export interface UpdateLinuxArchVariant {
  appImageUrl?: string;
  appImageSha256?: string;
  appImageSize?: number;
  debUrl?: string;
  debSha256?: string;
  debSize?: number;
  latestAppImageUrl?: string;
  latestDebUrl?: string;
}

export interface UpdateManifest {
  ok?: boolean;
  disabled?: boolean;
  version?: string;
  versionName?: string;
  notes?: string;
  releaseNotes?: string;
  releaseNotesZh?: string;
  releaseNotesEn?: string;
  releaseNotesByLocale?: Record<string, string>;
  url?: string;
  downloadUrl?: string;
  dmgUrl?: string;
  zipUrl?: string;
  exeUrl?: string;
  installerUrl?: string;
  portableUrl?: string;
  appImageUrl?: string;
  appImageSha256?: string;
  appImageSize?: number;
  debUrl?: string;
  debSha256?: string;
  debSize?: number;
  latestAppImageUrl?: string;
  latestDebUrl?: string;
  arm64?: UpdateLinuxArchVariant;
  sha256?: string;
  size?: number;
  notarized?: boolean;
  teamId?: string;
  pubDate?: string;
  track?: DesktopUpdateTrack;
  deltas?: UpdateDeltaEntry[];
  bundleDeltas?: UpdateBundleDeltaEntry[];
  asar?: UpdateAsarBundle;
}

const RBDELTA_MAGIC = Buffer.from('RBDELTA1', 'ascii');
const GBDELTA_MAGIC = Buffer.from('GBDELTA1', 'ascii');
const RBBUNDLE_MAGIC = Buffer.from('RBBUNDLE1', 'ascii');
const STREAM_BUF_SIZE = 64 * 1024;
const MAX_RBBUNDLE_HEADER_LEN = 32 * 1024 * 1024;

export const PENDING_UPDATE_TOAST_FILENAME = 'pending-update-toast.json';
export const PENDING_UPDATE_TOAST_MAX_AGE_MS = 10 * 60 * 1000;

export interface PendingUpdateToastPayload {
  fromVersion?: string;
  toVersion: string;
  updatedAtMs: number;
}

/** Persists pending-update-toast.json in userData right before relaunching into an update. */
export async function writePendingUpdateToast(
  userDataDir: string,
  payload: { fromVersion?: string; toVersion: string; updatedAtMs?: number },
): Promise<void> {
  const filePath = path.join(userDataDir, PENDING_UPDATE_TOAST_FILENAME);
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const data: PendingUpdateToastPayload = {
    ...(payload.fromVersion ? { fromVersion: payload.fromVersion } : {}),
    toVersion: payload.toVersion,
    updatedAtMs: payload.updatedAtMs ?? Date.now(),
  };
  await fs.mkdir(userDataDir, { recursive: true });
  await fs.writeFile(tmpPath, JSON.stringify(data), 'utf8');
  await fs.rename(tmpPath, filePath);
}

/**
 * Atomically reads and unlinks pending-update-toast.json ONCE on startup.
 * Valid only when age < 10 min and (toVersion === currentVersion || toVersion !== fromVersion).
 */
export async function consumePendingUpdateToast(
  userDataDir: string,
  currentVersion: string,
  nowMs: number = Date.now(),
): Promise<{ fromVersion?: string; toVersion: string } | null> {
  const filePath = path.join(userDataDir, PENDING_UPDATE_TOAST_FILENAME);
  const claimedPath = `${filePath}.consuming-${process.pid}-${nowMs}`;
  try {
    await fs.rename(filePath, claimedPath);
  } catch {
    return null;
  }
  try {
    const raw = await fs.readFile(claimedPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PendingUpdateToastPayload>;
    if (!parsed || typeof parsed !== 'object') return null;
    const toVersion = typeof parsed.toVersion === 'string' ? parsed.toVersion.trim() : '';
    const fromVersion = typeof parsed.fromVersion === 'string' ? parsed.fromVersion.trim() : undefined;
    const updatedAtMs = typeof parsed.updatedAtMs === 'number' ? parsed.updatedAtMs : NaN;
    if (!toVersion || !Number.isFinite(updatedAtMs)) return null;
    const ageMs = nowMs - updatedAtMs;
    if (ageMs < 0 || ageMs >= PENDING_UPDATE_TOAST_MAX_AGE_MS) return null;
    const versionMatches = toVersion === currentVersion;
    const versionChanged = Boolean(fromVersion && toVersion !== fromVersion);
    if (!versionMatches && !versionChanged) return null;
    return {
      ...(fromVersion ? { fromVersion } : {}),
      toVersion,
    };
  } catch {
    return null;
  } finally {
    await fs.unlink(claimedPath).catch(() => undefined);
  }
}

/** Resolves the enclosing macOS `.app` bundle path from an executable path (e.g. .../RokBot.app/Contents/MacOS/RokBot). */
export function resolveMacInstalledAppPath(execPath?: string): string | undefined {
  if (!execPath) return undefined;
  const resolved = path.resolve(execPath, '../../..');
  return resolved.endsWith('.app') ? resolved : undefined;
}

/** Computes sha256(Contents/_CodeSignature/CodeResources + "\0" + Contents/Info.plist) for a macOS .app bundle. */
export async function computeBundleFingerprint(appDir: string): Promise<string> {
  const codeResBuf = await fs.readFile(path.join(appDir, 'Contents', '_CodeSignature', 'CodeResources'));
  const infoPlistBuf = await fs.readFile(path.join(appDir, 'Contents', 'Info.plist'));
  return crypto
    .createHash('sha256')
    .update(codeResBuf)
    .update(Buffer.from([0x00]))
    .update(infoPlistBuf)
    .digest('hex');
}

export interface RbBundleOp {
  op: 'delete' | 'symlink' | 'replace' | 'delta';
  path: string;
  mode?: number;
  target?: string;
  offset?: number;
  length?: number;
  sha256?: string;
  baseSha256?: string;
}

export interface RbBundleManifest {
  format: 'RBBUNDLE1';
  fromVersion?: string;
  toVersion?: string;
  baseFingerprint: string;
  targetFingerprint: string;
  ops: RbBundleOp[];
}

class BufferedFdReader {
  private readonly fd: fs.FileHandle;
  private readonly endOffset: number;
  private filePos: number;
  private readonly buf: Buffer;
  private bufPos = 0;
  private bufLen = 0;

  constructor(fd: fs.FileHandle, startOffset: number, endOffset: number, bufSize: number = STREAM_BUF_SIZE) {
    this.fd = fd;
    this.filePos = startOffset;
    this.endOffset = endOffset;
    this.buf = Buffer.allocUnsafe(bufSize);
  }

  private async refill(): Promise<number> {
    if (this.filePos >= this.endOffset) return 0;
    const toRead = Math.min(this.buf.length, this.endOffset - this.filePos);
    const { bytesRead } = await this.fd.read(this.buf, 0, toRead, this.filePos);
    this.filePos += bytesRead;
    this.bufPos = 0;
    this.bufLen = bytesRead;
    return bytesRead;
  }

  async readExact(len: number): Promise<Buffer> {
    const out = Buffer.allocUnsafe(len);
    let written = 0;
    while (written < len) {
      if (this.bufPos >= this.bufLen) {
        const n = await this.refill();
        if (n === 0) throw new Error('Unexpected EOF reading delta stream');
      }
      const avail = this.bufLen - this.bufPos;
      const take = Math.min(avail, len - written);
      this.buf.copy(out, written, this.bufPos, this.bufPos + take);
      this.bufPos += take;
      written += take;
    }
    return out;
  }

  async readByte(): Promise<number> {
    if (this.bufPos >= this.bufLen) {
      const n = await this.refill();
      if (n === 0) return -1;
    }
    return this.buf[this.bufPos++]!;
  }

  async pipeTo(len: number, onChunk: (chunk: Buffer) => Promise<void>): Promise<void> {
    let remaining = len;
    while (remaining > 0) {
      if (this.bufPos >= this.bufLen) {
        const n = await this.refill();
        if (n === 0) throw new Error('Unexpected EOF reading delta payload');
      }
      const avail = this.bufLen - this.bufPos;
      const take = Math.min(avail, remaining);
      await onChunk(this.buf.subarray(this.bufPos, this.bufPos + take));
      this.bufPos += take;
      remaining -= take;
    }
  }
}

async function writeAll(fd: fs.FileHandle, buf: Buffer): Promise<void> {
  let written = 0;
  while (written < buf.length) {
    const res = await fd.write(buf, written, buf.length - written, null);
    if (res.bytesWritten <= 0) throw new Error('Short write to output file');
    written += res.bytesWritten;
  }
}

/**
 * Streaming 64 KB FD-based RBDELTA1 applier for raw uncompressed RBDELTA1 blobs
 * (e.g. embedded inside RBBUNDLE1). Keeps peak RAM < 2 MB even on 200+ MB binaries.
 */
export async function applyRbDeltaFile(options: {
  basePath: string;
  deltaPath: string;
  outPath: string;
  deltaOffset?: number;
  deltaLength?: number;
  expectedSha256?: string;
}): Promise<{ sha256: string; bytesWritten: number }> {
  const baseStat = await fs.stat(options.basePath);
  const deltaStat = await fs.stat(options.deltaPath);
  const startOff = options.deltaOffset ?? 0;
  const endOff =
    options.deltaLength !== undefined ? startOff + options.deltaLength : deltaStat.size;
  if (startOff < 0 || endOff > deltaStat.size || endOff - startOff < 45) {
    throw new Error('Delta slice out of bounds or truncated');
  }

  const baseFd = await fs.open(options.basePath, 'r');
  const deltaFd = await fs.open(options.deltaPath, 'r');
  const outFd = await fs.open(options.outPath, 'w');
  const hash = crypto.createHash('sha256');
  const ioBuf = Buffer.allocUnsafe(STREAM_BUF_SIZE);
  let outPos = 0;

  try {
    const reader = new BufferedFdReader(deltaFd, startOff, endOff, STREAM_BUF_SIZE);
    const header = await reader.readExact(44);
    const magic = header.subarray(0, 8);
    if (!magic.equals(RBDELTA_MAGIC) && !magic.equals(GBDELTA_MAGIC)) {
      throw new Error('Invalid RBDELTA1 magic header');
    }
    const baseSize = Number(header.readBigUInt64BE(8));
    const targetSize = Number(header.readBigUInt64BE(16));
    if (baseSize !== baseStat.size) {
      throw new Error(`Delta base size mismatch: expected ${baseSize}, got ${baseStat.size}`);
    }
    if (targetSize < 0 || targetSize > 1024 * 1024 * 1024) {
      throw new Error(`Invalid delta target size: ${targetSize}`);
    }

    let sawEof = false;
    while (true) {
      const op = await reader.readByte();
      if (op < 0) break;
      if (op === 0x00) {
        sawEof = true;
        break;
      }
      if (op === 0x01) {
        const args = await reader.readExact(12);
        const baseOff = Number(args.readBigUInt64BE(0));
        const len = args.readUInt32BE(8);
        if (baseOff < 0 || baseOff + len > baseStat.size || outPos + len > targetSize) {
          throw new Error('OP_COPY bounds violation');
        }
        let rem = len;
        let curBase = baseOff;
        while (rem > 0) {
          const toRead = Math.min(ioBuf.length, rem);
          const { bytesRead } = await baseFd.read(ioBuf, 0, toRead, curBase);
          if (bytesRead <= 0) throw new Error('Unexpected EOF reading base file');
          const slice = ioBuf.subarray(0, bytesRead);
          hash.update(slice);
          await writeAll(outFd, slice);
          curBase += bytesRead;
          outPos += bytesRead;
          rem -= bytesRead;
        }
      } else if (op === 0x02) {
        const lenBuf = await reader.readExact(4);
        const len = lenBuf.readUInt32BE(0);
        if (outPos + len > targetSize) {
          throw new Error('OP_INSERT bounds violation');
        }
        await reader.pipeTo(len, async (chunk) => {
          hash.update(chunk);
          await writeAll(outFd, chunk);
          outPos += chunk.length;
        });
      } else {
        throw new Error(`Unknown delta opcode: 0x${op.toString(16)}`);
      }
    }

    if (!sawEof || outPos !== targetSize) {
      throw new Error('Incomplete RBDELTA1 reconstruction');
    }
    const sha256 = hash.digest('hex');
    if (options.expectedSha256 && sha256 !== options.expectedSha256.toLowerCase()) {
      throw new Error(`Delta output SHA-256 mismatch: expected ${options.expectedSha256}, got ${sha256}`);
    }
    return { sha256, bytesWritten: outPos };
  } finally {
    await baseFd.close().catch(() => undefined);
    await deltaFd.close().catch(() => undefined);
    await outFd.close().catch(() => undefined);
  }
}

function assertSafeRelativeBundlePath(relPath: string): string {
  if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath)) {
    throw new Error(`Unsafe bundle path: ${relPath}`);
  }
  const norm = path.posix.normalize(relPath.replace(/\\/g, '/'));
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || path.posix.isAbsolute(norm)) {
    throw new Error(`Escaping bundle path: ${relPath}`);
  }
  return norm;
}

function isStaplerOfflineError(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('could not reach') ||
    lower.includes('offline') ||
    lower.includes('not connected to the internet') ||
    lower.includes('network') ||
    lower.includes('nsurlerror') ||
    lower.includes('-1009') ||
    lower.includes('timed out') ||
    lower.includes('server could not be found') ||
    lower.includes('failed to download')
  );
}

async function cloneAppBundle(srcAppPath: string, dstAppPath: string): Promise<void> {
  await fs.rm(dstAppPath, { recursive: true, force: true });
  await fs.mkdir(path.dirname(dstAppPath), { recursive: true });
  if (process.platform === 'darwin') {
    try {
      await execFileAsync('cp', ['-cR', srcAppPath, dstAppPath], { maxBuffer: 8 * 1024 * 1024 });
      return;
    } catch {
      await fs.rm(dstAppPath, { recursive: true, force: true });
    }
  }
  await fs.cp(srcAppPath, dstAppPath, { recursive: true, verbatimSymlinks: true });
}

async function streamSliceToFile(
  srcPath: string,
  offset: number,
  length: number,
  outPath: string,
  expectedSha256?: string,
): Promise<string> {
  const srcFd = await fs.open(srcPath, 'r');
  const outFd = await fs.open(outPath, 'w');
  const hash = crypto.createHash('sha256');
  const ioBuf = Buffer.allocUnsafe(STREAM_BUF_SIZE);
  try {
    let rem = length;
    let cur = offset;
    while (rem > 0) {
      const toRead = Math.min(ioBuf.length, rem);
      const { bytesRead } = await srcFd.read(ioBuf, 0, toRead, cur);
      if (bytesRead <= 0) throw new Error('Unexpected EOF reading RBBUNDLE1 payload');
      const slice = ioBuf.subarray(0, bytesRead);
      hash.update(slice);
      await writeAll(outFd, slice);
      cur += bytesRead;
      rem -= bytesRead;
    }
    const sha256 = hash.digest('hex');
    if (expectedSha256 && sha256 !== expectedSha256.toLowerCase()) {
      throw new Error(`Replaced file SHA-256 mismatch: expected ${expectedSha256}, got ${sha256}`);
    }
    return sha256;
  } finally {
    await srcFd.close().catch(() => undefined);
    await outFd.close().catch(() => undefined);
  }
}

/**
 * Applies a gzipped `RBBUNDLE1` patch onto a cloned copy of `installedAppPath` at `stagedAppPath`.
 * Strictly verifies targetFingerprint and (on darwin) codesign --verify --deep --strict.
 */
export async function applyRbBundlePatch(
  installedAppPath: string,
  patchGzPath: string,
  stagedAppPath: string,
  options?: { verifySignature?: boolean; notarized?: boolean },
): Promise<{ targetFingerprint: string; manifest: RbBundleManifest }> {
  const rawPatchPath = `${stagedAppPath}.raw-${process.pid}-${Date.now()}.rbbundle`;
  let patchCreated = false;
  try {
    await fs.mkdir(path.dirname(stagedAppPath), { recursive: true });
    await pipeline(
      createReadStream(patchGzPath),
      zlib.createGunzip(),
      createWriteStream(rawPatchPath),
    );
    patchCreated = true;

    const rawStat = await fs.stat(rawPatchPath);
    if (rawStat.size < RBBUNDLE_MAGIC.length + 4) {
      throw new Error('RBBUNDLE1 stream truncated');
    }

    const patchFd = await fs.open(rawPatchPath, 'r');
    let manifest: RbBundleManifest;
    let payloadBaseOffset = 0;
    try {
      const prefix = Buffer.allocUnsafe(RBBUNDLE_MAGIC.length + 4);
      const { bytesRead: pRead } = await patchFd.read(prefix, 0, prefix.length, 0);
      if (pRead !== prefix.length || !prefix.subarray(0, RBBUNDLE_MAGIC.length).equals(RBBUNDLE_MAGIC)) {
        throw new Error('Invalid RBBUNDLE1 magic header');
      }
      const headerLen = prefix.readUInt32BE(RBBUNDLE_MAGIC.length);
      if (headerLen <= 0 || headerLen > MAX_RBBUNDLE_HEADER_LEN || RBBUNDLE_MAGIC.length + 4 + headerLen > rawStat.size) {
        throw new Error(`Invalid RBBUNDLE1 header length: ${headerLen}`);
      }
      const headerBuf = Buffer.allocUnsafe(headerLen);
      const { bytesRead: hRead } = await patchFd.read(headerBuf, 0, headerLen, prefix.length);
      if (hRead !== headerLen) throw new Error('Truncated RBBUNDLE1 manifest');
      manifest = JSON.parse(headerBuf.toString('utf8')) as RbBundleManifest;
      payloadBaseOffset = prefix.length + headerLen;
    } finally {
      await patchFd.close().catch(() => undefined);
    }

    if (!manifest || manifest.format !== 'RBBUNDLE1' || !Array.isArray(manifest.ops)) {
      throw new Error('Malformed RBBUNDLE1 manifest');
    }

    const baseFp = await computeBundleFingerprint(installedAppPath);
    if (manifest.baseFingerprint && baseFp !== manifest.baseFingerprint.toLowerCase()) {
      throw new Error(
        `Bundle base fingerprint mismatch: expected ${manifest.baseFingerprint}, got ${baseFp}`,
      );
    }

    await cloneAppBundle(installedAppPath, stagedAppPath);

    for (const op of manifest.ops) {
      const safeRel = assertSafeRelativeBundlePath(op.path);
      const destPath = path.join(stagedAppPath, ...safeRel.split('/'));
      const baseFilePath = path.join(installedAppPath, ...safeRel.split('/'));

      if (op.op === 'delete') {
        await fs.rm(destPath, { recursive: true, force: true });
      } else if (op.op === 'symlink') {
        if (typeof op.target !== 'string' || !op.target || op.target.includes('\0') || path.isAbsolute(op.target)) {
          throw new Error(`Invalid symlink target for ${safeRel}`);
        }
        const resolvedTarget = path.resolve(path.dirname(destPath), op.target);
        const relCheck = path.relative(stagedAppPath, resolvedTarget);
        if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          throw new Error(`Symlink escapes bundle root: ${safeRel} -> ${op.target}`);
        }
        await fs.mkdir(path.dirname(destPath), { recursive: true });
        await fs.rm(destPath, { recursive: true, force: true });
        await fs.symlink(op.target, destPath);
      } else if (op.op === 'replace') {
        const offset = op.offset ?? 0;
        const length = op.length ?? 0;
        if (offset < 0 || length < 0 || payloadBaseOffset + offset + length > rawStat.size) {
          throw new Error(`Replace payload bounds violation for ${safeRel}`);
        }
        await fs.mkdir(path.dirname(destPath), { recursive: true });
        const tmpFile = `${destPath}.rbpatch-tmp`;
        await streamSliceToFile(rawPatchPath, payloadBaseOffset + offset, length, tmpFile, op.sha256);
        if (typeof op.mode === 'number') {
          await fs.chmod(tmpFile, op.mode & 0o7777);
        }
        await fs.rm(destPath, { recursive: true, force: true });
        await fs.rename(tmpFile, destPath);
      } else if (op.op === 'delta') {
        const offset = op.offset ?? 0;
        const length = op.length ?? 0;
        if (offset < 0 || length < 0 || payloadBaseOffset + offset + length > rawStat.size) {
          throw new Error(`Delta payload bounds violation for ${safeRel}`);
        }
        await fs.mkdir(path.dirname(destPath), { recursive: true });
        const tmpFile = `${destPath}.rbpatch-tmp`;
        await applyRbDeltaFile({
          basePath: baseFilePath,
          deltaPath: rawPatchPath,
          outPath: tmpFile,
          deltaOffset: payloadBaseOffset + offset,
          deltaLength: length,
          expectedSha256: op.sha256,
        });
        if (typeof op.mode === 'number') {
          await fs.chmod(tmpFile, op.mode & 0o7777);
        }
        await fs.rm(destPath, { recursive: true, force: true });
        await fs.rename(tmpFile, destPath);
      } else {
        throw new Error(`Unknown RBBUNDLE1 op: ${String((op as { op?: unknown }).op)}`);
      }
    }

    const stagedFp = await computeBundleFingerprint(stagedAppPath);
    if (manifest.targetFingerprint && stagedFp !== manifest.targetFingerprint.toLowerCase()) {
      throw new Error(
        `Bundle target fingerprint mismatch: expected ${manifest.targetFingerprint}, got ${stagedFp}`,
      );
    }

    const shouldVerifySig = options?.verifySignature !== false && process.platform === 'darwin';
    if (shouldVerifySig) {
      await execFileAsync('codesign', ['--verify', '--deep', '--strict', stagedAppPath], {
        maxBuffer: 8 * 1024 * 1024,
      });
      try {
        await execFileAsync('xcrun', ['stapler', 'validate', stagedAppPath], {
          maxBuffer: 8 * 1024 * 1024,
        });
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        const combined = `${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`;
        if (!isStaplerOfflineError(combined)) {
          throw err;
        }
      }
    }

    return { targetFingerprint: stagedFp, manifest };
  } catch (err) {
    await fs.rm(stagedAppPath, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  } finally {
    if (patchCreated) {
      await fs.unlink(rawPatchPath).catch(() => undefined);
    }
  }
}

/** Pure-Node RBDELTA1 patch applier matching publish-cf-release.mjs & Android DeltaPatcher.java. */
export function applyRbDeltaBuffer(baseBuf: Buffer, deltaGzipBuf: Buffer): Buffer {
  const raw = zlib.gunzipSync(deltaGzipBuf);
  if (raw.length < 45) throw new Error('Delta stream truncated');
  const magic = raw.subarray(0, 8);
  if (!magic.equals(RBDELTA_MAGIC) && !magic.equals(GBDELTA_MAGIC)) {
    throw new Error('Invalid RBDELTA1 magic header');
  }
  const baseSize = Number(raw.readBigUInt64BE(8));
  const targetSize = Number(raw.readBigUInt64BE(16));
  if (baseSize !== baseBuf.length) {
    throw new Error(`Delta base size mismatch: expected ${baseSize}, got ${baseBuf.length}`);
  }
  if (targetSize < 0 || targetSize > 512 * 1024 * 1024) {
    throw new Error(`Invalid delta target size: ${targetSize}`);
  }
  const out = Buffer.allocUnsafe(targetSize);
  let inPos = 44;
  let outPos = 0;
  let sawEof = false;
  while (inPos < raw.length) {
    const op = raw[inPos++];
    if (op === 0x00) {
      sawEof = true;
      break;
    }
    if (op === 0x01) {
      if (inPos + 12 > raw.length) throw new Error('Truncated OP_COPY');
      const baseOff = Number(raw.readBigUInt64BE(inPos));
      inPos += 8;
      const len = raw.readUInt32BE(inPos);
      inPos += 4;
      if (baseOff < 0 || baseOff + len > baseBuf.length || outPos + len > targetSize) {
        throw new Error('OP_COPY bounds violation');
      }
      baseBuf.copy(out, outPos, baseOff, baseOff + len);
      outPos += len;
    } else if (op === 0x02) {
      if (inPos + 4 > raw.length) throw new Error('Truncated OP_INSERT header');
      const len = raw.readUInt32BE(inPos);
      inPos += 4;
      if (inPos + len > raw.length || outPos + len > targetSize) {
        throw new Error('OP_INSERT bounds violation');
      }
      raw.copy(out, outPos, inPos, inPos + len);
      inPos += len;
      outPos += len;
    } else {
      throw new Error(`Unknown delta opcode: 0x${(op ?? 0).toString(16)}`);
    }
  }
  if (!sawEof || outPos !== targetSize) {
    throw new Error('Incomplete RBDELTA1 reconstruction');
  }
  return out;
}

export interface StageProgressPayload {
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  usedDelta: boolean;
  updateKind: DesktopUpdateKind;
  phase: 'downloading' | 'verifying';
}

async function downloadToBufferWithProgress(
  url: string,
  fetchImpl: typeof fetch,
  expectedTotalBytes: number,
  onByteProgress?: (downloadedBytes: number, totalBytes: number, percent: number) => void,
): Promise<Buffer> {
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading update`);
  const hdrLen = Number(res.headers?.get?.('content-length') ?? 0);
  const totalBytes = Number.isFinite(hdrLen) && hdrLen > 0 ? hdrLen : expectedTotalBytes;

  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    const finalTotal = totalBytes > 0 ? totalBytes : buf.length;
    onByteProgress?.(buf.length, finalTotal, 100);
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let downloaded = 0;
  let lastEmitAt = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      chunks.push(chunk);
      downloaded += chunk.length;
      const now = Date.now();
      if (now - lastEmitAt >= 100) {
        lastEmitAt = now;
        const pct = totalBytes > 0 ? Math.min(99, Math.round((downloaded / totalBytes) * 100)) : 0;
        onByteProgress?.(downloaded, totalBytes, pct);
      }
    }
  }
  const full = Buffer.concat(chunks, downloaded);
  onByteProgress?.(full.length, totalBytes > 0 ? totalBytes : full.length, 100);
  return full;
}

export interface LinuxUpdateArtifact {
  mode: 'appimage' | 'deb';
  url: string;
  sha256?: string;
  size: number;
}

function isAppImageUrl(u?: string): boolean {
  if (!u || typeof u !== 'string') return false;
  try {
    return new URL(u).pathname.toLowerCase().endsWith('.appimage');
  } catch {
    return u.toLowerCase().split('?')[0]!.endsWith('.appimage');
  }
}

/**
 * Resolves the appropriate Linux artifact (AppImage vs .deb, x64 vs arm64) from a Linux update manifest.
 */
export function resolveLinuxUpdateArtifact(
  manifest: UpdateManifest,
  opts: { arch?: string; appImagePath?: string; hasDpkg?: boolean } = {},
): LinuxUpdateArtifact | null {
  const arch = (opts.arch ?? process.arch).trim().toLowerCase();
  const isArm64 = arch === 'arm64';
  const manifestArch =
    typeof (manifest as { arch?: unknown }).arch === 'string'
      ? (manifest as { arch: string }).arch.trim().toLowerCase()
      : '';

  let variant: UpdateLinuxArchVariant | UpdateManifest;
  if (isArm64) {
    if (!manifest.arm64) return null;
    variant = manifest.arm64;
  } else if (arch === 'x64') {
    if (manifestArch && manifestArch !== 'x64') return null;
    variant = manifest;
  } else {
    if (manifestArch !== arch) return null;
    variant = manifest;
  }

  const fallbackAppImageUrl = !isArm64
    ? isAppImageUrl(manifest.downloadUrl)
      ? manifest.downloadUrl
      : isAppImageUrl(manifest.url)
        ? manifest.url
        : undefined
    : undefined;
  const appImageUrl = variant.appImageUrl ?? fallbackAppImageUrl;
  const appImageSha256 =
    variant.appImageSha256 ?? (!variant.appImageUrl && fallbackAppImageUrl ? manifest.sha256 : undefined);
  const appImageSize =
    variant.appImageSize ?? (!variant.appImageUrl && fallbackAppImageUrl ? manifest.size : undefined) ?? 0;

  if (opts.appImagePath && opts.appImagePath.trim()) {
    return appImageUrl
      ? { mode: 'appimage', url: appImageUrl, sha256: appImageSha256, size: appImageSize }
      : null;
  }

  if (opts.hasDpkg && variant.debUrl) {
    return {
      mode: 'deb',
      url: variant.debUrl,
      sha256: variant.debSha256,
      size: variant.debSize ?? 0,
    };
  }

  if (appImageUrl) {
    return { mode: 'appimage', url: appImageUrl, sha256: appImageSha256, size: appImageSize };
  }

  if (variant.debUrl) {
    return {
      mode: 'deb',
      url: variant.debUrl,
      sha256: variant.debSha256,
      size: variant.debSize ?? 0,
    };
  }

  return null;
}

async function detectLinuxHasDpkg(): Promise<boolean> {
  for (const bin of ['/usr/bin/dpkg', '/bin/dpkg']) {
    try {
      await fs.access(bin, fsConstants.X_OK);
      return true;
    } catch {
      // try next
    }
  }
  return false;
}

export type LinuxDebElevation = 'direct' | 'sudo' | 'pkexec';

async function resolveLinuxDebElevation(): Promise<LinuxDebElevation | null> {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return 'direct';
  }
  try {
    await execFileAsync('sudo', ['-n', 'true'], { timeout: 3000 });
    return 'sudo';
  } catch {
    // passwordless sudo not available
  }
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
    for (const bin of ['/usr/bin/pkexec', '/bin/pkexec']) {
      try {
        await fs.access(bin, fsConstants.X_OK);
        return 'pkexec';
      } catch {
        // try next
      }
    }
  }
  return null;
}

/**
 * Extracts safe user-facing CLI flags from `process.argv` to preserve across Linux relaunch
 * (e.g. `--password-store=gnome-libsecret`, `--ozone-platform=...`), filtering out internal
 * Electron/Chromium subprocess flags and positional file paths.
 */
export function extractLinuxRelaunchArgs(argv: readonly string[]): string[] {
  const allowedPrefixes = [
    '--password-store=',
    '--ozone-platform=',
    '--ozone-platform-hint=',
    '--enable-features=',
    '--disable-features=',
    '--lang=',
    '--proxy-server=',
  ];
  const allowedExact = new Set([
    '--no-sandbox',
    '--disable-gpu',
    '--disable-gpu-sandbox',
    '--disable-gpu-compositing',
    '--use-gl=swiftshader',
  ]);
  const out: string[] = [];
  for (const arg of argv.slice(1)) {
    if (allowedExact.has(arg) || allowedPrefixes.some((p) => arg.startsWith(p))) {
      out.push(arg);
    }
  }
  return out;
}

function resolveZipStagePath(outPath: string, platform?: DesktopPlatform): string {
  if (platform !== 'win32') return outPath;
  if (outPath.toLowerCase().endsWith('.zip')) return outPath;
  const parsed = path.parse(outPath);
  return path.join(parsed.dir, `${parsed.name}.zip`);
}

/**
 * Stages a desktop update package strictly in-app using:
 * 0) macOS `bundle-delta` (RBBUNDLE1 against installed RokBot.app bundle)
 * 1) Windows `asar-delta` (RBDELTA1 against installed resources/app.asar)
 * 2) Windows `asar-full` (gzipped resources/app.asar)
 * 3) Linux `appimage-delta` / `appimage-full` / `deb-full`
 * 4) ZIP `zip-delta` (RBDELTA1 against cached baseline ZIP)
 * 5) Full ZIP `zip-full` (signed macOS .zip or full Windows .zip)
 */
export async function stageDesktopUpdatePackage(options: {
  manifest: UpdateManifest;
  baselinePath?: string;
  outPath: string;
  platform?: DesktopPlatform;
  arch?: string;
  appImagePath?: string;
  hasDpkg?: boolean;
  currentElectronVersion?: string;
  installedAsarPath?: string;
  installedAppPath?: string;
  targetAppPath?: string;
  verifyBundleSignature?: boolean;
  fetchImpl?: typeof fetch;
  onProgress?: (p: StageProgressPayload) => void;
}): Promise<{
  usedDelta: boolean;
  updateKind: DesktopUpdateKind;
  downloadBytes: number;
  sha256: string;
  outPath: string;
}> {
  const f = options.fetchImpl ?? globalThis.fetch;
  const emit = (
    phase: 'downloading' | 'verifying',
    downloadedBytes: number,
    totalBytes: number,
    percent: number,
    usedDelta: boolean,
    updateKind: DesktopUpdateKind,
  ) => {
    options.onProgress?.({ downloadedBytes, totalBytes, percent, usedDelta, updateKind, phase });
  };

  // 0) macOS RBBUNDLE1 bundle-delta (patches directly from installed RokBot.app, ~1 MB)
  if (
    options.platform === 'darwin' &&
    options.installedAppPath &&
    Array.isArray(options.manifest.bundleDeltas) &&
    options.manifest.bundleDeltas.length > 0
  ) {
    let patchGzPath = '';
    let stagedAppPath = '';
    try {
      const installedFp = await computeBundleFingerprint(options.installedAppPath);
      const match = options.manifest.bundleDeltas.find(
        (d) =>
          (d.baseFingerprint ?? '').toLowerCase() === installedFp &&
          Boolean(d.url),
      );
      if (match) {
        const ts = Date.now();
        let stageParentDir = path.dirname(options.outPath);
        if (options.targetAppPath) {
          const siblingDir = path.dirname(options.targetAppPath);
          try {
            await fs.access(siblingDir, fsConstants.W_OK);
            stageParentDir = siblingDir;
          } catch {
            // Fall back to outPath directory when /Applications isn't writable yet
          }
        }
        await fs.mkdir(path.dirname(options.outPath), { recursive: true });
        patchGzPath = path.join(path.dirname(options.outPath), `bundle-patch-${ts}.rbbundle.gz`);
        stagedAppPath = path.join(stageParentDir, `.RokBot-update-${ts}.app`);

        const patchBuf = await downloadToBufferWithProgress(
          match.url,
          f,
          match.size || 0,
          (dl, tot, pct) => emit('downloading', dl, tot, pct, true, 'bundle-delta'),
        );
        emit('verifying', patchBuf.length, match.size || patchBuf.length, 100, true, 'bundle-delta');

        const patchSha = crypto.createHash('sha256').update(patchBuf).digest('hex');
        if (match.sha256 && patchSha !== match.sha256.toLowerCase()) {
          throw new Error('Downloaded RBBUNDLE1 SHA-256 mismatch');
        }
        await fs.writeFile(patchGzPath, patchBuf);
        const applied = await applyRbBundlePatch(options.installedAppPath, patchGzPath, stagedAppPath, {
          verifySignature: options.verifyBundleSignature,
          notarized: options.manifest.notarized,
        });
        if (
          match.targetFingerprint &&
          applied.targetFingerprint !== match.targetFingerprint.toLowerCase()
        ) {
          throw new Error('Reconstructed bundle fingerprint mismatch');
        }
        await fs.unlink(patchGzPath).catch(() => undefined);
        return {
          usedDelta: true,
          updateKind: 'bundle-delta',
          downloadBytes: patchBuf.length,
          sha256: applied.targetFingerprint,
          outPath: stagedAppPath,
        };
      }
    } catch {
      if (patchGzPath) await fs.unlink(patchGzPath).catch(() => undefined);
      if (stagedAppPath) await fs.rm(stagedAppPath, { recursive: true, force: true }).catch(() => undefined);
      // Fall through cleanly to zip-delta -> zip-full
    }
  }

  // 1 & 2) Fast Windows app.asar delta / gzipped replacement (when Electron ABI matches)
  const asarBundle = options.manifest.asar;
  const electronMatches =
    !asarBundle?.electronVersion ||
    !options.currentElectronVersion ||
    asarBundle.electronVersion === options.currentElectronVersion;
  if (options.platform === 'win32' && asarBundle?.sha256 && electronMatches) {
    const targetAsarSha = asarBundle.sha256.toLowerCase();
    // 1) RBDELTA1 asar-delta
    if (options.installedAsarPath && Array.isArray(asarBundle.deltas) && asarBundle.deltas.length > 0) {
      try {
        const baseAsarBuf = await fs.readFile(options.installedAsarPath);
        const baseAsarSha = crypto.createHash('sha256').update(baseAsarBuf).digest('hex');
        const match = asarBundle.deltas.find(
          (d) => (d.fromSha256 ?? d.baseSha256 ?? '').toLowerCase() === baseAsarSha && Boolean(d.url),
        );
        if (match) {
          const deltaBuf = await downloadToBufferWithProgress(
            match.url,
            f,
            match.size || 0,
            (dl, tot, pct) => emit('downloading', dl, tot, pct, true, 'asar-delta'),
          );
          emit('verifying', deltaBuf.length, match.size || deltaBuf.length, 100, true, 'asar-delta');
          const deltaSha = crypto.createHash('sha256').update(deltaBuf).digest('hex');
          if (!match.sha256 || deltaSha === match.sha256.toLowerCase()) {
            const recon = applyRbDeltaBuffer(baseAsarBuf, deltaBuf);
            const reconSha = crypto.createHash('sha256').update(recon).digest('hex');
            if (reconSha === targetAsarSha) {
              await fs.mkdir(path.dirname(options.outPath), { recursive: true });
              await fs.writeFile(options.outPath, recon);
              return {
                usedDelta: true,
                updateKind: 'asar-delta',
                downloadBytes: deltaBuf.length,
                sha256: reconSha,
                outPath: options.outPath,
              };
            }
          }
        }
      } catch {
        // Fall through cleanly to asar-full
      }
    }

    // 2) Gzipped app.asar full (~5-6 MB instead of 150 MB)
    if (asarBundle.gzUrl) {
      try {
        const gzBuf = await downloadToBufferWithProgress(
          asarBundle.gzUrl,
          f,
          asarBundle.gzSize || 0,
          (dl, tot, pct) => emit('downloading', dl, tot, pct, true, 'asar-full'),
        );
        emit('verifying', gzBuf.length, asarBundle.gzSize || gzBuf.length, 100, true, 'asar-full');
        if (asarBundle.gzSha256) {
          const gzSha = crypto.createHash('sha256').update(gzBuf).digest('hex');
          if (gzSha !== asarBundle.gzSha256.toLowerCase()) {
            throw new Error('Downloaded app.asar.gz SHA-256 mismatch');
          }
        }
        const rawAsar = zlib.gunzipSync(gzBuf);
        const rawSha = crypto.createHash('sha256').update(rawAsar).digest('hex');
        if (rawSha !== targetAsarSha) {
          throw new Error('Reconstructed app.asar SHA-256 mismatch');
        }
        await fs.mkdir(path.dirname(options.outPath), { recursive: true });
        await fs.writeFile(options.outPath, rawAsar);
        return {
          usedDelta: true,
          updateKind: 'asar-full',
          downloadBytes: gzBuf.length,
          sha256: rawSha,
          outPath: options.outPath,
        };
      } catch {
        // Fall through cleanly to ZIP delta/full
      }
    }
  }

  // 2.5) Linux AppImage (RBDELTA1 delta or full) and .deb package staging
  if (options.platform === 'linux') {
    const arch = options.arch ?? process.arch;
    const appImagePath =
      options.appImagePath ?? (process.platform === 'linux' ? process.env.APPIMAGE : undefined);
    const hasDpkg =
      options.hasDpkg ?? (process.platform === 'linux' ? await detectLinuxHasDpkg() : false);
    const artifact = resolveLinuxUpdateArtifact(options.manifest, { arch, appImagePath, hasDpkg });
    if (!artifact) {
      throw new Error(`Linux update manifest has no compatible package URL for arch: ${arch}`);
    }
    const expectedSha = artifact.sha256?.toLowerCase();
    if (artifact.mode === 'deb' && !expectedSha) {
      throw new Error('Linux .deb update manifest is missing required debSha256');
    }

    if (
      artifact.mode === 'appimage' &&
      appImagePath &&
      expectedSha &&
      Array.isArray(options.manifest.deltas) &&
      options.manifest.deltas.length > 0
    ) {
      try {
        const baseBuf = await fs.readFile(appImagePath);
        const baseSha = crypto.createHash('sha256').update(baseBuf).digest('hex');
        const match = options.manifest.deltas.find(
          (d) => (d.fromSha256 ?? d.baseSha256 ?? '').toLowerCase() === baseSha && Boolean(d.url),
        );
        if (match) {
          const deltaBuf = await downloadToBufferWithProgress(
            match.url,
            f,
            match.size || 0,
            (dl, tot, pct) => emit('downloading', dl, tot, pct, true, 'appimage-delta'),
          );
          emit('verifying', deltaBuf.length, match.size || deltaBuf.length, 100, true, 'appimage-delta');
          const deltaSha = crypto.createHash('sha256').update(deltaBuf).digest('hex');
          if (!match.sha256 || deltaSha === match.sha256.toLowerCase()) {
            const recon = applyRbDeltaBuffer(baseBuf, deltaBuf);
            const reconSha = crypto.createHash('sha256').update(recon).digest('hex');
            if (reconSha === expectedSha) {
              await fs.mkdir(path.dirname(options.outPath), { recursive: true });
              await fs.writeFile(options.outPath, recon, { mode: 0o755 });
              return {
                usedDelta: true,
                updateKind: 'appimage-delta',
                downloadBytes: deltaBuf.length,
                sha256: reconSha,
                outPath: options.outPath,
              };
            }
          }
        }
      } catch {
        // Fall through cleanly to full AppImage download
      }
    }

    const updateKind: DesktopUpdateKind = artifact.mode === 'deb' ? 'deb-full' : 'appimage-full';
    const pkgBuf = await downloadToBufferWithProgress(
      artifact.url,
      f,
      artifact.size || 0,
      (dl, tot, pct) => emit('downloading', dl, tot, pct, false, updateKind),
    );
    emit('verifying', pkgBuf.length, artifact.size || pkgBuf.length, 100, false, updateKind);
    const pkgSha = crypto.createHash('sha256').update(pkgBuf).digest('hex');
    if (expectedSha && pkgSha !== expectedSha) {
      throw new Error(`Downloaded Linux ${artifact.mode} SHA-256 mismatch`);
    }
    await fs.mkdir(path.dirname(options.outPath), { recursive: true });
    await fs.writeFile(options.outPath, pkgBuf, artifact.mode === 'appimage' ? { mode: 0o755 } : undefined);
    return {
      usedDelta: false,
      updateKind,
      downloadBytes: pkgBuf.length,
      sha256: pkgSha,
      outPath: options.outPath,
    };
  }

  // 3) RBDELTA1 ZIP delta
  const targetSha = options.manifest.sha256?.toLowerCase();
  if (options.baselinePath && targetSha && Array.isArray(options.manifest.deltas)) {
    try {
      const baseBuf = await fs.readFile(options.baselinePath);
      const baseSha = crypto.createHash('sha256').update(baseBuf).digest('hex');
      const match = options.manifest.deltas.find(
        (d) => (d.fromSha256 ?? d.baseSha256 ?? '').toLowerCase() === baseSha && Boolean(d.url),
      );
      if (match) {
        const deltaBuf = await downloadToBufferWithProgress(
          match.url,
          f,
          match.size || 0,
          (dl, tot, pct) => emit('downloading', dl, tot, pct, true, 'zip-delta'),
        );
        emit('verifying', deltaBuf.length, match.size || deltaBuf.length, 100, true, 'zip-delta');
        const deltaSha = crypto.createHash('sha256').update(deltaBuf).digest('hex');
        if (!match.sha256 || deltaSha === match.sha256.toLowerCase()) {
          const recon = applyRbDeltaBuffer(baseBuf, deltaBuf);
          const reconSha = crypto.createHash('sha256').update(recon).digest('hex');
          if (reconSha === targetSha) {
            const zipOutPath = resolveZipStagePath(options.outPath, options.platform);
            await fs.mkdir(path.dirname(zipOutPath), { recursive: true });
            await fs.writeFile(zipOutPath, recon);
            return {
              usedDelta: true,
              updateKind: 'zip-delta',
              downloadBytes: deltaBuf.length,
              sha256: reconSha,
              outPath: zipOutPath,
            };
          }
        }
      }
    } catch {
      // Fall through cleanly to full download
    }
  }

  // 4) Full ZIP / package download
  const isZipUrl = (u?: string): boolean => {
    if (!u) return false;
    try {
      return new URL(u).pathname.toLowerCase().endsWith('.zip');
    } catch {
      return u.toLowerCase().split('?')[0]!.endsWith('.zip');
    }
  };
  const fullUrl =
    options.platform === 'darwin'
      ? options.manifest.zipUrl ?? (isZipUrl(options.manifest.downloadUrl) ? options.manifest.downloadUrl : undefined) ?? (isZipUrl(options.manifest.url) ? options.manifest.url : undefined)
      : options.manifest.zipUrl ??
        options.manifest.dmgUrl ??
        options.manifest.installerUrl ??
        options.manifest.exeUrl ??
        options.manifest.portableUrl ??
        options.manifest.downloadUrl ??
        options.manifest.url;
  if (!fullUrl) {
    throw new Error(
      options.platform === 'darwin'
        ? 'macOS auto-update requires a ZIP bundle; please download the DMG manually'
        : 'Update manifest has no download URL',
    );
  }
  const fullBuf = await downloadToBufferWithProgress(
    fullUrl,
    f,
    options.manifest.size || 0,
    (dl, tot, pct) => emit('downloading', dl, tot, pct, false, 'zip-full'),
  );
  emit('verifying', fullBuf.length, options.manifest.size || fullBuf.length, 100, false, 'zip-full');
  const fullSha = crypto.createHash('sha256').update(fullBuf).digest('hex');
  if (targetSha && fullSha !== targetSha) {
    throw new Error('Downloaded update SHA-256 mismatch');
  }
  const zipOutPath = resolveZipStagePath(options.outPath, options.platform);
  await fs.mkdir(path.dirname(zipOutPath), { recursive: true });
  await fs.writeFile(zipOutPath, fullBuf);
  return {
    usedDelta: false,
    updateKind: 'zip-full',
    downloadBytes: fullBuf.length,
    sha256: fullSha,
    outPath: zipOutPath,
  };
}

const WIN_UNINSTALL_GUID = '8b4e2f19-6c3a-4d7e-a915-2f0c8e7d4b31';

export function toVbsStringExpr(str: string): string {
  if (str.length === 0) return '""';
  const parts: string[] = [];
  let literal = '';
  const flush = () => {
    if (literal.length > 0) {
      parts.push(`"${literal.replace(/"/g, '""')}"`);
      literal = '';
    }
  };
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 32 && code <= 126) {
      literal += str[i];
    } else {
      flush();
      parts.push(`ChrW(${code})`);
    }
  }
  flush();
  return parts.join(' & ');
}

function buildVbsWaitAndTerminateBlock(parentPid: number, exePath: string, installDir?: string): string[] {
  const normalizedInstallPrefix = installDir
    ? `${installDir.replace(/[\\/]+$/, '')}\\`
    : '';
  return [
    `Dim parentPid, exePath, installPrefix, wmi, waitCount, killed`,
    `parentPid = ${Math.trunc(parentPid)}`,
    `exePath = ${toVbsStringExpr(exePath)}`,
    `installPrefix = ${toVbsStringExpr(normalizedInstallPrefix)}`,
    `Set wmi = GetObject("winmgmts:\\\\.\\root\\cimv2")`,
    `Function IsInstallTailcat(procExe, prefix)`,
    `  Dim lp, lpre`,
    `  IsInstallTailcat = False`,
    `  If Len(prefix) = 0 Or Len(procExe) = 0 Then Exit Function`,
    `  lp = LCase(procExe)`,
    `  lpre = LCase(prefix)`,
    `  If Left(lp, Len(lpre)) = lpre And Right(lp, 19) = "\\rokbot-tailcat.exe" Then`,
    `    IsInstallTailcat = True`,
    `  End If`,
    `End Function`,
    `Sub TerminateInstallTailcat(prefix)`,
    `  Dim procs, p`,
    `  If Len(prefix) = 0 Then Exit Sub`,
    `  Set procs = wmi.ExecQuery("SELECT ProcessId, ExecutablePath FROM Win32_Process")`,
    `  If Not IsObject(procs) Then Exit Sub`,
    `  For Each p In procs`,
    `    If IsInstallTailcat(p.ExecutablePath & "", prefix) Then`,
    `      p.Terminate`,
    `    End If`,
    `  Next`,
    `End Sub`,
    `Sub TerminateTree(targetPid, targetExe, prefix)`,
    `  Dim procs, p, lowerExe, procExe`,
    `  lowerExe = LCase(targetExe)`,
    `  Set procs = wmi.ExecQuery("SELECT ProcessId, ParentProcessId, ExecutablePath FROM Win32_Process")`,
    `  If Not IsObject(procs) Then Exit Sub`,
    `  For Each p In procs`,
    `    procExe = p.ExecutablePath & ""`,
    `    If p.ProcessId = targetPid Or p.ParentProcessId = targetPid Or (Len(lowerExe) > 0 And LCase(procExe) = lowerExe) Or IsInstallTailcat(procExe, prefix) Then`,
    `      p.Terminate`,
    `    End If`,
    `  Next`,
    `End Sub`,
    `Function IsProcessRunning(targetPid, targetExe, prefix)`,
    `  Dim procs, p, lowerExe, procExe`,
    `  IsProcessRunning = False`,
    `  lowerExe = LCase(targetExe)`,
    `  Set procs = wmi.ExecQuery("SELECT ProcessId, ExecutablePath FROM Win32_Process")`,
    `  If Not IsObject(procs) Then Exit Function`,
    `  For Each p In procs`,
    `    procExe = p.ExecutablePath & ""`,
    `    If p.ProcessId = targetPid Or (Len(lowerExe) > 0 And LCase(procExe) = lowerExe) Or IsInstallTailcat(procExe, prefix) Then`,
    `      IsProcessRunning = True`,
    `      Exit Function`,
    `    End If`,
    `  Next`,
    `End Function`,
    `killed = False`,
    `For waitCount = 1 To 20`,
    `  If Not IsProcessRunning(parentPid, exePath, installPrefix) Then Exit For`,
    `  If waitCount >= 8 And Not killed Then`,
    `    TerminateTree parentPid, exePath, installPrefix`,
    `    killed = True`,
    `  End If`,
    `  WScript.Sleep 500`,
    `Next`,
    `TerminateInstallTailcat installPrefix`,
  ];
}

export function buildWindowsSilentAsarUpdateVbs(params: {
  parentPid: number;
  stagedAsarPath: string;
  installDir: string;
  version: string;
  exeName?: string;
}): string {
  const exeName = params.exeName ?? 'RokBot.exe';
  const targetAsar = path.win32.join(params.installDir, 'resources', 'app.asar');
  const backupAsar = `${targetAsar}.bak`;
  const exePath = path.win32.join(params.installDir, exeName);
  const unKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WIN_UNINSTALL_GUID}\\`;
  return [
    'Option Explicit',
    'On Error Resume Next',
    'Dim fso, sh, stagedPath, targetPath, backupPath, unKey, verStr, displayName, tries, ok',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set sh = CreateObject("WScript.Shell")',
    `stagedPath = ${toVbsStringExpr(params.stagedAsarPath)}`,
    `targetPath = ${toVbsStringExpr(targetAsar)}`,
    `backupPath = ${toVbsStringExpr(backupAsar)}`,
    `unKey = ${toVbsStringExpr(unKey)}`,
    `verStr = ${toVbsStringExpr(params.version)}`,
    `displayName = ${toVbsStringExpr(`RokBot ${params.version}`)}`,
    ...buildVbsWaitAndTerminateBlock(params.parentPid, exePath, params.installDir),
    'If fso.FileExists(targetPath) Then',
    '  Err.Clear',
    '  fso.CopyFile targetPath, backupPath, True',
    'End If',
    'ok = False',
    'For tries = 1 To 15',
    '  Err.Clear',
    '  fso.CopyFile stagedPath, targetPath, True',
    '  If Err.Number = 0 Then',
    '    ok = True',
    '    Exit For',
    '  End If',
    '  WScript.Sleep 500',
    'Next',
    'If ok Then',
    '  If fso.FileExists(backupPath) Then fso.DeleteFile backupPath, True',
    '  sh.RegWrite unKey & "DisplayVersion", verStr, "REG_SZ"',
    '  sh.RegWrite unKey & "DisplayName", displayName, "REG_SZ"',
    'Else',
    '  If fso.FileExists(backupPath) Then fso.CopyFile backupPath, targetPath, True',
    'End If',
    'If fso.FileExists(stagedPath) Then fso.DeleteFile stagedPath, True',
    'sh.Run """" & exePath & """", 1, False',
    'fso.DeleteFile WScript.ScriptFullName, True',
    '',
  ].join('\r\n');
}

export function buildWindowsSilentZipUpdateVbs(params: {
  parentPid: number;
  stagedZipPath: string;
  installDir: string;
  extractDir: string;
  baselineZipPath: string;
  version: string;
  exeName?: string;
}): string {
  const exeName = params.exeName ?? 'RokBot.exe';
  const exePath = path.win32.join(params.installDir, exeName);
  const unKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WIN_UNINSTALL_GUID}\\`;
  return [
    'Option Explicit',
    'On Error Resume Next',
    'Dim fso, sh, shellApp, stagedPath, zipPath, extractDir, installDir, baselinePath, unKey, verStr, displayName, srcNs, srcItems, dstFolder, waitZip',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set sh = CreateObject("WScript.Shell")',
    'Set shellApp = CreateObject("Shell.Application")',
    `stagedPath = ${toVbsStringExpr(params.stagedZipPath)}`,
    `extractDir = ${toVbsStringExpr(params.extractDir)}`,
    `installDir = ${toVbsStringExpr(params.installDir)}`,
    `baselinePath = ${toVbsStringExpr(params.baselineZipPath)}`,
    `unKey = ${toVbsStringExpr(unKey)}`,
    `verStr = ${toVbsStringExpr(params.version)}`,
    `displayName = ${toVbsStringExpr(`RokBot ${params.version}`)}`,
    'Sub CopyTree(src, dst)',
    '  Dim srcFolder, f, sf, targetSub',
    '  If Not fso.FolderExists(dst) Then fso.CreateFolder dst',
    '  Set srcFolder = fso.GetFolder(src)',
    '  For Each f In srcFolder.Files',
    '    Err.Clear',
    '    fso.CopyFile f.Path, dst & "\\" & f.Name, True',
    '  Next',
    '  For Each sf In srcFolder.SubFolders',
    '    targetSub = dst & "\\" & sf.Name',
    '    CopyTree sf.Path, targetSub',
    '  Next',
    'End Sub',
    ...buildVbsWaitAndTerminateBlock(params.parentPid, exePath, params.installDir),
    'zipPath = stagedPath',
    'If LCase(fso.GetExtensionName(stagedPath)) <> "zip" And fso.FileExists(stagedPath) Then',
    '  zipPath = stagedPath & ".zip"',
    '  If fso.FileExists(zipPath) Then fso.DeleteFile zipPath, True',
    '  fso.MoveFile stagedPath, zipPath',
    'End If',
    'If fso.FolderExists(extractDir) Then fso.DeleteFolder extractDir, True',
    'fso.CreateFolder extractDir',
    'Set srcNs = Nothing',
    'Set srcItems = Nothing',
    'Set dstFolder = Nothing',
    'If fso.FileExists(zipPath) Then Set srcNs = shellApp.NameSpace(zipPath)',
    'If Not srcNs Is Nothing Then Set srcItems = srcNs.Items',
    'Set dstFolder = shellApp.NameSpace(extractDir)',
    'If Not srcItems Is Nothing And Not dstFolder Is Nothing Then',
    '  If srcItems.Count > 0 Then',
    '    dstFolder.CopyHere srcItems, 4 + 16 + 512 + 1024',
    '    For waitZip = 1 To 120',
    '      If dstFolder.Items.Count >= srcItems.Count Then Exit For',
    '      WScript.Sleep 500',
    '    Next',
    '    If fso.FolderExists(extractDir) And dstFolder.Items.Count > 0 Then',
    '      CopyTree extractDir, installDir',
    '      If fso.FileExists(zipPath) Then fso.CopyFile zipPath, baselinePath, True',
    '      sh.RegWrite unKey & "DisplayVersion", verStr, "REG_SZ"',
    '      sh.RegWrite unKey & "DisplayName", displayName, "REG_SZ"',
    '    End If',
    '  End If',
    'End If',
    'If fso.FolderExists(extractDir) Then fso.DeleteFolder extractDir, True',
    'If fso.FileExists(zipPath) Then fso.DeleteFile zipPath, True',
    'If zipPath <> stagedPath And fso.FileExists(stagedPath) Then fso.DeleteFile stagedPath, True',
    'sh.Run """" & exePath & """", 1, False',
    'fso.DeleteFile WScript.ScriptFullName, True',
    '',
  ].join('\r\n');
}

export function buildWindowsAsarUpdateScript(params: {
  parentPid: number;
  stagedAsarPath: string;
  installDir: string;
  version: string;
  exeName?: string;
}): string {
  const exeName = params.exeName ?? 'RokBot.exe';
  const targetAsar = path.win32.join(params.installDir, 'resources', 'app.asar');
  const backupAsar = `${targetAsar}.bak`;
  const exePath = path.win32.join(params.installDir, exeName);
  const unKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WIN_UNINSTALL_GUID}`;
  return [
    '@echo off',
    'chcp 65001 >nul',
    'setlocal enabledelayedexpansion',
    `set "PARENT_PID=${params.parentPid}"`,
    `set "STAGED=${params.stagedAsarPath}"`,
    `set "TARGET=${targetAsar}"`,
    `set "BACKUP=${backupAsar}"`,
    `set "EXE=${exePath}"`,
    'set /a WAIT=0',
    ':wait_exit',
    'tasklist /FI "PID eq %PARENT_PID%" 2>NUL | find /I "%PARENT_PID%" >NUL',
    'if not errorlevel 1 (',
    '  set /a WAIT+=1',
    '  if !WAIT! GEQ 8 ( taskkill /F /T /PID %PARENT_PID% >NUL 2>&1 )',
    '  if !WAIT! LSS 15 (',
    '    ping -n 2 127.0.0.1 >NUL',
    '    goto wait_exit',
    '  )',
    ')',
    'if exist "%TARGET%" copy /Y "%TARGET%" "%BACKUP%" >NUL 2>&1',
    'set /a TRIES=0',
    'set "OK=0"',
    ':copy_loop',
    'set /a TRIES+=1',
    'copy /Y "%STAGED%" "%TARGET%" >NUL 2>&1',
    'if not errorlevel 1 (',
    '  set "OK=1"',
    '  goto copied',
    ')',
    'if !TRIES! LSS 12 (',
    '  ping -n 2 127.0.0.1 >NUL',
    '  goto copy_loop',
    ')',
    ':copied',
    'if "!OK!"=="1" (',
    '  del /F /Q "%BACKUP%" >NUL 2>&1',
    `  reg add "${unKey}" /v DisplayVersion /t REG_SZ /d "${params.version}" /f >NUL 2>&1`,
    `  reg add "${unKey}" /v DisplayName /t REG_SZ /d "RokBot ${params.version}" /f >NUL 2>&1`,
    ') else (',
    '  if exist "%BACKUP%" copy /Y "%BACKUP%" "%TARGET%" >NUL 2>&1',
    ')',
    'del /F /Q "%STAGED%" >NUL 2>&1',
    'start "" "%EXE%"',
    'del "%~f0" >NUL 2>&1',
    '',
  ].join('\r\n');
}

export function buildWindowsZipUpdateScript(params: {
  parentPid: number;
  stagedZipPath: string;
  installDir: string;
  extractDir: string;
  baselineZipPath: string;
  version: string;
  exeName?: string;
}): string {
  const exeName = params.exeName ?? 'RokBot.exe';
  const exePath = path.win32.join(params.installDir, exeName);
  const unKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WIN_UNINSTALL_GUID}`;
  return [
    '@echo off',
    'chcp 65001 >nul',
    'setlocal enabledelayedexpansion',
    `set "PARENT_PID=${params.parentPid}"`,
    `set "STAGED=${params.stagedZipPath}"`,
    `set "EXTRACT=${params.extractDir}"`,
    `set "INSTALL=${params.installDir}"`,
    `set "BASELINE=${params.baselineZipPath}"`,
    `set "EXE=${exePath}"`,
    'set /a WAIT=0',
    ':wait_exit',
    'tasklist /FI "PID eq %PARENT_PID%" 2>NUL | find /I "%PARENT_PID%" >NUL',
    'if not errorlevel 1 (',
    '  set /a WAIT+=1',
    '  if !WAIT! GEQ 8 ( taskkill /F /T /PID %PARENT_PID% >NUL 2>&1 )',
    '  if !WAIT! LSS 15 (',
    '    ping -n 2 127.0.0.1 >NUL',
    '    goto wait_exit',
    '  )',
    ')',
    'if exist "%EXTRACT%" rmdir /S /Q "%EXTRACT%" >NUL 2>&1',
    'powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath \'%STAGED%\' -DestinationPath \'%EXTRACT%\' -Force"',
    'if not errorlevel 1 (',
    '  robocopy "%EXTRACT%" "%INSTALL%" /E /NFL /NDL /NJH /NJS /R:6 /W:1 >NUL',
    '  copy /Y "%STAGED%" "%BASELINE%" >NUL 2>&1',
    `  reg add "${unKey}" /v DisplayVersion /t REG_SZ /d "${params.version}" /f >NUL 2>&1`,
    `  reg add "${unKey}" /v DisplayName /t REG_SZ /d "RokBot ${params.version}" /f >NUL 2>&1`,
    ')',
    'if exist "%EXTRACT%" rmdir /S /Q "%EXTRACT%" >NUL 2>&1',
    'del /F /Q "%STAGED%" >NUL 2>&1',
    'start "" "%EXE%"',
    'del "%~f0" >NUL 2>&1',
    '',
  ].join('\r\n');
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function buildMacAppUpdateScript(params: {
  parentPid: number;
  stagedZipPath: string;
  targetAppPath: string;
  extractDir: string;
  baselineZipPath: string;
  updateKind?: DesktopUpdateKind;
}): string {
  const prevApp = `${params.targetAppPath}.prev`;
  if (params.updateKind === 'bundle-delta') {
    return [
      '#!/bin/sh',
      'set -u',
      `PARENT_PID=${shQuote(String(params.parentPid))}`,
      `STAGED=${shQuote(params.stagedZipPath)}`,
      `TARGET=${shQuote(params.targetAppPath)}`,
      `PREV=${shQuote(prevApp)}`,
      `BASELINE=${shQuote(params.baselineZipPath)}`,
      'i=0',
      'while [ "$i" -lt 15 ] && kill -0 "$PARENT_PID" 2>/dev/null; do',
      '  sleep 1',
      '  i=$((i + 1))',
      'done',
      'rm -rf "$PREV"',
      'if [ -d "$STAGED" ]; then',
      '  if [ -d "$TARGET" ]; then',
      '    if mv "$TARGET" "$PREV"; then',
      '      if mv "$STAGED" "$TARGET"; then',
      '        xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true',
      '        rm -rf "$PREV" "$BASELINE"',
      '      else',
      '        [ -d "$PREV" ] && mv "$PREV" "$TARGET"',
      '      fi',
      '    fi',
      '  elif mv "$STAGED" "$TARGET"; then',
      '    xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true',
      '    rm -f "$BASELINE"',
      '  fi',
      'fi',
      'rm -rf "$STAGED"',
      'open -n "$TARGET"',
      'rm -f "$0"',
      '',
    ].join('\n');
  }
  return [
    '#!/bin/sh',
    'set -u',
    `PARENT_PID=${shQuote(String(params.parentPid))}`,
    `STAGED=${shQuote(params.stagedZipPath)}`,
    `TARGET=${shQuote(params.targetAppPath)}`,
    `PREV=${shQuote(prevApp)}`,
    `EXTRACT=${shQuote(params.extractDir)}`,
    `BASELINE=${shQuote(params.baselineZipPath)}`,
    'i=0',
    'while [ "$i" -lt 15 ] && kill -0 "$PARENT_PID" 2>/dev/null; do',
    '  sleep 1',
    '  i=$((i + 1))',
    'done',
    'rm -rf "$EXTRACT" "$PREV"',
    'mkdir -p "$EXTRACT"',
    'if ditto -xk "$STAGED" "$EXTRACT" && [ -d "$EXTRACT/RokBot.app" ]; then',
    '  if [ -d "$TARGET" ]; then',
    '    if mv "$TARGET" "$PREV"; then',
    '      if mv "$EXTRACT/RokBot.app" "$TARGET"; then',
    '        xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true',
    '        rm -rf "$PREV"',
    '        mv -f "$STAGED" "$BASELINE" 2>/dev/null || cp -f "$STAGED" "$BASELINE" 2>/dev/null || true',
    '      else',
    '        [ -d "$PREV" ] && mv "$PREV" "$TARGET"',
    '      fi',
    '    fi',
    '  elif mv "$EXTRACT/RokBot.app" "$TARGET"; then',
    '    xattr -dr com.apple.quarantine "$TARGET" 2>/dev/null || true',
    '    mv -f "$STAGED" "$BASELINE" 2>/dev/null || cp -f "$STAGED" "$BASELINE" 2>/dev/null || true',
    '  fi',
    'fi',
    'rm -rf "$EXTRACT" "$STAGED"',
    'open -n "$TARGET"',
    'rm -f "$0"',
    '',
  ].join('\n');
}

export function buildLinuxAppImageUpdateScript(params: {
  parentPid: number;
  stagedAppImagePath: string;
  targetAppImagePath: string;
  launchArgs?: readonly string[];
}): string {
  const newPath = `${params.targetAppImagePath}.new`;
  const prevPath = `${params.targetAppImagePath}.prev`;
  const relaunchArgs = (params.launchArgs ?? []).map(shQuote).join(' ');
  const relaunchLine = relaunchArgs
    ? `nohup "$TARGET" ${relaunchArgs} >/dev/null 2>&1 &`
    : 'nohup "$TARGET" >/dev/null 2>&1 &';
  return [
    '#!/bin/sh',
    'set -u',
    `PARENT_PID=${shQuote(String(params.parentPid))}`,
    `STAGED=${shQuote(params.stagedAppImagePath)}`,
    `TARGET=${shQuote(params.targetAppImagePath)}`,
    `NEW_PATH=${shQuote(newPath)}`,
    `PREV=${shQuote(prevPath)}`,
    'i=0',
    'while [ "$i" -lt 15 ] && kill -0 "$PARENT_PID" 2>/dev/null; do',
    '  sleep 1',
    '  i=$((i + 1))',
    'done',
    'rm -f "$NEW_PATH" "$PREV"',
    'if [ -f "$STAGED" ]; then',
    '  if cp -f "$STAGED" "$NEW_PATH" && chmod 755 "$NEW_PATH"; then',
    '    if [ -f "$TARGET" ]; then',
    '      if mv -f "$TARGET" "$PREV"; then',
    '        if mv -f "$NEW_PATH" "$TARGET"; then',
    '          rm -f "$PREV" "$STAGED"',
    '        else',
    '          [ -f "$PREV" ] && mv -f "$PREV" "$TARGET"',
    '        fi',
    '      fi',
    '    elif mv -f "$NEW_PATH" "$TARGET"; then',
    '      rm -f "$STAGED"',
    '    fi',
    '  fi',
    'fi',
    'rm -f "$NEW_PATH"',
    relaunchLine,
    'rm -f "$0"',
    '',
  ].join('\n');
}

export function buildLinuxDebUpdateScript(params: {
  parentPid: number;
  stagedDebPath: string;
  execPath: string;
  elevate: LinuxDebElevation;
  launchArgs?: readonly string[];
}): string {
  const dpkgCmd =
    params.elevate === 'direct'
      ? 'dpkg -i "$STAGED"'
      : params.elevate === 'sudo'
        ? 'sudo -n dpkg -i "$STAGED"'
        : 'pkexec dpkg -i "$STAGED"';
  const relaunchArgs = (params.launchArgs ?? []).map(shQuote).join(' ');
  const relaunchLine = relaunchArgs
    ? `nohup "$EXEC_PATH" ${relaunchArgs} >/dev/null 2>&1 &`
    : 'nohup "$EXEC_PATH" >/dev/null 2>&1 &';
  return [
    '#!/bin/sh',
    'set -u',
    `PARENT_PID=${shQuote(String(params.parentPid))}`,
    `STAGED=${shQuote(params.stagedDebPath)}`,
    `EXEC_PATH=${shQuote(params.execPath)}`,
    'i=0',
    'while [ "$i" -lt 15 ] && kill -0 "$PARENT_PID" 2>/dev/null; do',
    '  sleep 1',
    '  i=$((i + 1))',
    'done',
    'if [ -f "$STAGED" ]; then',
    `  if ${dpkgCmd} >/dev/null 2>&1; then`,
    '    rm -f "$STAGED"',
    '  fi',
    'fi',
    relaunchLine,
    'rm -f "$0"',
    '',
  ].join('\n');
}

export async function applyStagedDesktopUpdate(params: {
  platform: DesktopPlatform;
  execPath: string;
  stagedPath: string;
  updateKind: DesktopUpdateKind;
  version: string;
  parentPid: number;
  stagingDir: string;
  appImagePath?: string;
  launchArgs?: readonly string[];
  linuxDebElevation?: LinuxDebElevation;
}): Promise<void> {
  const ts = Date.now();
  await fs.mkdir(params.stagingDir, { recursive: true, mode: 0o700 });
  const baselineZipPath = path.join(params.stagingDir, 'installed-baseline.zip');

  if (params.platform === 'win32') {
    const installDir = path.dirname(params.execPath);
    const scriptPath = path.join(os.tmpdir(), `rokbot-update-${ts}.vbs`);
    const isAsarUpdate = params.updateKind === 'asar-delta' || params.updateKind === 'asar-full';
    let effectiveStagedPath = params.stagedPath;
    if (!isAsarUpdate && !effectiveStagedPath.toLowerCase().endsWith('.zip')) {
      const zipPath = resolveZipStagePath(effectiveStagedPath, 'win32');
      try {
        await fs.rename(effectiveStagedPath, zipPath);
        effectiveStagedPath = zipPath;
      } catch {
        // Leave effectiveStagedPath as-is; VBS also normalizes non-.zip extensions defensively.
      }
    }
    const script = isAsarUpdate
      ? buildWindowsSilentAsarUpdateVbs({
          parentPid: params.parentPid,
          stagedAsarPath: effectiveStagedPath,
          installDir,
          version: params.version,
        })
      : buildWindowsSilentZipUpdateVbs({
          parentPid: params.parentPid,
          stagedZipPath: effectiveStagedPath,
          installDir,
          extractDir: path.join(os.tmpdir(), `rokbot-extract-${ts}`),
          baselineZipPath,
          version: params.version,
        });
    await fs.writeFile(scriptPath, script, 'utf8');
    const wscriptPath = path.win32.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'wscript.exe',
    );
    const child = spawn(wscriptPath, ['//B', '//NoLogo', scriptPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return;
  }

  if (params.platform === 'darwin') {
    const rawTarget = path.resolve(params.execPath, '../../..');
    const targetAppPath =
      rawTarget.endsWith('.app') &&
      !rawTarget.startsWith('/Volumes/') &&
      !rawTarget.includes('/AppTranslocation/')
        ? rawTarget
        : '/Applications/RokBot.app';
    try {
      await fs.access(path.dirname(targetAppPath), fsConstants.W_OK);
    } catch {
      throw new Error(
        `No write permission for ${path.dirname(targetAppPath)}. Please move RokBot to a writable Applications folder or install the DMG manually.`,
      );
    }
    const scriptPath = path.join(os.tmpdir(), `rokbot-update-${ts}.sh`);
    const script = buildMacAppUpdateScript({
      parentPid: params.parentPid,
      stagedZipPath: params.stagedPath,
      targetAppPath,
      extractDir: path.join(os.tmpdir(), `rokbot-extract-${ts}`),
      baselineZipPath,
      updateKind: params.updateKind,
    });
    await fs.writeFile(scriptPath, script, { encoding: 'utf8', mode: 0o700 });
    const child = spawn('/bin/sh', [scriptPath], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return;
  }

  if (params.platform === 'linux') {
    if (params.updateKind === 'appimage-delta' || params.updateKind === 'appimage-full') {
      const targetAppImagePath = (params.appImagePath ?? process.env.APPIMAGE ?? '').trim();
      if (!targetAppImagePath) {
        throw new Error(
          `Cannot locate running AppImage path (APPIMAGE env missing). Replace manually using: ${params.stagedPath}`,
        );
      }
      try {
        await fs.access(path.dirname(targetAppImagePath), fsConstants.W_OK);
      } catch {
        throw new Error(
          `No write permission for ${path.dirname(targetAppImagePath)}. Move the AppImage to a writable directory or replace it manually using: ${params.stagedPath}`,
        );
      }
      const scriptPath = path.join(
        params.stagingDir,
        `rokbot-update-${ts}-${crypto.randomBytes(6).toString('hex')}.sh`,
      );
      const script = buildLinuxAppImageUpdateScript({
        parentPid: params.parentPid,
        stagedAppImagePath: params.stagedPath,
        targetAppImagePath,
        launchArgs: params.launchArgs,
      });
      await fs.writeFile(scriptPath, script, { encoding: 'utf8', mode: 0o700, flag: 'wx' });
      const child = spawn('/bin/sh', [scriptPath], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return;
    }

    if (params.updateKind === 'deb-full') {
      const elevate = params.linuxDebElevation ?? (await resolveLinuxDebElevation());
      if (!elevate) {
        throw new Error(
          `Linux .deb auto-update requires root, passwordless sudo, or pkexec in a GUI session. Staged package saved at ${params.stagedPath}; run: sudo dpkg -i ${shQuote(params.stagedPath)}`,
        );
      }
      const scriptPath = path.join(
        params.stagingDir,
        `rokbot-update-${ts}-${crypto.randomBytes(6).toString('hex')}.sh`,
      );
      const script = buildLinuxDebUpdateScript({
        parentPid: params.parentPid,
        stagedDebPath: params.stagedPath,
        execPath: params.execPath,
        elevate,
        launchArgs: params.launchArgs,
      });
      await fs.writeFile(scriptPath, script, { encoding: 'utf8', mode: 0o700, flag: 'wx' });
      const child = spawn('/bin/sh', [scriptPath], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return;
    }

    throw new Error(`Unsupported Linux update package kind: ${params.updateKind}`);
  }

  throw new Error(`In-app auto-update is not implemented for platform: ${params.platform}`);
}

export const UPDATE_CHECK_INTERVAL_MS = 3600 * 1000;

export const DEFAULT_UPDATER_PREFS: DesktopUpdatePreferences = {
  track: 'update',
  autoUpdateWhenIdle: true,
};

const UPDATE_PREFS_SCHEMA_VERSION = 2;

function normalizeUpdateTrack(raw: unknown, fallback: DesktopUpdateTrack = 'update'): DesktopUpdateTrack {
  if (raw === 'update' || raw === 'stable' || raw === 'beta') return raw;
  return fallback;
}

export function compareSemver(a: string, b: string): number {
  const clean = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      ?.split('.')
      .map((n) => Number.parseInt(n, 10) || 0) ?? [0, 0, 0];

  const pa = clean(a);
  const pb = clean(b);
  for (let i = 0; i < 3; i += 1) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

export function updatePlatformSlug(platform: DesktopPlatform): string {
  if (platform === 'darwin') return 'mac';
  if (platform === 'win32') return 'win';
  return 'linux';
}

export class UpdaterPreferencesStore {
  private readonly filePath: string;
  private prefs: DesktopUpdatePreferences = { ...DEFAULT_UPDATER_PREFS };
  private loaded = false;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  getPreferencesSync(): DesktopUpdatePreferences {
    return { ...this.prefs };
  }

  async load(): Promise<DesktopUpdatePreferences> {
    if (this.loaded) return { ...this.prefs };
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<DesktopUpdatePreferences> & { schemaVersion?: number };
      if (parsed && typeof parsed === 'object') {
        const schemaVersion = typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 1;
        let track = normalizeUpdateTrack(parsed.track, 'update');
        // Migrate legacy v1 default ('stable') to the authoritative 'update' channel.
        if (schemaVersion < UPDATE_PREFS_SCHEMA_VERSION && track === 'stable') {
          track = 'update';
        }
        this.prefs = {
          track,
          autoUpdateWhenIdle:
            typeof parsed.autoUpdateWhenIdle === 'boolean'
              ? parsed.autoUpdateWhenIdle
              : DEFAULT_UPDATER_PREFS.autoUpdateWhenIdle,
        };
      }
    } catch {
      // Ignore missing/corrupt file and use defaults.
    }
    this.loaded = true;
    return { ...this.prefs };
  }

  async update(patch: Partial<DesktopUpdatePreferences>): Promise<DesktopUpdatePreferences> {
    await this.load();
    this.prefs = {
      track: patch.track ? normalizeUpdateTrack(patch.track, this.prefs.track) : this.prefs.track,
      autoUpdateWhenIdle:
        typeof patch.autoUpdateWhenIdle === 'boolean' ? patch.autoUpdateWhenIdle : this.prefs.autoUpdateWhenIdle,
    };
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(
      tmp,
      JSON.stringify({ schemaVersion: UPDATE_PREFS_SCHEMA_VERSION, ...this.prefs }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );
    await fs.rename(tmp, this.filePath);
    return { ...this.prefs };
  }
}

/**
 * Checks `/local/updates/:platform.json` (or track-specific query/path) on the paired Host
 * (or an explicit `manifestUrl` override) and compares semantic versions cleanly.
 */
async function fetchUpdateManifestResult(options: {
  currentVersion: string;
  platform: DesktopPlatform;
  hostBridge: HostBridge;
  track?: DesktopUpdateTrack;
  manifestUrl?: string;
  disableFallback?: boolean;
  fetchImpl?: typeof fetch;
  arch?: string;
  appImagePath?: string;
  hasDpkg?: boolean;
}): Promise<{ info: DesktopUpdateInfo; manifest: UpdateManifest | null }> {
  const slug = updatePlatformSlug(options.platform);
  const track: DesktopUpdateTrack = normalizeUpdateTrack(options.track, 'update');
  let manifest: UpdateManifest | null = null;
  let explicitlyDisabled = false;
  const f = options.fetchImpl ?? globalThis.fetch;

  const fetchCfManifest = async (): Promise<UpdateManifest | null> => {
    try {
      const cfUrl = new URL(`${DEFAULT_CF_UPDATES_BASE}/${slug}.json`);
      if (track === 'beta') cfUrl.searchParams.set('track', 'beta');
      const res = await f(cfUrl.toString(), { headers: { Accept: 'application/json' } });
      if (res.ok) {
        return (await res.json()) as UpdateManifest;
      }
    } catch {
      // Offline / CF unreachable
    }
    return null;
  };

  if (options.manifestUrl) {
    const urlObj = new URL(options.manifestUrl);
    if (track === 'beta' && !urlObj.searchParams.has('track')) {
      urlObj.searchParams.set('track', 'beta');
    }
    const res = await f(urlObj.toString(), { headers: { Accept: 'application/json' } });
    if (res.ok) {
      manifest = (await res.json()) as UpdateManifest;
    }
  } else if (track === 'update') {
    // Authoritative CF `update` channel: never query paired Host `/local/updates/*` so
    // legacy patched Hosts (e.g. v1.11.x) cannot hijack desktop update checks.
    if (!options.disableFallback) {
      manifest = await fetchCfManifest();
    }
  } else {
    try {
      const fallbackSlugs =
        slug === 'mac'
          ? ['mac', 'macos', 'darwin-arm64']
          : slug === 'win'
            ? ['win', 'windows', 'win32-x64']
            : [slug, 'linux-x64'];
      const candidatePaths: string[] = [];
      for (const s of fallbackSlugs) {
        if (track === 'beta') {
          candidatePaths.push(`/local/updates/${s}.json?track=beta`, `/local/updates/${s}-nightly.json`);
        }
        candidatePaths.push(`/local/updates/${s}.json`);
      }

      for (const candidatePath of candidatePaths) {
        const resp = await options.hostBridge.request({
          method: 'GET',
          path: candidatePath,
          responseType: 'json',
        });
        if (resp.status >= 200 && resp.status < 300 && resp.body && typeof resp.body === 'object') {
          const parsed = resp.body as UpdateManifest;
          if (parsed.disabled === true) {
            explicitlyDisabled = true;
          }
          manifest = parsed;
          break;
        }
      }
    } catch {
      // Host unpaired or unreachable; fall back cleanly to CF unless disabled.
    }

    if (!manifest && !explicitlyDisabled && !options.disableFallback) {
      manifest = await fetchCfManifest();
    }
  }

  const resolvedVersion = manifest?.version ?? manifest?.versionName;
  if (!manifest || manifest.disabled === true || typeof resolvedVersion !== 'string' || !resolvedVersion.trim()) {
    return {
      info: { available: false, currentVersion: options.currentVersion, track, status: 'idle' },
      manifest: null,
    };
  }

  let linuxArtifact: LinuxUpdateArtifact | null = null;
  if (options.platform === 'linux') {
    const linuxArch = options.arch ?? process.arch;
    const linuxAppImagePath =
      options.appImagePath ?? (process.platform === 'linux' ? process.env.APPIMAGE : undefined);
    const linuxHasDpkg =
      options.hasDpkg ?? (process.platform === 'linux' ? await detectLinuxHasDpkg() : false);
    linuxArtifact = resolveLinuxUpdateArtifact(manifest, {
      arch: linuxArch,
      appImagePath: linuxAppImagePath,
      hasDpkg: linuxHasDpkg,
    });
  }

  const archMismatch =
    options.platform === 'linux'
      ? !linuxArtifact
      : options.platform === process.platform &&
        (options.platform === 'darwin' || options.platform === 'win32') &&
        typeof (manifest as { arch?: unknown }).arch === 'string' &&
        Boolean((manifest as { arch: string }).arch.trim()) &&
        (manifest as { arch: string }).arch.trim().toLowerCase() !== process.arch;
  const newer = !archMismatch && compareSemver(resolvedVersion, options.currentVersion) > 0;
  const resolvedDownloadUrl =
    options.platform === 'linux'
      ? linuxArtifact?.url
      : manifest.downloadUrl ?? manifest.url;
  const notesByLocale = sanitizeReleaseNotesByLocale(manifest.releaseNotesByLocale);
  return {
    info: {
      available: newer,
      currentVersion: options.currentVersion,
      latestVersion: resolvedVersion,
      notes: manifest.notes ?? manifest.releaseNotes,
      ...(typeof manifest.releaseNotesZh === 'string' && manifest.releaseNotesZh.trim()
        ? { notesZh: manifest.releaseNotesZh.trim() }
        : {}),
      ...(typeof manifest.releaseNotesEn === 'string' && manifest.releaseNotesEn.trim()
        ? { notesEn: manifest.releaseNotesEn.trim() }
        : {}),
      ...(notesByLocale ? { notesByLocale } : {}),
      downloadUrl: resolvedDownloadUrl,
      track,
      status: newer ? 'available' : 'idle',
    },
    manifest,
  };
}

export async function checkUpdateManifest(options: {
  currentVersion: string;
  platform: DesktopPlatform;
  hostBridge: HostBridge;
  track?: DesktopUpdateTrack;
  manifestUrl?: string;
  disableFallback?: boolean;
  fetchImpl?: typeof fetch;
  arch?: string;
  appImagePath?: string;
  hasDpkg?: boolean;
}): Promise<DesktopUpdateInfo> {
  const { info } = await fetchUpdateManifestResult(options);
  return info;
}

/**
 * Staged desktop updater lifecycle controller (`idle | checking | available | downloading | downloaded | error`)
 * supporting `update | stable | beta` update tracks and `autoUpdateWhenIdle`.
 */
export class UpdaterController {
  private readonly prefsStore: UpdaterPreferencesStore;
  private readonly userDataDir: string;
  private readonly currentVersion: string;
  private readonly platform: DesktopPlatform;
  private readonly hostBridge: HostBridge;
  private readonly manifestUrl?: string;
  private readonly fetchImpl?: typeof fetch;
  private readonly stagingDir?: string;
  private readonly execPath?: string;
  private readonly installedAsarPath?: string;
  private readonly installedAppPath?: string;
  private readonly appImagePath?: string;
  private readonly arch?: string;
  private readonly hasDpkg?: boolean;
  private readonly currentElectronVersion?: string;
  private readonly verifyBundleSignature?: boolean;
  private readonly applyUpdate?: (params: {
    stagedPath: string;
    updateKind: DesktopUpdateKind;
    version: string;
  }) => Promise<void>;
  private readonly onExitForUpdate?: () => void | Promise<void>;
  private readonly onOpenDownload?: (url: string) => Promise<void>;
  private readonly onRelaunch?: () => void;
  private readonly onStateChange?: (info: DesktopUpdateInfo) => void;

  private status: DesktopUpdateStatus = 'idle';
  private lastInfo: DesktopUpdateInfo;
  private lastManifest: UpdateManifest | null = null;
  private restartDismissed = false;
  private inFlightCheck: Promise<DesktopUpdateInfo> | null = null;
  private inFlightDownload: Promise<DesktopUpdateInfo> | null = null;
  private inFlightInstall: Promise<void> | null = null;
  private installTriggered = false;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: {
    prefsFilePath: string;
    userDataDir?: string;
    currentVersion: string;
    platform: DesktopPlatform;
    hostBridge: HostBridge;
    manifestUrl?: string;
    fetchImpl?: typeof fetch;
    stagingDir?: string;
    execPath?: string;
    installedAsarPath?: string;
    installedAppPath?: string;
    appImagePath?: string;
    arch?: string;
    hasDpkg?: boolean;
    currentElectronVersion?: string;
    verifyBundleSignature?: boolean;
    applyUpdate?: (params: {
      stagedPath: string;
      updateKind: DesktopUpdateKind;
      version: string;
    }) => Promise<void>;
    onExitForUpdate?: () => void | Promise<void>;
    onOpenDownload?: (url: string) => Promise<void>;
    onRelaunch?: () => void;
    onStateChange?: (info: DesktopUpdateInfo) => void;
  }) {
    this.prefsStore = new UpdaterPreferencesStore(options.prefsFilePath);
    this.userDataDir = options.userDataDir ?? path.dirname(options.prefsFilePath);
    this.currentVersion = options.currentVersion;
    this.platform = options.platform;
    this.hostBridge = options.hostBridge;
    this.manifestUrl = options.manifestUrl;
    this.fetchImpl = options.fetchImpl;
    this.stagingDir = options.stagingDir;
    this.execPath = options.execPath;
    this.installedAsarPath = options.installedAsarPath;
    this.installedAppPath = options.installedAppPath;
    this.appImagePath = options.appImagePath;
    this.arch = options.arch;
    this.hasDpkg = options.hasDpkg;
    this.currentElectronVersion = options.currentElectronVersion;
    this.verifyBundleSignature = options.verifyBundleSignature;
    this.applyUpdate = options.applyUpdate;
    this.onExitForUpdate = options.onExitForUpdate;
    this.onOpenDownload = options.onOpenDownload;
    this.onRelaunch = options.onRelaunch;
    this.onStateChange = options.onStateChange;
    this.lastInfo = {
      available: false,
      currentVersion: options.currentVersion,
      track: this.prefsStore.getPreferencesSync().track,
      status: 'idle',
    };
  }

  private emitState(): void {
    this.onStateChange?.(this.getState());
  }

  getState(): DesktopUpdateInfo {
    return { ...this.lastInfo, status: this.status };
  }

  getPreferencesSync(): DesktopUpdatePreferences {
    return this.prefsStore.getPreferencesSync();
  }

  startPeriodicChecks(intervalMs: number = UPDATE_CHECK_INTERVAL_MS): void {
    this.stopPeriodicChecks();
    const boundedMs = Math.max(60_000, Math.round(intervalMs));
    const initial = setTimeout(() => {
      void this.checkForUpdates().catch(() => undefined);
    }, 5_000);
    initial.unref?.();
    this.periodicTimer = setInterval(() => {
      void this.checkForUpdates().catch(() => undefined);
    }, boundedMs);
    this.periodicTimer.unref?.();
  }

  stopPeriodicChecks(): void {
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
  }

  async getPreferences(): Promise<DesktopUpdatePreferences> {
    return this.prefsStore.load();
  }

  async setPreferences(patch: Partial<DesktopUpdatePreferences>): Promise<DesktopUpdatePreferences> {
    const next = await this.prefsStore.update(patch);
    this.lastInfo = { ...this.lastInfo, track: next.track };
    this.emitState();
    return next;
  }

  async checkForUpdates(): Promise<DesktopUpdateInfo> {
    if (this.inFlightCheck) {
      return this.inFlightCheck;
    }

    this.inFlightCheck = (async () => {
      const prefs = await this.prefsStore.load();
      this.status = 'checking';
      this.lastInfo = { ...this.lastInfo, track: prefs.track, status: 'checking', error: undefined };
      this.emitState();
      try {
        const { info, manifest } = await fetchUpdateManifestResult({
          currentVersion: this.currentVersion,
          platform: this.platform,
          hostBridge: this.hostBridge,
          track: prefs.track,
          manifestUrl: this.manifestUrl,
          fetchImpl: this.fetchImpl,
          arch: this.arch,
          appImagePath: this.appImagePath,
          hasDpkg: this.hasDpkg,
        });
        this.lastManifest = manifest;
        this.status = info.available ? 'available' : 'idle';
        this.lastInfo = {
          ...info,
          track: prefs.track,
          status: this.status,
          progressPercent: undefined,
          downloadedBytes: undefined,
          totalBytes: undefined,
          usedDelta: undefined,
          updateKind: undefined,
          stagedPath: undefined,
        };
        if (info.available) {
          this.restartDismissed = false;
        }
        this.emitState();
        return this.getState();
      } catch (err) {
        this.status = 'error';
        this.lastInfo = {
          available: false,
          currentVersion: this.currentVersion,
          track: prefs.track,
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
        };
        this.emitState();
        return this.getState();
      } finally {
        this.inFlightCheck = null;
      }
    })();

    return this.inFlightCheck;
  }

  async downloadUpdate(opts?: { autoInstall?: boolean }): Promise<DesktopUpdateInfo> {
    if (this.inFlightDownload) {
      return this.inFlightDownload;
    }

    this.inFlightDownload = (async () => {
      const info = this.lastInfo.available && this.lastManifest ? this.lastInfo : await this.checkForUpdates();
      if (!info.available) {
        return this.getState();
      }

      if (this.stagingDir && this.lastManifest) {
        this.status = 'downloading';
        this.lastInfo = {
          ...info,
          status: 'downloading',
          progressPercent: 0,
          downloadedBytes: 0,
          error: undefined,
        };
        this.emitState();
        try {
          const isWinAsarCandidate =
            this.platform === 'win32' && Boolean(this.lastManifest.asar?.sha256);
          const linuxAppImage =
            this.platform === 'linux'
              ? this.appImagePath ?? (process.platform === 'linux' ? process.env.APPIMAGE : undefined)
              : undefined;
          const linuxHasDpkg =
            this.platform === 'linux'
              ? this.hasDpkg ?? (process.platform === 'linux' ? await detectLinuxHasDpkg() : false)
              : false;
          const linuxArtifact =
            this.platform === 'linux'
              ? resolveLinuxUpdateArtifact(this.lastManifest, {
                  arch: this.arch ?? process.arch,
                  appImagePath: linuxAppImage,
                  hasDpkg: linuxHasDpkg,
                })
              : null;
          const ext =
            this.platform === 'linux'
              ? linuxArtifact?.mode === 'deb'
                ? 'deb'
                : 'AppImage'
              : isWinAsarCandidate
                ? 'bin'
                : 'zip';
          const targetVer = info.latestVersion ?? 'next';
          const outPath = path.join(this.stagingDir, `staged-${targetVer}.${ext}`);
          const baselinePath = path.join(this.stagingDir, 'installed-baseline.zip');
          const installedAppPath =
            this.platform === 'darwin'
              ? this.installedAppPath ?? resolveMacInstalledAppPath(this.execPath)
              : undefined;
          const targetAppPath =
            this.platform === 'darwin'
              ? installedAppPath &&
                !installedAppPath.startsWith('/Volumes/') &&
                !installedAppPath.includes('/AppTranslocation/')
                ? installedAppPath
                : '/Applications/RokBot.app'
              : undefined;
          const staged = await stageDesktopUpdatePackage({
            manifest: this.lastManifest,
            baselinePath,
            outPath,
            platform: this.platform,
            arch: this.arch,
            appImagePath: linuxAppImage,
            hasDpkg: linuxHasDpkg,
            currentElectronVersion: this.currentElectronVersion,
            installedAsarPath: this.installedAsarPath,
            installedAppPath,
            targetAppPath,
            verifyBundleSignature: this.verifyBundleSignature,
            fetchImpl: this.fetchImpl,
            onProgress: (p) => {
              this.status = p.phase;
              this.lastInfo = {
                ...this.lastInfo,
                status: p.phase,
                progressPercent: p.percent,
                downloadedBytes: p.downloadedBytes,
                totalBytes: p.totalBytes,
                usedDelta: p.usedDelta,
                updateKind: p.updateKind,
              };
              this.emitState();
            },
          });
          this.status = 'downloaded';
          this.lastInfo = {
            ...this.lastInfo,
            status: 'downloaded',
            progressPercent: 100,
            usedDelta: staged.usedDelta,
            updateKind: staged.updateKind,
            stagedPath: staged.outPath,
            error: undefined,
          };
          this.emitState();
        } catch (err) {
          this.status = 'error';
          this.lastInfo = {
            ...info,
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          };
          this.emitState();
          throw err;
        }
        if (opts?.autoInstall) {
          await this.quitAndInstall();
        }
        return this.getState();
      }

      // Legacy fallback mode (used when no stagingDir is provided, e.g. unit tests)
      if (info.downloadUrl) {
        this.status = 'downloading';
        this.lastInfo = { ...info, status: 'downloading' };
        this.emitState();
        try {
          await this.onOpenDownload?.(info.downloadUrl);
          this.status = 'downloaded';
          this.lastInfo = { ...info, status: 'downloaded' };
          this.emitState();
        } catch (err) {
          this.status = 'error';
          this.lastInfo = {
            ...info,
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          };
          this.emitState();
          throw err;
        }
      }
      return this.getState();
    })();

    try {
      return await this.inFlightDownload;
    } finally {
      this.inFlightDownload = null;
    }
  }

  async installUpdate(): Promise<void> {
    if (this.stagingDir) {
      await this.downloadUpdate({ autoInstall: true });
      return;
    }
    await this.downloadUpdate();
  }

  dismissRestart(): void {
    this.restartDismissed = true;
  }

  isRestartDismissed(): boolean {
    return this.restartDismissed;
  }

  async quitAndInstall(): Promise<void> {
    if (this.installTriggered) return;
    if (this.inFlightInstall) return this.inFlightInstall;
    this.inFlightInstall = (async () => {
      try {
        if (this.stagingDir) {
          if (this.lastInfo.available && this.status !== 'downloaded') {
            await this.downloadUpdate({ autoInstall: false });
          }
          const stagedPath = this.lastInfo.stagedPath;
          const updateKind = this.lastInfo.updateKind;
          if (this.applyUpdate && stagedPath && updateKind) {
            const targetVersion = this.lastInfo.latestVersion ?? this.currentVersion;
            this.installTriggered = true;
            this.status = 'installing';
            this.lastInfo = { ...this.lastInfo, status: 'installing', progressPercent: 100 };
            this.emitState();
            await this.applyUpdate({
              stagedPath,
              updateKind,
              version: targetVersion,
            });
            await writePendingUpdateToast(this.userDataDir, {
              fromVersion: this.currentVersion,
              toVersion: targetVersion,
              updatedAtMs: Date.now(),
            }).catch(() => undefined);
            if (this.onExitForUpdate) {
              await this.onExitForUpdate();
            } else {
              this.onRelaunch?.();
            }
            return;
          }
        } else if (this.lastInfo.available && this.lastInfo.downloadUrl && this.status !== 'downloaded') {
          await this.downloadUpdate();
        }
        this.installTriggered = true;
        this.onRelaunch?.();
      } catch (err) {
        this.installTriggered = false;
        throw err;
      } finally {
        this.inFlightInstall = null;
      }
    })();
    return this.inFlightInstall;
  }

  /** Called when the app transitions to background/idle; applies update if `autoUpdateWhenIdle` is enabled. */
  async onAppIdle(): Promise<boolean> {
    if (this.inFlightCheck || this.inFlightDownload || this.inFlightInstall || this.installTriggered) {
      return false;
    }
    const prefs = await this.prefsStore.load();
    if (!prefs.autoUpdateWhenIdle || this.restartDismissed) return false;
    if (this.status === 'downloaded') {
      await this.quitAndInstall();
      return true;
    }
    return false;
  }
}
