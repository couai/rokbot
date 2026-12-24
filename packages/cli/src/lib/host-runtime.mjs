import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { DEFAULT_NATIVE_PORT, DEFAULT_UPDATES_URL, localOriginFromEnv, readInstanceEnv } from './state.mjs';
import { capture, ensurePrivateDir, fail, writePrivateFile } from './util.mjs';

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

export function findNativeHostEntry(home, state = {}, env = process.env) {
  const candidates = [];
  if (env.ROKBOT_HOST_BIN?.trim()) candidates.push({ entry: path.resolve(env.ROKBOT_HOST_BIN.trim()), source: 'env:ROKBOT_HOST_BIN' });
  if (state?.hostEntry) candidates.push({ entry: path.resolve(state.hostEntry), source: 'state' });
  candidates.push(
    { entry: path.join(home, 'data', 'host-dist-active', 'dist', 'cli.standalone.mjs'), source: 'self-updated' },
    { entry: path.join(home, 'host', 'dist', 'cli.standalone.mjs'), source: 'instance' },
    { entry: path.join(home, 'host', 'cli.standalone.mjs'), source: 'instance' },
    { entry: path.resolve(process.cwd(), 'packages', 'host', 'dist', 'cli.standalone.mjs'), source: 'cwd' },
  );
  for (const c of candidates) {
    if (c.entry && fs.existsSync(c.entry)) return c;
  }
  return null;
}

function parseOctal(buf) {
  const str = buf.toString('ascii').replace(/\0.*$/, '').trim();
  return str ? Number.parseInt(str, 8) || 0 : 0;
}

function extractTarGzSafe(tarGzBuf, destDir) {
  const tar = zlib.gunzipSync(tarGzBuf, { maxOutputLength: 256 * 1024 * 1024 });
  fs.mkdirSync(destDir, { recursive: true });
  const root = path.resolve(destDir);
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const hdr = tar.subarray(offset, offset + 512);
    offset += 512;
    if (hdr.every((b) => b === 0)) break;
    const name = hdr.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = hdr.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const size = parseOctal(hdr.subarray(124, 136));
    const typeFlag = hdr[156] === 0 ? '0' : String.fromCharCode(hdr[156]);
    const body = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    const rel = (prefix ? `${prefix}/${name}` : name).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel || rel === '.' || rel.startsWith('/') || rel.split('/').includes('..')) continue;
    const full = path.resolve(root, rel);
    if (!full.startsWith(root + path.sep)) continue;
    if (typeFlag === '5') {
      fs.mkdirSync(full, { recursive: true });
    } else if (typeFlag === '0') {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
  }
}

export async function downloadHostBundle(home, { updatesUrl = DEFAULT_UPDATES_URL, onProgress } = {}) {
  const base = updatesUrl.replace(/\/+$/, '');
  onProgress?.(`读取清单 ${base}/host.json ...`);
  const mfRes = await fetch(`${base}/host.json`, { signal: AbortSignal.timeout(15_000) });
  if (!mfRes.ok) fail(`无法获取 Host 清单（HTTP ${mfRes.status}）：${base}/host.json`);
  const manifest = await mfRes.json();
  const version = String(manifest.version || manifest.versionName || '').trim();
  const downloadUrl = String(manifest.downloadUrl || manifest.url || '').trim();
  const expectedSha = String(manifest.sha256 || '').trim().toLowerCase();
  if (!version || !downloadUrl) fail('Host 清单缺少 version 或 downloadUrl');

  onProgress?.(`下载 RokBot Host v${version} ...`);
  const tarRes = await fetch(downloadUrl, { signal: AbortSignal.timeout(120_000) });
  if (!tarRes.ok) fail(`下载 Host 安装包失败（HTTP ${tarRes.status}）`);
  const buf = Buffer.from(await tarRes.arrayBuffer());
  const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
  if (/^[a-f0-9]{64}$/.test(expectedSha) && actualSha !== expectedSha) {
    fail(`Host 安装包 SHA-256 校验失败（期望 ${expectedSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）`);
  }

  const hostDir = path.join(home, 'host');
  const tmpDir = path.join(home, `.host-dl-${Date.now()}`);
  try {
    extractTarGzSafe(buf, tmpDir);
    fs.rmSync(hostDir, { recursive: true, force: true });
    fs.mkdirSync(hostDir, { recursive: true });
    const srcRoot = fs.existsSync(path.join(tmpDir, 'dist', 'cli.standalone.mjs'))
      ? tmpDir
      : fs
          .readdirSync(tmpDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => path.join(tmpDir, d.name))
          .find((p) => fs.existsSync(path.join(p, 'dist', 'cli.standalone.mjs')));
    if (!srcRoot) fail('下载的安装包中缺少 dist/cli.standalone.mjs');
    fs.cpSync(srcRoot, hostDir, { recursive: true });
    writePrivateFile(
      path.join(hostDir, '.rokbot-installed.json'),
      JSON.stringify({ version, sha256: actualSha, downloadUrl, installedAt: new Date().toISOString() }, null, 2),
    );
    const entry = path.join(hostDir, 'dist', 'cli.standalone.mjs');
    return { version, entry, sha256: actualSha, size: buf.length };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function waitForHealth(origin, { timeoutMs = 25_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) {
        const body = await res.json().catch(() => ({}));
        if (body?.ok) return body;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

export async function startNativeHost(home, state = {}, { wait = true } = {}) {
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

  const dataDir = env.ROKBOT_DATA_DIR ? path.resolve(home, env.ROKBOT_DATA_DIR) : path.join(home, 'data');
  const logsDir = ensurePrivateDir(path.join(home, 'logs'));
  ensurePrivateDir(dataDir);
  const logPath = path.join(logsDir, 'host.log');
  const logFd = fs.openSync(logPath, 'a', 0o600);

  const host = (env.ROKBOT_LISTEN_ADDRESS || env.HOST || '127.0.0.1').replace(/^\[|\]$/g, '');
  const port = String(env.ROKBOT_PUBLIC_PORT || env.PORT || state?.port || DEFAULT_NATIVE_PORT);
  const boxMode = env.ROKBOT_BOX_MODE || state?.boxMode || 'host';
  const webDist = path.join(path.dirname(found.entry), '..', 'web-dist');

  const args = [found.entry, '--host', host, '--port', port, '--data', dataDir, '--box-mode', boxMode];
  if (fs.existsSync(path.join(webDist, 'index.html'))) {
    args.push('--web-dist', webDist);
  }
  const child = spawn(process.execPath, args, {
    cwd: home,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: {
      ...process.env,
      ...env,
      ROKBOT_DATA_DIR: dataDir,
      ROKBOT_BOX_MODE: boxMode,
    },
  });
  fs.closeSync(logFd);
  if (!child.pid) fail('启动原生 Host 失败：未获得 PID');
  writePrivateFile(pidFile(home), `${child.pid}\n`);
  child.unref();

  const health = wait ? await waitForHealth(origin, { timeoutMs: 25_000 }) : null;
  if (wait && !health) {
    fail(`原生 Host 启动超时（${origin}）。请查看日志：${logPath}`);
  }
  return { alreadyRunning: false, pid: child.pid, entry: found.entry, origin, logPath, health };
}

export async function stopNativeHost(home, { timeoutMs = 10_000 } = {}) {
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
  fs.rmSync(pidFile(home), { force: true });
  return { stopped: !isPidAlive(pid), pid };
}

export function runNativeHostSubcommand(home, state = {}, subArgs = [], { input, timeout = 60_000 } = {}) {
  const found = findNativeHostEntry(home, state);
  if (!found) fail('找不到原生 Host 入口，请设置 ROKBOT_HOST_BIN 或先运行 `rokbot init --download-host`。');
  return capture(process.execPath, [found.entry, ...subArgs], { input, timeout });
}

export async function tailFile(filePath, { tail = 100, follow = false, signal } = {}) {
  if (!fs.existsSync(filePath)) fail(`找不到日志文件：${filePath}`);
  const text = await fsp.readFile(filePath, 'utf8');
  let offset = Buffer.byteLength(text, 'utf8');
  const lines = text.split('\n');
  if (lines.length && lines.at(-1) === '') lines.pop();
  const slice = tail === 'all' ? lines : lines.slice(-Math.max(1, Number(tail) || 100));
  if (slice.length) process.stdout.write(`${slice.join('\n')}\n`);
  if (!follow) return;

  await new Promise((resolve) => {
    let closed = false;
    const stop = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      process.off('SIGINT', stop);
      resolve();
    };
    process.once('SIGINT', stop);
    if (signal) {
      if (signal.aborted) return stop();
      signal.addEventListener('abort', stop, { once: true });
    }
    const timer = setInterval(async () => {
      if (closed) return;
      try {
        const size = fs.statSync(filePath).size;
        if (size < offset) offset = 0;
        if (size > offset) {
          const fh = await fsp.open(filePath, 'r');
          try {
            const buf = Buffer.alloc(size - offset);
            const { bytesRead } = await fh.read(buf, 0, buf.length, offset);
            offset += bytesRead;
            if (bytesRead > 0) process.stdout.write(buf.subarray(0, bytesRead));
          } finally {
            await fh.close();
          }
        }
      } catch {
        // ignore rotation race
      }
    }, 400);
  });
}

export function dockerComposeUp(home, { build = false } = {}) {
  const args = ['compose', 'up', '-d', ...(build ? ['--build'] : [])];
  return capture('docker', args, { cwd: home, timeout: 10 * 60_000 });
}

export function dockerComposeDown(home, { remove = false } = {}) {
  const args = remove ? ['compose', 'down'] : ['compose', 'stop'];
  return capture('docker', args, { cwd: home, timeout: 120_000 });
}
