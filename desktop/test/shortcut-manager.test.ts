import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MenuItemConstructorOptions } from 'electron';

const setApplicationMenuSpy = vi.fn();

vi.mock('electron', () => ({
  app: { name: 'RokBot' },
  BrowserWindow: {
    getFocusedWindow: () => null,
    getAllWindows: () => [],
  },
  Menu: {
    buildFromTemplate: (tpl: MenuItemConstructorOptions[]) => tpl,
    setApplicationMenu: (menu: unknown) => setApplicationMenuSpy(menu),
  },
  nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
  Tray: vi.fn(),
}));

import { DesktopRuntimeSettingsStore } from '../src/main/desktop-settings.js';
import { defaultSpotlightShortcut } from '../src/main/screen-pick.js';
import {
  DEFAULT_CUA_EMERGENCY_STOP_SHORTCUT,
  GlobalShortcutCoordinator,
  normalizeAccelerator,
  resolveStoredShortcut,
  type GlobalShortcutRegistry,
} from '../src/main/shortcut-manager.js';
import { buildTrayMenuTemplate, installApplicationMenu } from '../src/main/tray-menu.js';

const tmpDirs: string[] = [];

async function makeTempSettingsFile(initialJson?: Record<string, unknown>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-shortcut-mgr-'));
  tmpDirs.push(dir);
  const filePath = path.join(dir, 'desktop-settings.json');
  if (initialJson) {
    await fs.writeFile(filePath, JSON.stringify(initialJson, null, 2), 'utf8');
  }
  return filePath;
}

function makeFakeGlobalShortcut(opts?: {
  busyAccelerators?: string[];
}): GlobalShortcutRegistry & {
  bound: Map<string, () => void>;
  registerCalls: string[];
  unregisterCalls: string[];
} {
  const busy = new Set(opts?.busyAccelerators ?? []);
  const bound = new Map<string, () => void>();
  const registerCalls: string[] = [];
  const unregisterCalls: string[] = [];
  return {
    bound,
    registerCalls,
    unregisterCalls,
    register(accel, cb) {
      registerCalls.push(accel);
      if (busy.has(accel) || bound.has(accel)) {
        return false;
      }
      bound.set(accel, cb);
      return true;
    },
    unregister(accel) {
      unregisterCalls.push(accel);
      bound.delete(accel);
    },
    isRegistered(accel) {
      return bound.has(accel);
    },
  };
}

afterEach(async () => {
  setApplicationMenuSpy.mockClear();
  await Promise.all(tmpDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('DesktopRuntimeSettingsStore shortcut persistence & compatibility', () => {
  it('uses defaults for legacy/missing config, but preserves explicit empty string ("") across reload', async () => {
    const file = await makeTempSettingsFile({
      spellCheckEnabled: true,
      hardwareAccelerationEnabled: true,
    });
    const store = new DesktopRuntimeSettingsStore(file);

    expect(store.getSpotlightShortcut()).toBeUndefined();
    expect(store.getCuaEmergencyStopShortcut()).toBeUndefined();
    expect(resolveStoredShortcut(store.getSpotlightShortcut(), defaultSpotlightShortcut('darwin'))).toBe('Alt+Space');
    expect(resolveStoredShortcut(store.getCuaEmergencyStopShortcut(), DEFAULT_CUA_EMERGENCY_STOP_SHORTCUT)).toBe(
      'CmdOrCtrl+Shift+.',
    );

    // Clear both shortcuts -> stored as '' and remembered across restart
    await store.setSpotlightPrefs({ shortcut: '' });
    await store.setCuaEmergencyStopShortcut('');

    const reloaded = new DesktopRuntimeSettingsStore(file);
    expect(reloaded.getSpotlightShortcut()).toBe('');
    expect(reloaded.getCuaEmergencyStopShortcut()).toBe('');
    expect(resolveStoredShortcut(reloaded.getSpotlightShortcut(), defaultSpotlightShortcut('darwin'))).toBe('');
    expect(resolveStoredShortcut(reloaded.getCuaEmergencyStopShortcut(), DEFAULT_CUA_EMERGENCY_STOP_SHORTCUT)).toBe('');

    // Re-enable custom shortcuts -> persisted across restart
    await reloaded.setSpotlightPrefs({ shortcut: 'CmdOrCtrl+Alt+Space' });
    await reloaded.setCuaEmergencyStopShortcut('CmdOrCtrl+Alt+.');

    const reloaded2 = new DesktopRuntimeSettingsStore(file);
    expect(reloaded2.getSpotlightShortcut()).toBe('CmdOrCtrl+Alt+Space');
    expect(reloaded2.getCuaEmergencyStopShortcut()).toBe('CmdOrCtrl+Alt+.');
  });
});

describe('GlobalShortcutCoordinator registration, unregistration, conflicts & rollback', () => {
  it('registers defaults, unregisters cleanly on clear, and skips registration on startup when cleared', () => {
    const gs = makeFakeGlobalShortcut();
    const onSpotlight = vi.fn();
    const onCua = vi.fn();

    const coord = new GlobalShortcutCoordinator({
      globalShortcut: gs,
      platform: 'darwin',
      getLanguage: () => 'zh-CN',
      onSpotlight,
      onCuaEmergencyStop: onCua,
    });

    coord.registerInitial('Alt+Space', 'CmdOrCtrl+Shift+.');
    expect(gs.isRegistered('Alt+Space')).toBe(true);
    expect(gs.isRegistered('CmdOrCtrl+Shift+.')).toBe(true);

    gs.bound.get('CmdOrCtrl+Shift+.')?.();
    expect(onCua).toHaveBeenCalledTimes(1);

    // Clear CUA shortcut -> really calls globalShortcut.unregister
    const clearCua = coord.setCuaShortcut('');
    expect(clearCua).toEqual({ ok: true, shortcut: '', registered: false });
    expect(gs.unregisterCalls).toContain('CmdOrCtrl+Shift+.');
    expect(gs.isRegistered('CmdOrCtrl+Shift+.')).toBe(false);

    // Clear Spotlight shortcut -> really calls globalShortcut.unregister
    const clearSpot = coord.setSpotlightShortcut('');
    expect(clearSpot).toEqual({ ok: true, shortcut: '', registered: false });
    expect(gs.unregisterCalls).toContain('Alt+Space');
    expect(gs.isRegistered('Alt+Space')).toBe(false);

    // Simulate restart with both cleared -> neither is registered
    const gs2 = makeFakeGlobalShortcut();
    const coord2 = new GlobalShortcutCoordinator({
      globalShortcut: gs2,
      platform: 'win32',
      onSpotlight,
      onCuaEmergencyStop: onCua,
    });
    coord2.registerInitial('', '');
    expect(gs2.registerCalls).toEqual([]);
  });

  it('rejects self-conflicts & built-in app conflicts, and allows reuse after the other slot is cleared', () => {
    const gs = makeFakeGlobalShortcut();
    const coord = new GlobalShortcutCoordinator({
      globalShortcut: gs,
      platform: 'darwin',
      getLanguage: () => 'zh-CN',
      onSpotlight: vi.fn(),
      onCuaEmergencyStop: vi.fn(),
    });
    coord.registerInitial('Alt+Space', 'CmdOrCtrl+Shift+.');

    // Alias conflict: CommandOrControl+Shift+. collides with CmdOrCtrl+Shift+.
    const selfConflict = coord.setSpotlightShortcut('CommandOrControl+Shift+.');
    expect(selfConflict.ok).toBe(false);
    expect(selfConflict.shortcut).toBe('Alt+Space');
    expect(selfConflict.error).toContain('CUA');
    expect(gs.isRegistered('Alt+Space')).toBe(true);

    // Built-in app shortcut conflict: CmdOrCtrl+K
    const builtinConflict = coord.setCuaShortcut('CmdOrCtrl+K');
    expect(builtinConflict.ok).toBe(false);
    expect(builtinConflict.shortcut).toBe('CmdOrCtrl+Shift+.');
    expect(gs.isRegistered('CmdOrCtrl+Shift+.')).toBe(true);

    // Clear CUA shortcut -> now Spotlight CAN claim CmdOrCtrl+Shift+.
    expect(coord.setCuaShortcut('').ok).toBe(true);
    const reuse = coord.setSpotlightShortcut('CmdOrCtrl+Shift+.');
    expect(reuse).toEqual({ ok: true, shortcut: 'CmdOrCtrl+Shift+.', registered: true });
    expect(gs.isRegistered('Alt+Space')).toBe(false);
    expect(gs.isRegistered('CmdOrCtrl+Shift+.')).toBe(true);
  });

  it('rolls back to previous shortcut if OS fails to register new shortcut (e.g. Finder holds Cmd+Shift+.)', () => {
    const gs = makeFakeGlobalShortcut({ busyAccelerators: ['CmdOrCtrl+Shift+.'] });
    const coord = new GlobalShortcutCoordinator({
      globalShortcut: gs,
      platform: 'darwin',
      getLanguage: () => 'en',
      onSpotlight: vi.fn(),
      onCuaEmergencyStop: vi.fn(),
    });

    // Startup fails to register CmdOrCtrl+Shift+. because OS/Finder holds it, but keeps configured value & reports error
    coord.registerInitial('Alt+Space', 'CmdOrCtrl+Shift+.');
    expect(coord.getCuaState()).toEqual({
      shortcut: 'CmdOrCtrl+Shift+.',
      registered: false,
      error: expect.stringContaining('CmdOrCtrl+Shift+.'),
    });

    // User switches CUA shortcut to CmdOrCtrl+Alt+. -> succeeds
    const changed = coord.setCuaShortcut('CmdOrCtrl+Alt+.');
    expect(changed).toEqual({ ok: true, shortcut: 'CmdOrCtrl+Alt+.', registered: true });
    expect(gs.isRegistered('CmdOrCtrl+Alt+.')).toBe(true);

    // Trying to switch back to OS-busy CmdOrCtrl+Shift+. fails and rolls back to CmdOrCtrl+Alt+.
    const failed = coord.setCuaShortcut('CmdOrCtrl+Shift+.');
    expect(failed.ok).toBe(false);
    expect(failed.shortcut).toBe('CmdOrCtrl+Alt+.');
    expect(failed.registered).toBe(true);
    expect(gs.isRegistered('CmdOrCtrl+Alt+.')).toBe(true);
  });

  it('normalizes platform modifiers consistently across darwin, win32, and linux', () => {
    expect(normalizeAccelerator('Option+Space', 'darwin')).toBe('Alt+Space');
    expect(normalizeAccelerator('CommandOrControl+Shift+.', 'darwin')).toBe('CmdOrCtrl+Shift+.');
    expect(normalizeAccelerator('Control+Shift+.', 'win32')).toBe('CmdOrCtrl+Shift+.');
    expect(normalizeAccelerator('Control+Alt+Space', 'linux')).toBe('CmdOrCtrl+Alt+Space');
  });
});

describe('Tray & Application Menu dynamic shortcut accelerators', () => {
  it('omits accelerators from tray and application menu when shortcuts are cleared ("")', () => {
    const tray = buildTrayMenuTemplate(
      {
        status: 'connected',
        language: 'en',
        spotlightShortcut: '',
        cuaEmergencyStopShortcut: '',
      },
      {
        onShowWindow: vi.fn(),
        onMenuCommand: vi.fn(),
        onQuit: vi.fn(),
      },
    );
    const trayQuickAsk = tray.find((i) => i.label === 'Quick Ask');
    const trayCuaStop = tray.find((i) => i.label === 'CUA Emergency Stop');
    expect(trayQuickAsk?.accelerator).toBeUndefined();
    expect(trayCuaStop?.accelerator).toBeUndefined();

    installApplicationMenu(
      vi.fn(),
      vi.fn(),
      undefined,
      undefined,
      undefined,
      undefined,
      'en',
      false,
      { spotlightShortcut: '', cuaEmergencyStopShortcut: '' },
    );
    const template = setApplicationMenuSpy.mock.calls[0]?.[0] as MenuItemConstructorOptions[];
    const viewSub = (template.find((m) => m.label === 'View')?.submenu ?? []) as MenuItemConstructorOptions[];
    expect(viewSub.find((i) => i.label === 'Quick Ask')?.accelerator).toBeUndefined();
    expect(viewSub.find((i) => i.label === 'CUA Emergency Stop')?.accelerator).toBeUndefined();
  });

  it('reflects custom accelerators in tray and application menu', () => {
    const tray = buildTrayMenuTemplate(
      {
        status: 'connected',
        language: 'en',
        spotlightShortcut: 'CmdOrCtrl+Alt+K',
        cuaEmergencyStopShortcut: 'CmdOrCtrl+Alt+.',
      },
      {
        onShowWindow: vi.fn(),
        onMenuCommand: vi.fn(),
        onQuit: vi.fn(),
      },
    );
    expect(tray.find((i) => i.label === 'Quick Ask')?.accelerator).toBe('CmdOrCtrl+Alt+K');
    expect(tray.find((i) => i.label === 'CUA Emergency Stop')?.accelerator).toBe('CmdOrCtrl+Alt+.');
  });
});
