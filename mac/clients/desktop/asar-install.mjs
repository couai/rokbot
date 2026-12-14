import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { rawFsPromises } from '../shared/delta.mjs';
import {
  buildDarwinSwapScript,
  MAC_INSTALL_ERROR_FILENAME,
  resolveDarwinAppBundle,
  stripQuarantineAttr,
} from './mac-install.mjs';
const { access, copyFile, lstat, mkdir, readFile, readlink, realpath, rm, stat, writeFile } = rawFsPromises;

const execFileAsync = promisify(execFile);
const WIN_INTEGRITY_RE = /\[\{"file":"resources\\\\app\.asar","alg":"SHA256","value":"([0-9a-f]{64})"\}\]/g;
const MAX_SYMLINK_HOPS = 40;
export const WINDOWS_INSTALLER_RECEIPTS = ['.rokbot-installation.json', '.grokbot-installation.json'];

function addCandidateDir(candidates, dir, isWin32) {
  if (typeof dir !== 'string' || !dir.trim()) return;
  const key = isWin32 ? dir.toLowerCase() : dir;
  if (!candidates.has(key)) {
    candidates.set(key, dir);
  }
}

async function resolveInitialRoot(rootStr, isWin32) {
  if (!rootStr) {
    try {
      return { cur: await realpath(process.cwd()), state: 'dir', failedClosed: false };
    } catch (err) {
      if (err?.code !== 'ENOENT') return { cur: '', state: 'dir', failedClosed: true };
      return { cur: path.resolve(process.cwd()), state: 'missing', failedClosed: false };
    }
  }
  if (!isWin32) {
    return { cur: '/', state: 'dir', failedClosed: false };
  }
  if (rootStr.startsWith('\\\\?\\') || rootStr.startsWith('\\\\.\\')) {
    const normalizedRoot = /[\\/]$/.test(rootStr) ? rootStr : `${rootStr}\\`;
    return { cur: normalizedRoot, state: 'dir', failedClosed: false };
  }
  const resolvedRoot = path.resolve(rootStr);
  try {
    return { cur: await realpath(resolvedRoot), state: 'dir', failedClosed: false };
  } catch (err) {
    if (err?.code !== 'ENOENT') return { cur: '', state: 'dir', failedClosed: true };
    return { cur: resolvedRoot, state: 'missing', failedClosed: false };
  }
}

function resolveSymlinkRoot(targetRoot, cur, isWin32) {
  if (!isWin32) return '/';
  if (targetRoot.startsWith('\\\\?\\') || targetRoot.startsWith('\\\\.\\')) {
    return /[\\/]$/.test(targetRoot) ? targetRoot : `${targetRoot}\\`;
  }
  if (targetRoot === '\\' || targetRoot === '/') {
    const curRoot = path.parse(cur).root;
    return curRoot || path.resolve(targetRoot);
  }
  return path.resolve(targetRoot);
}

async function collectPathCandidates(rawPath, candidates) {
  const isWin32 = process.platform === 'win32';
  const sepRe = isWin32 ? /[\\/]+/ : /\/+/;
  const trailingSepRe = isWin32 ? /[\\/]$/ : /\/$/;
  const trimmed = rawPath.trim();

  try {
    await lstat(trimmed);
  } catch (err) {
    if (err?.code !== 'ENOENT') return true;
  }

  const parsed = path.parse(trimmed);
  const rest = trimmed.slice(parsed.root.length);
  const origTrailingSep = rest.length > 0 && trailingSepRe.test(rest);
  const initialSegments = rest.split(sepRe).filter(Boolean);

  const rootInit = await resolveInitialRoot(parsed.root, isWin32);
  if (rootInit.failedClosed) return true;

  let cur = rootInit.cur;
  let curState = rootInit.state;
  let symlinkHops = 0;

  // Stack holds segments in reverse order so pop() yields the next segment left-to-right.
  const stack = [];
  if (origTrailingSep) stack.push('.');
  for (let i = initialSegments.length - 1; i >= 0; i -= 1) {
    stack.push(initialSegments[i]);
  }

  while (stack.length > 0) {
    const seg = stack.pop();
    if (curState === 'file') {
      return true;
    }

    if (seg === '.') {
      continue;
    }

    if (seg === '..') {
      addCandidateDir(candidates, cur, isWin32);
      cur = path.dirname(cur);
      addCandidateDir(candidates, cur, isWin32);
      continue;
    }

    if (curState === 'missing') {
      cur = path.join(cur, seg);
      continue;
    }

    const nextLex = path.join(cur, seg);
    let st;
    try {
      st = await lstat(nextLex);
    } catch (err) {
      if (err?.code !== 'ENOENT') return true;
      addCandidateDir(candidates, cur, isWin32);
      cur = nextLex;
      curState = 'missing';
      continue;
    }

    if (st.isSymbolicLink()) {
      addCandidateDir(candidates, cur, isWin32);
      symlinkHops += 1;
      if (symlinkHops > MAX_SYMLINK_HOPS) return true;

      let target;
      try {
        target = await readlink(nextLex);
      } catch {
        return true;
      }

      if (isWin32) {
        if (target.startsWith('\\??\\UNC\\')) {
          target = `\\\\${target.slice(8)}`;
        } else if (target.startsWith('\\??\\')) {
          target = target.slice(4);
        }
      }

      const targetParsed = path.parse(target);
      const targetRest = target.slice(targetParsed.root.length);
      const targetTrailingSep = targetRest.length > 0 && trailingSepRe.test(targetRest);
      const targetSegments = targetRest.split(sepRe).filter(Boolean);

      if (targetParsed.root) {
        cur = resolveSymlinkRoot(targetParsed.root, cur, isWin32);
        curState = 'dir';
      }

      if (targetTrailingSep) stack.push('.');
      for (let i = targetSegments.length - 1; i >= 0; i -= 1) {
        stack.push(targetSegments[i]);
      }
      continue;
    }

    cur = nextLex;
    curState = st.isDirectory() ? 'dir' : 'file';
  }

  if (curState === 'dir') {
    addCandidateDir(candidates, cur, isWin32);
  }
  addCandidateDir(candidates, path.dirname(cur), isWin32);
  addCandidateDir(candidates, path.dirname(path.resolve(trimmed)), isWin32);

  return false;
}

export async function isWindowsInstallerManaged(opts = {}) {
  if (!opts || typeof opts !== 'object') return false;
  const { resourcesDir, execPath } = opts;
  const candidates = new Map();

  for (const raw of [execPath, resourcesDir]) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const failedClosed = await collectPathCandidates(raw, candidates);
    if (failedClosed) return true;
  }

  for (const dir of candidates.values()) {
    for (const receipt of WINDOWS_INSTALLER_RECEIPTS) {
      try {
        await lstat(path.join(dir, receipt));
        return true;
      } catch (err) {
        if (err?.code !== 'ENOENT') return true;
      }
    }
  }

  return false;
}

export function replaceWindowsAsarIntegrityHex(buffer, expected, replacement) {
  if (!/^[0-9a-f]{64}$/.test(expected) || !/^[0-9a-f]{64}$/.test(replacement)) {
    throw new Error('Invalid ASAR header hash format');
  }
  const text = buffer.toString('latin1');
  const matches = [...text.matchAll(WIN_INTEGRITY_RE)];
  if (matches.length !== 1) throw new Error('Embedded Windows ASAR integrity record not found');
  if (matches[0][1] !== expected) throw new Error('Embedded Windows ASAR integrity mismatch');
  const out = Buffer.from(buffer);
  const at = matches[0].index + matches[0][0].indexOf(expected);
  out.write(replacement, at, 64, 'latin1');
  return out;
}

export async function canApplyAsarUpdate(opts = {}) {
  if (!opts || typeof opts !== 'object') return false;
  const { resourcesDir, execPath, platform = process.platform } = opts;
  if (typeof resourcesDir !== 'string' || !resourcesDir.trim() || typeof execPath !== 'string' || !execPath.trim()) {
    return false;
  }
  const trimmedResourcesDir = resourcesDir.trim();
  const trimmedExecPath = execPath.trim();

  try {
    await access(trimmedResourcesDir, constants.W_OK);
    if (!(await stat(trimmedResourcesDir)).isDirectory()) return false;
  } catch {
    return false;
  }

  if (platform === 'win32') {
    if (await isWindowsInstallerManaged({ resourcesDir: trimmedResourcesDir, execPath: trimmedExecPath })) {
      return false;
    }
    try {
      const realExecPath = await realpath(trimmedExecPath);
      if (!(await stat(realExecPath)).isFile()) return false;
      await access(path.dirname(realExecPath), constants.W_OK);
      const exe = await readFile(realExecPath);
      const matches = [...exe.toString('latin1').matchAll(WIN_INTEGRITY_RE)];
      return matches.length === 1;
    } catch {
      return false;
    }
  }

  if (platform === 'darwin') {
    const resolved = await resolveDarwinAppBundle({ resourcesDir: trimmedResourcesDir, execPath: trimmedExecPath });
    if (!resolved.ok) return false;
    try {
      await access('/usr/bin/codesign', constants.X_OK);
      await access('/usr/bin/plutil', constants.X_OK);
      const { stderr } = await execFileAsync('/usr/bin/codesign', ['-dv', resolved.appBundle], { encoding: 'utf8' });
      return /^Signature=adhoc$/m.test(stderr);
    } catch {
      return false;
    }
  }

  if (platform === 'linux') {
    try {
      const realResourcesDir = await realpath(trimmedResourcesDir);
      const realExecPath = await realpath(trimmedExecPath);
      if (!(await stat(realExecPath)).isFile()) return false;
      const appAsar = path.join(realResourcesDir, 'app.asar');
      if (!(await stat(appAsar)).isFile()) return false;
      await access(realResourcesDir, constants.W_OK);
      await access(appAsar, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

export function buildMacAsarStageRoot(parentDir, pid) {
  return path.join(parentDir, `.rokbot-asar-update-${pid}-${Date.now()}-${randomBytes(4).toString('hex')}`);
}

export async function applyAsarUpdateAndRestart(opts = {}) {
  if (!opts || typeof opts !== 'object') {
    throw new Error('Invalid ASAR update options');
  }
  const {
    asarFile,
    headerSha256,
    baseHeaderSha256,
    version,
    resourcesDir,
    execPath,
    beforeQuit = null,
    quitApp,
    errorFile = '',
    launchApp = true,
    waitForPidExit = true,
    pid = process.pid,
    platform = process.platform,
  } = opts;
  if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') {
    throw new Error(`ASAR incremental swap is unsupported on ${platform}`);
  }
  if (typeof asarFile !== 'string' || !asarFile.trim()) {
    throw new Error('Missing asarFile for ASAR update');
  }
  const trimmedAsarFile = asarFile.trim();

  let trimmedResourcesDir = '';
  let trimmedExecPath = '';
  if (platform === 'win32') {
    if (typeof resourcesDir !== 'string' || !resourcesDir.trim() || typeof execPath !== 'string' || !execPath.trim()) {
      throw new Error('Missing resourcesDir or execPath for Windows ASAR update');
    }
    trimmedResourcesDir = resourcesDir.trim();
    trimmedExecPath = execPath.trim();
    if (await isWindowsInstallerManaged({ resourcesDir: trimmedResourcesDir, execPath: trimmedExecPath })) {
      throw new Error('In-place ASAR update is disabled for Windows installer-managed installations');
    }
  } else {
    if (typeof resourcesDir !== 'string' || !resourcesDir.trim()) {
      throw new Error('Missing resourcesDir for ASAR update');
    }
    trimmedResourcesDir = resourcesDir.trim();
  }

  const asarInfo = await stat(trimmedAsarFile);
  if (!asarInfo.isFile()) {
    throw new Error('Missing asarFile for ASAR update');
  }

  let resolvedResourcesDir;
  let resolvedExecPath;
  if (platform === 'win32') {
    const resInfo = await stat(trimmedResourcesDir);
    if (!resInfo.isDirectory()) {
      throw new Error('Invalid resourcesDir for Windows ASAR update');
    }
    const exeInfo = await stat(trimmedExecPath);
    if (!exeInfo.isFile()) {
      throw new Error('Invalid execPath for Windows ASAR update');
    }
    resolvedResourcesDir = await realpath(trimmedResourcesDir);
    resolvedExecPath = await realpath(trimmedExecPath);
  }

  if (platform === 'win32') {
    const stageRoot = path.join(path.dirname(trimmedAsarFile), `apply-${version}-${pid}`);
    await rm(stageRoot, { recursive: true, force: true });
    await mkdir(stageRoot, { recursive: true });
    try {
      const stagedExe = path.join(stageRoot, path.basename(resolvedExecPath));
      const stagedAsar = path.join(stageRoot, 'app.asar');
      const updatedExe = replaceWindowsAsarIntegrityHex(await readFile(resolvedExecPath), baseHeaderSha256, headerSha256);
      await writeFile(stagedExe, updatedExe);
      await copyFile(trimmedAsarFile, stagedAsar);

      const targetAsar = path.join(resolvedResourcesDir, 'app.asar');
      const safePid = Number.isFinite(Number(pid)) && Number(pid) > 0 ? Math.trunc(Number(pid)) : process.pid;
      const ps1FileName = `apply-asar-${safePid}.ps1`;
      const ps1ScriptPath = path.join(path.dirname(trimmedAsarFile), ps1FileName);
      const cmdScript = path.join(path.dirname(trimmedAsarFile), `apply-asar-${safePid}.cmd`);
      const backupAsar = path.join(stageRoot, 'backup-app.asar');
      const backupExe = path.join(stageRoot, 'backup-exe');
      const escPs = s => String(s).replace(/'/g, "''");
      const escCmd = s => String(s).replace(/"/g, '');
      const trimmedErrFile = typeof errorFile === 'string' ? errorFile.trim() : '';
      const escapedVersion = escPs(String(version ?? ''));

      const psLines = [
        "$ErrorActionPreference = 'Stop'",
        `$stageRoot = '${escPs(stageRoot)}'`,
        `$stagedAsar = '${escPs(stagedAsar)}'`,
        `$stagedExe = '${escPs(stagedExe)}'`,
        `$targetAsar = '${escPs(targetAsar)}'`,
        `$execPath = '${escPs(resolvedExecPath)}'`,
        `$backupAsar = '${escPs(backupAsar)}'`,
        `$backupExe = '${escPs(backupExe)}'`,
        `$errPath = '${escPs(trimmedErrFile)}'`,
        ...(waitForPidExit && safePid > 0
          ? [`try { Wait-Process -Id ${safePid} -Timeout 15 -ErrorAction SilentlyContinue } catch {}`]
          : []),
        ...(waitForPidExit
          ? [
              'try {',
              '  $deadline = [DateTime]::UtcNow.AddSeconds(10)',
              '  while ((Get-Process | Where-Object { $_.Path -and $_.Path.Equals($execPath, [StringComparison]::OrdinalIgnoreCase) }) -and ([DateTime]::UtcNow -lt $deadline)) {',
              '    Start-Sleep -Milliseconds 200',
              '  }',
              '} catch {}',
            ]
          : []),
        'try {',
        '  if (Test-Path -LiteralPath $targetAsar) { Copy-Item -LiteralPath $targetAsar -Destination $backupAsar -Force -ErrorAction SilentlyContinue }',
        '  if (Test-Path -LiteralPath $execPath) { Copy-Item -LiteralPath $execPath -Destination $backupExe -Force -ErrorAction SilentlyContinue }',
        '} catch {}',
        '$swapped = $false',
        "$lastErr = 'Failed to replace application files'",
        'for ($i = 0; $i -lt 20; $i++) {',
        '  try {',
        '    Copy-Item -LiteralPath $stagedAsar -Destination $targetAsar -Force -ErrorAction Stop',
        '    Copy-Item -LiteralPath $stagedExe -Destination $execPath -Force -ErrorAction Stop',
        '    $swapped = $true',
        '    break',
        '  } catch {',
        '    $lastErr = $_.Exception.Message',
        '    Start-Sleep -Milliseconds 300',
        '  }',
        '}',
        'if (-not $swapped) {',
        '  try {',
        '    if (Test-Path -LiteralPath $backupAsar) { Copy-Item -LiteralPath $backupAsar -Destination $targetAsar -Force -ErrorAction SilentlyContinue }',
        '    if (Test-Path -LiteralPath $backupExe) { Copy-Item -LiteralPath $backupExe -Destination $execPath -Force -ErrorAction SilentlyContinue }',
        '  } catch {}',
        '  if ($errPath) {',
        '    $errDir = Split-Path -Parent $errPath',
        '    if ($errDir) { New-Item -ItemType Directory -Force -Path $errDir | Out-Null }',
        `    $payload = (@{version='${escapedVersion}';code='asar_swap_failed';message=$lastErr;at=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()} | ConvertTo-Json -Compress)`,
        '    [System.IO.File]::WriteAllText($errPath, $payload, [System.Text.UTF8Encoding]::new($false))',
        '  }',
        '}',
        ...(launchApp !== false
          ? ['if (Test-Path -LiteralPath $execPath) { Start-Process -FilePath $execPath }']
          : []),
        'Remove-Item -LiteralPath $stageRoot -Recurse -Force -ErrorAction SilentlyContinue',
      ];
      await writeFile(ps1ScriptPath, `\uFEFF${psLines.join('\r\n')}\r\n`, 'utf8');

      const bat = [
        '@echo off',
        'setlocal',
        'set "PS=%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"',
        'if not exist "%PS%" set "PS=powershell.exe"',
        `"%PS%" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0${ps1FileName}"`,
        `del /f /q "%~dp0${ps1FileName}" >NUL 2>&1`,
        'del /f /q "%~f0" >NUL 2>&1',
      ].join('\r\n');
      await writeFile(cmdScript, bat, 'utf8');
      if (typeof beforeQuit === 'function') await beforeQuit();
      const cleanCmdScript = escCmd(cmdScript);
      const child = spawn('cmd.exe', ['/d', '/s', '/c', `""${cleanCmdScript}""`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
      child.unref();
      quitApp?.();
      return;
    } catch (err) {
      await rm(stageRoot, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  if (platform === 'darwin') {
    const resolved = await resolveDarwinAppBundle({ resourcesDir: trimmedResourcesDir, execPath });
    if (!resolved.ok) {
      throw Object.assign(new Error(resolved.message), { kind: resolved.code });
    }
    const { appBundle, parentDir, bundleName } = resolved;
    // Random suffix so two hand-overs in the same millisecond (or a retry racing a stuck one) never
    // share a stage dir; each failure path rm -rf's its own stageRoot. buildMacAsarStageRoot keeps
    // the scheme unit-testable without running codesign.
    const stageRoot = buildMacAsarStageRoot(parentDir, pid);
    const swapScript = path.join(stageRoot, 'apply-update.sh');
    try {
      await mkdir(stageRoot, { recursive: true });
      const stagedApp = path.join(stageRoot, bundleName);
      const entitlementsPath = path.join(stageRoot, 'entitlements.plist');
      execFileSync('/usr/bin/ditto', [appBundle, stagedApp], { stdio: 'ignore' });
      await copyFile(trimmedAsarFile, path.join(stagedApp, 'Contents/Resources/app.asar'));

      const infoPlistPath = path.join(stagedApp, 'Contents/Info.plist');
      const infoJson = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', infoPlistPath], { encoding: 'utf8' }));
      infoJson.ElectronAsarIntegrity = {
        ...(infoJson.ElectronAsarIntegrity ?? {}),
        'Resources/app.asar': { algorithm: 'SHA256', hash: headerSha256 },
      };
      await writeFile(infoPlistPath, JSON.stringify(infoJson), 'utf8');
      execFileSync('/usr/bin/plutil', ['-convert', 'xml1', infoPlistPath], { stdio: 'ignore' });

      const entitlementsXml = execFileSync('/usr/bin/codesign', ['-d', '--entitlements', ':-', appBundle], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      await writeFile(entitlementsPath, entitlementsXml, 'utf8');
      const signPageSize = process.arch === 'arm64' ? ['--pagesize', '16384'] : [];
      execFileSync('/usr/bin/codesign', [
        '--force', '--deep', '--sign', '-', '--options', 'runtime', '--timestamp=none',
        ...signPageSize, '--entitlements', entitlementsPath, stagedApp,
      ], { timeout: 120000, stdio: 'ignore' });
      await stripQuarantineAttr(stagedApp);
      execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', stagedApp], { timeout: 60000, stdio: 'ignore' });

      const backupApp = path.join(parentDir, `.${bundleName}.backup-${pid}`);
      const resolvedErrorFile = errorFile || path.join(path.dirname(trimmedAsarFile), MAC_INSTALL_ERROR_FILENAME);
      const sh = buildDarwinSwapScript({
        pid,
        appBundle,
        stagedApp,
        backupApp,
        stageRoot,
        errorFile: resolvedErrorFile,
        version,
        launchApp,
        waitForPidExit,
      });
      await writeFile(swapScript, sh, { mode: 0o755 });
    } catch (err) {
      await rm(stageRoot, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    if (typeof beforeQuit === 'function') await beforeQuit();
    const child = spawn('/bin/sh', [swapScript], { detached: true, stdio: 'ignore' });
    child.unref();
    quitApp?.();
    return;
  }

  if (platform === 'linux') {
    if (typeof execPath !== 'string' || !execPath.trim()) {
      throw new Error('Missing execPath for Linux ASAR update');
    }
    const stageRoot = path.join(path.dirname(trimmedAsarFile), `apply-${version}-${pid}`);
    await rm(stageRoot, { recursive: true, force: true });
    await mkdir(stageRoot, { recursive: true });
    const swapScript = path.join(stageRoot, 'apply-update.sh');
    try {
      const realResourcesDir = await realpath(trimmedResourcesDir);
      const realExecPath = await realpath(execPath.trim());
      const targetAsar = path.join(realResourcesDir, 'app.asar');
      const stagedAsar = path.join(stageRoot, 'app.asar');
      const backupAsar = path.join(realResourcesDir, `app.asar.backup-${pid}`);
      await copyFile(trimmedAsarFile, stagedAsar);
      const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
      const sh = [
        '#!/bin/sh',
        `PID=${pid}`,
        'while kill -0 "$PID" 2>/dev/null; do sleep 0.1; done',
        `TARGET=${q(targetAsar)}`,
        `STAGED=${q(stagedAsar)}`,
        `BACKUP=${q(backupAsar)}`,
        `EXEC=${q(realExecPath)}`,
        `ROOT=${q(stageRoot)}`,
        'rm -f "$BACKUP"',
        'if mv "$TARGET" "$BACKUP"; then',
        '  if mv "$STAGED" "$TARGET"; then',
        '    rm -f "$BACKUP"',
        '    rm -rf "$ROOT"',
        '    "$EXEC" >/dev/null 2>&1 &',
        '  else',
        '    mv "$BACKUP" "$TARGET" 2>/dev/null || true',
        '    rm -rf "$ROOT"',
        '  fi',
        'else',
        '  rm -rf "$ROOT"',
        'fi',
      ].join('\n');
      await writeFile(swapScript, sh, { mode: 0o755 });
    } catch (err) {
      await rm(stageRoot, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
    if (typeof beforeQuit === 'function') await beforeQuit();
    const child = spawn('/bin/sh', [swapScript], { detached: true, stdio: 'ignore' });
    child.unref();
    quitApp?.();
    return;
  }

  throw new Error(`ASAR incremental swap is unsupported on ${platform}`);
}
