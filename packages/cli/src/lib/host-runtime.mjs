import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import zlib from 'node:zlib';
import { DEFAULT_NATIVE_PORT, DEFAULT_UPDATES_URL, localOriginFromEnv, readInstanceEnv } from './state.mjs';
import { capture, commandExists, ensurePrivateDir, expandHome, fail, writePrivateFile } from './util.mjs';

export function pidFile(home) {
  return path.join(home, 'host.pid');
}

export function logFile(home) {
  return path.join(home, 'logs', 'host.log');
}

export function readPid(home) {
  const file = pidFile(home);
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!/^\d+$/.test(raw)) return null;
  const pid = Number.parseInt(raw, 10);
  return pid > 0 ? pid : null;
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function resolveDataDir(home, env = process.env) {
  const instEnv = readInstanceEnv(home);
  const raw = env.ROKBOT_DATA_DIR?.trim() || instEnv.ROKBOT_DATA_DIR?.trim() || '';
  return raw ? path.resolve(home, expandHome(raw)) : path.join(home, 'data');
}

function readNativeHostVersion(entryPath) {
  const root = nativeHostRootDir(entryPath);
  for (const file of ['package.json', '.rokbot-installed.json']) {
    try {
      const full = path.join(root, file);
      if (!fs.existsSync(full)) continue;
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
      const ver = typeof parsed?.version === 'string' ? parsed.version.trim() : '';
      if (ver) return ver;
    } catch {
      // ignore invalid metadata
    }
  }
  return null;
}

function parseSemver(raw) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(raw || '').trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : null,
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] < pb[key] ? -1 : 1;
  }
  if (!pa.prerelease && !pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const sa = pa.prerelease[i];
    const sb = pb.prerelease[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const aNum = /^\d+$/.test(sa);
    const bNum = /^\d+$/.test(sb);
    if (aNum && bNum) {
      const na = Number(sa);
      const nb = Number(sb);
      if (na !== nb) return na < nb ? -1 : 1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

function isDefaultInstanceHostEntry(home, entryPath) {
  if (!home || !entryPath) return false;
  const norm = normalizePathForCompare(entryPath);
  const defaultEntries = [
    path.join(home, 'host', 'dist', 'cli.standalone.mjs'),
    path.join(home, 'host', 'cli.standalone.mjs'),
  ];
  return defaultEntries.some((cand) => norm === normalizePathForCompare(cand));
}

function pickNewerManaged(selfCand, instCand) {
  const selfExists = Boolean(selfCand?.entry && fs.existsSync(selfCand.entry));
  const instExists = Boolean(instCand?.entry && fs.existsSync(instCand.entry));
  if (selfExists && !instExists) return selfCand;
  if (!selfExists && instExists) return instCand;
  if (!selfExists && !instExists) return null;
  const vSelf = readNativeHostVersion(selfCand.entry);
  const vInst = readNativeHostVersion(instCand.entry);
  const cmp = vSelf && vInst ? compareSemver(vSelf, vInst) : null;
  if (cmp !== null && cmp < 0) return instCand;
  return selfCand;
}

export function findNativeHostEntry(home, state = {}, env = process.env) {
  if (env.ROKBOT_HOST_BIN?.trim()) {
    const envEntry = path.resolve(env.ROKBOT_HOST_BIN.trim());
    if (fs.existsSync(envEntry)) return { entry: envEntry, source: 'env:ROKBOT_HOST_BIN' };
  }
  const dataDir = resolveDataDir(home, env);
  const selfUpdatedCandidate = {
    entry: path.join(dataDir, 'host-dist-active', 'dist', 'cli.standalone.mjs'),
    source: 'self-updated',
  };
  const instanceCandidates = [
    { entry: path.join(home, 'host', 'dist', 'cli.standalone.mjs'), source: 'instance' },
    { entry: path.join(home, 'host', 'cli.standalone.mjs'), source: 'instance' },
  ];
  const existingInstance = instanceCandidates.find((c) => fs.existsSync(c.entry)) || null;

  if (state?.hostEntry) {
    const stateEntry = path.resolve(state.hostEntry);
    if (normalizePathForCompare(stateEntry) === normalizePathForCompare(selfUpdatedCandidate.entry)) {
      const picked = pickNewerManaged(selfUpdatedCandidate, existingInstance);
      if (picked) return picked;
    } else if (isDefaultInstanceHostEntry(home, stateEntry)) {
      const picked = pickNewerManaged(selfUpdatedCandidate, { entry: stateEntry, source: 'state' });
      if (picked) return picked;
    } else if (fs.existsSync(stateEntry)) {
      return { entry: stateEntry, source: 'state' };
    }
  } else {
    const picked = pickNewerManaged(selfUpdatedCandidate, existingInstance);
    if (picked) return picked;
  }

  const cwdEntry = path.resolve(process.cwd(), 'packages', 'host', 'dist', 'cli.standalone.mjs');
  if (fs.existsSync(cwdEntry)) return { entry: cwdEntry, source: 'cwd' };
  return null;
}

export const DEFAULT_TAR_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
export const DEFAULT_TAR_MAX_ENTRY_BYTES = 128 * 1024 * 1024;
export const DEFAULT_TAR_MAX_ENTRIES = 10_000;
const DEFAULT_TAR_MAX_META_BYTES = 1024 * 1024;

function parseOctal(buf) {
  const str = buf.toString('ascii').replace(/\0.*$/, '').trim();
  if (!str) return 0;
  if (!/^[0-7]+$/.test(str)) {
    throw new Error(`TAR 头八进制字段无效：${str}`);
  }
  const val = Number.parseInt(str, 8);
  if (!Number.isSafeInteger(val) || val < 0) {
    throw new Error('TAR 条目大小超出安全整数范围');
  }
  return val;
}

function isZeroBlock(buf) {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

async function* chunkBuffer(buf, chunkSize = 64 * 1024) {
  for (let i = 0; i < buf.length; i += chunkSize) {
    yield buf.subarray(i, Math.min(i + chunkSize, buf.length));
  }
}

function toTarGzReadable(tarGzInput) {
  if (Buffer.isBuffer(tarGzInput) || tarGzInput instanceof Uint8Array) {
    const buf = Buffer.isBuffer(tarGzInput)
      ? tarGzInput
      : Buffer.from(tarGzInput.buffer, tarGzInput.byteOffset, tarGzInput.byteLength);
    return Readable.from(chunkBuffer(buf));
  }
  if (tarGzInput && typeof tarGzInput.pipe === 'function') {
    return tarGzInput;
  }
  if (tarGzInput && typeof tarGzInput.getReader === 'function') {
    return Readable.fromWeb(tarGzInput);
  }
  if (tarGzInput && typeof tarGzInput[Symbol.asyncIterator] === 'function') {
    return Readable.from(tarGzInput);
  }
  throw new TypeError('extractTarGzSafe 需要 Buffer、Uint8Array 或可读流输入');
}

function parsePaxRecords(buf) {
  const records = Object.create(null);
  let pos = 0;
  while (pos < buf.length) {
    const spaceIdx = buf.indexOf(0x20, pos);
    if (spaceIdx <= pos) {
      throw new Error('TAR PAX 扩展头格式无效（缺少长度分隔符）');
    }
    const lenStr = buf.subarray(pos, spaceIdx).toString('ascii');
    if (!/^\d+$/.test(lenStr)) {
      throw new Error(`TAR PAX 扩展头长度无效：${lenStr}`);
    }
    const len = Number.parseInt(lenStr, 10);
    const minLen = spaceIdx - pos + 4; // digits + ' ' + key + '=' + '\n'
    if (!Number.isSafeInteger(len) || len < minLen || pos + len > buf.length) {
      throw new Error('TAR PAX 扩展头记录长度越界');
    }
    if (buf[pos + len - 1] !== 0x0a) {
      throw new Error('TAR PAX 扩展头记录缺少换行结束符');
    }
    const kv = buf.subarray(spaceIdx + 1, pos + len - 1).toString('utf8');
    const eqIdx = kv.indexOf('=');
    if (eqIdx <= 0) {
      throw new Error('TAR PAX 扩展头记录缺少 key=value 分隔符');
    }
    records[kv.slice(0, eqIdx)] = kv.slice(eqIdx + 1);
    pos += len;
  }
  return records;
}

function resolveSafeTarEntry(hdr, root, maxEntryBytes, overrides = {}) {
  const hdrName = hdr.subarray(0, 100).toString('utf8').replace(/\0+$/, '');
  const hdrPrefix = hdr.subarray(345, 500).toString('utf8').replace(/\0+$/, '');
  const hdrPath = hdrPrefix ? `${hdrPrefix}/${hdrName}` : hdrName;
  const rawPath = overrides.path !== undefined ? overrides.path : hdrPath;
  let size = parseOctal(hdr.subarray(124, 136));
  if (overrides.size !== undefined) {
    if (!/^\d+$/.test(overrides.size)) {
      throw new Error(`TAR PAX size 字段无效：${overrides.size}`);
    }
    size = Number(overrides.size);
    if (!Number.isSafeInteger(size)) {
      throw new Error('TAR 条目大小超出安全整数范围');
    }
  }
  const mode = parseOctal(hdr.subarray(100, 108));
  const typeFlag = hdr[156] === 0 ? '0' : String.fromCharCode(hdr[156]);

  if (!rawPath || /[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw new Error(`TAR 归档包含非法控制字符或空路径：${JSON.stringify(rawPath)}`);
  }
  if (rawPath.includes('\\')) {
    throw new Error(`TAR 归档包含不安全反斜杠路径：${rawPath}`);
  }
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) {
    throw new Error(`TAR 归档包含绝对路径条目：${rawPath}`);
  }
  if (typeFlag === '2') {
    throw new Error(`TAR 归档包含不安全的符号链接条目：${rawPath}`);
  }
  if (typeFlag === '1') {
    throw new Error(`TAR 归档包含不安全的硬链接条目：${rawPath}`);
  }
  if (typeFlag !== '0' && typeFlag !== '5') {
    throw new Error(`TAR 归档包含不支持的非普通文件条目（type=${typeFlag}）：${rawPath}`);
  }
  if (typeFlag === '0' && rawPath.endsWith('/')) {
    throw new Error(`TAR 普通文件条目路径不能以 "/" 结尾：${rawPath}`);
  }
  if (size > maxEntryBytes) {
    throw new Error(`TAR 归档条目大小超出上限（${size} > ${maxEntryBytes}）：${rawPath}`);
  }
  if (typeFlag === '5' && size !== 0) {
    throw new Error(`TAR 目录条目大小异常（${size}）：${rawPath}`);
  }

  if (rawPath === '.' || rawPath === './') {
    if (typeFlag === '5') {
      return { skip: true, typeFlag, size, mode, full: root };
    }
    throw new Error(`TAR 归档包含非法根路径文件条目：${rawPath}`);
  }

  const rel = rawPath.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  const segments = rel.split('/');
  if (!rel || rel === '.' || segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error(`TAR 归档包含路径穿越条目：${rawPath}`);
  }
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  const full = path.resolve(root, rel);
  if (!full.startsWith(rootPrefix)) {
    throw new Error(`TAR 归档条目越出目标目录：${rawPath}`);
  }
  return { skip: false, typeFlag, size, mode, full };
}

export async function extractTarGzSafe(
  tarGzInput,
  destDir,
  {
    maxTotalBytes = DEFAULT_TAR_MAX_TOTAL_BYTES,
    maxEntryBytes = DEFAULT_TAR_MAX_ENTRY_BYTES,
    maxEntries = DEFAULT_TAR_MAX_ENTRIES,
  } = {},
) {
  await fsp.mkdir(destDir, { recursive: true });
  const root = path.resolve(destDir);
  const createdDirs = new Set([root]);
  const ensureDir = async (dirPath) => {
    if (createdDirs.has(dirPath)) return;
    await fsp.mkdir(dirPath, { recursive: true });
    let cur = dirPath;
    while (cur && !createdDirs.has(cur)) {
      createdDirs.add(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  };

  const inputStream = toTarGzReadable(tarGzInput);
  const gunzip = zlib.createGunzip({ chunkSize: 64 * 1024, maxOutputLength: maxTotalBytes });

  let sourceError = null;
  const onSourceError = (err) => {
    sourceError = err;
    gunzip.destroy(err);
  };
  inputStream.on('error', onSourceError);
  inputStream.pipe(gunzip);

  const headerBuf = Buffer.allocUnsafe(512);
  let headerOffset = 0;
  let state = 'HEADER';
  let bodyRemaining = 0;
  let padRemaining = 0;
  let totalDecompressedBytes = 0;
  let entryCount = 0;
  let currentFileHandle = null;
  let metaBuf = null;
  let metaOffset = 0;
  let metaType = null;
  let pendingLongName = null;
  let pendingPax = null;
  const globalPax = Object.create(null);
  const maxMetaBytes = Math.min(maxEntryBytes, DEFAULT_TAR_MAX_META_BYTES);

  try {
    for await (const chunk of gunzip) {
      totalDecompressedBytes += chunk.length;
      if (totalDecompressedBytes > maxTotalBytes) {
        throw new Error(`TAR 归档解压总大小超出上限（${totalDecompressedBytes} > ${maxTotalBytes}）`);
      }
      if (state === 'EOF') {
        continue;
      }

      let pos = 0;
      while (pos < chunk.length) {
        if (state === 'EOF') {
          pos = chunk.length;
          break;
        }
        if (state === 'HEADER') {
          const take = Math.min(512 - headerOffset, chunk.length - pos);
          chunk.copy(headerBuf, headerOffset, pos, pos + take);
          headerOffset += take;
          pos += take;
          if (headerOffset < 512) continue;

          headerOffset = 0;
          if (isZeroBlock(headerBuf)) {
            if (pendingLongName !== null || pendingPax !== null) {
              throw new Error('TAR 归档扩展头缺少对应条目（已截断）');
            }
            state = 'EOF';
            continue;
          }

          entryCount += 1;
          if (entryCount > maxEntries) {
            throw new Error(`TAR 归档条目数量超出上限（>${maxEntries}）`);
          }

          const rawTypeFlag = headerBuf[156] === 0 ? '0' : String.fromCharCode(headerBuf[156]);
          if (rawTypeFlag === 'x' || rawTypeFlag === 'g' || rawTypeFlag === 'L') {
            const metaSize = parseOctal(headerBuf.subarray(124, 136));
            if (metaSize > maxMetaBytes) {
              throw new Error(`TAR 归档扩展头大小超出上限（${metaSize} > ${maxMetaBytes}）`);
            }
            if (metaSize === 0) {
              if (rawTypeFlag === 'L') {
                pendingLongName = '';
              } else if (rawTypeFlag === 'x') {
                pendingPax = Object.create(null);
              }
              state = 'HEADER';
              continue;
            }
            metaBuf = Buffer.allocUnsafe(metaSize);
            metaOffset = 0;
            metaType = rawTypeFlag;
            bodyRemaining = metaSize;
            padRemaining = (512 - (metaSize % 512)) % 512;
            state = 'META_BODY';
            continue;
          }

          const overrides = Object.assign(Object.create(null), globalPax, pendingPax);
          if (pendingLongName !== null && overrides.path === undefined) {
            overrides.path = pendingLongName;
          }
          pendingLongName = null;
          pendingPax = null;

          const entry = resolveSafeTarEntry(headerBuf, root, maxEntryBytes, overrides);
          if (entry.skip) {
            state = 'HEADER';
            continue;
          }
          if (entry.typeFlag === '5') {
            await ensureDir(entry.full);
            state = 'HEADER';
            continue;
          }

          await ensureDir(path.dirname(entry.full));
          const fileMode = (entry.mode & 0o100) !== 0 ? 0o755 : 0o644;
          currentFileHandle = await fsp.open(entry.full, 'w', fileMode);
          if (entry.size === 0) {
            await currentFileHandle.close();
            currentFileHandle = null;
            state = 'HEADER';
            continue;
          }
          bodyRemaining = entry.size;
          padRemaining = (512 - (entry.size % 512)) % 512;
          state = 'BODY';
          continue;
        }

        if (state === 'META_BODY') {
          const take = Math.min(bodyRemaining, chunk.length - pos);
          chunk.copy(metaBuf, metaOffset, pos, pos + take);
          metaOffset += take;
          pos += take;
          bodyRemaining -= take;
          if (bodyRemaining === 0) {
            if (metaType === 'L') {
              pendingLongName = metaBuf.toString('utf8').replace(/\0+$/, '');
            } else if (metaType === 'x') {
              pendingPax = parsePaxRecords(metaBuf);
            } else if (metaType === 'g') {
              Object.assign(globalPax, parsePaxRecords(metaBuf));
            }
            metaBuf = null;
            metaOffset = 0;
            metaType = null;
            state = padRemaining > 0 ? 'PADDING' : 'HEADER';
          }
          continue;
        }

        if (state === 'BODY') {
          const take = Math.min(bodyRemaining, chunk.length - pos);
          const slice = chunk.subarray(pos, pos + take);
          let written = 0;
          while (written < slice.length) {
            const res = await currentFileHandle.write(slice, written, slice.length - written);
            if (!res.bytesWritten) {
              throw new Error('写入 TAR 解压文件失败');
            }
            written += res.bytesWritten;
          }
          pos += take;
          bodyRemaining -= take;
          if (bodyRemaining === 0) {
            await currentFileHandle.close();
            currentFileHandle = null;
            state = padRemaining > 0 ? 'PADDING' : 'HEADER';
          }
          continue;
        }

        if (state === 'PADDING') {
          const take = Math.min(padRemaining, chunk.length - pos);
          pos += take;
          padRemaining -= take;
          if (padRemaining === 0) {
            state = 'HEADER';
          }
        }
      }
    }

    if (sourceError) {
      throw sourceError;
    }
    if (state !== 'EOF' || pendingLongName !== null || pendingPax !== null) {
      throw new Error('TAR 归档数据不完整或缺少结束标记（已截断）');
    }
  } finally {
    inputStream.off('error', onSourceError);
    if (currentFileHandle) {
      await currentFileHandle.close().catch(() => {});
      currentFileHandle = null;
    }
    metaBuf = null;
    if (!inputStream.destroyed) inputStream.destroy();
    if (!gunzip.destroyed) gunzip.destroy();
  }
}

function isLoopbackHostname(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

export function validateHostDownloadUrl(rawUrl, { allowUnverified = false, label = 'Host 下载地址' } = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    fail(`${label}无效：${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    fail(`${label}不允许包含内嵌凭据：${parsed.protocol}//${parsed.host}`);
  }
  if (parsed.protocol === 'https:') {
    return parsed.href;
  }
  if (parsed.protocol === 'http:' && (isLoopbackHostname(parsed.hostname) || allowUnverified)) {
    return parsed.href;
  }
  fail(`${label}必须使用 HTTPS（收到 ${parsed.protocol}//${parsed.host}）`);
}

export async function downloadHostBundle(
  home,
  { updatesUrl = DEFAULT_UPDATES_URL, allowUnverified = false, fetchImpl = globalThis.fetch, onProgress } = {},
) {
  const base = updatesUrl.replace(/\/+$/, '');
  onProgress?.(`读取清单 ${base}/host.json ...`);
  const mfRes = await fetchImpl(`${base}/host.json`, { signal: AbortSignal.timeout(15_000) });
  if (!mfRes.ok) fail(`无法获取 Host 清单（HTTP ${mfRes.status}）：${base}/host.json`);
  const manifest = await mfRes.json();
  if (!manifest || typeof manifest !== 'object') fail('Host 清单格式无效');
  const version = String(manifest.version || manifest.versionName || '').trim();
  const rawDownloadUrl = String(manifest.downloadUrl || manifest.url || '').trim();
  const rawSha = String(manifest.sha256 || '').trim();
  if (!version || !rawDownloadUrl) fail('Host 清单缺少 version 或 downloadUrl');

  const downloadUrl = validateHostDownloadUrl(rawDownloadUrl, { allowUnverified });
  if (!allowUnverified && !/^[a-f0-9]{64}$/i.test(rawSha)) {
    fail('Host 清单缺少有效的 64 位 SHA-256 校验值（sha256）');
  }
  const expectedSha = rawSha.toLowerCase();

  onProgress?.(`下载 RokBot Host v${version} ...`);
  const tarRes = await fetchImpl(downloadUrl, { signal: AbortSignal.timeout(120_000) });
  if (!tarRes.ok) fail(`下载 Host 安装包失败（HTTP ${tarRes.status}）`);
  if (tarRes.url) {
    validateHostDownloadUrl(tarRes.url, { allowUnverified });
  }

  const hostDir = path.join(home, 'host');
  const suffix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpDir = path.join(home, `.host-dl-${suffix}`);
  const stagedDir = path.join(home, `.host-staged-${suffix}`);
  const backupDir = `${hostDir}.prev-${process.pid}-${Date.now()}`;
  const hash = crypto.createHash('sha256');
  let downloadedBytes = 0;
  let sourceStream = null;
  let hashTap = null;
  let onSourceError = null;

  try {
    if (tarRes.body) {
      sourceStream = typeof tarRes.body.getReader === 'function'
        ? Readable.fromWeb(tarRes.body)
        : tarRes.body;
    } else {
      const fallbackBuf = Buffer.from(await tarRes.arrayBuffer());
      sourceStream = Readable.from(chunkBuffer(fallbackBuf));
    }

    hashTap = new Transform({
      transform(chunk, _encoding, callback) {
        hash.update(chunk);
        downloadedBytes += chunk.length;
        callback(null, chunk);
      },
    });
    onSourceError = (err) => {
      hashTap.destroy(err);
    };
    sourceStream.on('error', onSourceError);
    sourceStream.pipe(hashTap);

    await extractTarGzSafe(hashTap, tmpDir);

    const actualSha = hash.digest('hex');
    if (!allowUnverified && actualSha !== expectedSha) {
      fail(`Host 安装包 SHA-256 校验失败（期望 ${expectedSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）`);
    }

    const srcRoot = fs.existsSync(path.join(tmpDir, 'dist', 'cli.standalone.mjs'))
      ? tmpDir
      : fs
          .readdirSync(tmpDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => path.join(tmpDir, d.name))
          .find((p) => fs.existsSync(path.join(p, 'dist', 'cli.standalone.mjs')));
    if (!srcRoot) fail('下载的安装包中缺少 dist/cli.standalone.mjs');

    // 先完整暂存替换目录（含 .rokbot-installed.json 与可复用的 node_modules），再原子替换 hostDir 并在失败时回滚。
    moveDirSync(srcRoot, stagedDir);
    writePrivateFile(
      path.join(stagedDir, '.rokbot-installed.json'),
      JSON.stringify({ version, sha256: actualSha, downloadUrl, installedAt: new Date().toISOString() }, null, 2),
    );

    // 重装 host 目录时保留已装好的 node_modules（tarball 不含依赖），依赖声明未变才复用。
    const prevDepsSig = readDepsSignature(path.join(hostDir, 'package.json'));
    const nextDepsSig = readDepsSignature(path.join(stagedDir, 'package.json'));
    const prevModulesDir = path.join(hostDir, 'node_modules');
    const stagedModulesDir = path.join(stagedDir, 'node_modules');
    let movedModulesToStaged = false;
    if (nextDepsSig && nextDepsSig === prevDepsSig && fs.existsSync(prevModulesDir) && !fs.existsSync(stagedModulesDir)) {
      try {
        moveDirSync(prevModulesDir, stagedModulesDir);
        movedModulesToStaged = true;
      } catch {
        // 保留失败就重新安装
      }
    }

    const hadExistingHost = fs.existsSync(hostDir);
    let movedToBackup = false;
    let swapComplete = false;
    try {
      if (hadExistingHost) {
        moveDirSync(hostDir, backupDir);
        movedToBackup = true;
      }
      moveDirSync(stagedDir, hostDir);
      swapComplete = true;
    } catch (swapErr) {
      try {
        if (movedToBackup && fs.existsSync(backupDir)) {
          fs.rmSync(hostDir, { recursive: true, force: true });
          moveDirSync(backupDir, hostDir);
        } else if (!hadExistingHost) {
          fs.rmSync(hostDir, { recursive: true, force: true });
        }
        if (movedModulesToStaged && fs.existsSync(stagedModulesDir) && fs.existsSync(hostDir) && !fs.existsSync(prevModulesDir)) {
          moveDirSync(stagedModulesDir, prevModulesDir);
        }
      } catch {
        // 优先抛出原始替换失败错误
      }
      throw swapErr;
    } finally {
      if (swapComplete && movedToBackup) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
    }

    const entry = path.join(hostDir, 'dist', 'cli.standalone.mjs');
    return { version, entry, sha256: actualSha, size: downloadedBytes };
  } finally {
    if (sourceStream && onSourceError) {
      sourceStream.off('error', onSourceError);
    }
    if (hashTap && !hashTap.destroyed) {
      hashTap.destroy();
    }
    if (sourceStream && typeof sourceStream.destroy === 'function' && !sourceStream.destroyed) {
      sourceStream.destroy();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(stagedDir, { recursive: true, force: true });
  }
}

function moveDirSync(src, dst) {
  try {
    fs.renameSync(src, dst);
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    fs.mkdirSync(dst, { recursive: true });
    fs.cpSync(src, dst, { recursive: true });
    fs.rmSync(src, { recursive: true, force: true });
  }
}

function readDepsSignature(pkgPath) {
  try {
    if (!fs.existsSync(pkgPath)) return '';
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return JSON.stringify(raw.dependencies ?? {});
  } catch {
    return '';
  }
}

export async function probeHealthOnce(origin, { timeoutMs = 1_200 } = {}) {
  try {
    const res = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) {
      const body = await res.json().catch(() => ({}));
      if (body?.ok) return body;
    }
  } catch {
    // unreachable
  }
  return null;
}

export async function waitForHealth(origin, { timeoutMs = 25_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const body = await probeHealthOnce(origin, { timeoutMs: 2_000 });
    if (body) return body;
    await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

/** 原生 Host 安装包的根目录：`<host>/dist/cli.standalone.mjs` → `<host>`。 */
export function nativeHostRootDir(entry) {
  const dir = path.dirname(path.resolve(entry));
  return path.basename(dir) === 'dist' ? path.dirname(dir) : dir;
}

function isSymlinkPath(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(normalizePathForCompare(parent), path.basename(resolved));
  }
}

export function isManagedNativeHostEntry(home, foundOrEntry) {
  const entry = typeof foundOrEntry === 'string' ? foundOrEntry : foundOrEntry?.entry;
  const source = typeof foundOrEntry === 'string' ? undefined : foundOrEntry?.source;
  if (!home || !entry) return false;
  if (source === 'env:ROKBOT_HOST_BIN' || source === 'cwd') return false;
  const rawRoot = nativeHostRootDir(entry);
  if (isSymlinkPath(rawRoot)) return false;
  const resolvedHome = normalizePathForCompare(home);
  const rawRootResolved = path.resolve(rawRoot);
  const rawRootReal = normalizePathForCompare(rawRoot);
  const customActiveRoot = path.join(resolveDataDir(home), 'host-dist-active');
  const candidateManagedRoots = [
    path.join(home, 'host'),
    path.join(home, 'data', 'host-dist-active'),
    ...(path.resolve(customActiveRoot) !== path.resolve(path.join(home, 'data', 'host-dist-active'))
      ? [customActiveRoot]
      : []),
  ];
  for (const candidate of candidateManagedRoots) {
    if (isSymlinkPath(candidate)) continue;
    const candidateResolved = path.resolve(candidate);
    const candidateReal = normalizePathForCompare(candidate);
    const relToHome = path.relative(resolvedHome, candidateReal);
    if (relToHome.startsWith('..') || path.isAbsolute(relToHome)) continue;
    if (rawRootResolved === candidateResolved || rawRootReal === candidateReal) {
      return true;
    }
  }
  return false;
}

/**
 * Probe resolvability and actual loadability of critical external Host runtime deps
 * (`better-sqlite3` native binding and `ws`, both CJS and ESM) in a short-lived child
 * process so the CLI process never caches stale modules or locks native `.node` files.
 */
export function probeNativeHostDeps(entry) {
  const target = path.resolve(entry);
  const targetDir = path.dirname(target);
  const script = [
    "const { createRequire } = require('node:module');",
    'const req = createRequire(process.argv[1]);',
    '(async () => {',
    "  let dep = 'better-sqlite3';",
    '  try {',
    "    const Database = req('better-sqlite3');",
    "    if (typeof Database !== 'function') throw new Error('better-sqlite3 export is not a constructor');",
    "    const db = new Database(':memory:');",
    "    if (db && typeof db.close === 'function') db.close();",
    "    dep = 'ws';",
    "    req('ws');",
    "    await import('ws');",
    '  } catch (err) {',
    "    const msg = err && err.message ? err.message : String(err);",
    "    process.stderr.write(dep + ': ' + msg + '\\n');",
    '    process.exit(1);',
    '  }',
    '})();',
  ].join('\n');
  const res = capture(process.execPath, ['-e', script, target], {
    timeout: 15_000,
    ...(fs.existsSync(targetDir) ? { cwd: targetDir } : {}),
  });
  if (res.status === 0) return { ok: true, dep: null, reason: '' };
  const lines = (res.stderr || res.stdout || '').trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const first = lines[0] || (res.error ? res.error.message : `exit ${res.status}`);
  const m = /^(better-sqlite3|ws):\s*(.*)$/.exec(first);
  if (m) return { ok: false, dep: m[1], reason: `${m[1]}: ${m[2]}` };
  return { ok: false, dep: 'better-sqlite3', reason: first };
}

export function nativeHostDepsMissing(entry) {
  return !probeNativeHostDeps(entry).ok;
}

/**
 * 云端 Host 独立包（tarball）里不含 node_modules，依赖需要单独安装。
 * `host/start.sh` 会在首次启动时执行 `npm install --omit=dev`，但 CLI 直接 spawn
 * `dist/cli.standalone.mjs`，从不经过 start.sh，所以这里补上同样的引导逻辑。
 *
 * 仅对 RokBot 受管下载目录（`<home>/host` 或 `<home>/data/host-dist-active`）自动安装；
 * 对 `ROKBOT_HOST_BIN`、工作区构建或其他非受管路径仅做加载探测，绝不执行 `npm install`。
 *
 * npm 优先取与 `process.execPath` 同目录的那一个，并把该目录前置到 PATH：npm 的
 * shebang 是 `#!/usr/bin/env node`，多版本 Node 或非登录 shell 下若沿用了 PATH 里
 * 另一个版本的 node，better-sqlite3 等原生扩展会按错的 ABI 安装/编译（ERR_DLOPEN_FAILED）。
 */
export function ensureNativeHostDeps(entry, { onProgress, home, source } = {}) {
  const root = nativeHostRootDir(entry);
  const managed = home ? isManagedNativeHostEntry(home, { entry, source }) : false;
  if (!managed) {
    const probe = probeNativeHostDeps(entry);
    if (probe.ok) return false;
    fail(
      `Host 运行时依赖无法加载（${probe.reason}）。` +
        `为避免修改非受管目录，CLI 不会在 ${root} 自动执行 npm install。` +
        `请先在该目录或工作区根目录安装/重建 better-sqlite3 与 ws 后重试。`,
    );
  }
  if (!fs.existsSync(path.join(root, 'package.json'))) return false;
  if (probeNativeHostDeps(entry).ok) return false;
  const execDir = path.dirname(process.execPath);
  const npmName = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const siblingNpm = path.join(execDir, npmName);
  const npmBin = fs.existsSync(siblingNpm) ? siblingNpm : commandExists(npmName) ? npmName : null;
  if (!npmBin) {
    fail(
      `Host 运行时依赖缺失或损坏（${root}），且找不到 npm。` +
        `请先安装 Node.js（含 npm），或在 ${root} 手动执行 \`npm install --omit=dev\` 后重试。`,
    );
  }
  if (!isManagedNativeHostEntry(home, { entry, source })) {
    fail(
      `Host 目录已被符号链接或不再受管，为避免修改非受管目录，CLI 不会在 ${root} 自动执行 npm install。`,
    );
  }
  const modulesDir = path.join(root, 'node_modules');
  try {
    if (fs.lstatSync(modulesDir).isSymbolicLink()) {
      fs.unlinkSync(modulesDir);
    }
  } catch {
    // does not exist
  }
  onProgress?.('安装 Host 运行时依赖（npm install --omit=dev）...');
  const env = { ...process.env, PATH: `${execDir}${path.delimiter}${process.env.PATH || ''}` };
  const res = capture(npmBin, ['install', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: root,
    timeout: 10 * 60_000,
    env,
  });
  if (res.status !== 0) {
    const tail = (res.stderr || res.stdout || '').trim().split(/\r?\n/).slice(-5).join('\n');
    fail(`安装 Host 运行时依赖失败（在 ${root} 执行 npm install --omit=dev）：${tail || `exit ${res.status}`}`);
  }
  const afterInstall = probeNativeHostDeps(entry);
  if (afterInstall.ok) return true;
  if (afterInstall.dep === 'better-sqlite3') {
    onProgress?.('重建 Host 原生依赖（npm rebuild better-sqlite3）...');
    const rebuildRes = capture(npmBin, ['rebuild', 'better-sqlite3'], {
      cwd: root,
      timeout: 10 * 60_000,
      env,
    });
    if (rebuildRes.status !== 0) {
      const tail = (rebuildRes.stderr || rebuildRes.stdout || '').trim().split(/\r?\n/).slice(-5).join('\n');
      fail(`重建 Host 原生依赖失败（在 ${root} 执行 npm rebuild better-sqlite3）：${tail || `exit ${rebuildRes.status}`}`);
    }
    const afterRebuild = probeNativeHostDeps(entry);
    if (afterRebuild.ok) return true;
    fail(`Host 运行时依赖在安装与重建后仍无法加载（${afterRebuild.reason}），请检查 ${root}/node_modules 与 Node.js 版本。`);
  }
  fail(`Host 运行时依赖在安装后仍无法加载（${afterInstall.reason}），请检查 ${root}/node_modules 与 Node.js 版本。`);
}

export async function startNativeHost(home, state = {}, { wait = true, onProgress } = {}) {
  const found = findNativeHostEntry(home, state);
  if (!found) {
    fail('找不到原生 Host 入口。请运行 `rokbot init --download-host` 下载，或设置 ROKBOT_HOST_BIN。');
  }
  const env = readInstanceEnv(home);
  const origin = localOriginFromEnv(env, state);
  const existingPid = readPid(home);
  if (existingPid && isPidAlive(existingPid)) {
    const health = await waitForHealth(origin, { timeoutMs: 2_000 });
    return { alreadyRunning: true, pid: existingPid, entry: found.entry, origin, health };
  }
  const liveHealth = await probeHealthOnce(origin, { timeoutMs: 800 });
  if (liveHealth) {
    return { alreadyRunning: true, pid: null, unmanaged: true, entry: found.entry, origin, health: liveHealth };
  }

  ensureNativeHostDeps(found.entry, { home, source: found.source, onProgress });

  const dataDir = env.ROKBOT_DATA_DIR?.trim()
    ? path.resolve(home, expandHome(env.ROKBOT_DATA_DIR.trim()))
    : path.join(home, 'data');
  const logsDir = ensurePrivateDir(path.join(home, 'logs'));
  ensurePrivateDir(dataDir);
  const logPath = path.join(logsDir, 'host.log');
  const host = (env.ROKBOT_LISTEN_ADDRESS || env.HOST || '127.0.0.1').replace(/^\[|\]$/g, '');
  const port = String(env.ROKBOT_PUBLIC_PORT || env.PORT || state?.port || DEFAULT_NATIVE_PORT);
  const boxMode = env.ROKBOT_BOX_MODE || state?.boxMode || 'host';
  const webDist = path.join(path.dirname(found.entry), '..', 'web-dist');
  const managedPidPath = pidFile(home);

  const args = [found.entry, '--host', host, '--port', port, '--data', dataDir, '--box-mode', boxMode];
  if (fs.existsSync(path.join(webDist, 'index.html'))) {
    args.push('--web-dist', webDist);
  }
  const logFd = fs.openSync(logPath, 'a', 0o600);
  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd: home,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...process.env,
        ...env,
        ROKBOT_DATA_DIR: dataDir,
        ROKBOT_BOX_MODE: boxMode,
        ROKBOT_PID_FILE: managedPidPath,
      },
    });
  } finally {
    if (typeof logFd === 'number' && logFd >= 0) fs.closeSync(logFd);
  }
  if (!child.pid) fail('启动原生 Host 失败：未获得 PID');
  let exitCode = null;
  child.once('exit', (code) => {
    exitCode = code ?? 1;
  });
  writePrivateFile(managedPidPath, `${child.pid}\n`);
  child.unref();

  const health = wait ? await waitForHealth(origin, { timeoutMs: 25_000 }) : null;
  if (wait && (exitCode !== null || !isPidAlive(child.pid))) {
    try {
      const currentPid = fs.readFileSync(managedPidPath, 'utf8').trim();
      if (currentPid === String(child.pid)) fs.rmSync(managedPidPath, { force: true });
    } catch {
      // ignore
    }
    fail(`原生 Host 启动后提前退出（可能是端口冲突或 EADDRINUSE）。请查看日志：${logPath}`);
  }
  if (wait && !health) {
    fail(`原生 Host 启动超时（${origin}）。请查看日志：${logPath}`);
  }
  return { alreadyRunning: false, pid: child.pid, entry: found.entry, origin, logPath, health };
}

export async function stopNativeHost(home, { timeoutMs = 10_000, sigkillWaitMs = 2_000 } = {}) {
  const pid = readPid(home);
  if (!pid || !isPidAlive(pid)) {
    fs.rmSync(pidFile(home), { force: true });
    return { stopped: false, pid: pid ?? null, reason: 'not-running' };
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if (err?.code === 'ESRCH') {
      fs.rmSync(pidFile(home), { force: true });
      return { stopped: true, pid };
    }
    throw err;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 150));
  }
  let escalated = false;
  if (isPidAlive(pid)) {
    escalated = true;
    try {
      process.kill(pid, 'SIGKILL');
    } catch (err) {
      if (err?.code !== 'ESRCH') {
        throw err;
      }
    }
    const killDeadline = Date.now() + sigkillWaitMs;
    while (Date.now() < killDeadline && isPidAlive(pid)) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const stopped = !isPidAlive(pid);
  if (stopped) {
    fs.rmSync(pidFile(home), { force: true });
  }
  return { stopped, pid, ...(escalated ? { escalated: true } : {}) };
}

export function runNativeHostSubcommand(home, state = {}, subArgs = [], { input, timeout = 60_000 } = {}) {
  const found = findNativeHostEntry(home, state);
  if (!found) fail('找不到原生 Host 入口，请设置 ROKBOT_HOST_BIN 或先运行 `rokbot init --download-host`。');
  ensureNativeHostDeps(found.entry, { home, source: found.source });
  const instEnv = readInstanceEnv(home);
  const dataDir = instEnv.ROKBOT_DATA_DIR
    ? path.resolve(home, expandHome(instEnv.ROKBOT_DATA_DIR))
    : path.join(home, 'data');
  return capture(process.execPath, [found.entry, ...subArgs], {
    input,
    timeout,
    ...(fs.existsSync(home) ? { cwd: home } : {}),
    env: {
      ...process.env,
      ...instEnv,
      ROKBOT_DATA_DIR: dataDir,
    },
  });
}

const TAIL_CHUNK_BYTES = 64 * 1024;

export async function tailFile(
  filePath,
  { tail = 100, follow = false, signal, stdout = process.stdout, chunkSize = TAIL_CHUNK_BYTES } = {},
) {
  if (!fs.existsSync(filePath)) fail(`找不到日志文件：${filePath}`);

  const boundedChunk = Math.max(1, Math.trunc(Number(chunkSize) || TAIL_CHUNK_BYTES));
  let offset = 0;
  if (tail === 'all') {
    const buf = await fsp.readFile(filePath);
    offset = buf.length;
    const text = buf.toString('utf8');
    const lines = text.split('\n');
    if (lines.length && lines.at(-1) === '') lines.pop();
    if (lines.length) stdout.write(`${lines.join('\n')}\n`);
  } else {
    const lineCount = Math.max(1, Number(tail) || 100);
    const targetNewlines = lineCount + 1;
    const fh = await fsp.open(filePath, 'r');
    let text = '';
    try {
      const st = await fh.stat();
      offset = st.size;
      if (st.size > 0) {
        const chunks = [];
        let pos = st.size;
        let newlineCount = 0;
        while (pos > 0 && newlineCount < targetNewlines) {
          const readLen = Math.min(boundedChunk, pos);
          const readPos = pos - readLen;
          const buf = Buffer.allocUnsafe(readLen);
          let totalRead = 0;
          while (totalRead < readLen) {
            const { bytesRead } = await fh.read(buf, totalRead, readLen - totalRead, readPos + totalRead);
            if (bytesRead === 0) break;
            totalRead += bytesRead;
          }
          const chunk = totalRead === readLen ? buf : buf.subarray(0, totalRead);
          if (chunk.length === 0) break;

          let searchEnd = chunk.length - 1;
          let cutIndex = 0;
          while (searchEnd >= 0) {
            const nlIdx = chunk.lastIndexOf(0x0a, searchEnd);
            if (nlIdx === -1) break;
            newlineCount += 1;
            if (newlineCount === targetNewlines) {
              cutIndex = nlIdx + 1;
              break;
            }
            searchEnd = nlIdx - 1;
          }

          chunks.push(cutIndex > 0 ? chunk.subarray(cutIndex) : chunk);
          pos = readPos;
          if (newlineCount >= targetNewlines) break;
        }
        chunks.reverse();
        text = Buffer.concat(chunks).toString('utf8');
      }
    } finally {
      await fh.close();
    }

    if (text) {
      const lines = text.split('\n');
      if (lines.length && lines.at(-1) === '') lines.pop();
      const slice = lines.slice(-lineCount);
      if (slice.length) stdout.write(`${slice.join('\n')}\n`);
    }
  }
  if (!follow) return;
  if (signal?.aborted) return;

  const followBuf = Buffer.allocUnsafe(boundedChunk);

  await new Promise((resolve) => {
    let closed = false;
    let timer = null;
    const stop = () => {
      if (closed) return;
      closed = true;
      if (timer) clearInterval(timer);
      process.off('SIGINT', stop);
      signal?.removeEventListener('abort', stop);
      resolve();
    };
    process.once('SIGINT', stop);
    if (signal) {
      if (signal.aborted) return stop();
      signal.addEventListener('abort', stop, { once: true });
    }
    let polling = false;
    timer = setInterval(async () => {
      if (closed || polling) return;
      polling = true;
      try {
        const size = fs.statSync(filePath).size;
        if (size < offset) offset = 0;
        if (size > offset) {
          const fh = await fsp.open(filePath, 'r');
          try {
            while (!closed && offset < size) {
              const toRead = Math.min(followBuf.length, size - offset);
              const { bytesRead } = await fh.read(followBuf, 0, toRead, offset);
              if (bytesRead === 0) break;
              offset += bytesRead;
              // Copy the read slice so subsequent chunk reads into followBuf cannot overwrite buffered stream writes.
              if (!closed) stdout.write(Buffer.from(followBuf.subarray(0, bytesRead)));
            }
          } finally {
            await fh.close();
          }
        }
      } catch {
        // ignore rotation race
      } finally {
        polling = false;
      }
    }, 400);
  });
}

export function dockerComposeUp(home, { build = false } = {}) {
  const args = ['compose', 'up', '-d', ...(build ? ['--build'] : [])];
  const dockerBin = process.env.ROKBOT_DOCKER_BIN?.trim() || 'docker';
  return capture(dockerBin, args, { cwd: home, timeout: 10 * 60_000 });
}

export function dockerComposeDown(home, { remove = false } = {}) {
  const args = remove ? ['compose', 'down'] : ['compose', 'stop'];
  const dockerBin = process.env.ROKBOT_DOCKER_BIN?.trim() || 'docker';
  return capture(dockerBin, args, { cwd: home, timeout: 120_000 });
}
