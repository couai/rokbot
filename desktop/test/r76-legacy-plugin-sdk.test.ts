import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CuaDriver, createNullSafeAdapter } from '../src/main/cua-driver.js';
import type { HostBridge } from '../src/main/host-bridge.js';
import {
  buildLegacyPluginDescriptors,
  LegacyHostComputerBridge,
} from '../src/main/legacy-host-computer.js';
import { compareSemver, PluginHost, validatePluginManifest } from '../src/main/plugin-sdk.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

const SAMPLE_MANIFEST = {
  id: 'demo-ext',
  apiVersion: 1,
  version: '1.2.3',
  name: { zh: '示例插件', en: 'Demo Extension' },
  description: { zh: '测试安装与卸载', en: 'Test install & uninstall' },
  entry: 'index.mjs',
  category: 'development',
  ui: { entry: 'ui/index.html', title: 'Demo UI' },
  actions: [{ id: 'ping', label: 'Ping' }],
};

const SAMPLE_ENTRY = `
export default {
  tools: [
    {
      name: 'echo',
      description: 'Echoes text',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      async run(input) {
        return { echoed: input?.text ?? '' };
      },
    },
  ],
  async runAction(actionId, payload) {
    if (actionId === 'ping') return { pong: true, payload };
    throw new Error('unknown action');
  },
};
`;

const SAMPLE_HTML = '<!doctype html><html><body><h1>Demo Plugin UI</h1></body></html>';

describe('r76 desktop PluginHost SDK & LegacyHostComputerBridge integration', () => {
  it('installs, persists toggle state, reads UI assets safely, and uninstalls plugins', async () => {
    const pluginsDir = await makeTempDir('rokbot-plugins-');
    const host = new PluginHost(pluginsDir);

    const installed = await host.installBundle({
      manifest: SAMPLE_MANIFEST,
      files: [
        { path: 'index.mjs', content: SAMPLE_ENTRY },
        { path: 'ui/index.html', content: SAMPLE_HTML },
      ],
    });
    expect(installed.ok).toBe(true);
    expect(installed.id).toBe('demo-ext');
    expect(host.listInstalled().find((p) => p.id === 'demo-ext')?.enabled).toBe(true);

    // Execute tool and action
    expect(await host.callTool('demo-ext', 'echo', { text: 'hello' })).toEqual({ echoed: 'hello' });
    expect(await host.runAction('demo-ext', 'ping', { v: 1 })).toEqual({ pong: true, payload: { v: 1 } });

    // Read UI asset safely
    const asset = await host.readUiAsset('demo-ext', 'ui/index.html');
    expect(asset.ok).toBe(true);
    expect(asset.contentType).toContain('text/html');
    expect(Buffer.from(asset.dataBase64, 'base64').toString('utf8')).toContain('Demo Plugin UI');

    // Reject path traversal
    await expect(host.readUiAsset('demo-ext', '../secret.txt')).rejects.toThrow();

    // Reject traversal bundle install
    await expect(
      host.installBundle({
        manifest: { ...SAMPLE_MANIFEST, id: 'bad-ext' },
        files: [{ path: '../escape.mjs', content: 'export default {};' }],
      }),
    ).rejects.toThrow();

    // Toggle off persists to .state.json across fresh PluginHost instance
    await host.togglePlugin('demo-ext', false);
    const listDisabled = host.listInstalled().find((p) => p.id === 'demo-ext');
    expect(listDisabled?.enabled).toBe(false);
    expect(listDisabled?.running).toBe(false);

    const host2 = new PluginHost(pluginsDir);
    await host2.reload();
    expect(host2.listInstalled().find((p) => p.id === 'demo-ext')?.enabled).toBe(false);
    await expect(host2.runAction('demo-ext', 'ping', {})).rejects.toThrow(/not loaded/i);

    // Toggle back on & uninstall
    await host2.togglePlugin('demo-ext', true);
    expect(host2.listInstalled().find((p) => p.id === 'demo-ext')?.running).toBe(true);

    await host2.uninstallPlugin('demo-ext');
    expect(host2.listInstalled()).toHaveLength(0);
    await host2.closeAll();
  });

  it('handles __host__ plugin.install / list / toggle / uiAsset / action / tool / uninstall via LegacyHostComputerBridge', async () => {
    const userDataDir = await makeTempDir('rokbot-userdata-');
    const pluginHost = new PluginHost(path.join(userDataDir, 'plugins'));
    const plat = process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'linux';
    const driver = new CuaDriver({ adapter: createNullSafeAdapter(plat) });
    const fakeHostBridge = {} as HostBridge;

    const bridge = new LegacyHostComputerBridge({
      driver,
      hostBridge: fakeHostBridge,
      pluginHost,
      userDataDir,
    });
    const exec = (frame: Record<string, unknown>) =>
      (
        bridge as unknown as {
          executePluginCommand: (f: Record<string, unknown>) => Promise<unknown>;
        }
      ).executePluginCommand(frame);

    const installRes = (await exec({
      pluginId: '__host__',
      command: 'plugin.install',
      args: {
        manifest: SAMPLE_MANIFEST,
        files: {
          'index.mjs': SAMPLE_ENTRY,
          'ui/index.html': SAMPLE_HTML,
        },
      },
    })) as { ok: boolean; id: string };
    expect(installRes.ok).toBe(true);
    expect(installRes.id).toBe('demo-ext');

    const descriptors = await buildLegacyPluginDescriptors(driver, pluginHost);
    expect(descriptors.some((p) => p.id === 'cua-driver')).toBe(true);
    expect(descriptors.some((p) => p.id === 'demo-ext' && p.enabled === true)).toBe(true);

    const listRes = (await exec({ pluginId: '__host__', command: 'list' })) as {
      plugins: Array<{ id: string; enabled: boolean }>;
    };
    expect(listRes.plugins.some((p) => p.id === 'demo-ext' && p.enabled)).toBe(true);

    expect(
      await exec({
        pluginId: 'demo-ext',
        command: 'action',
        args: { actionId: 'ping', payload: { ok: 42 } },
      }),
    ).toEqual({ pong: true, payload: { ok: 42 } });

    expect(
      await exec({
        pluginId: 'demo-ext',
        command: 'callTool',
        args: { tool: 'echo', input: { text: 'bridge' } },
      }),
    ).toEqual({ echoed: 'bridge' });

    const assetRes = (await exec({
      pluginId: '__host__',
      command: 'plugin.uiAsset',
      args: { pluginId: 'demo-ext', path: 'ui/index.html' },
    })) as { ok: boolean; dataBase64: string };
    expect(assetRes.ok).toBe(true);
    expect(Buffer.from(assetRes.dataBase64, 'base64').toString('utf8')).toContain('Demo Plugin UI');

    await exec({
      pluginId: '__host__',
      command: 'plugin.toggle',
      args: { pluginId: 'demo-ext', enabled: false },
    });
    const listAfterToggle = (await exec({ pluginId: '__host__', command: 'list' })) as {
      plugins: Array<{ id: string; enabled: boolean }>;
    };
    expect(listAfterToggle.plugins.find((p) => p.id === 'demo-ext')?.enabled).toBe(false);

    await exec({
      pluginId: '__host__',
      command: 'plugin.uninstall',
      args: { pluginId: 'demo-ext' },
    });
    const listAfterUninstall = (await exec({ pluginId: '__host__', command: 'list' })) as {
      plugins: Array<{ id: string }>;
    };
    expect(listAfterUninstall.plugins.some((p) => p.id === 'demo-ext')).toBe(false);

    await pluginHost.closeAll();
  });

  it('supports SDK v2 manifest fields, compareSemver, reloadPlugin cache-bust, and watchPluginDir cleanup', async () => {
    expect(compareSemver('2.0.0', '1.9.9')).toBe(1);
    expect(compareSemver('1.2.0-beta.1', '1.2.0')).toBe(-1);

    const v2 = validatePluginManifest({
      id: 'agy-v2',
      apiVersion: 2,
      version: '1.2.0',
      name: { zh: 'AGY', en: 'AGY' },
      entry: 'index.mjs',
      permissions: {
        network: ['local', 'lan', 'tailcat', 'http://127.0.0.1:55999/health', 'https://api.example.com/v1'],
        filesystem: 'read-daemon',
        shell: false,
        botWake: true,
        notifications: true,
      },
      events: ['task_done', 'waiting_for_user'],
      promptInstructions: { zh: '先查状态', en: 'Check status first' },
    });
    expect(v2.apiVersion).toBe(2);
    expect(v2.permissions.network).toEqual([
      'local',
      'lan',
      'tailcat',
      'http://127.0.0.1:55999',
      'https://api.example.com',
    ]);
    expect(v2.permissions.filesystem).toBe('read-daemon');
    expect(v2.permissions.botWake).toBe(true);
    expect(v2.permissions.notifications).toBe(true);
    expect(v2.events).toEqual(['task_done', 'waiting_for_user']);

    expect(() =>
      validatePluginManifest({
        id: 'bad-http',
        apiVersion: 2,
        version: '1.0.0',
        name: 'Bad',
        entry: 'index.mjs',
        permissions: { network: ['http://public.example.com'] },
      }),
    ).toThrow(/https:/i);

    const pluginsDir = await makeTempDir('rokbot-plugins-v2-');
    const host = new PluginHost(pluginsDir);
    await host.installBundle({
      manifest: {
        id: 'reload-demo',
        apiVersion: 2,
        version: '1.0.0',
        name: 'Reload Demo',
        entry: 'index.mjs',
      },
      files: [
        { path: 'index.mjs', content: 'export default { tools: [{ name: "v", description: "v", run: () => "v1" }] };' },
      ],
    });
    expect(await host.callTool('reload-demo', 'v', {})).toBe('v1');

    // Overwrite entry file without bumping version and call reloadPlugin
    const pluginDir = path.join(pluginsDir, 'reload-demo');
    await fs.writeFile(
      path.join(pluginDir, 'index.mjs'),
      'export default { tools: [{ name: "v", description: "v", run: () => "v2" }] };',
    );
    await host.reloadPlugin('reload-demo');
    expect(await host.callTool('reload-demo', 'v', {})).toBe('v2');

    const w = await host.watchPluginDir(pluginDir);
    expect(w.ok).toBe(true);
    expect(host.unwatchPluginDir('reload-demo')).toBe(true);
    await host.closeAll();
  });
});
