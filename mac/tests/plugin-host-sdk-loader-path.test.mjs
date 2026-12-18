import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PLUGIN_HOST_SRC = path.join(REPO_ROOT, 'mac/clients/desktop/plugins/plugin-host.mjs');
const PLUGIN_SDK_SRC = path.join(REPO_ROOT, 'plugins/sdk');

function makeInlinePluginPayload(id = 'packaged-note') {
  return {
    manifest: {
      id,
      apiVersion: 1,
      version: '1.0.0',
      name: { en: 'Packaged Note' },
      description: 'Test packaged SDK loader',
      entry: 'index.mjs',
    },
    files: [
      {
        path: 'index.mjs',
        encoding: 'utf8',
        content: `
          export default {
            tools: [{ name: 'add_note', description: 'Add note', inputSchema: { type: 'object', properties: {} } }],
            async call(req) { return { status: 'done', outputJson: JSON.stringify({ output: 'noted:' + req.toolId }) }; },
          };
        `,
      },
    ],
  };
}

test('createPluginHost resolves SDK loader in packaged app.asar layout and installs/uninstalls plugins', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'rokbot-packaged-asar-'));
  const profile = await mkdtemp(path.join(tmpdir(), 'rokbot-packaged-profile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const hostDir = path.join(root, 'app/local-client/plugins');
  const copiedPluginHost = path.join(hostDir, 'plugin-host.mjs');
  await mkdir(hostDir, { recursive: true });
  await copyFile(PLUGIN_HOST_SRC, copiedPluginHost);
  await cp(PLUGIN_SDK_SRC, path.join(root, 'app/plugins/sdk'), { recursive: true });

  const { createPluginHost } = await import(pathToFileURL(copiedPluginHost).href);
  const host = createPluginHost({ profile, factories: [], onEvents: () => {} });
  t.after(() => host.close());
  await host.reload();

  const installed = await host.installPlugin(makeInlinePluginPayload('packaged-note'));
  assert.equal(installed.ok, true);
  assert.equal(installed.plugin?.id, 'packaged-note');
  assert.ok(host.computer.tools.some(tool => tool.name === 'plg_packaged_note_add_note'));

  const uninstalled = await host.uninstallPlugin('packaged-note');
  assert.equal(uninstalled.ok, true);
  assert.equal(host.computer.tools.some(tool => tool.name === 'plg_packaged_note_add_note'), false);
});

test('getSdkLoader does not cache missing SDK loader and succeeds once SDK becomes available', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'rokbot-packaged-asar-retry-'));
  const profile = await mkdtemp(path.join(tmpdir(), 'rokbot-packaged-profile-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(profile, { recursive: true, force: true }));

  const hostDir = path.join(root, 'app/local-client/plugins');
  const copiedPluginHost = path.join(hostDir, 'plugin-host.mjs');
  await mkdir(hostDir, { recursive: true });
  await copyFile(PLUGIN_HOST_SRC, copiedPluginHost);

  const { createPluginHost } = await import(pathToFileURL(copiedPluginHost).href);
  const host = createPluginHost({ profile, factories: [], onEvents: () => {} });
  t.after(() => host.close());
  await host.reload();

  await assert.rejects(
    () => host.installPlugin(makeInlinePluginPayload('packaged-retry')),
    /Plugin SDK loader is unavailable/,
  );

  await cp(PLUGIN_SDK_SRC, path.join(root, 'app/plugins/sdk'), { recursive: true });

  const installed = await host.installPlugin(makeInlinePluginPayload('packaged-retry'));
  assert.equal(installed.ok, true);
  assert.equal(installed.plugin?.id, 'packaged-retry');
  assert.ok(host.computer.tools.some(tool => tool.name === 'plg_packaged_retry_add_note'));
});
