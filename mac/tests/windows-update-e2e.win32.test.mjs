import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyAsarUpdateAndRestart,
  canApplyAsarUpdate,
  isWindowsInstallerManaged,
} from '../clients/desktop/asar-install.mjs';
import { prepareWindowsDelayedInstall } from '../clients/desktop/updater.mjs';

const isWin32 = process.platform === 'win32';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const INSTALLER_DIR = path.join(REPO_ROOT, 'windows', 'installer');
const BASE_ASAR_HEADER_SHA = '1111111111111111111111111111111111111111111111111111111111111111';
const NEXT_ASAR_HEADER_SHA = '2222222222222222222222222222222222222222222222222222222222222222';
const FOOTER_MAGIC = Buffer.from('ROKBOT-SETUP-V1\x00', 'latin1');

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createStoredZip(entries, comment = '') {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8); // store
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const commentBuf = Buffer.from(comment, 'utf8');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(commentBuf.length, 20);

  return Buffer.concat([...localParts, centralBuf, eocd, commentBuf]);
}

async function buildRealSetupExe(stubBytes, outPath, version, entries) {
  const payload = createStoredZip(entries, version);
  const footer = Buffer.alloc(32);
  footer.writeBigUInt64LE(BigInt(stubBytes.length), 0);
  footer.writeBigUInt64LE(BigInt(payload.length), 8);
  FOOTER_MAGIC.copy(footer, 16);
  await writeFile(outPath, Buffer.concat([stubBytes, payload, footer]));
}

async function buildDummyGrokBotExe(goSrcDir, outExePath, version, headerSha = BASE_ASAR_HEADER_SHA) {
  const srcFile = path.join(goSrcDir, `dummy_${version.replace(/[^a-zA-Z0-9]/g, '_')}.go`);
  const integrityRecord = `[{"file":"resources\\\\app.asar","alg":"SHA256","value":"${headerSha}"}]`;
  const goCode = `package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

var embeddedAsarIntegrity = ${JSON.stringify(integrityRecord)}

func main() {
	if len(embeddedAsarIntegrity) == 0 {
		os.Exit(2)
	}
	self, err := os.Executable()
	if err != nil {
		os.Exit(3)
	}
	holdMs := 15000
	for i := 1; i+1 < len(os.Args); i++ {
		if os.Args[i] == "--hold-ms" {
			if n, err := strconv.Atoi(os.Args[i+1]); err == nil && n >= 0 {
				holdMs = n
			}
		}
	}
	logPath := filepath.Join(filepath.Dir(self), "launched.log")
	f, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err == nil {
		_, _ = fmt.Fprintf(f, "%s|%d|%s\\n", ${JSON.stringify(version)}, os.Getpid(), self)
		_ = f.Close()
	}
	if holdMs > 0 {
		time.Sleep(time.Duration(holdMs) * time.Millisecond)
	}
}
`;
  await writeFile(srcFile, goCode, 'utf8');
  execFileSync('go', ['build', '-o', outExePath, srcFile], { cwd: goSrcDir, stdio: 'pipe' });
  return await readFile(outExePath);
}

async function waitFor(fn, { timeoutMs = 35000, intervalMs = 250, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

function killDummyGrokBot() {
  if (!isWin32) return;
  try {
    execFileSync('taskkill.exe', ['/F', '/IM', 'Grok Bot.exe', '/T'], { stdio: 'ignore' });
  } catch {
    // Ignore when not running.
  }
}

test('win32 E2E: real cmd.exe / powershell / Go installer auto-update and auto-restart', { skip: !isWin32 ? 'Windows-only E2E test' : false }, async t => {
  const workRoot = await mkdtemp(path.join(os.tmpdir(), 'rokbot win e2e '));
  const srcRoot = path.join(workRoot, 'src');
  await mkdir(srcRoot, { recursive: true });
  await writeFile(path.join(srcRoot, 'go.mod'), 'module example.com/dummy\n\ngo 1.24\n', 'utf8');

  const stubExe = path.join(workRoot, 'setup-stub.exe');
  execFileSync('go', ['build', '-o', stubExe, '.'], { cwd: INSTALLER_DIR, stdio: 'pipe' });
  const stubBytes = await readFile(stubExe);

  const bot1112Bytes = await buildDummyGrokBotExe(srcRoot, path.join(workRoot, 'bot-1.11.2.exe'), '1.11.2', BASE_ASAR_HEADER_SHA);
  const bot1113Bytes = await buildDummyGrokBotExe(srcRoot, path.join(workRoot, 'bot-1.11.3.exe'), '1.11.3', NEXT_ASAR_HEADER_SHA);

  const asar1112 = Buffer.from('asar-payload-1.11.2');
  const asar1113 = Buffer.from('asar-payload-1.11.3');
  const patchMarker = Buffer.from(JSON.stringify({ appUserModelId: 'dev.rokbot.local' }));

  const setup1112 = path.join(workRoot, 'RokBot-1.11.2-x64-Setup.exe');
  const setup1113 = path.join(workRoot, 'RokBot-1.11.3-x64-Setup.exe');
  const setupBad = path.join(workRoot, 'RokBot-1.11.3-bad-Setup.exe');

  await buildRealSetupExe(stubBytes, setup1112, '1.11.2', [
    { name: 'RokBot/Grok Bot.exe', data: bot1112Bytes },
    { name: 'RokBot/resources/app.asar', data: asar1112 },
    { name: 'RokBot/resources/rokbot-local.patch.json', data: patchMarker },
  ]);
  await buildRealSetupExe(stubBytes, setup1113, '1.11.3', [
    { name: 'RokBot/Grok Bot.exe', data: bot1113Bytes },
    { name: 'RokBot/resources/app.asar', data: asar1113 },
    { name: 'RokBot/resources/rokbot-local.patch.json', data: patchMarker },
  ]);
  await buildRealSetupExe(stubBytes, setupBad, '1.11.3', [
    { name: 'WrongTopFolder/broken.txt', data: Buffer.from('bad') },
  ]);

  t.after(async () => {
    killDummyGrokBot();
    await new Promise(resolve => setTimeout(resolve, 400));
    await rm(workRoot, { recursive: true, force: true }).catch(() => {});
  });

  await t.test('1. reproduces old cmd.exe /d /s /c single-quote failure on space paths and verifies double-quote fix', async () => {
    const spaceDir = path.join(workRoot, 'RokBot Local', 'updates');
    await mkdir(spaceDir, { recursive: true });
    const cmdPath = path.join(spaceDir, 'repro-old.cmd');
    const markerPath = path.join(spaceDir, 'ran.txt');
    await writeFile(cmdPath, `@echo off\r\necho RAN>"${markerPath}"\r\n`, 'utf8');

    const oldExit = await new Promise(resolve => {
      const child = spawn('cmd.exe', ['/d', '/s', '/c', `"${cmdPath}"`], {
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
      child.on('close', code => resolve(code));
    });
    assert.notEqual(oldExit, 0);
    assert.equal(fs.existsSync(markerPath), false);

    const newExit = await new Promise(resolve => {
      const child = spawn('cmd.exe', ['/d', '/s', '/c', `""${cmdPath}""`], {
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
      child.on('close', code => resolve(code));
    });
    assert.equal(newExit, 0);
    assert.equal(fs.existsSync(markerPath), true);
  });

  await t.test('2. installer-managed 1.11.2 -> 1.11.3 upgrades and automatically restarts on space paths', async () => {
    killDummyGrokBot();
    const caseRoot = path.join(workRoot, 'case2');
    const profileDir = path.join(caseRoot, 'RokBot Local');
    const installDir = path.join(caseRoot, 'My Programs', 'RokBot');
    await mkdir(profileDir, { recursive: true });

    execFileSync(setup1112, ['/S', `/D=${installDir}`], {
      env: { ...process.env, ROKBOT_PROFILE_DIR: profileDir, RB_PROFILE_DIR: profileDir },
      stdio: 'pipe',
    });

    const installedExe = path.join(installDir, 'Grok Bot.exe');
    const installedAsar = path.join(installDir, 'resources', 'app.asar');
    const logPath = path.join(installDir, 'launched.log');

    assert.equal(await isWindowsInstallerManaged({ resourcesDir: path.join(installDir, 'resources'), execPath: installedExe }), true);
    assert.equal(await canApplyAsarUpdate({ resourcesDir: path.join(installDir, 'resources'), execPath: installedExe, platform: 'win32' }), false);

    const oldChild = spawn(installedExe, ['--hold-ms', '1500'], { stdio: 'ignore', windowsHide: true });
    await waitFor(() => fs.existsSync(logPath) && fs.readFileSync(logPath, 'utf8').includes('1.11.2|'), {
      label: 'initial 1.11.2 launch',
    });

    const prepared = await prepareWindowsDelayedInstall(setup1113, oldChild.pid, {
      profileDir,
      installDir,
      execPath: installedExe,
      processName: 'Grok Bot',
      version: '1.11.3',
    });
    spawn(prepared.command, prepared.args, prepared.spawnOptions).unref();

    const launches = await waitFor(async () => {
      if (fs.existsSync(prepared.cmdScript)) return null;
      const logText = await readFile(logPath, 'utf8').catch(() => '');
      const lines = logText.trim().split(/\r?\n/).filter(Boolean);
      if (!lines.some(line => line.startsWith('1.11.3|'))) return null;
      return lines;
    }, { timeoutMs: 45000, label: '1.11.3 upgrade and auto-restart' });

    assert.equal(launches.some(line => line.startsWith('1.11.3|') && line.endsWith(`|${installedExe}`)), true);
    assert.deepEqual(await readFile(installedAsar), asar1113);
    assert.equal(fs.existsSync(path.join(profileDir, 'updates', 'install-error.json')), false);
    killDummyGrokBot();
  });

  await t.test('3. failed silent installer records install-error.json and automatically relaunches old version', async () => {
    killDummyGrokBot();
    const caseRoot = path.join(workRoot, 'case3');
    const profileDir = path.join(caseRoot, 'RokBot Local');
    const installDir = path.join(caseRoot, 'Programs Root', 'RokBot');
    await mkdir(profileDir, { recursive: true });

    execFileSync(setup1112, ['/S', `/D=${installDir}`], {
      env: { ...process.env, ROKBOT_PROFILE_DIR: profileDir, RB_PROFILE_DIR: profileDir },
      stdio: 'pipe',
    });

    const installedExe = path.join(installDir, 'Grok Bot.exe');
    const logPath = path.join(installDir, 'launched.log');
    const errPath = path.join(profileDir, 'updates', 'install-error.json');

    const oldChild = spawn(installedExe, ['--hold-ms', '1500'], { stdio: 'ignore', windowsHide: true });
    await waitFor(() => fs.existsSync(logPath) && fs.readFileSync(logPath, 'utf8').includes('1.11.2|'), {
      label: 'initial 1.11.2 launch in case3',
    });

    const prepared = await prepareWindowsDelayedInstall(setupBad, oldChild.pid, {
      profileDir,
      installDir,
      execPath: installedExe,
      processName: 'Grok Bot',
      version: '1.11.3',
    });
    spawn(prepared.command, prepared.args, prepared.spawnOptions).unref();

    const result = await waitFor(async () => {
      if (fs.existsSync(prepared.cmdScript)) return null;
      if (!fs.existsSync(errPath)) return null;
      const lines = (await readFile(logPath, 'utf8')).trim().split(/\r?\n/).filter(Boolean);
      if (lines.length < 2) return null;
      const errJson = JSON.parse(await readFile(errPath, 'utf8'));
      return { lines, errJson };
    }, { timeoutMs: 45000, label: 'install-error.json and old client relaunch' });

    assert.equal(result.errJson.version, '1.11.3');
    assert.ok(result.errJson.code);
    assert.match(result.errJson.message, /unexpected payload (layout|path)/i);
    assert.equal(result.lines.filter(l => l.startsWith('1.11.2|')).length >= 2, true);
    killDummyGrokBot();
  });

  await t.test('4. portable applyAsarUpdateAndRestart swaps app.asar, patches exe hash, and auto-restarts', async () => {
    killDummyGrokBot();
    const caseRoot = path.join(workRoot, 'case4');
    const portableDir = path.join(caseRoot, 'Portable RokBot');
    const resourcesDir = path.join(portableDir, 'resources');
    const updatesDir = path.join(caseRoot, 'RokBot Local', 'updates');
    await mkdir(resourcesDir, { recursive: true });
    await mkdir(updatesDir, { recursive: true });

    const portableExe = path.join(portableDir, 'Grok Bot.exe');
    const targetAsar = path.join(resourcesDir, 'app.asar');
    const stagedAsar = path.join(updatesDir, 'staged-1.11.3.asar');
    const logPath = path.join(portableDir, 'launched.log');

    await writeFile(portableExe, bot1112Bytes);
    await writeFile(targetAsar, asar1112);
    await writeFile(stagedAsar, asar1113);

    assert.equal(await isWindowsInstallerManaged({ resourcesDir, execPath: portableExe }), false);
    assert.equal(await canApplyAsarUpdate({ resourcesDir, execPath: portableExe, platform: 'win32' }), true);

    const oldChild = spawn(portableExe, ['--hold-ms', '1500'], { stdio: 'ignore', windowsHide: true });
    await waitFor(() => fs.existsSync(logPath) && fs.readFileSync(logPath, 'utf8').includes('1.11.2|'), {
      label: 'initial portable launch in case4',
    });

    const stageRoot = path.join(updatesDir, `apply-1.11.3-${oldChild.pid}`);
    const errPath = path.join(updatesDir, 'install-error.json');
    let quitCalled = false;
    await applyAsarUpdateAndRestart({
      asarFile: stagedAsar,
      headerSha256: NEXT_ASAR_HEADER_SHA,
      baseHeaderSha256: BASE_ASAR_HEADER_SHA,
      version: '1.11.3',
      resourcesDir,
      execPath: portableExe,
      errorFile: errPath,
      pid: oldChild.pid,
      platform: 'win32',
      quitApp: () => { quitCalled = true; },
    });
    assert.equal(quitCalled, true);

    let lines;
    try {
      lines = await waitFor(async () => {
        if (fs.existsSync(stageRoot)) return null;
        if (!fs.existsSync(logPath)) return null;
        const items = (await readFile(logPath, 'utf8')).trim().split(/\r?\n/).filter(Boolean);
        if (items.length < 2) return null;
        const currentAsar = await readFile(targetAsar).catch(() => null);
        if (!currentAsar || !currentAsar.equals(asar1113)) return null;
        return items;
      }, { timeoutMs: 35000, label: 'portable ASAR swap and auto-restart' });
    } catch (waitErr) {
      const diag = {
        log: await readFile(logPath, 'utf8').catch(() => null),
        asar: await readFile(targetAsar, 'utf8').catch(() => null),
        updatesFiles: fs.existsSync(updatesDir) ? fs.readdirSync(updatesDir) : null,
        installError: await readFile(errPath, 'utf8').catch(() => null),
        stageExists: fs.existsSync(stageRoot),
      };
      throw new Error(`${waitErr.message}; diag=${JSON.stringify(diag)}`);
    }

    assert.equal(lines.length >= 2, true);
    const patchedExeText = (await readFile(portableExe)).toString('latin1');
    assert.equal(patchedExeText.includes(NEXT_ASAR_HEADER_SHA), true);
    assert.equal(patchedExeText.includes(BASE_ASAR_HEADER_SHA), false);
    assert.equal(fs.existsSync(stageRoot), false);
    assert.equal(fs.existsSync(errPath), false);
    killDummyGrokBot();
  });
});
