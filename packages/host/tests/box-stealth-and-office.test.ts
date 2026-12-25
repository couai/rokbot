import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

// Import the pure Node 18 stealth core directly from box/docker/stealth/
const stealthCore = (await import(
  path.join(repoRoot, 'box/docker/stealth/stealth-core.mjs')
)) as {
  parseChromiumVersion: (v: string) => { full: string; major: string };
  deriveLocaleForTimezone: (
    tz: string,
    overrideLang?: string,
    countryCode?: string,
  ) => { locale: string; languages: string[]; acceptLanguage: string };
  pickHardwareConcurrency: (seedHex: string, hostCores?: number) => number;
  buildCoherentUserAgentOverride: (opts: {
    browserVersion: string;
    arch?: string;
    locale?: string;
    acceptLanguage?: string;
    platformVersion?: string;
  }) => {
    userAgent: string;
    acceptLanguage: string;
    platform: string;
    userAgentMetadata: {
      brands: Array<{ brand: string; version: string }>;
      fullVersionList: Array<{ brand: string; version: string }>;
      fullVersion: string;
      platform: string;
      architecture: string;
      bitness: string;
      mobile: boolean;
      wow64: boolean;
    };
  };
  buildStealthInitScript: (opts: {
    languages?: string[];
    hardwareConcurrency?: number;
    platform?: string;
  }) => string;
  mergeCookiesForPersist: (
    seed: Array<Record<string, unknown>>,
    live: Array<Record<string, unknown>>,
    opts?: { nowSec?: number; shrinkMinCookies?: number },
  ) => { action: 'save' | 'restore' | 'noop'; cookies: Array<Record<string, unknown>>; reason: string };
  filterRestorableCookies: (
    seed: Array<Record<string, unknown>>,
    live: Array<Record<string, unknown>>,
    opts?: { nowSec?: number },
  ) => Array<Record<string, unknown>>;
};

describe('Box built-in anti-bot stealth & cookie persistence', () => {
  it('parses Chromium versions cleanly', () => {
    expect(stealthCore.parseChromiumVersion('Chromium 156.0.8078.159 built on Debian GNU/Linux 12')).toEqual({
      full: '156.0.8078.159',
      major: '156',
    });
    expect(stealthCore.parseChromiumVersion('Google Chrome 138.0.7204.96')).toEqual({
      full: '138.0.7204.96',
      major: '138',
    });
  });

  it('derives coherent locale, languages and Accept-Language from timezone and overrides', () => {
    expect(stealthCore.deriveLocaleForTimezone('Asia/Shanghai')).toEqual({
      locale: 'zh-CN',
      languages: ['zh-CN', 'zh', 'en-US', 'en'],
      acceptLanguage: 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    });
    expect(stealthCore.deriveLocaleForTimezone('Asia/Tokyo').locale).toBe('ja-JP');
    expect(stealthCore.deriveLocaleForTimezone('America/Los_Angeles').locale).toBe('en-US');
    expect(stealthCore.deriveLocaleForTimezone('Asia/Shanghai', 'en-GB').locale).toBe('en-GB');
  });

  it('picks deterministic desktop hardwareConcurrency capped by host cores', () => {
    const seed = 'abcdef0123456789'.repeat(4);
    const a = stealthCore.pickHardwareConcurrency(seed, 8);
    const b = stealthCore.pickHardwareConcurrency(seed, 8);
    expect(a).toBe(b);
    expect(a).toBeGreaterThanOrEqual(2);
    expect(a).toBeLessThanOrEqual(8);
    expect(stealthCore.pickHardwareConcurrency(seed, 2)).toBe(2);
  });

  it('builds coherent UA and Sec-CH-UA metadata without HeadlessChrome', () => {
    const x64 = stealthCore.buildCoherentUserAgentOverride({
      browserVersion: '156.0.8078.159',
      arch: 'x64',
      locale: 'zh-CN',
    });
    expect(x64.userAgent).not.toMatch(/HeadlessChrome/i);
    expect(x64.userAgent).toContain('Chrome/156.0.0.0');
    expect(x64.platform).toBe('Linux x86_64');
    expect(x64.userAgentMetadata.architecture).toBe('x86');
    expect(x64.userAgentMetadata.fullVersion).toBe('156.0.8078.159');
    expect(x64.userAgentMetadata.brands.some((b) => b.brand === 'Chromium' && b.version === '156')).toBe(true);

    const arm = stealthCore.buildCoherentUserAgentOverride({
      browserVersion: '156.0.8078.159',
      arch: 'arm64',
      locale: 'zh-CN',
    });
    expect(arm.platform).toBe('Linux aarch64');
    expect(arm.userAgentMetadata.architecture).toBe('arm');
  });

  it('generates minimal stealth init script without fabricating fake WebGL GPU strings', () => {
    const script = stealthCore.buildStealthInitScript({
      languages: ['zh-CN', 'zh', 'en-US'],
      hardwareConcurrency: 4,
      platform: 'Linux aarch64',
    });
    expect(script).toContain('"webdriver"');
    expect(script).toContain('["zh-CN","zh","en-US"]');
    expect(script).toContain('window.chrome');
    expect(script).not.toContain('UNMASKED_RENDERER_WEBGL');
  });

  it('persists cookies with expiry pruning and shrink-guard protection', () => {
    const nowSec = 1_800_000_000;
    const mk = (i: number, expires = nowSec + 3600) => ({
      name: `c${i}`,
      value: `v${i}`,
      domain: '.example.com',
      path: '/',
      expires,
      secure: true,
      httpOnly: true,
    });

    const seed = Array.from({ length: 12 }, (_, i) => mk(i));
    // Empty live jar triggers restore
    const onEmpty = stealthCore.mergeCookiesForPersist(seed, [], { nowSec });
    expect(onEmpty.action).toBe('restore');
    expect(onEmpty.cookies.length).toBe(12);

    // Drastically shrunken live jar triggers shrink-guard restore
    const onShrink = stealthCore.mergeCookiesForPersist(seed, [mk(0)], { nowSec, shrinkMinCookies: 10 });
    expect(onShrink.action).toBe('restore');
    expect(onShrink.reason).toBe('live_jar_shrunk');

    // Identical jar is noop
    const onSame = stealthCore.mergeCookiesForPersist(seed, seed, { nowSec });
    expect(onSame.action).toBe('noop');

    // New cookie triggers save and prunes expired cookies
    const withNewAndExpired = [...seed, mk(99), mk(100, nowSec - 10)];
    const onSave = stealthCore.mergeCookiesForPersist(seed, withNewAndExpired, { nowSec });
    expect(onSave.action).toBe('save');
    expect(onSave.cookies.some((c) => c.name === 'c99')).toBe(true);
    expect(onSave.cookies.some((c) => c.name === 'c100')).toBe(false);

    // filterRestorableCookies returns only missing unexpired cookies
    const restorable = stealthCore.filterRestorableCookies(
      [mk(1), mk(2), mk(3, nowSec - 5)],
      [mk(1)],
      { nowSec },
    );
    expect(restorable.map((c) => c.name)).toEqual(['c2']);
  });
});

describe('Host box-browser CDP stealth guarantees', () => {
  const src = fs.readFileSync(path.join(repoRoot, 'packages/host/src/kernel/box-browser.ts'), 'utf8');

  it('derives CDP port per display for fork isolation', () => {
    expect(src).toContain('9221 + DISP_NUM');
    expect(src).toContain('/home/box/.config/chromium-box/disp-{DISP_NUM}');
    expect(src).toContain('/tmp/rokbot-browser-active-tab-{DISP_NUM}');
  });

  it('only enables Runtime domain inside console op to avoid CDP detection', () => {
    const matches = src.match(/ws\.call\("Runtime\.enable"\)/g) ?? [];
    expect(matches.length).toBe(1);
    const consoleIdx = src.indexOf('if op == "console":');
    const runtimeIdx = src.indexOf('ws.call("Runtime.enable")');
    expect(consoleIdx).toBeGreaterThan(-1);
    expect(runtimeIdx).toBeGreaterThan(consoleIdx);
    expect(runtimeIdx - consoleIdx).toBeLessThan(80);
  });

  it('applies stealth state before navigation and dispatches trusted mouse/text events', () => {
    expect(src).toContain('STEALTH_STATE_PATH = "/run/boxd/stealth-state.json"');
    expect(src).toContain('apply_stealth_state(ws)');
    expect(src).toContain('Input.dispatchMouseEvent');
    expect(src).toContain('Input.insertText');
  });
});

describe('Box Office & Stealth packaging invariants', () => {
  it('bundles Office suite, font substitutes, stealth daemon, and WebRtc policy in box/docker', () => {
    const dockerfile = fs.readFileSync(path.join(repoRoot, 'box/docker/Dockerfile'), 'utf8');
    expect(dockerfile).toContain('libreoffice-writer');
    expect(dockerfile).toContain('poppler-utils');
    expect(dockerfile).toContain('fonts-crosextra-carlito');
    expect(dockerfile).toContain('python-docx');
    expect(dockerfile).toContain('openpyxl');
    expect(dockerfile).toContain('python-pptx');
    expect(dockerfile).toContain('rokbot-office');
    expect(dockerfile).toContain('rokbot-stealth');
    expect(dockerfile).toContain('docker/stealth/*.mjs');

    const policy = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'box/docker/chromium-policy.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(policy.WebRtcIPHandling).toBe('disable_non_proxied_udp');

    const sup = fs.readFileSync(path.join(repoRoot, 'box/docker/supervisord.conf'), 'utf8');
    expect(sup).toContain('[program:stealth-daemon]');
  });
});
