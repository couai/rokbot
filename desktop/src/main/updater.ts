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
export const ROKBOT_APPLE_TEAM_ID = '33R6USA42W';

const MAC_TEAM_ID_RE = /^[A-Za-z0-9]{4,32}$/;

function assertValidMacTeamId(raw: string): string {
  const trimmed = raw.trim();
  if (!MAC_TEAM_ID_RE.test(trimmed)) {
    throw new Error(`Invalid macOS Apple TeamIdentifier: ${raw}`);
  }
  return trimmed;
}

export function parseMacCodesignIdentity(output: string): {
  authorities: string[];
  teamId?: string;
  isDeveloperId: boolean;
} {
  const authorities: string[] = [];
  const authRe = /^Authority=(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = authRe.exec(output)) !== null) {
    const val = (m[1] ?? '').trim();
    if (val) authorities.push(val);
  }
  const teamMatch = /^TeamIdentifier=(.+)$/m.exec(output);
  const rawTeam = teamMatch?.[1]?.trim();
  const teamId = rawTeam && rawTeam.toLowerCase() !== 'not set' ? rawTeam : undefined;
  const isDeveloperId = authorities.some((a) => a.startsWith('Developer ID Application:'));
  return { authorities, teamId, isDeveloperId };
}

export async function resolveExpectedMacTeamId(options?: {
  expectedTeamId?: string;
  installedAppPath?: string;
  execFileImpl?: (
    file: string,
    args: readonly string[],
    opts?: { maxBuffer?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
}): Promise<string> {
  if (typeof options?.expectedTeamId === 'string' && options.expectedTeamId.trim()) {
    return assertValidMacTeamId(options.expectedTeamId);
  }
  if (
    options?.installedAppPath &&
    (process.platform === 'darwin' || Boolean(options?.execFileImpl))
  ) {
    const execImpl =
      options.execFileImpl ??
      (execFileAsync as unknown as NonNullable<NonNullable<typeof options>['execFileImpl']>);
    try {
      const res = await execImpl('codesign', ['-dv', '--verbose=4', options.installedAppPath], {
        maxBuffer: 8 * 1024 * 1024,
      });
      const parsed = parseMacCodesignIdentity(`${res.stdout ?? ''}\n${res.stderr ?? ''}`);
      if (parsed.isDeveloperId && parsed.teamId && MAC_TEAM_ID_RE.test(parsed.teamId)) {
        return parsed.teamId;
      }
    } catch {
      // Fall back to pinned RokBot Apple Developer ID TeamIdentifier
    }
  }
  return ROKBOT_APPLE_TEAM_ID;
}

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
 * Strictly verifies targetFingerprint and (on darwin) codesign --verify --deep --strict
 * plus Developer ID Application authority & pinned TeamIdentifier.
 */
export async function applyRbBundlePatch(
  installedAppPath: string,
  patchGzPath: string,
  stagedAppPath: string,
  options?: {
    verifySignature?: boolean;
    notarized?: boolean;
    expectedTeamId?: string;
    execFileImpl?: (
      file: string,
      args: readonly string[],
      opts?: { maxBuffer?: number },
    ) => Promise<{ stdout: string; stderr: string }>;
  },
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

    const shouldVerifySig =
      options?.verifySignature !== false &&
      (process.platform === 'darwin' || Boolean(options?.execFileImpl));
    if (shouldVerifySig) {
      const execImpl =
        options?.execFileImpl ??
        (execFileAsync as unknown as NonNullable<NonNullable<typeof options>['execFileImpl']>);
      await execImpl('codesign', ['--verify', '--deep', '--strict', stagedAppPath], {
        maxBuffer: 8 * 1024 * 1024,
      });
      const expectedTeamId = await resolveExpectedMacTeamId({
        expectedTeamId: options?.expectedTeamId,
        installedAppPath,
        execFileImpl: options?.execFileImpl,
      });
      const dvRes = await execImpl('codesign', ['-dv', '--verbose=4', stagedAppPath], {
        maxBuffer: 8 * 1024 * 1024,
      });
      const identity = parseMacCodesignIdentity(`${dvRes.stdout ?? ''}\n${dvRes.stderr ?? ''}`);
      if (!identity.isDeveloperId || identity.teamId !== expectedTeamId) {
        throw new Error(
          `macOS bundle signature publisher mismatch: authority=${identity.authorities.join(', ') || 'none'}, teamId=${identity.teamId ?? 'none'} (expected Developer ID Application with teamId=${expectedTeamId})`,
        );
      }
      try {
        await execImpl('xcrun', ['stapler', 'validate', stagedAppPath], {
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

const TRUSTED_GITHUB_RELEASE_ORIGINS = new Set([
  'https://github.com',
  'https://objects.githubusercontent.com',
  'https://release-assets.githubusercontent.com',
]);

function isExplicitLocalhostHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]';
}

export interface ValidateUpdateUrlOptions {
  allowLocalhostHttp?: boolean;
}

/**
 * Validates that an update manifest or artifact URL uses `https:` (or explicit localhost `http:`
 * when `allowLocalhostHttp` is enabled for local dev/test overrides), carries no embedded credentials,
 * and matches `trustedOrigins` when supplied.
 */
export function validateUpdateDownloadUrl(
  rawUrl: string,
  trustedOrigins?: ReadonlySet<string>,
  options: ValidateUpdateUrlOptions = {},
): URL {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('Update download URL is missing');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid update download URL: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Update download URL must not contain embedded credentials');
  }
  const allowLocalHttp = options.allowLocalhostHttp ?? true;
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp = allowLocalHttp && parsed.protocol === 'http:' && isExplicitLocalhostHostname(parsed.hostname);
  if (!isHttps && !isLocalHttp) {
    throw new Error(`Insecure update download URL protocol: ${parsed.protocol}`);
  }
  if (trustedOrigins && trustedOrigins.size > 0 && !trustedOrigins.has(parsed.origin)) {
    throw new Error(`Untrusted update download origin: ${parsed.origin}`);
  }
  return parsed;
}

function isWindowsPeBinaryPath(filePath: string): boolean {
  const clean = filePath.split(/[?#]/, 1)[0] ?? filePath;
  const lower = clean.toLowerCase();
  return lower.endsWith('.exe') || lower.endsWith('.msi') || lower.endsWith('.dll') || lower.endsWith('.sys');
}

export interface VerifyWindowsAuthenticodeOptions {
  execFileImpl?: (
    file: string,
    args: readonly string[],
    opts?: { env?: NodeJS.ProcessEnv; maxBuffer?: number; windowsHide?: boolean },
  ) => Promise<{ stdout: string; stderr: string }>;
  expectedThumbprints?: readonly string[];
  expectedSubjects?: readonly string[];
  currentExePath?: string;
}

/**
 * Verifies the Windows Authenticode signature and publisher identity on a PE binary/installer
 * using PowerShell `Get-AuthenticodeSignature`. Throws if the signature is missing, untrusted,
 * lacks a SignerCertificate, or fails configured / running-binary publisher identity checks.
 */
export async function verifyWindowsAuthenticodeSignature(
  filePath: string,
  options?: VerifyWindowsAuthenticodeOptions,
): Promise<void> {
  const execImpl =
    options?.execFileImpl ??
    (execFileAsync as unknown as NonNullable<VerifyWindowsAuthenticodeOptions['execFileImpl']>);
  const expectedThumbprints = (options?.expectedThumbprints ?? [])
    .map((t) => t.replace(/[^a-fA-F0-9]/g, '').toUpperCase())
    .filter(Boolean);
  const expectedSubjects = (options?.expectedSubjects ?? [])
    .map((s) => s.trim())
    .filter(Boolean);
  const selfExePath =
    options?.currentExePath !== undefined
      ? options.currentExePath.trim()
      : process.platform === 'win32'
        ? process.execPath
        : '';

  const psExe = path.win32.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const psCmd = [
    "$ErrorActionPreference = 'Stop'",
    '$sig = Get-AuthenticodeSignature -LiteralPath $env:ROKBOT_SIG_TARGET',
    "if (-not $sig -or $sig.Status -ne 'Valid' -or -not $sig.SignerCertificate) {",
    "  $st = if ($sig) { $sig.Status } else { 'Missing' }",
    '  Write-Error "Invalid Windows Authenticode signature ($st)"',
    '  exit 1',
    '}',
    "$tp = ($sig.SignerCertificate.Thumbprint + '').ToUpperInvariant()",
    "$subj = ($sig.SignerCertificate.Subject + '').Trim()",
    'if ($env:ROKBOT_SIG_THUMBPRINTS) {',
    "  $allowedTp = $env:ROKBOT_SIG_THUMBPRINTS.Split(',') | ForEach-Object { $_.Trim().ToUpperInvariant() } | Where-Object { $_ }",
    '  if ($allowedTp.Count -gt 0 -and -not ($allowedTp -contains $tp)) {',
    '    Write-Error "Windows Authenticode certificate thumbprint mismatch ($tp)"',
    '    exit 1',
    '  }',
    '}',
    'if ($env:ROKBOT_SIG_SUBJECTS) {',
    '  $allowedSubj = $env:ROKBOT_SIG_SUBJECTS.Split([char]10) | ForEach-Object { $_.Trim() } | Where-Object { $_ }',
    '  if ($allowedSubj.Count -gt 0 -and -not ($allowedSubj -contains $subj)) {',
    '    Write-Error "Windows Authenticode publisher subject mismatch ($subj)"',
    '    exit 1',
    '  }',
    '}',
    "$selfTp = ''",
    "$selfSubj = ''",
    'if ($env:ROKBOT_SIG_SELF_PATH -and (Test-Path -LiteralPath $env:ROKBOT_SIG_SELF_PATH)) {',
    '  $selfSig = Get-AuthenticodeSignature -LiteralPath $env:ROKBOT_SIG_SELF_PATH',
    "  if ($selfSig -and $selfSig.Status -eq 'Valid' -and $selfSig.SignerCertificate) {",
    "    $selfTp = ($selfSig.SignerCertificate.Thumbprint + '').ToUpperInvariant()",
    "    $selfSubj = ($selfSig.SignerCertificate.Subject + '').Trim()",
    '    if ($tp -ne $selfTp -and $subj -ne $selfSubj) {',
    '      Write-Error "Windows Authenticode publisher mismatch ($subj vs $selfSubj)"',
    '      exit 1',
    '    }',
    '  }',
    '}',
    '@{ status = [string]$sig.Status; thumbprint = $tp; subject = $subj; selfThumbprint = $selfTp; selfSubject = $selfSubj } | ConvertTo-Json -Compress',
  ].join('; ');

  const psEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ROKBOT_SIG_TARGET: filePath,
  };
  if (expectedThumbprints.length > 0) {
    psEnv.ROKBOT_SIG_THUMBPRINTS = expectedThumbprints.join(',');
  }
  if (expectedSubjects.length > 0) {
    psEnv.ROKBOT_SIG_SUBJECTS = expectedSubjects.join('\n');
  }
  if (selfExePath) {
    psEnv.ROKBOT_SIG_SELF_PATH = selfExePath;
  }

  const res = await execImpl(
    psExe,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
    {
      env: psEnv,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    },
  );

  const trimmedOut = (res?.stdout ?? '').trim();
  if (trimmedOut.startsWith('{')) {
    const parsed = JSON.parse(trimmedOut) as {
      status?: string;
      thumbprint?: string;
      subject?: string;
      selfThumbprint?: string;
      selfSubject?: string;
    };
    if (parsed.status !== 'Valid') {
      throw new Error(`Invalid Windows Authenticode signature (${parsed.status ?? 'Missing'})`);
    }
    const tp = typeof parsed.thumbprint === 'string' ? parsed.thumbprint.replace(/[^a-fA-F0-9]/g, '').toUpperCase() : '';
    const subj = typeof parsed.subject === 'string' ? parsed.subject.trim() : '';
    if (!tp && !subj) {
      throw new Error('Windows Authenticode signature is missing SignerCertificate');
    }
    if (expectedThumbprints.length > 0 && !expectedThumbprints.includes(tp)) {
      throw new Error(`Windows Authenticode certificate thumbprint mismatch (${tp || 'none'})`);
    }
    if (expectedSubjects.length > 0 && !expectedSubjects.includes(subj)) {
      throw new Error(`Windows Authenticode publisher subject mismatch (${subj || 'none'})`);
    }
    const selfTp = typeof parsed.selfThumbprint === 'string' ? parsed.selfThumbprint.replace(/[^a-fA-F0-9]/g, '').toUpperCase() : '';
    const selfSubj = typeof parsed.selfSubject === 'string' ? parsed.selfSubject.trim() : '';
    if ((selfTp || selfSubj) && !(selfTp && tp === selfTp) && !(selfSubj && subj === selfSubj)) {
      throw new Error(`Windows Authenticode publisher mismatch (${subj || 'none'} vs ${selfSubj || 'none'})`);
    }
  }
}

function requireSha256Hex(raw: string | undefined, missingMsg: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(trimmed)) {
    throw new Error(missingMsg);
  }
  return trimmed;
}

async function downloadToBufferWithProgress(
  url: string,
  fetchImpl: typeof fetch,
  expectedTotalBytes: number,
  onByteProgress?: (downloadedBytes: number, totalBytes: number, percent: number) => void,
  options?: {
    trustedOrigins?: ReadonlySet<string>;
    expectedUrl?: string;
    allowLocalhostHttp?: boolean;
    signal?: AbortSignal;
  },
): Promise<Buffer> {
  if (options?.signal?.aborted) {
    throw new Error('Update download aborted');
  }
  const urlOpts: ValidateUpdateUrlOptions = { allowLocalhostHttp: options?.allowLocalhostHttp ?? false };
  const validated = validateUpdateDownloadUrl(url, options?.trustedOrigins, urlOpts);
  if (options?.expectedUrl) {
    const expected = validateUpdateDownloadUrl(options.expectedUrl, options?.trustedOrigins, urlOpts);
    if (validated.href !== expected.href) {
      throw new Error(`Update download URL mismatch: expected ${expected.origin}, got ${validated.origin}`);
    }
  }
  const res = await fetchImpl(
    validated.toString(),
    options?.signal ? { signal: options.signal } : undefined,
  );
  if (options?.signal?.aborted) {
    throw new Error('Update download aborted');
  }
  if (res.url) {
    validateUpdateDownloadUrl(res.url, options?.trustedOrigins, urlOpts);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading update`);
  const hdrLen = Number(res.headers?.get?.('content-length') ?? 0);
  const totalBytes = Number.isFinite(hdrLen) && hdrLen > 0 ? hdrLen : expectedTotalBytes;

  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (options?.signal?.aborted) {
      throw new Error('Update download aborted');
    }
    const finalTotal = totalBytes > 0 ? totalBytes : buf.length;
    onByteProgress?.(buf.length, finalTotal, 100);
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let downloaded = 0;
  let lastEmitAt = 0;
  while (true) {
    if (options?.signal?.aborted) {
      await reader.cancel().catch(() => undefined);
      throw new Error('Update download aborted');
    }
    const { value, done } = await reader.read();
    if (done) break;
    if (options?.signal?.aborted) {
      await reader.cancel().catch(() => undefined);
      throw new Error('Update download aborted');
    }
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

function resolvePeStagePath(outPath: string, fullUrl: string): string {
  const cleanUrl = fullUrl.split(/[?#]/, 1)[0] ?? fullUrl;
  const extMatch = /\.(exe|msi)$/i.exec(cleanUrl);
  const targetExt = extMatch ? `.${extMatch[1]!.toLowerCase()}` : '.exe';
  if (outPath.toLowerCase().endsWith(targetExt)) return outPath;
  const parsed = path.parse(outPath);
  return path.join(parsed.dir, `${parsed.name}${targetExt}`);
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
  execPath?: string;
  expectedTeamId?: string;
  verifyBundleSignature?: boolean;
  verifyWindowsSignature?: boolean;
  verifyWindowsSignatureImpl?: (filePath: string) => Promise<void>;
  expectedWindowsThumbprints?: readonly string[];
  expectedWindowsSubjects?: readonly string[];
  allowLocalhostHttp?: boolean;
  trustedOrigins?: Iterable<string>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (p: StageProgressPayload) => void;
}): Promise<{
  usedDelta: boolean;
  updateKind: DesktopUpdateKind;
  downloadBytes: number;
  sha256: string;
  outPath: string;
}> {
  if (
    options.platform === 'darwin' &&
    typeof options.manifest.teamId === 'string' &&
    options.manifest.teamId.trim()
  ) {
    const expectedTeamId = await resolveExpectedMacTeamId({
      expectedTeamId: options.expectedTeamId,
      installedAppPath: options.installedAppPath,
    });
    if (options.manifest.teamId.trim() !== expectedTeamId) {
      throw new Error(
        `Untrusted macOS update manifest teamId: ${options.manifest.teamId.trim()} (expected ${expectedTeamId})`,
      );
    }
  }
  const f = options.fetchImpl ?? globalThis.fetch;
  const trustedOrigins: Set<string> | undefined = options.trustedOrigins
    ? new Set(options.trustedOrigins)
    : (() => {
        const derived = new Set<string>();
        const primaryCandidates = [
          options.manifest.zipUrl,
          options.manifest.appImageUrl,
          options.manifest.debUrl,
          options.manifest.arm64?.appImageUrl,
          options.manifest.arm64?.debUrl,
          options.manifest.asar?.gzUrl,
          options.manifest.installerUrl,
          options.manifest.exeUrl,
          options.manifest.portableUrl,
          options.manifest.downloadUrl,
          options.manifest.url,
        ];
        for (const candidate of primaryCandidates) {
          if (!candidate) continue;
          try {
            derived.add(new URL(candidate).origin);
          } catch {
            // ignore
          }
        }
        return derived.size > 0 ? derived : undefined;
      })();
  const dlOpts = {
    trustedOrigins,
    allowLocalhostHttp: options.allowLocalhostHttp ?? false,
    signal: options.signal,
  };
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
        const expectedPatchSha = requireSha256Hex(
          match.sha256,
          'RBBUNDLE1 manifest entry is missing required sha256',
        );
        const expectedTargetFp = requireSha256Hex(
          match.targetFingerprint,
          'RBBUNDLE1 manifest entry is missing required targetFingerprint',
        );
        const ts = Date.now();
        const rand = crypto.randomBytes(6).toString('hex');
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
        await fs.mkdir(path.dirname(options.outPath), { recursive: true, mode: 0o700 });
        patchGzPath = path.join(path.dirname(options.outPath), `bundle-patch-${ts}-${rand}.rbbundle.gz`);
        stagedAppPath = path.join(stageParentDir, `.RokBot-update-${ts}-${rand}.app`);

        const patchBuf = await downloadToBufferWithProgress(
          match.url,
          f,
          match.size || 0,
          (dl, tot, pct) => emit('downloading', dl, tot, pct, true, 'bundle-delta'),
          { ...dlOpts, expectedUrl: match.url },
        );
        emit('verifying', patchBuf.length, match.size || patchBuf.length, 100, true, 'bundle-delta');

        const patchSha = crypto.createHash('sha256').update(patchBuf).digest('hex');
        if (patchSha !== expectedPatchSha) {
          throw new Error('Downloaded RBBUNDLE1 SHA-256 mismatch');
        }
        await fs.writeFile(patchGzPath, patchBuf, { mode: 0o600 });
        const applied = await applyRbBundlePatch(options.installedAppPath, patchGzPath, stagedAppPath, {
          verifySignature: options.verifyBundleSignature,
          notarized: options.manifest.notarized,
          expectedTeamId: options.expectedTeamId,
        });
        if (applied.targetFingerprint !== expectedTargetFp) {
          throw new Error('Reconstructed bundle fingerprint mismatch');
        }
        if (options.signal?.aborted) {
          throw new Error('Update download aborted');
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
    } catch (err) {
      if (patchGzPath) await fs.unlink(patchGzPath).catch(() => undefined);
      if (stagedAppPath) await fs.rm(stagedAppPath, { recursive: true, force: true }).catch(() => undefined);
      if (options.signal?.aborted) throw err;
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
    const targetAsarSha = requireSha256Hex(
      asarBundle.sha256,
      'asar update manifest is missing valid sha256',
    );
    // 1) RBDELTA1 asar-delta
    if (options.installedAsarPath && Array.isArray(asarBundle.deltas) && asarBundle.deltas.length > 0) {
      try {
        const baseAsarBuf = await fs.readFile(options.installedAsarPath);
        const baseAsarSha = crypto.createHash('sha256').update(baseAsarBuf).digest('hex');
        const match = asarBundle.deltas.find(
          (d) => (d.fromSha256 ?? d.baseSha256 ?? '').toLowerCase() === baseAsarSha && Boolean(d.url),
        );
        if (match) {
          const matchSha = requireSha256Hex(
            match.sha256,
            'asar-delta manifest entry is missing required sha256',
          );
          const deltaBuf = await downloadToBufferWithProgress(
            match.url,
            f,
            match.size || 0,
            (dl, tot, pct) => emit('downloading', dl, tot, pct, true, 'asar-delta'),
            { ...dlOpts, expectedUrl: match.url },
          );
          emit('verifying', deltaBuf.length, match.size || deltaBuf.length, 100, true, 'asar-delta');
          const deltaSha = crypto.createHash('sha256').update(deltaBuf).digest('hex');
          if (deltaSha === matchSha) {
            const recon = applyRbDeltaBuffer(baseAsarBuf, deltaBuf);
            const reconSha = crypto.createHash('sha256').update(recon).digest('hex');
            if (reconSha === targetAsarSha) {
              await fs.mkdir(path.dirname(options.outPath), { recursive: true, mode: 0o700 });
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
      } catch (err) {
        if (options.signal?.aborted) throw err;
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
          { ...dlOpts, expectedUrl: asarBundle.gzUrl },
        );
        emit('verifying', gzBuf.length, asarBundle.gzSize || gzBuf.length, 100, true, 'asar-full');
        if (asarBundle.gzSha256) {
          const expectedGzSha = requireSha256Hex(
            asarBundle.gzSha256,
            'asar-full gzSha256 is invalid',
          );
          const gzSha = crypto.createHash('sha256').update(gzBuf).digest('hex');
          if (gzSha !== expectedGzSha) {
            throw new Error('Downloaded app.asar.gz SHA-256 mismatch');
          }
        }
        const rawAsar = zlib.gunzipSync(gzBuf);
        const rawSha = crypto.createHash('sha256').update(rawAsar).digest('hex');
        if (rawSha !== targetAsarSha) {
          throw new Error('Reconstructed app.asar SHA-256 mismatch');
        }
        if (options.signal?.aborted) throw new Error('Update download aborted');
        await fs.mkdir(path.dirname(options.outPath), { recursive: true, mode: 0o700 });
        await fs.writeFile(options.outPath, rawAsar);
        return {
          usedDelta: true,
          updateKind: 'asar-full',
          downloadBytes: gzBuf.length,
          sha256: rawSha,
          outPath: options.outPath,
        };
      } catch (err) {
        if (options.signal?.aborted) throw err;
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
    const expectedSha = requireSha256Hex(
      artifact.sha256,
      artifact.mode === 'deb'
        ? 'Linux .deb update manifest is missing required debSha256'
        : 'Linux AppImage update manifest is missing required appImageSha256',
    );

    if (
      artifact.mode === 'appimage' &&
      appImagePath &&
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
          const matchSha = requireSha256Hex(
            match.sha256,
            'AppImage delta manifest entry is missing required sha256',
          );
          const deltaBuf = await downloadToBufferWithProgress(
            match.url,
            f,
            match.size || 0,
            (dl, tot, pct) => emit('downloading', dl, tot, pct, true, 'appimage-delta'),
            { ...dlOpts, expectedUrl: match.url },
          );
          emit('verifying', deltaBuf.length, match.size || deltaBuf.length, 100, true, 'appimage-delta');
          const deltaSha = crypto.createHash('sha256').update(deltaBuf).digest('hex');
          if (deltaSha === matchSha) {
            const recon = applyRbDeltaBuffer(baseBuf, deltaBuf);
            const reconSha = crypto.createHash('sha256').update(recon).digest('hex');
            if (reconSha === expectedSha) {
              await fs.mkdir(path.dirname(options.outPath), { recursive: true, mode: 0o700 });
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
      } catch (err) {
        if (options.signal?.aborted) throw err;
        // Fall through cleanly to full AppImage download
      }
    }

    const updateKind: DesktopUpdateKind = artifact.mode === 'deb' ? 'deb-full' : 'appimage-full';
    const pkgBuf = await downloadToBufferWithProgress(
      artifact.url,
      f,
      artifact.size || 0,
      (dl, tot, pct) => emit('downloading', dl, tot, pct, false, updateKind),
      { ...dlOpts, expectedUrl: artifact.url },
    );
    emit('verifying', pkgBuf.length, artifact.size || pkgBuf.length, 100, false, updateKind);
    const pkgSha = crypto.createHash('sha256').update(pkgBuf).digest('hex');
    if (pkgSha !== expectedSha) {
      throw new Error(`Downloaded Linux ${artifact.mode} SHA-256 mismatch`);
    }
    await fs.mkdir(path.dirname(options.outPath), { recursive: true, mode: 0o700 });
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
  const targetShaRaw = options.manifest.sha256;
  if (options.baselinePath && targetShaRaw && Array.isArray(options.manifest.deltas)) {
    try {
      const targetSha = requireSha256Hex(
        targetShaRaw,
        'Update manifest is missing required sha256 checksum',
      );
      const baseBuf = await fs.readFile(options.baselinePath);
      const baseSha = crypto.createHash('sha256').update(baseBuf).digest('hex');
      const match = options.manifest.deltas.find(
        (d) => (d.fromSha256 ?? d.baseSha256 ?? '').toLowerCase() === baseSha && Boolean(d.url),
      );
      if (match) {
        const matchSha = requireSha256Hex(
          match.sha256,
          'ZIP delta manifest entry is missing required sha256',
        );
        const deltaBuf = await downloadToBufferWithProgress(
          match.url,
          f,
          match.size || 0,
          (dl, tot, pct) => emit('downloading', dl, tot, pct, true, 'zip-delta'),
          { ...dlOpts, expectedUrl: match.url },
        );
        emit('verifying', deltaBuf.length, match.size || deltaBuf.length, 100, true, 'zip-delta');
        const deltaSha = crypto.createHash('sha256').update(deltaBuf).digest('hex');
        if (deltaSha === matchSha) {
          const recon = applyRbDeltaBuffer(baseBuf, deltaBuf);
          const reconSha = crypto.createHash('sha256').update(recon).digest('hex');
          if (reconSha === targetSha) {
            const zipOutPath = resolveZipStagePath(options.outPath, options.platform);
            await fs.mkdir(path.dirname(zipOutPath), { recursive: true, mode: 0o700 });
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
    } catch (err) {
      if (options.signal?.aborted) throw err;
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
  const isPePkg = options.platform === 'win32' && isWindowsPeBinaryPath(fullUrl);
  const pkgOutPath = isPePkg
    ? resolvePeStagePath(options.outPath, fullUrl)
    : resolveZipStagePath(options.outPath, options.platform);
  const pkgKind: DesktopUpdateKind = isPePkg ? 'installer' : 'zip-full';
  const targetSha = requireSha256Hex(
    options.manifest.sha256,
    'Update manifest is missing required sha256 checksum',
  );
  const fullBuf = await downloadToBufferWithProgress(
    fullUrl,
    f,
    options.manifest.size || 0,
    (dl, tot, pct) => emit('downloading', dl, tot, pct, false, pkgKind),
    { ...dlOpts, expectedUrl: fullUrl },
  );
  emit('verifying', fullBuf.length, options.manifest.size || fullBuf.length, 100, false, pkgKind);
  const fullSha = crypto.createHash('sha256').update(fullBuf).digest('hex');
  if (fullSha !== targetSha) {
    throw new Error('Downloaded update SHA-256 mismatch');
  }
  await fs.mkdir(path.dirname(pkgOutPath), { recursive: true, mode: 0o700 });
  if (options.signal?.aborted) {
    throw new Error('Update download aborted');
  }
  await fs.writeFile(pkgOutPath, fullBuf);
  if (options.signal?.aborted) {
    await fs.unlink(pkgOutPath).catch(() => undefined);
    throw new Error('Update download aborted');
  }
  if (
    isPePkg &&
    options.verifyWindowsSignature !== false &&
    (process.platform === 'win32' || options.verifyWindowsSignatureImpl)
  ) {
    try {
      await (
        options.verifyWindowsSignatureImpl ??
        ((p: string) =>
          verifyWindowsAuthenticodeSignature(p, {
            currentExePath: options.execPath,
            expectedThumbprints: options.expectedWindowsThumbprints,
            expectedSubjects: options.expectedWindowsSubjects,
          }))
      )(pkgOutPath);
    } catch (err) {
      await fs.unlink(pkgOutPath).catch(() => undefined);
      throw err;
    }
  }
  return {
    usedDelta: false,
    updateKind: pkgKind,
    downloadBytes: fullBuf.length,
    sha256: fullSha,
    outPath: pkgOutPath,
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
    `  On Error Resume Next`,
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
    `  On Error Resume Next`,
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
    `  On Error Resume Next`,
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
    `  On Error Resume Next`,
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
    'Dim fso, sh, stagedPath, targetPath, backupPath, unKey, verStr, displayName, tries, ok, backupOk',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set sh = CreateObject("WScript.Shell")',
    `stagedPath = ${toVbsStringExpr(params.stagedAsarPath)}`,
    `targetPath = ${toVbsStringExpr(targetAsar)}`,
    `backupPath = ${toVbsStringExpr(backupAsar)}`,
    `unKey = ${toVbsStringExpr(unKey)}`,
    `verStr = ${toVbsStringExpr(params.version)}`,
    `displayName = ${toVbsStringExpr(`RokBot ${params.version}`)}`,
    ...buildVbsWaitAndTerminateBlock(params.parentPid, exePath, params.installDir),
    'backupOk = True',
    'If fso.FileExists(targetPath) Then',
    '  backupOk = False',
    '  For tries = 1 To 10',
    '    Err.Clear',
    '    fso.CopyFile targetPath, backupPath, True',
    '    If Err.Number = 0 And fso.FileExists(backupPath) Then',
    '      backupOk = True',
    '      Exit For',
    '    End If',
    '    WScript.Sleep 300',
    '  Next',
    'End If',
    'ok = False',
    'If backupOk Then',
    '  For tries = 1 To 15',
    '    Err.Clear',
    '    fso.CopyFile stagedPath, targetPath, True',
    '    If Err.Number = 0 Then',
    '      ok = True',
    '      Exit For',
    '    End If',
    '    WScript.Sleep 500',
    '  Next',
    'End If',
    'If ok Then',
    '  If fso.FileExists(backupPath) Then fso.DeleteFile backupPath, True',
    '  sh.RegWrite unKey & "DisplayVersion", verStr, "REG_SZ"',
    '  sh.RegWrite unKey & "DisplayName", displayName, "REG_SZ"',
    'Else',
    '  If backupOk And fso.FileExists(backupPath) Then',
    '    Err.Clear',
    '    fso.CopyFile backupPath, targetPath, True',
    '    If Err.Number = 0 Then fso.DeleteFile backupPath, True',
    '  End If',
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
  verifySignature?: boolean;
}): string {
  const exeName = params.exeName ?? 'RokBot.exe';
  const exePath = path.win32.join(params.installDir, exeName);
  const unKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WIN_UNINSTALL_GUID}\\`;
  const verifySig = params.verifySignature !== false;
  const backupDir = `${params.extractDir}.bak`;
  const psCommands = [
    "$ErrorActionPreference = 'Stop'",
    'if (Test-Path -LiteralPath $env:ROKBOT_EXTRACT) { Remove-Item -LiteralPath $env:ROKBOT_EXTRACT -Recurse -Force }',
    'if (Test-Path -LiteralPath $env:ROKBOT_BACKUP) { Remove-Item -LiteralPath $env:ROKBOT_BACKUP -Recurse -Force }',
    'try { Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:ROKBOT_ZIP, $env:ROKBOT_EXTRACT) } catch { if (Test-Path -LiteralPath $env:ROKBOT_EXTRACT) { Remove-Item -LiteralPath $env:ROKBOT_EXTRACT -Recurse -Force }; Expand-Archive -LiteralPath $env:ROKBOT_ZIP -DestinationPath $env:ROKBOT_EXTRACT -Force }',
    ...(verifySig
      ? [
          '$exeTarget = Join-Path $env:ROKBOT_EXTRACT $env:ROKBOT_EXE_NAME',
          'if (-not (Test-Path -LiteralPath $exeTarget)) { exit 2 }',
          '$sig = Get-AuthenticodeSignature -LiteralPath $exeTarget',
          "if (-not $sig -or $sig.Status -ne 'Valid' -or -not $sig.SignerCertificate) { exit 3 }",
          'if ($env:ROKBOT_SELF_EXE -and (Test-Path -LiteralPath $env:ROKBOT_SELF_EXE)) {',
          '  $selfSig = Get-AuthenticodeSignature -LiteralPath $env:ROKBOT_SELF_EXE',
          "  if ($selfSig -and $selfSig.Status -eq 'Valid' -and $selfSig.SignerCertificate) {",
          '    if ($sig.SignerCertificate.Thumbprint -ne $selfSig.SignerCertificate.Thumbprint -and $sig.SignerCertificate.Subject -ne $selfSig.SignerCertificate.Subject) { exit 4 }',
          '  }',
          '}',
        ]
      : []),
    "$extractRoot = (Get-Item -LiteralPath $env:ROKBOT_EXTRACT).FullName.TrimEnd('\\','/')",
    'Get-ChildItem -LiteralPath $extractRoot -Recurse -File | ForEach-Object {',
    "  $rel = $_.FullName.Substring($extractRoot.Length).TrimStart('\\','/')",
    '  $dstExisting = Join-Path $env:ROKBOT_INSTALL $rel',
    '  if (Test-Path -LiteralPath $dstExisting) {',
    '    $bakTarget = Join-Path $env:ROKBOT_BACKUP $rel',
    '    $bakParent = Split-Path -Parent $bakTarget',
    '    if (-not (Test-Path -LiteralPath $bakParent)) { New-Item -ItemType Directory -Path $bakParent -Force | Out-Null }',
    '    [System.IO.File]::Copy($dstExisting, $bakTarget, $true)',
    '  }',
    '}',
    '& robocopy $env:ROKBOT_EXTRACT $env:ROKBOT_INSTALL /E /NFL /NDL /NJH /NJS /R:6 /W:1 | Out-Null',
    '$rc = $LASTEXITCODE',
    'if ($rc -ge 8) { if (Test-Path -LiteralPath $env:ROKBOT_BACKUP) { & robocopy $env:ROKBOT_BACKUP $env:ROKBOT_INSTALL /E /NFL /NDL /NJH /NJS /R:6 /W:1 | Out-Null; Remove-Item -LiteralPath $env:ROKBOT_BACKUP -Recurse -Force -ErrorAction SilentlyContinue }; $global:LASTEXITCODE = $rc }',
    'if ($LASTEXITCODE -ge 8) { exit $LASTEXITCODE }',
    'if (Test-Path -LiteralPath $env:ROKBOT_BACKUP) { Remove-Item -LiteralPath $env:ROKBOT_BACKUP -Recurse -Force -ErrorAction SilentlyContinue }',
    'exit 0',
  ].join('; ');
  return [
    'Option Explicit',
    'Dim fso, sh, procEnv, stagedPath, zipPath, extractDir, backupDir, installDir, baselinePath, unKey, verStr, displayName, exeNameVal, psExe, psCmd, psExit',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set sh = CreateObject("WScript.Shell")',
    `stagedPath = ${toVbsStringExpr(params.stagedZipPath)}`,
    `extractDir = ${toVbsStringExpr(params.extractDir)}`,
    `backupDir = ${toVbsStringExpr(backupDir)}`,
    `installDir = ${toVbsStringExpr(params.installDir)}`,
    `baselinePath = ${toVbsStringExpr(params.baselineZipPath)}`,
    `unKey = ${toVbsStringExpr(unKey)}`,
    `verStr = ${toVbsStringExpr(params.version)}`,
    `displayName = ${toVbsStringExpr(`RokBot ${params.version}`)}`,
    `exeNameVal = ${toVbsStringExpr(exeName)}`,
    `psCmd = ${toVbsStringExpr(psCommands)}`,
    'Sub SafeDeleteFile(p)',
    '  On Error Resume Next',
    '  If fso.FileExists(p) Then fso.DeleteFile p, True',
    'End Sub',
    'Sub SafeDeleteFolder(p)',
    '  On Error Resume Next',
    '  If fso.FolderExists(p) Then fso.DeleteFolder p, True',
    'End Sub',
    ...buildVbsWaitAndTerminateBlock(params.parentPid, exePath, params.installDir),
    'zipPath = stagedPath',
    'If LCase(fso.GetExtensionName(stagedPath)) <> "zip" And fso.FileExists(stagedPath) Then',
    '  zipPath = stagedPath & ".zip"',
    '  SafeDeleteFile zipPath',
    '  fso.MoveFile stagedPath, zipPath',
    'End If',
    'SafeDeleteFolder extractDir',
    'SafeDeleteFolder backupDir',
    'psExit = 1',
    'If fso.FileExists(zipPath) Then',
    '  Set procEnv = sh.Environment("PROCESS")',
    '  procEnv("ROKBOT_ZIP") = zipPath',
    '  procEnv("ROKBOT_EXTRACT") = extractDir',
    '  procEnv("ROKBOT_BACKUP") = backupDir',
    '  procEnv("ROKBOT_INSTALL") = installDir',
    '  procEnv("ROKBOT_EXE_NAME") = exeNameVal',
    `  procEnv("ROKBOT_SELF_EXE") = ${toVbsStringExpr(exePath)}`,
    '  psExe = sh.ExpandEnvironmentStrings("%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")',
    '  psExit = sh.Run("""" & psExe & """ -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command """ & psCmd & """", 0, True)',
    '  If psExit = 0 Then',
    '    fso.CopyFile zipPath, baselinePath, True',
    '    sh.RegWrite unKey & "DisplayVersion", verStr, "REG_SZ"',
    '    sh.RegWrite unKey & "DisplayName", displayName, "REG_SZ"',
    '  End If',
    'End If',
    'SafeDeleteFile zipPath',
    'If zipPath <> stagedPath Then SafeDeleteFile stagedPath',
    'SafeDeleteFolder backupDir',
    'SafeDeleteFolder extractDir',
    'sh.Run """" & exePath & """", 1, False',
    'SafeDeleteFile WScript.ScriptFullName',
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
  const safeVer = params.version.replace(/[^A-Za-z0-9._+-]/g, '_') || '0.0.0';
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
    `  reg add "${unKey}" /v DisplayVersion /t REG_SZ /d "${safeVer}" /f >NUL 2>&1`,
    `  reg add "${unKey}" /v DisplayName /t REG_SZ /d "RokBot ${safeVer}" /f >NUL 2>&1`,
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
  verifySignature?: boolean;
}): string {
  const exeName = params.exeName ?? 'RokBot.exe';
  const exePath = path.win32.join(params.installDir, exeName);
  const unKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${WIN_UNINSTALL_GUID}`;
  const safeVer = params.version.replace(/[^A-Za-z0-9._+-]/g, '_') || '0.0.0';
  const verifySig = params.verifySignature !== false;
  const backupDir = `${params.extractDir}.bak`;
  const psExtractAndVerify = [
    "$ErrorActionPreference = 'Stop'",
    'if (Test-Path -LiteralPath $env:EXTRACT) { Remove-Item -LiteralPath $env:EXTRACT -Recurse -Force }',
    'if (Test-Path -LiteralPath $env:BACKUP) { Remove-Item -LiteralPath $env:BACKUP -Recurse -Force }',
    'try { Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:STAGED, $env:EXTRACT) } catch { if (Test-Path -LiteralPath $env:EXTRACT) { Remove-Item -LiteralPath $env:EXTRACT -Recurse -Force }; Expand-Archive -LiteralPath $env:STAGED -DestinationPath $env:EXTRACT -Force }',
    ...(verifySig
      ? [
          '$exeTarget = Join-Path $env:EXTRACT $env:EXE_NAME',
          'if (-not (Test-Path -LiteralPath $exeTarget)) { exit 2 }',
          '$sig = Get-AuthenticodeSignature -LiteralPath $exeTarget',
          "if (-not $sig -or $sig.Status -ne 'Valid' -or -not $sig.SignerCertificate) { exit 3 }",
          'if ($env:EXE -and (Test-Path -LiteralPath $env:EXE)) {',
          '  $selfSig = Get-AuthenticodeSignature -LiteralPath $env:EXE',
          "  if ($selfSig -and $selfSig.Status -eq 'Valid' -and $selfSig.SignerCertificate) {",
          '    if ($sig.SignerCertificate.Thumbprint -ne $selfSig.SignerCertificate.Thumbprint -and $sig.SignerCertificate.Subject -ne $selfSig.SignerCertificate.Subject) { exit 4 }',
          '  }',
          '}',
        ]
      : []),
    "$extractRoot = (Get-Item -LiteralPath $env:EXTRACT).FullName.TrimEnd('\\','/')",
    'Get-ChildItem -LiteralPath $extractRoot -Recurse -File | ForEach-Object {',
    "  $rel = $_.FullName.Substring($extractRoot.Length).TrimStart('\\','/')",
    '  $dstExisting = Join-Path $env:INSTALL $rel',
    '  if (Test-Path -LiteralPath $dstExisting) {',
    '    $bakTarget = Join-Path $env:BACKUP $rel',
    '    $bakParent = Split-Path -Parent $bakTarget',
    '    if (-not (Test-Path -LiteralPath $bakParent)) { New-Item -ItemType Directory -Path $bakParent -Force | Out-Null }',
    '    [System.IO.File]::Copy($dstExisting, $bakTarget, $true)',
    '  }',
    '}',
  ].join('; ');
  return [
    '@echo off',
    'chcp 65001 >nul',
    'setlocal enabledelayedexpansion',
    `set "PARENT_PID=${params.parentPid}"`,
    `set "STAGED=${params.stagedZipPath}"`,
    `set "EXTRACT=${params.extractDir}"`,
    `set "BACKUP=${backupDir}"`,
    `set "INSTALL=${params.installDir}"`,
    `set "BASELINE=${params.baselineZipPath}"`,
    `set "EXE=${exePath}"`,
    `set "EXE_NAME=${exeName}"`,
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
    'if exist "%BACKUP%" rmdir /S /Q "%BACKUP%" >NUL 2>&1',
    `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${psExtractAndVerify}"`,
    'if errorlevel 1 goto update_failed',
    'robocopy "%EXTRACT%" "%INSTALL%" /E /NFL /NDL /NJH /NJS /R:6 /W:1 >NUL',
    'if errorlevel 8 goto update_failed',
    'if exist "%BACKUP%" rmdir /S /Q "%BACKUP%" >NUL 2>&1',
    'copy /Y "%STAGED%" "%BASELINE%" >NUL 2>&1',
    `reg add "${unKey}" /v DisplayVersion /t REG_SZ /d "${safeVer}" /f >NUL 2>&1`,
    `reg add "${unKey}" /v DisplayName /t REG_SZ /d "RokBot ${safeVer}" /f >NUL 2>&1`,
    'if exist "%EXTRACT%" rmdir /S /Q "%EXTRACT%" >NUL 2>&1',
    'del /F /Q "%STAGED%" >NUL 2>&1',
    'start "" "%EXE%"',
    'del "%~f0" >NUL 2>&1',
    'goto :eof',
    ':update_failed',
    'if exist "%BACKUP%" robocopy "%BACKUP%" "%INSTALL%" /E /NFL /NDL /NJH /NJS /R:6 /W:1 >NUL 2>&1',
    'if exist "%BACKUP%" rmdir /S /Q "%BACKUP%" >NUL 2>&1',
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
  expectedTeamId?: string;
}): string {
  const prevApp = `${params.targetAppPath}.prev`;
  const expectedTeamId = params.expectedTeamId ? assertValidMacTeamId(params.expectedTeamId) : ROKBOT_APPLE_TEAM_ID;
  if (params.updateKind === 'bundle-delta') {
    return [
      '#!/bin/sh',
      'set -u',
      `PARENT_PID=${shQuote(String(params.parentPid))}`,
      `STAGED=${shQuote(params.stagedZipPath)}`,
      `TARGET=${shQuote(params.targetAppPath)}`,
      `PREV=${shQuote(prevApp)}`,
      `BASELINE=${shQuote(params.baselineZipPath)}`,
      `EXPECTED_TEAM=${shQuote(expectedTeamId)}`,
      'i=0',
      'while [ "$i" -lt 15 ] && kill -0 "$PARENT_PID" 2>/dev/null; do',
      '  sleep 1',
      '  i=$((i + 1))',
      'done',
      'rm -rf "$PREV"',
      'if [ -d "$STAGED" ] && codesign --verify --deep --strict "$STAGED" >/dev/null 2>&1 && { CS_INFO=$(codesign -dv --verbose=4 "$STAGED" 2>&1) && printf \'%s\\n\' "$CS_INFO" | grep -q \'^Authority=Developer ID Application:\' && printf \'%s\\n\' "$CS_INFO" | grep -q "^TeamIdentifier=$EXPECTED_TEAM$"; }; then',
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
    `EXPECTED_TEAM=${shQuote(expectedTeamId)}`,
    'i=0',
    'while [ "$i" -lt 15 ] && kill -0 "$PARENT_PID" 2>/dev/null; do',
    '  sleep 1',
    '  i=$((i + 1))',
    'done',
    'rm -rf "$EXTRACT" "$PREV"',
    'mkdir -p "$EXTRACT"',
    'if ditto -xk "$STAGED" "$EXTRACT" && [ -d "$EXTRACT/RokBot.app" ] && codesign --verify --deep --strict "$EXTRACT/RokBot.app" >/dev/null 2>&1 && { CS_INFO=$(codesign -dv --verbose=4 "$EXTRACT/RokBot.app" 2>&1) && printf \'%s\\n\' "$CS_INFO" | grep -q \'^Authority=Developer ID Application:\' && printf \'%s\\n\' "$CS_INFO" | grep -q "^TeamIdentifier=$EXPECTED_TEAM$"; }; then',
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

/**
 * Writes an updater helper script into a `0o700` private directory using a cryptographic nonce
 * and exclusive creation (`O_EXCL` / `flag: 'wx'`) so shared `os.tmpdir()` races cannot hijack it.
 */
export async function writePrivateUpdateScript(
  stagingDir: string,
  ext: 'vbs' | 'sh',
  buildContent: (nonce: string) => string,
): Promise<{ scriptPath: string; nonce: string }> {
  await fs.mkdir(stagingDir, { recursive: true, mode: 0o700 });
  await fs.chmod(stagingDir, 0o700).catch(() => undefined);
  const nonce = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
  const scriptPath = path.join(stagingDir, `rokbot-update-${nonce}.${ext}`);
  await fs.writeFile(scriptPath, buildContent(nonce), { encoding: 'utf8', mode: 0o700, flag: 'wx' });
  return { scriptPath, nonce };
}

export function buildWindowsInstallerUpdateVbs(params: {
  parentPid: number;
  stagedInstallerPath: string;
  installDir: string;
  exeName?: string;
}): string {
  const exeName = params.exeName ?? 'RokBot.exe';
  const exePath = path.win32.join(params.installDir, exeName);
  const isMsi = params.stagedInstallerPath.split(/[?#]/, 1)[0]!.toLowerCase().endsWith('.msi');
  return [
    'Option Explicit',
    'Dim fso, sh, stagedPath, msiExe, installExit',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set sh = CreateObject("WScript.Shell")',
    `stagedPath = ${toVbsStringExpr(params.stagedInstallerPath)}`,
    'Sub SafeDeleteFile(p)',
    '  On Error Resume Next',
    '  If fso.FileExists(p) Then fso.DeleteFile p, True',
    'End Sub',
    ...buildVbsWaitAndTerminateBlock(params.parentPid, exePath, params.installDir),
    'installExit = 1',
    'If fso.FileExists(stagedPath) Then',
    ...(isMsi
      ? [
          '  msiExe = sh.ExpandEnvironmentStrings("%SystemRoot%\\System32\\msiexec.exe")',
          '  On Error Resume Next',
          '  installExit = sh.Run("""" & msiExe & """ /i """ & stagedPath & """ /qn /norestart", 0, True)',
          '  If Err.Number <> 0 Then',
          '    installExit = Err.Number',
          '    Err.Clear',
          '  End If',
          '  On Error GoTo 0',
        ]
      : [
          '  On Error Resume Next',
          '  installExit = sh.Run("""" & stagedPath & """ /S", 0, True)',
          '  If Err.Number <> 0 Then',
          '    installExit = Err.Number',
          '    Err.Clear',
          '  End If',
          '  On Error GoTo 0',
        ]),
    '  If installExit = 0 Or installExit = 3010 Then SafeDeleteFile stagedPath',
    'End If',
    'If fso.FileExists(exePath) Then',
    '  On Error Resume Next',
    '  sh.Run """" & exePath & """", 1, False',
    '  On Error GoTo 0',
    'End If',
    'SafeDeleteFile WScript.ScriptFullName',
    '',
  ].join('\r\n');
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
  expectedTeamId?: string;
  verifyWindowsSignature?: boolean;
  verifyWindowsSignatureImpl?: (filePath: string) => Promise<void>;
  expectedWindowsThumbprints?: readonly string[];
  expectedWindowsSubjects?: readonly string[];
  spawnImpl?: typeof spawn;
}): Promise<void> {
  await fs.mkdir(params.stagingDir, { recursive: true, mode: 0o700 });
  await fs.chmod(params.stagingDir, 0o700).catch(() => undefined);
  const baselineZipPath = path.join(params.stagingDir, 'installed-baseline.zip');
  const spawnFn = params.spawnImpl ?? spawn;

  if (params.platform === 'win32') {
    const installDir = path.dirname(params.execPath);
    const isAsarUpdate = params.updateKind === 'asar-delta' || params.updateKind === 'asar-full';
    const isPeInstaller =
      params.updateKind === 'installer' || isWindowsPeBinaryPath(params.stagedPath);
    if (isPeInstaller) {
      if (
        params.verifyWindowsSignature !== false &&
        (process.platform === 'win32' || params.verifyWindowsSignatureImpl)
      ) {
        await (
          params.verifyWindowsSignatureImpl ??
          ((p: string) =>
            verifyWindowsAuthenticodeSignature(p, {
              currentExePath: params.execPath,
              expectedThumbprints: params.expectedWindowsThumbprints,
              expectedSubjects: params.expectedWindowsSubjects,
            }))
        )(params.stagedPath);
      }
      const { scriptPath } = await writePrivateUpdateScript(params.stagingDir, 'vbs', () =>
        buildWindowsInstallerUpdateVbs({
          parentPid: params.parentPid,
          stagedInstallerPath: params.stagedPath,
          installDir,
          exeName: path.win32.basename(params.execPath) || 'RokBot.exe',
        }),
      );
      const wscriptPath = path.win32.join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'wscript.exe',
      );
      const child = spawnFn(wscriptPath, ['//B', '//NoLogo', scriptPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child?.unref?.();
      return;
    }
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
    const { scriptPath } = await writePrivateUpdateScript(params.stagingDir, 'vbs', (nonce) =>
      isAsarUpdate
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
            extractDir: path.join(params.stagingDir, `rokbot-extract-${nonce}`),
            baselineZipPath,
            version: params.version,
            verifySignature: params.verifyWindowsSignature,
          }),
    );
    const wscriptPath = path.win32.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'wscript.exe',
    );
    const child = spawnFn(wscriptPath, ['//B', '//NoLogo', scriptPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child?.unref?.();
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
    const expectedTeamId = await resolveExpectedMacTeamId({
      expectedTeamId: params.expectedTeamId,
      installedAppPath: resolveMacInstalledAppPath(params.execPath),
    });
    const { scriptPath } = await writePrivateUpdateScript(params.stagingDir, 'sh', (nonce) =>
      buildMacAppUpdateScript({
        parentPid: params.parentPid,
        stagedZipPath: params.stagedPath,
        targetAppPath,
        extractDir: path.join(params.stagingDir, `rokbot-extract-${nonce}`),
        baselineZipPath,
        updateKind: params.updateKind,
        expectedTeamId,
      }),
    );
    const child = spawnFn('/bin/sh', [scriptPath], {
      detached: true,
      stdio: 'ignore',
    });
    child?.unref?.();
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
      const { scriptPath } = await writePrivateUpdateScript(params.stagingDir, 'sh', () =>
        buildLinuxAppImageUpdateScript({
          parentPid: params.parentPid,
          stagedAppImagePath: params.stagedPath,
          targetAppImagePath,
          launchArgs: params.launchArgs,
        }),
      );
      const child = spawnFn('/bin/sh', [scriptPath], {
        detached: true,
        stdio: 'ignore',
      });
      child?.unref?.();
      return;
    }

    if (params.updateKind === 'deb-full') {
      const elevate = params.linuxDebElevation ?? (await resolveLinuxDebElevation());
      if (!elevate) {
        throw new Error(
          `Linux .deb auto-update requires root, passwordless sudo, or pkexec in a GUI session. Staged package saved at ${params.stagedPath}; run: sudo dpkg -i ${shQuote(params.stagedPath)}`,
        );
      }
      const { scriptPath } = await writePrivateUpdateScript(params.stagingDir, 'sh', () =>
        buildLinuxDebUpdateScript({
          parentPid: params.parentPid,
          stagedDebPath: params.stagedPath,
          execPath: params.execPath,
          elevate,
          launchArgs: params.launchArgs,
        }),
      );
      const child = spawnFn('/bin/sh', [scriptPath], {
        detached: true,
        stdio: 'ignore',
      });
      child?.unref?.();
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
  trustedHostOrigins?: Iterable<string>;
  disableFallback?: boolean;
  fetchImpl?: typeof fetch;
  arch?: string;
  appImagePath?: string;
  hasDpkg?: boolean;
  expectedTeamId?: string;
  installedAppPath?: string;
}): Promise<{
  info: DesktopUpdateInfo;
  manifest: UpdateManifest | null;
  trustedOrigins: Set<string>;
  allowLocalhostHttp: boolean;
}> {
  const slug = updatePlatformSlug(options.platform);
  const track: DesktopUpdateTrack = normalizeUpdateTrack(options.track, 'update');
  let manifest: UpdateManifest | null = null;
  let explicitlyDisabled = false;
  let manifestFromHost = false;
  let allowLocalhostHttp = false;
  const f = options.fetchImpl ?? globalThis.fetch;
  const cfOrigin = new URL(DEFAULT_CF_UPDATES_BASE).origin;
  const trustedOrigins = new Set<string>([cfOrigin, ...TRUSTED_GITHUB_RELEASE_ORIGINS]);
  const trustedHostOrigins = new Set<string>([cfOrigin]);
  if (options.trustedHostOrigins) {
    for (const originCandidate of options.trustedHostOrigins) {
      try {
        const parsed = validateUpdateDownloadUrl(originCandidate, undefined, { allowLocalhostHttp: false });
        trustedHostOrigins.add(parsed.origin);
      } catch {
        // Ignore non-HTTPS host manifest trust candidates
      }
    }
  }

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
    const urlObj = validateUpdateDownloadUrl(options.manifestUrl, undefined, { allowLocalhostHttp: true });
    allowLocalhostHttp = urlObj.protocol === 'http:' && isExplicitLocalhostHostname(urlObj.hostname);
    trustedOrigins.clear();
    trustedOrigins.add(urlObj.origin);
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
    const bridgeAny = options.hostBridge as unknown as {
      store?: { getActiveAccountSync?: () => { gatewayUrl?: string; publicServer?: string } | null };
    };
    const acct = bridgeAny.store?.getActiveAccountSync?.();
    const isHostTrustedForManifest = (() => {
      if (!acct?.gatewayUrl) return false;
      try {
        const parsedGateway = validateUpdateDownloadUrl(acct.gatewayUrl, undefined, {
          allowLocalhostHttp: false,
        });
        return trustedHostOrigins.has(parsedGateway.origin);
      } catch {
        return false;
      }
    })();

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
          // Only accept manifests (including `disabled: true`) from explicitly trusted HTTPS Hosts;
          // arbitrary paired gateways cannot suppress Cloudflare updates or hijack manifests/trustedOrigins.
          if (isHostTrustedForManifest) {
            if (parsed.disabled === true) {
              explicitlyDisabled = true;
              manifest = parsed;
            } else {
              manifest = parsed;
              manifestFromHost = true;
            }
          }
          break;
        }
      }
    } catch {
      // Host unpaired or unreachable; fall back cleanly to CF unless disabled.
    }

    if (manifestFromHost) {
      for (const trustedHost of trustedHostOrigins) {
        trustedOrigins.add(trustedHost);
      }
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
      trustedOrigins,
      allowLocalhostHttp,
    };
  }

  if (
    options.platform === 'darwin' &&
    typeof manifest.teamId === 'string' &&
    manifest.teamId.trim()
  ) {
    const expectedTeamId = await resolveExpectedMacTeamId({
      expectedTeamId: options.expectedTeamId,
      installedAppPath: options.installedAppPath,
    });
    if (manifest.teamId.trim() !== expectedTeamId) {
      throw new Error(
        `Untrusted macOS update manifest teamId: ${manifest.teamId.trim()} (expected ${expectedTeamId})`,
      );
    }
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
  const rawDownloadUrl =
    options.platform === 'linux'
      ? linuxArtifact?.url
      : manifest.downloadUrl ?? manifest.url;
  let resolvedDownloadUrl: string | undefined;
  if (rawDownloadUrl) {
    try {
      resolvedDownloadUrl = validateUpdateDownloadUrl(
        rawDownloadUrl,
        trustedOrigins.size > 0 ? trustedOrigins : undefined,
        { allowLocalhostHttp },
      ).toString();
    } catch {
      resolvedDownloadUrl = undefined;
    }
  }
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
    trustedOrigins,
    allowLocalhostHttp,
  };
}

export async function checkUpdateManifest(options: {
  currentVersion: string;
  platform: DesktopPlatform;
  hostBridge: HostBridge;
  track?: DesktopUpdateTrack;
  manifestUrl?: string;
  trustedHostOrigins?: Iterable<string>;
  disableFallback?: boolean;
  fetchImpl?: typeof fetch;
  arch?: string;
  appImagePath?: string;
  hasDpkg?: boolean;
  expectedTeamId?: string;
  installedAppPath?: string;
}): Promise<DesktopUpdateInfo> {
  const { info } = await fetchUpdateManifestResult(options);
  return info;
}

async function pathExistsOnDisk(targetPath?: string): Promise<boolean> {
  if (!targetPath) return false;
  try {
    await fs.access(targetPath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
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
  private readonly trustedHostOrigins?: Iterable<string>;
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
  private readonly verifyWindowsSignature?: boolean;
  private readonly verifyWindowsSignatureImpl?: (filePath: string) => Promise<void>;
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
  private lastTrustedOrigins: Set<string> | undefined;
  private lastAllowLocalhostHttp = false;
  private restartDismissed = false;
  private inFlightCheck: Promise<DesktopUpdateInfo> | null = null;
  private inFlightDownload: Promise<DesktopUpdateInfo> | null = null;
  private inFlightInstall: Promise<void> | null = null;
  private downloadAbortController: AbortController | null = null;
  private readonly trackedStagedPaths = new Set<string>();
  private installTriggered = false;
  private trackEpoch = 0;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: {
    prefsFilePath: string;
    userDataDir?: string;
    currentVersion: string;
    platform: DesktopPlatform;
    hostBridge: HostBridge;
    manifestUrl?: string;
    trustedHostOrigins?: Iterable<string>;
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
    verifyWindowsSignature?: boolean;
    verifyWindowsSignatureImpl?: (filePath: string) => Promise<void>;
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
    this.trustedHostOrigins = options.trustedHostOrigins;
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
    this.verifyWindowsSignature = options.verifyWindowsSignature;
    this.verifyWindowsSignatureImpl = options.verifyWindowsSignatureImpl;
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
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.checkForUpdates().catch(() => undefined);
    }, 5_000);
    this.initialTimer.unref?.();
    this.periodicTimer = setInterval(() => {
      void this.checkForUpdates().catch(() => undefined);
    }, boundedMs);
    this.periodicTimer.unref?.();
  }

  stopPeriodicChecks(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
  }

  async getPreferences(): Promise<DesktopUpdatePreferences> {
    return this.prefsStore.load();
  }

  private async cleanupStagedPath(targetPath?: string): Promise<void> {
    if (!targetPath) return;
    this.trackedStagedPaths.delete(targetPath);
    if (this.status === 'installing' && this.lastInfo.stagedPath === targetPath) {
      return;
    }
    await fs.rm(targetPath, { recursive: true, force: true }).catch(() => undefined);
  }

  private async cleanupAllTrackedStagedArtifacts(exceptPath?: string): Promise<void> {
    for (const p of [...this.trackedStagedPaths]) {
      if (exceptPath && p === exceptPath) continue;
      await this.cleanupStagedPath(p);
    }
  }

  async setPreferences(patch: Partial<DesktopUpdatePreferences>): Promise<DesktopUpdatePreferences> {
    const prev = await this.prefsStore.load();
    const next = await this.prefsStore.update(patch);
    if (patch.track && next.track !== prev.track) {
      this.trackEpoch += 1;
      const prevStagedPath = this.lastInfo.stagedPath;
      this.downloadAbortController?.abort();
      this.downloadAbortController = null;
      this.lastManifest = null;
      this.lastTrustedOrigins = undefined;
      this.lastAllowLocalhostHttp = false;
      this.restartDismissed = false;
      this.inFlightCheck = null;
      if (this.status !== 'installing') {
        this.inFlightDownload = null;
        this.status = 'idle';
        this.lastInfo = {
          available: false,
          currentVersion: this.currentVersion,
          track: next.track,
          status: 'idle',
        };
        if (prevStagedPath) {
          await this.cleanupStagedPath(prevStagedPath);
        }
        await this.cleanupAllTrackedStagedArtifacts();
      } else {
        this.lastInfo = {
          ...this.lastInfo,
          track: next.track,
          stagedPath: undefined,
          updateKind: undefined,
          usedDelta: undefined,
        };
        await this.cleanupAllTrackedStagedArtifacts(prevStagedPath);
      }
    } else {
      this.lastInfo = { ...this.lastInfo, track: next.track };
    }
    this.emitState();
    return next;
  }

  async checkForUpdates(): Promise<DesktopUpdateInfo> {
    if (
      this.inFlightDownload ||
      this.inFlightInstall ||
      this.installTriggered ||
      this.status === 'downloading' ||
      this.status === 'verifying' ||
      this.status === 'installing'
    ) {
      return this.getState();
    }
    return this.runCheckForUpdates();
  }

  private async runCheckForUpdates(): Promise<DesktopUpdateInfo> {
    if (this.inFlightCheck) {
      return this.inFlightCheck;
    }

    const capturedEpoch = this.trackEpoch;
    const prevStatus = this.status;
    const prevInfo = { ...this.lastInfo };

    let checkPromise!: Promise<DesktopUpdateInfo>;
    checkPromise = (async () => {
      const prefs = await this.prefsStore.load();
      if (capturedEpoch !== this.trackEpoch) {
        return this.getState();
      }
      if (prevStatus !== 'downloaded') {
        this.status = 'checking';
        this.lastInfo = { ...this.lastInfo, track: prefs.track, status: 'checking', error: undefined };
        this.emitState();
      }
      try {
        const { info, manifest, trustedOrigins, allowLocalhostHttp } = await fetchUpdateManifestResult({
          currentVersion: this.currentVersion,
          platform: this.platform,
          hostBridge: this.hostBridge,
          track: prefs.track,
          manifestUrl: this.manifestUrl,
          trustedHostOrigins: this.trustedHostOrigins,
          fetchImpl: this.fetchImpl,
          arch: this.arch,
          appImagePath: this.appImagePath,
          hasDpkg: this.hasDpkg,
          installedAppPath:
            this.platform === 'darwin'
              ? this.installedAppPath ?? resolveMacInstalledAppPath(this.execPath)
              : undefined,
        });
        if (capturedEpoch !== this.trackEpoch) {
          return this.getState();
        }
        this.lastManifest = manifest;
        this.lastTrustedOrigins = trustedOrigins;
        this.lastAllowLocalhostHttp = allowLocalhostHttp;
        const preserveDownloaded =
          prevStatus === 'downloaded' &&
          prevInfo.track === prefs.track &&
          info.available &&
          Boolean(info.latestVersion) &&
          info.latestVersion === prevInfo.latestVersion &&
          (await pathExistsOnDisk(prevInfo.stagedPath));
        if (capturedEpoch !== this.trackEpoch) {
          return this.getState();
        }
        if (preserveDownloaded) {
          this.status = 'downloaded';
          this.lastInfo = {
            ...info,
            track: prefs.track,
            status: 'downloaded',
            progressPercent: prevInfo.progressPercent,
            downloadedBytes: prevInfo.downloadedBytes,
            totalBytes: prevInfo.totalBytes,
            usedDelta: prevInfo.usedDelta,
            updateKind: prevInfo.updateKind,
            stagedPath: prevInfo.stagedPath,
          };
        } else {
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
          if (prevInfo.stagedPath) {
            await this.cleanupStagedPath(prevInfo.stagedPath);
          }
        }
        this.emitState();
        return this.getState();
      } catch (err) {
        if (capturedEpoch !== this.trackEpoch) {
          return this.getState();
        }
        if (
          prevStatus === 'downloaded' &&
          prevInfo.track === prefs.track &&
          (await pathExistsOnDisk(prevInfo.stagedPath))
        ) {
          if (capturedEpoch !== this.trackEpoch) {
            return this.getState();
          }
          this.status = 'downloaded';
          this.lastInfo = {
            ...prevInfo,
            track: prefs.track,
            status: 'downloaded',
          };
          this.emitState();
          return this.getState();
        }
        if (capturedEpoch !== this.trackEpoch) {
          return this.getState();
        }
        if (prevInfo.stagedPath) {
          await this.cleanupStagedPath(prevInfo.stagedPath);
        }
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
        if (this.inFlightCheck === checkPromise) {
          this.inFlightCheck = null;
        }
      }
    })();

    this.inFlightCheck = checkPromise;
    return checkPromise;
  }

  async downloadUpdate(opts?: { autoInstall?: boolean }): Promise<DesktopUpdateInfo> {
    if (this.inFlightDownload) {
      return this.inFlightDownload;
    }

    const capturedEpoch = this.trackEpoch;
    let downloadPromise!: Promise<DesktopUpdateInfo>;
    downloadPromise = (async () => {
      const info =
        this.lastInfo.available && this.lastManifest ? this.lastInfo : await this.runCheckForUpdates();
      if (capturedEpoch !== this.trackEpoch) {
        return this.getState();
      }
      if (!info.available) {
        return this.getState();
      }

      if (this.stagingDir && this.lastManifest) {
        const manifest = this.lastManifest;
        const trustedOrigins = this.lastTrustedOrigins;
        const allowLocalhostHttp = this.lastAllowLocalhostHttp;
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
            this.platform === 'win32' && Boolean(manifest.asar?.sha256);
          const linuxAppImage =
            this.platform === 'linux'
              ? this.appImagePath ?? (process.platform === 'linux' ? process.env.APPIMAGE : undefined)
              : undefined;
          const linuxHasDpkg =
            this.platform === 'linux'
              ? this.hasDpkg ?? (process.platform === 'linux' ? await detectLinuxHasDpkg() : false)
              : false;
          if (capturedEpoch !== this.trackEpoch) {
            return this.getState();
          }
          const linuxArtifact =
            this.platform === 'linux'
              ? resolveLinuxUpdateArtifact(manifest, {
                  arch: this.arch ?? process.arch,
                  appImagePath: linuxAppImage,
                  hasDpkg: linuxHasDpkg,
                })
              : null;
          const rawExt =
            this.platform === 'linux'
              ? linuxArtifact?.mode === 'deb'
                ? 'deb'
                : 'AppImage'
              : isWinAsarCandidate
                ? 'bin'
                : 'zip';
          const safeExt = rawExt.replace(/[^A-Za-z0-9]/g, '') || 'bin';
          const safeVer =
            String(info.latestVersion ?? 'next')
              .replace(/[^A-Za-z0-9._-]/g, '_')
              .replace(/\.{2,}/g, '_') || 'next';
          const resolvedStagingDir = path.resolve(this.stagingDir);
          const outPath = path.join(resolvedStagingDir, `staged-${safeVer}.${safeExt}`);
          const resolvedOutPath = path.resolve(outPath);
          if (
            path.dirname(resolvedOutPath) !== resolvedStagingDir ||
            !resolvedOutPath.startsWith(resolvedStagingDir + path.sep)
          ) {
            throw new Error(`Invalid staged update path: ${resolvedOutPath}`);
          }
          const baselinePath = path.join(resolvedStagingDir, 'installed-baseline.zip');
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
          const abortCtrl = new AbortController();
          this.downloadAbortController = abortCtrl;
          this.trackedStagedPaths.add(resolvedOutPath);
          let staged: Awaited<ReturnType<typeof stageDesktopUpdatePackage>>;
          try {
            staged = await stageDesktopUpdatePackage({
              manifest,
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
              execPath: this.execPath,
              verifyBundleSignature: this.verifyBundleSignature,
              verifyWindowsSignature: this.verifyWindowsSignature,
              verifyWindowsSignatureImpl: this.verifyWindowsSignatureImpl,
              allowLocalhostHttp,
              trustedOrigins,
              fetchImpl: this.fetchImpl,
              signal: abortCtrl.signal,
              onProgress: (p) => {
                if (capturedEpoch !== this.trackEpoch || abortCtrl.signal.aborted) return;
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
          } finally {
            if (this.downloadAbortController === abortCtrl) {
              this.downloadAbortController = null;
            }
          }
          this.trackedStagedPaths.add(staged.outPath);
          if (capturedEpoch !== this.trackEpoch || abortCtrl.signal.aborted) {
            await this.cleanupStagedPath(staged.outPath);
            await this.cleanupStagedPath(resolvedOutPath);
            return this.getState();
          }
          const supersededStagedPath = this.lastInfo.stagedPath;
          if (supersededStagedPath && supersededStagedPath !== staged.outPath) {
            await this.cleanupStagedPath(supersededStagedPath);
          }
          if (resolvedOutPath !== staged.outPath) {
            await this.cleanupStagedPath(resolvedOutPath);
          }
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
          if (capturedEpoch !== this.trackEpoch) {
            await this.cleanupAllTrackedStagedArtifacts();
            return this.getState();
          }
          this.status = 'error';
          this.lastInfo = {
            ...info,
            status: 'error',
            error: err instanceof Error ? err.message : String(err),
          };
          this.emitState();
          throw err;
        }
        if (opts?.autoInstall && capturedEpoch === this.trackEpoch) {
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
          const validatedUrl = validateUpdateDownloadUrl(info.downloadUrl, this.lastTrustedOrigins, {
            allowLocalhostHttp: this.lastAllowLocalhostHttp,
          });
          await this.onOpenDownload?.(validatedUrl.toString());
          if (capturedEpoch !== this.trackEpoch) {
            return this.getState();
          }
          this.status = 'downloaded';
          this.lastInfo = { ...info, status: 'downloaded' };
          this.emitState();
        } catch (err) {
          if (capturedEpoch !== this.trackEpoch) {
            return this.getState();
          }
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

    this.inFlightDownload = downloadPromise;
    try {
      return await downloadPromise;
    } finally {
      if (this.inFlightDownload === downloadPromise) {
        this.inFlightDownload = null;
      }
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
