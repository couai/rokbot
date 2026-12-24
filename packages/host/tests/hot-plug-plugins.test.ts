import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { getPluginEngine } from '../src/plugins/engine.js';
import {
  clearRegistryCache,
  fetchAndVerifyRemoteBundle,
  readInstalledPluginStaticAsset,
  sanitizeBundleFiles,
  validateRegistryUrl,
} from '../src/plugins/hot-plug.js';

describe('Host-native hot-plug plugin registry & static UI loader', () => {
  let tmpDir: string;
  let server: HostServer;

  beforeEach(async () => {
    clearRegistryCache();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-hotplug-'));
    server = createHostServer({ dataDir: tmpDir, port: 0, forceDemoLlm: true });
    server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
  });

  afterEach(async () => {
    clearRegistryCache();
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects non-HTTPS, credentialed, and private registry URLs', () => {
    expect(() => validateRegistryUrl('http://example.com/reg.json')).toThrow(/HTTPS/i);
    expect(() => validateRegistryUrl('https://user:pass@example.com/reg.json')).toThrow(/credentials/i);
    expect(() => validateRegistryUrl('https://127.0.0.1/reg.json')).toThrow(/Private/i);
    expect(() => validateRegistryUrl('https://192.168.1.5/reg.json')).toThrow(/Private/i);
    expect(validateRegistryUrl('https://updates.rokbot.cosfoc.com/plugins/registry.json')).toBe(
      'https://updates.rokbot.cosfoc.com/plugins/registry.json',
    );
  });

  it('rejects traversal, absolute paths, backslashes, NUL bytes, >40 files, and >2MB bundles', () => {
    expect(() => sanitizeBundleFiles([{ path: '../evil.js', content: 'x' }])).toThrow(/traversal/i);
    expect(() => sanitizeBundleFiles([{ path: '/etc/passwd', content: 'x' }])).toThrow(/Invalid/i);
    expect(() => sanitizeBundleFiles([{ path: 'ui\\index.html', content: 'x' }])).toThrow(/Invalid/i);
    expect(() => sanitizeBundleFiles([{ path: 'ui/a\0b.html', content: 'x' }])).toThrow(/Invalid/i);
    const tooMany = Array.from({ length: 41 }, (_, i) => ({ path: `f${i}.txt`, content: 'ok' }));
    expect(() => sanitizeBundleFiles(tooMany)).toThrow(/40/);
    expect(() =>
      sanitizeBundleFiles([{ path: 'big.bin', content: 'a'.repeat(2 * 1024 * 1024 + 1) }]),
    ).toThrow(/2097152/);
  });

  it('rejects SHA-256 mismatch when fetching remote bundle', async () => {
    const payload = JSON.stringify({
      manifest: { id: 'demo-ext', version: '1.0.0', name: 'Demo' },
      files: [{ path: 'ui/index.html', content: '<h1>hi</h1>' }],
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(payload, { status: 200 }));
    await expect(
      fetchAndVerifyRemoteBundle({
        bundleUrl: 'https://plugins.example.com/bundle.json',
        expectedSha256: '0'.repeat(64),
        fetchImpl: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/SHA-256 mismatch/i);
  });

  it('runs full remote registry fetch -> install -> list -> static UI -> toggle -> uninstall cycle', async () => {
    const bundleObj = {
      manifest: {
        id: 'acme-panel',
        version: '1.0.0',
        name: { zh: 'ACME 面板', en: 'ACME Panel' },
        description: { zh: '测试扩展', en: 'Test extension' },
        category: 'productivity',
        ui: { entry: 'ui/index.html' },
      },
      files: [
        { path: 'ui/index.html', encoding: 'utf8', content: '<!doctype html><h1>ACME OK</h1>' },
        { path: 'ui/style.css', encoding: 'utf8', content: 'h1 { color: green; }' },
      ],
    };
    const bundleText = JSON.stringify(bundleObj);
    const sha256 = createHash('sha256').update(bundleText).digest('hex');

    const registryUrl = 'https://plugins.example.com/registry.json';
    const bundleUrl = 'https://plugins.example.com/acme-1.0.0.json';
    const badRegUrl = 'https://broken.example.com/registry.json';

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === registryUrl) {
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            plugins: [
              {
                id: 'acme-panel',
                name: { zh: 'ACME 面板', en: 'ACME Panel' },
                description: { zh: '测试扩展', en: 'Test extension' },
                version: '1.0.0',
                category: 'productivity',
                hasUi: true,
                bundleUrl,
                sha256,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === bundleUrl) {
        return new Response(bundleText, { status: 200 });
      }
      return new Response('boom', { status: 502 });
    });

    const engine = getPluginEngine(server.db, { bus: server.bus });
    engine.setFetchImpl(fetchMock as unknown as typeof fetch);

    server.db.setJsonScope('plugin_registries', [
      { url: registryUrl, name: 'ACME' },
      { url: badRegUrl, name: 'Broken' },
    ]);

    // List discovers remote plugin and collects per-registry error
    const mkt = await engine.listMarketplaceWithRemote('', 'all');
    const found = mkt.items.find((i) => i.id === 'acme-panel') as (typeof mkt.items)[number] & { source?: string };
    expect(found).toBeDefined();
    expect(found.builtin).toBe(false);
    expect(found.source).toBe('third-party');
    expect(mkt.errors.some((e) => e.url === badRegUrl)).toBe(true);

    // Install fetches bundle, verifies SHA-256, writes to <dataDir>/plugins/acme-panel/
    const installed = await engine.installRemoteOrBundlePlugin({ pluginId: 'acme-panel' });
    expect(installed.id).toBe('acme-panel');
    expect(installed.enabled).toBe(true);
    const installDir = path.join(tmpDir, 'plugins', 'acme-panel');
    expect(fs.existsSync(path.join(installDir, 'ui', 'index.html'))).toBe(true);

    // Static asset resolver serves valid files and rejects traversal
    const html = await readInstalledPluginStaticAsset({
      dataDir: tmpDir,
      pluginId: 'acme-panel',
      requestedPath: '/',
    });
    expect(html?.contentType).toContain('text/html');
    expect(html?.data.toString('utf8')).toContain('ACME OK');

    const escape = await readInstalledPluginStaticAsset({
      dataDir: tmpDir,
      pluginId: 'acme-panel',
      requestedPath: '../rokbot-plugin.json',
    });
    expect(escape).toBeNull();

    // Toggle off
    const toggled = engine.togglePlugin('acme-panel', false);
    expect(toggled.enabled).toBe(false);

    // Uninstall removes DB record and disk directory
    engine.uninstallPlugin('acme-panel');
    await new Promise((r) => setTimeout(r, 40));
    expect(engine.getInstalled('acme-panel')).toBeNull();
    expect(fs.existsSync(installDir)).toBe(false);
  });
});
