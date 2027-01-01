import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } from 'electron';
import {
  assertAllowedSender,
  isAllowedSenderFrame,
  type SenderFrameLike,
  type SenderValidationOptions,
} from './ipc-security.js';
import { buildSetupWizardHtml } from './setup-wizard-html.js';
import type { SetupInitPayload, SetupInstallOptions } from '../preload/setup-preload.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_APP_GUID = '8b4e2f19-6c3a-4d7e-a915-2f0c8e7d4b31';
export const DEFAULT_APP_FOLDER_NAME = 'RokBot';
export const DEFAULT_APP_ID = 'com.cosfoc.rokbot.desktop';

export function detectSetupWizardMode(argv: string[]): 'install' | 'uninstall' | null {
  if (argv.includes('--rokbot-setup')) return 'install';
  if (argv.includes('--rokbot-uninstall')) return 'uninstall';
  return null;
}

export function parseCliFlag(argv: string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg.startsWith(prefix)) {
      return stripOuterQuotes(arg.slice(prefix.length));
    }
    if (arg === `--${name}` && i + 1 < argv.length) {
      return stripOuterQuotes(argv[i + 1] ?? '');
    }
  }
  return undefined;
}

function stripOuterQuotes(s: string): string {
  const trimmed = s.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Normalizes a chosen install directory:
 * - Preserves existing basename if it already matches `appFolderName` case-insensitively
 *   (e.g. `D:\software\rokbot` stays `D:\software\rokbot`, never `D:\software\rokbot\RokBot`).
 * - Otherwise appends `\RokBot` on Windows paths (or `/RokBot` on POSIX).
 */
export function normalizeInstallDir(selectedPath: string, appFolderName = DEFAULT_APP_FOLDER_NAME): string {
  const raw = stripOuterQuotes(selectedPath);
  if (!raw) return '';
  const isWinStyle = /^[A-Za-z]:[\\/]/.test(raw) || raw.includes('\\');
  const sep = isWinStyle ? '\\' : '/';
  let cleaned = isWinStyle ? raw.replace(/\//g, '\\') : raw;
  // Strip trailing separators except drive root ("D:\") or POSIX root ("/")
  while (cleaned.length > 3 && cleaned.endsWith(sep)) {
    cleaned = cleaned.slice(0, -1);
  }
  if (!isWinStyle && cleaned.length > 1 && cleaned.endsWith('/')) {
    cleaned = cleaned.replace(/\/+$/, '') || '/';
  }

  const isDriveRoot = isWinStyle && /^[A-Za-z]:\\?$/.test(cleaned);
  if (isDriveRoot) {
    const drive = cleaned.slice(0, 2);
    return `${drive}\\${appFolderName}`;
  }

  const lastSep = cleaned.lastIndexOf(sep);
  const baseName = lastSep >= 0 ? cleaned.slice(lastSep + 1) : cleaned;
  if (baseName.toLowerCase() === appFolderName.toLowerCase()) {
    return cleaned;
  }
  if (cleaned === '/') return `/${appFolderName}`;
  return `${cleaned}${sep}${appFolderName}`;
}

export function parseRegQueryValue(stdout: string, valueName: string): string | null {
  const escaped = valueName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\s*${escaped}\\s+REG_(?:EXPAND_)?SZ\\s+(.+?)\\s*$`, 'im');
  const match = re.exec(stdout);
  if (!match?.[1]) return null;
  const val = stripOuterQuotes(match[1]);
  return val || null;
}

export function extractDirFromExeCommand(rawCommand: string | null | undefined): string | null {
  if (!rawCommand) return null;
  const trimmed = rawCommand.trim();
  if (!trimmed) return null;
  const exeMatch = /([A-Za-z]:[\\/][^"'\r\n]*?RokBot\.exe)/i.exec(trimmed);
  if (!exeMatch?.[1]) return null;
  const fullExe = exeMatch[1].replace(/\//g, '\\');
  const lastSlash = fullExe.lastIndexOf('\\');
  if (lastSlash <= 2) return null;
  return fullExe.slice(0, lastSlash);
}

const CMD_METACHAR_RE = /["&|^%<>!\r\n\0]/;

export function isSafeRemovalDir(dirPath: string): boolean {
  if (typeof dirPath !== 'string' || CMD_METACHAR_RE.test(dirPath)) return false;
  const cleaned = stripOuterQuotes(dirPath).replace(/\//g, '\\').replace(/\\+$/, '');
  if (!cleaned || cleaned.length < 8 || CMD_METACHAR_RE.test(cleaned)) return false;
  if (/^[A-Za-z]:\\?$/.test(cleaned)) return false;
  const lower = cleaned.toLowerCase();
  const forbiddenExact = new Set([
    'c:\\windows',
    'c:\\program files',
    'c:\\program files (x86)',
    'c:\\users',
  ]);
  if (forbiddenExact.has(lower)) return false;
  if (/^[a-z]:\\users\\[^\\]+$/i.test(lower)) return false;
  if (/^[a-z]:\\users\\[^\\]+\\appdata(?:\\local(?:\\programs)?)?$/i.test(lower)) return false;
  if (/^[a-z]:\\users\\[^\\]+\\appdata\\roaming$/i.test(lower)) return false;
  const base = lower.slice(lower.lastIndexOf('\\') + 1);
  if (base.includes('rokbot')) return true;
  try {
    return fsSync.existsSync(path.join(dirPath, 'RokBot.exe'));
  } catch {
    return false;
  }
}

async function regQuery(keyPath: string, valueName: string): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await execFileAsync('reg.exe', ['query', keyPath, '/v', valueName], {
      windowsHide: true,
      timeout: 4000,
    });
    return parseRegQueryValue(stdout, valueName);
  } catch {
    return null;
  }
}

function isTempPath(candidate: string): boolean {
  const tmp = os.tmpdir().toLowerCase().replace(/\//g, '\\');
  const norm = candidate.toLowerCase().replace(/\//g, '\\');
  return norm.startsWith(tmp) || norm.includes('\\nsi') || norm.includes('\\appdata\\local\\temp\\');
}

function addCandidate(list: string[], raw: string | null | undefined): void {
  if (!raw) return;
  const clean = stripOuterQuotes(raw).replace(/\//g, '\\').replace(/\\+$/, '');
  if (!clean || clean.length < 4 || isTempPath(clean)) return;
  if (!list.some((existing) => existing.toLowerCase() === clean.toLowerCase())) {
    list.push(clean);
  }
}

function appendSetupLog(message: string): void {
  try {
    const logPath = path.join(os.tmpdir(), 'rokbot-setup.log');
    const line = `[${new Date().toISOString()}] ${message}\n`;
    fsSync.appendFileSync(logPath, line, 'utf8');
  } catch {
    // ignore logging failure
  }
}

interface UnpatchedFsPromises {
  readdir: typeof fs.readdir;
  stat: typeof fs.stat;
  mkdir: typeof fs.mkdir;
  copyFile: typeof fs.copyFile;
}

function getUnpatchedFs(): UnpatchedFsPromises {
  try {
    if (typeof require === 'function') {
      const orig = require('original-fs') as { promises?: Partial<UnpatchedFsPromises> };
      if (
        orig?.promises &&
        typeof orig.promises.readdir === 'function' &&
        typeof orig.promises.stat === 'function' &&
        typeof orig.promises.mkdir === 'function' &&
        typeof orig.promises.copyFile === 'function'
      ) {
        return orig.promises as UnpatchedFsPromises;
      }
    }
  } catch {
    // Fallback to node:fs/promises outside Electron (e.g., Vitest)
  }
  return {
    readdir: fs.readdir.bind(fs),
    stat: fs.stat.bind(fs),
    mkdir: fs.mkdir.bind(fs),
    copyFile: fs.copyFile.bind(fs),
  };
}

async function withNoAsar<T>(fn: () => Promise<T>): Promise<T> {
  const proc = process as NodeJS.Process & { noAsar?: boolean };
  const prev = proc.noAsar;
  proc.noAsar = true;
  try {
    return await fn();
  } finally {
    proc.noAsar = prev;
  }
}

function getDesktopDir(): string {
  try {
    return app.getPath('desktop');
  } catch {
    return path.join(os.homedir(), 'Desktop');
  }
}

function escapePsSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

function normalizeWinDirPrefix(dirPath: string): string {
  const cleaned = stripOuterQuotes(dirPath).replace(/\//g, '\\').replace(/\\+$/, '');
  return cleaned ? `${cleaned}\\` : '';
}

/**
 * Builds a PowerShell script that safely terminates other RokBot.exe and rokbot-tailcat.exe
 * processes WITHOUT killing the embedded Electron setup/uninstall wizard's own multi-process tree
 * (main, renderer, GPU, utility, crashpad helpers) or binaries launched from `stageDir`.
 */
export function buildSafeKillRokBotPsScript(opts: {
  selfPids: number[];
  stageDir?: string;
}): string {
  const pidList = Array.from(
    new Set(opts.selfPids.filter((pid) => Number.isInteger(pid) && pid > 0)),
  );
  const stagePrefix = opts.stageDir ? normalizeWinDirPrefix(opts.stageDir) : '';
  const stageCheck = stagePrefix
    ? `if ($p.ExecutablePath -and $p.ExecutablePath.StartsWith('${escapePsSingleQuoted(stagePrefix)}', [StringComparison]::OrdinalIgnoreCase)) { continue }`
    : '';
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    '$all = @(Get-CimInstance Win32_Process)',
    '$protected = New-Object "System.Collections.Generic.HashSet[int]"',
    `foreach ($id in @(${pidList.join(', ')})) { [void]$protected.Add([int]$id) }`,
    '$changed = $true',
    'while ($changed) {',
    '  $changed = $false',
    '  foreach ($p in $all) {',
    '    if ($protected.Contains([int]$p.ParentProcessId) -and -not $protected.Contains([int]$p.ProcessId)) {',
    '      [void]$protected.Add([int]$p.ProcessId)',
    '      $changed = $true',
    '    }',
    '  }',
    '}',
    '$killed = 0',
    'foreach ($p in $all) {',
    '  $n = [string]$p.Name',
    "  if ($n -ieq 'RokBot.exe' -or $n -ieq 'rokbot-tailcat.exe') {",
    '    if ($protected.Contains([int]$p.ProcessId)) { continue }',
    ...(stageCheck ? [`    ${stageCheck}`] : []),
    '    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue',
    '    $killed++',
    '  }',
    '}',
    'Write-Output "KILLED=$killed"',
  ].join('\n');
}

function collectSelfElectronPids(): number[] {
  const pids = new Set<number>([process.pid]);
  try {
    for (const metric of app.getAppMetrics()) {
      if (Number.isInteger(metric?.pid) && metric.pid > 0) {
        pids.add(metric.pid);
      }
    }
  } catch {
    // ignore if app metrics unavailable
  }
  return Array.from(pids);
}

/**
 * 9-source existing install detector for Windows (handles case-insensitive custom dirs
 * like `D:\software\rokbot`, older GUIDs, protocol keys, Run keys, and .lnk shortcuts).
 */
export async function detectExistingInstallDir(
  appGuid: string,
  defaultDir: string,
): Promise<{ dir: string; detectedExisting: boolean }> {
  if (process.platform !== 'win32') {
    return { dir: normalizeInstallDir(defaultDir), detectedExisting: false };
  }

  const unKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${appGuid}`;
  const [
    hkcuGuid,
    hklmGuid,
    hkcuUnLoc,
    hkcuUnIcon,
    hkcuUnStr,
    hklmUnLoc,
    protoRokbot,
    protoRokbotLocal,
    runKey,
    uninstallScanOut,
  ] = await Promise.all([
    regQuery(`HKCU\\Software\\${appGuid}`, 'InstallLocation'),
    regQuery(`HKLM\\Software\\${appGuid}`, 'InstallLocation'),
    regQuery(unKey, 'InstallLocation'),
    regQuery(unKey, 'DisplayIcon'),
    regQuery(unKey, 'UninstallString'),
    regQuery(`HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${appGuid}`, 'InstallLocation'),
    regQuery('HKCU\\Software\\Classes\\rokbot\\shell\\open\\command', ''),
    regQuery('HKCU\\Software\\Classes\\rokbot-local\\shell\\open\\command', ''),
    regQuery('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'RokBotDesktop'),
    execFileAsync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', '/s', '/f', 'RokBot', '/d'],
      { windowsHide: true, timeout: 5000 },
    )
      .then((res) => res.stdout)
      .catch(() => ''),
  ]);

  const candidates: string[] = [];

  // 1-4. Known GUID InstallLocation / DisplayIcon / UninstallString (HKCU + HKLM)
  addCandidate(candidates, hkcuGuid);
  addCandidate(candidates, hklmGuid);
  addCandidate(candidates, hkcuUnLoc);
  addCandidate(candidates, extractDirFromExeCommand(hkcuUnIcon));
  addCandidate(candidates, extractDirFromExeCommand(hkcuUnStr));
  addCandidate(candidates, hklmUnLoc);

  // 5-6. Protocol handlers (`rokbot://` & `rokbot-local://`)
  addCandidate(candidates, extractDirFromExeCommand(protoRokbot));
  addCandidate(candidates, extractDirFromExeCommand(protoRokbotLocal));

  // 7. Run auto-start key
  addCandidate(candidates, extractDirFromExeCommand(runKey));

  // 8. Scan HKCU Uninstall subkeys for any older RokBot install (even with a different GUID)
  if (uninstallScanOut) {
    const keyMatches =
      uninstallScanOut.match(/^HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\[^\r\n]+$/gim) ?? [];
    const scanned = await Promise.all(
      Array.from(new Set(keyMatches))
        .slice(0, 8)
        .map(async (fullKey) => {
          const shortKey = fullKey.replace(/^HKEY_CURRENT_USER\\/i, 'HKCU\\');
          const [loc, icon] = await Promise.all([
            regQuery(shortKey, 'InstallLocation'),
            regQuery(shortKey, 'DisplayIcon'),
          ]);
          return [loc, extractDirFromExeCommand(icon)] as const;
        }),
    );
    for (const [loc, iconDir] of scanned) {
      addCandidate(candidates, loc);
      addCandidate(candidates, iconDir);
    }
  }

  // 9. Desktop & Start Menu shortcuts via Electron shell.readShortcutLink
  const shortcutPaths = [
    path.join(getDesktopDir(), 'RokBot.lnk'),
    path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'RokBot.lnk'),
  ];
  for (const lnk of shortcutPaths) {
    try {
      if (fsSync.existsSync(lnk)) {
        const info = shell.readShortcutLink(lnk);
        if (info?.target) {
          addCandidate(candidates, extractDirFromExeCommand(info.target));
        }
      }
    } catch {
      // ignore
    }
  }

  // Prefer the first candidate that actually exists on disk; otherwise return the first valid candidate.
  for (const c of candidates) {
    try {
      if (fsSync.existsSync(path.join(c, 'RokBot.exe')) || fsSync.existsSync(c)) {
        return { dir: c, detectedExisting: true };
      }
    } catch {
      // continue
    }
  }
  if (candidates[0]) {
    return { dir: candidates[0], detectedExisting: true };
  }
  return { dir: normalizeInstallDir(defaultDir), detectedExisting: false };
}

async function regAdd(keyPath: string, valueName: string, data: string, type = 'REG_SZ'): Promise<void> {
  const args = ['add', keyPath];
  if (valueName === '') {
    args.push('/ve');
  } else {
    args.push('/v', valueName);
  }
  args.push('/t', type, '/d', data, '/f');
  await execFileAsync('reg.exe', args, { windowsHide: true, timeout: 4000 });
}

async function regDeleteValue(keyPath: string, valueName: string): Promise<void> {
  await execFileAsync('reg.exe', ['delete', keyPath, '/v', valueName, '/f'], {
    windowsHide: true,
    timeout: 4000,
  }).catch(() => {});
}

async function regDeleteKey(keyPath: string): Promise<void> {
  await execFileAsync('reg.exe', ['delete', keyPath, '/f'], {
    windowsHide: true,
    timeout: 4000,
  }).catch(() => {});
}

export async function collectFiles(
  rootDir: string,
): Promise<Array<{ rel: string; abs: string; size: number }>> {
  return withNoAsar(async () => {
    const rawFs = getUnpatchedFs();
    const results: Array<{ rel: string; abs: string; size: number }> = [];
    async function walk(dir: string) {
      const entries = await rawFs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(abs);
        } else if (entry.isFile()) {
          const st = await rawFs.stat(abs);
          results.push({ rel: path.relative(rootDir, abs), abs, size: st.size });
        }
      }
    }
    await walk(rootDir);
    return results;
  });
}

function isFileLockedError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

async function copyFileWithRetry(
  src: string,
  dst: string,
  onLockedRetry?: () => Promise<void>,
): Promise<void> {
  const rawFs = getUnpatchedFs();
  await rawFs.mkdir(path.dirname(dst), { recursive: true });
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    try {
      await rawFs.copyFile(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt === 2 && isFileLockedError(err) && onLockedRetry) {
        await onLockedRetry();
      }
      await new Promise((r) => setTimeout(r, 250 * attempt));
    }
  }
  throw lastErr;
}

async function killOtherRokBotProcesses(options?: { stageDir?: string }): Promise<void> {
  if (process.platform !== 'win32') return;
  const selfPids = collectSelfElectronPids();
  const script = buildSafeKillRokBotPsScript({
    selfPids,
    stageDir: options?.stageDir,
  });
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 8000 },
    );
    appendSetupLog(
      `killOtherRokBotProcesses(ps) selfPids=[${selfPids.join(',')}] stageDir=${options?.stageDir ?? ''} out=${stdout.trim()}`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendSetupLog(`killOtherRokBotProcesses(ps) failed, falling back to taskkill: ${msg}`);
    const pidFilters = selfPids.flatMap((pid) => ['/FI', `PID ne ${pid}`]);
    await execFileAsync(
      'taskkill.exe',
      ['/F', '/IM', 'RokBot.exe', ...pidFilters],
      { windowsHide: true, timeout: 6000 },
    ).catch(() => {});
    await execFileAsync(
      'taskkill.exe',
      ['/F', '/IM', 'rokbot-tailcat.exe'],
      { windowsHide: true, timeout: 4000 },
    ).catch(() => {});
  }
  await new Promise((r) => setTimeout(r, 650));
}

async function performWindowsInstall(params: {
  stageDir: string;
  opts: SetupInstallOptions;
  appGuid: string;
  version: string;
  onProgress: (pct: number, step: string) => void;
}): Promise<{ ok: boolean; installDir?: string; error?: string }> {
  const { stageDir, opts, appGuid, version, onProgress } = params;
  const targetDir = normalizeInstallDir(opts.installDir);
  if (!targetDir) return { ok: false, error: '无效的安装目录 / Invalid install directory' };
  if (targetDir.toLowerCase() === stageDir.toLowerCase()) {
    return { ok: false, error: '不能安装到临时目录 / Cannot install into staging directory' };
  }

  onProgress(5, '正在检查并关闭运行中的 RokBot…');
  await killOtherRokBotProcesses({ stageDir });

  let retriedLockedKill = false;
  const onLockedRetry = async () => {
    if (retriedLockedKill) return;
    retriedLockedKill = true;
    await killOtherRokBotProcesses({ stageDir });
  };

  onProgress(10, '正在扫描安装文件…');
  const { files, totalBytes } = await withNoAsar(async () => {
    const rawFs = getUnpatchedFs();
    const collected = await collectFiles(stageDir);
    const bytes = Math.max(1, collected.reduce((acc, f) => acc + f.size, 0));
    await rawFs.mkdir(targetDir, { recursive: true });

    let copiedBytes = 0;
    for (const f of collected) {
      const dest = path.join(targetDir, f.rel);
      await copyFileWithRetry(f.abs, dest, onLockedRetry);
      copiedBytes += f.size;
      const pct = 10 + Math.round((copiedBytes / bytes) * 75);
      onProgress(pct, f.rel);
    }
    return { files: collected, totalBytes: bytes };
  });
  appendSetupLog(`Copied ${files.length} files (${totalBytes} bytes) to ${targetDir}`);

  const exePath = path.join(targetDir, 'RokBot.exe');
  onProgress(88, '正在配置快捷方式…');
  const desktopLnk = path.join(getDesktopDir(), 'RokBot.lnk');
  const startMenuLnk = path.join(
    app.getPath('appData'),
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'RokBot.lnk',
  );
  if (opts.createDesktopShortcut) {
    try {
      shell.writeShortcutLink(desktopLnk, 'create', {
        target: exePath,
        cwd: targetDir,
        icon: exePath,
        iconIndex: 0,
        description: 'RokBot Desktop',
        appUserModelId: DEFAULT_APP_ID,
      });
    } catch (err) {
      appendSetupLog(`Failed to create desktop shortcut: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    await fs.rm(desktopLnk, { force: true }).catch(() => {});
  }
  if (opts.createStartMenuShortcut) {
    try {
      await fs.mkdir(path.dirname(startMenuLnk), { recursive: true });
      shell.writeShortcutLink(startMenuLnk, 'create', {
        target: exePath,
        cwd: targetDir,
        icon: exePath,
        iconIndex: 0,
        description: 'RokBot Desktop',
        appUserModelId: DEFAULT_APP_ID,
      });
    } catch (err) {
      appendSetupLog(`Failed to create start menu shortcut: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    await fs.rm(startMenuLnk, { force: true }).catch(() => {});
  }

  onProgress(94, '正在写入注册表与卸载信息…');
  if (process.platform === 'win32') {
    await regAdd(`HKCU\\Software\\${appGuid}`, 'InstallLocation', targetDir);
    await regAdd(`HKCU\\Software\\${appGuid}`, 'ShortcutName', 'RokBot');
    await regAdd(`HKCU\\Software\\${appGuid}`, 'KeepShortcuts', 'true');

    const unKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${appGuid}`;
    await regAdd(unKey, 'DisplayName', `RokBot ${version}`);
    await regAdd(unKey, 'DisplayVersion', version);
    await regAdd(unKey, 'Publisher', 'RokBot');
    await regAdd(unKey, 'InstallLocation', targetDir);
    await regAdd(unKey, 'DisplayIcon', `${exePath},0`);
    await regAdd(unKey, 'UninstallString', `"${exePath}" --rokbot-uninstall`);
    await regAdd(unKey, 'QuietUninstallString', `"${exePath}" --rokbot-uninstall --silent`);
    await regAdd(unKey, 'NoModify', '1', 'REG_DWORD');
    await regAdd(unKey, 'NoRepair', '1', 'REG_DWORD');
    await regAdd(unKey, 'EstimatedSize', String(Math.round(totalBytes / 1024)), 'REG_DWORD');

    if (opts.autoStart) {
      await regAdd('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'RokBotDesktop', `"${exePath}"`);
    } else {
      await regDeleteValue('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'RokBotDesktop');
    }

    if (opts.registerProtocol) {
      for (const [scheme, label] of [
        ['rokbot-local', 'URL:RokBot Local Protocol'],
        ['rokbot', 'URL:RokBot Protocol'],
      ] as const) {
        await regAdd(`HKCU\\Software\\Classes\\${scheme}`, '', label);
        await regAdd(`HKCU\\Software\\Classes\\${scheme}`, 'URL Protocol', '');
        await regAdd(`HKCU\\Software\\Classes\\${scheme}\\DefaultIcon`, '', `"${exePath}",0`);
        await regAdd(`HKCU\\Software\\Classes\\${scheme}\\shell\\open\\command`, '', `"${exePath}" "%1"`);
      }
    }
  }

  onProgress(100, '安装完成');
  return { ok: true, installDir: targetDir };
}

async function performWindowsUninstall(params: {
  installDir: string;
  appGuid: string;
}): Promise<void> {
  const { appGuid } = params;
  await killOtherRokBotProcesses();
  const desktopLnk = path.join(getDesktopDir(), 'RokBot.lnk');
  const startMenuLnk = path.join(
    app.getPath('appData'),
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'RokBot.lnk',
  );
  await fs.rm(desktopLnk, { force: true }).catch(() => {});
  await fs.rm(startMenuLnk, { force: true }).catch(() => {});

  if (process.platform === 'win32') {
    await regDeleteKey(`HKCU\\Software\\${appGuid}`);
    await regDeleteKey(`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${appGuid}`);
    await regDeleteValue('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'RokBotDesktop');
    await regDeleteKey('HKCU\\Software\\Classes\\rokbot-local');
    await regDeleteKey('HKCU\\Software\\Classes\\rokbot');
  }
}

function schedulePostExitRemoval(installDir: string, cleanUserData: boolean, userDataDir: string): void {
  if (process.platform !== 'win32') return;
  const targets: string[] = [];
  if (isSafeRemovalDir(installDir)) {
    targets.push(installDir);
  }
  if (cleanUserData && isSafeRemovalDir(userDataDir)) {
    targets.push(userDataDir);
  }
  if (targets.length === 0) return;
  const cmds: string[] = [];
  for (let pass = 0; pass < 3; pass += 1) {
    cmds.push('ping 127.0.0.1 -n 3 >nul');
    for (const dir of targets) {
      cmds.push(`rmdir /s /q "${dir}" 2>nul`);
    }
  }
  try {
    const child = spawn('cmd.exe', ['/d', '/s', '/c', cmds.join(' & ')], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: os.tmpdir(),
    });
    child.unref();
  } catch {
    // ignore
  }
}

function resolveSetupIconPath(assetsDir: string): string | undefined {
  const candidates = [
    path.join(assetsDir, 'logo', 'rokbot-icon-128.png'),
    path.join(assetsDir, 'logo', 'rokbot-icon-256.png'),
  ];
  for (const p of candidates) {
    try {
      if (fsSync.existsSync(p)) return p;
    } catch {
      // continue
    }
  }
  return undefined;
}

function loadSetupIconDataUrl(assetsDir: string): string {
  const p = resolveSetupIconPath(assetsDir);
  if (!p) return '';
  try {
    return `data:image/png;base64,${fsSync.readFileSync(p).toString('base64')}`;
  } catch {
    return '';
  }
}

export interface SetupWizardIpcContext {
  ipc: Pick<Electron.IpcMain, 'handle' | 'on'>;
  win: {
    isDestroyed: () => boolean;
    minimize: () => void;
    close: () => void;
    webContents: {
      send: (channel: string, ...args: unknown[]) => void;
    };
  };
  mode: 'install' | 'uninstall';
  version: string;
  stageDir: string;
  appGuid: string;
  language: 'zh' | 'en';
  isDark: boolean;
  getInitialDir: () => string;
  setInitialDir: (dir: string) => void;
  detectPromise: Promise<{ dir: string; detectedExisting: boolean }>;
  onUninstallPrepared: (cleanup: { installDir: string; cleanUserData: boolean }) => void;
  showOpenDialog?: (defaultPath: string) => Promise<string[] | null>;
  installFn?: typeof performWindowsInstall;
  uninstallFn?: typeof performWindowsUninstall;
  spawnFn?: typeof spawn;
  existsSyncFn?: typeof fsSync.existsSync;
  senderValidation?: SenderValidationOptions;
}

interface SetupIpcEventLike {
  senderFrame?: SenderFrameLike | null;
  sender?: unknown;
}

export function registerSetupWizardIpcHandlers(ctx: SetupWizardIpcContext): void {
  let installedDir: string | null = null;
  const senderOpts = (): SenderValidationOptions => ctx.senderValidation ?? {};

  const assertSetupSender = (event: SetupIpcEventLike | null | undefined): void => {
    assertAllowedSender(event ?? {}, senderOpts());
    if (event?.sender !== undefined && event.sender !== ctx.win.webContents) {
      throw new Error('Untrusted IPC sender webContents');
    }
  };

  const isSetupEventAllowed = (event: SetupIpcEventLike | null | undefined): boolean => {
    if (!isAllowedSenderFrame(event?.senderFrame, senderOpts())) return false;
    if (event?.sender !== undefined && event.sender !== ctx.win.webContents) return false;
    return true;
  };

  const runInstall = ctx.installFn ?? performWindowsInstall;
  const runUninstall = ctx.uninstallFn ?? performWindowsUninstall;
  const runSpawn = ctx.spawnFn ?? spawn;
  const fileExists = ctx.existsSyncFn ?? fsSync.existsSync;

  ctx.ipc.handle('rokbot-setup:init', async (event): Promise<SetupInitPayload> => {
    assertSetupSender(event);
    const detected = await ctx.detectPromise;
    ctx.setInitialDir(detected.dir);
    return {
      mode: ctx.mode,
      version: ctx.version,
      installDir: detected.dir,
      detectedExisting: detected.detectedExisting,
      appFolderName: DEFAULT_APP_FOLDER_NAME,
      language: ctx.language,
      isDark: ctx.isDark,
    };
  });

  ctx.ipc.handle('rokbot-setup:browse-dir', async (event, currentDir: string) => {
    assertSetupSender(event);
    const defaultPath = currentDir || ctx.getInitialDir();
    let selectedPaths: string[] | null = null;
    if (ctx.showOpenDialog) {
      selectedPaths = await ctx.showOpenDialog(defaultPath);
    } else {
      const res = await dialog.showOpenDialog(ctx.win as unknown as BrowserWindow, {
        defaultPath,
        properties: ['openDirectory', 'createDirectory'],
      });
      selectedPaths = res.canceled ? null : res.filePaths;
    }
    if (!selectedPaths?.[0]) return null;
    return normalizeInstallDir(selectedPaths[0]);
  });

  ctx.ipc.handle('rokbot-setup:start-install', async (event, opts: SetupInstallOptions) => {
    assertSetupSender(event);
    try {
      const result = await runInstall({
        stageDir: ctx.stageDir,
        opts,
        appGuid: ctx.appGuid,
        version: ctx.version,
        onProgress: (pct, step) => {
          if (!ctx.win.isDestroyed()) {
            ctx.win.webContents.send('rokbot-setup:progress', { pct, step });
          }
        },
      });
      if (result.ok && result.installDir && !result.installDir.includes('\0')) {
        installedDir = result.installDir;
      }
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      appendSetupLog(`start-install failed: ${msg}`);
      return { ok: false, error: msg };
    }
  });

  ctx.ipc.handle(
    'rokbot-setup:start-uninstall',
    async (event, opts: { cleanUserData: boolean }) => {
      assertSetupSender(event);
      try {
        const dir = ctx.getInitialDir();
        await runUninstall({ installDir: dir, appGuid: ctx.appGuid });
        ctx.onUninstallPrepared({
          installDir: dir,
          cleanUserData: Boolean(opts?.cleanUserData),
        });
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        appendSetupLog(`start-uninstall failed: ${msg}`);
        return { ok: false, error: msg };
      }
    },
  );

  ctx.ipc.handle('rokbot-setup:launch-installed', async (event, _rendererInstallDir?: string) => {
    assertSetupSender(event);
    if (!installedDir) {
      throw new Error('No verified installation directory available to launch');
    }
    const exePath = path.join(installedDir, 'RokBot.exe');
    if (fileExists(exePath)) {
      const child = runSpawn(exePath, [], {
        detached: true,
        stdio: 'ignore',
        cwd: path.dirname(exePath),
      });
      child.unref();
    }
  });

  ctx.ipc.on('rokbot-setup:minimize', (event) => {
    if (!isSetupEventAllowed(event)) return;
    if (!ctx.win.isDestroyed()) ctx.win.minimize();
  });

  ctx.ipc.on('rokbot-setup:close', (event) => {
    if (!isSetupEventAllowed(event)) return;
    if (!ctx.win.isDestroyed()) ctx.win.close();
  });
}

export async function runDesktopSetupWizard(params: {
  mode: 'install' | 'uninstall';
  argv: string[];
  assetsDir: string;
  tempUserDataDir: string;
}): Promise<void> {
  const { mode, argv, assetsDir, tempUserDataDir } = params;
  const isHeadlessSmoke =
    argv.includes('--headless-setup-smoke') || process.env.ROKBOT_SETUP_SMOKE === '1';

  try {
    const appGuid = parseCliFlag(argv, 'app-guid') || DEFAULT_APP_GUID;
    const version = parseCliFlag(argv, 'setup-version') || app.getVersion() || '0.1.4';
    const stageDir = parseCliFlag(argv, 'stage-dir') || path.dirname(process.execPath);
    const defaultDir =
      parseCliFlag(argv, 'default-dir') ||
      path.join(process.env.LOCALAPPDATA || os.homedir(), 'Programs', DEFAULT_APP_FOLDER_NAME);
    const realUserDataDir = path.join(app.getPath('appData'), 'RokBotDesktop');
    const silent = argv.includes('--silent') || argv.includes('/S');

    appendSetupLog(`Starting setup wizard mode=${mode} version=${version} stageDir=${stageDir} silent=${silent}`);

    if (mode === 'uninstall' && silent) {
      const targetDir = parseCliFlag(argv, 'install-dir') || path.dirname(process.execPath);
      await performWindowsUninstall({ installDir: targetDir, appGuid });
      schedulePostExitRemoval(targetDir, false, realUserDataDir);
      await fs.rm(tempUserDataDir, { recursive: true, force: true }).catch(() => {});
      app.quit();
      return;
    }

    let initialDir =
      mode === 'uninstall'
        ? parseCliFlag(argv, 'install-dir') || path.dirname(process.execPath)
        : normalizeInstallDir(defaultDir);
    const detectPromise =
      mode === 'install'
        ? detectExistingInstallDir(appGuid, defaultDir)
        : Promise.resolve({ dir: initialDir, detectedExisting: false });

    const language: 'zh' | 'en' = app.getLocale().toLowerCase().startsWith('zh') ? 'zh' : 'en';
    const isDark = nativeTheme.shouldUseDarkColors;
    const preloadPath = path.join(__dirname, '..', 'preload', 'setup-preload.cjs');
    const iconPath = resolveSetupIconPath(assetsDir);

    const win = new BrowserWindow({
      title:
        language === 'zh'
          ? mode === 'uninstall'
            ? '卸载 RokBot'
            : 'RokBot 安装'
          : mode === 'uninstall'
            ? 'Uninstall RokBot'
            : 'RokBot Setup',
      width: 688,
      height: 492,
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      center: true,
      show: false,
      hasShadow: false,
      backgroundColor: '#00000000',
      icon: iconPath,
      webPreferences: {
        preload: preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    let showFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const clearShowTimer = () => {
      if (showFallbackTimer) {
        clearTimeout(showFallbackTimer);
        showFallbackTimer = null;
      }
    };
    if (!isHeadlessSmoke) {
      let shown = false;
      const showWizardWindow = () => {
        if (shown || win.isDestroyed()) return;
        shown = true;
        clearShowTimer();
        win.show();
        win.focus();
      };
      win.once('ready-to-show', showWizardWindow);
      win.webContents.once('dom-ready', () => {
        setImmediate(showWizardWindow);
      });
      showFallbackTimer = setTimeout(() => {
        if (!win.isDestroyed() && !win.isVisible()) {
          appendSetupLog('Fallback timer showing setup window after 350ms');
          showWizardWindow();
        }
      }, 350);
    }

    win.webContents.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL) => {
      appendSetupLog(`did-fail-load code=${errorCode} desc=${errorDescription} url=${validatedURL}`);
    });
    win.webContents.on('render-process-gone', (_e, details) => {
      appendSetupLog(`render-process-gone reason=${details.reason} exitCode=${details.exitCode}`);
      process.exitCode = 1;
      if (!win.isDestroyed()) {
        win.close();
      }
    });

    let pendingUninstallCleanup: { installDir: string; cleanUserData: boolean } | null = null;

    const htmlFilePath = path.join(tempUserDataDir, 'setup-wizard.html');
    const allowedSetupFileUrl = pathToFileURL(htmlFilePath).href;

    registerSetupWizardIpcHandlers({
      ipc: ipcMain,
      win,
      mode,
      version,
      stageDir,
      appGuid,
      language,
      isDark,
      getInitialDir: () => initialDir,
      setInitialDir: (dir) => {
        initialDir = dir;
      },
      detectPromise,
      onUninstallPrepared: (cleanup) => {
        pendingUninstallCleanup = cleanup;
      },
      senderValidation: {
        allowedFileUrls: [allowedSetupFileUrl],
      },
    });

    if (isHeadlessSmoke) {
      win.webContents.once('did-finish-load', () => {
        setTimeout(() => {
          void (async () => {
            try {
              const res = (await win.webContents.executeJavaScript(`
                (async () => {
                  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
                  for (let i = 0; i < 10; i++) {
                    const input = document.getElementById('input-dir');
                    const unPath = document.getElementById('un-path');
                    if ((input && input.value) || (unPath && unPath.textContent)) break;
                    await wait(80);
                  }
                  const ctaId = ${JSON.stringify(mode === 'install' ? 'btn-install' : 'btn-un-confirm')};
                  const cta = document.getElementById(ctaId);
                  const errEl = document.getElementById(${JSON.stringify(mode === 'install' ? 'inst-err' : 'un-err')});
                  return {
                    mode: ${JSON.stringify(mode)},
                    bridgeOk: typeof window.rokbotSetup?.getInit === 'function',
                    mascotCount: document.querySelectorAll('#orbital-layer [data-mascot]').length,
                    ctaVisible: Boolean(cta && cta.offsetParent !== null),
                    inputDir: document.getElementById('input-dir')?.value || '',
                    unPath: document.getElementById('un-path')?.textContent || '',
                    errText: errEl && !errEl.classList.contains('hidden') ? (errEl.textContent || '') : '',
                  };
                })()
              `)) as {
                mode: string;
                bridgeOk: boolean;
                mascotCount: number;
                ctaVisible: boolean;
                inputDir: string;
                unPath: string;
                errText: string;
              };
              console.log(JSON.stringify(res));
              const ok =
                res.bridgeOk &&
                res.mascotCount === 7 &&
                res.ctaVisible &&
                !res.errText &&
                (mode === 'install' ? Boolean(res.inputDir) : Boolean(res.unPath));
              if (!ok) {
                process.exitCode = 1;
              }
            } catch (err) {
              console.error('[setup-smoke] failed:', err);
              process.exitCode = 1;
            } finally {
              clearShowTimer();
              if (!win.isDestroyed()) win.close();
            }
          })();
        }, 250);
      });
    }

    const html = buildSetupWizardHtml({
      mode,
      appIconDataUrl: loadSetupIconDataUrl(assetsDir),
    });
    await fs.mkdir(tempUserDataDir, { recursive: true });
    await fs.writeFile(htmlFilePath, html, 'utf8');
    await win.loadFile(htmlFilePath);

    await new Promise<void>((resolve) => {
      win.once('closed', () => {
        clearShowTimer();
        resolve();
      });
    });

    const cleanupTask = pendingUninstallCleanup as { installDir: string; cleanUserData: boolean } | null;
    if (cleanupTask) {
      schedulePostExitRemoval(
        cleanupTask.installDir,
        cleanupTask.cleanUserData,
        realUserDataDir,
      );
    }
    await fs.rm(tempUserDataDir, { recursive: true, force: true }).catch(() => {});
    if (process.exitCode && process.exitCode !== 0) {
      app.exit(Number(process.exitCode));
      return;
    }
    app.quit();
  } catch (err) {
    const detail = err instanceof Error ? err.stack || err.message : String(err);
    appendSetupLog(`FATAL: ${detail}`);
    if (!isHeadlessSmoke) {
      try {
        dialog.showErrorBox('RokBot 安装程序错误', err instanceof Error ? err.message : String(err));
      } catch {
        // ignore dialog failure
      }
    }
    await fs.rm(tempUserDataDir, { recursive: true, force: true }).catch(() => {});
    app.exit(1);
  }
}
