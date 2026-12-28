import React from 'react';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LoginPage } from '@/components/login/LoginPage';
import { applyDocumentLocale, readStoredLocale, resolveLanguage } from '@/lib/theme';
import { useSessionStore } from '@/stores/session-store';

describe('Default locale detection & English fallback', () => {
  const originalLanguages = Object.getOwnPropertyDescriptor(window.navigator, 'languages');
  const originalLanguage = Object.getOwnPropertyDescriptor(window.navigator, 'language');
  const originalRokbot = (window as { rokbot?: unknown }).rokbot;
  const originalRokbotDesktop = (window as { rokbotDesktop?: unknown }).rokbotDesktop;

  const setNavigatorLocales = (languages: string[], language = languages[0] ?? '') => {
    Object.defineProperty(window.navigator, 'languages', {
      configurable: true,
      value: languages,
    });
    Object.defineProperty(window.navigator, 'language', {
      configurable: true,
      value: language,
    });
  };

  const setDesktopSystemLocales = (systemLocales: string[] | undefined) => {
    const mockBridge =
      systemLocales === undefined
        ? undefined
        : {
            version: 1,
            platform: 'linux',
            bootSnapshot: { systemLocales },
            navigation: { onDeepLink: () => () => {} },
          };
    (window as { rokbot?: unknown }).rokbot = mockBridge;
    (window as { rokbotDesktop?: unknown }).rokbotDesktop = mockBridge;
  };

  beforeEach(() => {
    localStorage.clear();
    setDesktopSystemLocales(undefined);
    setNavigatorLocales(['en-US'], 'en-US');
    useSessionStore.setState({
      authenticated: false,
      activeAccount: null,
      accounts: [],
      savedAccounts: [],
      localeMode: 'auto',
      lang: 'en',
    });
    applyDocumentLocale('en');
  });

  afterEach(() => {
    if (originalLanguages) Object.defineProperty(window.navigator, 'languages', originalLanguages);
    if (originalLanguage) Object.defineProperty(window.navigator, 'language', originalLanguage);
    (window as { rokbot?: unknown }).rokbot = originalRokbot;
    (window as { rokbotDesktop?: unknown }).rokbotDesktop = originalRokbotDesktop;
  });

  it('readStoredLocale() defaults to auto and preserves explicit saved locales', () => {
    expect(readStoredLocale()).toBe('auto');

    localStorage.setItem('rb:global:locale', 'zh-CN');
    expect(readStoredLocale()).toBe('zh-CN');

    localStorage.setItem('rb:global:locale', 'en');
    expect(readStoredLocale()).toBe('en');

    localStorage.setItem('rb:global:locale', 'ja');
    expect(readStoredLocale()).toBe('ja');
  });

  it('resolveLanguage(auto) prefers bootSnapshot.systemLocales and falls back to en', () => {
    setNavigatorLocales(['zh-CN'], 'zh-CN');
    setDesktopSystemLocales(['en-US']);
    expect(resolveLanguage('auto')).toBe('en');

    setDesktopSystemLocales(['C']);
    expect(resolveLanguage('auto')).toBe('en');

    setDesktopSystemLocales(['POSIX']);
    expect(resolveLanguage('auto')).toBe('en');

    setDesktopSystemLocales(['zh-CN']);
    expect(resolveLanguage('auto')).toBe('zh-CN');

    setDesktopSystemLocales(['zh-HK']);
    expect(resolveLanguage('auto')).toBe('zh-TW');

    setDesktopSystemLocales(['ja-JP']);
    expect(resolveLanguage('auto')).toBe('ja');

    setDesktopSystemLocales(['eo']);
    expect(resolveLanguage('auto')).toBe('en');

    setDesktopSystemLocales(undefined);
    setNavigatorLocales([], '');
    expect(resolveLanguage('auto')).toBe('en');
  });

  it('renders English welcome copy under C/English locale and Chinese copy under zh-CN', () => {
    setDesktopSystemLocales(['C']);
    const initialMode = readStoredLocale();
    const initialLang = resolveLanguage(initialMode);
    expect(initialMode).toBe('auto');
    expect(initialLang).toBe('en');

    useSessionStore.setState({ localeMode: initialMode, lang: initialLang });
    const { unmount } = render(<LoginPage />);
    const welcomeEn = screen.getByTestId('welcome-stage').textContent ?? '';
    expect(welcomeEn).toContain('Your team of always-on Bots');
    expect(welcomeEn).toContain('Connect to Host');
    expect(welcomeEn).not.toMatch(/[\u4e00-\u9fff]/);
    unmount();

    setDesktopSystemLocales(['zh-CN']);
    const zhLang = resolveLanguage(readStoredLocale());
    expect(zhLang).toBe('zh-CN');
    useSessionStore.setState({ localeMode: 'auto', lang: zhLang });
    render(<LoginPage />);
    const welcomeZh = screen.getByTestId('welcome-stage').textContent ?? '';
    expect(welcomeZh).toContain('开始使用');
  });
});
