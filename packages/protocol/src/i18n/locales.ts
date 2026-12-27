/**
 * Canonical 38-locale registry matching all languages supported by RokBot.
 */

export type SupportedLocale =
  | 'en'
  | 'zh-CN'
  | 'zh-TW'
  | 'af'
  | 'ar'
  | 'bn'
  | 'cs'
  | 'da'
  | 'de'
  | 'el'
  | 'es'
  | 'fi'
  | 'fr'
  | 'ha'
  | 'he'
  | 'hi'
  | 'hu'
  | 'id'
  | 'it'
  | 'ja'
  | 'ko'
  | 'mr'
  | 'nb'
  | 'nl'
  | 'pl'
  | 'pt'
  | 'pt-PT'
  | 'ru'
  | 'sl'
  | 'sv'
  | 'sw'
  | 'ta'
  | 'te'
  | 'th'
  | 'tr'
  | 'uk'
  | 'ur'
  | 'vi';

/** Backward-compatible locale mode (`'zh'` aliases `'zh-CN'`). */
export type LocaleMode = 'auto' | SupportedLocale | 'zh';

export interface LocaleMeta {
  code: SupportedLocale;
  nativeName: string;
  englishName: string;
  bcp47: string;
  dir: 'ltr' | 'rtl';
}

export const SUPPORTED_LOCALES: readonly LocaleMeta[] = Object.freeze([
  { code: 'zh-CN', nativeName: '简体中文', englishName: 'Chinese (Simplified)', bcp47: 'zh-CN', dir: 'ltr' },
  { code: 'zh-TW', nativeName: '繁體中文', englishName: 'Chinese (Traditional)', bcp47: 'zh-TW', dir: 'ltr' },
  { code: 'en', nativeName: 'English', englishName: 'English', bcp47: 'en-US', dir: 'ltr' },
  { code: 'af', nativeName: 'Afrikaans', englishName: 'Afrikaans', bcp47: 'af-ZA', dir: 'ltr' },
  { code: 'ar', nativeName: 'العربية', englishName: 'Arabic', bcp47: 'ar', dir: 'rtl' },
  { code: 'bn', nativeName: 'বাংলা', englishName: 'Bengali', bcp47: 'bn-BD', dir: 'ltr' },
  { code: 'cs', nativeName: 'Čeština', englishName: 'Czech', bcp47: 'cs-CZ', dir: 'ltr' },
  { code: 'da', nativeName: 'Dansk', englishName: 'Danish', bcp47: 'da-DK', dir: 'ltr' },
  { code: 'de', nativeName: 'Deutsch', englishName: 'German', bcp47: 'de-DE', dir: 'ltr' },
  { code: 'el', nativeName: 'Ελληνικά', englishName: 'Greek', bcp47: 'el-GR', dir: 'ltr' },
  { code: 'es', nativeName: 'Español', englishName: 'Spanish', bcp47: 'es-ES', dir: 'ltr' },
  { code: 'fi', nativeName: 'Suomi', englishName: 'Finnish', bcp47: 'fi-FI', dir: 'ltr' },
  { code: 'fr', nativeName: 'Français', englishName: 'French', bcp47: 'fr-FR', dir: 'ltr' },
  { code: 'ha', nativeName: 'Hausa', englishName: 'Hausa', bcp47: 'ha-NG', dir: 'ltr' },
  { code: 'he', nativeName: 'עברית', englishName: 'Hebrew', bcp47: 'he-IL', dir: 'rtl' },
  { code: 'hi', nativeName: 'हिन्दी', englishName: 'Hindi', bcp47: 'hi-IN', dir: 'ltr' },
  { code: 'hu', nativeName: 'Magyar', englishName: 'Hungarian', bcp47: 'hu-HU', dir: 'ltr' },
  { code: 'id', nativeName: 'Bahasa Indonesia', englishName: 'Indonesian', bcp47: 'id-ID', dir: 'ltr' },
  { code: 'it', nativeName: 'Italiano', englishName: 'Italian', bcp47: 'it-IT', dir: 'ltr' },
  { code: 'ja', nativeName: '日本語', englishName: 'Japanese', bcp47: 'ja-JP', dir: 'ltr' },
  { code: 'ko', nativeName: '한국어', englishName: 'Korean', bcp47: 'ko-KR', dir: 'ltr' },
  { code: 'mr', nativeName: 'मराठी', englishName: 'Marathi', bcp47: 'mr-IN', dir: 'ltr' },
  { code: 'nb', nativeName: 'Norsk bokmål', englishName: 'Norwegian Bokmål', bcp47: 'nb-NO', dir: 'ltr' },
  { code: 'nl', nativeName: 'Nederlands', englishName: 'Dutch', bcp47: 'nl-NL', dir: 'ltr' },
  { code: 'pl', nativeName: 'Polski', englishName: 'Polish', bcp47: 'pl-PL', dir: 'ltr' },
  { code: 'pt', nativeName: 'Português (Brasil)', englishName: 'Portuguese (Brazil)', bcp47: 'pt-BR', dir: 'ltr' },
  { code: 'pt-PT', nativeName: 'Português (Portugal)', englishName: 'Portuguese (Portugal)', bcp47: 'pt-PT', dir: 'ltr' },
  { code: 'ru', nativeName: 'Русский', englishName: 'Russian', bcp47: 'ru-RU', dir: 'ltr' },
  { code: 'sl', nativeName: 'Slovenščina', englishName: 'Slovenian', bcp47: 'sl-SI', dir: 'ltr' },
  { code: 'sv', nativeName: 'Svenska', englishName: 'Swedish', bcp47: 'sv-SE', dir: 'ltr' },
  { code: 'sw', nativeName: 'Kiswahili', englishName: 'Swahili', bcp47: 'sw-KE', dir: 'ltr' },
  { code: 'ta', nativeName: 'தமிழ்', englishName: 'Tamil', bcp47: 'ta-IN', dir: 'ltr' },
  { code: 'te', nativeName: 'తెలుగు', englishName: 'Telugu', bcp47: 'te-IN', dir: 'ltr' },
  { code: 'th', nativeName: 'ไทย', englishName: 'Thai', bcp47: 'th-TH', dir: 'ltr' },
  { code: 'tr', nativeName: 'Türkçe', englishName: 'Turkish', bcp47: 'tr-TR', dir: 'ltr' },
  { code: 'uk', nativeName: 'Українська', englishName: 'Ukrainian', bcp47: 'uk-UA', dir: 'ltr' },
  { code: 'ur', nativeName: 'اردو', englishName: 'Urdu', bcp47: 'ur-PK', dir: 'rtl' },
  { code: 'vi', nativeName: 'Tiếng Việt', englishName: 'Vietnamese', bcp47: 'vi-VN', dir: 'ltr' },
]);

export const SUPPORTED_LOCALE_CODES: readonly SupportedLocale[] = Object.freeze(
  SUPPORTED_LOCALES.map((l) => l.code),
);

export const LOCALE_BY_CODE: Readonly<Record<SupportedLocale, LocaleMeta>> = Object.freeze(
  SUPPORTED_LOCALES.reduce(
    (acc, entry) => {
      acc[entry.code] = entry;
      return acc;
    },
    {} as Record<SupportedLocale, LocaleMeta>,
  ),
);

const LOWER_TO_CODE = new Map<string, SupportedLocale>();
for (const entry of SUPPORTED_LOCALES) {
  LOWER_TO_CODE.set(entry.code.toLowerCase(), entry.code);
}

const RTL_LOCALES = new Set<SupportedLocale>(['ar', 'he', 'ur']);

export function isSupportedLocale(raw: unknown): raw is SupportedLocale {
  return typeof raw === 'string' && Object.prototype.hasOwnProperty.call(LOCALE_BY_CODE, raw);
}

export function isRtlLocale(code: string | null | undefined): boolean {
  if (!code) return false;
  return RTL_LOCALES.has(normalizeLocaleCode(code));
}

export function isSimplifiedChinese(code: string | null | undefined): boolean {
  return code === 'zh-CN' || code === 'zh';
}

export function normalizeLocaleCode(raw?: string | null): SupportedLocale {
  if (!raw || typeof raw !== 'string') return 'en';
  const cleaned = raw.trim().replace(/_/g, '-');
  if (!cleaned) return 'en';
  const lower = cleaned.toLowerCase();

  // Explicit Chinese / regional / legacy aliases
  if (
    lower === 'zh' ||
    lower === 'zh-cn' ||
    lower === 'zh-sg' ||
    lower === 'zh-hans' ||
    lower.startsWith('zh-hans-')
  ) {
    return 'zh-CN';
  }
  if (
    lower === 'zh-tw' ||
    lower === 'zh-hk' ||
    lower === 'zh-mo' ||
    lower === 'zh-hant' ||
    lower.startsWith('zh-hant-')
  ) {
    return 'zh-TW';
  }
  if (lower === 'pt-pt' || lower.startsWith('pt-pt-')) return 'pt-PT';
  if (lower === 'pt' || lower === 'pt-br' || lower.startsWith('pt-br-')) return 'pt';
  if (lower === 'no' || lower === 'nb' || lower === 'nn' || lower.startsWith('nb-') || lower.startsWith('nn-') || lower.startsWith('no-')) {
    return 'nb';
  }
  if (lower === 'iw' || lower.startsWith('iw-')) return 'he';
  if (lower === 'in' || lower.startsWith('in-')) return 'id';

  const exact = LOWER_TO_CODE.get(lower);
  if (exact) return exact;

  const primary = lower.split('-')[0] || '';
  if (primary === 'zh') return 'zh-CN';
  if (primary === 'pt') return 'pt';
  if (primary === 'no' || primary === 'nn') return 'nb';
  if (primary === 'iw') return 'he';
  if (primary === 'in') return 'id';

  const byPrimary = LOWER_TO_CODE.get(primary);
  if (byPrimary) return byPrimary;

  return 'en';
}

export function resolvePreferredLocale(
  mode: string | null | undefined,
  systemLocales?: readonly string[],
): SupportedLocale {
  if (mode && mode !== 'auto') {
    return normalizeLocaleCode(mode);
  }
  if (systemLocales && systemLocales.length > 0) {
    for (const candidate of systemLocales) {
      if (!candidate || typeof candidate !== 'string') continue;
      const cleaned = candidate.trim().replace(/_/g, '-');
      if (!cleaned) continue;
      const normalized = normalizeLocaleCode(cleaned);
      // Accept exact match, Chinese/Norwegian/legacy alias, or primary subtag match
      const primary = cleaned.toLowerCase().split('-')[0] || '';
      if (
        normalized !== 'en' ||
        primary === 'en'
      ) {
        return normalized;
      }
    }
  }
  return 'en';
}

export interface LocalizedReleaseNotesSource {
  releaseNotes?: string | null;
  notes?: string | null;
  releaseNotesZh?: string | null;
  releaseNotesEn?: string | null;
  releaseNotesByLocale?: Record<string, string> | null;
}

const FORBIDDEN_LOCALE_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isChineseLocale(code: string | null | undefined): boolean {
  if (!code || typeof code !== 'string') return false;
  return normalizeLocaleCode(code).startsWith('zh');
}

export function sanitizeReleaseNotesByLocale(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || key.length > 32 || FORBIDDEN_LOCALE_MAP_KEYS.has(key)) continue;
    if (typeof v !== 'string') continue;
    const val = v.trim();
    if (!val) continue;
    out[key] = val;
    count += 1;
    if (count >= 40) break;
  }
  return count > 0 ? out : undefined;
}

function findLocaleMapEntry(
  map: Record<string, string> | undefined,
  normalized: SupportedLocale,
): string | undefined {
  if (!map) return undefined;
  const lowerTarget = normalized.toLowerCase();
  const entries = Object.entries(map);
  for (const [k, v] of entries) {
    if (k.trim().replace(/_/g, '-').toLowerCase() === lowerTarget && v.trim()) {
      return v.trim();
    }
  }
  const primary = lowerTarget.split('-')[0] || '';
  if (primary) {
    for (const [k, v] of entries) {
      const normKey = k.trim().replace(/_/g, '-').toLowerCase();
      if (normKey === primary && v.trim()) {
        return v.trim();
      }
    }
    if (primary === 'zh') {
      for (const [k, v] of entries) {
        if (k.trim().replace(/_/g, '-').toLowerCase() === 'zh-cn' && v.trim()) {
          return v.trim();
        }
      }
    }
    if (primary === 'pt') {
      for (const [k, v] of entries) {
        if (k.trim().replace(/_/g, '-').toLowerCase() === 'pt' && v.trim()) {
          return v.trim();
        }
      }
    }
  }
  return undefined;
}

export function resolveLocalizedReleaseNotes(
  source: LocalizedReleaseNotesSource | null | undefined,
  locale?: string | null,
): string {
  if (!source) return '';
  const pick = (v: string | null | undefined): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim() : undefined;

  const normalized = normalizeLocaleCode(locale);
  const byLocale = sanitizeReleaseNotesByLocale(source.releaseNotesByLocale);
  const fromMap = findLocaleMapEntry(byLocale, normalized);
  if (fromMap) return fromMap;

  const zh = pick(source.releaseNotesZh) ?? findLocaleMapEntry(byLocale, 'zh-CN');
  const en = pick(source.releaseNotesEn) ?? findLocaleMapEntry(byLocale, 'en');
  const fallback = pick(source.releaseNotes) ?? pick(source.notes);

  if (isChineseLocale(normalized)) {
    return zh ?? fallback ?? en ?? '';
  }
  return en ?? fallback ?? zh ?? '';
}

export function parseAcceptLanguageHeader(header: string | null | undefined): SupportedLocale | undefined {
  if (!header || typeof header !== 'string') return undefined;
  const parts = header.split(',');
  const candidates: Array<{ tag: string; q: number; index: number }> = [];
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i]!.trim();
    if (!raw) continue;
    const segments = raw.split(';');
    const tag = (segments[0] ?? '').trim().replace(/_/g, '-');
    if (!tag || tag === '*') continue;
    let q = 1;
    for (let j = 1; j < segments.length; j++) {
      const m = /^q\s*=\s*([0-9.]+)$/i.exec(segments[j]!.trim());
      if (m) {
        const parsed = Number.parseFloat(m[1]!);
        if (Number.isFinite(parsed)) q = Math.max(0, Math.min(1, parsed));
      }
    }
    if (q <= 0) continue;
    candidates.push({ tag, q, index: i });
  }
  candidates.sort((a, b) => b.q - a.q || a.index - b.index);
  for (const cand of candidates) {
    const normalized = normalizeLocaleCode(cand.tag);
    const primary = cand.tag.toLowerCase().split('-')[0] || '';
    if (normalized !== 'en' || primary === 'en') {
      return normalized;
    }
  }
  return undefined;
}
