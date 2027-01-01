import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractTarGzSafe, validateHostDownloadUrl } from '../lib/host-runtime.mjs';
import { capture, CliError, commandExists, ensurePrivateDir, fail, safeJsonParse, writePrivateFile } from '../lib/util.mjs';
import { probeTailcatLink } from './probe.mjs';
import { probeStunNat } from './stun.mjs';

export const DEFAULT_TAILCAT_LABEL = 'dev.rokbot.tailcat';
export const DEFAULT_TAILCAT_TARGET = '127.0.0.1:18990';
export const DEFAULT_TAILCAT_PORT = 8000;
export const DEFAULT_TAILCAT_RELEASE_BASE = 'https://github.com/hongfaqiu/rokbot/releases/latest/download';
const STALE_MS = 90_000;
const RUNNER_SRC = fileURLToPath(new URL('./runner.mjs', import.meta.url));

export function defaultTailcatDir(env = process.env) {
  return env.TAILCAT_DIR?.trim()
    ? path.resolve(env.TAILCAT_DIR.trim())
    : path.join(os.homedir(), 'rokbot-tailcat');
}

export function normalizeTailcatLink(rawInput) {
  const input = String(rawInput ?? '').trim();
  if (/^tc[A-Za-z0-9_-]{30,16384}$/.test(input)) {
    return `tailcat://connect/${input}?port=${DEFAULT_TAILCAT_PORT}`;
  }
  const u = new URL(input);
  if (
    u.protocol !== 'tailcat:' ||
    u.hostname !== 'connect' ||
    u.username ||
    u.password ||
    u.hash ||
    !/^\/tc[A-Za-z0-9_-]{30,16384}$/.test(u.pathname)
  ) {
    fail('无效的 tailcat:// 链接格式', 2);
  }
  const port = u.searchParams.get('port');
  if (!port || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) {
    fail('无效的 tailcat:// 链接端口', 2);
  }
  return u.href;
}

export function isExecutableFile(filePath) {
  if (!filePath) return false;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return false;
    fs.accessSync(filePath, process.platform === 'win32' ? fs.constants.R_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function tailcatReleaseAssetName(platform = process.platform, arch = process.arch) {
  if (platform === 'linux' && arch === 'x64') return 'rokbot-tailcat-linux-amd64.tar.gz';
  if (platform === 'linux' && arch === 'arm64') return 'rokbot-tailcat-linux-arm64.tar.gz';
  if (platform === 'darwin' && arch === 'arm64') return 'rokbot-tailcat-darwin-arm64.tar.gz';
  if (platform === 'darwin' && arch === 'x64') return 'rokbot-tailcat-darwin-amd64.tar.gz';
  if (platform === 'win32' && arch === 'x64') return 'rokbot-tailcat-windows-amd64.zip';
  return null;
}

export function parseSha256Sums(text) {
  const map = new Map();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (m) {
      map.set(path.basename(m[2].trim()), m[1].toLowerCase());
    }
  }
  return map;
}

function validateReleaseTag(releaseTag) {
  if (releaseTag === undefined || releaseTag === null) return '';
  const tag = String(releaseTag).trim();
  if (!tag) return '';
  if (!/^[A-Za-z0-9._-]+$/.test(tag) || tag === '.' || tag === '..' || tag.includes('..')) {
    throw new Error(`无效的 releaseTag：${tag}`);
  }
  return tag;
}

export function validateZipArchiveSafe(zipBuf, destDir) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    throw new Error('无效的 ZIP 归档：文件过小');
  }
  const minSearch = Math.max(0, zipBuf.length - 65557);
  let eocd = -1;
  for (let i = zipBuf.length - 22; i >= minSearch; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = zipBuf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === zipBuf.length) {
        eocd = i;
        break;
      }
    }
  }
  if (eocd < 0) {
    throw new Error('无效的 ZIP 归档：未找到 End of Central Directory');
  }
  const diskNumber = zipBuf.readUInt16LE(eocd + 4);
  const cdDisk = zipBuf.readUInt16LE(eocd + 6);
  const diskEntries = zipBuf.readUInt16LE(eocd + 8);
  const totalEntries = zipBuf.readUInt16LE(eocd + 10);
  const cdSize = zipBuf.readUInt32LE(eocd + 12);
  const cdOffset = zipBuf.readUInt32LE(eocd + 16);
  if (
    diskNumber !== 0 ||
    cdDisk !== 0 ||
    diskEntries !== totalEntries ||
    totalEntries === 0 ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    cdOffset + cdSize > eocd
  ) {
    throw new Error('无效或不受支持的 ZIP 归档目录结构');
  }

  const root = path.resolve(destDir);
  const entries = [];
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (pos + 46 > cdEnd || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('无效的 ZIP 归档：Central Directory 条目损坏');
    }
    const versionMadeBy = zipBuf.readUInt16LE(pos + 4);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const externalAttr = zipBuf.readUInt32LE(pos + 38);
    const entryEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > cdEnd) {
      throw new Error('无效的 ZIP 归档：条目越界');
    }
    const entryName = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (
      !entryName ||
      entryName.includes('\0') ||
      entryName.startsWith('/') ||
      entryName.startsWith('\\') ||
      entryName.includes('\\') ||
      /^[A-Za-z]:/.test(entryName)
    ) {
      throw new Error(`ZIP 归档包含不安全路径：${entryName}`);
    }
    const normalized = entryName.replace(/\/+$/, '');
    if (!normalized || normalized === '.' || normalized.split('/').includes('..')) {
      throw new Error(`ZIP 归档包含路径穿越条目：${entryName}`);
    }
    const full = path.resolve(root, normalized);
    if (!full.startsWith(root + path.sep)) {
      throw new Error(`ZIP 归档条目越出目标目录：${entryName}`);
    }
    const posixMode = (externalAttr >>> 16) & 0o170000;
    if (posixMode === 0o120000) {
      throw new Error(`ZIP 归档包含不安全的符号链接条目：${entryName}`);
    }
    const creatorOs = versionMadeBy >>> 8;
    if ((creatorOs === 0 || creatorOs === 10 || creatorOs === 14) && (externalAttr & 0x400) !== 0) {
      throw new Error(`ZIP 归档包含不安全的重解析点条目：${entryName}`);
    }
    entries.push(entryName);
    pos = entryEnd;
  }
  if (pos !== cdEnd) {
    throw new Error('无效的 ZIP 归档：Central Directory 长度不匹配');
  }
  return entries;
}

function findFileRecursive(dir, targetName) {
  if (!fs.existsSync(dir)) return null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFileRecursive(full, targetName);
      if (found) return found;
    } else if (entry.isFile() && entry.name === targetName) {
      return full;
    }
  }
  return null;
}

export async function downloadTailcatBinary({
  dir = defaultTailcatDir(),
  releaseBaseUrl,
  releaseTag,
  platform = process.platform,
  arch = process.arch,
  fetchImpl = globalThis.fetch,
  allowUnverified = false,
  onProgress,
} = {}) {
  const assetName = tailcatReleaseAssetName(platform, arch);
  if (!assetName) {
    throw new Error(`当前平台 (${platform}/${arch}) 暂无预编译 rokbot-tailcat 分发包，请从源码编译并通过 --binary 指定。`);
  }
  const safeTag = validateReleaseTag(releaseTag);
  const base = (
    releaseBaseUrl?.trim() ||
    process.env.ROKBOT_TAILCAT_RELEASE_URL?.trim() ||
    (safeTag
      ? `https://github.com/hongfaqiu/rokbot/releases/download/${safeTag}`
      : DEFAULT_TAILCAT_RELEASE_BASE)
  ).replace(/\/+$/, '');
  const sumsUrl = validateHostDownloadUrl(`${base}/SHA256SUMS.txt`, { label: 'Tailcat 下载地址' });
  const assetUrl = validateHostDownloadUrl(`${base}/${assetName}`, { label: 'Tailcat 下载地址' });

  let expectedSha = null;
  onProgress?.(`检查校验清单 ${sumsUrl} ...`);
  try {
    const sumsRes = await fetchImpl(sumsUrl, { signal: AbortSignal.timeout(15_000) });
    if (sumsRes?.url) {
      validateHostDownloadUrl(sumsRes.url, { label: 'Tailcat 下载地址' });
    }
    if (!sumsRes.ok) {
      if (!allowUnverified) {
        throw new Error(`获取 SHA256SUMS.txt 失败（HTTP ${sumsRes.status}）：${sumsUrl}`);
      }
    } else {
      const sumsMap = parseSha256Sums(await sumsRes.text());
      expectedSha = sumsMap.get(assetName) || null;
      if (!expectedSha && !allowUnverified) {
        throw new Error(`当前发布版本尚未包含 ${assetName}（已在 SHA256SUMS.txt 中检索），请稍后重试或从 tailcat/ 源码编译后使用 --binary 指定。`);
      }
    }
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    if (!allowUnverified) {
      if (err instanceof Error && (err.message.includes('尚未包含') || err.message.includes('SHA256SUMS.txt'))) {
        throw err;
      }
      throw new Error(`获取 SHA256SUMS.txt 失败，已拒绝未校验下载：${err?.message || String(err)}`);
    }
  }

  onProgress?.(`下载 ${assetUrl} ...`);
  const assetRes = await fetchImpl(assetUrl, { signal: AbortSignal.timeout(120_000) });
  if (assetRes?.url) {
    validateHostDownloadUrl(assetRes.url, { label: 'Tailcat 下载地址' });
  }
  if (!assetRes.ok) {
    throw new Error(`下载 ${assetName} 失败（HTTP ${assetRes.status}）：${assetUrl}`);
  }
  const archiveBuf = Buffer.from(await assetRes.arrayBuffer());
  const actualSha = crypto.createHash('sha256').update(archiveBuf).digest('hex');
  if (!allowUnverified && (!expectedSha || actualSha !== expectedSha)) {
    throw new Error(`SHA-256 校验失败（期望 ${expectedSha ? expectedSha.slice(0, 12) : 'missing'}…，实际 ${actualSha.slice(0, 12)}…）`);
  }

  const p = tailcatPaths(dir);
  ensurePrivateDir(p.binDir);
  const binName = platform === 'win32' ? 'rokbot-tailcat.exe' : 'rokbot-tailcat';
  const destBin = path.join(p.binDir, binName);
  const tmpDir = path.join(p.root, `.tc-dl-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    if (assetName.endsWith('.tar.gz')) {
      await extractTarGzSafe(archiveBuf, tmpDir);
    } else if (assetName.endsWith('.zip')) {
      const zipFile = path.join(tmpDir, assetName);
      const extractDir = path.join(tmpDir, 'out');
      validateZipArchiveSafe(archiveBuf, extractDir);
      fs.writeFileSync(zipFile, archiveBuf);
      fs.mkdirSync(extractDir, { recursive: true });
      const res =
        platform === 'win32'
          ? capture('powershell', [
              '-NoProfile',
              '-Command',
              `Expand-Archive -LiteralPath '${zipFile.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
            ])
          : capture('tar', ['-xf', zipFile, '-C', extractDir]);
      if (res.status !== 0) {
        throw new Error(`解压 ${assetName} 失败：${res.stderr || res.stdout || 'unknown error'}`);
      }
    } else {
      throw new Error(`不支持的归档格式：${assetName}`);
    }

    const extracted = findFileRecursive(tmpDir, binName);
    if (!extracted) {
      throw new Error(`归档 ${assetName} 中未找到 ${binName}`);
    }
    const realTmpDir = fs.realpathSync(tmpDir);
    const realExtracted = fs.realpathSync(extracted);
    if (!realExtracted.startsWith(realTmpDir + path.sep)) {
      throw new Error(`归档 ${assetName} 解压路径逃逸出临时目录`);
    }
    const tmpDest = `${destBin}.tmp-${process.pid}-${Date.now()}`;
    fs.copyFileSync(extracted, tmpDest);
    if (platform !== 'win32') {
      fs.chmodSync(tmpDest, 0o755);
    }
    fs.renameSync(tmpDest, destBin);
    if (platform === process.platform && !isExecutableFile(destBin)) {
      throw new Error(`已解压的 ${destBin} 无法执行`);
    }
    return {
      ok: true,
      binaryPath: destBin,
      assetName,
      url: assetUrl,
      sha256: actualSha,
      verified: Boolean(expectedSha),
      size: archiveBuf.length,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function locateTailcatBinary(explicitPath, tailcatDir = defaultTailcatDir(), { searchSystem = true } = {}) {
  const binName = process.platform === 'win32' ? 'rokbot-tailcat.exe' : 'rokbot-tailcat';
  if (explicitPath) {
    return isExecutableFile(explicitPath) ? path.resolve(explicitPath) : null;
  }
  const allowSystem = searchSystem && process.env.ROKBOT_TAILCAT_DISABLE_SYSTEM_SEARCH !== '1';
  const candidates = [
    process.env.ROKBOT_TAILCAT_BIN?.trim(),
    process.env.ROKBOT_TAILCAT_BINARY?.trim(),
    path.join(tailcatDir, 'bin', binName),
    ...(allowSystem
      ? [
          '/Applications/RokBot.app/Contents/Resources/app.asar.unpacked/assets/bin/rokbot-tailcat',
          '/Applications/RokBot.app/Contents/Resources/rokbot-tailcat',
          `/usr/local/bin/${binName}`,
          path.resolve(process.cwd(), 'host', 'bin', binName),
          path.resolve(process.cwd(), 'tailcat', 'bin', binName),
          path.resolve(process.cwd(), 'desktop', 'assets', 'bin', binName),
          path.resolve(process.cwd(), 'desktop', 'build', 'tailcat-win', 'rokbot-tailcat.exe'),
        ]
      : []),
  ].filter(Boolean);
  for (const c of candidates) {
    if (isExecutableFile(c)) return path.resolve(c);
  }
  if (allowSystem) {
    const which = capture(process.platform === 'win32' ? 'where' : 'which', [binName], { timeout: 3_000 });
    if (which.status === 0) {
      const found = which.stdout.split(/\r?\n/)[0]?.trim();
      if (found && isExecutableFile(found)) return found;
    }
  }
  return null;
}

export async function ensureTailcatBinary({
  dir = defaultTailcatDir(),
  binaryPath,
  download = true,
  releaseTag,
  releaseBaseUrl,
  fetchImpl,
  onProgress,
  searchSystem = true,
} = {}) {
  if (binaryPath) {
    if (!isExecutableFile(binaryPath)) {
      fail(`指定的 rokbot-tailcat 二进制不存在或不可执行：${binaryPath}`, 2);
    }
    return { binaryPath: path.resolve(binaryPath), downloaded: false, downloadError: null };
  }
  const existing = locateTailcatBinary(undefined, dir, { searchSystem });
  if (existing) {
    return { binaryPath: existing, downloaded: false, downloadError: null };
  }
  if (!download) {
    return { binaryPath: null, downloaded: false, downloadError: null };
  }
  try {
    const dl = await downloadTailcatBinary({
      dir,
      releaseTag,
      releaseBaseUrl,
      fetchImpl,
      onProgress,
    });
    return { binaryPath: dl.binaryPath, downloaded: true, downloadInfo: dl, downloadError: null };
  } catch (err) {
    return { binaryPath: null, downloaded: false, downloadError: err?.message || String(err) };
  }
}

export function tailcatPaths(dir = defaultTailcatDir()) {
  const root = path.resolve(dir);
  const stateDir = path.join(root, 'state');
  const publicDir = path.join(root, 'public');
  const logsDir = path.join(root, 'logs');
  const binDir = path.join(root, 'bin');
  return {
    root,
    stateDir,
    publicDir,
    logsDir,
    binDir,
    configFile: path.join(stateDir, 'tailcat.json'),
    statusFile: path.join(stateDir, 'status.json'),
    linkFile: path.join(stateDir, 'link'),
    runnerFile: path.join(root, 'runner.mjs'),
    logFile: path.join(logsDir, 'tailcat.log'),
    pidFile: path.join(stateDir, 'runner.pid'),
    plistFile: path.join(os.homedir(), 'Library', 'LaunchAgents', `${DEFAULT_TAILCAT_LABEL}.plist`),
    systemdFile: path.join(os.homedir(), '.config', 'systemd', 'user', 'rokbot-tailcat.service'),
  };
}

function readJsonOrNull(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return safeJsonParse(fs.readFileSync(filePath, 'utf8'), null);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function renderLaunchdPlist({ nodeBin, dir, binary, target, port, label = DEFAULT_TAILCAT_LABEL }) {
  const esc = (s) =>
    String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${esc(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(nodeBin)}</string>
    <string>${esc(path.join(dir, 'runner.mjs'))}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>TAILCAT_DIR</key><string>${esc(dir)}</string>
    <key>TAILCAT_BINARY</key><string>${esc(binary)}</string>
    <key>TAILCAT_TARGET</key><string>${esc(target)}</string>
    <key>TAILCAT_PORT</key><string>${esc(port)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${esc(path.join(dir, 'logs', 'tailcat.log'))}</string>
  <key>StandardErrorPath</key><string>${esc(path.join(dir, 'logs', 'tailcat.log'))}</string>
</dict>
</plist>
`;
}

function assertSafeSystemdValue(name, value) {
  const s = String(value ?? '');
  if (!s) {
    fail(`Invalid systemd unit ${name}: value must not be empty`, 2);
  }
  if (/[\x00-\x1f\x7f"']/.test(s)) {
    fail(`Invalid systemd unit ${name}: control characters or quotes are not allowed`, 2);
  }
  if (s.includes('%')) {
    fail(`Invalid systemd unit ${name}: "%" specifiers are not allowed`, 2);
  }
  return s;
}

function escapeSystemdQuoted(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function renderSystemdUnit({ nodeBin, dir, binary, target, port }) {
  const safeNodeBin = assertSafeSystemdValue('nodeBin', nodeBin);
  const safeDir = assertSafeSystemdValue('dir', dir);
  const safeBinary = assertSafeSystemdValue('binary', binary);
  const safeTarget = assertSafeSystemdValue('target', target);
  const safePortStr = assertSafeSystemdValue('port', port);
  const portNum = Number(safePortStr);
  if (!/^\d+$/.test(safePortStr) || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    fail(`Invalid systemd unit port: ${safePortStr}`, 2);
  }
  const runnerPath = assertSafeSystemdValue('runnerPath', path.join(safeDir, 'runner.mjs'));
  const logPath = assertSafeSystemdValue('logPath', path.join(safeDir, 'logs', 'tailcat.log'));

  return `[Unit]
Description=RokBot External Tailcat P2P Node
After=network-online.target

[Service]
Type=simple
ExecStart="${escapeSystemdQuoted(safeNodeBin)}" "${escapeSystemdQuoted(runnerPath)}"
Environment="TAILCAT_DIR=${escapeSystemdQuoted(safeDir)}"
Environment="TAILCAT_BINARY=${escapeSystemdQuoted(safeBinary)}"
Environment="TAILCAT_TARGET=${escapeSystemdQuoted(safeTarget)}"
Environment="TAILCAT_PORT=${escapeSystemdQuoted(safePortStr)}"
Restart=on-failure
RestartSec=5
UMask=0077
StandardOutput=append:${logPath}
StandardError=append:${logPath}

[Install]
WantedBy=default.target
`;
}

export function getExternalTailcatStatus(dir = defaultTailcatDir()) {
  const p = tailcatPaths(dir);
  const cfg = readJsonOrNull(p.configFile) || {};
  const st = readJsonOrNull(p.statusFile) || {};
  const link = fs.existsSync(p.linkFile) ? fs.readFileSync(p.linkFile, 'utf8').trim() : '';
  const pid = fs.existsSync(p.pidFile) ? Number.parseInt(fs.readFileSync(p.pidFile, 'utf8').trim(), 10) : null;
  const binaryPath = locateTailcatBinary(undefined, p.root);
  const ageMs = st.updatedAt ? Date.now() - Date.parse(st.updatedAt) : Number.POSITIVE_INFINITY;
  const fresh = Number.isFinite(ageMs) && ageMs < STALE_MS;
  const ready = fresh && st.state === 'ready' && st.listening !== false && Boolean(link);
  const launchdInstalled = process.platform === 'darwin' && fs.existsSync(p.plistFile);
  const systemdInstalled = process.platform === 'linux' && fs.existsSync(p.systemdFile);

  let serviceMode = 'detached';
  if (launchdInstalled) serviceMode = 'launchd';
  else if (systemdInstalled) serviceMode = 'systemd';

  const runnerAlive = isPidAlive(pid) || isPidAlive(st.runnerPid) || isPidAlive(st.pid);
  const configInstalled = fs.existsSync(p.runnerFile) && fs.existsSync(p.configFile);

  return {
    dir: p.root,
    configInstalled,
    installed: configInstalled && Boolean(binaryPath),
    enabled: cfg.enabled !== false,
    serviceMode,
    binaryPath,
    binaryAvailable: Boolean(binaryPath),
    runnerAlive,
    pid: st.pid || pid || null,
    runnerPid: st.runnerPid || pid || null,
    state: ready ? 'ready' : !binaryPath ? 'no-binary' : cfg.enabled === false ? 'disabled' : fresh ? st.state || 'connecting' : runnerAlive ? 'connecting' : 'stopped',
    listening: Boolean(fresh && st.listening !== false),
    fresh,
    path: st.path || 'unknown',
    publicKey: st.publicKey || '',
    target: cfg.target || st.target || DEFAULT_TAILCAT_TARGET,
    virtualPort: Number(cfg.port || st.virtualPort || DEFAULT_TAILCAT_PORT),
    relay: cfg.relay || '',
    derpMapURL: cfg.derpMapURL || '',
    endpoints: Array.isArray(st.endpoints) ? st.endpoints : [],
    netcheck: st.netcheck || '',
    error: st.error || '',
    updatedAt: st.updatedAt || null,
    hasLink: Boolean(link),
    link: link || null,
    publicDir: p.publicDir,
    logFile: p.logFile,
  };
}

export function installExternalTailcat({
  dir = defaultTailcatDir(),
  binaryPath,
  target = DEFAULT_TAILCAT_TARGET,
  port = DEFAULT_TAILCAT_PORT,
  relay = '',
  derpMapURL = '',
  installService = false,
  searchSystem = true,
} = {}) {
  const validatedTarget = validateTailcatTarget(target);
  const validatedPort = validateTailcatPort(port);
  validateTailcatRelayAndDerp(relay, derpMapURL);

  const p = tailcatPaths(dir);
  if (binaryPath && !isExecutableFile(binaryPath)) {
    fail(`指定的 rokbot-tailcat 二进制不存在或不可执行：${binaryPath}`, 2);
  }

  ensurePrivateDir(p.root);
  ensurePrivateDir(p.stateDir);
  ensurePrivateDir(p.publicDir);
  ensurePrivateDir(p.logsDir);
  ensurePrivateDir(p.binDir);

  fs.copyFileSync(RUNNER_SRC, p.runnerFile);
  fs.chmodSync(p.runnerFile, 0o755);

  const binName = process.platform === 'win32' ? 'rokbot-tailcat.exe' : 'rokbot-tailcat';
  const destBin = path.join(p.binDir, binName);
  let resolvedBinary = locateTailcatBinary(binaryPath, p.root, { searchSystem });
  if (resolvedBinary && path.resolve(resolvedBinary) !== destBin) {
    try {
      fs.copyFileSync(resolvedBinary, destBin);
      if (process.platform !== 'win32') fs.chmodSync(destBin, 0o755);
      resolvedBinary = destBin;
    } catch {
      // Fall back to resolvedBinary path if copying into binDir fails.
    }
  }

  const existing = readJsonOrNull(p.configFile) || {};
  const nextCfg = {
    version: 1,
    enabled: existing.enabled !== undefined ? existing.enabled : true,
    target: validatedTarget,
    port: validatedPort,
    relay: derpMapURL ? '' : (relay || existing.relay || ''),
    derpMapURL: relay ? '' : (derpMapURL || existing.derpMapURL || ''),
    identity: existing.identity ?? null,
  };
  writePrivateFile(p.configFile, `${JSON.stringify(nextCfg, null, 2)}\n`);

  let serviceInstalled = null;
  let serviceSkippedReason = null;
  if (installService && !resolvedBinary) {
    serviceSkippedReason = 'missing-binary';
  } else if (installService && resolvedBinary) {
    if (process.platform === 'darwin') {
      ensurePrivateDir(path.dirname(p.plistFile));
      const plist = renderLaunchdPlist({
        nodeBin: process.execPath,
        dir: p.root,
        binary: resolvedBinary,
        target: nextCfg.target,
        port: nextCfg.port,
      });
      writePrivateFile(p.plistFile, plist);
      if (commandExists('plutil')) capture('plutil', ['-lint', p.plistFile]);
      serviceInstalled = 'launchd';
    } else if (process.platform === 'linux') {
      ensurePrivateDir(path.dirname(p.systemdFile));
      const unit = renderSystemdUnit({
        nodeBin: process.execPath,
        dir: p.root,
        binary: resolvedBinary,
        target: nextCfg.target,
        port: nextCfg.port,
      });
      writePrivateFile(p.systemdFile, unit);
      serviceInstalled = 'systemd';
    }
  }

  if (!resolvedBinary) {
    return {
      ok: false,
      configCreated: true,
      binaryAvailable: false,
      binaryPath: null,
      state: 'no-binary',
      dir: p.root,
      binDir: p.binDir,
      publicDir: p.publicDir,
      serviceInstalled: null,
      serviceSkippedReason,
      warning: '配置与 runner.mjs 已创建，但缺少 rokbot-tailcat 二进制（bin/ 目录为空），外部节点尚无法启动。',
      nextSteps: [
        `下载预编译包并放入 ${destBin}：${DEFAULT_TAILCAT_RELEASE_BASE}`,
        `或通过 --binary 指定已有可执行文件：npx rokbot tailcat install --binary /path/to/${binName}`,
        '或从源码编译：cd tailcat && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bin/rokbot-tailcat ./cmd/rokbot-tailcat',
      ],
      config: nextCfg,
    };
  }

  return {
    ok: true,
    configCreated: true,
    binaryAvailable: true,
    dir: p.root,
    binDir: p.binDir,
    publicDir: p.publicDir,
    binaryPath: resolvedBinary,
    serviceInstalled,
    serviceSkippedReason: null,
    config: nextCfg,
  };
}

export async function startExternalTailcat({ dir = defaultTailcatDir(), binaryPath, waitMs = 15_000 } = {}) {
  const p = tailcatPaths(dir);
  if (!fs.existsSync(p.runnerFile) || !fs.existsSync(p.configFile)) {
    installExternalTailcat({ dir: p.root, binaryPath });
  }
  const cfg = readJsonOrNull(p.configFile) || {};
  cfg.enabled = true;
  writePrivateFile(p.configFile, `${JSON.stringify(cfg, null, 2)}\n`);

  const resolvedBin = locateTailcatBinary(binaryPath, p.root);
  if (!resolvedBin) {
    fail(
      `未找到 rokbot-tailcat 可执行文件。请运行 \`npx rokbot tailcat install\` 自动下载，将二进制放到 ${path.join(p.binDir, process.platform === 'win32' ? 'rokbot-tailcat.exe' : 'rokbot-tailcat')}，或通过 --binary 指定。`,
    );
  }

  if (process.platform === 'darwin' && fs.existsSync(p.plistFile) && commandExists('launchctl')) {
    const uid = process.getuid?.();
    capture('launchctl', ['bootout', `gui/${uid}/${DEFAULT_TAILCAT_LABEL}`]);
    const res = capture('launchctl', ['bootstrap', `gui/${uid}`, p.plistFile]);
    if (res.status !== 0) {
      fail(`launchctl 启动失败：${res.stderr || res.stdout}`);
    }
  } else if (process.platform === 'linux' && fs.existsSync(p.systemdFile) && commandExists('systemctl')) {
    capture('systemctl', ['--user', 'daemon-reload']);
    const res = capture('systemctl', ['--user', 'enable', '--now', 'rokbot-tailcat.service']);
    if (res.status !== 0) {
      fail(`systemctl 启动失败：${res.stderr || res.stdout}`);
    }
  } else {
    const existingPid = fs.existsSync(p.pidFile) ? Number.parseInt(fs.readFileSync(p.pidFile, 'utf8').trim(), 10) : null;
    if (isPidAlive(existingPid)) {
      return getExternalTailcatStatus(p.root);
    }
    ensurePrivateDir(p.logsDir);
    const logFd = fs.openSync(p.logFile, 'a', 0o600);
    let child;
    try {
      child = spawn(process.execPath, [p.runnerFile], {
        cwd: p.root,
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: {
          ...process.env,
          TAILCAT_DIR: p.root,
          TAILCAT_BINARY: resolvedBin,
          TAILCAT_TARGET: cfg.target || DEFAULT_TAILCAT_TARGET,
          TAILCAT_PORT: String(cfg.port || DEFAULT_TAILCAT_PORT),
        },
      });
    } finally {
      if (typeof logFd === 'number' && logFd >= 0) fs.closeSync(logFd);
    }
    if (!child.pid) fail('启动外部 Tailcat runner 失败');
    writePrivateFile(p.pidFile, `${child.pid}\n`);
    child.unref();
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const st = getExternalTailcatStatus(p.root);
    if (st.state === 'ready' || st.state === 'error') return st;
    await new Promise((r) => setTimeout(r, 300));
  }
  return getExternalTailcatStatus(p.root);
}

export async function stopExternalTailcat({ dir = defaultTailcatDir(), disable = false } = {}) {
  const p = tailcatPaths(dir);
  if (disable && fs.existsSync(p.configFile)) {
    const cfg = readJsonOrNull(p.configFile) || {};
    cfg.enabled = false;
    writePrivateFile(p.configFile, `${JSON.stringify(cfg, null, 2)}\n`);
  }
  if (process.platform === 'darwin' && fs.existsSync(p.plistFile) && commandExists('launchctl')) {
    const uid = process.getuid?.();
    capture('launchctl', ['bootout', `gui/${uid}/${DEFAULT_TAILCAT_LABEL}`]);
  }
  if (process.platform === 'linux' && fs.existsSync(p.systemdFile) && commandExists('systemctl')) {
    capture('systemctl', ['--user', 'stop', 'rokbot-tailcat.service']);
  }
  const st = readJsonOrNull(p.statusFile) || {};
  const pids = new Set();
  if (fs.existsSync(p.pidFile)) {
    const parsed = Number.parseInt(fs.readFileSync(p.pidFile, 'utf8').trim(), 10);
    if (parsed > 0) pids.add(parsed);
  }
  if (Number(st.runnerPid) > 0) pids.add(Number(st.runnerPid));
  if (Number(st.pid) > 0) pids.add(Number(st.pid));
  for (const pid of pids) {
    if (!isPidAlive(pid)) continue;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // ignore
    }
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && Array.from(pids).some(isPidAlive)) {
    await new Promise((r) => setTimeout(r, 150));
  }
  for (const pid of pids) {
    if (!isPidAlive(pid)) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
  fs.rmSync(p.pidFile, { force: true });
  const stoppedPayload = `${JSON.stringify(
    {
      ...st,
      pid: null,
      runnerPid: null,
      updatedAt: new Date().toISOString(),
      state: disable ? 'disabled' : 'stopped',
      listening: false,
    },
    null,
    2,
  )}\n`;
  if (fs.existsSync(p.stateDir)) writePrivateFile(p.statusFile, stoppedPayload);
  if (fs.existsSync(p.publicDir)) writePrivateFile(path.join(p.publicDir, 'status.json'), stoppedPayload);
  return getExternalTailcatStatus(p.root);
}

function validateTailcatPort(rawPort, label = 'tailcat 端口') {
  if (typeof rawPort === 'string') {
    const trimmed = rawPort.trim();
    if (!/^[1-9][0-9]{0,4}$/.test(trimmed)) {
      fail(`无效的 ${label}：${rawPort}（需为 1..65535 的整数）`, 2);
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      fail(`无效的 ${label}：${rawPort}（需为 1..65535 的整数）`, 2);
    }
    return parsed;
  }
  if (typeof rawPort !== 'number' || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    fail(`无效的 ${label}：${rawPort}（需为 1..65535 的整数）`, 2);
  }
  return rawPort;
}

function validateTailcatTarget(rawTarget) {
  if (typeof rawTarget !== 'string' || !rawTarget) {
    fail('无效的 target 地址（格式 host:port）', 2);
  }
  if (/[\x00-\x1f\x7f"'\s%]/.test(rawTarget)) {
    fail('无效的 target 地址：不允许控制字符、引号、空白或 "%"', 2);
  }
  let host = '';
  let portStr = '';
  const v6Match = /^\[([0-9A-Fa-f:]+)\]:([1-9][0-9]{0,4})$/.exec(rawTarget);
  if (v6Match) {
    host = v6Match[1];
    portStr = v6Match[2];
    if (net.isIP(host) !== 6) {
      fail(`无效的 target IPv6 地址：${rawTarget}`, 2);
    }
  } else {
    const m = /^([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?):([1-9][0-9]{0,4})$/.exec(rawTarget);
    if (!m) {
      fail(`无效的 target 地址：${rawTarget}（格式 host:port，端口 1..65535）`, 2);
    }
    host = m[1];
    portStr = m[2];
    if (host.includes('..')) {
      fail(`无效的 target 主机名：${rawTarget}`, 2);
    }
  }
  validateTailcatPort(portStr, 'target 端口');
  return rawTarget;
}

function validateTailcatRelayAndDerp(relay, derpMapURL) {
  if (relay !== undefined && derpMapURL !== undefined && relay && derpMapURL) {
    fail('relay 与 derpMapURL 只能二选一', 2);
  }
  if (derpMapURL) {
    if (typeof derpMapURL !== 'string' || /[\x00-\x1f\x7f\s]/.test(derpMapURL)) {
      fail('derpMapURL 必须是无凭证的 HTTPS 地址', 2);
    }
    let u;
    try {
      u = new URL(derpMapURL);
    } catch {
      fail('derpMapURL 必须是无凭证的 HTTPS 地址', 2);
    }
    if (u.protocol !== 'https:' || u.username || u.password || u.hash) {
      fail('derpMapURL 必须是无凭证的 HTTPS 地址', 2);
    }
  }
  if (relay && (typeof relay !== 'string' || !/^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(relay))) {
    fail('无效的 relay 地址（格式 host[:port]）', 2);
  }
}

export async function updateExternalTailcatConfig({ dir = defaultTailcatDir(), relay, derpMapURL, target, port } = {}) {
  const p = tailcatPaths(dir);
  ensurePrivateDir(p.stateDir);
  const cfg = readJsonOrNull(p.configFile) || { version: 1, enabled: true, target: DEFAULT_TAILCAT_TARGET, port: DEFAULT_TAILCAT_PORT, relay: '', derpMapURL: '', identity: null };
  validateTailcatRelayAndDerp(relay, derpMapURL);
  const validatedTarget = target !== undefined ? validateTailcatTarget(target) : undefined;
  const validatedPort = port !== undefined ? validateTailcatPort(port) : undefined;
  const prevRelay = typeof cfg.relay === 'string' ? cfg.relay : '';
  const prevDerp = typeof cfg.derpMapURL === 'string' ? cfg.derpMapURL : '';
  if (relay !== undefined) cfg.relay = relay;
  if (derpMapURL !== undefined) cfg.derpMapURL = derpMapURL;
  if ((cfg.relay !== prevRelay || cfg.derpMapURL !== prevDerp) && cfg.identity?.Public && typeof cfg.identity.Public === 'object') {
    delete cfg.identity.Public.Region;
    delete cfg.identity.Public.RegionID;
  }
  if (validatedTarget !== undefined) cfg.target = validatedTarget;
  if (validatedPort !== undefined) cfg.port = validatedPort;
  writePrivateFile(p.configFile, `${JSON.stringify(cfg, null, 2)}\n`);
  return cfg;
}

export async function rotateExternalTailcatIdentity({ dir = defaultTailcatDir(), restart = true } = {}) {
  const p = tailcatPaths(dir);
  const cfg = readJsonOrNull(p.configFile) || { version: 1, enabled: true, target: DEFAULT_TAILCAT_TARGET, port: DEFAULT_TAILCAT_PORT, relay: '', derpMapURL: '' };
  cfg.identity = null;
  writePrivateFile(p.configFile, `${JSON.stringify(cfg, null, 2)}\n`);
  fs.rmSync(p.linkFile, { force: true });
  fs.rmSync(path.join(p.publicDir, 'link'), { force: true });
  if (restart) {
    await stopExternalTailcat({ dir: p.root });
    return await startExternalTailcat({ dir: p.root });
  }
  return getExternalTailcatStatus(p.root);
}

export async function cutoverFromDockerContainer({
  container = 'rokbot-host-native',
  dir = defaultTailcatDir(),
  hostClient,
  binaryPath,
} = {}) {
  if (!commandExists('docker')) fail('未检测到 docker CLI');
  const p = tailcatPaths(dir);
  installExternalTailcat({ dir: p.root, binaryPath });
  const cp = capture('docker', ['exec', container, 'cat', '/data/tailcat.json']);
  if (cp.status !== 0 || !cp.stdout.trim()) {
    fail(`无法从容器 ${container} 读取 /data/tailcat.json：${cp.stderr || '文件不存在'}`);
  }
  const containerCfg = safeJsonParse(cp.stdout, null);
  if (!containerCfg) fail('容器内 tailcat.json 格式无效');
  writePrivateFile(path.join(p.stateDir, `container-tailcat.json.bak-${Date.now()}`), cp.stdout);
  const localCfg = readJsonOrNull(p.configFile) || {};
  writePrivateFile(
    p.configFile,
    `${JSON.stringify({ ...localCfg, ...containerCfg, enabled: true, target: localCfg.target || DEFAULT_TAILCAT_TARGET, port: localCfg.port || DEFAULT_TAILCAT_PORT }, null, 2)}\n`,
  );
  if (hostClient) {
    await hostClient.saveNetwork({ enabled: false }).catch(() => {});
  }
  const st = await startExternalTailcat({ dir: p.root, binaryPath });
  if (st.state !== 'ready') {
    if (hostClient) {
      await hostClient.saveNetwork({ enabled: true }).catch(() => {});
    }
    fail(`外部 Tailcat 切换失败（state=${st.state}, error=${st.error || 'timeout'}），已尝试恢复容器模式`);
  }
  return st;
}

export function uninstallExternalTailcat({ dir = defaultTailcatDir(), keepIdentity = true } = {}) {
  const p = tailcatPaths(dir);
  if (process.platform === 'darwin' && fs.existsSync(p.plistFile)) {
    const uid = process.getuid?.();
    capture('launchctl', ['bootout', `gui/${uid}/${DEFAULT_TAILCAT_LABEL}`]);
    fs.rmSync(p.plistFile, { force: true });
  }
  if (process.platform === 'linux' && fs.existsSync(p.systemdFile)) {
    capture('systemctl', ['--user', 'disable', '--now', 'rokbot-tailcat.service']);
    fs.rmSync(p.systemdFile, { force: true });
  }
  if (!keepIdentity) {
    fs.rmSync(p.root, { recursive: true, force: true });
  }
  return { ok: true, keepIdentity, dir: p.root };
}

export { probeStunNat, probeTailcatLink };
