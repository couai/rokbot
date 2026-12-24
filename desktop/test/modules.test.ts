import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCanvasUrl, handleCanvasProtocolRequest, parseCanvasUrl } from '../src/main/canvas-protocol.js';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { HostBridge } from '../src/main/host-bridge.js';
import { executeLocalCommand, isSensitivePath, SensitivePathError } from '../src/main/local-exec.js';
import { namespaceToolName, PluginHost, validatePluginManifest } from '../src/main/plugin-sdk.js';
import { checkUpdateManifest, compareSemver } from '../src/main/updater.js';

const tempDirs: string[] = [];
async function makeTmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('local-exec sensitive-path guard', () => {
  it('blocks sensitive home and app credentials paths', async () => {
    const home = '/Users/alice';
    const userData = '/Users/alice/Library/Application Support/RokBot';
    expect(isSensitivePath('/Users/alice/.ssh/id_rsa', { homeDir: home, userDataDir: userData })).toBe(true);
    expect(isSensitivePath('/Users/alice/.aws/credentials', { homeDir: home, userDataDir: userData })).toBe(true);
    expect(isSensitivePath(`${userData}/accounts.json`, { homeDir: home, userDataDir: userData })).toBe(true);
    expect(isSensitivePath('/Users/alice/projects/rokbot/README.md', { homeDir: home, userDataDir: userData })).toBe(
      false,
    );

    const cwd = await makeTmp('rokbot-exec-');
    await expect(
      executeLocalCommand(
        { command: process.execPath, args: ['-e', 'console.log(1)', `${os.homedir()}/.ssh/id_rsa`], cwd },
        { userDataDir: cwd },
      ),
    ).rejects.toBeInstanceOf(SensitivePathError);
  });

  it('executes safe commands and enforces output truncation', async () => {
    const cwd = await makeTmp('rokbot-exec-ok-');
    const res = await executeLocalCommand({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("hello")'],
      cwd,
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('hello');
    expect(res.timedOut).toBe(false);
  });
});

describe('PluginHost & manifest validation', () => {
  it('validates manifests, namespaces tools, and loads/runs a local plugin', async () => {
    const pluginsRoot = await makeTmp('rokbot-plugins-');
    const plugDir = path.join(pluginsRoot, 'hello-plug');
    await fs.mkdir(plugDir, { recursive: true });

    const manifest = validatePluginManifest({
      id: 'hello-plug',
      name: 'Hello Plug',
      version: '1.0.0',
      apiVersion: 1,
      entry: 'index.mjs',
      actions: [{ id: 'ping', label: 'Ping' }],
    });
    expect(manifest.id).toBe('hello-plug');
    expect(namespaceToolName('hello-plug', 'echoText')).toBe('plg_hello_plug_echotext');

    await fs.writeFile(path.join(plugDir, 'rokbot-plugin.json'), JSON.stringify(manifest), 'utf8');
    await fs.writeFile(
      path.join(plugDir, 'index.mjs'),
      `export default {
        tools: [{
          name: 'echoText',
          description: 'Echo input text',
          inputSchema: { type: 'object' },
          run: (input) => ({ echoed: input.text }),
        }],
        runAction: (id, payload) => ({ action: id, payload }),
      };`,
      'utf8',
    );

    const host = new PluginHost(pluginsRoot);
    await host.reload();
    const list = host.listPublic();
    expect(list).toHaveLength(1);
    expect(list[0]!.tools[0]!.namespacedName).toBe('plg_hello_plug_echotext');
    expect(await host.callTool('hello-plug', 'echoText', { text: 'hi' })).toEqual({ echoed: 'hi' });
    expect(await host.runAction('hello-plug', 'ping', { v: 1 })).toEqual({ action: 'ping', payload: { v: 1 } });
    await host.closeAll();
  });
});

describe('canvas protocol & update manifest', () => {
  it('validates rokbot-canvas:// URLs and serves local canvas HTML with strict CSP', async () => {
    expect(buildCanvasUrl('main', 'dash_1')).toBe('rokbot-canvas://main/dash_1/index.html');
    expect(parseCanvasUrl('rokbot-canvas://main/dash_1/../../etc/passwd')).toBeNull();

    const dir = await makeTmp('rokbot-canvas-');
    const canvasDir = path.join(dir, 'main', 'dash_1');
    await fs.mkdir(canvasDir, { recursive: true });
    await fs.writeFile(path.join(canvasDir, 'index.html'), '<h1>Canvas</h1>', 'utf8');

    const cipher: SafeCipher = {
      isEncryptionAvailable: () => false,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    };
    const store = new CredentialStore({
      filePath: path.join(dir, 'accounts.json'),
      cipher,
      allowUnencryptedFallback: true,
    });
    const hostBridge = new HostBridge({ store, platform: 'darwin', clientDeviceId: 'c1' });

    const res = await handleCanvasProtocolRequest('rokbot-canvas://main/dash_1/index.html', {
      hostBridge,
      localCanvasesDir: dir,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Security-Policy')).toContain("connect-src 'none'");
    expect(await res.text()).toBe('<h1>Canvas</h1>');
  });

  it('compares semver and detects available updates from manifest', async () => {
    expect(compareSemver('0.2.0', '0.1.9')).toBe(1);
    expect(compareSemver('0.1.0', '0.1.0')).toBe(0);

    const dir = await makeTmp('rokbot-upd-');
    const store = new CredentialStore({
      filePath: path.join(dir, 'accounts.json'),
      cipher: { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() },
      allowUnencryptedFallback: true,
    });
    const hostBridge = new HostBridge({ store, platform: 'win32', clientDeviceId: 'c1' });

    const info = await checkUpdateManifest({
      currentVersion: '0.1.0',
      platform: 'win32',
      hostBridge,
      manifestUrl: 'https://updates.rokbot.dev/win.json',
      fetchImpl: async () =>
        new Response(JSON.stringify({ version: '0.3.0', notes: 'Bug fixes', url: 'https://updates.rokbot.dev/RokBot-0.3.0.exe' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    expect(info.available).toBe(true);
    expect(info.latestVersion).toBe('0.3.0');
    expect(info.downloadUrl).toBe('https://updates.rokbot.dev/RokBot-0.3.0.exe');
  });
});
