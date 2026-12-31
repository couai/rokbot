import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { MenuItemConstructorOptions } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { setContextMenuSpy, buildFromTemplateSpy } = vi.hoisted(() => ({
  setContextMenuSpy: vi.fn(),
  buildFromTemplateSpy: vi.fn((tpl: MenuItemConstructorOptions[]) => tpl),
}));

vi.mock('electron', () => {
  class MockTray {
    setToolTip = vi.fn();
    setImage = vi.fn();
    setTitle = vi.fn();
    setContextMenu = setContextMenuSpy;
    on = vi.fn();
    isDestroyed = vi.fn(() => false);
    destroy = vi.fn();
  }

  return {
    app: { name: 'RokBot' },
    BrowserWindow: {
      getFocusedWindow: () => null,
      getAllWindows: () => [],
    },
    Menu: {
      buildFromTemplate: buildFromTemplateSpy,
      setApplicationMenu: vi.fn(),
    },
    nativeImage: {
      createEmpty: () => ({ isEmpty: () => true }),
      createFromPath: () => ({ isEmpty: () => true, resize: () => ({ isEmpty: () => true }), setTemplateImage: vi.fn() }),
    },
    Tray: MockTray,
  };
});

import type { HostBridge } from '../src/main/host-bridge.js';
import { createTrayController, type TrayAndMenuDeps } from '../src/main/tray-menu.js';
import { UpdaterController } from '../src/main/updater.js';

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
  setContextMenuSpy.mockClear();
  buildFromTemplateSpy.mockClear();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    await fs.rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('w20 UpdaterController & TrayController hardening', () => {
  it('guards checkForUpdates against clobbering active downloading, verifying, and installing states', async () => {
    const dir = await makeTmp('rokbot-w20-inflight-');
    const baseAsar = Buffer.from('ROKBOT-W20-BASE-ASAR-PAYLOAD');
    const targetAsar = Buffer.from('ROKBOT-W20-TARGET-ASAR-V020');
    const deltaBuf = makeTestDelta(baseAsar, targetAsar);
    const installedAsarPath = path.join(dir, 'app.asar');
    await fs.writeFile(installedAsarPath, baseAsar);

    let manifestFetches = 0;
    let releaseDelta!: () => void;
    const deltaGate = new Promise<void>((resolve) => {
      releaseDelta = resolve;
    });
    let releaseInstall!: () => void;
    const installGate = new Promise<void>((resolve) => {
      releaseInstall = resolve;
    });

    const statuses: string[] = [];
    const hostBridge = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;

    const ctrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs.json'),
      currentVersion: '0.1.9',
      platform: 'win32',
      hostBridge,
      manifestUrl: 'https://updates.invalid/win.json',
      stagingDir: path.join(dir, 'staging'),
      installedAsarPath,
      currentElectronVersion: '45.6.0',
      applyUpdate: async () => {
        await installGate;
      },
      onExitForUpdate: vi.fn(),
      onStateChange: (info) => {
        if (info.status) statuses.push(info.status);
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('win.json')) {
          manifestFetches += 1;
          return new Response(
            JSON.stringify({
              ok: true,
              version: '0.2.0',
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
        await deltaGate;
        return new Response(new Uint8Array(deltaBuf), { status: 200 });
      },
    });

    await ctrl.checkForUpdates();
    expect(manifestFetches).toBe(1);

    statuses.length = 0;
    const dlPromise = ctrl.downloadUpdate({ autoInstall: false });
    await vi.waitFor(() => expect(ctrl.getState().status).toBe('downloading'));

    // Mid-download checkForUpdates must return current downloading state without resetting to 'checking'
    const midDownloadCheck = await ctrl.checkForUpdates();
    expect(midDownloadCheck.status).toBe('downloading');
    expect(manifestFetches).toBe(1);
    expect(statuses).not.toContain('checking');

    releaseDelta();
    await dlPromise;
    expect(ctrl.getState().status).toBe('downloaded');

    // Mid-install checkForUpdates must return 'installing' without resetting to 'checking'
    statuses.length = 0;
    const installPromise = ctrl.quitAndInstall();
    await vi.waitFor(() => expect(ctrl.getState().status).toBe('installing'));

    const midInstallCheck = await ctrl.checkForUpdates();
    expect(midInstallCheck.status).toBe('installing');
    expect(manifestFetches).toBe(1);
    expect(statuses).not.toContain('checking');

    releaseInstall();
    await installPromise;

    // Post-installTriggered checkForUpdates must also return immediately without resetting to 'checking'
    const postInstallCheck = await ctrl.checkForUpdates();
    expect(postInstallCheck.status).toBe('installing');
    expect(manifestFetches).toBe(1);
  });

  it('guards checkForUpdates when status is explicitly verifying without clobbering', async () => {
    const dir = await makeTmp('rokbot-w20-verifying-');
    let manifestFetches = 0;
    const hostBridge = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;

    const ctrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs.json'),
      currentVersion: '0.1.9',
      platform: 'win32',
      hostBridge,
      manifestUrl: 'https://updates.invalid/win.json',
      fetchImpl: async () => {
        manifestFetches += 1;
        return new Response(JSON.stringify({ ok: true, version: '0.2.0' }), { status: 200 });
      },
    });

    (ctrl as unknown as { status: string }).status = 'verifying';
    const res = await ctrl.checkForUpdates();
    expect(res.status).toBe('verifying');
    expect(manifestFetches).toBe(0);
  });

  it('preserves downloaded state and restartDismissed for same version on disk, and resets cleanly on newer version or missing staged file', async () => {
    const dir = await makeTmp('rokbot-w20-downloaded-');
    const baseAsar = Buffer.from('ROKBOT-W20-DL-BASE-ASAR');
    const targetAsar = Buffer.from('ROKBOT-W20-DL-TARGET-ASAR-V020');
    const deltaBuf = makeTestDelta(baseAsar, targetAsar);
    const installedAsarPath = path.join(dir, 'app.asar');
    await fs.writeFile(installedAsarPath, baseAsar);

    let remoteVersion = '0.2.0';
    let failManifest = false;
    const hostBridge = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;

    const ctrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs.json'),
      currentVersion: '0.1.9',
      platform: 'win32',
      hostBridge,
      manifestUrl: 'https://updates.invalid/win.json',
      stagingDir: path.join(dir, 'staging'),
      installedAsarPath,
      currentElectronVersion: '45.6.0',
      applyUpdate: vi.fn(async () => {}),
      onExitForUpdate: vi.fn(),
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('win.json')) {
          if (failManifest) {
            throw new Error('offline');
          }
          return new Response(
            JSON.stringify({
              ok: true,
              version: remoteVersion,
              notes: `Notes for ${remoteVersion}`,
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
    const downloaded = await ctrl.downloadUpdate({ autoInstall: false });
    expect(downloaded.status).toBe('downloaded');
    expect(downloaded.stagedPath).toBeTruthy();
    expect(downloaded.usedDelta).toBe(true);
    expect(downloaded.updateKind).toBe('asar-delta');

    ctrl.dismissRestart();
    expect(ctrl.isRestartDismissed()).toBe(true);

    // Same version & stagedPath present on disk -> preserve downloaded, stagedPath, usedDelta, updateKind, restartDismissed
    const recheckedSame = await ctrl.checkForUpdates();
    expect(recheckedSame.status).toBe('downloaded');
    expect(recheckedSame.latestVersion).toBe('0.2.0');
    expect(recheckedSame.stagedPath).toBe(downloaded.stagedPath);
    expect(recheckedSame.usedDelta).toBe(true);
    expect(recheckedSame.updateKind).toBe('asar-delta');
    expect(ctrl.isRestartDismissed()).toBe(true);
    expect(await ctrl.onAppIdle()).toBe(false);

    // Transient manifest fetch failure while stagedPath exists -> still preserve downloaded
    failManifest = true;
    const offlineRecheck = await ctrl.checkForUpdates();
    expect(offlineRecheck.status).toBe('downloaded');
    expect(offlineRecheck.stagedPath).toBe(downloaded.stagedPath);
    failManifest = false;

    // Manifest points to a newer version -> reset cleanly to 'available' and clear staged metadata
    remoteVersion = '0.3.0';
    const recheckedNewer = await ctrl.checkForUpdates();
    expect(recheckedNewer.status).toBe('available');
    expect(recheckedNewer.latestVersion).toBe('0.3.0');
    expect(recheckedNewer.stagedPath).toBeUndefined();
    expect(recheckedNewer.usedDelta).toBeUndefined();
    expect(recheckedNewer.updateKind).toBeUndefined();
    expect(ctrl.isRestartDismissed()).toBe(false);

    // Re-download 0.3.0 (using same test payload for staging test), then delete stagedPath on disk
    remoteVersion = '0.2.0';
    await ctrl.checkForUpdates();
    const redownloaded = await ctrl.downloadUpdate({ autoInstall: false });
    expect(redownloaded.status).toBe('downloaded');
    await fs.unlink(redownloaded.stagedPath!);

    const afterMissingFile = await ctrl.checkForUpdates();
    expect(afterMissingFile.status).toBe('available');
    expect(afterMissingFile.stagedPath).toBeUndefined();
    expect(afterMissingFile.usedDelta).toBeUndefined();
    expect(afterMissingFile.updateKind).toBeUndefined();
  });

  it('rebuilds tray menu immediately when isAdmin, desktopMountVisible, or spotlightShortcut changes', () => {
    const deps: TrayAndMenuDeps = {
      iconPath: '/tmp/tray.png',
      onShowWindow: vi.fn(),
      onToggleSpotlight: vi.fn(),
      onToggleDesktopMount: vi.fn(),
      onCheckForUpdates: vi.fn(),
      onMenuCommand: vi.fn(),
      onOpenHostAdmin: vi.fn(),
      onQuit: vi.fn(),
    };

    const trayCtrl = createTrayController(deps);
    expect(setContextMenuSpy).toHaveBeenCalledTimes(1);

    const initialMenu = setContextMenuSpy.mock.calls[0]![0] as MenuItemConstructorOptions[];
    expect(initialMenu.some((item) => item.label === 'Open Host Admin Console')).toBe(false);
    expect(initialMenu.find((item) => item.label === 'Show Bot on Desktop')?.checked).toBe(false);
    expect(initialMenu.find((item) => item.label === 'Quick Ask')?.accelerator).toBe(
      process.platform === 'linux' ? 'Control+Alt+Space' : 'Alt+Space',
    );

    // Async account resolution flips isAdmin -> must rebuild tray menu
    trayCtrl.updateState({ isAdmin: true });
    expect(setContextMenuSpy).toHaveBeenCalledTimes(2);
    const adminMenu = setContextMenuSpy.mock.calls[1]![0] as MenuItemConstructorOptions[];
    expect(adminMenu.some((item) => item.label === 'Open Host Admin Console')).toBe(true);

    // Toggling Desktop Mount visibility -> must rebuild tray menu
    trayCtrl.updateState({ desktopMountVisible: true });
    expect(setContextMenuSpy).toHaveBeenCalledTimes(3);
    const mountMenu = setContextMenuSpy.mock.calls[2]![0] as MenuItemConstructorOptions[];
    const mountItem = mountMenu.find((item) => item.label === 'Hide Bot from Desktop');
    expect(mountItem).toBeDefined();
    expect(mountItem?.checked).toBe(true);

    // Updating Spotlight shortcut -> must rebuild tray menu
    trayCtrl.updateState({ spotlightShortcut: 'CommandOrControl+Shift+Space' });
    expect(setContextMenuSpy).toHaveBeenCalledTimes(4);
    const shortcutMenu = setContextMenuSpy.mock.calls[3]![0] as MenuItemConstructorOptions[];
    expect(shortcutMenu.find((item) => item.label === 'Quick Ask')?.accelerator).toBe(
      'CommandOrControl+Shift+Space',
    );

    // Identical state update -> must NOT spuriously rebuild tray menu
    trayCtrl.updateState({
      isAdmin: true,
      desktopMountVisible: true,
      spotlightShortcut: 'CommandOrControl+Shift+Space',
    });
    expect(setContextMenuSpy).toHaveBeenCalledTimes(4);

    trayCtrl.destroy();
  });
});
