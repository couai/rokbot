import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { autoCompactionThreshold } from '../src/kernel/compaction.js';
import { ADMIN_HTML } from '../src/server/admin-ui.js';
import { ADMIN_UI_PAGES_CAPABILITIES_JS } from '../src/server/admin-ui-pages-capabilities.js';
import { ADMIN_UI_CAP_MODELS_EVENTS_ROUTING_JS } from '../src/server/admin-ui/capabilities/models-events-routing.js';
import { ADMIN_UI_CAP_MODELS_MODALS_CONFIG_JS } from '../src/server/admin-ui/capabilities/models-modals-config.js';
import { ADMIN_UI_CAP_MODELS_PAGE_JS } from '../src/server/admin-ui/capabilities/models-page.js';
import { ADMIN_UI_CAP_SHARED_JS } from '../src/server/admin-ui/capabilities/shared.js';
import { createHostServer } from '../src/server/app.js';

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function adminLogin(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/admin/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
    body: JSON.stringify({ username: 'admin', password: 'test-password-123' }),
  });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

type PublicConfig = {
  providers: Array<Record<string, unknown>>;
  profiles: Array<{ id: string; contextMode?: string; summaryThresholdTokens?: number }>;
  defaultRoute: { profileId: string; effort: string; fallbacks: unknown[] };
  compaction?: { defaults?: { mode?: string; thresholdTokens?: number } };
};

describe('admin API for global compaction defaults', () => {
  it('PATCH /model/compaction-defaults persists, is exposed in the public config, and takes effect immediately', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-'));
    tmpDirs.push(dataDir);
    const prevEnv = process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC;
    process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC = '1';
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', password: 'test-password-123' });
    await server.start(false);
    try {
      const baseUrl = server.url;
      const cookie = await adminLogin(baseUrl);
      const headers = { 'Content-Type': 'application/json', Cookie: cookie, 'x-rokbot-csrf': '1' };

      const init = (await (await fetch(`${baseUrl}/admin/api/model`, { headers: { Cookie: cookie } })).json()) as {
        config: PublicConfig;
      };
      // One profile saved without contextMode (legacy) and one explicit auto.
      init.config.providers.push({
        id: 'prov-main', name: 'Main', apiFormat: 'openai', baseUrl: 'https://llm.example/v1', apiKey: 'sk-test-123',
      });
      init.config.profiles.push(
        { id: 'prof-legacy', providerId: 'prov-main', model: 'm-legacy', summaryThresholdTokens: 50_000 } as PublicConfig['profiles'][number],
        { id: 'prof-auto', providerId: 'prov-main', model: 'm-auto', summaryThresholdTokens: 60_000, contextMode: 'auto' } as PublicConfig['profiles'][number],
      );
      init.config.defaultRoute = { profileId: 'prof-legacy', effort: 'default', fallbacks: [{ profileId: 'prof-auto', effort: 'default' }] };
      delete init.config.compaction;
      const putRes = await fetch(`${baseUrl}/admin/api/model`, { method: 'PUT', headers, body: JSON.stringify(init.config) });
      expect(putRes.status).toBe(200);
      expect(server.router.getCompactionDefaults()).toBeUndefined();

      // Without global defaults an inherit profile ignores its own stored threshold (50k here,
      // not editable in the UI) and derives one from the 128k default window; explicit auto keeps its own.
      const [legacyCand, autoCand] = server.router.resolveCandidates('bot-1');
      expect(legacyCand.summaryThresholdTokens).toBe(96_000);
      expect(autoCand.summaryThresholdTokens).toBe(60_000);

      // Save global defaults through the new API. The threshold stays below the 128k default window
      // so this exercises "inherit follows the global" and not the window clamp.
      const patchRes = await fetch(`${baseUrl}/admin/api/model/compaction-defaults`, {
        method: 'PATCH', headers, body: JSON.stringify({ mode: 'auto', thresholdTokens: 100_000 }),
      });
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as { config: PublicConfig; syncedCatalogs: unknown; pid: number };
      expect(patchJson.config.compaction?.defaults).toEqual({ mode: 'auto', thresholdTokens: 100_000 });
      expect(patchJson.syncedCatalogs).toBeTypeOf('object');
      expect(patchJson.pid).toBeGreaterThan(0);

      // Persisted on the stored config and visible through GET /model.
      expect(server.db.getModelConfigRow().config.compaction?.defaults).toEqual({ mode: 'auto', thresholdTokens: 100_000 });
      const got = (await (await fetch(`${baseUrl}/admin/api/model`, { headers: { Cookie: cookie } })).json()) as { config: PublicConfig };
      expect(got.config.compaction?.defaults).toEqual({ mode: 'auto', thresholdTokens: 100_000 });

      // Immediate effect: inherit follows the global threshold, explicit auto is untouched.
      const [legacyAfter, autoAfter] = server.router.resolveCandidates('bot-1');
      expect(legacyAfter.contextMode).toBe('auto');
      expect(legacyAfter.summaryThresholdTokens).toBe(100_000);
      expect(autoAfter.contextMode).toBe('auto');
      expect(autoAfter.summaryThresholdTokens).toBe(60_000);
      expect(autoCompactionThreshold(legacyAfter, server.router.getCompactionDefaults())).toBe(100_000);
      expect(autoCompactionThreshold(autoAfter, server.router.getCompactionDefaults())).toBe(60_000);

      // Global manual disables automatic compaction for inherit only.
      const manualRes = await fetch(`${baseUrl}/admin/api/model/compaction-defaults`, {
        method: 'PATCH', headers, body: JSON.stringify({ mode: 'manual' }),
      });
      expect(manualRes.status).toBe(200);
      const manualJson = (await manualRes.json()) as { config: PublicConfig };
      // Omitted fields keep their current value.
      expect(manualJson.config.compaction?.defaults).toEqual({ mode: 'manual', thresholdTokens: 100_000 });
      const [legacyManual, autoManual] = server.router.resolveCandidates('bot-1');
      expect(legacyManual.contextMode).toBe('manual');
      expect(autoCompactionThreshold(legacyManual, server.router.getCompactionDefaults())).toBe(0);
      // Pre-existing guard: a fallback under a manual primary never opts the route into summarization,
      // but the explicit-auto profile keeps its own threshold.
      expect(autoManual.contextMode).toBe('manual');
      expect(autoManual.summaryThresholdTokens).toBe(60_000);

      // Explicit auto as the primary is never overridden by the global manual default.
      const routed = (await (await fetch(`${baseUrl}/admin/api/model`, { headers: { Cookie: cookie } })).json()) as { config: PublicConfig };
      routed.config.defaultRoute = { profileId: 'prof-auto', effort: 'default', fallbacks: [] };
      const routePut = await fetch(`${baseUrl}/admin/api/model`, { method: 'PUT', headers, body: JSON.stringify(routed.config) });
      expect(routePut.status).toBe(200);
      const [autoPrimary] = server.router.resolveCandidates('bot-1');
      expect(autoPrimary.contextMode).toBe('auto');
      expect(autoCompactionThreshold(autoPrimary, server.router.getCompactionDefaults())).toBe(60_000);

      // null clears a field.
      const clearRes = await fetch(`${baseUrl}/admin/api/model/compaction-defaults`, {
        method: 'PATCH', headers, body: JSON.stringify({ thresholdTokens: null }),
      });
      expect(clearRes.status).toBe(200);
      expect(server.router.getCompactionDefaults()).toEqual({ mode: 'manual' });

      // PUT /model without a `compaction` key keeps the stored defaults.
      const before = (await (await fetch(`${baseUrl}/admin/api/model`, { headers: { Cookie: cookie } })).json()) as { config: PublicConfig };
      delete before.config.compaction;
      const rePut = await fetch(`${baseUrl}/admin/api/model`, { method: 'PUT', headers, body: JSON.stringify(before.config) });
      expect(rePut.status).toBe(200);
      expect(server.router.getCompactionDefaults()).toEqual({ mode: 'manual' });

      // Invalid patches are rejected with 400 and change nothing.
      for (const bad of [{ mode: 'inherit' }, { mode: 'bogus' }, { thresholdTokens: -1 }, { thresholdTokens: 1.5 }, { thresholdTokens: '96k' }]) {
        const badRes = await fetch(`${baseUrl}/admin/api/model/compaction-defaults`, { method: 'PATCH', headers, body: JSON.stringify(bad) });
        expect(badRes.status, JSON.stringify(bad)).toBe(400);
      }
      expect(server.router.getCompactionDefaults()).toEqual({ mode: 'manual' });

      // Profile PATCH accepts the tri-state value; the public profile keeps it verbatim.
      const profRes = await fetch(`${baseUrl}/admin/api/model/profiles/prof-legacy`, {
        method: 'PATCH', headers, body: JSON.stringify({ contextMode: 'inherit' }),
      });
      expect(profRes.status).toBe(200);
      const profJson = (await profRes.json()) as { profile: { contextMode?: string }; config: PublicConfig };
      expect(profJson.profile.contextMode).toBe('inherit');
      expect(profJson.config.profiles.find((p) => p.id === 'prof-legacy')?.contextMode).toBe('inherit');
      expect(profJson.config.compaction?.defaults).toEqual({ mode: 'manual' });
      expect(profJson.config.profiles.find((p) => p.id === 'prof-auto')?.contextMode).toBe('auto');

      const autoRes = await fetch(`${baseUrl}/admin/api/model/profiles/prof-legacy`, {
        method: 'PATCH', headers, body: JSON.stringify({ contextMode: 'auto' }),
      });
      expect(autoRes.status).toBe(200);
      expect(((await autoRes.json()) as { profile: { contextMode?: string } }).profile.contextMode).toBe('auto');

      const badProf = await fetch(`${baseUrl}/admin/api/model/profiles/prof-legacy`, {
        method: 'PATCH', headers, body: JSON.stringify({ contextMode: 'bogus' }),
      });
      // Unknown mode values are ignored by the whitelist; the stored value stays 'auto'.
      expect(badProf.status).toBe(200);
      expect(((await badProf.json()) as { profile: { contextMode?: string } }).profile.contextMode).toBe('auto');
    } finally {
      await server.stop();
      if (prevEnv === undefined) delete process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC;
      else process.env.ROKBOT_DISABLE_MODELS_DEV_SYNC = prevEnv;
    }
  });
});

/** Pull a top-level function (2-space indented) out of an inline JS fragment. */
function extractFn(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  expect(start, `function ${name}(`).toBeGreaterThan(-1);
  const end = src.indexOf('\n  }\n', start);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end + '\n  }\n'.length);
}

function loadUiFns(lang: 'zh-CN' | 'en', defaults?: { mode?: 'auto' | 'manual'; thresholdTokens?: number }) {
  const names = [
    'contextModeOf', 'globalCompactionDefaults', 'contextModeLabel', 'contextModeSelectHtml',
    'inheritedCompactionNote', 'compactionDefaultsHintHtml', 'contextModeHintHtml', 'bindContextModeInputs', 'fmtShortCtx',
  ];
  const shared = names.map((n) => extractFn(ADMIN_UI_CAP_SHARED_JS, n)).join('\n');
  const modals = extractFn(ADMIN_UI_CAP_MODELS_MODALS_CONFIG_JS, 'parseTokenShorthand');
  const state = { lang, modelResp: { config: { profiles: [], compaction: defaults ? { defaults } : undefined } } };
  const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const factory = new Function(
    'state', 't', 'esc',
    `${shared}\n${modals}\nreturn { ${names.join(', ')}, parseTokenShorthand };`,
  );
  return factory(state, (zh: string, en: string) => (lang === 'zh-CN' ? zh : en), esc) as {
    contextModeOf(p?: { contextMode?: string } | null): string;
    contextModeLabel(m: string): string;
    contextModeSelectHtml(id: string, selected: string, extra?: string): string;
    inheritedCompactionNote(): string;
    compactionDefaultsHintHtml(mode: string, raw: string): string;
    contextModeHintHtml(p: { contextMode?: string }): string;
    bindContextModeInputs(modeSel: unknown, sumInput: unknown, hintEl: unknown): void;
    fmtShortCtx(n: number): string;
    parseTokenShorthand(raw: string): number;
  };
}

describe('admin UI tri-state context mode helpers', () => {
  it('treats a missing contextMode as inherit instead of auto (zh and en)', () => {
    for (const lang of ['zh-CN', 'en'] as const) {
      const ui = loadUiFns(lang);
      expect(ui.contextModeOf(undefined)).toBe('inherit');
      expect(ui.contextModeOf({})).toBe('inherit');
      expect(ui.contextModeOf({ contextMode: 'inherit' })).toBe('inherit');
      expect(ui.contextModeOf({ contextMode: 'auto' })).toBe('auto');
      expect(ui.contextModeOf({ contextMode: 'manual' })).toBe('manual');
      expect(ui.contextModeLabel('inherit')).toBe(lang === 'zh-CN' ? '继承全局' : 'inherit');
      expect(ui.contextModeLabel('auto')).toBe(lang === 'zh-CN' ? '自动' : 'auto');
      expect(ui.contextModeLabel('manual')).toBe(lang === 'zh-CN' ? '手动' : 'manual');
    }
  });

  it('renders a three-option selector with the current value selected', () => {
    const ui = loadUiFns('zh-CN');
    const html = ui.contextModeSelectHtml('prfMode', 'inherit', ' title="x"');
    expect(html).toContain('id="prfMode"');
    expect(html).toContain(' title="x"');
    expect(html).toContain('<option value="inherit" selected>继承全局</option>');
    expect(html).toContain('<option value="auto">自动</option>');
    expect(html).toContain('<option value="manual">手动</option>');
    expect(ui.contextModeSelectHtml('qtMode', 'manual')).toContain('<option value="manual" selected>手动</option>');
  });

  it('explains the inherited global setting: N for a threshold, manual, or derived', () => {
    const zh = loadUiFns('zh-CN', { mode: 'auto', thresholdTokens: 200_000 });
    expect(zh.contextModeHintHtml({})).toContain('继承全局');
    expect(zh.contextModeHintHtml({})).toContain('200K');
    expect(zh.contextModeHintHtml({ contextMode: 'manual' })).toContain('手动：不自动压缩');
    expect(zh.contextModeHintHtml({ contextMode: 'auto' })).toContain('75%');
    expect(zh.contextModeHintHtml({ contextMode: 'auto' })).not.toContain('继承全局');

    const manual = loadUiFns('zh-CN', { mode: 'manual', thresholdTokens: 200_000 });
    expect(manual.contextModeHintHtml({})).toContain('手动，不自动压缩');

    const unset = loadUiFns('en');
    expect(unset.contextModeHintHtml({})).toContain('inherits global: auto');
    expect(unset.contextModeHintHtml({})).not.toContain('NaN');

    const none = loadUiFns('zh-CN');
    expect(none.contextModeHintHtml({ contextMode: 'inherit' })).toContain('75%');
  });

  it('describes explicit manual as no automatic compaction with an inert threshold, and auto as its own threshold or 75% (zh and en)', () => {
    // The runtime resolves manual to threshold 0 (compaction.ts / candidates.ts / runtime-services.ts),
    // so the hint must not promise "compacts at the threshold you set".
    const zh = loadUiFns('zh-CN', { mode: 'auto', thresholdTokens: 200_000 });
    const zhManual = zh.contextModeHintHtml({ contextMode: 'manual' });
    expect(zhManual).toContain('手动');
    expect(zhManual).toContain('不自动压缩');
    expect(zhManual).toContain('阈值不生效');
    expect(zhManual).not.toContain('继承全局');
    expect(zhManual).not.toContain('按填写的阈值');
    const zhAuto = zh.contextModeHintHtml({ contextMode: 'auto' });
    expect(zhAuto).toContain('自动');
    expect(zhAuto).toContain('本模型自己配置的阈值');
    expect(zhAuto).toContain('75%');
    expect(zhAuto).not.toContain('继承全局');

    const en = loadUiFns('en', { mode: 'manual', thresholdTokens: 200_000 });
    const enManual = en.contextModeHintHtml({ contextMode: 'manual' });
    expect(enManual).toContain('manual');
    expect(enManual).toContain('no automatic compaction');
    expect(enManual).toContain('threshold below is inactive');
    expect(enManual).not.toContain('inherits global');
    expect(enManual).not.toContain('compacts at the threshold you set');
    const enAuto = en.contextModeHintHtml({ contextMode: 'auto' });
    expect(enAuto).toContain('auto');
    expect(enAuto).toContain('threshold configured for this model');
    expect(enAuto).toContain('75% of its window');
    expect(enAuto).not.toContain('inherits global');
  });

  it('describes the global defaults panel live from the form values', () => {
    const zh = loadUiFns('zh-CN');
    expect(zh.compactionDefaultsHintHtml('manual', '')).toContain('不会自动压缩');
    expect(zh.compactionDefaultsHintHtml('auto', '96k')).toContain('96K');
    expect(zh.compactionDefaultsHintHtml('auto', '')).toContain('未设全局阈值');
    const en = loadUiFns('en');
    expect(en.compactionDefaultsHintHtml('auto', '400k')).toContain('400K');
    expect(en.compactionDefaultsHintHtml('auto', 'abc')).toContain('No global threshold');
  });

  it('greys out the threshold input while inheriting or manual and restores it for auto', () => {
    const ui = loadUiFns('zh-CN', { mode: 'auto', thresholdTokens: 128_000 });
    const modeSel = { value: 'inherit', onchange: null as null | (() => void) };
    const sumInput = { disabled: false, style: {} as Record<string, string> };
    const hintEl = { innerHTML: '' };
    ui.bindContextModeInputs(modeSel, sumInput, hintEl);
    expect(sumInput.disabled).toBe(true);
    expect(sumInput.style.opacity).toBe('0.55');
    expect(hintEl.innerHTML).toContain('继承全局');
    expect(hintEl.innerHTML).toContain('128K');

    // manual never compacts automatically, so its threshold is just as inert as under inherit.
    modeSel.value = 'manual';
    modeSel.onchange!();
    expect(sumInput.disabled).toBe(true);
    expect(sumInput.style.opacity).toBe('0.55');
    expect(hintEl.innerHTML).toContain('不自动压缩');
    expect(hintEl.innerHTML).toContain('阈值不生效');
    expect(hintEl.innerHTML).not.toContain('继承全局');

    modeSel.value = 'auto';
    modeSel.onchange!();
    expect(sumInput.disabled).toBe(false);
    expect(sumInput.style.opacity).toBe('');
    expect(hintEl.innerHTML).toContain('自动');
    expect(hintEl.innerHTML).toContain('75%');
  });
});

describe('admin UI wiring for compaction defaults', () => {
  it('all inline admin script blocks still compile', () => {
    expect(() => new vm.Script(ADMIN_UI_PAGES_CAPABILITIES_JS)).not.toThrow();
    for (const [idx, m] of [...ADMIN_HTML.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].entries()) {
      expect(() => new Function(m[1]!), `script block #${idx}`).not.toThrow();
    }
  });

  it('routing tab renders a global compaction defaults panel saved through the new API', () => {
    expect(ADMIN_UI_CAP_MODELS_PAGE_JS).toContain('id="compactionDefaultsCard"');
    expect(ADMIN_UI_CAP_MODELS_PAGE_JS).toContain('压缩默认设置');
    expect(ADMIN_UI_CAP_MODELS_PAGE_JS).toContain('Compaction Defaults');
    expect(ADMIN_UI_CAP_MODELS_PAGE_JS).toContain('id="compactionDefaultsMode"');
    expect(ADMIN_UI_CAP_MODELS_PAGE_JS).toContain('<option value="auto"');
    expect(ADMIN_UI_CAP_MODELS_PAGE_JS).toContain('<option value="manual"');
    expect(ADMIN_UI_CAP_MODELS_PAGE_JS).toContain('id="compactionDefaultsThreshold"');
    expect(ADMIN_UI_CAP_MODELS_PAGE_JS).toContain('id="saveCompactionDefaultsBtn"');
    expect(ADMIN_UI_CAP_MODELS_PAGE_JS).toContain("contextModeOf(p) === 'inherit'");
    expect(ADMIN_UI_CAP_MODELS_PAGE_JS).toContain('compactionDefaultsHintHtml(cdMode, cdThr)');

    expect(ADMIN_UI_CAP_MODELS_EVENTS_ROUTING_JS).toContain("api('/model/compaction-defaults'");
    expect(ADMIN_UI_CAP_MODELS_EVENTS_ROUTING_JS).toContain('thresholdTokens: thrTok');
    expect(ADMIN_UI_CAP_MODELS_EVENTS_ROUTING_JS).toContain('压缩默认设置已保存');
  });

  it('hero quick editor, quick tuning modal and profile modal use the tri-state selector', () => {
    expect(ADMIN_UI_CAP_MODELS_PAGE_JS).toContain("contextModeSelectHtml('heroContextMode'");
    expect(ADMIN_UI_CAP_MODELS_PAGE_JS).toContain('id="heroContextModeHint"');
    expect(ADMIN_UI_CAP_MODELS_EVENTS_ROUTING_JS).toContain("bindContextModeInputs(heroCtxModeSel");
    expect(ADMIN_UI_CAP_MODELS_EVENTS_ROUTING_JS).toContain('contextMode: mode');

    expect(ADMIN_UI_CAP_MODELS_MODALS_CONFIG_JS).toContain("contextModeSelectHtml('qtMode', contextModeOf(prof))");
    expect(ADMIN_UI_CAP_MODELS_MODALS_CONFIG_JS).toContain("bindContextModeInputs(document.getElementById('qtMode')");
    expect(ADMIN_UI_CAP_MODELS_MODALS_CONFIG_JS).toContain("contextModeSelectHtml('prfMode', existing ? contextModeOf(existing) : 'inherit'");
    expect(ADMIN_UI_CAP_MODELS_MODALS_CONFIG_JS).toContain("bindContextModeInputs(document.getElementById('prfMode')");
    // New profiles default to inherit instead of auto.
    expect(ADMIN_UI_CAP_MODELS_MODALS_CONFIG_JS).toContain("contextMode: prfMode");
    expect(ADMIN_UI_CAP_MODELS_MODALS_CONFIG_JS).not.toContain("nextItem.contextMode = 'auto'");
  });
});
