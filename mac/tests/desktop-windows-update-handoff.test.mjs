import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildWindowsDelayedInstallCommand, createDesktopUpdater, prepareWindowsDelayedInstall } from '../clients/desktop/updater.mjs';

const script = args => args[args.length - 1];

test('Windows hand-off waits bounded on pid and client names, passes /D, records errors, and relaunches on failure', () => {
  const args = buildWindowsDelayedInstallCommand('C:\\Users\\u\\AppData\\RokBot-Setup.exe', 4242);
  assert.ok(args.includes('-NonInteractive'));
  assert.ok(args.includes('-ExecutionPolicy'));
  assert.ok(args.includes('Bypass'));
  const cmd = script(args);
  assert.match(cmd, /Wait-Process -Id 4242 -Timeout 15/);
  assert.match(cmd, /\$deadline = \[DateTime\]::UtcNow\.AddSeconds\(15\)/);
  assert.match(cmd, /Get-Process -Name 'RokBot','Grok Bot'/);
  assert.match(cmd, /Start-Process -FilePath 'C:\\Users\\u\\AppData\\RokBot-Setup\.exe' -ArgumentList @\('\/S','\/LAUNCH'\) -Wait -PassThru -WindowStyle Hidden/);
  // When the pid is gone there is nothing to wait for.
  const noPid = script(buildWindowsDelayedInstallCommand('C:\\s.exe', 0));
  assert.doesNotMatch(noPid, /Wait-Process -Id/);
  assert.match(noPid, /Start-Process/);

  const fullArgs = buildWindowsDelayedInstallCommand('C:\\s.exe', 7, {
    profileDir: "C:\\Users\\o'neil\\AppData\\Roaming\\RokBot Local",
    installDir: 'C:\\Program Files\\RokBot\\',
    execPath: 'C:\\Program Files\\RokBot\\RokBot.exe',
    version: '1.7.2',
  });
  const fullCmd = script(fullArgs);
  assert.doesNotMatch(fullCmd, /"/);
  assert.match(fullCmd, /@\('\/S','\/LAUNCH','\/D=C:\\Program Files\\RokBot'\)/);
  assert.match(fullCmd, /updates\\install-error\.json/);
  assert.match(fullCmd, /code=\('exit_' \+ \$ec\)/);
  assert.match(fullCmd, /ToUnixTimeMilliseconds\(\)/);
  assert.match(fullCmd, /Start-Process -FilePath 'C:\\Program Files\\RokBot\\RokBot\.exe'/);
});

test('Windows hand-off passes the profile folder so a failed install can explain itself', () => {
  const cmd = script(buildWindowsDelayedInstallCommand('C:\\s.exe', 7, { profileDir: "C:\\Users\\o'neil\\AppData\\Roaming\\RokBot Local" }));
  assert.match(cmd, /\$env:ROKBOT_PROFILE_DIR = 'C:\\Users\\o''neil\\AppData\\Roaming\\RokBot Local'/);
  assert.match(cmd, /\$env:RB_PROFILE_DIR = 'C:\\Users\\o''neil\\AppData\\Roaming\\RokBot Local'/);
  assert.match(cmd, /Start-Process/);
});

test('a failed Windows install shows the installer reason, not a blank "check permissions"', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rokbot-win-handoff-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const updates = path.join(dir, 'updates');
  await fs.promises.mkdir(updates, { recursive: true });
  const installer = path.join(dir, 'RokBot-1.3.11-x64-Setup.exe');
  await writeFile(installer, 'stale-bytes');
  const meta = {
    version: '1.3.11', kind: 'file', file: installer, size: 11,
    sha256: 'a'.repeat(64), installAttempt: { fromVersion: '1.3.10', at: Date.now() - 1000 },
  };
  await writeFile(path.join(updates, 'pending-stable.json'), JSON.stringify(meta));
  await writeFile(path.join(updates, 'install-error.json'), JSON.stringify({
    version: '1.3.11', code: 'permission_denied', message: 'move C:\\Programs\\RokBot\\Grok Bot.exe: Access is denied.', at: Date.now(),
  }));
  const updater = createDesktopUpdater({
    appVersion: '1.3.10', platformId: 'win32-x64', profileDir: dir, retryDelayMs: 5,
    config: { updateUrl: 'https://updates.invalid', updatePublicKey: 'x' },
    fetchImpl: async () => { throw new Error('offline'); },
  });
  const status = updater.status();
  assert.equal(status.state.type, 'idle');
  assert.match(status.state.lastCheck.errorMessage, /Access is denied/);
  assert.doesNotMatch(status.state.lastCheck.errorMessage, /请检查应用安装目录权限/);
  assert.equal(status.state.lastCheck.failure.kind, 'permission_denied');
});

test('a failed Windows install with no recorded reason points at the log, not at "permissions"', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rokbot-win-nolog-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const updates = path.join(dir, 'updates');
  await fs.promises.mkdir(updates, { recursive: true });
  const installer = path.join(dir, 'RokBot-1.3.11-x64-Setup.exe');
  await writeFile(installer, 'stale-bytes');
  await writeFile(path.join(updates, 'pending-stable.json'), JSON.stringify({
    version: '1.3.11', kind: 'file', file: installer, size: 11,
    sha256: 'a'.repeat(64), installAttempt: { fromVersion: '1.3.10', at: Date.now() - 1000 },
  }));
  const updater = createDesktopUpdater({
    appVersion: '1.3.10', platformId: 'win32-x64', profileDir: dir, retryDelayMs: 5,
    config: { updateUrl: 'https://updates.invalid', updatePublicKey: 'x' },
    fetchImpl: async () => { throw new Error('offline'); },
  });
  const message = updater.status().state.lastCheck.errorMessage;
  assert.match(message, /1\.3\.11 安装失败/);
  assert.match(message, /install-error\.json/);
  assert.doesNotMatch(message, /请检查应用安装目录权限/);
});

test('prepareWindowsDelayedInstall writes a .cmd wrapper and double-quotes cmd.exe /d /s /c paths with spaces', async t => {
  const baseDir = await mkdtemp(path.join(os.tmpdir(), 'rokbot-win-cmd-'));
  t.after(() => rm(baseDir, { recursive: true, force: true }));
  const dir = path.join(baseDir, 'RokBot Local');

  const prepared = await prepareWindowsDelayedInstall('C:\\Users\\u\\AppData\\RokBot-Setup.exe', 4242, {
    profileDir: dir,
    installDir: 'C:\\Program Files\\RokBot\\',
    execPath: 'C:\\Program Files\\RokBot\\RokBot.exe',
    version: '1.11.3',
  });

  assert.equal(prepared.command, 'cmd.exe');
  assert.deepEqual(prepared.args, ['/d', '/s', '/c', `""${prepared.cmdScript}""`]);
  assert.deepEqual(prepared.spawnOptions, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    windowsVerbatimArguments: true,
  });
  assert.equal(path.dirname(prepared.cmdScript), path.join(dir, 'updates'));
  assert.match(path.basename(prepared.cmdScript), /^delayed-install-4242\.cmd$/);

  const bat = await fs.promises.readFile(prepared.cmdScript, 'utf8');
  assert.match(bat, /^@echo off\r\nsetlocal\r\n/);
  assert.match(bat, /set "PS=%SystemRoot%\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe"/);
  assert.match(bat, /if not exist "%PS%" set "PS=powershell\.exe"/);
  const match = bat.match(/"%PS%" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand ([A-Za-z0-9+/=]+)/);
  assert.ok(match, 'expected -EncodedCommand invocation in .cmd wrapper');
  const decoded = Buffer.from(match[1], 'base64').toString('utf16le');
  assert.match(decoded, /Wait-Process -Id 4242 -Timeout 15/);
  assert.match(decoded, /\$startErr = ''; try \{ \$p = Start-Process -FilePath 'C:\\Users\\u\\AppData\\RokBot-Setup\.exe'/);
  assert.match(decoded, /catch \{ \$startErr = \$_\.Exception\.Message \}/);
  assert.match(decoded, /updates\\install-error\.json/);
  assert.match(decoded, /if \(\$p -and \$p\.ExitCode -eq 0\) \{ Start-Sleep -Milliseconds 1200 \}; if \(-not \(Get-Process/);
  assert.match(bat, /del \/f \/q "%~f0" >NUL 2>&1$/);
});

test('main.mjs and asar-install.mjs double-wrap cmd.exe /d /s /c quotes and avoid timeout under stdio ignore', async () => {
  const [mainSrc, asarSrc] = await Promise.all([
    fs.promises.readFile(new URL('../clients/desktop/main.mjs', import.meta.url), 'utf8'),
    fs.promises.readFile(new URL('../clients/desktop/asar-install.mjs', import.meta.url), 'utf8'),
  ]);
  assert.match(mainSrc, /spawn\('cmd\.exe',\s*\['\/d',\s*'\/s',\s*'\/c',\s*`""\$\{cleanFile\}" \/S \/LAUNCH "\/D=\$\{cleanInstallDir\}""`\]/);
  assert.match(mainSrc, /setTimeout\(\(\)\s*=>\s*app\.exit\(0\),\s*2500\)\.unref\(\)/);
  assert.match(asarSrc, /const cleanCmdScript = escCmd\(cmdScript\);/);
  assert.match(asarSrc, /spawn\('cmd\.exe',\s*\['\/d',\s*'\/s',\s*'\/c',\s*`""\$\{cleanCmdScript\}""`\]/);
  assert.match(asarSrc, /set "PS=%SystemRoot%\\\\System32\\\\WindowsPowerShell\\\\v1\.0\\\\powershell\.exe"/);
  assert.match(asarSrc, /-File "%~dp0\$\{ps1FileName\}"/);
  assert.doesNotMatch(asarSrc, /timeout \/t 1/);
});
