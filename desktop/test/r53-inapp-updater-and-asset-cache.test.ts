import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DiskAssetCache,
  isCacheableAssetUrl,
  isImmutableVersionedAvatarUrl,
} from '../src/main/asset-cache.js';
import {
  UpdaterController,
  buildMacAppUpdateScript,
  buildWindowsAsarUpdateScript,
  buildWindowsSilentAsarUpdateVbs,
  buildWindowsSilentZipUpdateVbs,
  buildWindowsZipUpdateScript,
  stageDesktopUpdatePackage,
  toVbsStringExpr,
} from '../src/main/updater.js';
import type { HostBridge } from '../src/main/host-bridge.js';

const tempDirs: string[] = [];
async function makeTmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeTestDelta(base: Buffer, target: Buffer): Buffer {
  const header = Buffer.alloc(44);
  Buffer.from('RBDELTA1', 'ascii').copy(header, 0);
  header.writeBigUInt64BE(BigInt(base.length), 8);
  header.writeBigUInt64BE(BigInt(target.length), 16);
  header.writeUInt32BE(2, 24);
  const copyLen = Math.min(base.length, target.length, 10);
  const insertSlice = target.subarray(copyLen);
  const opCopy = Buffer.alloc(1 + 8 + 4);
  opCopy[0] = 0x01;
  opCopy.writeBigUInt64BE(0n, 1);
  opCopy.writeUInt32BE(copyLen, 9);
  const opInsert = Buffer.alloc(1 + 4 + insertSlice.length);
  opInsert[0] = 0x02;
  opInsert.writeUInt32BE(insertSlice.length, 1);
  insertSlice.copy(opInsert, 5);
  return zlib.gzipSync(Buffer.concat([header, opCopy, opInsert, Buffer.from([0x00])]));
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await fs.rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('r53 DiskAssetCache and in-app RBDELTA1 updater', () => {
  it('caches versioned avatars as immutable and triggers debounced revalidation for unversioned avatars', async () => {
    const dir = await makeTmp('rokbot-r53-cache-');
    const cache = new DiskAssetCache(dir);
    const verUrl = new URL('http://127.0.0.1:4199/avatars/ikun?v=7');
    const unvUrl = new URL('http://127.0.0.1:4199/local/user/avatar');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

    expect(isCacheableAssetUrl(verUrl, 'GET')).toBe(true);
    expect(isCacheableAssetUrl(verUrl, 'POST')).toBe(false);
    expect(isImmutableVersionedAvatarUrl(verUrl)).toBe(true);
    expect(isImmutableVersionedAvatarUrl(unvUrl)).toBe(false);

    expect(await cache.put('acct-1', verUrl, pngBytes, { contentType: 'image/png', immutable: true })).toBe(true);
    const hitVer = await cache.get('acct-1', verUrl);
    expect(hitVer).not.toBeNull();
    expect(hitVer!.bytes.equals(pngBytes)).toBe(true);
    expect(cache.shouldRevalidate('acct-1', verUrl)).toBe(false);
    const respVer = cache.toResponse(hitVer!, true);
    expect(respVer.headers.get('cache-control')).toContain('immutable');
    expect(respVer.headers.get('x-rokbot-asset-cache')).toBe('hit');

    await cache.put('acct-1', unvUrl, pngBytes, { contentType: 'image/png', immutable: false });
    expect(cache.shouldRevalidate('acct-1', unvUrl, 100_000)).toBe(true);
    expect(cache.shouldRevalidate('acct-1', unvUrl, 105_000)).toBe(false);
    expect(cache.shouldRevalidate('acct-1', unvUrl, 140_000)).toBe(true);
  });

  it('stages Windows asar-delta via RBDELTA1 and falls back to asar-full gzip when baseline does not match', async () => {
    const dir = await makeTmp('rokbot-r53-asar-');
    const baseAsar = Buffer.from('ROKBOT-ASAR-V015-PAYLOAD-1234567890');
    const targetAsar = Buffer.from('ROKBOT-ASAR-V016-NEW-PAYLOAD-ABCDEF');
    const deltaBuf = makeTestDelta(baseAsar, targetAsar);
    const gzTarget = zlib.gzipSync(targetAsar);

    const installedAsarPath = path.join(dir, 'app.asar');
    await fs.writeFile(installedAsarPath, baseAsar);

    const manifest = {
      version: '0.1.6',
      sha256: sha256(Buffer.from('dummy-zip')),
      zipUrl: 'https://updates.invalid/full.zip',
      asar: {
        electronVersion: '45.6.0',
        sha256: sha256(targetAsar),
        size: targetAsar.length,
        gzUrl: 'https://updates.invalid/app.asar.gz',
        gzSha256: sha256(gzTarget),
        gzSize: gzTarget.length,
        deltas: [
          {
            fromSha256: sha256(baseAsar),
            sha256: sha256(deltaBuf),
            size: deltaBuf.length,
            url: 'https://updates.invalid/from-asar.rbdelta',
          },
        ],
      },
    };

    const progressEvents: Array<{ updateKind: string; usedDelta: boolean; percent: number }> = [];
    const fetchDeltaMock: typeof fetch = vi.fn(async (input) => {
      const u = String(input);
      if (u.endsWith('.rbdelta')) return new Response(new Uint8Array(deltaBuf), { status: 200 });
      if (u.endsWith('.gz')) return new Response(new Uint8Array(gzTarget), { status: 200 });
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;

    const outDelta = path.join(dir, 'staged-delta.bin');
    const resDelta = await stageDesktopUpdatePackage({
      manifest,
      platform: 'win32',
      currentElectronVersion: '45.6.0',
      installedAsarPath,
      outPath: outDelta,
      fetchImpl: fetchDeltaMock,
      onProgress: (p) => progressEvents.push({ updateKind: p.updateKind, usedDelta: p.usedDelta, percent: p.percent }),
    });
    expect(resDelta.usedDelta).toBe(true);
    expect(resDelta.updateKind).toBe('asar-delta');
    expect((await fs.readFile(outDelta)).equals(targetAsar)).toBe(true);
    expect(progressEvents.some((e) => e.updateKind === 'asar-delta' && e.usedDelta)).toBe(true);

    // Mismatched baseline -> falls back to asar-full gzip
    await fs.writeFile(installedAsarPath, Buffer.from('DIFFERENT-BASELINE'));
    const outGz = path.join(dir, 'staged-gz.bin');
    const resGz = await stageDesktopUpdatePackage({
      manifest,
      platform: 'win32',
      currentElectronVersion: '45.6.0',
      installedAsarPath,
      outPath: outGz,
      fetchImpl: fetchDeltaMock,
    });
    expect(resGz.usedDelta).toBe(true);
    expect(resGz.updateKind).toBe('asar-full');
    expect((await fs.readFile(outGz)).equals(targetAsar)).toBe(true);
  });

  it('UpdaterController downloads in-app without calling onOpenDownload, calls applyUpdate, and exits for relaunch', async () => {
    const dir = await makeTmp('rokbot-r53-ctrl-');
    const baseAsar = Buffer.from('ROKBOT-CTRL-BASE-ASAR-DATA');
    const targetAsar = Buffer.from('ROKBOT-CTRL-NEW-ASAR-DATA-V016');
    const deltaBuf = makeTestDelta(baseAsar, targetAsar);
    const installedAsarPath = path.join(dir, 'app.asar');
    await fs.writeFile(installedAsarPath, baseAsar);

    const onOpenDownload = vi.fn(async () => {});
    const applyUpdate = vi.fn(async () => {});
    const onExitForUpdate = vi.fn();

    const hostBridge = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;
    const ctrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs.json'),
      currentVersion: '0.1.5',
      platform: 'win32',
      hostBridge,
      manifestUrl: 'https://updates.invalid/win.json',
      stagingDir: path.join(dir, 'staging'),
      installedAsarPath,
      currentElectronVersion: '45.6.0',
      onOpenDownload,
      applyUpdate,
      onExitForUpdate,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith('win.json')) {
          return new Response(
            JSON.stringify({
              ok: true,
              version: '0.1.6',
              downloadUrl: 'https://updates.invalid/RokBot-setup.exe',
              asar: {
                electronVersion: '45.6.0',
                sha256: sha256(targetAsar),
                size: targetAsar.length,
                deltas: [
                  {
                    fromSha256: sha256(baseAsar),
                    sha256: sha256(deltaBuf),
                    size: deltaBuf.length,
                    url: 'https://updates.invalid/patch.rbdelta',
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(new Uint8Array(deltaBuf), { status: 200 });
      },
    });

    await ctrl.checkForUpdates();
    await ctrl.installUpdate();

    expect(onOpenDownload).not.toHaveBeenCalled();
    expect(applyUpdate).toHaveBeenCalledTimes(1);
    const callArg = (applyUpdate.mock.calls as unknown as Array<[{ stagedPath: string; updateKind: string; version: string }]>)[0]![0];
    expect(callArg.updateKind).toBe('asar-delta');
    expect(callArg.version).toBe('0.1.6');
    expect(onExitForUpdate).toHaveBeenCalledTimes(1);
  });

  it('builds safe PID-wait, atomic swap, and auto-relaunch scripts for Windows and macOS', () => {
    const winAsar = buildWindowsAsarUpdateScript({
      parentPid: 1234,
      stagedAsarPath: 'C:\\Temp\\staged.asar',
      installDir: 'D:\\software\\rokbot',
      version: '0.1.6',
    });
    expect(winAsar).toContain('chcp 65001');
    expect(winAsar).toContain('PARENT_PID=1234');
    expect(winAsar).toContain('taskkill /F /T /PID %PARENT_PID%');
    expect(winAsar).toContain('app.asar.bak');
    expect(winAsar).toContain('DisplayVersion /t REG_SZ /d "0.1.6"');
    expect(winAsar).toContain('start "" "%EXE%"');

    const winZip = buildWindowsZipUpdateScript({
      parentPid: 5678,
      stagedZipPath: 'C:\\Temp\\update.zip',
      installDir: 'D:\\software\\rokbot',
      extractDir: 'C:\\Temp\\ext',
      baselineZipPath: 'C:\\Data\\baseline.zip',
      version: '0.1.6',
    });
    expect(winZip).toContain('taskkill /F /T /PID %PARENT_PID%');
    expect(winZip).toContain('ExtractToDirectory');
    expect(winZip).toContain('Expand-Archive');
    expect(winZip).toContain('robocopy');
    expect(winZip).toContain('if errorlevel 8 goto update_failed');
    expect(winZip).toContain('start "" "%EXE%"');

    const macScript = buildMacAppUpdateScript({
      parentPid: 9999,
      stagedZipPath: '/tmp/staged.zip',
      targetAppPath: '/Applications/RokBot.app',
      extractDir: '/tmp/extract',
      baselineZipPath: '/tmp/baseline.zip',
    });
    expect(macScript).toContain('kill -0 "$PARENT_PID"');
    expect(macScript).toContain('ditto -xk');
    expect(macScript).toContain('mv "$TARGET" "$PREV"');
    expect(macScript).toContain('open -n "$TARGET"');
  });

  it('builds pure silent Windows VBScript updaters without cmd.exe, tasklist, find /I, ping, or powershell', () => {
    expect(toVbsStringExpr('D:\\应用\\"RokBot"')).toBe('"D:\\" & ChrW(24212) & ChrW(29992) & "\\""RokBot"""');

    const asarVbs = buildWindowsSilentAsarUpdateVbs({
      parentPid: 36328,
      stagedAsarPath: 'C:\\Users\\测试\\staged.asar',
      installDir: 'D:\\software\\RokBot',
      version: '0.1.52',
    });
    expect(asarVbs).toContain('Option Explicit');
    expect(asarVbs).toContain('Win32_Process');
    expect(asarVbs).toContain('Scripting.FileSystemObject');
    expect(asarVbs).toContain('sh.RegWrite');
    expect(asarVbs).toContain('ChrW(');
    expect(asarVbs).toContain('sh.Run """" & exePath & """", 1, False');
    for (const banned of ['cmd.exe', 'tasklist', 'find /I', 'ping ', 'powershell']) {
      expect(asarVbs.toLowerCase()).not.toContain(banned.toLowerCase());
    }

    const zipVbs = buildWindowsSilentZipUpdateVbs({
      parentPid: 36328,
      stagedZipPath: 'C:\\Users\\测试\\update.zip',
      installDir: 'D:\\software\\RokBot',
      extractDir: 'C:\\Temp\\ext',
      baselineZipPath: 'C:\\Data\\baseline.zip',
      version: '0.1.52',
    });
    expect(zipVbs).toContain('Option Explicit');
    expect(zipVbs).not.toMatch(/^On Error Resume Next\r?$/m);
    expect(zipVbs).toContain('Win32_Process');
    expect(zipVbs).toContain('ExtractToDirectory');
    expect(zipVbs).toContain('Expand-Archive');
    expect(zipVbs).toContain('robocopy');
    expect(zipVbs).toContain('Get-AuthenticodeSignature');
    expect(zipVbs).toContain('If psExit = 0 Then');
    expect(zipVbs).toContain('sh.RegWrite');
    expect(zipVbs).toContain('ChrW(');
    expect(zipVbs).not.toContain('Shell.Application');
    expect(zipVbs).not.toContain('CopyHere');
    for (const banned of ['cmd.exe', 'tasklist', 'find /I', 'ping ']) {
      expect(zipVbs.toLowerCase()).not.toContain(banned.toLowerCase());
    }
  });

  it('guards UpdaterController.quitAndInstall and onAppIdle against re-entrant spawning', async () => {
    const dir = await makeTmp('rokbot-r58-guard-');
    const baseAsar = Buffer.from('ROKBOT-GUARD-BASE-ASAR');
    const targetAsar = Buffer.from('ROKBOT-GUARD-NEW-ASAR-V052');
    const deltaBuf = makeTestDelta(baseAsar, targetAsar);
    const installedAsarPath = path.join(dir, 'app.asar');
    await fs.writeFile(installedAsarPath, baseAsar);

    let failOnce = true;
    const applyUpdate = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 15));
      if (failOnce) {
        failOnce = false;
        throw new Error('transient apply failure');
      }
    });
    const onExitForUpdate = vi.fn();
    const hostBridge = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;

    const ctrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs.json'),
      currentVersion: '0.1.51',
      platform: 'win32',
      hostBridge,
      manifestUrl: 'https://updates.invalid/win.json',
      stagingDir: path.join(dir, 'staging'),
      installedAsarPath,
      currentElectronVersion: '45.6.0',
      applyUpdate,
      onExitForUpdate,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith('win.json')) {
          return new Response(
            JSON.stringify({
              ok: true,
              version: '0.1.52',
              downloadUrl: 'https://updates.invalid/RokBot-setup.exe',
              asar: {
                electronVersion: '45.6.0',
                sha256: sha256(targetAsar),
                size: targetAsar.length,
                deltas: [
                  {
                    fromSha256: sha256(baseAsar),
                    sha256: sha256(deltaBuf),
                    size: deltaBuf.length,
                    url: 'https://updates.invalid/patch.rbdelta',
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(new Uint8Array(deltaBuf), { status: 200 });
      },
    });

    await ctrl.setPreferences({ autoUpdateWhenIdle: true });
    await ctrl.checkForUpdates();
    await ctrl.downloadUpdate({ autoInstall: false });

    // First attempt fails -> resets installTriggered so retry can proceed
    await expect(ctrl.quitAndInstall()).rejects.toThrow('transient apply failure');
    expect(onExitForUpdate).not.toHaveBeenCalled();

    // Concurrent calls after retry must only invoke applyUpdate once more
    await Promise.all([ctrl.quitAndInstall(), ctrl.quitAndInstall(), ctrl.onAppIdle()]);
    expect(applyUpdate).toHaveBeenCalledTimes(2);
    expect(onExitForUpdate).toHaveBeenCalledTimes(1);

    // Subsequent idle or quitAndInstall calls must be no-ops
    expect(await ctrl.onAppIdle()).toBe(false);
    await ctrl.quitAndInstall();
    expect(applyUpdate).toHaveBeenCalledTimes(2);
    expect(onExitForUpdate).toHaveBeenCalledTimes(1);
  });
});
