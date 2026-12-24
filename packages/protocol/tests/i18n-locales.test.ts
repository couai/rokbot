import { describe, expect, it } from 'vitest';
import {
  BoxModeSchema,
  ForeverBoxStatusResponseSchema,
  LOCALE_BY_CODE,
  SUPPORTED_LOCALES,
  SUPPORTED_LOCALE_CODES,
  isRtlLocale,
  isSimplifiedChinese,
  isSupportedLocale,
  normalizeLocaleCode,
  resolvePreferredLocale,
} from '../src/index.js';

const EXPECTED_38_CODES = [
  'af', 'ar', 'bn', 'cs', 'da', 'de', 'el', 'en', 'es', 'fi',
  'fr', 'ha', 'he', 'hi', 'hu', 'id', 'it', 'ja', 'ko', 'mr',
  'nb', 'nl', 'pl', 'pt', 'pt-PT', 'ru', 'sl', 'sv', 'sw', 'ta',
  'te', 'th', 'tr', 'uk', 'ur', 'vi', 'zh-CN', 'zh-TW',
];

describe('38-locale registry & BoxMode schemas', () => {
  it('exposes exactly the 38 supported RokBot locales with metadata and RTL flags', () => {
    expect(SUPPORTED_LOCALES).toHaveLength(38);
    expect([...SUPPORTED_LOCALE_CODES].sort()).toEqual([...EXPECTED_38_CODES].sort());

    for (const code of EXPECTED_38_CODES) {
      expect(isSupportedLocale(code)).toBe(true);
      const meta = LOCALE_BY_CODE[code as keyof typeof LOCALE_BY_CODE];
      expect(meta.nativeName.length).toBeGreaterThan(0);
      expect(meta.englishName.length).toBeGreaterThan(0);
      expect(meta.bcp47.length).toBeGreaterThan(0);
    }

    expect(isRtlLocale('ar')).toBe(true);
    expect(isRtlLocale('he')).toBe(true);
    expect(isRtlLocale('ur')).toBe(true);
    expect(isRtlLocale('en')).toBe(false);
    expect(isRtlLocale('zh-CN')).toBe(false);
    expect(isRtlLocale('ja')).toBe(false);

    expect(isSimplifiedChinese('zh')).toBe(true);
    expect(isSimplifiedChinese('zh-CN')).toBe(true);
    expect(isSimplifiedChinese('zh-TW')).toBe(false);
    expect(isSimplifiedChinese('en')).toBe(false);
  });

  it('normalizes legacy and regional locale aliases cleanly', () => {
    expect(normalizeLocaleCode('zh')).toBe('zh-CN');
    expect(normalizeLocaleCode('zh-Hans')).toBe('zh-CN');
    expect(normalizeLocaleCode('zh-Hans-CN')).toBe('zh-CN');
    expect(normalizeLocaleCode('zh-SG')).toBe('zh-CN');
    expect(normalizeLocaleCode('zh-HK')).toBe('zh-TW');
    expect(normalizeLocaleCode('zh-Hant')).toBe('zh-TW');
    expect(normalizeLocaleCode('zh_TW')).toBe('zh-TW');
    expect(normalizeLocaleCode('pt-BR')).toBe('pt');
    expect(normalizeLocaleCode('pt-PT')).toBe('pt-PT');
    expect(normalizeLocaleCode('no')).toBe('nb');
    expect(normalizeLocaleCode('nn')).toBe('nb');
    expect(normalizeLocaleCode('iw')).toBe('he');
    expect(normalizeLocaleCode('in')).toBe('id');
    expect(normalizeLocaleCode('xx-ZZ')).toBe('en');

    expect(resolvePreferredLocale('auto', ['ja-JP', 'en-US'])).toBe('ja');
    expect(resolvePreferredLocale('auto', ['ar-SA'])).toBe('ar');
    expect(resolvePreferredLocale('auto', ['zh-HK'])).toBe('zh-TW');
    expect(resolvePreferredLocale('zh', ['en-US'])).toBe('zh-CN');
  });

  it('validates BoxModeSchema and extended ForeverBoxStatusResponseSchema', () => {
    expect(BoxModeSchema.parse('remote')).toBe('remote');
    expect(BoxModeSchema.parse('host')).toBe('host');
    expect(BoxModeSchema.parse('none')).toBe('none');
    expect(BoxModeSchema.safeParse('invalid').success).toBe(false);

    const parsed = ForeverBoxStatusResponseSchema.parse({
      agentId: 'main',
      state: 'running',
      mode: 'host',
      workspaceRoot: '/tmp/ws',
      hostname: 'my-host',
      guiAvailable: false,
      vncAvailable: false,
      vncUrl: '',
      windows: [],
    });
    expect(parsed.mode).toBe('host');
    expect(parsed.workspaceRoot).toBe('/tmp/ws');
    expect(parsed.hostname).toBe('my-host');
    expect(parsed.guiAvailable).toBe(false);
    expect(parsed.vncAvailable).toBe(false);
  });
});
