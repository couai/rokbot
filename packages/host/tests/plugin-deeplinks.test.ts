import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import { normalizePluginDeepLinkPrefix, validatePluginManifest } from '../src/plugins/types.js';

describe('Plugin-declared hot-pluggable deepLinks (manifest schema + runtime)', () => {
  let tmpDir: string;
  let server: HostServer;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-plg-dl-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('validates namespace-scoped deepLinks and rejects cross-plugin or traversal prefixes', () => {
    expect(normalizePluginDeepLinkPrefix('/plugins/demo-tool/', 'demo-tool')).toBe('/plugins/demo-tool');
    expect(normalizePluginDeepLinkPrefix('/plugins/demo-tool/items', 'demo-tool')).toBe('/plugins/demo-tool/items');
    expect(normalizePluginDeepLinkPrefix('/plugin-ui/demo-tool/', 'demo-tool')).toBe('/plugin-ui/demo-tool');
    expect(normalizePluginDeepLinkPrefix('/local/plugins/demo-tool/ui/', 'demo-tool')).toBe('/local/plugins/demo-tool/ui');

    // Cross-plugin hijack, host route hijack, traversal, protocol-relative, query strings all rejected
    expect(normalizePluginDeepLinkPrefix('/plugins/other-plugin', 'demo-tool')).toBeNull();
    expect(normalizePluginDeepLinkPrefix('/admin', 'demo-tool')).toBeNull();
    expect(normalizePluginDeepLinkPrefix('/plugins/demo-tool/../other', 'demo-tool')).toBeNull();
    expect(normalizePluginDeepLinkPrefix('//evil.com/plugins/demo-tool', 'demo-tool')).toBeNull();
    expect(normalizePluginDeepLinkPrefix('/plugins/demo-tool?foo=1', 'demo-tool')).toBeNull();

    const valid = validatePluginManifest({
      id: 'demo-tool',
      name: { zh: '演示工具', en: 'Demo Tool' },
      description: { zh: '描述', en: 'Description' },
      version: '1.0.0',
      author: 'Tester',
      category: 'development',
      icon: 'terminal',
      permissions: ['ui:slots'],
      deepLinks: [
        {
          pathPrefix: '/plugins/demo-tool/',
          openMode: 'panel',
          title: { zh: '演示面板', en: 'Demo Panel' },
          icon: 'code',
        },
      ],
    });
    expect(valid.deepLinks).toEqual([
      {
        pathPrefix: '/plugins/demo-tool',
        openMode: 'panel',
        title: { zh: '演示面板', en: 'Demo Panel' },
        icon: 'code',
      },
    ]);

    expect(() =>
      validatePluginManifest({
        id: 'demo-tool',
        name: { zh: '演示', en: 'Demo' },
        description: { zh: '描述', en: 'Desc' },
        version: '1.0.0',
        author: 'Tester',
        category: 'development',
        icon: 'terminal',
        permissions: [],
        deepLinks: [{ pathPrefix: '/plugins/victim-plugin' }],
      }),
    ).toThrow(/scoped under/);
  });

  it('publishes deepLinks only while plugin is enabled and hot-removes them on disable or uninstall', () => {
    const engine = getPluginEngine(server.db);

    // Install custom plugin declaring deepLinks
    engine.createCustomPlugin({
      manifest: {
        id: 'hot-tracker',
        name: { zh: '任务追踪', en: 'Hot Tracker' },
        description: { zh: '热插拔深链接测试', en: 'Hot-plug deep link test' },
        version: '1.0.0',
        author: 'Tester',
        category: 'development',
        icon: 'bolt',
        permissions: ['ui:slots'],
        deepLinks: [
          {
            pathPrefix: '/plugins/hot-tracker',
            openMode: 'panel',
            title: { zh: '任务追踪', en: 'Hot Tracker' },
            icon: 'bolt',
          },
        ],
        ui: {
          panelHtml: '<section>Hot Tracker</section>',
        },
      },
      enabled: true,
    });

    let rt = engine.buildRuntime('main');
    expect(rt.deepLinks.some((d) => d.pluginId === 'hot-tracker' && d.pathPrefix === '/plugins/hot-tracker')).toBe(true);

    // Disable -> deepLink immediately disappears from runtime
    engine.togglePlugin('hot-tracker', false);
    rt = engine.buildRuntime('main');
    expect(rt.deepLinks.some((d) => d.pluginId === 'hot-tracker')).toBe(false);

    // Re-enable -> deepLink immediately re-appears
    engine.togglePlugin('hot-tracker', true);
    rt = engine.buildRuntime('main');
    expect(rt.deepLinks.some((d) => d.pluginId === 'hot-tracker' && d.pathPrefix === '/plugins/hot-tracker')).toBe(true);

    // Uninstall -> deepLink removed
    engine.uninstallPlugin('hot-tracker');
    rt = engine.buildRuntime('main');
    expect(rt.deepLinks.some((d) => d.pluginId === 'hot-tracker')).toBe(false);
  });

  it('auto-derives deepLinks backwards-compatibly for legacy plugins without manifest.deepLinks', () => {
    const engine = getPluginEngine(server.db);

    engine.createCustomPlugin({
      manifest: {
        id: 'legacy-ui-plugin',
        name: { zh: '旧版面板插件', en: 'Legacy UI Plugin' },
        description: { zh: '无 deepLinks 字段', en: 'No explicit deepLinks' },
        version: '1.0.0',
        author: 'Tester',
        category: 'productivity',
        icon: 'sparkles',
        permissions: ['ui:slots'],
        ui: {
          panelHtml: '<section>Legacy</section>',
        },
      },
      enabled: true,
    });

    const rt = engine.buildRuntime('main');
    expect(rt.deepLinks).toContainEqual(
      expect.objectContaining({
        pluginId: 'legacy-ui-plugin',
        pathPrefix: '/plugin-ui/legacy-ui-plugin',
        openMode: 'panel',
      }),
    );
  });
});
