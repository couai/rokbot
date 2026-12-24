import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { name: 'RokBot', getLocale: () => 'en-US' },
  BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
  Menu: { buildFromTemplate: (t: unknown) => t, setApplicationMenu: () => {} },
  nativeImage: { createEmpty: () => ({ isEmpty: () => true }), createFromPath: () => ({ isEmpty: () => true }) },
  Tray: class {},
  clipboard: { writeText: () => {} },
}));

import { buildContextMenuDescriptors } from '../src/main/context-menu.js';
import { isDesktopRtl, normalizeDesktopLang, tMain } from '../src/main/i18n.js';
import { buildDockMenuTemplate, buildTrayMenuTemplate, deriveTrayAttentionBots } from '../src/main/tray-menu.js';

describe('Desktop main-process 38-locale support', () => {
  const deps = {
    onShowWindow: () => {},
    onMenuCommand: () => {},
    onQuit: () => {},
  };

  it('normalizes legacy zh and RTL flags accurately', () => {
    expect(normalizeDesktopLang('zh')).toBe('zh-CN');
    expect(normalizeDesktopLang('zh-HK')).toBe('zh-TW');
    expect(normalizeDesktopLang('ja-JP')).toBe('ja');
    expect(isDesktopRtl('ar')).toBe(true);
    expect(isDesktopRtl('he')).toBe(true);
    expect(isDesktopRtl('ur')).toBe(true);
    expect(isDesktopRtl('de')).toBe(false);
  });

  it('localizes tray, dock, context menu and attention bots across languages', () => {
    for (const lang of ['zh', 'zh-CN', 'zh-TW', 'ja', 'ar', 'de', 'en']) {
      const tray = buildTrayMenuTemplate({ status: 'connected', language: lang as never }, deps);
      const dock = buildDockMenuTemplate({ ...deps, language: lang as never });
      const ctx = buildContextMenuDescriptors({ isEditable: true, selectionText: 'hi', language: lang });
      const bots = deriveTrayAttentionBots(
        [{ id: 'a', name: 'Bot', unreadCount: 3 }],
        3,
        lang as never,
      );

      expect(tray.length).toBeGreaterThan(5);
      expect(dock.length).toBeGreaterThan(3);
      expect(ctx.some((i) => i.id === 'copy')).toBe(true);
      expect(bots[0]?.label.length).toBeGreaterThan(0);

      if (lang === 'zh' || lang === 'zh-CN') {
        expect(tMain('设置', 'Settings', lang)).toBe('设置');
        expect(bots[0]?.label).toBe('3 条未读');
      } else if (lang === 'en') {
        expect(tMain('设置', 'Settings', lang)).toBe('Settings');
        expect(bots[0]?.label).toBe('3 unread');
      } else {
        expect(tMain('Quit RokBot', 'Quit RokBot', lang).length).toBeGreaterThan(0);
      }
    }
  });
});
