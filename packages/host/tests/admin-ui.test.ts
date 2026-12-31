import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { ADMIN_HTML, PRE_PAINT_THEME_SCRIPT } from '../src/server/admin-ui.js';
import { ADMIN_UI_CORE_JS } from '../src/server/admin-ui-core.js';
import { ADMIN_UI_PAGES_PRIMARY_JS } from '../src/server/admin-ui-pages-primary.js';
import { ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS } from '../src/server/admin-ui/capabilities/webhooks-memory.js';
import { ADMIN_SVG_JS, BOT_AVATAR_STYLE_ORDER, renderLivingLogoSvg } from '../src/server/admin-ui-svg.js';
import { createHostServer } from '../src/server/app.js';
import { HostDatabase } from '../src/storage/db.js';
import { buildUsageReport } from '../src/storage/usage.js';

function extractInlineScripts(html: string): string[] {
  const scripts: string[] = [];
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    scripts.push(m[1] ?? '');
  }
  return scripts;
}

describe('Admin UI (/admin/) cleanroom console', () => {
  it('contains valid JS syntax across all inline <script> blocks', () => {
    const scripts = extractInlineScripts(ADMIN_HTML);
    expect(scripts.length).toBeGreaterThanOrEqual(3);
    for (const [idx, code] of scripts.entries()) {
      expect(() => new vm.Script(code, { filename: `admin-inline-${idx}.js` })).not.toThrow();
    }
  });

  it('edits the displayed webhook auth field without changing the other auth type', () => {
    const input = { value: '' };
    const sandbox = vm.createContext({ document: { getElementById: () => input } });
    vm.runInContext(ADMIN_UI_CAP_WEBHOOKS_MEMORY_JS, sandbox);
    const readPatch = (webhook: Record<string, string>, value: string) => {
      sandbox.webhook = webhook;
      input.value = value;
      return vm.runInContext('readWebhookInboundAuthFields(webhook)', sandbox);
    };

    const signatureOnly = { inboundSignatureHeader: 'x-hub-signature-256' };
    expect(readPatch(signatureOnly, ' X-Hub-Signature-256 ')).toEqual({});
    expect(readPatch(signatureOnly, 'X-Provider-Signature')).toEqual({
      inboundSignatureHeader: 'X-Provider-Signature',
    });
    expect(readPatch({ ...signatureOnly, inboundTokenHeader: 'x-codeup-token' }, 'X-Provider-Token')).toEqual({
      inboundTokenHeader: 'X-Provider-Token',
    });
  });

  it('places synchronous zero-flash theme script in <head> before <style> and applies dark/light pre-paint', () => {
    const headMatch = /<head>([\s\S]*?)<\/head>/i.exec(ADMIN_HTML);
    expect(headMatch).toBeTruthy();
    const head = headMatch![1]!;
    const scriptIdx = head.indexOf('<script>');
    const styleIdx = head.indexOf('<style>');
    expect(scriptIdx).toBeGreaterThan(-1);
    expect(styleIdx).toBeGreaterThan(scriptIdx);
    expect(PRE_PAINT_THEME_SCRIPT).toContain('rokbot_admin_theme');
    expect(PRE_PAINT_THEME_SCRIPT).toContain('#141414');
    expect(PRE_PAINT_THEME_SCRIPT).toContain('#FCFCFC');

    const runPrePaint = (saved: string | null, prefersDark: boolean) => {
      const attrs: Record<string, string> = {};
      const style: Record<string, string> = {};
      const sandbox = {
        localStorage: { getItem: () => saved },
        window: { matchMedia: () => ({ matches: prefersDark }) },
        document: {
          documentElement: {
            setAttribute: (k: string, v: string) => { attrs[k] = v; },
            style,
          },
        },
      };
      vm.runInNewContext(PRE_PAINT_THEME_SCRIPT, sandbox);
      return { attrs, style };
    };

    const darkRes = runPrePaint('dark', false);
    expect(darkRes.attrs['data-theme']).toBe('dark');
    expect(darkRes.style.background).toBe('#141414');

    const autoDark = runPrePaint('auto', true);
    expect(autoDark.attrs['data-theme']).toBe('dark');
    expect(autoDark.style.background).toBe('#141414');

    const lightRes = runPrePaint('light', true);
    expect(lightRes.attrs['data-theme']).toBe('light');
    expect(lightRes.style.background).toBe('#FCFCFC');
  });

  it('uses RokBot design tokens, 236px sidebar, and unified capsule switches across all 8 pages', () => {
    expect(ADMIN_HTML).toContain('--sidebar-width: 236px');
    expect(ADMIN_HTML).toContain('--bg-paper: #FCFCFC');
    expect(ADMIN_HTML).toContain('--bg-sidebar: #F5F5F7');
    expect(ADMIN_HTML).toContain('--switch-track-on: #141414');
    expect(ADMIN_HTML).toContain('--switch-track-on: #F5F5F7');
    expect(ADMIN_HTML).toContain('.rok-switch-track');
    expect(ADMIN_HTML).toContain('.rok-switch-thumb');

    // All 8 pages and key workflows
    for (const page of ['overview', 'models', 'media', 'connectors', 'devices', 'audit', 'users', 'diagnostics']) {
      expect(ADMIN_HTML).toContain(`data-page="${page}"`);
    }
    expect(ADMIN_HTML).toContain('/overview');
    expect(ADMIN_HTML).toContain('tokenUsage');
    expect(ADMIN_HTML).toContain('hourlyBuckets');
    expect(ADMIN_HTML).toContain('dailyBuckets');
    expect(ADMIN_HTML).toContain('devicesCount');
    expect(ADMIN_HTML).toContain('connectedDesktopsCount');
    expect(ADMIN_HTML).toContain('activeBotsCount');
    expect(ADMIN_HTML).toContain('max-width: 1140px');
    expect(ADMIN_HTML).toContain('/model/sync');
    expect(ADMIN_HTML).toContain('/model/test');
    expect(ADMIN_HTML).toContain('/model/routing-log');
    expect(ADMIN_HTML).toContain('/media-config');
    expect(ADMIN_HTML).toContain('/computers/cua/settings');
    expect(ADMIN_HTML).toContain('computer_observe');
    expect(ADMIN_HTML).toContain('/connectors');
    expect(ADMIN_HTML).toContain('rokbot-local://connect');
    expect(ADMIN_HTML).toContain('设备与会话');
    expect(ADMIN_HTML).toContain('devGoUsersBtn');
    expect(ADMIN_HTML).toContain('客户端连接地址');
    expect(ADMIN_HTML).toContain('客户端请使用管理员或成员账号密码登录');
    expect(ADMIN_HTML).toContain('data-revoke-dev');
    expect(ADMIN_HTML).not.toContain('/pairing-keys');
    expect(ADMIN_HTML).not.toContain('genPairingBtn');
    expect(ADMIN_HTML).not.toContain('ovGenCodeBtn');
    expect(ADMIN_HTML).not.toContain('生成 6 位配对码');
    expect(ADMIN_HTML).not.toContain('当前配对密钥');
    expect(ADMIN_HTML).not.toContain('pairCountdown');
    expect(ADMIN_HTML).toContain('/auto-approve');
    expect(ADMIN_HTML).toContain('/backup/export');
    expect(ADMIN_HTML).toContain('/backup/import');
    expect(ADMIN_HTML).toContain('/webhooks');
    expect(ADMIN_HTML).toContain('newBotWebhookForm');
    expect(ADMIN_HTML).not.toContain('newWebhookForm');
    expect(ADMIN_HTML).toContain('/model/oauth/catalog');
    expect(ADMIN_HTML).toContain('oauthOnboardingPanel');
    expect(ADMIN_HTML).toContain('boxHostWorkspaceIsolation');
    expect(ADMIN_HTML).toContain('data-edit-bot-ws');
    expect(ADMIN_HTML).toContain('botWorkspaceDirs');
    expect(ADMIN_HTML).toContain('opsOpenBotWorkspaceModal');
    expect(ADMIN_HTML).toContain('/web/');
    // Custom non-native controls & sidebar button layout polish
    expect(ADMIN_HTML).toContain('enhanceCustomSelects');
    expect(ADMIN_HTML).toContain('enhanceCustomFileInputs');
    expect(ADMIN_HTML).toContain('checkboxHtml(');
    expect(ADMIN_HTML).toContain('.rok-select-menu');
    expect(ADMIN_HTML).toContain('.rok-check-box');
    expect(ADMIN_HTML).toContain('.rok-file-picker');
    expect(ADMIN_HTML).toMatch(/\.pill-btn\s*\{[^}]*white-space:\s*nowrap/);
    expect(ADMIN_HTML).not.toContain('<input type="checkbox" id="lmIncludeCreds"');
  });

  it('renders RokBot Living Logo, all 6 bot avatar styles with orb #1 default, and cleanroom QR SVG', () => {
    expect(BOT_AVATAR_STYLE_ORDER).toEqual(['orb', 'chassis', 'antenna', 'visor', 'pixel', 'official']);
    const serverLogo = renderLivingLogoSvg(48, 'srv', true);
    expect(serverLogo).toContain('<svg');
    expect(serverLogo).toContain('rok-living-logo');
    expect(serverLogo).toContain('rok-logo-orbit');

    const win: Record<string, unknown> = {};
    const sandbox = { window: win, TextEncoder };
    vm.runInNewContext(ADMIN_SVG_JS, sandbox);
    const svgApi = win.RokBotSvg as {
      styleOrder: string[];
      livingLogo: (s?: number, uid?: string, tile?: boolean) => string;
      botAvatar: (style?: string, accent?: string, size?: number) => string;
      qrSvg: (text: string, size?: number) => string;
    };

    expect(svgApi.styleOrder).toEqual(['orb', 'chassis', 'antenna', 'visor', 'pixel', 'official']);
    expect(svgApi.botAvatar()).toContain('data-avatar-style="orb"');
    expect(svgApi.botAvatar('official', '#1084FE', 54)).toContain('data-avatar-style="official"');
    expect(svgApi.botAvatar('official', '#1084FE', 54)).not.toContain('rok-orb-orbit');
    expect(svgApi.botAvatar('orb', 'blue', 54)).toContain('#06B6D4');
    expect(svgApi.botAvatar('orb', 'blue', 54)).not.toContain('stop-color="blue"');
    expect(svgApi.botAvatar('orb', 'blue', 54)).toContain('rok-orb-orbit');
    expect(svgApi.botAvatar('orb', 'blue', 54)).not.toContain('rok-orb-orbit-rev');
    expect(svgApi.botAvatar('orb', 'blue', 54)).not.toContain('rok-orb-orbit-slow');
    expect(svgApi.livingLogo(156, 'hero', false)).toContain('viewBox="-80 -80 1184 1184"');

    for (const st of svgApi.styleOrder) {
      const rendered = svgApi.botAvatar(st, undefined, 54);
      expect(rendered).toContain('<svg');
      expect(rendered).toContain(`data-avatar-style="${st}"`);
    }

    const qr = svgApi.qrSvg('rokbot-local://connect?url=http%3A%2F%2F127.0.0.1%3A18990', 156);
    expect(qr).toContain('<svg');
    expect(qr).toContain('aria-label="QR Code"');
    expect(qr).toContain('viewBox="-4 -4 ');
    expect((qr.match(/<rect /g) ?? []).length).toBeGreaterThan(50);

    const parseSvgModules = (svg: string) => {
      const vbMatch = /viewBox="-4 -4 (\d+) (\d+)"/.exec(svg);
      expect(vbMatch).not.toBeNull();
      const size = Number(vbMatch![1]) - 8;
      const set = new Set<string>();
      for (const m of svg.matchAll(/<rect x="(\d+)" y="(\d+)" width="1" height="1"\/>/g)) {
        set.add(`${m[1]},${m[2]}`);
      }
      return { size, has: (r: number, c: number) => set.has(`${c},${r}`) };
    };

    const assertVersionInfo = (svg: string, expectedVer: number, expectedBits: number) => {
      const mod = parseSvgModules(svg);
      expect(mod.size).toBe(expectedVer * 4 + 17);
      for (let i = 0; i < 18; i++) {
        const bit = ((expectedBits >>> i) & 1) === 1;
        const r = mod.size - 11 + (i % 3);
        const c = Math.floor(i / 3);
        expect(mod.has(r, c)).toBe(bit); // bottom-left 3x6
        expect(mod.has(c, r)).toBe(bit); // top-right 6x3
      }
    };

    // V6 (<= 134 bytes)
    const v6 = parseSvgModules(svgApi.qrSvg(`tailcat://connect/tc${'a'.repeat(100)}?port=8000`, 168));
    expect(v6.size).toBe(41);

    // V7 (135-154 bytes) -> version info 0x07c94
    assertVersionInfo(svgApi.qrSvg(`tailcat://connect/tc${'b'.repeat(117)}?port=8000`, 168), 7, 0x07c94);

    // V8 (155-192 bytes) -> version info 0x085bc
    assertVersionInfo(svgApi.qrSvg(`tailcat://connect/tc${'c'.repeat(147)}?port=8000`, 168), 8, 0x085bc);

    // V10 (16-bit byte length header)
    const v10 = parseSvgModules(svgApi.qrSvg(`tailcat://connect/tc${'d'.repeat(222)}?port=8000`, 168));
    expect(v10.size).toBe(57);

    // V20 (<= 858 bytes)
    const v20 = parseSvgModules(svgApi.qrSvg('x'.repeat(850), 168));
    expect(v20.size).toBe(97);

    // Overflow (> 858 bytes) must return empty string instead of silently truncating
    expect(svgApi.qrSvg('x'.repeat(859), 168)).toBe('');

    // Tailcat QR must not silently fall back to hostOrigin
    expect(ADMIN_HTML).toContain("opsRenderQrSafe(tcLink, '', 168)");
  });

  it('serves refactored ADMIN_HTML on GET /admin/ with zero external CDN dependencies', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-admin-ui-'));
    const server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    await server.start(false);
    try {
      const res = await fetch(`${server.url}/admin/`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/html');
      const body = await res.text();
      expect(body).toBe(ADMIN_HTML);
      expect(body).not.toMatch(/https?:\/\/cdn\./i);
    } finally {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('renders /admin/#/usage with real buildUsageReport payload, wires range pills, and ignores stale responses', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-admin-usage-vm-'));
    const db = new HostDatabase(tmpDir);
    try {
      const now = Date.now();
      const userId = 'u1';
      db.db
        .prepare(
          `INSERT INTO token_usage_events
           (id, user_id, agent_id, provider_id, profile_id, model, kind, status, input_tokens, output_tokens,
            cached_tokens, reasoning_tokens, latency_ms, ttft_ms, generation_ms, cost_usd, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('ev-chat', userId, 'agent-1', 'prov-openai', 'prof-1', 'gpt-5-mini', 'chat', 'ok', 1200, 300, 400, 0, 850, 120, 730, 0.012, now);
      db.db
        .prepare(
          `INSERT INTO token_usage_events
           (id, user_id, agent_id, provider_id, profile_id, model, kind, status, input_tokens, output_tokens,
            cached_tokens, reasoning_tokens, latency_ms, ttft_ms, generation_ms, cost_usd, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('ev-sub', userId, 'agent-1', 'prov-anthropic', 'prof-2', 'claude-sonnet', 'subagent', 'ok', 2000, 500, 500, 0, 1400, 200, 1200, 0.035, now - 1000);

      const report = buildUsageReport(db, userId, 'admin', {
        timeZone: 'UTC',
        range: '7d',
        scope: 'all',
        filters: {},
        offset: 0,
        limit: 25,
      });
      const payload = {
        ...report,
        filterOptions: {
          bots: report.options.agent,
          models: report.options.model,
          providers: report.options.provider,
          kinds: report.options.kind,
          roles: report.options.role,
          users: report.options.user,
        },
      };

      const rangeButtons = ['today', '7d', '30d', 'all'].map((range) => ({
        getAttribute: (k: string) => (k === 'data-usage-range' ? range : null),
        onclick: undefined as undefined | (() => void),
      }));
      const roleButtons = ['main', 'worker'].map((role) => ({
        getAttribute: (k: string) => (k === 'data-usage-role' ? role : null),
        onclick: undefined as undefined | (() => void),
      }));
      const elements = new Map<string, { onclick?: () => void; onchange?: () => void; value?: string }>([
        ['usageResetFiltersBtn', {}],
        ['usageRefreshBtn', {}],
        ['usagePrevBtn', {}],
        ['usageNextBtn', {}],
      ]);

      const context = vm.createContext({
        window: { location: { hash: '' }, history: { replaceState() {} }, addEventListener() {}, scrollTo() {} },
        document: {
          getElementById: (id: string) => elements.get(id) ?? null,
          querySelectorAll: (sel: string) => {
            if (sel === '[data-usage-range]') return rangeButtons;
            if (sel === '[data-usage-role]') return roleButtons;
            return [];
          },
          documentElement: { setAttribute() {}, style: {} },
        },
        localStorage: { getItem: () => null, setItem() {} },
        Intl,
        Date,
        Promise,
        Math,
        Number,
        String,
        Boolean,
        Array,
        Object,
        encodeURIComponent,
        isFinite,
      });

      vm.runInContext(ADMIN_UI_CORE_JS, context);
      vm.runInContext(ADMIN_UI_PAGES_PRIMARY_JS, context);

      context.state.lang = 'zh-CN';
      context.state.usageRange = '7d';
      context.state.usageReport = payload;
      context.state.bots = [];
      context.state.modelResp = null;

      // 1. renderUsagePage must not throw (regression for fmtTokenShort used before declaration)
      const html = String(context.renderUsagePage());
      expect(html).toContain('4,000'); // totalTokens = (1200+300) + (2000+500) = 4000
      expect(html).toContain('1.5K'); // main role card via fmtTokenShort
      expect(html).toContain('2.5K'); // worker role card via fmtTokenShort
      expect(html).toContain('<svg viewBox="0 0 780 210"'); // trend chart rendered
      expect(html).toContain('gpt-5-mini'); // model share bar from dimensions.model
      expect(html).toContain('claude-sonnet');
      expect(html).toContain('<option value="prov-openai">prov-openai</option>'); // provider facet from .key
      expect(html).toContain('<option value="prov-anthropic">prov-anthropic</option>');
      expect(html).toContain('<td style="font-size:12px">prov-openai</td>'); // detail table row
      expect(html).toContain('<td style="font-size:12px">prov-anthropic</td>');
      expect(html).toContain('主线程对话');
      expect(html).toContain('工作子线程');
      expect(html).toContain('timeZone='); // csvUrl includes timeZone

      // 2. Monthly bucket label stays YYYY-MM in renderStackedBarChart
      const monthlyChart = String(
        context.renderStackedBarChart({
          buckets: [{ start: '2026-12', total: 4000, models: [{ model: 'gpt-5-mini', total: 4000 }] }],
        }),
      );
      expect(monthlyChart).toContain('>2026-12</text>');

      // 2b. Speed formatting respects explicit null outputTokensPerSec and applies floor + reasoning deduction in legacy fallback
      context.state.usageReport = {
        ...payload,
        items: [
          {
            id: 'server-null-speed',
            createdAtMs: now,
            kind: 'chat',
            model: 'auto/deepseek-v4.1-flash',
            providerId: 'prov',
            input: 1000,
            output: 426,
            cached: 0,
            reasoning: 426,
            durationMs: 7800,
            ttftMs: 7795,
            generationMs: 5,
            outputTokensPerSec: null,
            status: 'ok',
          },
          {
            id: 'legacy-buffered-fallback',
            createdAtMs: now - 1000,
            kind: 'chat',
            model: 'legacy-model',
            providerId: 'prov',
            input: 1000,
            output: 1065,
            cached: 0,
            reasoning: 943,
            durationMs: 5051,
            ttftMs: 5041,
            generationMs: 10,
            status: 'ok',
          },
          {
            id: 'legacy-untimed-short',
            createdAtMs: now - 2000,
            kind: 'chat',
            model: 'legacy-untimed',
            providerId: 'prov',
            input: 1000,
            output: 426,
            cached: 0,
            reasoning: 0,
            durationMs: null,
            ttftMs: null,
            generationMs: 5,
            status: 'ok',
          },
        ],
        total: 3,
      };
      const speedHtml = String(context.renderUsagePage());
      expect(speedHtml).toContain('24.2 tok/s');
      expect(speedHtml).not.toContain('85200');
      expect(speedHtml).not.toContain('106500');
      context.state.usageReport = payload;

      // 3. bindUsageEvents wires all 4 range pills with immediate render + loadPageData('usage')
      const calls: string[] = [];
      context.render = () => {
        calls.push(`render:${context.state.usageRange}:${context.state.usageOffset}`);
      };
      context.loadPageData = (page: string) => {
        calls.push(`load:${page}:${context.state.usageRange}`);
      };
      context.bindUsageEvents();

      for (const btn of rangeButtons) {
        context.state.usageOffset = 50;
        const r = btn.getAttribute('data-usage-range')!;
        btn.onclick?.();
        expect(context.state.usageRange).toBe(r);
        expect(context.state.usageOffset).toBe(0);
        expect(calls).toContain(`render:${r}:0`);
        expect(calls).toContain(`load:usage:${r}`);
      }

      // 4. loadUsage passes range + timeZone and drops stale out-of-order responses
      const requestedUrls: string[] = [];
      let resolveFirst: (v: unknown) => void = () => {};
      let resolveSecond: (v: unknown) => void = () => {};
      let callIdx = 0;
      context.api = (url: string) => {
        if (url.startsWith('/usage/report?')) {
          requestedUrls.push(url);
          callIdx += 1;
          return new Promise((resolve) => {
            if (callIdx === 1) resolveFirst = resolve;
            else resolveSecond = resolve;
          });
        }
        if (url === '/agents') return Promise.resolve({ agents: [] });
        if (url === '/model') return Promise.resolve({});
        return Promise.resolve({});
      };

      context.state.usageRange = 'today';
      const p1 = context.loadUsage();
      context.state.usageRange = '30d';
      const p2 = context.loadUsage();

      expect(requestedUrls[0]).toContain('range=today');
      expect(requestedUrls[0]).toContain('timeZone=');
      expect(requestedUrls[1]).toContain('range=30d');

      // Second (newer) resolves first, then first (stale) resolves later and must be ignored
      resolveSecond({ total: 222, items: [], totals: { total: 222 }, roleBreakdown: [] });
      await p2;
      resolveFirst({ total: 111, items: [], totals: { total: 111 }, roleBreakdown: [] });
      await p1;
      expect(context.state.usageReport.total).toBe(222);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('includes mobile viewport meta, touch scroll lock, and responsive CSS across breakpoints', () => {
    expect(ADMIN_HTML).toContain('content="width=device-width, initial-scale=1, viewport-fit=cover"');
    for (const token of [
      '@media (max-width: 640px)',
      '@media (max-width: 720px)',
      '@media (max-width: 900px)',
      '.mp-sheet-backdrop',
      '.mp-popover.is-mobile-sheet',
      '.mp-sheet-handle',
      '.mp-sheet-close',
      '.rok-select-backdrop',
      '.rok-select-menu.is-mobile-sheet',
      '.usage-filter-bar',
      '.usage-filter-controls',
      '.model-hero-main',
      '.ops-inline-form',
      '.ov-check-row',
      '.table-wrap th',
      '100dvh',
    ]) {
      expect(ADMIN_HTML).toContain(token);
    }
  });

  it('renders mobile bottom sheets for model pickers and custom selects on narrow viewports while preserving desktop popovers', () => {
    type ListenerMap = Record<string, Array<(ev?: unknown) => void>>;

    class MockElement {
      tagName: string;
      id = '';
      _className = '';
      attributes: Record<string, string> = {};
      style: Record<string, string> = {};
      children: MockElement[] = [];
      parentNode: MockElement | null = null;
      _innerHTML = '';
      textContent = '';
      value = '';
      type = '';
      disabled = false;
      focused = false;
      selectedIndex = 0;
      options: Array<{ value: string; textContent: string; disabled?: boolean }> = [];
      listeners: ListenerMap = {};
      onclick: ((ev?: unknown) => void) | null = null;
      onmousedown: ((ev?: unknown) => void) | null = null;
      ontouchstart: ((ev?: unknown) => void) | null = null;
      oninput: ((ev?: unknown) => void) | null = null;
      onchange: ((ev?: unknown) => void) | null = null;
      onkeydown: ((ev?: unknown) => void) | null = null;
      _rokSyncLabel?: () => void;

      constructor(tagName: string) {
        this.tagName = tagName.toUpperCase();
      }

      get className(): string {
        return this._className;
      }
      set className(v: string) {
        this._className = v;
        this.attributes.class = v;
      }

      get classList() {
        return {
          add: (...cls: string[]) => {
            const set = new Set(this._className.split(/\s+/).filter(Boolean));
            for (const c of cls) set.add(c);
            this.className = Array.from(set).join(' ');
          },
          remove: (...cls: string[]) => {
            const drop = new Set(cls);
            this.className = this._className
              .split(/\s+/)
              .filter((c) => c && !drop.has(c))
              .join(' ');
          },
          contains: (c: string) => this._className.split(/\s+/).includes(c),
        };
      }

      setAttribute(name: string, val: string) {
        this.attributes[name] = String(val);
        if (name === 'id') this.id = String(val);
        if (name === 'class') this._className = String(val);
      }

      getAttribute(name: string): string | null {
        if (name === 'id' && this.id) return this.id;
        if (name === 'class') return this._className || null;
        return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name]! : null;
      }

      appendChild(child: MockElement): MockElement {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.children.push(child);
        return child;
      }

      insertBefore(child: MockElement, ref: MockElement): MockElement {
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = this.children.indexOf(ref);
        child.parentNode = this;
        if (idx === -1) this.children.push(child);
        else this.children.splice(idx, 0, child);
        return child;
      }

      removeChild(child: MockElement): MockElement {
        const idx = this.children.indexOf(child);
        if (idx !== -1) this.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      }

      insertAdjacentHTML(_pos: string, _html: string) {}

      focus() {
        this.focused = true;
      }

      scrollIntoView() {}

      getBoundingClientRect() {
        return { left: 16, top: 120, right: 200, bottom: 160, width: 184, height: 40 };
      }

      contains(target: unknown): boolean {
        if (target === this) return true;
        return this.children.some((c) => c.contains(target));
      }

      addEventListener(type: string, fn: (ev?: unknown) => void) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type]!.push(fn);
      }

      removeEventListener(type: string, fn: (ev?: unknown) => void) {
        const arr = this.listeners[type];
        if (!arr) return;
        this.listeners[type] = arr.filter((f) => f !== fn);
      }

      dispatchEvent(ev: { type: string; bubbles?: boolean }) {
        if (ev.type === 'change' && typeof this.onchange === 'function') this.onchange(ev);
        for (const fn of this.listeners[ev.type] ?? []) fn(ev);
        return true;
      }

      set innerHTML(html: string) {
        this._innerHTML = html;
        this.children = [];
        // Materialize lightweight nodes for all tags carrying id or data-* / class attributes used by selectors
        const tagRe = /<([a-z0-9-]+)\b([^>]*)>/gi;
        let m: RegExpExecArray | null;
        while ((m = tagRe.exec(html)) !== null) {
          const tag = m[1]!;
          const attrsStr = m[2] ?? '';
          if (tag === 'svg' || tag === 'path' || tag === 'rect' || tag === 'circle') continue;
          const node = new MockElement(tag);
          const attrRe = /([a-z0-9:-]+)\s*=\s*"([^"]*)"/gi;
          let am: RegExpExecArray | null;
          while ((am = attrRe.exec(attrsStr)) !== null) {
            node.setAttribute(am[1]!, am[2]!);
          }
          node.parentNode = this;
          this.children.push(node);
        }
      }

      get innerHTML(): string {
        return this._innerHTML;
      }

      private matches(sel: string): boolean {
        if (sel === 'select.select:not([data-rok-enhanced])') {
          return this.tagName === 'SELECT' && this.classList.contains('select') && this.getAttribute('data-rok-enhanced') === null;
        }
        if (sel.startsWith('#')) return this.id === sel.slice(1);
        if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
        if (sel.startsWith('[') && sel.endsWith(']')) {
          const inner = sel.slice(1, -1);
          const eq = inner.indexOf('=');
          if (eq === -1) return this.getAttribute(inner) !== null;
          const k = inner.slice(0, eq);
          const v = inner.slice(eq + 1).replace(/^"|"$/g, '');
          return this.getAttribute(k) === v;
        }
        return false;
      }

      querySelectorAll(sel: string): MockElement[] {
        const out: MockElement[] = [];
        const walk = (el: MockElement) => {
          for (const ch of el.children) {
            if (ch.matches(sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      }

      querySelector(sel: string): MockElement | null {
        return this.querySelectorAll(sel)[0] ?? null;
      }
    }

    const body = new MockElement('body');
    const root = new MockElement('div');
    const winListeners: ListenerMap = {};
    const docListeners: ListenerMap = {};
    const timers: Array<() => void> = [];

    const mockWindow = {
      innerWidth: 375,
      innerHeight: 812,
      location: { hash: '' },
      history: { replaceState() {} },
      addEventListener(type: string, fn: (ev?: unknown) => void) {
        if (!winListeners[type]) winListeners[type] = [];
        winListeners[type]!.push(fn);
      },
      removeEventListener(type: string, fn: (ev?: unknown) => void) {
        winListeners[type] = (winListeners[type] ?? []).filter((f) => f !== fn);
      },
      dispatch(type: string, ev?: unknown) {
        for (const fn of [...(winListeners[type] ?? [])]) fn(ev);
      },
      scrollTo() {},
    };

    const mockDocument = {
      body,
      documentElement: new MockElement('html'),
      createElement: (tag: string) => new MockElement(tag),
      getElementById: (id: string) => body.querySelector(`#${id}`) ?? root.querySelector(`#${id}`),
      querySelectorAll: (sel: string) => body.querySelectorAll(sel),
      querySelector: (sel: string) => body.querySelector(sel),
      addEventListener(type: string, fn: (ev?: unknown) => void) {
        if (!docListeners[type]) docListeners[type] = [];
        docListeners[type]!.push(fn);
      },
      removeEventListener(type: string, fn: (ev?: unknown) => void) {
        docListeners[type] = (docListeners[type] ?? []).filter((f) => f !== fn);
      },
    };

    const EventCtor = class {
      type: string;
      bubbles: boolean;
      constructor(type: string, init?: { bubbles?: boolean }) {
        this.type = type;
        this.bubbles = Boolean(init?.bubbles);
      }
    };

    const context = vm.createContext({
      window: mockWindow,
      document: mockDocument,
      Event: EventCtor,
      localStorage: { getItem: () => null, setItem() {} },
      setTimeout: (fn: () => void) => {
        timers.push(fn);
        return timers.length;
      },
      clearTimeout() {},
      Intl,
      Date,
      Promise,
      Math,
      Number,
      String,
      Boolean,
      Array,
      Object,
      encodeURIComponent,
      isFinite,
    });

    vm.runInContext(ADMIN_UI_CORE_JS, context);
    context.state.lang = 'zh-CN';
    context.state.modelResp = {
      config: {
        defaultProfileId: 'prof-1',
        providers: [
          {
            id: 'prov-1',
            name: 'Demo Provider',
            baseUrl: 'https://api.example.com/v1',
            authType: 'apiKey',
            enabled: true,
          },
        ],
        profiles: [
          { id: 'prof-1', providerId: 'prov-1', model: 'gpt-5-mini', name: 'GPT-5 mini', contextWindowTokens: 128000 },
          { id: 'prof-2', providerId: 'prov-1', model: 'gpt-5', name: 'GPT-5', contextWindowTokens: 256000 },
        ],
      },
    };
    context.state.syncedCatalog = { providers: {} };

    // 1. Mobile (375px): openModelPickerPopover renders a centered/bottom-sheet overlay with scroll lock and no auto-focus
    const triggerBtn = new MockElement('button');
    root.appendChild(triggerBtn);
    body.appendChild(root);

    let pickedChatProfile = '';
    context.openModelPickerPopover(triggerBtn, {
      selectedProfileId: 'prof-1',
      onSelect: (id: string) => {
        pickedChatProfile = id;
      },
    });

    const chatBackdrop = body.querySelector('.mp-sheet-backdrop');
    const chatSheet = body.querySelector('.mp-popover');
    expect(chatBackdrop).not.toBeNull();
    expect(chatSheet?.classList.contains('is-mobile-sheet')).toBe(true);
    expect(body.style.overflow).toBe('hidden');
    for (const t of timers.splice(0)) t();
    expect(chatSheet?.querySelector('#mpSearchInput')?.focused).toBe(false);

    // Selecting a profile triggers onSelect, closes sheet, and releases scroll lock
    const pickProf2 = chatSheet?.querySelector('[data-mp-pick-id="prof-2"]');
    expect(pickProf2).not.toBeNull();
    pickProf2?.onclick?.();
    expect(pickedChatProfile).toBe('prof-2');
    expect(body.querySelector('.mp-sheet-backdrop')).toBeNull();
    expect(body.style.overflow).toBe('');

    // 2. Mobile (375px): openMediaModelPickerPopover also uses mobile sheet and commits selection
    let pickedMedia: [string, string] | null = null;
    context.openMediaModelPickerPopover(triggerBtn, {
      modality: 'tts',
      selectedProviderId: '',
      selectedModelId: '',
      onSelect: (prov: string, model: string) => {
        pickedMedia = [prov, model];
      },
    });
    const mediaBackdrop = body.querySelector('.mp-sheet-backdrop');
    expect(mediaBackdrop).not.toBeNull();
    expect(body.querySelector('.mp-popover')?.classList.contains('is-mobile-sheet')).toBe(true);
    const builtinMediaItem = body.querySelector('[data-mmp-pick-prov=""]');
    expect(builtinMediaItem).not.toBeNull();
    builtinMediaItem?.onclick?.();
    expect(pickedMedia).toEqual(['', '']);
    expect(body.querySelector('.mp-sheet-backdrop')).toBeNull();

    // 3. Mobile (375px): enhanceCustomSelects opens .is-mobile-sheet, survives mobile soft-keyboard resize, and locks body scroll
    const sel = new MockElement('select');
    sel.className = 'select';
    sel.options = Array.from({ length: 12 }, (_, idx) => ({ value: `opt-${idx}`, textContent: `Option ${idx}` }));
    sel.value = 'opt-0';
    root.appendChild(sel);
    context.enhanceCustomSelects(root);

    const selBtn = root.querySelector('.rok-select-btn');
    expect(selBtn).not.toBeNull();
    selBtn?.onclick?.({ stopPropagation() {} });
    const selBackdrop = body.querySelector('.rok-select-backdrop');
    const selMenu = body.querySelector('.rok-select-menu');
    expect(selBackdrop).not.toBeNull();
    expect(selMenu?.classList.contains('is-mobile-sheet')).toBe(true);
    expect(body.style.overflow).toBe('hidden');
    for (const t of timers.splice(0)) t();
    expect(selMenu?.querySelector('.rok-select-search')?.focused).toBe(false);

    // Simulating window resize (e.g. mobile soft keyboard opening) must NOT dismiss the mobile select sheet
    mockWindow.dispatch('resize');
    expect(body.querySelector('.rok-select-menu')).not.toBeNull();

    // Tapping backdrop closes sheet and unlocks body scroll
    selBackdrop?.ontouchstart?.({ target: selBackdrop });
    selBackdrop?.onclick?.({ target: selBackdrop, detail: 1 });
    expect(body.querySelector('.rok-select-menu')).toBeNull();
    expect(body.style.overflow).toBe('');

    // 4. Desktop (1280px): openModelPickerPopover stays an anchored popover without mobile sheet or scroll lock
    mockWindow.innerWidth = 1280;
    context.openModelPickerPopover(triggerBtn, { selectedProfileId: 'prof-1', onSelect: () => {} });
    const desktopPop = body.querySelector('.mp-popover');
    expect(desktopPop).not.toBeNull();
    expect(desktopPop?.classList.contains('is-mobile-sheet')).toBe(false);
    expect(body.querySelector('.mp-sheet-backdrop')).toBeNull();
    expect(body.style.overflow).toBe('');
    for (const t of timers.splice(0)) t();
    expect(desktopPop?.querySelector('#mpSearchInput')?.focused).toBe(true);
    context.closeModelPickerPopover();
  });
});
