import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  UpdaterController,
  applyStagedDesktopUpdate,
  buildLinuxAppImageUpdateScript,
  buildLinuxDebUpdateScript,
  extractLinuxRelaunchArgs,
  resolveLinuxUpdateArtifact,
  stageDesktopUpdatePackage,
  type UpdateManifest,
} from '../src/main/updater.js';
import type { HostBridge } from '../src/main/host-bridge.js';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeTestDelta(base: Buffer, target: Buffer): Buffer {
  const header = Buffer.alloc(44);
  Buffer.from('RBDELTA1', 'ascii').copy(header, 0);
  header.writeBigUInt64BE(BigInt(base.length), 8);
  header.writeBigUInt64BE(BigInt(target.length), 16);
  header.writeUInt32BE(2, 24);
  const copyLen = Math.min(base.length, target.length, 12);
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

describe('Linux in-app auto-update (AppImage delta/full & .deb)', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-linux-upd-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('resolves x64 and arm64 Linux artifacts for both AppImage and .deb installs', () => {
    const manifest: UpdateManifest = {
      version: '0.1.31',
      appImageUrl: 'https://updates.example/x64.AppImage',
      appImageSha256: 'a'.repeat(64),
      appImageSize: 100,
      debUrl: 'https://updates.example/x64.deb',
      debSha256: 'b'.repeat(64),
      debSize: 90,
      arm64: {
        appImageUrl: 'https://updates.example/arm64.AppImage',
        appImageSha256: 'c'.repeat(64),
        appImageSize: 110,
        debUrl: 'https://updates.example/arm64.deb',
        debSha256: 'd'.repeat(64),
        debSize: 95,
      },
    };

    expect(
      resolveLinuxUpdateArtifact(manifest, { arch: 'x64', appImagePath: '/opt/RokBot.AppImage', hasDpkg: true }),
    ).toEqual({
      mode: 'appimage',
      url: 'https://updates.example/x64.AppImage',
      sha256: 'a'.repeat(64),
      size: 100,
    });

    expect(
      resolveLinuxUpdateArtifact(manifest, { arch: 'x64', hasDpkg: true }),
    ).toEqual({
      mode: 'deb',
      url: 'https://updates.example/x64.deb',
      sha256: 'b'.repeat(64),
      size: 90,
    });

    expect(
      resolveLinuxUpdateArtifact(manifest, { arch: 'arm64', appImagePath: '/home/u/RokBot.AppImage', hasDpkg: true }),
    ).toEqual({
      mode: 'appimage',
      url: 'https://updates.example/arm64.AppImage',
      sha256: 'c'.repeat(64),
      size: 110,
    });

    expect(
      resolveLinuxUpdateArtifact(manifest, { arch: 'arm64', hasDpkg: true }),
    ).toEqual({
      mode: 'deb',
      url: 'https://updates.example/arm64.deb',
      sha256: 'd'.repeat(64),
      size: 95,
    });

    expect(
      resolveLinuxUpdateArtifact(manifest, { arch: 'x64', hasDpkg: false }),
    ).toEqual({
      mode: 'appimage',
      url: 'https://updates.example/x64.AppImage',
      sha256: 'a'.repeat(64),
      size: 100,
    });
  });

  it('stages Linux AppImage updates via RBDELTA1 delta when running AppImage matches baseSha256', async () => {
    const dir = await makeTempDir();
    const baseAppImage = Buffer.from('ROKBOT-APPIMAGE-BASE-PAYLOAD-v0.1.30');
    const targetAppImage = Buffer.from('ROKBOT-APPIMAGE-NEW-PAYLOAD-v0.1.31-EXTENDED');
    const deltaBuf = makeTestDelta(baseAppImage, targetAppImage);

    const runningAppImagePath = path.join(dir, 'RokBot.AppImage');
    const outPath = path.join(dir, 'staged-0.1.31.AppImage');
    await fs.writeFile(runningAppImagePath, baseAppImage);

    const manifest: UpdateManifest = {
      version: '0.1.31',
      appImageUrl: 'https://updates.example/RokBot-linux-x64-v0.1.31.AppImage',
      appImageSha256: sha256(targetAppImage),
      appImageSize: targetAppImage.length,
      deltas: [
        {
          format: 'RBDELTA1',
          fromSha256: sha256(baseAppImage),
          sha256: sha256(deltaBuf),
          size: deltaBuf.length,
          url: 'https://updates.example/delta.rbdelta',
        },
      ],
    };

    const fetched: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      fetched.push(url);
      if (url.endsWith('.rbdelta')) {
        return new Response(new Uint8Array(deltaBuf), { status: 200 });
      }
      return new Response(new Uint8Array(targetAppImage), { status: 200 });
    };

    const staged = await stageDesktopUpdatePackage({
      manifest,
      outPath,
      platform: 'linux',
      arch: 'x64',
      appImagePath: runningAppImagePath,
      hasDpkg: true,
      fetchImpl: fetchMock,
    });

    expect(staged.usedDelta).toBe(true);
    expect(staged.updateKind).toBe('appimage-delta');
    expect(staged.sha256).toBe(sha256(targetAppImage));
    expect(fetched).toEqual(['https://updates.example/delta.rbdelta']);
    expect((await fs.readFile(outPath)).equals(targetAppImage)).toBe(true);
  });

  it('stages Linux .deb updates via UpdaterController and passes deb-full + .deb path to applyUpdate', async () => {
    const dir = await makeTempDir();
    const debPayload = Buffer.from('!<arch>\nfake-rokbot-v0.1.31-deb-package-bytes');
    const debSha = sha256(debPayload);

    const manifest: UpdateManifest = {
      ok: true,
      version: '0.1.31',
      appImageUrl: 'https://updates.example/RokBot-linux-x64-v0.1.31.AppImage',
      appImageSha256: '0'.repeat(64),
      debUrl: 'https://updates.example/RokBot-linux-x64-v0.1.31.deb',
      debSha256: debSha,
      debSize: debPayload.length,
    };

    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('linux.json')) {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('.deb')) {
        return new Response(new Uint8Array(debPayload), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const applied: Array<{ stagedPath: string; updateKind: string; version: string }> = [];
    let exited = false;
    const hostBridge = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;

    const controller = new UpdaterController({
      prefsFilePath: path.join(dir, 'updater-prefs.json'),
      userDataDir: dir,
      currentVersion: '0.1.25',
      platform: 'linux',
      arch: 'x64',
      hasDpkg: true,
      hostBridge,
      manifestUrl: 'https://updates.example/linux.json',
      fetchImpl: fetchMock,
      stagingDir: path.join(dir, 'updates'),
      execPath: '/opt/RokBot/rokbot',
      applyUpdate: async (params) => {
        applied.push(params);
      },
      onExitForUpdate: () => {
        exited = true;
      },
    });

    await controller.downloadUpdate({ autoInstall: true });

    expect(applied).toHaveLength(1);
    expect(applied[0]!.updateKind).toBe('deb-full');
    expect(applied[0]!.version).toBe('0.1.31');
    expect(applied[0]!.stagedPath.endsWith('staged-0.1.31.deb')).toBe(true);
    expect((await fs.readFile(applied[0]!.stagedPath)).equals(debPayload)).toBe(true);
    expect(exited).toBe(true);
  });

  it('builds safe Linux AppImage and .deb update scripts and preserves user relaunch flags', () => {
    const flags = extractLinuxRelaunchArgs([
      '/opt/RokBot/rokbot',
      '--password-store=gnome-libsecret',
      '--ozone-platform=x11',
      '--type=renderer',
      '--app-path=/opt/RokBot/resources/app.asar',
      '--inspect=9229',
      '--no-sandbox',
    ]);
    expect(flags).toEqual(['--password-store=gnome-libsecret', '--ozone-platform=x11', '--no-sandbox']);

    const appImageScript = buildLinuxAppImageUpdateScript({
      parentPid: 12345,
      stagedAppImagePath: '/home/u/.config/RokBot/updates/staged-0.1.31.AppImage',
      targetAppImagePath: "/home/u/My Apps/Rok'Bot.AppImage",
      launchArgs: ['--password-store=gnome-libsecret'],
    });
    expect(appImageScript).toContain("TARGET='/home/u/My Apps/Rok'\\''Bot.AppImage'");
    expect(appImageScript).toContain('chmod 755 "$NEW_PATH"');
    expect(appImageScript).toContain('mv -f "$NEW_PATH" "$TARGET"');
    expect(appImageScript).toContain(`nohup "$TARGET" '--password-store=gnome-libsecret' >/dev/null 2>&1 &`);

    const debSudoScript = buildLinuxDebUpdateScript({
      parentPid: 23456,
      stagedDebPath: '/home/u/.config/RokBot/updates/staged-0.1.31.deb',
      execPath: '/opt/RokBot/rokbot',
      elevate: 'sudo',
      launchArgs: ['--password-store=gnome-libsecret'],
    });
    expect(debSudoScript).toContain('if sudo -n dpkg -i "$STAGED" >/dev/null 2>&1; then');
    expect(debSudoScript).toContain(`nohup "$EXEC_PATH" '--password-store=gnome-libsecret' >/dev/null 2>&1 &`);

    const debPkexecScript = buildLinuxDebUpdateScript({
      parentPid: 23456,
      stagedDebPath: '/tmp/staged.deb',
      execPath: '/opt/RokBot/rokbot',
      elevate: 'pkexec',
    });
    expect(debPkexecScript).toContain('if pkexec dpkg -i "$STAGED" >/dev/null 2>&1; then');
  });

  it('rejects cleanly before exiting if AppImage path is missing on Linux', async () => {
    const dir = await makeTempDir();
    await expect(
      applyStagedDesktopUpdate({
        platform: 'linux',
        execPath: '/opt/RokBot/rokbot',
        stagedPath: path.join(dir, 'staged-0.1.31.AppImage'),
        updateKind: 'appimage-full',
        version: '0.1.31',
        parentPid: process.pid,
        stagingDir: dir,
        appImagePath: '',
      }),
    ).rejects.toThrow(/APPIMAGE env missing/);
  });

  it('never falls back to x64 for arm64 or unsupported arches and refuses non-.AppImage downloadUrl fallback', async () => {
    const x64OnlyManifest: UpdateManifest = {
      version: '0.1.31',
      appImageUrl: 'https://updates.example/x64.AppImage',
      appImageSha256: 'a'.repeat(64),
      debUrl: 'https://updates.example/x64.deb',
      debSha256: 'b'.repeat(64),
      downloadUrl: 'https://updates.example/x64.AppImage',
    };

    expect(
      resolveLinuxUpdateArtifact(x64OnlyManifest, { arch: 'arm64', appImagePath: '/opt/RokBot.AppImage', hasDpkg: true }),
    ).toBeNull();
    expect(
      resolveLinuxUpdateArtifact(x64OnlyManifest, { arch: 'riscv64', hasDpkg: true }),
    ).toBeNull();

    const debOnlyManifest: UpdateManifest = {
      version: '0.1.31',
      debUrl: 'https://updates.example/x64.deb',
      debSha256: 'b'.repeat(64),
      downloadUrl: 'https://updates.example/x64.deb',
      url: 'https://updates.example/',
    };
    expect(
      resolveLinuxUpdateArtifact(debOnlyManifest, { arch: 'x64', appImagePath: '/opt/RokBot.AppImage', hasDpkg: true }),
    ).toBeNull();
    expect(
      resolveLinuxUpdateArtifact(debOnlyManifest, { arch: 'x64', hasDpkg: true }),
    ).toEqual({
      mode: 'deb',
      url: 'https://updates.example/x64.deb',
      sha256: 'b'.repeat(64),
      size: 0,
    });

    const dir = await makeTempDir();
    const hostBridge = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;
    const fetchMock: typeof fetch = async () =>
      new Response(JSON.stringify(x64OnlyManifest), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    // arm64 host with x64-only manifest must report available=false and no x64 downloadUrl
    const arm64Controller = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs-arm64.json'),
      userDataDir: dir,
      currentVersion: '0.1.25',
      platform: 'linux',
      arch: 'arm64',
      hasDpkg: true,
      hostBridge,
      manifestUrl: 'https://updates.example/linux.json',
      fetchImpl: fetchMock,
    });
    const arm64Info = await arm64Controller.checkForUpdates();
    expect(arm64Info.available).toBe(false);
    expect(arm64Info.downloadUrl).toBeUndefined();

    // x64 .deb install (hasDpkg=true, no APPIMAGE) must advertise debUrl in checkForUpdates
    const x64DebController = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs-x64.json'),
      userDataDir: dir,
      currentVersion: '0.1.25',
      platform: 'linux',
      arch: 'x64',
      hasDpkg: true,
      hostBridge,
      manifestUrl: 'https://updates.example/linux.json',
      fetchImpl: fetchMock,
    });
    const x64DebInfo = await x64DebController.checkForUpdates();
    expect(x64DebInfo.available).toBe(true);
    expect(x64DebInfo.downloadUrl).toBe('https://updates.example/x64.deb');
  });

  it('requires debSha256 when staging Linux .deb packages', async () => {
    const dir = await makeTempDir();
    const manifest: UpdateManifest = {
      version: '0.1.31',
      debUrl: 'https://updates.example/x64.deb',
    };
    await expect(
      stageDesktopUpdatePackage({
        manifest,
        outPath: path.join(dir, 'staged.deb'),
        platform: 'linux',
        arch: 'x64',
        hasDpkg: true,
        fetchImpl: async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      }),
    ).rejects.toThrow(/missing required debSha256/);
  });
});
