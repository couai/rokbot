import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatPlanTypeLabel } from '../src/kernel/model-catalog.js';
import { COMMON_PROVIDER_CATALOG } from '../src/kernel/provider-catalog.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { ADMIN_UI_CORE_JS } from '../src/server/admin-ui-core.js';
import { ADMIN_UI_PAGES_CAPABILITIES_JS } from '../src/server/admin-ui-pages-capabilities.js';
import {
  ADMIN_UI_PROVIDER_ICONS_JS,
  PROVIDER_ICON_SVGS,
  sanitizeInlineSvg,
} from '../src/server/provider-icons.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-r82-plugins-'));
}

describe('r82: Authentic provider icons, common catalog, plugin system & compact Magpie UI', () => {
  const dirs: string[] = [];
  const servers: HostServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop();
    }
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  async function bootServer() {
    const dataDir = makeTempDir();
    dirs.push(dataDir);
    const srv = createHostServer({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      forceDemoLlm: false,
    });
    servers.push(srv);
    await srv.start(false);
    const url = srv.url;

    const setupRes = await fetch(`${url}/admin/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1' },
      body: JSON.stringify({ username: 'admin', password: 'password-1234', displayName: 'Admin' }),
    });
    expect(setupRes.ok).toBe(true);
    const cookieHeader = (setupRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    return {
      srv,
      url,
      headers: { 'Content-Type': 'application/json', 'x-rokbot-csrf': '1', Cookie: cookieHeader },
    };
  }

  it('1. maps Magpie plan labels accurately (prolite -> Pro 100, promax -> Pro 500)', () => {
    expect(formatPlanTypeLabel('prolite')).toBe('Pro 100');
    expect(formatPlanTypeLabel('promax')).toBe('Pro 500');
    expect(formatPlanTypeLabel('self_serve_business_prolite')).toBe('Business');
    expect(formatPlanTypeLabel('self_serve_business_usage_based')).toBe('Business');
    expect(formatPlanTypeLabel('ent26')).toBe('Enterprise');
    expect(formatPlanTypeLabel('free_workspace')).toBe('Free');
    expect(formatPlanTypeLabel('edu_plus')).toBe('Edu Plus');
    expect(formatPlanTypeLabel('edu_pro')).toBe('Edu Pro');
  });

  it('2. embeds >= 55 sanitized authentic SVG provider icons with zero script vectors', () => {
    const keys = Object.keys(PROVIDER_ICON_SVGS);
    expect(keys.length).toBeGreaterThanOrEqual(55);
    const required = [
      'openai',
      'claude',
      'geminicli',
      'githubcopilot',
      'grok',
      'deepseek',
      'qwen',
      'bailian',
      'volcengine',
      'siliconflow',
      'zhipu',
      'kimi',
      'minimax',
      'stepfun',
      'openrouter',
      'ollama',
      'cursor',
      'workbuddy',
    ];
    for (const k of required) {
      expect(PROVIDER_ICON_SVGS[k], `missing icon: ${k}`).toBeTruthy();
      expect(PROVIDER_ICON_SVGS[k]).toContain('<svg');
      expect(PROVIDER_ICON_SVGS[k]).not.toMatch(/<script/i);
      expect(PROVIDER_ICON_SVGS[k]).not.toMatch(/\son[a-z]+\s*=/i);
      expect(PROVIDER_ICON_SVGS[k]).not.toMatch(/javascript:/i);
    }

    const strippedScript = sanitizeInlineSvg('<svg><script>alert(1)</script><path d="M0 0"/></svg>');
    expect(strippedScript).not.toContain('<script');
    expect(strippedScript).toContain('<path');
    const strippedEvent = sanitizeInlineSvg('<svg onclick="alert(1)"><path d="M0 0"/></svg>');
    expect(strippedEvent).not.toMatch(/\sonclick=/i);
    const strippedJsHref = sanitizeInlineSvg('<svg><a href="javascript:alert(1)"></a></svg>');
    expect(strippedJsHref).not.toMatch(/javascript:/i);
    expect(sanitizeInlineSvg('not-an-svg')).toBeNull();
  });

  it('3. exposes catalog endpoint and quick-connects common providers while preserving defaultRoute', async () => {
    expect(COMMON_PROVIDER_CATALOG.length).toBeGreaterThanOrEqual(30);
    const { url, headers } = await bootServer();

    const catRes = await fetch(`${url}/admin/api/model/providers/catalog`, { headers });
    expect(catRes.ok).toBe(true);
    const cat = (await catRes.json()) as {
      ok: boolean;
      subscriptions: Array<{ oauthProviderId: string; riskNotice?: string }>;
      commonProviders: Array<{ id: string }>;
      pluginMarketplace: Array<{ id: string }>;
    };
    expect(cat.ok).toBe(true);
    expect(cat.commonProviders.length).toBeGreaterThanOrEqual(30);
    expect(cat.pluginMarketplace.length).toBeGreaterThanOrEqual(10);
    const claudeSub = cat.subscriptions.find((s) => s.oauthProviderId === 'anthropic-claude');
    expect(claudeSub?.riskNotice).toBeTruthy();

    const beforeRes = await fetch(`${url}/admin/api/model`, { headers });
    const before = (await beforeRes.json()) as { config: { defaultRoute?: { profileId?: string } } };
    const origDefaultProfileId = before.config.defaultRoute?.profileId;

    for (const presetId of ['volcengine-ark', 'aliyun-bailian', 'xai-grok']) {
      const qcRes = await fetch(`${url}/admin/api/models/quick-connect`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          presetId,
          apiKey: `sk-test-${presetId}`,
          setAsDefault: false,
          autoSync: false,
        }),
      });
      expect(qcRes.ok, `quick-connect failed for ${presetId}`).toBe(true);
      const qc = (await qcRes.json()) as {
        config: { defaultRoute?: { profileId?: string }; providers: Array<{ id: string }> };
        syncedCatalogs?: Record<string, { models: Array<{ modality?: string }> }>;
      };
      expect(qc.config.defaultRoute?.profileId).toBe(origDefaultProfileId);
      expect(qc.config.providers.some((p) => p.id === `prov-${presetId}`)).toBe(true);
      if (presetId === 'aliyun-bailian') {
        const models = qc.syncedCatalogs?.[`prov-${presetId}`]?.models ?? [];
        expect(models.some((m) => m.modality === 'image' || m.modality === 'tts' || m.modality === 'stt')).toBe(true);
      }
    }
  });

  it('4. supports full provider plugin lifecycle and blocks private-IP SSRF URLs', async () => {
    const { url, headers } = await bootServer();

    // Marketplace install
    const mktRes = await fetch(`${url}/admin/api/model/provider-plugins/install`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ pluginId: 'plugin-poe' }),
    });
    expect(mktRes.ok).toBe(true);

    // Custom JSON manifest with custom SVG & mediaModels
    const customRes = await fetch(`${url}/admin/api/model/provider-plugins/install`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        manifest: {
          schemaVersion: 1,
          id: 'custom-test-prov',
          name: 'Custom Test Provider',
          version: '1.2.3',
          category: 'custom',
          iconSvg: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#4F46E5"/></svg>',
          authType: 'api-key',
          apiFormat: 'openai',
          baseUrl: 'https://api.example.com/v1',
          defaultModels: ['custom-llm-1'],
          mediaModels: [{ id: 'custom-img-1', displayName: 'Custom Img', modality: 'image' }],
        },
      }),
    });
    expect(customRes.ok).toBe(true);

    // Quick-connect custom plugin
    const qcRes = await fetch(`${url}/admin/api/models/quick-connect`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ presetId: 'custom-test-prov', apiKey: 'sk-custom-123', setAsDefault: false }),
    });
    expect(qcRes.ok).toBe(true);
    const qc = (await qcRes.json()) as { syncedCatalogs?: Record<string, { models: Array<{ id: string }> }> };
    expect(qc.syncedCatalogs?.['prov-custom-test-prov']?.models.some((m) => m.id === 'custom-img-1')).toBe(true);

    // Toggle off & back on
    const togOff = await fetch(`${url}/admin/api/model/provider-plugins/custom-test-prov/toggle`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    expect(togOff.ok).toBe(true);
    expect(((await togOff.json()) as { plugin: { enabled: boolean } }).plugin.enabled).toBe(false);

    // Uninstall
    const delRes = await fetch(`${url}/admin/api/model/provider-plugins/custom-test-prov`, {
      method: 'DELETE',
      headers,
    });
    expect(delRes.ok).toBe(true);

    // SSRF guard on private IP URL
    const ssrfRes = await fetch(`${url}/admin/api/model/provider-plugins/install`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/plugin.json' }),
    });
    expect(ssrfRes.ok).toBe(false);
    expect(ssrfRes.status).toBeGreaterThanOrEqual(400);
  });

  it('5. compiles Admin UI scripts cleanly and serves new Magpie UI markers on /admin/', async () => {
    expect(() => new Function(ADMIN_UI_PROVIDER_ICONS_JS)).not.toThrow();
    expect(() => new Function(ADMIN_UI_CORE_JS)).not.toThrow();
    expect(() => new Function(ADMIN_UI_PAGES_CAPABILITIES_JS)).not.toThrow();

    const { url } = await bootServer();
    const htmlRes = await fetch(`${url}/admin/`);
    expect(htmlRes.ok).toBe(true);
    const html = await htmlRes.text();
    for (const marker of [
      'ROKBOT_PROVIDER_ICONS',
      'mq-sub-grid',
      '插件中还有更多',
      'magpie-quota-card',
      'mq-policy-toggle-btn',
      'data-quick-provider',
      'oauthRefreshAllBtn',
      '/model/oauth/refresh-all',
    ]) {
      expect(html, `missing SSR marker: ${marker}`).toContain(marker);
    }
  });
});
