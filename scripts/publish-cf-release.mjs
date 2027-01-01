#!/usr/bin/env node
/**
 * RokBot Multi-Platform Cloudflare R2 Release Publisher & Incremental Delta Generator (RBDELTA1).
 *
 * Supports Android (.apk), macOS (.dmg + .zip), iOS (.ipa + OTA manifest.plist),
 * Web UI (.tar.gz), Windows, and Linux releases hosted on Cloudflare R2.
 *
 * Generates byte-verified RBDELTA1 incremental patches compatible with both
 * android DeltaPatcher.java and desktop applyRbDeltaBuffer().
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

export const DELTA_MAGIC = Buffer.from('RBDELTA1', 'ascii');
export const LEGACY_DELTA_MAGIC = Buffer.from('GBDELTA1', 'ascii');
export const BUNDLE_MAGIC = Buffer.from('RBBUNDLE1', 'ascii');
export const OP_EOF = 0x00;
export const OP_COPY = 0x01;
export const OP_INSERT = 0x02;
const MIN_MATCH = 64;
const MAX_OP_LEN = 0x7fffffff;
const MAX_DELTA_RATIO = 0.92;
const BUNDLE_DELTA_FILE_RATIO = 0.7;
const CDC_MASK_SMALL = 0x7ff; // ~2 KB average chunk size (files <= 40 MB)
const CDC_MASK_LARGE = 0xfff; // ~4 KB average chunk size (files > 40 MB)
const CDC_LARGE_THRESHOLD = 40 * 1024 * 1024;
const CDC_WARMUP_BYTES = 31;
const CDC_MAX_CANDIDATES = 4;

// Deterministic 256-entry 32-bit Gear hash table (SplitMix32 seeded).
const GEAR_TABLE = (() => {
  const table = new Uint32Array(256);
  let seed = 0x243f6a88;
  for (let i = 0; i < 256; i++) {
    seed = (seed + 0x9e3779b9) >>> 0;
    let z = seed;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    table[i] = (z ^ (z >>> 16)) >>> 0;
  }
  return table;
})();

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return sha256Hex(fs.readFileSync(filePath));
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeXml(raw) {
  return escapeHtml(raw);
}

function hashSlice32(buf, off, len) {
  let h = 0x811c9dc5;
  const end = off + len;
  for (let i = off; i < end; i++) {
    h ^= buf[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function indexBaseGearCdc(buf, mask) {
  const map = new Map();
  const limit = buf.length - MIN_MATCH;
  if (limit < 0) return map;
  let fp = 0;
  for (let i = 0; i <= limit; i++) {
    fp = ((fp << 1) + GEAR_TABLE[buf[i]]) >>> 0;
    if ((fp & mask) === 0) {
      const key = hashSlice32(buf, i, MIN_MATCH);
      let arr = map.get(key);
      if (!arr) {
        arr = [];
        map.set(key, arr);
      }
      if (arr.length < CDC_MAX_CANDIDATES) {
        arr.push(i);
      }
    }
  }
  return map;
}

function matchLength(baseBuf, baseOff, targetBuf, targetOff) {
  const maxLen = Math.min(baseBuf.length - baseOff, targetBuf.length - targetOff, MAX_OP_LEN);
  let matched = 0;
  const CHUNK = 65536;
  while (matched + CHUNK <= maxLen) {
    if (
      baseBuf.compare(
        targetBuf,
        targetOff + matched,
        targetOff + matched + CHUNK,
        baseOff + matched,
        baseOff + matched + CHUNK,
      ) === 0
    ) {
      matched += CHUNK;
    } else {
      break;
    }
  }
  while (matched < maxLen && baseBuf[baseOff + matched] === targetBuf[targetOff + matched]) {
    matched++;
  }
  return matched;
}

function warmGearFp(buf, pos) {
  let fp = 0;
  const start = Math.max(0, pos - CDC_WARMUP_BYTES);
  for (let k = start; k < pos; k++) {
    fp = ((fp << 1) + GEAR_TABLE[buf[k]]) >>> 0;
  }
  return fp;
}

/**
 * Generates an uncompressed RBDELTA1 binary delta from baseBuf -> targetBuf
 * using deterministic Gear-hash Content-Defined Chunking (~2KB-4KB avg chunk).
 */
export function generateDeltaRaw(baseBuf, targetBuf, opts = {}) {
  if (!Buffer.isBuffer(baseBuf) || !Buffer.isBuffer(targetBuf)) {
    throw new TypeError('baseBuf and targetBuf must be Buffers');
  }

  const mask =
    typeof opts.cdcMask === 'number'
      ? opts.cdcMask
      : Math.max(baseBuf.length, targetBuf.length) > CDC_LARGE_THRESHOLD
        ? CDC_MASK_LARGE
        : CDC_MASK_SMALL;

  const cdcIndex = indexBaseGearCdc(baseBuf, mask);

  const ops = [];
  let pendingInsertStart = -1;
  let pendingInsertEnd = -1;

  const flushInsert = () => {
    if (pendingInsertStart >= 0 && pendingInsertEnd > pendingInsertStart) {
      ops.push({ type: OP_INSERT, start: pendingInsertStart, len: pendingInsertEnd - pendingInsertStart });
    }
    pendingInsertStart = -1;
    pendingInsertEnd = -1;
  };

  const pushCopy = (baseOff, len) => {
    flushInsert();
    const prev = ops[ops.length - 1];
    if (prev && prev.type === OP_COPY && prev.baseOff + prev.len === baseOff && prev.len + len <= MAX_OP_LEN) {
      prev.len += len;
    } else {
      ops.push({ type: OP_COPY, baseOff, len });
    }
  };

  let tPos = 0;
  let expectedBasePos = 0;
  let fp = 0;
  const tLen = targetBuf.length;

  while (tPos < tLen) {
    let bestBaseOff = -1;
    let bestBack = 0;
    let bestFwd = 0;

    // Fast path: continue sequentially from previous match end
    if (expectedBasePos >= 0 && expectedBasePos + MIN_MATCH <= baseBuf.length && tPos + MIN_MATCH <= tLen) {
      if (
        baseBuf[expectedBasePos] === targetBuf[tPos] &&
        baseBuf[expectedBasePos + 31] === targetBuf[tPos + 31] &&
        baseBuf[expectedBasePos + 63] === targetBuf[tPos + 63]
      ) {
        const m = matchLength(baseBuf, expectedBasePos, targetBuf, tPos);
        if (m >= MIN_MATCH) {
          bestBaseOff = expectedBasePos;
          bestBack = 0;
          bestFwd = m;
        }
      }
    }

    if (bestFwd < MIN_MATCH) {
      fp = ((fp << 1) + GEAR_TABLE[targetBuf[tPos]]) >>> 0;
      if ((fp & mask) === 0 && tPos + MIN_MATCH <= tLen) {
        const candidates = cdcIndex.get(hashSlice32(targetBuf, tPos, MIN_MATCH));
        if (candidates) {
          const pendingStart = pendingInsertStart >= 0 ? pendingInsertStart : tPos;
          for (const candOff of candidates) {
            if (
              baseBuf[candOff] !== targetBuf[tPos] ||
              baseBuf[candOff + MIN_MATCH - 1] !== targetBuf[tPos + MIN_MATCH - 1]
            ) {
              continue;
            }
            const fwd = matchLength(baseBuf, candOff, targetBuf, tPos);
            if (fwd < MIN_MATCH) continue;
            let back = 0;
            const maxBack = Math.min(candOff, tPos - pendingStart);
            while (back < maxBack && baseBuf[candOff - 1 - back] === targetBuf[tPos - 1 - back]) {
              back++;
            }
            if (back + fwd > bestBack + bestFwd) {
              bestBaseOff = candOff;
              bestBack = back;
              bestFwd = fwd;
            }
          }
        }
      }
    }

    if (bestFwd >= MIN_MATCH) {
      if (bestBack > 0 && pendingInsertStart >= 0) {
        pendingInsertEnd = tPos - bestBack;
        if (pendingInsertEnd <= pendingInsertStart) {
          pendingInsertStart = -1;
          pendingInsertEnd = -1;
        }
      }
      pushCopy(bestBaseOff - bestBack, bestBack + bestFwd);
      tPos += bestFwd;
      expectedBasePos = bestBaseOff + bestFwd;
      fp = warmGearFp(targetBuf, tPos);
    } else {
      if (pendingInsertStart < 0) pendingInsertStart = tPos;
      tPos += 1;
      pendingInsertEnd = tPos;
    }
  }
  flushInsert();

  let rawLen = 44 + 1;
  for (const op of ops) {
    rawLen += op.type === OP_COPY ? 1 + 8 + 4 : 1 + 4 + op.len;
  }

  const raw = Buffer.allocUnsafe(rawLen);
  let p = 0;
  DELTA_MAGIC.copy(raw, p);
  p += 8;
  raw.writeBigUInt64BE(BigInt(baseBuf.length), p);
  p += 8;
  raw.writeBigUInt64BE(BigInt(targetBuf.length), p);
  p += 8;
  raw.writeUInt32BE(ops.length >>> 0, p);
  p += 4;
  raw.fill(0, p, p + 16);
  p += 16;

  for (const op of ops) {
    if (op.type === OP_COPY) {
      raw[p++] = OP_COPY;
      raw.writeBigUInt64BE(BigInt(op.baseOff), p);
      p += 8;
      raw.writeUInt32BE(op.len >>> 0, p);
      p += 4;
    } else {
      raw[p++] = OP_INSERT;
      raw.writeUInt32BE(op.len >>> 0, p);
      p += 4;
      targetBuf.copy(raw, p, op.start, op.start + op.len);
      p += op.len;
    }
  }
  raw[p++] = OP_EOF;
  return raw;
}

/** Generates a GZIP-compressed RBDELTA1 binary delta from baseBuf -> targetBuf. */
export function generateDelta(baseBuf, targetBuf, opts = {}) {
  return zlib.gzipSync(generateDeltaRaw(baseBuf, targetBuf, opts), { level: 6 });
}

/** Applies an uncompressed RBDELTA1 (or legacy GBDELTA1) patch onto baseBuf. */
export function applyDeltaRaw(baseBuf, raw) {
  if (!Buffer.isBuffer(baseBuf) || !Buffer.isBuffer(raw)) {
    throw new TypeError('baseBuf and raw must be Buffers');
  }
  if (raw.length < 45) throw new Error('Delta stream truncated');

  const magic = raw.subarray(0, 8);
  if (!magic.equals(DELTA_MAGIC) && !magic.equals(LEGACY_DELTA_MAGIC)) {
    throw new Error('Invalid delta magic header');
  }
  const baseSize = Number(raw.readBigUInt64BE(8));
  const targetSize = Number(raw.readBigUInt64BE(16));
  if (baseSize !== baseBuf.length) {
    throw new Error(`Base size mismatch: expected ${baseSize}, got ${baseBuf.length}`);
  }
  if (targetSize < 0 || targetSize > 512 * 1024 * 1024) {
    throw new Error(`Invalid target size: ${targetSize}`);
  }

  const out = Buffer.allocUnsafe(targetSize);
  let inPos = 44;
  let outPos = 0;
  let sawEof = false;

  while (inPos < raw.length) {
    const op = raw[inPos++];
    if (op === OP_EOF) {
      sawEof = true;
      break;
    }
    if (op === OP_COPY) {
      if (inPos + 12 > raw.length) throw new Error('Truncated OP_COPY');
      const baseOff = Number(raw.readBigUInt64BE(inPos));
      inPos += 8;
      const len = raw.readUInt32BE(inPos);
      inPos += 4;
      if (baseOff < 0 || baseOff + len > baseBuf.length) {
        throw new Error(`OP_COPY out of base bounds: off=${baseOff} len=${len}`);
      }
      if (outPos + len > targetSize) {
        throw new Error(`OP_COPY exceeds target size: outPos=${outPos} len=${len}`);
      }
      baseBuf.copy(out, outPos, baseOff, baseOff + len);
      outPos += len;
    } else if (op === OP_INSERT) {
      if (inPos + 4 > raw.length) throw new Error('Truncated OP_INSERT header');
      const len = raw.readUInt32BE(inPos);
      inPos += 4;
      if (inPos + len > raw.length) throw new Error('Truncated OP_INSERT payload');
      if (outPos + len > targetSize) {
        throw new Error(`OP_INSERT exceeds target size: outPos=${outPos} len=${len}`);
      }
      raw.copy(out, outPos, inPos, inPos + len);
      inPos += len;
      outPos += len;
    } else {
      throw new Error(`Unknown delta opcode: 0x${op.toString(16)}`);
    }
  }

  if (!sawEof) throw new Error('Delta stream missing OP_EOF');
  if (outPos !== targetSize) {
    throw new Error(`Reconstructed size mismatch: expected ${targetSize}, got ${outPos}`);
  }
  return out;
}

/** Applies a GZIP-compressed RBDELTA1 (or legacy GBDELTA1) patch onto baseBuf. */
export function applyDelta(baseBuf, deltaGzipBuf) {
  if (!Buffer.isBuffer(baseBuf) || !Buffer.isBuffer(deltaGzipBuf)) {
    throw new TypeError('baseBuf and deltaGzipBuf must be Buffers');
  }
  return applyDeltaRaw(baseBuf, zlib.gunzipSync(deltaGzipBuf));
}

function extractVersionFromFileName(fileName) {
  const m = /v(\d+\.\d+\.\d+)/i.exec(path.basename(String(fileName || '')));
  return m ? m[1] : '';
}

function compareSemverDesc(a, b) {
  const parse = (v) =>
    String(v || '')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Computes sha256(Contents/_CodeSignature/CodeResources + "\0" + Contents/Info.plist). */
export function computeBundleFingerprint(appDir) {
  const codeResourcesPath = path.join(appDir, 'Contents', '_CodeSignature', 'CodeResources');
  const infoPlistPath = path.join(appDir, 'Contents', 'Info.plist');
  const codeResBuf = fs.readFileSync(codeResourcesPath);
  const infoPlistBuf = fs.readFileSync(infoPlistPath);
  return crypto
    .createHash('sha256')
    .update(codeResBuf)
    .update(Buffer.from([0x00]))
    .update(infoPlistBuf)
    .digest('hex');
}

function removeAppleDoubleRecursive(dirPath) {
  if (!fs.existsSync(dirPath)) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.name === '__MACOSX' || entry.name.startsWith('._')) {
      fs.rmSync(full, { recursive: true, force: true });
    } else if (entry.isDirectory()) {
      removeAppleDoubleRecursive(full);
    }
  }
}

/** Extracts a macOS signed .zip cleanly skipping __MACOSX/ and ._* AppleDouble entries. */
export function extractMacAppClean(zipPath, destDir) {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  execFileSync(
    'unzip',
    ['-q', '-o', path.resolve(zipPath), '-d', destDir, '-x', '__MACOSX/*', '*/._*', '._*'],
    { stdio: 'pipe', maxBuffer: 32 * 1024 * 1024 },
  );
  removeAppleDoubleRecursive(destDir);
  const entries = fs.readdirSync(destDir, { withFileTypes: true });
  const appEntry = entries.find((e) => e.isDirectory() && e.name.endsWith('.app'));
  if (!appEntry) {
    throw new Error(`Could not locate .app bundle after extracting ${zipPath}`);
  }
  return path.join(destDir, appEntry.name);
}

function walkBundleTree(rootDir) {
  const entries = new Map();
  const walk = (absDir, relDir) => {
    const names = fs.readdirSync(absDir).sort();
    for (const name of names) {
      if (name === '__MACOSX' || name.startsWith('._')) continue;
      const absPath = path.join(absDir, name);
      const relPath = relDir ? `${relDir}/${name}` : name;
      const st = fs.lstatSync(absPath);
      if (st.isSymbolicLink()) {
        entries.set(relPath, { kind: 'symlink', relPath, absPath, target: fs.readlinkSync(absPath) });
      } else if (st.isDirectory()) {
        entries.set(relPath, { kind: 'dir', relPath, absPath, mode: st.mode & 0o7777 });
        walk(absPath, relPath);
      } else if (st.isFile()) {
        entries.set(relPath, { kind: 'file', relPath, absPath, mode: st.mode & 0o7777, size: st.size });
      }
    }
  };
  walk(rootDir, '');
  return entries;
}

/**
 * Diffs two extracted macOS `.app` bundles into an `RBBUNDLE1` gzipped patch file.
 * Format: magic `"RBBUNDLE1"` (9B) + uint32BE headerLen (4B) + JSON manifest + concatenated payload blobs.
 */
export function createRbBundlePatch({
  baseAppDir,
  targetAppDir,
  fromVersion = '',
  toVersion = '',
  outPath = '',
  deltaRatioThreshold = BUNDLE_DELTA_FILE_RATIO,
}) {
  const baseFingerprint = computeBundleFingerprint(baseAppDir);
  const targetFingerprint = computeBundleFingerprint(targetAppDir);
  const baseTree = walkBundleTree(baseAppDir);
  const targetTree = walkBundleTree(targetAppDir);

  const ops = [];
  const payloadChunks = [];
  let payloadOffset = 0;

  const stats = { deleted: 0, symlinks: 0, deltas: 0, replaced: 0, unchanged: 0, deltaBytes: 0, replaceBytes: 0 };

  // 1) Emit deletes for removed entries (files/symlinks first, dirs deepest-first)
  const fileDeletes = [];
  const dirDeletes = [];
  for (const [relPath, baseEntry] of baseTree) {
    const targetEntry = targetTree.get(relPath);
    if (!targetEntry || targetEntry.kind !== baseEntry.kind) {
      if (baseEntry.kind === 'dir') {
        dirDeletes.push(relPath);
      } else {
        fileDeletes.push(relPath);
      }
    }
  }
  fileDeletes.sort();
  dirDeletes.sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a));
  for (const relPath of fileDeletes) {
    ops.push({ op: 'delete', path: relPath });
    stats.deleted++;
  }
  for (const relPath of dirDeletes) {
    ops.push({ op: 'delete', path: relPath });
    stats.deleted++;
  }

  // 2) Emit symlink / delta / replace ops for new or modified target entries
  const targetPaths = Array.from(targetTree.keys()).sort();
  for (const relPath of targetPaths) {
    const targetEntry = targetTree.get(relPath);
    if (targetEntry.kind === 'dir') continue;
    const baseEntry = baseTree.get(relPath);

    if (targetEntry.kind === 'symlink') {
      if (!baseEntry || baseEntry.kind !== 'symlink' || baseEntry.target !== targetEntry.target) {
        ops.push({ op: 'symlink', path: relPath, target: targetEntry.target });
        stats.symlinks++;
      } else {
        stats.unchanged++;
      }
      continue;
    }

    // Regular file
    const targetBuf = fs.readFileSync(targetEntry.absPath);
    if (baseEntry && baseEntry.kind === 'file') {
      const baseBuf = fs.readFileSync(baseEntry.absPath);
      if (baseBuf.length === targetBuf.length && baseBuf.equals(targetBuf) && baseEntry.mode === targetEntry.mode) {
        stats.unchanged++;
        continue;
      }
      const targetSha = sha256Hex(targetBuf);
      const baseSha = sha256Hex(baseBuf);
      if (baseBuf.length !== targetBuf.length || !baseBuf.equals(targetBuf)) {
        if (targetBuf.length >= 128) {
          const rawDelta = generateDeltaRaw(baseBuf, targetBuf);
          if (rawDelta.length < targetBuf.length * deltaRatioThreshold) {
            ops.push({
              op: 'delta',
              path: relPath,
              mode: targetEntry.mode,
              offset: payloadOffset,
              length: rawDelta.length,
              baseSha256: baseSha,
              sha256: targetSha,
            });
            payloadChunks.push(rawDelta);
            payloadOffset += rawDelta.length;
            stats.deltas++;
            stats.deltaBytes += rawDelta.length;
            continue;
          }
        }
      }
      ops.push({
        op: 'replace',
        path: relPath,
        mode: targetEntry.mode,
        offset: payloadOffset,
        length: targetBuf.length,
        sha256: targetSha,
      });
      payloadChunks.push(targetBuf);
      payloadOffset += targetBuf.length;
      stats.replaced++;
      stats.replaceBytes += targetBuf.length;
    } else {
      const targetSha = sha256Hex(targetBuf);
      ops.push({
        op: 'replace',
        path: relPath,
        mode: targetEntry.mode,
        offset: payloadOffset,
        length: targetBuf.length,
        sha256: targetSha,
      });
      payloadChunks.push(targetBuf);
      payloadOffset += targetBuf.length;
      stats.replaced++;
      stats.replaceBytes += targetBuf.length;
    }
  }

  const manifest = {
    format: 'RBBUNDLE1',
    ...(fromVersion ? { fromVersion } : {}),
    ...(toVersion ? { toVersion } : {}),
    baseFingerprint,
    targetFingerprint,
    ops,
  };
  const headerBuf = Buffer.from(JSON.stringify(manifest), 'utf8');
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(headerBuf.length, 0);
  const rawBundle = Buffer.concat([BUNDLE_MAGIC, lenBuf, headerBuf, ...payloadChunks]);
  const gzBuf = zlib.gzipSync(rawBundle, { level: 6 });

  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, gzBuf);
  }
  return {
    gzBuf,
    manifest,
    rawSize: rawBundle.length,
    gzSize: gzBuf.length,
    sha256: sha256Hex(gzBuf),
    stats,
  };
}

function findBuildToolsDir() {
  const roots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    '/usr/local/lib/android/sdk',
    path.join(os.homedir(), 'Library/Android/sdk'),
    path.join(os.homedir(), 'Android/Sdk'),
  ].filter(Boolean);

  for (const root of roots) {
    const btDir = path.join(root, 'build-tools');
    if (!fs.existsSync(btDir)) continue;
    const versions = fs
      .readdirSync(btDir)
      .filter((name) => /^\d+(\.\d+)*$/.test(name))
      .sort((a, b) => {
        const pa = a.split('.').map(Number);
        const pb = b.split('.').map(Number);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
          const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
          if (diff !== 0) return diff;
        }
        return 0;
      });
    if (versions.length > 0) {
      return path.join(btDir, versions[versions.length - 1]);
    }
  }
  throw new Error('Could not locate Android SDK build-tools (set ANDROID_HOME)');
}

function inspectApkMetadata(apkPath, buildToolsDir) {
  const aapt2 = path.join(buildToolsDir, process.platform === 'win32' ? 'aapt2.exe' : 'aapt2');
  const apksigner = path.join(buildToolsDir, process.platform === 'win32' ? 'apksigner.bat' : 'apksigner');
  const badging = execFileSync(aapt2, ['dump', 'badging', apkPath], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const pkgLine = badging.split('\n').find((l) => l.startsWith('package:')) ?? '';
  const packageName = /name='([^']+)'/.exec(pkgLine)?.[1] ?? '';
  const versionCode = Number(/versionCode='([^']+)'/.exec(pkgLine)?.[1] ?? '0');
  const versionName = /versionName='([^']+)'/.exec(pkgLine)?.[1] ?? '';

  const certOut = execFileSync(apksigner, ['verify', '--print-certs', apkPath], {
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  const certShaRaw = /certificate SHA-256 digest:\s*([0-9a-fA-F:]+)/.exec(certOut)?.[1] ?? '';
  const certificateSha256 = certShaRaw.replace(/[^0-9a-fA-F]/g, '').toLowerCase();

  if (!packageName || !versionCode || !versionName) {
    throw new Error(`Failed to parse APK metadata from ${apkPath}`);
  }
  if (certificateSha256.length !== 64) {
    throw new Error(`Failed to read signing certificate SHA-256 from ${apkPath}`);
  }
  const buf = fs.readFileSync(apkPath);
  return {
    filePath: path.resolve(apkPath),
    fileName: path.basename(apkPath),
    packageName,
    versionCode,
    versionName,
    certificateSha256,
    sha256: sha256Hex(buf),
    size: buf.length,
    mtimeMs: fs.statSync(apkPath).mtimeMs,
    buf,
  };
}

function inspectIpaMetadata(ipaPath) {
  const entriesOut = execFileSync('unzip', ['-Z1', ipaPath], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const entries = entriesOut.split(/\r?\n/).filter(Boolean);
  const plistEntry = entries.find((e) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(e));
  if (!plistEntry) {
    throw new Error(`Could not locate Info.plist inside IPA: ${ipaPath}`);
  }
  const hasProfile = entries.some((e) => /^Payload\/[^/]+\.app\/embedded\.mobileprovision$/.test(e));
  const rawPlist = execFileSync('unzip', ['-p', ipaPath, plistEntry], { maxBuffer: 4 * 1024 * 1024 });
  const jsonText =
    process.platform === 'darwin'
      ? execFileSync('plutil', ['-convert', 'json', '-o', '-', '-'], {
          input: rawPlist,
          encoding: 'utf8',
          maxBuffer: 4 * 1024 * 1024,
        })
      : execFileSync(
          'python3',
          ['-c', 'import json, plistlib, sys; print(json.dumps(plistlib.loads(sys.stdin.buffer.read()), default=str))'],
          {
            input: rawPlist,
            encoding: 'utf8',
            maxBuffer: 4 * 1024 * 1024,
          },
        );
  const info = JSON.parse(jsonText);
  const buf = fs.readFileSync(ipaPath);
  return {
    filePath: path.resolve(ipaPath),
    fileName: path.basename(ipaPath),
    bundleId: String(info.CFBundleIdentifier ?? 'dev.rokbot.app'),
    versionName: String(info.CFBundleShortVersionString ?? '0.1.0'),
    versionCode: Number.parseInt(String(info.CFBundleVersion ?? '1'), 10) || 1,
    provisioned: hasProfile,
    sha256: sha256Hex(buf),
    size: buf.length,
    buf,
  };
}

function readPackageVersion(relPath, fallback = '0.1.0') {
  try {
    const full = path.join(REPO_ROOT, relPath);
    const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : fallback;
  } catch {
    return fallback;
  }
}

export function buildAttachmentDisposition(fileName) {
  const safeName = String(fileName || 'download')
    .replace(/[\r\n"\\]+/g, '_')
    .trim() || 'download';
  return `attachment; filename="${safeName}"`;
}

function urlBasename(rawUrl) {
  if (!rawUrl) return '';
  try {
    return path.basename(new URL(rawUrl).pathname);
  } catch {
    return path.basename(String(rawUrl).split('?')[0]);
  }
}

export function shouldSkipQueuedKey(key, { uploadLatestCopies = false } = {}) {
  return Boolean(!uploadLatestCopies && String(key || '').startsWith('latest/'));
}

export function isImmutableArtifactUpload(upload) {
  return Boolean(
    upload &&
      (String(upload.key || '').startsWith('releases/') || String(upload.key || '').startsWith('box/')) &&
      String(upload.cacheControl || '').includes('immutable'),
  );
}

async function remoteObjectMatchesSize(domain, key, expectedSize) {
  try {
    const res = await fetch(`${domain}/${key}`, {
      method: 'HEAD',
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return false;
    const rawLen = res.headers.get('content-length');
    if (rawLen === null || rawLen === '') return false;
    const remoteSize = Number(rawLen);
    return Number.isFinite(remoteSize) && remoteSize === expectedSize;
  } catch {
    return false;
  }
}

async function r2GetJsonAsync(bucket, key) {
  try {
    const { stdout } = await execFileAsync(
      'wrangler',
      ['r2', 'object', 'get', `${bucket}/${key}`, '--pipe', '--remote'],
      { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function fetchExistingManifest(url) {
  try {
    const sep = url.includes('?') ? '&' : '?';
    const res = await fetch(`${url}${sep}t=${Date.now()}`, {
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'RokBot-Updater/1.0',
      },
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json && typeof json === 'object' ? json : null;
  } catch {
    return null;
  }
}

export async function runWithConcurrency(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(12, Math.floor(Number(concurrency) || 6)));
  const results = new Array(items.length);
  let nextIdx = 0;
  let firstError = null;
  const runWorker = async () => {
    while (nextIdx < items.length && !firstError) {
      const idx = nextIdx++;
      try {
        results[idx] = await worker(items[idx], idx);
      } catch (err) {
        if (!firstError) firstError = err;
        throw err;
      }
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

function manifestTimestampMs(manifest) {
  if (!manifest || typeof manifest !== 'object') return -1;
  const raw = manifest.publishedAt || manifest.pubDate || '';
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function mergeNewerManifest(remoteManifest, localStateManifest) {
  const hasRemote = remoteManifest && typeof remoteManifest === 'object';
  const hasLocal = localStateManifest && typeof localStateManifest === 'object';
  if (!hasRemote && !hasLocal) return null;
  if (!hasRemote) return localStateManifest;
  if (!hasLocal) return remoteManifest;
  const remoteTs = manifestTimestampMs(remoteManifest);
  const localTs = manifestTimestampMs(localStateManifest);
  return localTs > remoteTs ? localStateManifest : remoteManifest;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

export async function withManifestLock(lockDir, fn, opts = {}) {
  const retryMs = opts.retryMs ?? 200;
  const staleMs = opts.staleMs ?? 180_000;
  const timeoutMs = opts.timeoutMs ?? 240_000;
  const ownerFile = path.join(lockDir, 'owner.json');
  const start = Date.now();
  let acquired = false;
  while (!acquired) {
    try {
      fs.mkdirSync(lockDir);
      fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      acquired = true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(lockDir);
        let ownerPid = 0;
        let createdAt = stat.mtimeMs;
        if (fs.existsSync(ownerFile)) {
          const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
          ownerPid = Number(owner?.pid) || 0;
          createdAt = Number(owner?.createdAt) || createdAt;
        }
        if (Date.now() - createdAt > staleMs && !isPidAlive(ownerPid)) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        // Race while lock is being released; retry cleanly.
      }
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for manifest lock: ${lockDir}`);
      }
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

function readLocalPublishState(statePath) {
  try {
    if (!fs.existsSync(statePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeLocalPublishStateAtomic(statePath, state) {
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmpPath, statePath);
}

function renderOtaManifestPlist({ ipaUrl, bundleId, versionName, title = 'RokBot' }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>items</key>
  <array>
    <dict>
      <key>assets</key>
      <array>
        <dict>
          <key>kind</key>
          <string>software-package</string>
          <key>url</key>
          <string>${escapeXml(ipaUrl)}</string>
        </dict>
      </array>
      <key>metadata</key>
      <dict>
        <key>bundle-identifier</key>
        <string>${escapeXml(bundleId)}</string>
        <key>bundle-version</key>
        <string>${escapeXml(versionName)}</string>
        <key>kind</key>
        <string>software</string>
        <key>title</key>
        <string>${escapeXml(title)}</string>
      </dict>
    </dict>
  </array>
</dict>
</plist>
`;
}

export function parseArgs(argv) {
  const args = {
    apk: '',
    baselines: [],
    baselineDir: '',
    maxBaselines: 5,
    macDmg: '',
    macZip: '',
    macVersion: '',
    macNotarized: false,
    macTeamId: '33R6USA42W',
    macBaselines: [],
    winExe: '',
    winPortable: '',
    winZip: '',
    winVersion: '',
    winBaselines: [],
    linuxAppImage: '',
    linuxDeb: '',
    linuxArm64AppImage: '',
    linuxArm64Deb: '',
    linuxVersion: '',
    linuxBaselines: [],
    iosIpa: '',
    iosVersion: '',
    iosBuild: 0,
    iosBundleId: '',
    iosTeamId: '33R6USA42W',
    iosProvisioned: null,
    iosBaselines: [],
    webDist: '',
    webVersion: '',
    hostDir: '',
    hostTar: '',
    hostVersion: '',
    hostWebDist: '',
    packageHostTar: '',
    hostOnline: true,
    boxImage: '',
    boxDigest: '',
    boxVersion: '',
    boxTar: '',
    assetsDir: '',
    skipSiteAssets: false,
    uploadLatestCopies: false,
    skipExisting: true,
    concurrency: 6,
    bucket: 'rokbot-updates',
    domain: 'https://updates.rokbot.cosfoc.com',
    channel: 'update',
    notes: '',
    notesFile: '',
    notesZh: '',
    notesZhFile: '',
    notesEn: '',
    notesEnFile: '',
    notesLocalesFile: '',
    platforms: [],
    updateNotesOnly: false,
    stageDir: '',
    dryRun: false,
    deployCdn: false,
    notifyHost: '',
    hostToken: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Missing value for ${k}`);
      return v;
    };
    switch (k) {
      case '--apk':
        args.apk = next();
        break;
      case '--baselines':
        args.baselines = next().split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case '--baseline-dir':
        args.baselineDir = next();
        break;
      case '--max-baselines':
        args.maxBaselines = Math.max(0, Number(next()) || 0);
        break;
      case '--mac-dmg':
        args.macDmg = next();
        break;
      case '--mac-zip':
        args.macZip = next();
        break;
      case '--mac-version':
      case '--desktop-version':
        args.macVersion = next();
        break;
      case '--mac-notarized':
        args.macNotarized = true;
        break;
      case '--mac-team-id':
        args.macTeamId = next();
        break;
      case '--mac-baselines':
        args.macBaselines = next().split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case '--win-exe':
        args.winExe = next();
        break;
      case '--win-portable':
        args.winPortable = next();
        break;
      case '--win-zip':
        args.winZip = next();
        break;
      case '--win-version':
        args.winVersion = next();
        break;
      case '--win-baselines':
        args.winBaselines = next().split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case '--linux-appimage':
        args.linuxAppImage = next();
        break;
      case '--linux-deb':
        args.linuxDeb = next();
        break;
      case '--linux-arm64-appimage':
        args.linuxArm64AppImage = next();
        break;
      case '--linux-arm64-deb':
        args.linuxArm64Deb = next();
        break;
      case '--linux-version':
        args.linuxVersion = next();
        break;
      case '--linux-baselines':
        args.linuxBaselines = next().split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case '--host-online':
        args.hostOnline = true;
        break;
      case '--host-offline':
        args.hostOnline = false;
        break;
      case '--ios-ipa':
        args.iosIpa = next();
        break;
      case '--ios-version':
        args.iosVersion = next();
        break;
      case '--ios-build':
        args.iosBuild = Number(next()) || 0;
        break;
      case '--ios-bundle-id':
        args.iosBundleId = next();
        break;
      case '--ios-team-id':
        args.iosTeamId = next();
        break;
      case '--ios-provisioned':
        args.iosProvisioned = next() === '1';
        break;
      case '--ios-baselines':
        args.iosBaselines = next().split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case '--web-dist':
        args.webDist = next();
        break;
      case '--web-version':
        args.webVersion = next();
        break;
      case '--host-dir':
        args.hostDir = next();
        break;
      case '--host-tar':
        args.hostTar = next();
        break;
      case '--host-version':
        args.hostVersion = next();
        break;
      case '--host-web-dist':
        args.hostWebDist = next();
        break;
      case '--package-host-tar':
        args.packageHostTar = next();
        break;
      case '--box-image':
        args.boxImage = next();
        break;
      case '--box-digest':
        args.boxDigest = next();
        break;
      case '--box-version':
        args.boxVersion = next();
        break;
      case '--box-tar':
        args.boxTar = next();
        break;
      case '--assets-dir':
        args.assetsDir = next();
        break;
      case '--skip-site-assets':
        args.skipSiteAssets = true;
        break;
      case '--upload-latest-copies':
        args.uploadLatestCopies = true;
        break;
      case '--skip-latest-copies':
        args.uploadLatestCopies = false;
        break;
      case '--skip-existing':
        args.skipExisting = true;
        break;
      case '--force-upload':
      case '--no-skip-existing':
        args.skipExisting = false;
        break;
      case '--concurrency':
        args.concurrency = Math.max(1, Math.min(12, Math.floor(Number(next()) || 6)));
        break;
      case '--bucket':
        args.bucket = next();
        break;
      case '--domain':
        args.domain = next().replace(/\/+$/, '');
        break;
      case '--channel': {
        const raw = next();
        args.channel = raw === 'beta' ? 'beta' : raw === 'stable' ? 'stable' : 'update';
        break;
      }
      case '--notes':
        args.notes = next();
        break;
      case '--notes-file':
        args.notesFile = next();
        break;
      case '--notes-zh':
        args.notesZh = next();
        break;
      case '--notes-zh-file':
        args.notesZhFile = next();
        break;
      case '--notes-en':
        args.notesEn = next();
        break;
      case '--notes-en-file':
        args.notesEnFile = next();
        break;
      case '--notes-locales-file':
        args.notesLocalesFile = next();
        break;
      case '--platforms':
        args.platforms = next().split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        break;
      case '--update-notes-only':
        args.updateNotesOnly = true;
        break;
      case '--stage-dir':
        args.stageDir = next();
        break;
      case '--dry-run':
        args.dryRun = true;
        break;
      case '--deploy-cdn':
        args.deployCdn = true;
        break;
      case '--notify-host':
        args.notifyHost = next().replace(/\/+$/, '');
        break;
      case '--host-token':
        args.hostToken = next();
        break;
      case '--help':
      case '-h':
        console.log('Usage: node scripts/publish-cf-release.mjs [--apk ...] [--mac-dmg ... --mac-zip ...] [--ios-ipa ...] [--web-dist ...] [--dry-run]');
        process.exit(0);
      default:
        throw new Error(`Unknown flag: ${k}`);
    }
  }
  return args;
}

function renderDeltaTable(deltas, targetSize, label) {
  if (!Array.isArray(deltas) || deltas.length === 0) return '';
  const rows = deltas
    .map((d) => {
      const fromLabel = d.fromVersionName
        ? `v${escapeHtml(d.fromVersionName)}${d.fromVersionCode ? ` (${d.fromVersionCode})` : ''}`
        : d.fromVersion
          ? `v${escapeHtml(d.fromVersion)}`
          : 'baseline';
      const baseSha = String(d.fromApkSha256 ?? d.fromSha256 ?? '');
      const savings = targetSize > 0 ? ((1 - d.size / targetSize) * 100).toFixed(1) : '0.0';
      return `<tr>
        <td>${fromLabel}</td>
        <td class="mono">${escapeHtml(baseSha.slice(0, 10))}…</td>
        <td>${formatBytes(d.size)} <span class="badge-save">-${savings}%</span></td>
        <td><a class="inline-link" href="${escapeHtml(d.url)}">下载补丁</a></td>
      </tr>`;
    })
    .join('\n');
  return `<details class="delta-block">
    <summary>${escapeHtml(label)} 增量补丁 (RBDELTA1 · ${deltas.length} 个基准)</summary>
    <div class="table-wrap">
      <table>
        <thead><tr><th>起始版本</th><th>基准 SHA-256</th><th>补丁大小</th><th>操作</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </details>`;
}

function renderHostInstallScript({ domain, versionName }) {
  return `#!/usr/bin/env sh
set -eu

DOMAIN="\${ROKBOT_UPDATE_DOMAIN:-${domain}}"
INSTALL_DIR="\${ROKBOT_HOST_HOME:-$HOME/.rokbot-host}"
UA="RokBot-Updater/1.0"

echo "=== RokBot Host 安装 / 升级脚本 (v${versionName}) ==="

if ! command -v node >/dev/null 2>&1; then
  echo "错误：未检测到 Node.js，请先安装 Node.js >= 22。" >&2
  exit 1
fi

NODE_MAJOR=$(node -p "parseInt(process.versions.node.split('.')[0], 10)")
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "错误：当前 Node.js 版本为 $(node -v)，请升级至 >= 22。" >&2
  exit 1
fi

TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT

echo "-> 读取版本清单：$DOMAIN/host.json"
MANIFEST_JSON=$(curl -fsSL -A "$UA" "$DOMAIN/host.json")

DOWNLOAD_URL=$(node -e "const m = JSON.parse(process.argv[1]); process.stdout.write(m.downloadUrl || m.url || '');" "$MANIFEST_JSON")
EXPECTED_SHA=$(node -e "const m = JSON.parse(process.argv[1]); process.stdout.write(m.sha256 || '');" "$MANIFEST_JSON")
TARGET_VER=$(node -e "const m = JSON.parse(process.argv[1]); process.stdout.write(m.version || m.versionName || '');" "$MANIFEST_JSON")

if [ -z "$DOWNLOAD_URL" ]; then
  echo "错误：host.json 未包含有效下载地址。" >&2
  exit 1
fi

TAR_FILE="$TMP_DIR/rokbot-host.tar.gz"
echo "-> 下载 RokBot Host v$TARGET_VER ..."
curl -fL -A "$UA" "$DOWNLOAD_URL" -o "$TAR_FILE"

if [ -n "$EXPECTED_SHA" ]; then
  if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL_SHA=$(sha256sum "$TAR_FILE" | awk '{print $1}')
  elif command -v shasum >/dev/null 2>&1; then
    ACTUAL_SHA=$(shasum -a 256 "$TAR_FILE" | awk '{print $1}')
  else
    ACTUAL_SHA=""
  fi
  if [ -n "$ACTUAL_SHA" ] && [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
    echo "错误：SHA-256 校验失败！(期望 $EXPECTED_SHA，实际 $ACTUAL_SHA)" >&2
    exit 1
  fi
  echo "-> SHA-256 校验通过"
fi

EXTRACT_DIR="$TMP_DIR/extract"
mkdir -p "$EXTRACT_DIR" "$INSTALL_DIR"
tar -xzf "$TAR_FILE" -C "$EXTRACT_DIR"

SRC_ROOT=$(find "$EXTRACT_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)
if [ -z "$SRC_ROOT" ]; then
  SRC_ROOT="$EXTRACT_DIR"
fi

echo "-> 部署至 $INSTALL_DIR（保留已有 .data 数据目录）..."
cp -R "$SRC_ROOT/." "$INSTALL_DIR/"
chmod +x "$INSTALL_DIR/start.sh" 2>/dev/null || true

if command -v npm >/dev/null 2>&1; then
  echo "-> 安装运行时依赖..."
  (cd "$INSTALL_DIR" && npm install --omit=dev --no-audit --no-fund)
fi

echo ""
echo "=== 安装完成！==="
echo "启动命令："
echo "  cd \"$INSTALL_DIR\" && ./start.sh --port 18990 --host 0.0.0.0"
`;
}

function renderHostStartScript() {
  return `#!/usr/bin/env sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

if ! command -v node >/dev/null 2>&1; then
  echo "错误：未检测到 Node.js，请先安装 Node.js >= 22。" >&2
  exit 1
fi

NODE_MAJOR=$(node -p "parseInt(process.versions.node.split('.')[0], 10)")
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "错误：当前 Node.js 版本为 $(node -v)，请升级至 >= 22。" >&2
  exit 1
fi

if [ ! -d "$SCRIPT_DIR/node_modules" ] && command -v npm >/dev/null 2>&1; then
  echo "[rokbot-host] 首次启动，安装运行时依赖..."
  (cd "$SCRIPT_DIR" && npm install --omit=dev --no-audit --no-fund)
fi

if [ -d "$SCRIPT_DIR/web-dist" ] && [ -z "\${ROKBOT_WEB_DIST:-}" ]; then
  export ROKBOT_WEB_DIST="$SCRIPT_DIR/web-dist"
fi

exec node "$SCRIPT_DIR/dist/cli.standalone.mjs" "$@"
`;
}

function renderHostOfflineInstallScript() {
  return `#!/usr/bin/env sh
set -eu
echo "提示：请使用旧版 Host，新版 RokBot Host 还在开发中，已从更新页面暂时下线。" >&2
exit 1
`;
}

export function renderLandingHtml({ domain, publishedAt, channel, releaseNotes, android, mac, win, linux, ios, host, web, hasSiteAssets = false, assetHashes = {} }) {
  const asset = (name) => {
    const hash = assetHashes[name];
    return hash ? `${domain}/assets/site/${name}?v=${hash}` : `${domain}/assets/site/${name}`;
  };
  const logoSrc = hasSiteAssets ? asset('logo-256.png') : '';
  const faviconTag = hasSiteAssets ? `<link rel="icon" type="image/png" href="${escapeHtml(asset('favicon-32.png'))}" />` : '';

  const isHostOffline = !host || host.disabled === true || !(host.downloadUrl || host.url);
  const hostOfflineMessage =
    (host && typeof host.message === 'string' && host.message.trim()) ||
    '请使用旧版 Host，新版 Host 还在开发中，已从更新页面暂时下线。';

  const macDmgFile = urlBasename(mac?.dmgUrl || mac?.downloadUrl);
  const macZipFile = urlBasename(mac?.zipUrl);
  const winExeFile = urlBasename(win?.exeUrl);
  const winZipFile = urlBasename(win?.zipUrl);
  const winPortFile = urlBasename(win?.portableUrl);
  const linuxAppImageFile = urlBasename(linux?.appImageUrl);
  const linuxDebFile = urlBasename(linux?.debUrl);
  const linuxArm64AppImageFile = urlBasename(linux?.arm64?.appImageUrl);
  const linuxArm64DebFile = urlBasename(linux?.arm64?.debUrl);
  const iosIpaFile = urlBasename(ios?.ipaUrl || ios?.downloadUrl);
  const androidApkFile = urlBasename(android?.apkUrl || android?.url);
  const hostFile = isHostOffline ? '' : urlBasename(host?.downloadUrl || host?.url);
  const webFile = urlBasename(web?.downloadUrl || web?.url);

  const installCmd = `curl -fsSL -A "RokBot-Updater/1.0" ${domain}/install-host.sh | sh`;

  const versionParts = [
    android?.versionName ? `Android v${android.versionName}` : '',
    mac?.version || mac?.versionName ? `Desktop v${mac.version ?? mac.versionName}` : '',
    !isHostOffline && (host?.version || host?.versionName) ? `Host v${host.version ?? host.versionName}` : '',
    ios?.versionName || ios?.version ? `iOS v${ios.versionName ?? ios.version}` : '',
  ].filter(Boolean);

  const renderShaLine = (label, sha) =>
    sha
      ? `<div class="sha-row"><span class="sha-label">${escapeHtml(label)}</span><code class="sha-val">${escapeHtml(sha.slice(0, 18))}…${escapeHtml(sha.slice(-8))}</code><button type="button" class="copy-mini" data-copy="${escapeHtml(sha)}">复制</button></div>`
      : '';

  const macCard = mac
    ? `<article class="dl-card" id="dl-mac" data-platform="mac">
        <div class="dl-head">
          <div class="dl-title-wrap">
            <div class="os-badge">macOS</div>
            <div>
              <h3>macOS Desktop</h3>
              <p class="dl-sub">Apple Silicon (arm64) · 原生 Electron</p>
            </div>
          </div>
          <span class="pill-ver">v${escapeHtml(mac.version ?? mac.versionName ?? '-')}</span>
        </div>
        <div class="meta">
          ${mac.teamId ? `<span class="tag">Team ${escapeHtml(mac.teamId)}</span>` : ''}
          <span class="tag">${mac.notarized ? 'Developer ID · 已公证' : 'Developer ID 签名'}</span>
          ${mac.dmgSize ? `<span class="tag">DMG ${formatBytes(mac.dmgSize)}</span>` : ''}
        </div>
        <div class="actions">
          <a class="btn primary" href="${escapeHtml(mac.dmgUrl || mac.downloadUrl)}"${macDmgFile ? ` download="${escapeHtml(macDmgFile)}"` : ''}>下载 DMG</a>
          ${mac.zipUrl ? `<a class="btn" href="${escapeHtml(mac.zipUrl)}"${macZipFile ? ` download="${escapeHtml(macZipFile)}"` : ''}>App ZIP</a>` : ''}
          ${mac.latestDmgUrl ? `<a class="btn ghost" href="${escapeHtml(mac.latestDmgUrl)}"${macDmgFile ? ` download="${escapeHtml(macDmgFile)}"` : ''}>最新链接</a>` : ''}
          <a class="btn ghost" href="${escapeHtml(domain)}/mac.json">mac.json</a>
        </div>
        ${renderShaLine('DMG SHA-256', mac.dmgSha256)}
        ${renderDeltaTable(mac.deltas, mac.size || 0, 'macOS')}
      </article>`
    : '';

  const winCard = win && (win.exeUrl || win.zipUrl || win.portableUrl || win.sha256)
    ? `<article class="dl-card" id="dl-win" data-platform="win">
        <div class="dl-head">
          <div class="dl-title-wrap">
            <div class="os-badge">Win</div>
            <div>
              <h3>Windows Desktop</h3>
              <p class="dl-sub">x64 · 桌面端完整体验</p>
            </div>
          </div>
          <span class="pill-ver">v${escapeHtml(win.version ?? win.versionName ?? '-')}</span>
        </div>
        <div class="meta">
          ${win.exeSize ? `<span class="tag">EXE ${formatBytes(win.exeSize)}</span>` : ''}
          ${win.size ? `<span class="tag">ZIP ${formatBytes(win.size)}</span>` : ''}
          <span class="tag">${escapeHtml(win.track || channel)}</span>
        </div>
        <div class="actions">
          ${win.exeUrl ? `<a class="btn primary" href="${escapeHtml(win.exeUrl)}"${winExeFile ? ` download="${escapeHtml(winExeFile)}"` : ''}>下载安装包 (.exe)</a>` : ''}
          ${win.zipUrl ? `<a class="btn ${win.exeUrl ? '' : 'primary'}" href="${escapeHtml(win.zipUrl)}"${winZipFile ? ` download="${escapeHtml(winZipFile)}"` : ''}>下载便携包 (.zip)</a>` : ''}
          ${win.latestZipUrl ? `<a class="btn ghost" href="${escapeHtml(win.latestZipUrl)}"${winZipFile ? ` download="${escapeHtml(winZipFile)}"` : ''}>最新链接</a>` : ''}
          ${win.portableUrl ? `<a class="btn ghost" href="${escapeHtml(win.portableUrl)}"${winPortFile ? ` download="${escapeHtml(winPortFile)}"` : ''}>Portable</a>` : ''}
          <a class="btn ghost" href="${escapeHtml(domain)}/win.json">win.json</a>
        </div>
        ${renderShaLine('EXE SHA-256', win.exeSha256)}
        ${win.sha256 && win.sha256 !== win.exeSha256 ? renderShaLine('ZIP SHA-256', win.sha256) : ''}
        ${renderDeltaTable(win.deltas, win.size || 0, 'Windows')}
      </article>`
    : '';

  const hasLinuxDownloads = Boolean(
    linux &&
      (linux.appImageUrl ||
        linux.debUrl ||
        linux.arm64?.appImageUrl ||
        linux.arm64?.debUrl),
  );
  const linuxCard = hasLinuxDownloads
    ? `<article class="dl-card" id="dl-linux" data-platform="linux">
        <div class="dl-head">
          <div class="dl-title-wrap">
            <div class="os-badge">Linux</div>
            <div>
              <h3>Linux Desktop</h3>
              <p class="dl-sub">${linux.arm64?.appImageUrl || linux.arm64?.debUrl ? 'x64 / arm64' : 'x64'} · AppImage &amp; DEB</p>
            </div>
          </div>
          <span class="pill-ver">v${escapeHtml(linux.version ?? linux.versionName ?? '-')}</span>
        </div>
        <div class="meta">
          ${linux.appImageSize ? `<span class="tag">x64 AppImage ${formatBytes(linux.appImageSize)}</span>` : ''}
          ${linux.debSize ? `<span class="tag">x64 DEB ${formatBytes(linux.debSize)}</span>` : ''}
          ${linux.arm64?.appImageSize ? `<span class="tag">arm64 AppImage ${formatBytes(linux.arm64.appImageSize)}</span>` : ''}
          ${linux.arm64?.debSize ? `<span class="tag">arm64 DEB ${formatBytes(linux.arm64.debSize)}</span>` : ''}
          <span class="tag">${escapeHtml(linux.track || channel)}</span>
        </div>
        <div class="actions">
          ${linux.appImageUrl ? `<a class="btn primary" href="${escapeHtml(linux.appImageUrl)}"${linuxAppImageFile ? ` download="${escapeHtml(linuxAppImageFile)}"` : ''}>下载 AppImage (x64)</a>` : ''}
          ${linux.debUrl ? `<a class="btn ${linux.appImageUrl ? '' : 'primary'}" href="${escapeHtml(linux.debUrl)}"${linuxDebFile ? ` download="${escapeHtml(linuxDebFile)}"` : ''}>下载 DEB (x64)</a>` : ''}
          ${linux.arm64?.appImageUrl ? `<a class="btn ghost" href="${escapeHtml(linux.arm64.appImageUrl)}"${linuxArm64AppImageFile ? ` download="${escapeHtml(linuxArm64AppImageFile)}"` : ''}>AppImage (arm64)</a>` : ''}
          ${linux.arm64?.debUrl ? `<a class="btn ghost" href="${escapeHtml(linux.arm64.debUrl)}"${linuxArm64DebFile ? ` download="${escapeHtml(linuxArm64DebFile)}"` : ''}>DEB (arm64)</a>` : ''}
          <a class="btn ghost" href="${escapeHtml(domain)}/linux.json">linux.json</a>
        </div>
        ${renderShaLine('x64 AppImage SHA-256', linux.appImageSha256)}
        ${renderShaLine('x64 DEB SHA-256', linux.debSha256)}
        ${renderShaLine('arm64 AppImage SHA-256', linux.arm64?.appImageSha256)}
        ${renderShaLine('arm64 DEB SHA-256', linux.arm64?.debSha256)}
        ${renderDeltaTable(linux.deltas, linux.appImageSize || linux.size || 0, 'Linux')}
      </article>`
    : '';

  const androidCard = android
    ? `<article class="dl-card" id="dl-android" data-platform="android">
        <div class="dl-head">
          <div class="dl-title-wrap">
            <div class="os-badge">APK</div>
            <div>
              <h3>Android Native</h3>
              <p class="dl-sub">Jetpack Compose 原生客户端 · 增量热更新</p>
            </div>
          </div>
          <span class="pill-ver">v${escapeHtml(android.versionName ?? '-')}${android.versionCode ? ` (${android.versionCode})` : ''}</span>
        </div>
        <div class="meta">
          <span class="tag">APK v3 正式签名</span>
          ${android.apkSize || android.size ? `<span class="tag">${formatBytes(android.apkSize || android.size)}</span>` : ''}
          <span class="tag">${escapeHtml(android.channel || channel)}</span>
        </div>
        <div class="actions">
          <a class="btn primary" href="${escapeHtml(android.apkUrl || android.url || `${domain}/latest/RokBot-android-latest.apk`)}"${androidApkFile ? ` download="${escapeHtml(androidApkFile)}"` : ''}>下载 APK</a>
          <a class="btn ghost" href="${escapeHtml(android.latestUrl || `${domain}/latest/RokBot-android-latest.apk`)}"${androidApkFile ? ` download="${escapeHtml(androidApkFile)}"` : ''}>最新链接</a>
          <a class="btn ghost" href="${escapeHtml(domain)}/android.json">android.json</a>
        </div>
        ${renderShaLine('APK SHA-256', android.apkSha256 || android.sha256)}
        ${renderDeltaTable(android.deltas, android.apkSize || android.size || 0, 'Android')}
      </article>`
    : '';

  const iosCard = ios
    ? `<article class="dl-card" id="dl-ios" data-platform="ios">
        <div class="dl-head">
          <div class="dl-title-wrap">
            <div class="os-badge">iOS</div>
            <div>
              <h3>iOS Native</h3>
              <p class="dl-sub">SwiftUI 原生客户端 · 对齐全端富文本与语音</p>
            </div>
          </div>
          <span class="pill-ver">v${escapeHtml(ios.versionName ?? ios.version ?? '-')}${ios.versionCode ? ` (${ios.versionCode})` : ''}</span>
        </div>
        <div class="meta">
          ${ios.teamId ? `<span class="tag">Team ${escapeHtml(ios.teamId)}</span>` : ''}
          <span class="tag">${ios.provisioned ? '支持 Safari OTA' : '签名归档 (待登记描述文件)'}</span>
          ${ios.size ? `<span class="tag">${formatBytes(ios.size)}</span>` : ''}
        </div>
        <div class="actions">
          ${ios.provisioned && ios.itmsServicesUrl ? `<a class="btn primary" href="${escapeHtml(ios.itmsServicesUrl)}">Safari 一键安装</a>` : ''}
          <a class="btn ${ios.provisioned ? '' : 'primary'}" href="${escapeHtml(ios.ipaUrl || ios.downloadUrl)}"${iosIpaFile ? ` download="${escapeHtml(iosIpaFile)}"` : ''}>下载 IPA</a>
          ${ios.latestUrl ? `<a class="btn ghost" href="${escapeHtml(ios.latestUrl)}"${iosIpaFile ? ` download="${escapeHtml(iosIpaFile)}"` : ''}>最新链接</a>` : ''}
          ${ios.otaManifestUrl ? `<a class="btn ghost" href="${escapeHtml(ios.otaManifestUrl)}">manifest.plist</a>` : ''}
          <a class="btn ghost" href="${escapeHtml(domain)}/ios.json">ios.json</a>
        </div>
        ${renderShaLine('IPA SHA-256', ios.sha256)}
        ${renderDeltaTable(ios.deltas, ios.size || 0, 'iOS')}
      </article>`
    : '';

  const hostCard = isHostOffline
    ? `<article class="dl-card" id="dl-host" data-platform="host" data-status="offline">
        <div class="dl-head">
          <div class="dl-title-wrap">
            <div class="os-badge dark">Host</div>
            <div>
              <h3>Host 服务端</h3>
              <p class="dl-sub">请使用旧版 Host，新版还在开发中</p>
            </div>
          </div>
          <span class="pill-ver pill-dev">开发中</span>
        </div>
        <p class="dl-offline-note">${escapeHtml(hostOfflineMessage)}当前全平台客户端（macOS、Windows、Linux、Android、iOS、Web）均兼容旧版 Host。</p>
        <div class="meta">
          <span class="tag tag-warn">暂未开放下载（开发中）</span>
          <span class="tag">请使用旧版 Host</span>
        </div>
      </article>`
    : `<article class="dl-card featured" id="dl-host" data-platform="host">
        <div class="dl-head">
          <div class="dl-title-wrap">
            <div class="os-badge dark">Host</div>
            <div>
              <h3>Host 服务端</h3>
              <p class="dl-sub">Node.js >= 22 + SQLite · 自托管全功能内核</p>
            </div>
          </div>
          <span class="pill-ver">v${escapeHtml(host.version ?? host.versionName ?? '-')}</span>
        </div>
        <div class="meta">
          ${host.includesWebUi ? '<span class="tag">内置 Web UI &amp; Admin</span>' : ''}
          <span class="tag">一键安装脚本</span>
          ${host.size ? `<span class="tag">${formatBytes(host.size)}</span>` : ''}
        </div>
        <div class="actions">
          <a class="btn primary" href="${escapeHtml(host.downloadUrl || host.url)}"${hostFile ? ` download="${escapeHtml(hostFile)}"` : ''}>下载 Host 包 (.tar.gz)</a>
          ${host.latestUrl ? `<a class="btn ghost" href="${escapeHtml(host.latestUrl)}"${hostFile ? ` download="${escapeHtml(hostFile)}"` : ''}>最新链接</a>` : ''}
          ${host.installScriptUrl ? `<a class="btn ghost" href="${escapeHtml(host.installScriptUrl)}">install-host.sh</a>` : ''}
          <a class="btn ghost" href="${escapeHtml(domain)}/host.json">host.json</a>
        </div>
        ${renderShaLine('SHA-256', host.sha256)}
      </article>`;

  const webCard = web
    ? `<article class="dl-card" id="dl-web" data-platform="web">
        <div class="dl-head">
          <div class="dl-title-wrap">
            <div class="os-badge">Web</div>
            <div>
              <h3>Web UI 静态包</h3>
              <p class="dl-sub">可独立托管至 Nginx / CDN / Cloudflare Pages</p>
            </div>
          </div>
          <span class="pill-ver">v${escapeHtml(web.version ?? web.versionName ?? '-')}</span>
        </div>
        <div class="meta">
          ${web.size ? `<span class="tag">${formatBytes(web.size)}</span>` : ''}
          <span class="tag">${escapeHtml(web.track || channel)}</span>
        </div>
        <div class="actions">
          <a class="btn primary" href="${escapeHtml(web.downloadUrl || web.url)}"${webFile ? ` download="${escapeHtml(webFile)}"` : ''}>下载静态包 (.tar.gz)</a>
          ${web.latestUrl ? `<a class="btn ghost" href="${escapeHtml(web.latestUrl)}"${webFile ? ` download="${escapeHtml(webFile)}"` : ''}>最新链接</a>` : ''}
          <a class="btn ghost" href="${escapeHtml(domain)}/web.json">web.json</a>
        </div>
        ${renderShaLine('SHA-256', web.sha256)}
      </article>`
    : '';

  const showcaseSection = hasSiteAssets
    ? `<section class="section" id="showcase">
        <div class="section-head">
          <span class="eyebrow">界面预览</span>
          <h2>为多智能体协作重新打磨的每一屏</h2>
          <p>点击任意截图可放大查看高清细节。</p>
        </div>
        <div class="tabs" role="tablist" aria-label="界面预览切换">
          <button type="button" class="tab active" data-tab="desktop">桌面工作台</button>
          <button type="button" class="tab" data-tab="canvas">交互式画布</button>
          <button type="button" class="tab" data-tab="host-ui">Host 控制台</button>
          <button type="button" class="tab" data-tab="connectors">连接器与 CUA</button>
          <button type="button" class="tab" data-tab="usage">用量与成本</button>
          <button type="button" class="tab" data-tab="ecosystem">形象与插件</button>
        </div>
        <div class="stage">
          <figure class="panel active" data-panel="desktop">
            <div class="shot-frame">
              <img src="${escapeHtml(asset('desktop-chat.png'))}" alt="RokBot 桌面工作台" loading="lazy" class="zoomable" data-caption="桌面工作台 — 三栏原生布局、Bot 间协作记录、上下文窗口与用量一览" />
            </div>
            <figcaption>三栏原生布局，实时展示 Bot 间协作动态、上下文窗口占比与今日用量。</figcaption>
          </figure>
          <figure class="panel" data-panel="canvas">
            <div class="shot-frame">
              <img src="${escapeHtml(asset('canvas-share.png'))}" alt="RokBot 交互式画布" loading="lazy" class="zoomable" data-caption="交互式画布 — 沙盒实时渲染可视化看板，支持私密或公开链接分享" />
            </div>
            <figcaption>沙盒实时渲染富交互看板，支持仅自己可见或生成公开链接一键分享。</figcaption>
          </figure>
          <figure class="panel" data-panel="host-ui">
            <div class="shot-frame">
              <img src="${escapeHtml(asset('host-overview.png'))}" alt="RokBot Host 管理控制台" loading="lazy" class="zoomable" data-caption="Host 控制台 — 单机 SQLite 自托管、实时 Token 统计、OAuth 多模型热切换" />
            </div>
            <figcaption>轻量自托管内核与管理后台，总览请求量、缓存命中率与多租户权限。</figcaption>
          </figure>
          <figure class="panel" data-panel="connectors">
            <div class="shot-frame">
              <img src="${escapeHtml(asset('host-connectors.png'))}" alt="RokBot 连接器与 CUA" loading="lazy" class="zoomable" data-caption="连接器与 CUA — 集成 Gmail / Drive / Notion / GitHub / Slack / MCP 与桌面视觉操控" />
            </div>
            <figcaption>统一管理 Gmail、Google Drive、Notion、GitHub、Slack、MCP 服务与桌面 CUA 驱动。</figcaption>
          </figure>
          <figure class="panel" data-panel="usage">
            <div class="shot-frame">
              <img src="${escapeHtml(asset('usage-analytics.png'))}" alt="RokBot 用量与成本统计" loading="lazy" class="zoomable" data-caption="用量与成本 — 缓存命中率、每小时趋势与单 Bot 模型调用明细" />
            </div>
            <figcaption>按今天 / 7 天 / 30 天维度透视 Token 构成、模型分布与每笔调用延迟。</figcaption>
          </figure>
          <figure class="panel" data-panel="ecosystem">
            <div class="two-up">
              <div class="shot-frame">
                <img src="${escapeHtml(asset('avatar-studio.png'))}" alt="RokBot 灵动头像定制" loading="lazy" class="zoomable" data-caption="灵动头像定制 — 20+ 有机形态与多种视觉风格实时预览" />
              </div>
              <div class="shot-frame">
                <img src="${escapeHtml(asset('web-plugins.png'))}" alt="RokBot 插件市场" loading="lazy" class="zoomable" data-caption="插件市场 — 声明式 UI 槽位、主题变量与斜杠命令扩展" />
              </div>
            </div>
            <figcaption>20+ 灵动有机形态头像定制，搭配声明式 UI 槽位与主题插件市场。</figcaption>
          </figure>
        </div>
      </section>

      <section class="section" id="mobile">
        <div class="section-head">
          <span class="eyebrow">原生移动端</span>
          <h2>iOS 与 Android，一致的细腻手感</h2>
          <p>原生 SwiftUI 与 Jetpack Compose 打造，支持流式回复、语音通话卡片、富文本交互与增量热更新。</p>
        </div>
        <div class="phone-grid">
          <figure class="phone-card">
            <div class="phone-bezel">
              <img src="${escapeHtml(asset('ios-chat.png'))}" alt="iOS 原生对话界面" loading="lazy" class="zoomable" data-caption="iOS 原生对话 — 沉浸式气泡、语音通话回执卡片与丝滑滚动" />
            </div>
            <figcaption><strong>iOS 原生对话</strong><span>语音通话卡片与富文本排版</span></figcaption>
          </figure>
          <figure class="phone-card">
            <div class="phone-bezel">
              <img src="${escapeHtml(asset('android-chat.png'))}" alt="Android 原生对话界面" loading="lazy" class="zoomable" data-caption="Android 原生对话 — 实时流式响应、触感反馈与 RBDELTA1 增量更新" />
            </div>
            <figcaption><strong>Android 原生对话</strong><span>流式响应与零抖动定位</span></figcaption>
          </figure>
          <figure class="phone-card">
            <div class="phone-bezel">
              <img src="${escapeHtml(asset('android-shapes.png'))}" alt="Android 灵动 Bot 形态选择" loading="lazy" class="zoomable" data-caption="Android 新建 Bot — 20+ 灵动有机形态与专属配色" />
            </div>
            <figcaption><strong>20+ 灵动 Bot 形态</strong><span>多种材质与配色实时预览</span></figcaption>
          </figure>
        </div>
      </section>`
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>RokBot — 全平台原生多智能体工作台</title>
  <meta name="description" content="${isHostOffline ? 'RokBot 是全平台原生多智能体协作工作台，覆盖 macOS、Windows、Linux、iOS、Android 与 Web，兼容旧版 Host（新版 Host 仍在开发中），支持 RBDELTA1 增量更新。' : 'RokBot 是全平台原生多智能体协作工作台，覆盖 macOS、Windows、Linux、iOS、Android、Web 与自托管 Host 服务端，支持 RBDELTA1 增量更新。'}" />
  <meta property="og:title" content="RokBot — 全平台原生多智能体工作台" />
  <meta property="og:description" content="${isHostOffline ? '你的专属多智能体团队，全平台原生直达。下载桌面端或移动端客户端，请继续使用旧版 Host（新版开发中）。' : '你的专属多智能体团队，全平台原生直达。下载桌面端、移动端或一键部署自托管 Host 服务端。'}" />
  <link rel="canonical" href="${escapeHtml(domain)}/" />
  ${hasSiteAssets ? `<meta property="og:image" content="${escapeHtml(asset('desktop-chat.png'))}" />` : ''}
  ${faviconTag}
  <style>
    :root {
      color-scheme: light;
      --bg: #fafafb;
      --bg-elev: #ffffff;
      --bg-soft: #f2f2f5;
      --bg-nav: rgba(250, 250, 251, 0.82);
      --text: #0f0f12;
      --text-2: #52525b;
      --muted: #71717a;
      --border: #e4e4e7;
      --border-soft: rgba(15, 15, 18, 0.08);
      --accent: #0f0f12;
      --accent-text: #ffffff;
      --term-bg: #111114;
      --term-text: #f4f4f5;
      --term-muted: #a1a1aa;
      --shadow-lg: 0 24px 64px -20px rgba(0, 0, 0, 0.16), 0 4px 16px -4px rgba(0, 0, 0, 0.06);
      --shadow-md: 0 12px 32px -12px rgba(0, 0, 0, 0.12);
    }
    html[data-theme="dark"] {
      color-scheme: dark;
      --bg: #09090b;
      --bg-elev: #121215;
      --bg-soft: #1c1c21;
      --bg-nav: rgba(9, 9, 11, 0.78);
      --text: #f4f4f5;
      --text-2: #c4c4cc;
      --muted: #93939f;
      --border: #27272c;
      --border-soft: rgba(255, 255, 255, 0.09);
      --accent: #f4f4f5;
      --accent-text: #09090b;
      --term-bg: #141418;
      --term-text: #f4f4f5;
      --term-muted: #a1a1aa;
      --shadow-lg: 0 24px 64px -20px rgba(0, 0, 0, 0.7), 0 0 0 1px rgba(255, 255, 255, 0.06);
      --shadow-md: 0 12px 32px -12px rgba(0, 0, 0, 0.55);
    }
    * { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.55;
      -webkit-font-smoothing: antialiased;
    }
    a { color: inherit; }
    .container { max-width: 1120px; margin: 0 auto; padding: 0 20px; }

    /* Sticky glass navbar */
    .nav {
      position: sticky; top: 0; z-index: 40;
      background: var(--bg-nav);
      backdrop-filter: saturate(180%) blur(18px);
      -webkit-backdrop-filter: saturate(180%) blur(18px);
      border-bottom: 1px solid var(--border-soft);
    }
    .nav-inner {
      height: 62px; display: flex; align-items: center; justify-content: space-between; gap: 16px;
    }
    .brand {
      display: inline-flex; align-items: center; gap: 10px;
      text-decoration: none; font-weight: 700; font-size: 16px; letter-spacing: -0.02em;
    }
    .brand img { width: 30px; height: 30px; border-radius: 8px; display: block; box-shadow: 0 2px 8px rgba(0,0,0,0.12); }
    .brand-dot {
      width: 28px; height: 28px; border-radius: 8px; background: var(--accent); color: var(--accent-text);
      display: inline-flex; align-items: center; justify-content: center; font-weight: 800; font-size: 14px;
    }
    .nav-links { display: flex; align-items: center; gap: 22px; font-size: 13.5px; color: var(--text-2); }
    .nav-links a { text-decoration: none; transition: color 0.15s; }
    .nav-links a:hover { color: var(--text); }
    .nav-right { display: flex; align-items: center; gap: 8px; }
    .icon-btn {
      width: 34px; height: 34px; border-radius: 999px; border: 1px solid var(--border);
      background: var(--bg-elev); color: var(--text); cursor: pointer;
      display: inline-flex; align-items: center; justify-content: center; font-size: 14px;
    }
    .icon-btn:hover { background: var(--bg-soft); }

    /* Buttons */
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      height: 38px; padding: 0 16px; border-radius: 999px; font-size: 13.5px; font-weight: 600;
      text-decoration: none; border: 1px solid var(--border); background: var(--bg-elev); color: var(--text);
      cursor: pointer; transition: transform 0.12s, background 0.15s, opacity 0.15s; white-space: nowrap;
    }
    .btn:hover { background: var(--bg-soft); }
    .btn:active { transform: scale(0.98); }
    .btn.primary { background: var(--accent); color: var(--accent-text); border-color: var(--accent); }
    .btn.primary:hover { opacity: 0.88; background: var(--accent); }
    .btn.ghost { background: transparent; }
    .btn.lg { height: 44px; padding: 0 22px; font-size: 14.5px; }
    .btn.sm { height: 32px; padding: 0 14px; font-size: 12.5px; }

    /* Hero */
    .hero { padding: 64px 0 40px; text-align: center; }
    .hero-badge {
      display: inline-flex; align-items: center; gap: 8px; padding: 5px 14px;
      border-radius: 999px; border: 1px solid var(--border); background: var(--bg-elev);
      font-size: 12.5px; color: var(--text-2); margin-bottom: 22px;
    }
    .hero-badge .dot { width: 7px; height: 7px; border-radius: 999px; background: #16a34a; }
    .hero h1 {
      margin: 0 auto 18px; max-width: 780px;
      font-size: clamp(32px, 5.4vw, 56px); line-height: 1.09; letter-spacing: -0.035em; font-weight: 760;
    }
    .hero-lead {
      margin: 0 auto 30px; max-width: 620px; font-size: clamp(15px, 1.9vw, 18px); color: var(--text-2);
    }
    .hero-cta { display: flex; flex-wrap: wrap; gap: 10px; justify-content: center; margin-bottom: 44px; }
    .hero-shot {
      position: relative; border-radius: 20px; overflow: hidden;
      border: 1px solid var(--border-soft); background: var(--bg-elev); box-shadow: var(--shadow-lg);
      max-width: 1020px; margin: 0 auto;
    }
    .hero-shot img { width: 100%; height: auto; display: block; cursor: zoom-in; }

    /* Features */
    .features {
      display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px;
      margin: 56px 0 12px;
    }
    .feat-card {
      background: var(--bg-elev); border: 1px solid var(--border); border-radius: 18px; padding: 20px;
    }
    .feat-icon {
      width: 34px; height: 34px; border-radius: 10px; background: var(--bg-soft);
      display: flex; align-items: center; justify-content: center; font-size: 16px; margin-bottom: 12px;
    }
    .feat-card h3 { margin: 0 0 6px; font-size: 15px; letter-spacing: -0.01em; }
    .feat-card p { margin: 0; font-size: 13px; color: var(--muted); }

    /* Section header */
    .section { padding: 68px 0 8px; }
    .section-head { text-align: center; max-width: 640px; margin: 0 auto 28px; }
    .eyebrow {
      display: inline-block; font-size: 12px; font-weight: 600; letter-spacing: 0.06em;
      text-transform: uppercase; color: var(--muted); margin-bottom: 8px;
    }
    .section-head h2 { margin: 0 0 10px; font-size: clamp(24px, 3.2vw, 34px); letter-spacing: -0.025em; }
    .section-head p { margin: 0; color: var(--text-2); font-size: 15px; }

    /* Interactive showcase tabs */
    .tabs {
      display: flex; flex-wrap: wrap; justify-content: center; gap: 6px;
      padding: 5px; border-radius: 999px; background: var(--bg-soft); border: 1px solid var(--border-soft);
      width: fit-content; max-width: 100%; margin: 0 auto 24px;
    }
    .tab {
      border: 0; background: transparent; color: var(--text-2); font-size: 13px; font-weight: 600;
      padding: 8px 15px; border-radius: 999px; cursor: pointer; transition: all 0.16s;
    }
    .tab:hover { color: var(--text); }
    .tab.active { background: var(--bg-elev); color: var(--text); box-shadow: 0 1px 4px rgba(0,0,0,0.08); }
    .stage { max-width: 1020px; margin: 0 auto; }
    .panel { display: none; margin: 0; animation: fadeUp 0.24s ease; }
    .panel.active { display: block; }
    @keyframes fadeUp { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: translateY(0); } }
    .shot-frame {
      border-radius: 18px; overflow: hidden; border: 1px solid var(--border-soft);
      background: var(--bg-elev); box-shadow: var(--shadow-md);
    }
    .shot-frame img { width: 100%; height: auto; display: block; cursor: zoom-in; }
    .two-up { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
    .panel figcaption { text-align: center; margin-top: 14px; font-size: 13.5px; color: var(--muted); }

    /* Mobile gallery */
    .phone-grid {
      display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 22px;
      max-width: 900px; margin: 0 auto;
    }
    .phone-card { margin: 0; text-align: center; }
    .phone-bezel {
      background: #141417; padding: 10px; border-radius: 34px;
      box-shadow: var(--shadow-lg); border: 1px solid rgba(255,255,255,0.12);
    }
    .phone-bezel img {
      width: 100%; aspect-ratio: 9 / 19.5; object-fit: cover; object-position: top;
      border-radius: 25px; display: block; cursor: zoom-in; background: #fff;
    }
    .phone-card figcaption { margin-top: 14px; display: flex; flex-direction: column; gap: 2px; }
    .phone-card figcaption strong { font-size: 14.5px; }
    .phone-card figcaption span { font-size: 12.5px; color: var(--muted); }

    /* Host deployment terminal */
    .host-box {
      background: var(--term-bg); color: var(--term-text); border-radius: 24px;
      padding: 32px; border: 1px solid rgba(255,255,255,0.08); box-shadow: var(--shadow-lg);
      display: grid; grid-template-columns: 1.05fr 1.15fr; gap: 28px; align-items: center;
    }
    .host-box h3 { margin: 0 0 8px; font-size: 24px; letter-spacing: -0.02em; }
    .host-box p { margin: 0 0 18px; color: var(--term-muted); font-size: 14px; }
    .host-feats { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 20px; }
    .host-tag {
      font-size: 12px; padding: 4px 10px; border-radius: 999px;
      background: rgba(255,255,255,0.08); color: #e4e4e7;
    }
    .host-box .btn.term-primary { background: #fff; color: #09090b; border-color: #fff; }
    .host-box .btn.term-ghost { background: transparent; color: #f4f4f5; border-color: rgba(255,255,255,0.22); }
    .host-box .btn.term-ghost:hover { background: rgba(255,255,255,0.1); }
    .term-panel {
      background: rgba(0,0,0,0.45); border: 1px solid rgba(255,255,255,0.12);
      border-radius: 16px; padding: 18px;
    }
    .term-top {
      display: flex; align-items: center; justify-content: space-between;
      margin-bottom: 12px; font-size: 12px; color: var(--term-muted);
    }
    .term-dots { display: flex; gap: 6px; }
    .term-dots span { width: 9px; height: 9px; border-radius: 999px; background: rgba(255,255,255,0.22); }
    .term-code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
      font-size: 12.5px; line-height: 1.65; color: #f4f4f5;
      overflow-x: auto; white-space: pre-wrap; word-break: break-all; margin: 0;
    }
    .term-muted { color: #71717a; }
    .copy-btn {
      font-size: 12px; font-weight: 600; padding: 4px 10px; border-radius: 999px;
      border: 1px solid rgba(255,255,255,0.2); background: rgba(255,255,255,0.08);
      color: #fff; cursor: pointer;
    }
    .copy-btn:hover { background: rgba(255,255,255,0.18); }

    /* Downloads grid */
    .dl-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
    .dl-card {
      background: var(--bg-elev); border: 1px solid var(--border); border-radius: 20px; padding: 22px;
      display: flex; flex-direction: column;
    }
    .dl-card.featured { border-color: var(--text); }
    .dl-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
    .dl-title-wrap { display: flex; align-items: center; gap: 12px; }
    .os-badge {
      width: 44px; height: 44px; border-radius: 12px; background: var(--bg-soft); color: var(--text);
      font-size: 12px; font-weight: 700; display: flex; align-items: center; justify-content: center; flex-shrink: 0;
    }
    .os-badge.dark { background: var(--accent); color: var(--accent-text); }
    .dl-card h3 { margin: 0; font-size: 17px; letter-spacing: -0.015em; }
    .dl-sub { margin: 2px 0 0; font-size: 12.5px; color: var(--muted); }
    .pill-ver {
      padding: 4px 10px; border-radius: 999px; background: var(--bg-soft);
      font-size: 12px; font-weight: 600; white-space: nowrap;
    }
    .meta { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 14px; }
    .tag {
      padding: 3px 9px; border-radius: 999px; border: 1px solid var(--border-soft);
      font-size: 11.5px; color: var(--text-2); background: var(--bg);
    }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
    .sha-row {
      margin-top: 14px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      font-size: 11.5px; color: var(--muted);
    }
    .sha-label { font-weight: 600; }
    .sha-val {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px;
      padding: 2px 6px; border-radius: 6px; background: var(--bg-soft); color: var(--text-2);
    }
    .copy-mini {
      border: 1px solid var(--border); background: transparent; color: var(--text-2);
      font-size: 11px; padding: 2px 8px; border-radius: 999px; cursor: pointer;
    }
    .copy-mini:hover { background: var(--bg-soft); color: var(--text); }
    .delta-block { margin-top: 12px; border-top: 1px solid var(--border-soft); padding-top: 10px; font-size: 12.5px; }
    .delta-block summary { cursor: pointer; color: var(--text-2); font-weight: 600; user-select: none; }
    .table-wrap { overflow-x: auto; margin-top: 8px; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 7px 6px; border-bottom: 1px solid var(--border-soft); white-space: nowrap; }
    th { color: var(--muted); font-weight: 500; }
    tr:last-child td { border-bottom: 0; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .badge-save { padding: 1px 6px; border-radius: 999px; background: var(--bg-soft); font-weight: 600; font-size: 10.5px; margin-left: 4px; }
    .inline-link { color: var(--text); font-weight: 600; text-decoration: none; }
    .inline-link:hover { text-decoration: underline; }

    /* Release notes & feed config */
    .info-grid { display: grid; grid-template-columns: 1.2fr 1fr; gap: 16px; }
    .info-card {
      background: var(--bg-elev); border: 1px solid var(--border); border-radius: 20px; padding: 22px;
    }
    .info-card h3 { margin: 0 0 8px; font-size: 16px; }
    .info-card p { margin: 0; font-size: 13.5px; color: var(--text-2); }
    .notes-body { margin-top: 10px; font-size: 13.5px; color: var(--text-2); white-space: pre-wrap; line-height: 1.65; }
    .feed-row {
      margin-top: 12px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      padding: 10px 12px; border-radius: 12px; background: var(--bg-soft);
    }
    .feed-row code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; flex: 1; min-width: 180px; word-break: break-all; }
    .manifest-links { margin-top: 14px; display: flex; flex-wrap: wrap; gap: 6px; }
    .manifest-links a {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px;
      padding: 4px 9px; border-radius: 8px; background: var(--bg-soft); text-decoration: none; color: var(--text-2);
    }
    .manifest-links a:hover { color: var(--text); }

    .dl-offline-note { margin: 14px 0 0; font-size: 13px; color: var(--text-2); line-height: 1.6; }
    .pill-dev { background: rgba(245, 158, 11, 0.14); color: #b45309; }
    html[data-theme="dark"] .pill-dev { background: rgba(245, 158, 11, 0.2); color: #fbbf24; }
    .tag-warn { border-color: rgba(245, 158, 11, 0.35); background: rgba(245, 158, 11, 0.08); color: #b45309; }
    html[data-theme="dark"] .tag-warn { border-color: rgba(251, 191, 36, 0.35); background: rgba(245, 158, 11, 0.12); color: #fbbf24; }
    .host-offline-card {
      background: var(--bg-elev); border: 1px solid rgba(245, 158, 11, 0.38); border-radius: 24px;
      padding: 32px; box-shadow: var(--shadow-md); max-width: 820px; margin: 0 auto; text-align: center;
    }
    .host-offline-badge {
      display: inline-flex; align-items: center; gap: 6px; padding: 5px 12px; border-radius: 999px;
      background: rgba(245, 158, 11, 0.14); color: #b45309; font-size: 12px; font-weight: 700; margin-bottom: 14px;
    }
    html[data-theme="dark"] .host-offline-badge { background: rgba(245, 158, 11, 0.2); color: #fbbf24; }
    .host-offline-card h3 { margin: 0 0 10px; font-size: 24px; letter-spacing: -0.02em; }
    .host-offline-card p { margin: 0 auto; max-width: 640px; font-size: 14.5px; color: var(--text-2); line-height: 1.7; }

    /* Footer */
    footer {
      margin-top: 72px; border-top: 1px solid var(--border-soft); padding: 28px 0 44px;
      color: var(--muted); font-size: 13px;
    }
    .footer-inner { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }

    /* Lightbox */
    .lightbox {
      position: fixed; inset: 0; z-index: 100; background: rgba(0, 0, 0, 0.86);
      backdrop-filter: blur(8px); display: none; flex-direction: column;
      align-items: center; justify-content: center; padding: 24px;
    }
    .lightbox.open { display: flex; }
    .lightbox img { max-width: min(94vw, 1360px); max-height: 82vh; border-radius: 14px; box-shadow: 0 24px 80px rgba(0,0,0,0.5); }
    .lightbox-cap { margin-top: 14px; color: #e4e4e7; font-size: 13.5px; text-align: center; max-width: 720px; }
    .lightbox-close {
      position: absolute; top: 18px; right: 20px; width: 38px; height: 38px; border-radius: 999px;
      border: 1px solid rgba(255,255,255,0.22); background: rgba(255,255,255,0.12);
      color: #fff; font-size: 20px; cursor: pointer; display: flex; align-items: center; justify-content: center;
    }

    @media (max-width: 900px) {
      .features { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .host-box { grid-template-columns: 1fr; }
      .dl-grid, .info-grid, .two-up { grid-template-columns: 1fr; }
      .phone-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
      .nav-links { display: none; }
    }
    @media (max-width: 600px) {
      .hero { padding: 40px 0 24px; }
      .features { grid-template-columns: 1fr; }
      .phone-grid { grid-template-columns: 1fr; max-width: 280px; }
      .host-box { padding: 22px; }
    }
  </style>
</head>
<body>
  <header class="nav">
    <div class="container nav-inner">
      <a class="brand" href="#">
        ${logoSrc ? `<img src="${escapeHtml(logoSrc)}" alt="RokBot Logo" />` : '<span class="brand-dot">R</span>'}
        <span>RokBot</span>
      </a>
      <nav class="nav-links" aria-label="主导航">
        ${hasSiteAssets ? '<a href="#showcase">界面预览</a><a href="#mobile">移动端</a>' : ''}
        <a href="#host">Host 服务端</a>
        <a href="#downloads">全平台下载</a>
        <a href="#changelog">更新日志</a>
      </nav>
      <div class="nav-right">
        <button type="button" class="icon-btn" id="theme-toggle" title="切换深浅色" aria-label="切换深浅色">◐</button>
        <a class="btn primary sm" href="#downloads">立即下载</a>
      </div>
    </div>
  </header>

  <main class="container">
    <section class="hero">
      <div class="hero-badge">
        <span class="dot"></span>
        <span>${escapeHtml(versionParts.join(' · ') || '全平台最新版本')}</span>
      </div>
      <h1>你的专属多智能体团队<br/>全平台原生直达</h1>
      <p class="hero-lead">${isHostOffline ? '覆盖 macOS、Windows、Linux、iOS、Android 与 Web 全平台客户端；新版 Host 仍在开发中，请继续使用旧版 Host。支持原生实时语音、交互式画布、MCP 连接器、桌面视觉操控与 RBDELTA1 增量热更新。' : '覆盖 macOS、Windows、Linux、iOS、Android、Web 与自托管 Host 服务端。原生实时语音、交互式画布、MCP 连接器、桌面视觉操控与 RBDELTA1 增量热更新。'}</p>
      <div class="hero-cta">
        <a class="btn primary lg" id="smart-cta" href="#downloads">下载客户端</a>
        <a class="btn lg" href="#host">${isHostOffline ? 'Host 服务端说明' : '部署 Host 服务端'}</a>
        <a class="btn ghost lg" href="#downloads">查看全部下载 ↓</a>
      </div>
      ${hasSiteAssets ? `<div class="hero-shot"><img src="${escapeHtml(asset('desktop-chat.png'))}" alt="RokBot 桌面端界面预览" class="zoomable" data-caption="RokBot 桌面端 — 三栏原生多智能体工作台" /></div>` : ''}
    </section>

    <section class="features" aria-label="核心特性">
      <div class="feat-card">
        <div class="feat-icon">✦</div>
        <h3>多 Bot 协作与实时语音</h3>
        <p>支持 Bot 间协作委派、协作记录回溯、群聊轮询与低延迟实时语音通话卡片。</p>
      </div>
      <div class="feat-card">
        <div class="feat-icon">▦</div>
        <h3>交互式画布与分享</h3>
        <p>沙盒实时渲染可视化看板、报告与微应用，支持仅自己可见或公开链接分享。</p>
      </div>
      <div class="feat-card">
        <div class="feat-icon">⌘</div>
        <h3>自托管 Host 内核</h3>
        <p>Node.js + SQLite 单机部署，OAuth 多模型热切换、MCP/CUA 驱动与插件扩展无需重启。</p>
      </div>
      <div class="feat-card">
        <div class="feat-icon">⚡</div>
        <h3>全球分发与增量更新</h3>
        <p>Cloudflare CDN + R2 全球加速、Range 断点续传与 RBDELTA1 差分补丁，小流量秒级升级。</p>
      </div>
    </section>

    ${showcaseSection}

    ${isHostOffline
      ? `<section class="section" id="host">
      <div class="section-head">
        <span class="eyebrow">Host 服务端说明</span>
        <h2>请使用旧版 Host</h2>
      </div>
      <div class="host-offline-card" role="status">
        <span class="host-offline-badge">开发中 · 暂已下线</span>
        <h3>请使用旧版 Host</h3>
        <p>请使用旧版 Host，新版 Host 还在开发中，已从更新页面暂时下线。当前全平台客户端（macOS、Windows、Linux、Android、iOS、Web）均兼容旧版 Host，请继续使用旧版 Host 服务端；待新版稳定后将重新开放下载。</p>
      </div>
    </section>`
      : `<section class="section" id="host">
      <div class="section-head">
        <span class="eyebrow">自托管服务端</span>
        <h2>一条命令部署你的 RokBot Host</h2>
        <p>所有对话、记忆、连接器密钥与用量数据均保存在你自己的机器上（SQLite WAL）。</p>
      </div>
      <div class="host-box">
        <div>
          <h3>RokBot Host v${escapeHtml(host?.version ?? host?.versionName ?? '0.1.2')}</h3>
          <p>独立打包服务端内核，${host?.includesWebUi ? '已内置 Web UI 与 Admin 管理控制台' : '支持挂载 Web UI 静态包'}。自动保留已有 <code>.data</code> 数据目录，支持热更新客户端版本源。</p>
          <div class="host-feats">
            <span class="host-tag">Node.js &gt;= 22</span>
            <span class="host-tag">SQLite WAL</span>
            <span class="host-tag">内置 Admin 后台</span>
            <span class="host-tag">SHA-256 校验</span>
          </div>
          <div class="actions">
            ${host ? `<a class="btn term-primary" href="${escapeHtml(host.downloadUrl || host.url)}"${hostFile ? ` download="${escapeHtml(hostFile)}"` : ''}>下载 Host 安装包</a>` : ''}
            <a class="btn term-ghost" href="${escapeHtml(domain)}/install-host.sh">查看安装脚本</a>
            <a class="btn term-ghost" href="${escapeHtml(domain)}/host.json">host.json</a>
          </div>
        </div>
        <div class="term-panel">
          <div class="term-top">
            <div class="term-dots"><span></span><span></span><span></span></div>
            <button type="button" class="copy-btn" data-copy="${escapeHtml(installCmd)}">复制命令</button>
          </div>
          <pre class="term-code"><span class="term-muted"># 一键安装或升级到最新 Host（默认目录 ~/.rokbot-host）</span>
${escapeHtml(installCmd)}

<span class="term-muted"># 启动服务端（内置 /web/ 工作台与 /admin/ 控制台）</span>
cd ~/.rokbot-host &amp;&amp; ./start.sh --port 18990 --host 0.0.0.0</pre>
        </div>
      </div>
    </section>`}

    <section class="section" id="downloads">
      <div class="section-head">
        <span class="eyebrow">全平台下载中心</span>
        <h2>选择你的设备与运行环境</h2>
        <p>所有安装包均带版本号命名、SHA-256 完整性校验，移动端与桌面端支持增量更新。</p>
      </div>
      <div class="dl-grid">
        ${macCard}
        ${winCard}
        ${linuxCard}
        ${androidCard}
        ${iosCard}
        ${webCard}
        ${hostCard}
      </div>
    </section>

    <section class="section" id="changelog">
      <div class="info-grid">
        <div class="info-card">
          <h3>最新更新说明</h3>
          <p>发布于 ${escapeHtml(publishedAt.slice(0, 19).replace('T', ' '))} UTC · 渠道 ${escapeHtml(channel)}</p>
          <div class="notes-body">${escapeHtml(releaseNotes || '持续优化跨端体验、稳定性与交互细节。')}</div>
        </div>
        <div class="info-card">
          <h3>Host 更新源配置</h3>
          <p>在「设置 → 关于与更新 → Host 更新后端」填写以下地址，保存后即时生效（无需重启 Host）：</p>
          <div class="feed-row">
            <code>${escapeHtml(domain)}</code>
            <button type="button" class="copy-mini" data-copy="${escapeHtml(domain)}">复制</button>
          </div>
          <div class="manifest-links">
            <a href="${escapeHtml(domain)}/android.json">android.json</a>
            <a href="${escapeHtml(domain)}/ios.json">ios.json</a>
            <a href="${escapeHtml(domain)}/mac.json">mac.json</a>
            <a href="${escapeHtml(domain)}/win.json">win.json</a>
            <a href="${escapeHtml(domain)}/linux.json">linux.json</a>
            ${isHostOffline ? '' : `<a href="${escapeHtml(domain)}/host.json">host.json</a>`}
            <a href="${escapeHtml(domain)}/web.json">web.json</a>
            <a href="${escapeHtml(domain)}/releases.json">releases.json</a>
          </div>
        </div>
      </div>
    </section>
  </main>

  <footer>
    <div class="container footer-inner">
      <span>© ${new Date(publishedAt).getUTCFullYear()} RokBot · 全平台原生多智能体工作台</span>
      <span>Cloudflare Edge CDN + R2 全球分发 · 支持 Range 断点续传与 RBDELTA1 差分更新</span>
    </div>
  </footer>

  <div class="lightbox" id="lightbox" role="dialog" aria-modal="true" aria-label="高清截图预览">
    <button type="button" class="lightbox-close" id="lightbox-close" aria-label="关闭">×</button>
    <img id="lightbox-img" src="" alt="" />
    <div class="lightbox-cap" id="lightbox-cap"></div>
  </div>

  <script>
    (function () {
      var root = document.documentElement;
      var saved = null;
      try { saved = localStorage.getItem('rokbot_site_theme'); } catch (e) {}
      var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      root.setAttribute('data-theme', saved || (prefersDark ? 'dark' : 'light'));
      var themeBtn = document.getElementById('theme-toggle');
      if (themeBtn) {
        themeBtn.addEventListener('click', function () {
          var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
          root.setAttribute('data-theme', next);
          try { localStorage.setItem('rokbot_site_theme', next); } catch (e) {}
        });
      }

      // Smart OS-aware primary CTA
      var cta = document.getElementById('smart-cta');
      if (cta) {
        var ua = navigator.userAgent || '';
        var target = null;
        if (/Android/i.test(ua) && document.getElementById('dl-android')) {
          target = { href: '#dl-android', label: '下载 Android APK' };
        } else if (/iPhone|iPad|iPod/i.test(ua) && document.getElementById('dl-ios')) {
          target = { href: '#dl-ios', label: '下载 iOS IPA' };
        } else if (/Macintosh|Mac OS X/i.test(ua) && document.getElementById('dl-mac')) {
          target = { href: '#dl-mac', label: '下载 macOS DMG' };
        } else if (/Windows/i.test(ua) && document.getElementById('dl-win')) {
          target = { href: '#dl-win', label: '下载 Windows 版' };
        } else if (/Linux/i.test(ua) && !/Android/i.test(ua) && document.getElementById('dl-linux')) {
          target = { href: '#dl-linux', label: '下载 Linux 版' };
        }
        if (target) {
          cta.href = target.href;
          cta.textContent = target.label;
        }
      }

      // Showcase tabs
      var tabs = document.querySelectorAll('.tab');
      var panels = document.querySelectorAll('.panel');
      tabs.forEach(function (tab) {
        tab.addEventListener('click', function () {
          var key = tab.getAttribute('data-tab');
          tabs.forEach(function (t) { t.classList.toggle('active', t === tab); });
          panels.forEach(function (p) { p.classList.toggle('active', p.getAttribute('data-panel') === key); });
        });
      });

      // Copy buttons
      document.querySelectorAll('[data-copy]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var text = btn.getAttribute('data-copy') || '';
          var orig = btn.textContent;
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () {
              btn.textContent = '已复制';
              setTimeout(function () { btn.textContent = orig; }, 1400);
            }).catch(function () {});
          }
        });
      });

      // Lightbox
      var lb = document.getElementById('lightbox');
      var lbImg = document.getElementById('lightbox-img');
      var lbCap = document.getElementById('lightbox-cap');
      var lbClose = document.getElementById('lightbox-close');
      function closeLb() {
        lb.classList.remove('open');
        lbImg.src = '';
      }
      document.querySelectorAll('.zoomable').forEach(function (img) {
        img.addEventListener('click', function () {
          lbImg.src = img.currentSrc || img.src;
          lbImg.alt = img.alt || '';
          lbCap.textContent = img.getAttribute('data-caption') || img.alt || '';
          lb.classList.add('open');
        });
      });
      if (lbClose) lbClose.addEventListener('click', closeLb);
      if (lb) lb.addEventListener('click', function (e) { if (e.target === lb) closeLb(); });
      document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeLb(); });
    })();
  </script>
</body>
</html>
`;
}

async function r2PutAsync(bucket, key, filePath, contentType, cacheControl, contentDisposition = '') {
  const size = fs.statSync(filePath).size;
  const timeoutMs = size > 50 * 1024 * 1024 ? 300_000 : 120_000;
  const maxAttempts = 3;
  const cliArgs = [
    'r2',
    'object',
    'put',
    `${bucket}/${key}`,
    '--file',
    filePath,
    '--remote',
    '--content-type',
    contentType,
    '--cache-control',
    cacheControl,
  ];
  if (contentDisposition) {
    cliArgs.push('--content-disposition', contentDisposition);
  }
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const t0 = Date.now();
    if (attempt > 1) {
      console.log(`[r2 put retry ${attempt}/${maxAttempts}] ${bucket}/${key} (${formatBytes(size)})`);
    } else {
      console.log(`[r2 put] ${bucket}/${key} (${formatBytes(size)})`);
    }
    try {
      await execFileAsync('wrangler', cliArgs, {
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
      });
      console.log(`[r2 put ok] ${bucket}/${key} (${formatBytes(size)}, ${Date.now() - t0}ms)`);
      return;
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      const msg = err?.stderr?.trim() || err?.message || String(err);
      console.warn(`[r2 put] failed for ${key} (${msg.slice(0, 240)}), retrying...`);
    }
  }
}

function r2Put(bucket, key, filePath, contentType, cacheControl, contentDisposition = '') {
  const size = fs.statSync(filePath).size;
  const timeoutMs = size > 50 * 1024 * 1024 ? 300_000 : 120_000;
  const maxAttempts = 3;
  const cliArgs = [
    'r2',
    'object',
    'put',
    `${bucket}/${key}`,
    '--file',
    filePath,
    '--remote',
    '--content-type',
    contentType,
    '--cache-control',
    cacheControl,
  ];
  if (contentDisposition) {
    cliArgs.push('--content-disposition', contentDisposition);
  }
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    console.log(`[r2 put${attempt > 1 ? ` retry ${attempt}/${maxAttempts}` : ''}] ${bucket}/${key} (${formatBytes(size)})`);
    try {
      execFileSync('wrangler', cliArgs, { stdio: 'inherit', timeout: timeoutMs });
      return;
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      console.warn(`[r2 put] failed for ${key} (${err?.message || err}), retrying...`);
    }
  }
}

function generateAndVerifyDelta({ basePath, targetBuf, targetSha, targetSize, outDir, fileName, deltaKey, domain, metaExtra }) {
  const baseBuf = fs.readFileSync(basePath);
  const baseSha = sha256Hex(baseBuf);
  if (baseSha === targetSha) return null;
  const t0 = Date.now();
  const deltaBuf = generateDelta(baseBuf, targetBuf);
  const reconstructed = applyDelta(baseBuf, deltaBuf);
  const reconSha = sha256Hex(reconstructed);
  if (reconSha !== targetSha) {
    throw new Error(`Delta verification FAILED for ${path.basename(basePath)}: expected ${targetSha}, got ${reconSha}`);
  }
  const ratio = deltaBuf.length / targetSize;
  if (ratio >= MAX_DELTA_RATIO) {
    console.log(`  [delta skipped] ${path.basename(basePath)}: ${formatBytes(deltaBuf.length)} (${(ratio * 100).toFixed(1)}%)`);
    return null;
  }
  const deltaOutPath = path.join(outDir, fileName);
  fs.writeFileSync(deltaOutPath, deltaBuf);
  console.log(
    `  [delta ok] ${path.basename(basePath)}: ${formatBytes(deltaBuf.length)} (saved ${((1 - ratio) * 100).toFixed(1)}%, verified in ${Date.now() - t0}ms)`,
  );
  return {
    upload: { key: deltaKey, filePath: deltaOutPath },
    entry: {
      format: 'RBDELTA1',
      ...metaExtra,
      fromSha256: baseSha,
      baseSha256: baseSha,
      sha256: sha256Hex(deltaBuf),
      size: deltaBuf.length,
      url: `${domain}/${deltaKey}`,
    },
  };
}

export function packageStandaloneHostTar({ hostDir, hostVersion, hostWebDist, stageDir, outTarPath }) {
  const hostDirAbs = path.resolve(hostDir);
  const pkgPath = path.join(hostDirAbs, 'package.json');
  const hostPkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : {};
  const resolvedVersion = hostVersion || hostPkg.version || '0.1.2';
  const cliBundleSrc = path.join(hostDirAbs, 'dist/cli.standalone.mjs');
  if (!fs.existsSync(cliBundleSrc)) {
    throw new Error(`Host standalone bundle missing: ${cliBundleSrc} (run pnpm --filter @rokbot/host build first)`);
  }
  const docWorkerBundleSrc = path.join(hostDirAbs, 'dist/doc-extract-worker.mjs');
  if (!fs.existsSync(docWorkerBundleSrc)) {
    throw new Error(`Host doc-extract worker bundle missing: ${docWorkerBundleSrc} (run pnpm --filter @rokbot/host build first)`);
  }

  const bundleName = `rokbot-host-v${resolvedVersion}`;
  const bundleRoot = path.join(stageDir, bundleName);
  fs.rmSync(bundleRoot, { recursive: true, force: true });
  fs.mkdirSync(path.join(bundleRoot, 'dist'), { recursive: true });
  fs.copyFileSync(cliBundleSrc, path.join(bundleRoot, 'dist/cli.standalone.mjs'));
  fs.copyFileSync(docWorkerBundleSrc, path.join(bundleRoot, 'dist/doc-extract-worker.mjs'));

  const runtimeDeps = {};
  for (const [dep, ver] of Object.entries(hostPkg.dependencies || {})) {
    if (dep === '@rokbot/protocol' || String(ver).startsWith('workspace:')) continue;
    runtimeDeps[dep] = ver;
  }
  const standalonePkg = {
    name: '@rokbot/host',
    version: resolvedVersion,
    private: true,
    type: 'module',
    description: hostPkg.description || 'RokBot standalone Host server',
    engines: { node: '>=22' },
    scripts: { start: 'node dist/cli.standalone.mjs' },
    dependencies: runtimeDeps,
  };
  fs.writeFileSync(path.join(bundleRoot, 'package.json'), JSON.stringify(standalonePkg, null, 2) + '\n');

  const startScriptPath = path.join(bundleRoot, 'start.sh');
  fs.writeFileSync(startScriptPath, renderHostStartScript(), { mode: 0o755 });

  for (const optionalFile of ['README.md', 'Dockerfile']) {
    const src = path.join(hostDirAbs, optionalFile);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(bundleRoot, optionalFile));
  }

  const hostLocalesSrc = path.join(hostDirAbs, 'locales');
  if (fs.existsSync(hostLocalesSrc)) {
    fs.cpSync(hostLocalesSrc, path.join(bundleRoot, 'locales'), { recursive: true });
  }

  const resolvedWebDist = hostWebDist
    ? path.resolve(hostWebDist)
    : path.join(REPO_ROOT, 'packages/web-ui/dist');
  const hasWebDist = fs.existsSync(path.join(resolvedWebDist, 'index.html'));
  if (hasWebDist) {
    fs.cpSync(resolvedWebDist, path.join(bundleRoot, 'web-dist'), { recursive: true });
  }

  const tarName = `${bundleName}.tar.gz`;
  const tarPath = outTarPath ? path.resolve(outTarPath) : path.join(stageDir, tarName);
  fs.mkdirSync(path.dirname(tarPath), { recursive: true });
  execFileSync('tar', ['-czf', tarPath, '-C', stageDir, bundleName]);
  return { hostVersion: resolvedVersion, tarName, tarPath, hasWebDist };
}

const FORBIDDEN_NOTES_LOCALE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeNotesLocaleMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k).trim();
    if (!key || key.length > 32 || FORBIDDEN_NOTES_LOCALE_KEYS.has(key)) continue;
    if (typeof v !== 'string') continue;
    const val = v.trim();
    if (!val) continue;
    out[key] = val;
    count += 1;
    if (count >= 40) break;
  }
  return count > 0 ? out : undefined;
}

export function buildLocalizedNotesFields({
  notes = '',
  notesZh = '',
  notesEn = '',
  notesByLocale = undefined,
} = {}) {
  const cleanNotes = typeof notes === 'string' ? notes.trim() : '';
  const cleanZh = typeof notesZh === 'string' ? notesZh.trim() : '';
  const cleanEn = typeof notesEn === 'string' ? notesEn.trim() : '';
  const map = sanitizeNotesLocaleMap(notesByLocale) ? { ...sanitizeNotesLocaleMap(notesByLocale) } : {};

  if (cleanZh && !map['zh-CN'] && !map.zh) {
    map['zh-CN'] = cleanZh;
  }
  if (cleanEn && !map.en) {
    map.en = cleanEn;
  }

  const effectiveZh = cleanZh || map['zh-CN'] || map.zh || '';
  const effectiveEn = cleanEn || map.en || '';
  const defaultNotes = effectiveEn || cleanNotes || effectiveZh || '';
  const landingNotes = effectiveZh || defaultNotes;

  const fields = {
    releaseNotes: defaultNotes,
  };
  if (effectiveZh) fields.releaseNotesZh = effectiveZh;
  if (effectiveEn) fields.releaseNotesEn = effectiveEn;
  if (Object.keys(map).length > 0) fields.releaseNotesByLocale = map;

  return { defaultNotes, landingNotes, fields };
}

export function patchManifestNotes(existingManifest, localizedNotes, { includeLegacyNotesField = true } = {}) {
  if (!existingManifest || typeof existingManifest !== 'object' || Array.isArray(existingManifest)) {
    return null;
  }
  if (existingManifest.disabled === true) {
    return null;
  }
  const next = { ...existingManifest };
  next.releaseNotes = localizedNotes.defaultNotes;
  if (includeLegacyNotesField || Object.prototype.hasOwnProperty.call(existingManifest, 'notes')) {
    next.notes = localizedNotes.defaultNotes;
  }
  if (localizedNotes.fields.releaseNotesZh) {
    next.releaseNotesZh = localizedNotes.fields.releaseNotesZh;
  } else {
    delete next.releaseNotesZh;
  }
  if (localizedNotes.fields.releaseNotesEn) {
    next.releaseNotesEn = localizedNotes.fields.releaseNotesEn;
  } else {
    delete next.releaseNotesEn;
  }
  if (localizedNotes.fields.releaseNotesByLocale) {
    next.releaseNotesByLocale = { ...localizedNotes.fields.releaseNotesByLocale };
  } else {
    delete next.releaseNotesByLocale;
  }
  return next;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const publishedAt = new Date().toISOString();
  const rawNotes = args.notesFile
    ? fs.readFileSync(args.notesFile, 'utf8').trim()
    : args.notes.trim();
  const rawNotesZh = args.notesZhFile
    ? fs.readFileSync(args.notesZhFile, 'utf8').trim()
    : args.notesZh.trim();
  const rawNotesEn = args.notesEnFile
    ? fs.readFileSync(args.notesEnFile, 'utf8').trim()
    : args.notesEn.trim();
  const rawNotesByLocale = args.notesLocalesFile
    ? JSON.parse(fs.readFileSync(args.notesLocalesFile, 'utf8'))
    : undefined;
  const localizedNotes = buildLocalizedNotesFields({
    notes: rawNotes,
    notesZh: rawNotesZh,
    notesEn: rawNotesEn,
    notesByLocale: rawNotesByLocale,
  });
  const releaseNotes = localizedNotes.defaultNotes;

  const stageDir = args.stageDir
    ? path.resolve(args.stageDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-cf-release-'));
  const deltaDir = path.join(stageDir, 'deltas');
  fs.mkdirSync(deltaDir, { recursive: true });

  if (args.packageHostTar) {
    try {
      const hostDir = args.hostDir || path.join(REPO_ROOT, 'packages/host');
      const packaged = packageStandaloneHostTar({
        hostDir,
        hostVersion: args.hostVersion,
        hostWebDist: args.hostWebDist,
        stageDir,
        outTarPath: args.packageHostTar,
      });
      const buf = fs.readFileSync(packaged.tarPath);
      console.log(
        `Packaged Host tarball: ${packaged.tarPath} v${packaged.hostVersion} webUi=${packaged.hasWebDist} ${formatBytes(buf.length)} sha256=${sha256Hex(buf)}`,
      );
      return;
    } finally {
      if (!args.stageDir) {
        fs.rmSync(stageDir, { recursive: true, force: true });
      }
    }
  }

  const artifactUploads = [];
  const queuePut = (key, filePath, contentType, cacheControl, contentDisposition = '') => {
    if (shouldSkipQueuedKey(key, args)) {
      return;
    }
    artifactUploads.push({ key, filePath, contentType, cacheControl, contentDisposition });
  };
  const updatedPlatforms = new Set();

  let androidManifest = null;
  let macManifest = null;
  let winManifest = null;
  let linuxManifest = null;
  let iosManifest = null;
  let hostManifest = null;
  let webManifest = null;

  // ---- Android ----
  if (args.apk) {
    updatedPlatforms.add('android');
    const buildToolsDir = findBuildToolsDir();
    const target = inspectApkMetadata(args.apk, buildToolsDir);
    console.log(`Android Target: ${target.fileName} v${target.versionName} (${target.versionCode}) ${formatBytes(target.size)}`);

    const candidatePaths = new Set(args.baselines.map((p) => path.resolve(p)));
    if (args.baselineDir && fs.existsSync(args.baselineDir)) {
      for (const entry of fs.readdirSync(args.baselineDir)) {
        if (/^RokBot-android-v.*-release-signed\.apk$/i.test(entry)) {
          candidatePaths.add(path.resolve(args.baselineDir, entry));
        }
      }
    }
    candidatePaths.delete(target.filePath);

    const inspectedBaselines = [];
    const seenBaseSha = new Set([target.sha256]);
    for (const candPath of candidatePaths) {
      if (!fs.existsSync(candPath)) continue;
      try {
        const meta = inspectApkMetadata(candPath, buildToolsDir);
        if (meta.packageName !== target.packageName) continue;
        if (meta.certificateSha256 !== target.certificateSha256) continue;
        if (meta.versionCode >= target.versionCode) continue;
        if (seenBaseSha.has(meta.sha256)) continue;
        seenBaseSha.add(meta.sha256);
        inspectedBaselines.push(meta);
      } catch (err) {
        console.warn(`  [skip android baseline] ${path.basename(candPath)}: ${err.message}`);
      }
    }
    inspectedBaselines.sort((a, b) => b.versionCode - a.versionCode || b.mtimeMs - a.mtimeMs);
    const selectedBaselines = inspectedBaselines.slice(0, args.maxBaselines);

    const versionPrefix = `releases/android/v${target.versionName}`;
    const apkKey = `${versionPrefix}/${target.fileName}`;
    const latestApkKey = `latest/RokBot-android-latest.apk`;
    const apkUrl = `${args.domain}/${apkKey}`;

    const deltas = [];
    for (const base of selectedBaselines) {
      const shortSha = base.sha256.slice(0, 10);
      const fileName = `from-v${base.versionName}-${base.versionCode}-${shortSha}.rbdelta`;
      const deltaKey = `${versionPrefix}/deltas/${fileName}`;
      const res = generateAndVerifyDelta({
        basePath: base.filePath,
        targetBuf: target.buf,
        targetSha: target.sha256,
        targetSize: target.size,
        outDir: deltaDir,
        fileName,
        deltaKey,
        domain: args.domain,
        metaExtra: {
          fromVersionName: base.versionName,
          fromVersionCode: base.versionCode,
          fromApkSha256: base.sha256,
        },
      });
      if (res) {
        deltas.push(res.entry);
        queuePut(res.upload.key, res.upload.filePath, 'application/octet-stream', 'public, max-age=31536000, immutable');
      }
    }

    androidManifest = {
      ok: true,
      schema: 'rokbot-android-native-update/v1',
      channel: args.channel,
      packageName: target.packageName,
      versionName: target.versionName,
      versionCode: target.versionCode,
      buildId: `cf-${target.versionName}-${target.sha256.slice(0, 8)}`,
      certificateSha256: target.certificateSha256,
      sha256: target.sha256,
      apkSha256: target.sha256,
      size: target.size,
      apkSize: target.size,
      url: apkUrl,
      apkUrl,
      latestUrl: `${args.domain}/${latestApkKey}`,
      ...localizedNotes.fields,
      publishedAt,
      deltas,
    };

    const apkDisposition = buildAttachmentDisposition(target.fileName);
    queuePut(apkKey, target.filePath, 'application/vnd.android.package-archive', 'public, max-age=31536000, immutable', apkDisposition);
    queuePut(latestApkKey, target.filePath, 'application/vnd.android.package-archive', 'public, max-age=300', apkDisposition);
  } else {
    androidManifest = null;
  }

  // ---- macOS Desktop ----
  if (args.macDmg || args.macZip) {
    const macVersion = args.macVersion || readPackageVersion('desktop/package.json', '0.1.2');
    const versionPrefix = `releases/mac/v${macVersion}`;
    let dmgUrl = '';
    let dmgSha256 = '';
    let dmgSize = 0;
    let zipUrl = '';
    let zipSha256 = '';
    let zipSize = 0;
    const deltas = [];

    if (args.macDmg) {
      const dmgBuf = fs.readFileSync(args.macDmg);
      dmgSha256 = sha256Hex(dmgBuf);
      dmgSize = dmgBuf.length;
      const dmgKey = `${versionPrefix}/${path.basename(args.macDmg)}`;
      dmgUrl = `${args.domain}/${dmgKey}`;
      console.log(`macOS DMG: ${path.basename(args.macDmg)} v${macVersion} ${formatBytes(dmgSize)}`);
      const dmgDisposition = buildAttachmentDisposition(path.basename(args.macDmg));
      queuePut(dmgKey, path.resolve(args.macDmg), 'application/x-apple-diskimage', 'public, max-age=31536000, immutable', dmgDisposition);
      queuePut('latest/RokBot-mac-arm64-latest.dmg', path.resolve(args.macDmg), 'application/x-apple-diskimage', 'public, max-age=300', dmgDisposition);
    }

    const bundleDeltas = [];

    if (args.macZip) {
      const zipBuf = fs.readFileSync(args.macZip);
      zipSha256 = sha256Hex(zipBuf);
      zipSize = zipBuf.length;
      const zipKey = `${versionPrefix}/${path.basename(args.macZip)}`;
      zipUrl = `${args.domain}/${zipKey}`;
      console.log(`macOS ZIP: ${path.basename(args.macZip)} v${macVersion} ${formatBytes(zipSize)}`);
      const zipDisposition = buildAttachmentDisposition(path.basename(args.macZip));
      queuePut(zipKey, path.resolve(args.macZip), 'application/zip', 'public, max-age=31536000, immutable', zipDisposition);
      queuePut('latest/RokBot-mac-arm64-latest.zip', path.resolve(args.macZip), 'application/zip', 'public, max-age=300', zipDisposition);

      const macBaselinePaths = new Set(args.macBaselines.map((p) => path.resolve(p)));
      if (args.baselineDir && fs.existsSync(args.baselineDir)) {
        for (const entry of fs.readdirSync(args.baselineDir)) {
          if (/^RokBot-mac-arm64.*-signed\.zip$/i.test(entry)) {
            macBaselinePaths.add(path.resolve(args.baselineDir, entry));
          }
        }
      }
      macBaselinePaths.delete(path.resolve(args.macZip));
      const seenMacSha = new Set([zipSha256]);
      const macBaselineCandidates = [];
      for (const basePath of macBaselinePaths) {
        if (!fs.existsSync(basePath)) continue;
        const baseSha = sha256File(basePath);
        if (seenMacSha.has(baseSha)) continue;
        seenMacSha.add(baseSha);
        const fromVersion = extractVersionFromFileName(basePath);
        if (fromVersion && compareSemverDesc(fromVersion, macVersion) <= 0) continue;
        macBaselineCandidates.push({ basePath, baseSha, fromVersion });
      }
      macBaselineCandidates.sort((a, b) => compareSemverDesc(a.fromVersion, b.fromVersion) || b.basePath.localeCompare(a.basePath));
      const selectedMacBaselines = macBaselineCandidates.slice(0, args.maxBaselines);

      // Extract target macOS .app once cleanly (skipping __MACOSX/ and ._* AppleDouble) for RBBUNDLE1 patches
      let targetAppDir = '';
      const bundleTmpRoot = selectedMacBaselines.length > 0
        ? fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-bundle-diff-'))
        : '';
      if (bundleTmpRoot) {
        try {
          targetAppDir = extractMacAppClean(args.macZip, path.join(bundleTmpRoot, 'target'));
        } catch (err) {
          console.warn(`  [bundle-delta disabled] failed extracting target zip: ${err?.message ?? err}`);
        }
      }

      try {
        for (const { basePath, baseSha, fromVersion } of selectedMacBaselines) {
          const shortSha = baseSha.slice(0, 10);
          const fileName = `from-mac-${shortSha}.rbdelta`;
          const deltaKey = `${versionPrefix}/deltas/${fileName}`;
          const res = generateAndVerifyDelta({
            basePath,
            targetBuf: zipBuf,
            targetSha: zipSha256,
            targetSize: zipSize,
            outDir: deltaDir,
            fileName,
            deltaKey,
            domain: args.domain,
            metaExtra: { fromFile: path.basename(basePath), ...(fromVersion ? { fromVersion } : {}) },
          });
          if (res) {
            deltas.push(res.entry);
            queuePut(res.upload.key, res.upload.filePath, 'application/octet-stream', 'public, max-age=31536000, immutable');
          }

          if (targetAppDir) {
            const baseExtractDir = path.join(bundleTmpRoot, `base-${shortSha}`);
            try {
              const t0 = Date.now();
              const baseAppDir = extractMacAppClean(basePath, baseExtractDir);
              const bundleFileName = `from-bundle-${fromVersion ? `v${fromVersion}-` : ''}${shortSha}.rbbundle.gz`;
              const bundleKey = `${versionPrefix}/deltas/${bundleFileName}`;
              const bundleOutPath = path.join(deltaDir, bundleFileName);
              const patch = createRbBundlePatch({
                baseAppDir,
                targetAppDir,
                fromVersion,
                toVersion: macVersion,
                outPath: bundleOutPath,
              });
              const ratio = patch.gzSize / zipSize;
              if (ratio < MAX_DELTA_RATIO) {
                console.log(
                  `  [bundle-delta ok] ${path.basename(basePath)}: ${formatBytes(patch.gzSize)} (raw ${formatBytes(patch.rawSize)}, saved ${((1 - ratio) * 100).toFixed(1)}%, ${patch.stats.deltas} delta/${patch.stats.replaced} replace/${patch.stats.deleted} del, ${Date.now() - t0}ms)`,
                );
                bundleDeltas.push({
                  format: 'RBBUNDLE1',
                  ...(fromVersion ? { fromVersion } : {}),
                  baseFingerprint: patch.manifest.baseFingerprint,
                  targetFingerprint: patch.manifest.targetFingerprint,
                  url: `${args.domain}/${bundleKey}`,
                  sha256: patch.sha256,
                  size: patch.gzSize,
                });
                queuePut(bundleKey, bundleOutPath, 'application/gzip', 'public, max-age=31536000, immutable');
              } else {
                fs.rmSync(bundleOutPath, { force: true });
                console.log(
                  `  [bundle-delta skipped] ${path.basename(basePath)}: ${formatBytes(patch.gzSize)} (${(ratio * 100).toFixed(1)}%)`,
                );
              }
            } catch (bundleErr) {
              console.warn(`  [bundle-delta skip] ${path.basename(basePath)}: ${bundleErr?.message ?? bundleErr}`);
            } finally {
              fs.rmSync(baseExtractDir, { recursive: true, force: true });
            }
          }
        }
      } finally {
        if (bundleTmpRoot) {
          fs.rmSync(bundleTmpRoot, { recursive: true, force: true });
        }
      }
    }

    macManifest = {
      ok: true,
      platform: 'mac',
      arch: 'arm64',
      version: macVersion,
      versionName: macVersion,
      teamId: args.macTeamId,
      notarized: args.macNotarized,
      sha256: zipSha256 || dmgSha256,
      size: zipSize || dmgSize,
      dmgSha256,
      dmgSize,
      zipUrl: zipUrl || undefined,
      dmgUrl: dmgUrl || undefined,
      url: dmgUrl || zipUrl || `${args.domain}/`,
      downloadUrl: dmgUrl || zipUrl || `${args.domain}/`,
      latestDmgUrl: args.macDmg ? `${args.domain}/latest/RokBot-mac-arm64-latest.dmg` : undefined,
      latestZipUrl: args.macZip ? `${args.domain}/latest/RokBot-mac-arm64-latest.zip` : undefined,
      notes: releaseNotes,
      ...localizedNotes.fields,
      pubDate: publishedAt,
      publishedAt,
      track: args.channel,
      deltas,
      bundleDeltas,
    };
  } else {
    macManifest = null;
  }

  // ---- iOS Native ----
  if (args.iosIpa) {
    const ipaMeta = inspectIpaMetadata(args.iosIpa);
    const versionName = args.iosVersion || ipaMeta.versionName;
    const versionCode = args.iosBuild || ipaMeta.versionCode;
    const bundleId = args.iosBundleId || ipaMeta.bundleId;
    const provisioned = args.iosProvisioned !== null ? args.iosProvisioned : ipaMeta.provisioned;
    console.log(
      `iOS Target: ${ipaMeta.fileName} v${versionName} (${versionCode}) bundle=${bundleId} provisioned=${provisioned} ${formatBytes(ipaMeta.size)}`,
    );

    const versionPrefix = `releases/ios/v${versionName}`;
    const ipaKey = `${versionPrefix}/${ipaMeta.fileName}`;
    const latestIpaKey = 'latest/RokBot-ios-latest.ipa';
    const ipaUrl = `${args.domain}/${ipaKey}`;
    const otaManifestKey = 'ios/manifest.plist';
    const otaManifestUrl = `${args.domain}/${otaManifestKey}`;
    const itmsServicesUrl = `itms-services://?action=download-manifest&url=${encodeURIComponent(otaManifestUrl)}`;

    const deltas = [];
    const iosBaselinePaths = new Set(args.iosBaselines.map((p) => path.resolve(p)));
    if (args.baselineDir && fs.existsSync(args.baselineDir)) {
      for (const entry of fs.readdirSync(args.baselineDir)) {
        if (/^RokBot-ios-.*\.ipa$/i.test(entry)) {
          iosBaselinePaths.add(path.resolve(args.baselineDir, entry));
        }
      }
    }
    iosBaselinePaths.delete(ipaMeta.filePath);
    const seenIosSha = new Set([ipaMeta.sha256]);
    for (const basePath of iosBaselinePaths) {
      if (!fs.existsSync(basePath)) continue;
      const baseSha = sha256File(basePath);
      if (seenIosSha.has(baseSha)) continue;
      seenIosSha.add(baseSha);
      let baseVer = '';
      let baseBuild = 0;
      try {
        const bMeta = inspectIpaMetadata(basePath);
        baseVer = bMeta.versionName;
        baseBuild = bMeta.versionCode;
      } catch {
        // ignore optional metadata read
      }
      const shortSha = baseSha.slice(0, 10);
      const fileName = `from-ios-${baseVer || 'old'}-${shortSha}.rbdelta`;
      const deltaKey = `${versionPrefix}/deltas/${fileName}`;
      const res = generateAndVerifyDelta({
        basePath,
        targetBuf: ipaMeta.buf,
        targetSha: ipaMeta.sha256,
        targetSize: ipaMeta.size,
        outDir: deltaDir,
        fileName,
        deltaKey,
        domain: args.domain,
        metaExtra: {
          fromVersionName: baseVer || undefined,
          fromVersionCode: baseBuild || undefined,
          fromApkSha256: baseSha,
        },
      });
      if (res) {
        deltas.push(res.entry);
        queuePut(res.upload.key, res.upload.filePath, 'application/octet-stream', 'public, max-age=31536000, immutable');
      }
    }

    const plistPath = path.join(stageDir, 'manifest.plist');
    fs.writeFileSync(plistPath, renderOtaManifestPlist({ ipaUrl, bundleId, versionName }));

    const ipaDisposition = buildAttachmentDisposition(ipaMeta.fileName);
    queuePut(ipaKey, ipaMeta.filePath, 'application/octet-stream', 'public, max-age=31536000, immutable', ipaDisposition);
    queuePut(latestIpaKey, ipaMeta.filePath, 'application/octet-stream', 'public, max-age=300', ipaDisposition);
    queuePut(otaManifestKey, plistPath, 'application/xml; charset=utf-8', 'public, max-age=60, must-revalidate');

    iosManifest = {
      ok: true,
      schema: 'rokbot-ios-native-update/v1',
      platform: 'ios',
      channel: args.channel,
      bundleId,
      version: versionName,
      versionName,
      versionCode,
      teamId: args.iosTeamId,
      provisioned,
      sha256: ipaMeta.sha256,
      size: ipaMeta.size,
      ipaUrl,
      latestUrl: `${args.domain}/${latestIpaKey}`,
      otaManifestUrl,
      itmsServicesUrl,
      url: ipaUrl,
      downloadUrl: ipaUrl,
      ...localizedNotes.fields,
      notes: releaseNotes,
      pubDate: publishedAt,
      publishedAt,
      track: args.channel,
      deltas,
    };
  } else {
    iosManifest = null;
  }

  // ---- Web UI Bundle ----
  if (args.webDist && fs.existsSync(args.webDist)) {
    const webVersion = args.webVersion || readPackageVersion('packages/web-ui/package.json', '0.1.2');
    const tarName = `rokbot-web-v${webVersion}.tar.gz`;
    const tarPath = path.join(stageDir, tarName);
    execFileSync('tar', ['-czf', tarPath, '-C', path.resolve(args.webDist), '.']);
    const tarBuf = fs.readFileSync(tarPath);
    const tarSha = sha256Hex(tarBuf);
    const tarKey = `releases/web/v${webVersion}/${tarName}`;
    const latestTarKey = 'latest/rokbot-web-latest.tar.gz';
    const tarUrl = `${args.domain}/${tarKey}`;
    console.log(`Web Bundle: ${tarName} v${webVersion} ${formatBytes(tarBuf.length)}`);

    const tarDisposition = buildAttachmentDisposition(tarName);
    queuePut(tarKey, tarPath, 'application/gzip', 'public, max-age=31536000, immutable', tarDisposition);
    queuePut(latestTarKey, tarPath, 'application/gzip', 'public, max-age=300', tarDisposition);

    webManifest = {
      ok: true,
      platform: 'web',
      version: webVersion,
      versionName: webVersion,
      sha256: tarSha,
      size: tarBuf.length,
      url: tarUrl,
      downloadUrl: tarUrl,
      latestUrl: `${args.domain}/${latestTarKey}`,
      notes: releaseNotes,
      ...localizedNotes.fields,
      pubDate: publishedAt,
      publishedAt,
      track: args.channel,
    };
  } else {
    webManifest = null;
  }

  const desktopVer = macManifest?.version || readPackageVersion('desktop/package.json', '0.1.2');

  // ---- Windows Desktop ----
  if (args.winExe || args.winPortable || args.winZip) {
    const winVersion = args.winVersion || desktopVer;
    const versionPrefix = `releases/win/v${winVersion}`;
    let exeUrl = '';
    let exeSha256 = '';
    let exeSize = 0;
    let portableUrl = '';
    let zipUrl = '';
    let zipSha256 = '';
    let zipSize = 0;
    const deltas = [];

    if (args.winExe && fs.existsSync(args.winExe)) {
      const exeName = path.basename(args.winExe);
      const exeKey = `${versionPrefix}/${exeName}`;
      const latestExeKey = 'latest/RokBot-win-x64-latest-setup.exe';
      const exeBuf = fs.readFileSync(args.winExe);
      exeSha256 = sha256Hex(exeBuf);
      exeSize = exeBuf.length;
      exeUrl = `${args.domain}/${exeKey}`;
      console.log(`Windows EXE: ${exeName} v${winVersion} ${formatBytes(exeSize)}`);
      const exeDisposition = buildAttachmentDisposition(exeName);
      queuePut(exeKey, args.winExe, 'application/octet-stream', 'public, max-age=31536000, immutable', exeDisposition);
      queuePut(latestExeKey, args.winExe, 'application/octet-stream', 'public, max-age=300', exeDisposition);
    }

    if (args.winPortable && fs.existsSync(args.winPortable)) {
      const portName = path.basename(args.winPortable);
      const portKey = `${versionPrefix}/${portName}`;
      const latestPortKey = 'latest/RokBot-win-x64-latest-portable.exe';
      portableUrl = `${args.domain}/${portKey}`;
      console.log(`Windows Portable: ${portName} v${winVersion} ${formatBytes(fs.statSync(args.winPortable).size)}`);
      const portDisposition = buildAttachmentDisposition(portName);
      queuePut(portKey, args.winPortable, 'application/octet-stream', 'public, max-age=31536000, immutable', portDisposition);
      queuePut(latestPortKey, args.winPortable, 'application/octet-stream', 'public, max-age=300', portDisposition);
    }

    if (args.winZip && fs.existsSync(args.winZip)) {
      const zipName = path.basename(args.winZip);
      const zipKey = `${versionPrefix}/${zipName}`;
      const latestZipKey = 'latest/RokBot-win-x64-latest.zip';
      const zipBuf = fs.readFileSync(args.winZip);
      zipSha256 = sha256Hex(zipBuf);
      zipSize = zipBuf.length;
      zipUrl = `${args.domain}/${zipKey}`;
      console.log(`Windows ZIP: ${zipName} v${winVersion} ${formatBytes(zipSize)}`);
      const zipDisposition = buildAttachmentDisposition(zipName);
      queuePut(zipKey, args.winZip, 'application/zip', 'public, max-age=31536000, immutable', zipDisposition);
      queuePut(latestZipKey, args.winZip, 'application/zip', 'public, max-age=300', zipDisposition);

      const winBaselinePaths = new Set(args.winBaselines.map((p) => path.resolve(p)));
      if (args.baselineDir && fs.existsSync(args.baselineDir)) {
        for (const entry of fs.readdirSync(args.baselineDir)) {
          if (/^RokBot-win-x64.*\.zip$/i.test(entry)) {
            winBaselinePaths.add(path.resolve(args.baselineDir, entry));
          }
        }
      }
      winBaselinePaths.delete(path.resolve(args.winZip));
      const seenWinSha = new Set([zipSha256]);
      const winBaselineCandidates = [];
      for (const basePath of winBaselinePaths) {
        if (!fs.existsSync(basePath)) continue;
        const baseSha = sha256File(basePath);
        if (seenWinSha.has(baseSha)) continue;
        seenWinSha.add(baseSha);
        const fromVersion = extractVersionFromFileName(basePath);
        if (fromVersion && compareSemverDesc(fromVersion, winVersion) <= 0) continue;
        winBaselineCandidates.push({ basePath, baseSha, fromVersion });
      }
      winBaselineCandidates.sort((a, b) => compareSemverDesc(a.fromVersion, b.fromVersion) || b.basePath.localeCompare(a.basePath));
      const selectedWinBaselines = winBaselineCandidates.slice(0, args.maxBaselines);
      for (const { basePath, baseSha, fromVersion } of selectedWinBaselines) {
        const shortSha = baseSha.slice(0, 10);
        const fileName = `from-win-${shortSha}.rbdelta`;
        const deltaKey = `${versionPrefix}/deltas/${fileName}`;
        const res = generateAndVerifyDelta({
          basePath,
          targetBuf: zipBuf,
          targetSha: zipSha256,
          targetSize: zipSize,
          outDir: deltaDir,
          fileName,
          deltaKey,
          domain: args.domain,
          metaExtra: { fromFile: path.basename(basePath), ...(fromVersion ? { fromVersion } : {}) },
        });
        if (res) {
          deltas.push(res.entry);
          queuePut(res.upload.key, res.upload.filePath, 'application/octet-stream', 'public, max-age=31536000, immutable');
        }
      }
    }

    let asarManifest = undefined;
    if (args.winZip && fs.existsSync(args.winZip)) {
      try {
        const desktopPkg = JSON.parse(
          fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'package.json'), 'utf8'),
        );
        const electronVersion = String(desktopPkg?.devDependencies?.electron ?? '').replace(/^[\^~]/, '') || undefined;
        const asarBuf = execFileSync('unzip', ['-p', path.resolve(args.winZip), 'resources/app.asar'], {
          maxBuffer: 128 * 1024 * 1024,
        });
        const asarSha256 = sha256Hex(asarBuf);
        const asarSize = asarBuf.length;
        const asarGzBuf = zlib.gzipSync(asarBuf, { level: 9 });
        const asarGzSha256 = sha256Hex(asarGzBuf);
        const asarGzSize = asarGzBuf.length;
        const asarGzFile = path.join(stageDir, `win-v${winVersion}-app.asar.gz`);
        fs.writeFileSync(asarGzFile, asarGzBuf);
        const asarGzKey = `${versionPrefix}/app.asar.gz`;
        const asarGzUrl = `${args.domain}/${asarGzKey}`;
        queuePut(asarGzKey, asarGzFile, 'application/gzip', 'public, max-age=31536000, immutable');
        console.log(`Windows app.asar: ${formatBytes(asarSize)} (gz ${formatBytes(asarGzSize)})`);

        const asarDeltas = [];
        const asarBaselinePaths = new Set(args.winBaselines.map((p) => path.resolve(p)));
        if (args.baselineDir && fs.existsSync(args.baselineDir)) {
          for (const entry of fs.readdirSync(args.baselineDir)) {
            if (/^RokBot-win-x64.*\.zip$/i.test(entry)) {
              asarBaselinePaths.add(path.resolve(args.baselineDir, entry));
            }
          }
        }
        asarBaselinePaths.delete(path.resolve(args.winZip));
        const asarCandidates = [];
        for (const baseZip of asarBaselinePaths) {
          if (!fs.existsSync(baseZip)) continue;
          const fromVersion = extractVersionFromFileName(baseZip);
          if (fromVersion && compareSemverDesc(fromVersion, winVersion) <= 0) continue;
          asarCandidates.push({ baseZip, fromVersion });
        }
        asarCandidates.sort((a, b) => compareSemverDesc(a.fromVersion, b.fromVersion) || b.baseZip.localeCompare(a.baseZip));
        const selectedAsarBaselines = asarCandidates.slice(0, args.maxBaselines);
        const seenAsarSha = new Set([asarSha256]);
        for (const { baseZip } of selectedAsarBaselines) {
          if (!fs.existsSync(baseZip)) continue;
          try {
            const baseAsarBuf = execFileSync('unzip', ['-p', baseZip, 'resources/app.asar'], {
              maxBuffer: 128 * 1024 * 1024,
            });
            const baseAsarSha = sha256Hex(baseAsarBuf);
            if (seenAsarSha.has(baseAsarSha)) continue;
            seenAsarSha.add(baseAsarSha);
            const tmpBaseAsar = path.join(deltaDir, `base-asar-${baseAsarSha.slice(0, 10)}.asar`);
            fs.writeFileSync(tmpBaseAsar, baseAsarBuf);
            const shortSha = baseAsarSha.slice(0, 10);
            const fileName = `from-asar-${shortSha}.rbdelta`;
            const deltaKey = `${versionPrefix}/deltas/${fileName}`;
            const res = generateAndVerifyDelta({
              basePath: tmpBaseAsar,
              targetBuf: asarBuf,
              targetSha: asarSha256,
              targetSize: asarSize,
              outDir: deltaDir,
              fileName,
              deltaKey,
              domain: args.domain,
              metaExtra: { fromFile: `${path.basename(baseZip)}#resources/app.asar` },
            });
            fs.rmSync(tmpBaseAsar, { force: true });
            if (res) {
              asarDeltas.push(res.entry);
              queuePut(res.upload.key, res.upload.filePath, 'application/octet-stream', 'public, max-age=31536000, immutable');
            }
          } catch (asarBaseErr) {
            console.warn(`  [asar delta skip] ${path.basename(baseZip)}: ${asarBaseErr?.message ?? asarBaseErr}`);
          }
        }

        asarManifest = {
          electronVersion,
          sha256: asarSha256,
          size: asarSize,
          gzUrl: asarGzUrl,
          gzSha256: asarGzSha256,
          gzSize: asarGzSize,
          deltas: asarDeltas,
        };
      } catch (asarErr) {
        console.warn(`  [asar bundle skipped] ${asarErr?.message ?? asarErr}`);
      }
    }

    winManifest = {
      ok: true,
      platform: 'win',
      arch: 'x64',
      version: winVersion,
      versionName: winVersion,
      sha256: zipSha256 || exeSha256,
      size: zipSize || exeSize,
      exeSha256: exeSha256 || undefined,
      exeSize: exeSize || undefined,
      exeUrl: exeUrl || undefined,
      installerUrl: exeUrl || undefined,
      portableUrl: portableUrl || undefined,
      zipUrl: zipUrl || undefined,
      url: exeUrl || zipUrl || portableUrl || `${args.domain}/`,
      downloadUrl: exeUrl || zipUrl || portableUrl || `${args.domain}/`,
      latestExeUrl: exeUrl ? `${args.domain}/latest/RokBot-win-x64-latest-setup.exe` : undefined,
      latestZipUrl: zipUrl ? `${args.domain}/latest/RokBot-win-x64-latest.zip` : undefined,
      notes: releaseNotes,
      ...localizedNotes.fields,
      pubDate: publishedAt,
      publishedAt,
      track: args.channel,
      deltas,
      ...(asarManifest ? { asar: asarManifest } : {}),
    };
  } else {
    winManifest = null;
  }

  // ---- Linux Desktop ----
  if (args.linuxAppImage || args.linuxDeb || args.linuxArm64AppImage || args.linuxArm64Deb) {
    const linuxVersion = args.linuxVersion || desktopVer;
    const versionPrefix = `releases/linux/v${linuxVersion}`;
    let appImageUrl = '';
    let appImageSha256 = '';
    let appImageSize = 0;
    let debUrl = '';
    let debSha256 = '';
    let debSize = 0;
    let latestAppImageUrl = '';
    let latestDebUrl = '';
    let arm64Info = undefined;
    const deltas = [];

    if (args.linuxAppImage && fs.existsSync(args.linuxAppImage)) {
      const filePath = path.resolve(args.linuxAppImage);
      const fileName = path.basename(filePath);
      const fileKey = `${versionPrefix}/${fileName}`;
      const latestKey = 'latest/RokBot-linux-x64-latest.AppImage';
      const fileBuf = fs.readFileSync(filePath);
      appImageSha256 = sha256Hex(fileBuf);
      appImageSize = fileBuf.length;
      appImageUrl = `${args.domain}/${fileKey}`;
      latestAppImageUrl = `${args.domain}/${latestKey}`;
      console.log(`Linux x64 AppImage: ${fileName} v${linuxVersion} ${formatBytes(appImageSize)}`);
      const disp = buildAttachmentDisposition(fileName);
      queuePut(fileKey, filePath, 'application/octet-stream', 'public, max-age=31536000, immutable', disp);
      queuePut(latestKey, filePath, 'application/octet-stream', 'public, max-age=300', disp);

      const baselinePaths = new Set(args.linuxBaselines.map((p) => path.resolve(p)));
      if (args.baselineDir && fs.existsSync(args.baselineDir)) {
        for (const entry of fs.readdirSync(args.baselineDir)) {
          if (/^RokBot-linux-x64-v.*\.AppImage$/i.test(entry)) {
            baselinePaths.add(path.resolve(args.baselineDir, entry));
          }
        }
      }
      baselinePaths.delete(filePath);
      const seenSha = new Set([appImageSha256]);
      const candidates = [];
      for (const basePath of baselinePaths) {
        if (!fs.existsSync(basePath)) continue;
        const baseSha = sha256File(basePath);
        if (seenSha.has(baseSha)) continue;
        seenSha.add(baseSha);
        const fromVersion = extractVersionFromFileName(basePath);
        if (fromVersion && compareSemverDesc(fromVersion, linuxVersion) <= 0) continue;
        candidates.push({ basePath, baseSha, fromVersion });
      }
      candidates.sort((a, b) => compareSemverDesc(a.fromVersion, b.fromVersion) || b.basePath.localeCompare(a.basePath));
      for (const { basePath, baseSha, fromVersion } of candidates.slice(0, args.maxBaselines)) {
        const shortSha = baseSha.slice(0, 10);
        const deltaFileName = `from-linux-${shortSha}.rbdelta`;
        const deltaKey = `${versionPrefix}/deltas/${deltaFileName}`;
        const res = generateAndVerifyDelta({
          basePath,
          targetBuf: fileBuf,
          targetSha: appImageSha256,
          targetSize: appImageSize,
          outDir: deltaDir,
          fileName: deltaFileName,
          deltaKey,
          domain: args.domain,
          metaExtra: { fromFile: path.basename(basePath), ...(fromVersion ? { fromVersion } : {}) },
        });
        if (res) {
          deltas.push(res.entry);
          queuePut(res.upload.key, res.upload.filePath, 'application/octet-stream', 'public, max-age=31536000, immutable');
        }
      }
    }

    if (args.linuxDeb && fs.existsSync(args.linuxDeb)) {
      const filePath = path.resolve(args.linuxDeb);
      const fileName = path.basename(filePath);
      const fileKey = `${versionPrefix}/${fileName}`;
      const latestKey = 'latest/RokBot-linux-x64-latest.deb';
      const fileBuf = fs.readFileSync(filePath);
      debSha256 = sha256Hex(fileBuf);
      debSize = fileBuf.length;
      debUrl = `${args.domain}/${fileKey}`;
      latestDebUrl = `${args.domain}/${latestKey}`;
      console.log(`Linux x64 DEB: ${fileName} v${linuxVersion} ${formatBytes(debSize)}`);
      const disp = buildAttachmentDisposition(fileName);
      queuePut(fileKey, filePath, 'application/vnd.debian.binary-package', 'public, max-age=31536000, immutable', disp);
      queuePut(latestKey, filePath, 'application/vnd.debian.binary-package', 'public, max-age=300', disp);
    }

    let arm64AppImageUrl = '';
    let arm64AppImageSha256 = '';
    let arm64AppImageSize = 0;
    let arm64LatestAppImageUrl = '';
    let arm64DebUrl = '';
    let arm64DebSha256 = '';
    let arm64DebSize = 0;
    let arm64LatestDebUrl = '';

    if (args.linuxArm64AppImage && fs.existsSync(args.linuxArm64AppImage)) {
      const filePath = path.resolve(args.linuxArm64AppImage);
      const fileName = path.basename(filePath);
      const fileKey = `${versionPrefix}/${fileName}`;
      const latestKey = 'latest/RokBot-linux-arm64-latest.AppImage';
      const fileBuf = fs.readFileSync(filePath);
      arm64AppImageSha256 = sha256Hex(fileBuf);
      arm64AppImageSize = fileBuf.length;
      arm64AppImageUrl = `${args.domain}/${fileKey}`;
      arm64LatestAppImageUrl = `${args.domain}/${latestKey}`;
      console.log(`Linux arm64 AppImage: ${fileName} v${linuxVersion} ${formatBytes(arm64AppImageSize)}`);
      const disp = buildAttachmentDisposition(fileName);
      queuePut(fileKey, filePath, 'application/octet-stream', 'public, max-age=31536000, immutable', disp);
      queuePut(latestKey, filePath, 'application/octet-stream', 'public, max-age=300', disp);
    }

    if (args.linuxArm64Deb && fs.existsSync(args.linuxArm64Deb)) {
      const filePath = path.resolve(args.linuxArm64Deb);
      const fileName = path.basename(filePath);
      const fileKey = `${versionPrefix}/${fileName}`;
      const latestKey = 'latest/RokBot-linux-arm64-latest.deb';
      const fileBuf = fs.readFileSync(filePath);
      arm64DebSha256 = sha256Hex(fileBuf);
      arm64DebSize = fileBuf.length;
      arm64DebUrl = `${args.domain}/${fileKey}`;
      arm64LatestDebUrl = `${args.domain}/${latestKey}`;
      console.log(`Linux arm64 DEB: ${fileName} v${linuxVersion} ${formatBytes(arm64DebSize)}`);
      const disp = buildAttachmentDisposition(fileName);
      queuePut(fileKey, filePath, 'application/vnd.debian.binary-package', 'public, max-age=31536000, immutable', disp);
      queuePut(latestKey, filePath, 'application/vnd.debian.binary-package', 'public, max-age=300', disp);
    }

    if (arm64AppImageUrl || arm64DebUrl) {
      arm64Info = {
        appImageUrl: arm64AppImageUrl || undefined,
        appImageSha256: arm64AppImageSha256 || undefined,
        appImageSize: arm64AppImageSize || undefined,
        debUrl: arm64DebUrl || undefined,
        debSha256: arm64DebSha256 || undefined,
        debSize: arm64DebSize || undefined,
        latestAppImageUrl: arm64LatestAppImageUrl || undefined,
        latestDebUrl: arm64LatestDebUrl || undefined,
      };
    }

    linuxManifest = {
      ok: true,
      platform: 'linux',
      arch: 'x64',
      version: linuxVersion,
      versionName: linuxVersion,
      sha256: appImageSha256 || debSha256 || arm64AppImageSha256 || arm64DebSha256,
      size: appImageSize || debSize || arm64AppImageSize || arm64DebSize,
      appImageUrl: appImageUrl || undefined,
      appImageSha256: appImageSha256 || undefined,
      appImageSize: appImageSize || undefined,
      debUrl: debUrl || undefined,
      debSha256: debSha256 || undefined,
      debSize: debSize || undefined,
      latestAppImageUrl: latestAppImageUrl || undefined,
      latestDebUrl: latestDebUrl || undefined,
      ...(arm64Info ? { arm64: arm64Info } : {}),
      url: appImageUrl || debUrl || arm64AppImageUrl || arm64DebUrl || `${args.domain}/`,
      downloadUrl: appImageUrl || debUrl || arm64AppImageUrl || arm64DebUrl || `${args.domain}/`,
      notes: releaseNotes,
      ...localizedNotes.fields,
      pubDate: publishedAt,
      publishedAt,
      track: args.channel,
      deltas,
    };
  } else {
    linuxManifest = null;
  }

  // ---- Host Server Bundle ----
  if (!args.hostOnline) {
    const offlineMessage = '请使用旧版 Host，新版 Host 还在开发中，已从更新页面暂时下线。';
    const installScriptKey = 'install-host.sh';
    const installScriptPath = path.join(stageDir, installScriptKey);
    fs.writeFileSync(installScriptPath, renderHostOfflineInstallScript(), { mode: 0o755 });
    queuePut(installScriptKey, installScriptPath, 'text/plain; charset=utf-8', 'public, max-age=60, must-revalidate');
    console.log('Host Server: offline (in_development) — published notice manifest and disabled install-host.sh');
    hostManifest = {
      ok: true,
      disabled: true,
      status: 'in_development',
      platform: 'host',
      message: offlineMessage,
      notes: offlineMessage,
      releaseNotes: offlineMessage,
      pubDate: publishedAt,
      publishedAt,
      track: args.channel,
    };
  } else if (args.hostTar && fs.existsSync(args.hostTar)) {
    const hostVersion = args.hostVersion || readPackageVersion('packages/host/package.json', '0.1.2');
    const tarPath = path.resolve(args.hostTar);
    const tarName = path.basename(tarPath);
    const tarBuf = fs.readFileSync(tarPath);
    const tarSha = sha256Hex(tarBuf);
    const tarKey = `releases/host/v${hostVersion}/${tarName}`;
    const latestTarKey = 'latest/rokbot-host-latest.tar.gz';
    const tarUrl = `${args.domain}/${tarKey}`;
    const installScriptKey = 'install-host.sh';
    const installScriptPath = path.join(stageDir, installScriptKey);
    fs.writeFileSync(installScriptPath, renderHostInstallScript({ domain: args.domain, versionName: hostVersion }), { mode: 0o755 });
    console.log(`Host Bundle (tar): ${tarName} v${hostVersion} ${formatBytes(tarBuf.length)}`);

    const tarDisposition = buildAttachmentDisposition(tarName);
    queuePut(tarKey, tarPath, 'application/gzip', 'public, max-age=31536000, immutable', tarDisposition);
    queuePut(latestTarKey, tarPath, 'application/gzip', 'public, max-age=300', tarDisposition);
    queuePut(installScriptKey, installScriptPath, 'text/plain; charset=utf-8', 'public, max-age=300');

    hostManifest = {
      ok: true,
      schema: 'rokbot-host-native-update/v1',
      platform: 'host',
      runtime: 'node>=22',
      version: hostVersion,
      versionName: hostVersion,
      sha256: tarSha,
      size: tarBuf.length,
      url: tarUrl,
      downloadUrl: tarUrl,
      latestUrl: `${args.domain}/${latestTarKey}`,
      installScriptUrl: `${args.domain}/${installScriptKey}`,
      includesWebUi: true,
      notes: releaseNotes,
      ...localizedNotes.fields,
      pubDate: publishedAt,
      publishedAt,
      track: args.channel,
    };
  } else if (args.hostDir && fs.existsSync(args.hostDir)) {
    const { hostVersion, tarName, tarPath, hasWebDist } = packageStandaloneHostTar({
      hostDir: args.hostDir,
      hostVersion: args.hostVersion,
      hostWebDist: args.hostWebDist,
      stageDir,
    });
    const localDistDir = path.join(REPO_ROOT, 'dist');
    if (fs.existsSync(localDistDir)) {
      fs.copyFileSync(tarPath, path.join(localDistDir, tarName));
    }

    const tarBuf = fs.readFileSync(tarPath);
    const tarSha = sha256Hex(tarBuf);
    const tarKey = `releases/host/v${hostVersion}/${tarName}`;
    const latestTarKey = 'latest/rokbot-host-latest.tar.gz';
    const tarUrl = `${args.domain}/${tarKey}`;
    const installScriptKey = 'install-host.sh';
    const installScriptPath = path.join(stageDir, installScriptKey);
    fs.writeFileSync(installScriptPath, renderHostInstallScript({ domain: args.domain, versionName: hostVersion }), { mode: 0o755 });
    console.log(`Host Bundle: ${tarName} v${hostVersion} webUi=${hasWebDist} ${formatBytes(tarBuf.length)}`);

    const tarDisposition = buildAttachmentDisposition(tarName);
    queuePut(tarKey, tarPath, 'application/gzip', 'public, max-age=31536000, immutable', tarDisposition);
    queuePut(latestTarKey, tarPath, 'application/gzip', 'public, max-age=300', tarDisposition);
    queuePut(installScriptKey, installScriptPath, 'text/plain; charset=utf-8', 'public, max-age=300');

    hostManifest = {
      ok: true,
      schema: 'rokbot-host-native-update/v1',
      platform: 'host',
      runtime: 'node>=22',
      version: hostVersion,
      versionName: hostVersion,
      sha256: tarSha,
      size: tarBuf.length,
      url: tarUrl,
      downloadUrl: tarUrl,
      latestUrl: `${args.domain}/${latestTarKey}`,
      installScriptUrl: `${args.domain}/${installScriptKey}`,
      includesWebUi: hasWebDist,
      notes: releaseNotes,
      ...localizedNotes.fields,
      pubDate: publishedAt,
      publishedAt,
      track: args.channel,
    };
  } else {
    hostManifest = null;
  }

  let boxManifest = null;
  if (args.boxImage || args.boxDigest || args.boxVersion || (args.boxTar && fs.existsSync(args.boxTar))) {
    let boxTarUrl = null;
    let boxTarSha = null;
    let boxTarSize = null;
    const boxVer = args.boxVersion || args.hostVersion || args.version || '0.1.0';
    if (args.boxTar && fs.existsSync(args.boxTar)) {
      const boxTarPath = path.resolve(args.boxTar);
      const boxTarBuf = fs.readFileSync(boxTarPath);
      boxTarSha = sha256Hex(boxTarBuf);
      boxTarSize = boxTarBuf.length;
      const boxTarName = `rokbot-box-v${boxVer}.tar.gz`;
      const boxTarKey = `box/${boxVer}/${boxTarName}`;
      boxTarUrl = `${args.domain}/${boxTarKey}`;
      queuePut(boxTarKey, boxTarPath, 'application/gzip', 'public, max-age=31536000, immutable', buildAttachmentDisposition(boxTarName));
    }
    boxManifest = {
      ok: true,
      schema: 'rokbot-box-update/v1',
      platform: 'box',
      version: boxVer,
      versionName: boxVer,
      ...(args.boxImage ? { image: args.boxImage } : {}),
      ...(args.boxDigest ? { imageDigest: args.boxDigest } : {}),
      ...(boxTarUrl ? { url: boxTarUrl, downloadUrl: boxTarUrl } : {}),
      ...(boxTarSha ? { sha256: boxTarSha } : {}),
      ...(boxTarSize !== null ? { size: boxTarSize } : {}),
      notes: releaseNotes,
      ...localizedNotes.fields,
      pubDate: publishedAt,
      publishedAt,
      track: args.channel,
    };
  }

  // Track explicitly updated platforms beyond android (already added above).
  if (macManifest) updatedPlatforms.add('mac');
  if (iosManifest) updatedPlatforms.add('ios');
  if (webManifest) updatedPlatforms.add('web');
  if (winManifest) updatedPlatforms.add('win');
  if (linuxManifest) updatedPlatforms.add('linux');
  if (hostManifest) updatedPlatforms.add('host');
  if (boxManifest) updatedPlatforms.add('box');

  // ---- Site Media Assets ----
  const resolvedAssetsDir = args.assetsDir ? path.resolve(args.assetsDir) : path.join(SCRIPT_DIR, 'site-assets');
  let hasSiteAssets = false;
  const assetHashes = {};
  if (fs.existsSync(resolvedAssetsDir)) {
    const assetFiles = fs.readdirSync(resolvedAssetsDir).filter((f) => /\.(png|webp|svg|jpg|jpeg)$/i.test(f));
    if (assetFiles.length > 0) {
      hasSiteAssets = true;
      for (const file of assetFiles) {
        const fullPath = path.join(resolvedAssetsDir, file);
        assetHashes[file] = sha256File(fullPath).slice(0, 8);
        if (!args.skipSiteAssets) {
          const ext = path.extname(file).toLowerCase();
          const mime =
            ext === '.png' ? 'image/png'
              : ext === '.webp' ? 'image/webp'
                : ext === '.svg' ? 'image/svg+xml'
                  : 'image/jpeg';
          queuePut(`assets/site/${file}`, fullPath, mime, 'public, max-age=604800');
        }
      }
      if (args.skipSiteAssets) {
        console.log(`Site Assets: skipped upload (--skip-site-assets), kept ${assetFiles.length} asset hash(es)`);
      } else {
        console.log(`Site Assets: queued ${assetFiles.length} image(s) from ${resolvedAssetsDir}`);
      }
    }
  }

  const writeJson = (name, obj) => {
    const p = path.join(stageDir, name);
    fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n');
    return p;
  };

  const buildPlatformManifestUploads = (manifests, platformsToWrite) => {
    const manifestUploads = [];
    const queueManifestPut = (key, filePath, contentType, cacheControl) => {
      manifestUploads.push({ key, filePath, contentType, cacheControl, contentDisposition: '' });
    };
    const keyMap = {
      android: ['android.json', 'local/updates/android.json', 'updates/android.json'],
      ios: ['ios.json', 'local/updates/ios.json', 'updates/ios.json'],
      mac: ['mac.json', 'local/updates/mac.json', 'updates/mac.json'],
      web: ['web.json', 'local/updates/web.json'],
      win: ['win.json', 'local/updates/win.json', 'updates/win.json'],
      host: ['host.json', 'local/updates/host.json', 'updates/host.json'],
      linux: ['linux.json', 'local/updates/linux.json', 'updates/linux.json'],
      box: ['box.json', 'local/updates/box.json', 'updates/box.json'],
    };
    for (const plat of platformsToWrite) {
      const m = manifests[plat];
      if (!m) continue;
      const p = writeJson(`${plat}.json`, m);
      for (const k of keyMap[plat]) {
        queueManifestPut(k, p, 'application/json; charset=utf-8', 'public, max-age=60, must-revalidate');
      }
    }
    const releasesIndex = {
      ok: true,
      updatedAt: publishedAt,
      domain: args.domain,
      channel: args.channel,
      android: manifests.android,
      ios: manifests.ios,
      mac: manifests.mac,
      win: manifests.win,
      host: manifests.host,
      linux: manifests.linux,
      web: manifests.web,
      ...(manifests.box ? { box: manifests.box } : {}),
    };
    queueManifestPut(
      'releases.json',
      writeJson('releases.json', releasesIndex),
      'application/json; charset=utf-8',
      'public, max-age=60, must-revalidate',
    );
    const effectiveReleaseNotes =
      localizedNotes.landingNotes ||
      manifests.linux?.releaseNotesZh ||
      manifests.android?.releaseNotesZh ||
      (!manifests.host?.disabled ? manifests.host?.releaseNotesZh : '') ||
      manifests.mac?.releaseNotesZh ||
      manifests.ios?.releaseNotesZh ||
      manifests.linux?.releaseNotes ||
      manifests.android?.releaseNotes ||
      (!manifests.host?.disabled ? manifests.host?.releaseNotes : '') ||
      manifests.mac?.releaseNotes ||
      manifests.ios?.releaseNotes ||
      '';
    const indexHtmlPath = path.join(stageDir, 'index.html');
    fs.writeFileSync(
      indexHtmlPath,
      renderLandingHtml({
        domain: args.domain,
        publishedAt,
        channel: args.channel,
        releaseNotes: effectiveReleaseNotes,
        android: manifests.android,
        mac: manifests.mac,
        win: manifests.win,
        linux: manifests.linux,
        ios: manifests.ios,
        host: manifests.host,
        web: manifests.web,
        hasSiteAssets,
        assetHashes,
      }),
    );
    queueManifestPut('index.html', indexHtmlPath, 'text/html; charset=utf-8', 'public, max-age=60, must-revalidate');
    return manifestUploads;
  };

  const makeStubManifest = (platform) => ({
    ok: true,
    platform,
    version: desktopVer,
    versionName: desktopVer,
    notes: releaseNotes,
    ...localizedNotes.fields,
    url: `${args.domain}/`,
    downloadUrl: `${args.domain}/`,
    pubDate: publishedAt,
    publishedAt,
    track: args.channel,
  });

  if (args.updateNotesOnly) {
    if (!localizedNotes.defaultNotes && !localizedNotes.fields.releaseNotesZh && !localizedNotes.fields.releaseNotesEn) {
      throw new Error('--update-notes-only requires at least one of --notes/--notes-file/--notes-zh/--notes-zh-file/--notes-en/--notes-en-file/--notes-locales-file');
    }
    const allPlats = ['android', 'mac', 'ios', 'web', 'win', 'linux', 'host', 'box'];
    const targetPlats =
      args.platforms.length > 0
        ? new Set(allPlats.filter((p) => args.platforms.includes(p)))
        : new Set(allPlats);
    const lockDir = path.join(os.tmpdir(), `rokbot-cf-publish-${args.bucket}.lock`);
    const statePath = path.join(os.tmpdir(), `rokbot-cf-publish-state-${args.bucket}-${args.channel}.json`);
    const applyPatch = async () => {
      const localState = args.dryRun ? {} : readLocalPublishState(statePath);
      const patched = {};
      const patchedPlatforms = [];
      await Promise.all(
        allPlats.map(async (plat) => {
          const remote = await fetchExistingManifest(`${args.domain}/${plat}.json`);
          const base = mergeNewerManifest(remote, localState[plat]);
          if (!base) {
            patched[plat] = null;
            return;
          }
          if (!targetPlats.has(plat)) {
            patched[plat] = base;
            return;
          }
          const updated = patchManifestNotes(base, localizedNotes, {
            includeLegacyNotesField: plat !== 'android',
          });
          if (updated) {
            patched[plat] = updated;
            patchedPlatforms.push(plat);
          } else {
            patched[plat] = base;
          }
        }),
      );
      if (patchedPlatforms.length === 0) {
        throw new Error('No live platform manifests found to update.');
      }
      const manifestUploads = buildPlatformManifestUploads(patched, patchedPlatforms);
      if (args.dryRun) {
        console.log(`[update-notes-only dry-run] Patched [${patchedPlatforms.join(', ')}], staged ${manifestUploads.length} manifest/index object(s) in ${stageDir}.`);
        return;
      }
      console.log(
        `[update-notes-only] Committing ${manifestUploads.length} manifest/index object(s) for [${patchedPlatforms.join(', ')}] with concurrency=${args.concurrency}...`,
      );
      await runWithConcurrency(manifestUploads, args.concurrency, (u) =>
        r2PutAsync(args.bucket, u.key, u.filePath, u.contentType, u.cacheControl, u.contentDisposition),
      );
      writeLocalPublishStateAtomic(statePath, patched);
    };
    if (args.dryRun) {
      await applyPatch();
      return;
    }
    await withManifestLock(lockDir, applyPatch);
    if (args.notifyHost) {
      const headers = { 'Content-Type': 'application/json' };
      if (args.hostToken) headers.Authorization = `Bearer ${args.hostToken}`;
      const resp = await fetch(`${args.notifyHost}/local/updates/sync`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          notify: false,
          platforms: ['android', 'ios', 'mac', 'win', 'linux', 'host', 'web'],
        }),
      });
      console.log(`[notify host] HTTP ${resp.status} ${await resp.text()}`);
    }
    console.log(`\nRelease notes refreshed on ${args.domain}/`);
    if (!args.stageDir) {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
    return;
  }

  if (args.dryRun) {
    const allPlats = ['android', 'mac', 'ios', 'web', 'win', 'linux', 'host', 'box'];
    const current = {
      android: androidManifest,
      mac: macManifest,
      ios: iosManifest,
      web: webManifest,
      win: winManifest,
      linux: linuxManifest,
      host: hostManifest,
      box: boxManifest,
    };
    await Promise.all(
      allPlats
        .filter((plat) => !current[plat])
        .map(async (plat) => {
          const remote = await fetchExistingManifest(`${args.domain}/${plat}.json`);
          current[plat] = remote || (plat === 'win' || plat === 'linux' ? makeStubManifest(plat) : null);
        }),
    );
    const manifestUploads = buildPlatformManifestUploads(current, allPlats);
    console.log(`Staged ${artifactUploads.length + manifestUploads.length} object(s) in ${stageDir}.`);
    console.log('[dry-run] Skipping R2 uploads.');
    return;
  }

  // Phase 1: Lock-free parallel artifact uploads (binaries, deltas, optional latest/*, OTA plist, site assets).
  console.log(`[phase 1] Uploading ${artifactUploads.length} artifact(s) with concurrency=${args.concurrency}...`);
  await runWithConcurrency(artifactUploads, args.concurrency, async (u) => {
    if (args.skipExisting && isImmutableArtifactUpload(u)) {
      const localSize = fs.statSync(u.filePath).size;
      if (await remoteObjectMatchesSize(args.domain, u.key, localSize)) {
        console.log(`[r2 skip existing] ${args.bucket}/${u.key} (${formatBytes(localSize)})`);
        return;
      }
    }
    await r2PutAsync(args.bucket, u.key, u.filePath, u.contentType, u.cacheControl, u.contentDisposition);
  });

  // Phase 2: Locked manifest merge & parallel commit (CDN-cache-proof local sidecar state).
  const lockDir = path.join(os.tmpdir(), `rokbot-cf-publish-${args.bucket}.lock`);
  const statePath = path.join(os.tmpdir(), `rokbot-cf-publish-state-${args.bucket}-${args.channel}.json`);
  const allPlats = ['android', 'mac', 'ios', 'web', 'win', 'linux', 'host', 'box'];
  await withManifestLock(lockDir, async () => {
    const localState = readLocalPublishState(statePath);
    const merged = {
      android: androidManifest,
      mac: macManifest,
      ios: iosManifest,
      web: webManifest,
      win: winManifest,
      linux: linuxManifest,
      host: hostManifest,
      box: boxManifest,
    };
    await Promise.all(
      allPlats
        .filter((plat) => !updatedPlatforms.has(plat))
        .map(async (plat) => {
          const remote =
            (await r2GetJsonAsync(args.bucket, `${plat}.json`)) ||
            (await fetchExistingManifest(`${args.domain}/${plat}.json`));
          merged[plat] =
            mergeNewerManifest(remote, localState[plat]) ||
            (plat === 'win' || plat === 'linux' ? makeStubManifest(plat) : null);
        }),
    );
    const platformsToWrite = Array.from(updatedPlatforms);
    const manifestUploads = buildPlatformManifestUploads(merged, platformsToWrite);
    console.log(
      `[phase 2] Committing ${manifestUploads.length} manifest/index object(s) for [${platformsToWrite.join(', ')}] with concurrency=${args.concurrency}...`,
    );
    await runWithConcurrency(manifestUploads, args.concurrency, (u) =>
      r2PutAsync(args.bucket, u.key, u.filePath, u.contentType, u.cacheControl, u.contentDisposition),
    );
    writeLocalPublishStateAtomic(statePath, merged);
  });

  if (args.deployCdn) {
    const cdnDir = path.join(REPO_ROOT, 'cloudflare/updates-cdn');
    console.log(`[cdn deploy] Deploying Cloudflare CDN Worker from ${cdnDir} ...`);
    execFileSync('wrangler', ['deploy'], { cwd: cdnDir, stdio: 'inherit', timeout: 120_000 });
  }

  if (args.notifyHost) {
    const headers = { 'Content-Type': 'application/json' };
    if (args.hostToken) headers.Authorization = `Bearer ${args.hostToken}`;
    const resp = await fetch(`${args.notifyHost}/local/updates/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        notify: true,
        platforms: args.hostOnline
          ? ['android', 'ios', 'mac', 'win', 'linux', 'host', 'web']
          : ['android', 'ios', 'mac', 'win', 'linux', 'web'],
      }),
    });
    console.log(`[notify host] HTTP ${resp.status} ${await resp.text()}`);
  }

  console.log(`\nMulti-platform release published to ${args.domain}/`);
  if (!args.stageDir) {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    console.error('publish-cf-release failed:', err);
    process.exit(1);
  });
}
