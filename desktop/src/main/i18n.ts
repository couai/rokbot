import fs from 'node:fs';
import path from 'node:path';
import {
  LOCALE_BY_CODE,
  isRtlLocale,
  isSimplifiedChinese,
  normalizeLocaleCode,
  resolvePreferredLocale,
  type SupportedLocale,
} from '@rokbot/protocol';

export type DesktopLang = SupportedLocale;

export interface SystemLocaleDetectionOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  preferredLanguages?: readonly string[];
  appLocale?: string | null;
}

function parsePosixLocaleToken(raw: string): { isC: boolean; tag?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { isC: false };
  const withoutModifier = trimmed.split('@')[0]?.trim() ?? '';
  const base = withoutModifier.split('.')[0]?.trim() ?? '';
  if (!base) return { isC: false };
  const lower = base.toLowerCase();
  if (lower === 'c' || lower === 'posix') return { isC: true };
  return { isC: false, tag: base.replace(/_/g, '-') };
}

function dedupePreserveOrder(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function detectSystemLocales(opts: SystemLocaleDetectionOptions = {}): string[] {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const osCandidates = [...(opts.preferredLanguages ?? []), ...(opts.appLocale ? [opts.appLocale] : [])];

  if (platform !== 'darwin' && platform !== 'win32') {
    const lcAllRaw = env.LC_ALL?.trim() ?? '';
    if (lcAllRaw) {
      const parsed = parsePosixLocaleToken(lcAllRaw);
      if (parsed.isC) return ['en'];
      if (parsed.tag) return [parsed.tag];
    }

    const effectiveRaw = env.LC_MESSAGES?.trim() || env.LANG?.trim() || '';
    const effectiveParsed = effectiveRaw ? parsePosixLocaleToken(effectiveRaw) : null;
    if (effectiveParsed?.isC) {
      return ['en'];
    }

    const envCandidates: string[] = [];
    const languageListRaw = env.LANGUAGE?.trim() ?? '';
    if (languageListRaw) {
      for (const part of languageListRaw.split(':')) {
        const parsed = parsePosixLocaleToken(part);
        if (parsed.isC) {
          envCandidates.push('en');
          break;
        }
        if (parsed.tag) envCandidates.push(parsed.tag);
      }
    }
    if (effectiveParsed?.tag) {
      envCandidates.push(effectiveParsed.tag);
    }
    if (envCandidates.length > 0) {
      return dedupePreserveOrder(envCandidates);
    }
  }

  const cleaned: string[] = [];
  for (const raw of osCandidates) {
    if (!raw || typeof raw !== 'string') continue;
    const parsed = parsePosixLocaleToken(raw);
    if (parsed.isC) {
      cleaned.push('en');
    } else if (parsed.tag) {
      cleaned.push(parsed.tag);
    }
  }
  const deduped = dedupePreserveOrder(cleaned);
  return deduped.length > 0 ? deduped : ['en'];
}

export function detectSystemLanguage(opts: SystemLocaleDetectionOptions = {}): DesktopLang {
  return resolvePreferredLocale('auto', detectSystemLocales(opts));
}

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
