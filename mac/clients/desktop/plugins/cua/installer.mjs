import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const CUA_INSTALL_URLS = Object.freeze({
  unix: 'https://cua.ai/driver/install.sh',
  win32: 'https://cua.ai/driver/install.ps1',
});

export const MACOS_PERMISSION_URLS = Object.freeze({
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  screenRecording: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
});

const MAX_INSTALLER_SCRIPT_BYTES = 2 * 1024 * 1024;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000;
const DEFAULT_INSTALL_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_TAIL_CHARS = 4096;

function stopInstallTree(child, platform) {
  if (!child?.pid) return;
  if (platform !== 'win32') {
    // Send SIGTERM first so installer traps can release `.install.lock.d`.
    try { process.kill(-child.pid, 'SIGTERM'); } catch {
      try { child.kill('SIGTERM'); } catch {}
    }
    const forceTimer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
    }, 2000);
    forceTimer.unref?.();
    return;
  }
  spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], {
    stdio: 'ignore',
    windowsHide: true,
  }).on('error', () => {
    try { child.kill(); } catch {}
  });
}

/** Remove an orphaned `.install.lock.d` left behind if an earlier installer was force-killed. */
export async function clearStaleCuaInstallLock({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  if (platform === 'win32') return false;
  const cuaHome = (typeof env?.CUA_DRIVER_RS_HOME === 'string' && env.CUA_DRIVER_RS_HOME.trim())
    || (home ? path.join(home, '.cua-driver') : '');
  if (!cuaHome) return false;
  const lockDir = path.join(cuaHome, 'packages', '.install.lock.d');
  const infoPath = path.join(lockDir, 'info');
  let info;
  try {
    info = await readFile(infoPath, 'utf8');
  } catch {
    return false;
  }
  const match = /^pid=(\d+)$/m.exec(info);
  if (!match) return false;
  const holderPid = Number(match[1]);
  if (!Number.isSafeInteger(holderPid) || holderPid <= 0) return false;
  try {
    process.kill(holderPid, 0);
    return false; // Live holder: do not touch its lock.
  } catch (error) {
    if (error?.code !== 'ESRCH') return false;
  }
  await rm(lockDir, { recursive: true, force: true }).catch(() => {});
  return true;
}

function lastNonEmptyLine(text) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  return lines.at(-1) || '';
}

/**
 * Download and execute the official Cua Driver installer script without using a shell wrapper.
 */
export async function installCuaDriver({
  profile,
  platform = process.platform,
  env = process.env,
  fetchImpl = fetch,
  spawnImpl = spawn,
  onProgress = () => {},
  downloadTimeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  installTimeoutMs = DEFAULT_INSTALL_TIMEOUT_MS,
} = {}) {
  const url = platform === 'win32' ? CUA_INSTALL_URLS.win32 : CUA_INSTALL_URLS.unix;
  onProgress({ stage: 'downloading' });

  const response = await fetchImpl(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(downloadTimeoutMs),
  });
  if (!response?.ok) {
    throw new Error(`Failed to download Cua Driver installer: HTTP ${response?.status ?? 'unknown'}`);
  }
  if (response.url) {
    const resolved = new URL(response.url);
    if (resolved.protocol !== 'https:') {
      throw new Error(`Refusing non-HTTPS installer redirect: ${resolved.protocol}`);
    }
  }

  const script = await response.text();
  if (!script || !script.trim()) {
    throw new Error('Downloaded Cua Driver installer script is empty');
  }
  if (Buffer.byteLength(script, 'utf8') > MAX_INSTALLER_SCRIPT_BYTES) {
    throw new Error('Downloaded Cua Driver installer script exceeds size limit');
  }
  if (/^<!doctype\s+html|^<html\b/i.test(script.trimStart())) {
    throw new Error('Downloaded Cua Driver installer returned HTML instead of a script');
  }

  const tempDir = path.join(profile || os.tmpdir(), 'tmp');
  await mkdir(tempDir, { recursive: true, mode: 0o700 });
  const ext = platform === 'win32' ? '.ps1' : '.sh';
  const scriptPath = path.join(tempDir, `cua-install-${randomUUID()}${ext}`);
  await writeFile(scriptPath, script, { mode: platform === 'win32' ? 0o600 : 0o700 });

  try {
    onProgress({ stage: 'installing' });
    await clearStaleCuaInstallLock({ env, platform }).catch(() => {});
    const command = platform === 'win32' ? 'powershell.exe' : '/bin/bash';
    const args = platform === 'win32'
      ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-NoConnect']
      : [scriptPath, '--no-connect', '--no-test'];
    const childEnv = {
      ...env,
      ...(typeof env?.ROKBOT_CUA_DOWNLOAD_BASE_URL === 'string' && env.ROKBOT_CUA_DOWNLOAD_BASE_URL.trim()
        && !env.CUA_DRIVER_RS_DOWNLOAD_BASE_URL
        ? { CUA_DRIVER_RS_DOWNLOAD_BASE_URL: env.ROKBOT_CUA_DOWNLOAD_BASE_URL.trim() }
        : {}),
      ...(platform === 'win32'
        ? {}
        : { CUA_DRIVER_NO_CONNECT: '1', CUA_DRIVER_NO_TEST: '1', CUA_DRIVER_NO_MODIFY_PATH: '1' }),
    };

    const output = await new Promise((resolve, reject) => {
      let stdoutTail = '';
      let stderrTail = '';
      let settled = false;
      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(val);
      };

      const child = spawnImpl(command, args, {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        ...(platform === 'win32' ? { windowsHide: true } : { detached: true }),
      });

      const timer = setTimeout(() => {
        stopInstallTree(child, platform);
        finish(new Error('Cua Driver installer timed out'));
      }, installTimeoutMs);
      timer.unref?.();

      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on('data', chunk => {
        stdoutTail = (stdoutTail + String(chunk)).slice(-MAX_OUTPUT_TAIL_CHARS);
      });
      child.stderr?.setEncoding?.('utf8');
      child.stderr?.on('data', chunk => {
        stderrTail = (stderrTail + String(chunk)).slice(-MAX_OUTPUT_TAIL_CHARS);
      });

      child.once('error', error => {
        finish(new Error(`Unable to run Cua Driver installer: ${error.code ?? error.message}`));
      });
      child.once('exit', code => {
        const combined = [stdoutTail, stderrTail].filter(Boolean).join('\n').slice(-MAX_OUTPUT_TAIL_CHARS);
        if (code === 0) {
          finish(null, combined);
          return;
        }
        const detail = lastNonEmptyLine(stderrTail) || lastNonEmptyLine(stdoutTail);
        finish(new Error(detail
          ? `Cua Driver installer failed (exit ${code}): ${detail}`
          : `Cua Driver installer failed (exit ${code})`));
      });
    });

    return { ok: true, output };
  } finally {
    await rm(scriptPath, { force: true }).catch(() => {});
  }
}

/**
 * Probe whether macOS Accessibility / Screen Recording permissions are still missing for `cua-driver`.
 * Never throws; returns `false` on non-macOS platforms or if the CLI check is unavailable.
 */
export async function checkCuaPermissions({
  executable,
  platform = process.platform,
  execFileImpl = execFile,
} = {}) {
  if (platform !== 'darwin' || !executable) return false;
  return new Promise(resolve => {
    execFileImpl(executable, ['permissions', 'status'], { encoding: 'utf8', timeout: 2500 }, (error, stdout, stderr) => {
      if (error && !stdout && !stderr) {
        resolve(false);
        return;
      }
      const text = `${stdout ?? ''}\n${stderr ?? ''}`;
      resolve(/(?:❌|\b(off|denied|not granted|missing)\b)/i.test(text));
    });
  });
}

/**
 * Open the macOS System Settings privacy pane for Accessibility or Screen Recording.
 */
export async function openDesktopPermissionSettings({
  target = 'accessibility',
  platform = process.platform,
  openExternal,
} = {}) {
  if (platform !== 'darwin') {
    return { ok: false, unsupported: true };
  }
  const url = MACOS_PERMISSION_URLS[target] ?? MACOS_PERMISSION_URLS.accessibility;
  if (typeof openExternal !== 'function') {
    throw new Error('openExternal handler is required');
  }
  await openExternal(url);
  return { ok: true, url };
}
