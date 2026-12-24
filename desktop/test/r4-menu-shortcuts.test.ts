import { describe, expect, it, vi } from 'vitest';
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

import { installApplicationMenu } from '../src/main/tray-menu.js';

describe('Round 4 B4: Electron Application Menu Zoom & Shortcuts', () => {
  it('registers View zoom roles (resetZoom, zoomIn, zoomOut) and Keyboard Shortcuts (CmdOrCtrl+/) dispatching "shortcuts"', () => {
    setApplicationMenuSpy.mockClear();
    const onMenuCommand = vi.fn();
    installApplicationMenu(onMenuCommand, vi.fn());

    expect(setApplicationMenuSpy).toHaveBeenCalledTimes(1);
    const template = setApplicationMenuSpy.mock.calls[0]?.[0] as MenuItemConstructorOptions[];
    const viewMenu = template.find((m) => m.label === 'View');
    expect(viewMenu).toBeDefined();

    const sub = (viewMenu?.submenu ?? []) as MenuItemConstructorOptions[];
    expect(sub.some((i) => i.role === 'resetZoom')).toBe(true);
    expect(sub.some((i) => i.role === 'zoomIn')).toBe(true);
    expect(sub.some((i) => i.role === 'zoomOut')).toBe(true);

    const shortcutsItem = sub.find((i) => i.label === 'Keyboard Shortcuts');
    expect(shortcutsItem?.accelerator).toBe('CmdOrCtrl+/');
    shortcutsItem?.click?.({} as never, undefined as never, {} as never);
    expect(onMenuCommand).toHaveBeenCalledWith('shortcuts');
  });
});
