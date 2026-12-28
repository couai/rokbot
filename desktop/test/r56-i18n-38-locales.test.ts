import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
import { DesktopRuntimeSettingsStore } from '../src/main/desktop-settings.js';
import {
  detectSystemLanguage,
  detectSystemLocales,
  isDesktopRtl,
  normalizeDesktopLang,
  tMain,
} from '../src/main/i18n.js';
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

  it('detects POSIX and OS system locales with English fallback for C/POSIX/unsupported', () => {
    expect(
      detectSystemLocales({
        platform: 'linux',
        env: { LC_ALL: 'C', LANG: 'zh_CN.UTF-8', LANGUAGE: 'zh_CN:en' },
        preferredLanguages: ['zh-CN'],
        appLocale: 'zh-CN',
      }),
    ).toEqual(['en']);
    expect(
      detectSystemLanguage({
        platform: 'linux',
        env: { LC_ALL: 'C', LANG: 'zh_CN.UTF-8' },
      }),
    ).toBe('en');

    expect(
      detectSystemLanguage({
        platform: 'linux',
        env: { LC_ALL: 'POSIX', LANG: 'zh_CN.UTF-8' },
      }),
    ).toBe('en');
    expect(
      detectSystemLanguage({
        platform: 'linux',
        env: { LANG: 'C.UTF-8' },
        preferredLanguages: ['zh-CN'],
      }),
    ).toBe('en');
    expect(
      detectSystemLanguage({
        platform: 'linux',
        env: { LANG: 'zh_CN.UTF-8' },
      }),
    ).toBe('zh-CN');
    expect(
      detectSystemLanguage({
        platform: 'linux',
        env: { LC_MESSAGES: 'zh_CN.UTF-8', LANG: 'en_US.UTF-8' },
      }),
    ).toBe('zh-CN');
    expect(
      detectSystemLocales({
        platform: 'linux',
        env: { LANGUAGE: 'zh_TW:zh_CN:en', LANG: 'en_US.UTF-8' },
      }),
    ).toEqual(['zh-TW', 'zh-CN', 'en', 'en-US']);
    expect(
      detectSystemLanguage({
        platform: 'linux',
        env: { LANGUAGE: 'zh_TW:zh_CN:en', LANG: 'en_US.UTF-8' },
      }),
    ).toBe('zh-TW');
    expect(
      detectSystemLanguage({
        platform: 'linux',
        env: { LANGUAGE: 'zh_CN:en', LANG: 'C' },
      }),
    ).toBe('en');
    expect(
      detectSystemLanguage({
        platform: 'linux',
        env: { LANG: 'ja_JP.UTF-8' },
      }),
    ).toBe('ja');
    expect(
      detectSystemLanguage({
        platform: 'linux',
        env: { LANG: 'eo.UTF-8' },
        preferredLanguages: ['zh-CN'],
      }),
    ).toBe('en');
    expect(
      detectSystemLanguage({
        platform: 'linux',
        env: {},
        preferredLanguages: [],
        appLocale: '',
      }),
    ).toBe('en');
    expect(
      detectSystemLocales({
        platform: 'linux',
        env: {},
        preferredLanguages: ['C', 'zh-CN'],
        appLocale: 'zh-CN',
      }),
    ).toEqual(['en', 'zh-CN']);

    // macOS / Windows use preferredLanguages + appLocale directly
    expect(
      detectSystemLanguage({
        platform: 'darwin',
        env: { LC_ALL: 'C' },
        preferredLanguages: ['zh-Hans-CN', 'en-US'],
        appLocale: 'en-US',
      }),
    ).toBe('zh-CN');
    expect(
      detectSystemLanguage({
        platform: 'win32',
        env: { LANG: 'zh_CN.UTF-8' },
        preferredLanguages: ['de-DE'],
        appLocale: 'en-US',
      }),
    ).toBe('de');
  });

  it('clears persisted explicit language preference on clearLanguage()', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-lang-test-'));
    const settingsPath = path.join(tmpDir, 'desktop-settings.json');
    try {
      const store = new DesktopRuntimeSettingsStore(settingsPath);
      expect(store.getLanguage()).toBeUndefined();

      await store.setLanguage('zh-CN');
      expect(store.getLanguage()).toBe('zh-CN');
      expect(store.get().language).toBe('zh-CN');

      await store.clearLanguage();
      expect(store.getLanguage()).toBeUndefined();
      expect(store.get().language).toBeUndefined();

      const reloaded = new DesktopRuntimeSettingsStore(settingsPath);
      expect(reloaded.getLanguage()).toBeUndefined();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
