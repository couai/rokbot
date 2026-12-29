import {
  LOCALE_BY_CODE,
  SUPPORTED_LOCALES,
  SUPPORTED_LOCALE_CODES,
  isRtlLocale,
  isSimplifiedChinese,
  normalizeLocaleCode,
  resolvePreferredLocale,
  type LocaleMeta,
  type LocaleMode,
  type SupportedLocale,
} from '@rokbot/protocol';
import { getDesktopBridge } from '@/transport/desktop-bridge';

export {
  LOCALE_BY_CODE,
  SUPPORTED_LOCALES,
  SUPPORTED_LOCALE_CODES,
  isRtlLocale,
  isSimplifiedChinese,
  normalizeLocaleCode,
  resolvePreferredLocale,
  type LocaleMeta,
  type LocaleMode,
  type SupportedLocale,
};

export type AppearanceMode = 'light' | 'dark' | 'auto';
export type EffectiveTheme = Exclude<AppearanceMode, 'auto'>;
export type UserBubbleAccent = 'monochrome' | 'blue';

export const SYSTEM_DARK_QUERY = '(prefers-color-scheme: dark)';
const APPEARANCE_KEY = 'rb:global:appearance';
const LOCALE_KEY = 'rb:global:locale';
const USER_BUBBLE_ACCENT_KEY = 'rb:global:userBubbleAccent';

export function readStoredUserBubbleAccent(): UserBubbleAccent {
  try {
    const v = localStorage.getItem(USER_BUBBLE_ACCENT_KEY);
    if (v === 'blue' || v === 'monochrome') return v;
  } catch {
    // ignore
  }
  return 'monochrome';
}

export function applyUserBubbleAccent(mode: UserBubbleAccent): void {
  try {
    localStorage.setItem(USER_BUBBLE_ACCENT_KEY, mode);
  } catch {
    // ignore
  }
  if (typeof document !== 'undefined') {
    if (mode === 'blue') {
      document.documentElement.setAttribute('data-user-bubble', 'blue');
    } else {
      document.documentElement.removeAttribute('data-user-bubble');
    }
  }
}

export function readStoredAppearance(): AppearanceMode {
  try {
    const v = localStorage.getItem(APPEARANCE_KEY);
    if (v === 'light' || v === 'dark' || v === 'auto') return v;
  } catch {
    // ignore
  }
  return 'auto';
}

export function readSystemTheme(): EffectiveTheme {
  return typeof window !== 'undefined' && window.matchMedia?.(SYSTEM_DARK_QUERY)?.matches ? 'dark' : 'light';
}

export function applyEffectiveTheme(theme: EffectiveTheme): void {
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.classList.toggle('dark', theme === 'dark');
    root.style.colorScheme = theme;
    root.style.backgroundColor = theme === 'dark' ? '#141414' : '#FCFCFC';
  }
  const desktopWindow = getDesktopBridge()?.window;
  // The native window follows nativeTheme once the main process has applied the preference.
  if (!desktopWindow?.setThemeSource) desktopWindow?.setTitleBarOverlayTone?.(theme);
}

export function applyAppearance(mode: AppearanceMode, theme: EffectiveTheme): void {
  try {
    localStorage.setItem(APPEARANCE_KEY, mode);
  } catch {
    // ignore
  }
  applyEffectiveTheme(theme);
  getDesktopBridge()?.window?.setThemeSource?.(mode === 'auto' ? 'system' : mode);
}

export function readStoredLocale(): LocaleMode {
  try {
    const v = localStorage.getItem(LOCALE_KEY);
    if (v === 'auto') return 'auto';
    if (v && v.trim()) {
      return normalizeLocaleCode(v);
    }
  } catch {
    // ignore
  }
  return 'auto';
}

export function saveLocale(mode: LocaleMode): void {
  const normalized: LocaleMode = mode === 'auto' ? 'auto' : normalizeLocaleCode(mode);
  try {
    localStorage.setItem(LOCALE_KEY, normalized);
  } catch {
    // ignore
  }
}

export function resolveLanguage(mode: LocaleMode): SupportedLocale {
  if (mode === 'auto') {
    const bridgeLocales = getDesktopBridge()?.bootSnapshot?.systemLocales;
    const sysLocales =
      Array.isArray(bridgeLocales) && bridgeLocales.length > 0
        ? bridgeLocales
        : typeof navigator !== 'undefined'
          ? (Array.isArray(navigator.languages) && navigator.languages.length > 0
              ? navigator.languages
              : navigator.language
                ? [navigator.language]
                : [])
          : [];
    return resolvePreferredLocale('auto', sysLocales);
  }
  return normalizeLocaleCode(mode);
}

export function applyDocumentLocale(lang: SupportedLocale): void {
  if (typeof document === 'undefined') return;
  const meta = LOCALE_BY_CODE[lang] ?? LOCALE_BY_CODE['en'];
  document.documentElement.lang = meta.bcp47;
  document.documentElement.dir = meta.dir;
}
