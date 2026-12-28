import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { ADMIN_HTML, PRE_PAINT_THEME_SCRIPT } from '../src/server/admin-ui.js';
import { ADMIN_SVG_JS, BOT_AVATAR_STYLE_ORDER, renderLivingLogoSvg } from '../src/server/admin-ui-svg.js';
import { createHostServer } from '../src/server/app.js';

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

  it('renders RokBot Living Logo, all 5 bot avatar styles with orb #1 default, and cleanroom QR SVG', () => {
    expect(BOT_AVATAR_STYLE_ORDER).toEqual(['orb', 'chassis', 'antenna', 'visor', 'pixel']);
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

    expect(svgApi.styleOrder).toEqual(['orb', 'chassis', 'antenna', 'visor', 'pixel']);
    expect(svgApi.botAvatar()).toContain('data-avatar-style="orb"');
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
});
