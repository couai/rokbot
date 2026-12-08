import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  PLUGIN_API_VERSION,
  RESERVED_PLUGIN_IDS,
  definePlugin,
  defineTool,
  namespaceToolName,
  sanitizePluginFiles,
  validatePluginManifest,
} from '../sdk/index.mjs';
import {
  discoverInstalledPlugins,
  installPluginBundle,
  installPluginFromDir,
  loadExternalPluginRecord,
  readExternalPluginUiAsset,
  uninstallPluginDir,
} from '../sdk/loader.mjs';
import {
  createMarketplaceManager,
  searchMarketplaceCatalog,
  validateRegistryUrl,
} from '../registry/marketplace.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

test('definePlugin, defineTool, namespaceToolName and validatePluginManifest enforce SDK rules', () => {
  const tool = defineTool({ name: 'echo_text', description: 'Echo input text' });
  assert.equal(tool.name, 'echo_text');
  assert.equal(namespaceToolName('hello-world', 'echo_text'), 'plg_hello_world_echo_text');
  assert.equal(namespaceToolName('hello-world', 'plg_hello_world_ping'), 'plg_hello_world_ping');
  assert.throws(() => namespaceToolName('__host__', 'ping'));

  for (const reserved of RESERVED_PLUGIN_IDS) {
    assert.throws(() => validatePluginManifest({
      id: reserved,
      version: '1.0.0',
      name: 'Bad',
      entry: 'index.mjs',
    }));
  }

  assert.throws(() => validatePluginManifest({
    id: 'bad-entry',
    version: '1.0.0',
    name: 'Bad',
    entry: '../escape.mjs',
  }));

  const valid = validatePluginManifest({
    id: 'demo-tool',
    apiVersion: PLUGIN_API_VERSION,
    version: '1.2.3',
    name: { zh: '演示插件', en: 'Demo Tool' },
    description: { zh: '测试', en: 'Test' },
    entry: './index.mjs',
    category: 'development',
    tags: ['Demo', 'demo', 'CLI'],
    permissions: { network: ['https://api.example.com/v1'], filesystem: 'workspace', shell: false },
    ui: { entry: 'ui/index.html', title: 'Demo UI' },
  });
  assert.equal(valid.entry, 'index.mjs');
  assert.deepEqual(valid.tags, ['Demo', 'CLI']);
  assert.deepEqual(valid.permissions, {
    network: ['https://api.example.com'],
    filesystem: 'workspace',
    shell: false,
  });

  assert.throws(() => sanitizePluginFiles([{ path: '../evil.txt', content: 'x' }]));
  assert.throws(() => definePlugin({}));
});

test('installPluginBundle, discoverInstalledPlugins, loadExternalPluginRecord and uninstallPluginDir lifecycle', async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'rokbot-plg-sdk-'));
  try {
    const manifest = {
      id: 'sample-greeter',
      apiVersion: 1,
      version: '0.1.0',
      name: { zh: '问候插件', en: 'Sample Greeter' },
      description: 'Greet users',
      entry: 'index.mjs',
      category: 'utilities',
      ui: { entry: 'ui/index.html' },
    };
    const entrySource = `
      export default {
        tools: [{ name: 'greet', description: 'Greet', inputSchema: { type: 'object', properties: {} } }],
        async start(ctx) {
          this.sdkApiVersion = ctx.sdk?.apiVersion;
        },
        async call(req) {
          return { status: 'completed', output: 'hi:' + req.toolId + ':' + req.namespacedToolId };
        },
        async handleCommand(cmd, args) {
          return { ok: true, cmd, args };
        },
      };
    `;
    const installed = await installPluginBundle({
      profile,
      manifest,
      files: [
        { path: 'index.mjs', encoding: 'utf8', content: entrySource },
        { path: 'ui/index.html', encoding: 'utf8', content: '<h1>Greeter UI</h1>' },
      ],
    });
    assert.equal(installed.id, 'sample-greeter');

    const discovered = await discoverInstalledPlugins({ profile });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].id, 'sample-greeter');

    const asset = await readExternalPluginUiAsset(discovered[0], '/');
    assert.equal(asset.contentType, 'text/html; charset=utf-8');
    assert.equal(Buffer.from(asset.contentBase64, 'base64').toString('utf8'), '<h1>Greeter UI</h1>');
    await assert.rejects(() => readExternalPluginUiAsset(discovered[0], '../../rokbot-plugin.json'));

    const record = await loadExternalPluginRecord(discovered[0]);
    const plugin = await record.factory({});
    assert.equal(plugin.thirdParty, true);
    assert.equal(plugin.removable, true);
    assert.equal(plugin.ui?.path, '/plugin-ui/sample-greeter/');
    const started = await plugin.start({});
    assert.equal(started.tools[0].name, 'plg_sample_greeter_greet');
    const callRes = await plugin.call({ toolId: 'plg_sample_greeter_greet' });
    assert.equal(callRes.output, 'hi:greet:plg_sample_greeter_greet');
    const cmdRes = await plugin.handleCommand('ping', { n: 1 });
    assert.deepEqual(cmdRes, { ok: true, cmd: 'ping', args: { n: 1 } });

    await uninstallPluginDir({ profile, pluginId: 'sample-greeter' });
    assert.deepEqual(await discoverInstalledPlugins({ profile }), []);
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});

test('installPluginFromDir installs hello-world starter plugin cleanly', async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'rokbot-plg-example-'));
  try {
    const res = await installPluginFromDir({
      profile,
      sourceDir: path.join(REPO_ROOT, 'plugins/examples/hello-world'),
    });
    assert.equal(res.id, 'hello-world');
    const found = await discoverInstalledPlugins({ profile });
    assert.equal(found.length, 1);
    const asset = await readExternalPluginUiAsset(found[0], '/');
    assert.ok(asset && asset.contentType.includes('text/html'));
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});

test('validateRegistryUrl blocks unsafe URLs and marketplace supports third-party registry search + SHA-256 resolve', async () => {
  assert.throws(() => validateRegistryUrl('http://example.com/registry.json'));
  assert.throws(() => validateRegistryUrl('https://localhost/registry.json'));
  assert.throws(() => validateRegistryUrl('https://127.0.0.1/registry.json'));
  assert.throws(() => validateRegistryUrl('https://192.168.1.10/registry.json'));
  assert.throws(() => validateRegistryUrl('https://169.254.169.254/latest/meta-data/'));
  assert.throws(() => validateRegistryUrl('https://user:pass@plugins.example.com/index.json'));
  assert.equal(validateRegistryUrl('https://plugins.example.com/registry.json'), 'https://plugins.example.com/registry.json');

  const thirdPartyBundle = JSON.stringify({
    manifest: {
      id: 'remote-linters',
      apiVersion: 1,
      version: '2.0.0',
      name: { zh: '代码检查器', en: 'Remote Linters' },
      description: 'Run lint checks',
      entry: 'index.mjs',
      category: 'development',
    },
    files: [
      { path: 'index.mjs', encoding: 'utf8', content: 'export default { tools: [] };' },
    ],
  });
  const goodSha = createHash('sha256').update(thirdPartyBundle).digest('hex');

  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'rokbot-mkt-'));
  try {
    const manager = createMarketplaceManager({
      dataDir,
      builtinCatalogPath: path.join(REPO_ROOT, 'plugins/registry/index.json'),
      examplesDir: path.join(REPO_ROOT, 'plugins/examples'),
      fetchImpl: async url => {
        if (url === 'https://plugins.example.com/index.json') {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                plugins: [{
                  id: 'remote-linters',
                  name: { zh: '代码检查器', en: 'Remote Linters' },
                  description: 'Third-party lint runner',
                  category: 'development',
                  bundleUrl: 'https://plugins.example.com/remote-linters.json',
                  sha256: goodSha,
                }],
              };
            },
          };
        }
        if (url === 'https://plugins.example.com/remote-linters.json') {
          return {
            ok: true,
            status: 200,
            async text() {
              return thirdPartyBundle;
            },
          };
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    });

    await manager.addRegistry({ url: 'https://plugins.example.com/index.json', name: 'Example Registry' });
    const searchRes = await manager.search({ q: 'linters', category: 'development' });
    assert.equal(searchRes.items.length, 1);
    assert.equal(searchRes.items[0].id, 'remote-linters');
    assert.equal(searchRes.items[0].source, 'third-party');

    const resolved = await manager.resolveBundle({ pluginId: 'remote-linters' });
    assert.equal(resolved.manifest.id, 'remote-linters');
    assert.equal(resolved.source, 'third-party');

    // Catalog search scoring ranks exact ID match first
    const ordered = searchMarketplaceCatalog([
      { id: 'z-helper', name: 'Hello Helper', description: 'misc', tags: [] },
      { id: 'hello-world', name: 'Starter', description: 'desc', tags: [] },
    ], { q: 'hello-world' });
    assert.equal(ordered[0].id, 'hello-world');

    await manager.removeRegistry('https://plugins.example.com/index.json');
    const afterRemove = await manager.search({ q: 'remote-linters' });
    assert.equal(afterRemove.items.length, 0);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('plugins/registry/index.json and host/server/plugin-registry.json are identical', async () => {
  const canonical = JSON.parse(await readFile(path.join(REPO_ROOT, 'plugins/registry/index.json'), 'utf8'));
  const hostCopy = JSON.parse(await readFile(path.join(REPO_ROOT, 'host/server/plugin-registry.json'), 'utf8'));
  assert.deepEqual(hostCopy, canonical);
  assert.ok(Array.isArray(canonical.plugins) && canonical.plugins.length >= 5);
});
