import fs from 'node:fs';
import path from 'node:path';
import {
  LOCALE_BY_CODE,
  isRtlLocale,
  isSimplifiedChinese,
  normalizeLocaleCode,
  type SupportedLocale,
} from '@rokbot/protocol';

export type DesktopLang = SupportedLocale;

const cache = new Map<SupportedLocale, Record<string, string>>();

function findLocalesDir(): string | null {
  const candidates = [
    path.resolve(__dirname, '../../assets/locales'),
    path.resolve(__dirname, '../assets/locales'),
    path.resolve(process.cwd(), 'assets/locales'),
    path.resolve(process.cwd(), 'desktop/assets/locales'),
    ...(process.resourcesPath
      ? [
          path.join(process.resourcesPath, 'app.asar/assets/locales'),
          path.join(process.resourcesPath, 'assets/locales'),
        ]
      : []),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

export function normalizeDesktopLang(raw?: string | null): SupportedLocale {
  return normalizeLocaleCode(raw);
}

export function isDesktopRtl(lang?: string | null): boolean {
  return isRtlLocale(lang);
}

export function getDesktopBcp47(lang?: string | null): string {
  const code = normalizeLocaleCode(lang);
  return LOCALE_BY_CODE[code]?.bcp47 ?? 'en-US';
}

export function loadDesktopLocalePack(raw?: string | null): Record<string, string> {
  const code = normalizeLocaleCode(raw);
  if (code === 'en' || code === 'zh-CN') return {};
  const cached = cache.get(code);
  if (cached) return cached;
  const dir = findLocalesDir();
  if (!dir) {
    cache.set(code, {});
    return {};
  }
  const file = path.join(dir, `${code}.json`);
  if (!fs.existsSync(file)) {
    cache.set(code, {});
    return {};
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>;
    const dict = parsed && typeof parsed === 'object' ? parsed : {};
    cache.set(code, dict);
    return dict;
  } catch {
    cache.set(code, {});
    return {};
  }
}

export function registerDesktopLocalePack(lang: string, dict: Record<string, string>): void {
  cache.set(normalizeLocaleCode(lang), dict);
}

export function tMain(zh: string, en: string, lang?: string | null): string {
  if (!lang) return en;
  if (isSimplifiedChinese(lang)) return zh;
  const code = normalizeLocaleCode(lang);
  if (code === 'zh-CN') return zh;
  if (code === 'en') return en;
  const dict = loadDesktopLocalePack(code);
  const direct = dict[en];
  if (typeof direct === 'string' && direct.length > 0) return direct;
  const unreadMatch = /^(\d+) unread$/.exec(en);
  if (unreadMatch && dict['{0} unread']) {
    return dict['{0} unread'].replace(/\{0\}/g, () => unreadMatch[1]!);
  }
  return en;
}
