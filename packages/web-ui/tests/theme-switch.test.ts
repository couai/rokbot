import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DESKTOP_BRIDGE_VERSION, type RokBotDesktopBridge } from '@/transport/desktop-bridge';

const colorScheme = Object.assign(new EventTarget(), { matches: false });
let useSessionStore: typeof import('@/stores/session-store').useSessionStore;
let selectEffectiveTheme: typeof import('@/stores/session-store').selectEffectiveTheme;

function reportColorScheme(isDark: boolean): void {
  colorScheme.matches = isDark;
  const change = Object.assign(new Event('change'), { matches: isDark });
  colorScheme.dispatchEvent(change);
}

beforeAll(async () => {
  vi.stubGlobal('matchMedia', () => colorScheme);
  ({ selectEffectiveTheme, useSessionStore } = await import('@/stores/session-store'));
});

afterEach(() => {
  delete window.rokbotDesktop;
  reportColorScheme(false);
  useSessionStore.getState().setAppearance('auto');
});

afterAll(() => vi.unstubAllGlobals());

describe('desktop theme switching', () => {
  it('restores light colors after Electron finishes switching from dark to system', () => {
    const setThemeSource = vi.fn();
    const setTitleBarOverlayTone = vi.fn();
    window.rokbotDesktop = {
      version: DESKTOP_BRIDGE_VERSION,
      window: { setThemeSource, setTitleBarOverlayTone },
    } as unknown as RokBotDesktopBridge;
    const { setAppearance } = useSessionStore.getState();

    setAppearance('dark');
    reportColorScheme(true);
    setAppearance('auto');
    // Chromium continues reporting the forced dark scheme until the main process handles the request.
    reportColorScheme(false);

    const root = document.documentElement;
    expect(root.classList.contains('dark')).toBe(false);
    expect(root.dataset.theme).toBe('light');
    expect(root.style.colorScheme).toBe('light');
    expect(root.style.backgroundColor).toBe('rgb(252, 252, 252)');
    expect(selectEffectiveTheme(useSessionStore.getState())).toBe('light');
    expect(useSessionStore.getState().appearance).toBe('auto');
    expect(setThemeSource.mock.calls).toEqual([['dark'], ['system']]);
    expect(setTitleBarOverlayTone).not.toHaveBeenCalled();

    reportColorScheme(true);
    expect(root.dataset.theme).toBe('dark');
    expect(selectEffectiveTheme(useSessionStore.getState())).toBe('dark');
    expect(setThemeSource).toHaveBeenCalledTimes(2);
  });

  it('respects an explicit light theme even when Chromium reports a dark color scheme', () => {
    const { setAppearance } = useSessionStore.getState();
    setAppearance('dark');
    reportColorScheme(true);
    setAppearance('light');
    reportColorScheme(false);
    reportColorScheme(true);

    const root = document.documentElement;
    expect(root.dataset.theme).toBe('light');
    expect(root.classList.contains('dark')).toBe(false);
    expect(root.style.colorScheme).toBe('light');
    expect(selectEffectiveTheme(useSessionStore.getState())).toBe('light');
  });
});
