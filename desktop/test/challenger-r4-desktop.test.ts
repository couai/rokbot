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

describe('Challenger R4 Desktop Menu Probes (B4)', () => {
  it('verifies View menu zoom roles, shortcuts accelerator, and navigation/control commands', () => {
    setApplicationMenuSpy.mockClear();
    const received: string[] = [];
    installApplicationMenu((cmd) => received.push(cmd), vi.fn());

    const template = setApplicationMenuSpy.mock.calls[0]?.[0] as MenuItemConstructorOptions[];
    const viewMenu = template.find((m) => m.label === 'View');
    const sub = (viewMenu?.submenu ?? []) as MenuItemConstructorOptions[];

    expect(sub.find((i) => i.role === 'resetZoom')).toBeDefined();
    expect(sub.find((i) => i.role === 'zoomIn')).toBeDefined();
    expect(sub.find((i) => i.role === 'zoomOut')).toBeDefined();

    const shortcuts = sub.find((i) => i.label === 'Keyboard Shortcuts');
    expect(shortcuts?.accelerator).toBe('CmdOrCtrl+/');
    shortcuts?.click?.({} as never, undefined as never, {} as never);
    expect(received).toContain('shortcuts');

    const prevChat = sub.find((i) => i.label === 'Previous Conversation');
    const nextChat = sub.find((i) => i.label === 'Next Conversation');
    const stopRun = sub.find((i) => i.label === 'Stop Run');
    expect(prevChat?.accelerator).toBe('CmdOrCtrl+[');
    expect(nextChat?.accelerator).toBe('CmdOrCtrl+]');
    expect(stopRun?.accelerator).toBe('CmdOrCtrl+.');
  });
});
