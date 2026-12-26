import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import {
  CuaDriver,
  CuaHostRelay,
  resolveDesktopLocalToolPermission,
  shouldSyncLocalToolPermissionFromSse,
  type CuaPlatformAdapter,
} from '../src/main/cua-driver.js';
import { HostBridge } from '../src/main/host-bridge.js';
import { LocalPermissionStore } from '../src/main/local-permissions.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

const testCipher: SafeCipher = {
  isEncryptionAvailable: () => false,
  encryptString: (s) => Buffer.from(s, 'utf8'),
  decryptString: (b) => b.toString('utf8'),
};

function makeMinimalAdapter(platform: 'win32' | 'darwin' | 'linux' = 'win32'): CuaPlatformAdapter {
  return {
    platform,
    getDisplays: () => [],
    getPermissions: () => ({ accessibility: 'granted', screenRecording: 'granted', canPrompt: true }),
    openPermissionSettings: async () => true,
    captureScreen: async () => ({ base64: '', width: 1, height: 1, mimeType: 'image/png' }),
    getActiveWindow: async () => null,
    listWindows: async () => [],
    focusWindow: async () => true,
    launchApp: async () => ({ launched: true }),
    getUiTree: async () => ({ appName: '', windowTitle: '', nodes: [] }),
    mouseMove: async () => undefined,
    mouseClick: async () => undefined,
    mouseDrag: async () => undefined,
    mouseScroll: async () => undefined,
    typeText: async () => undefined,
    hotkey: async () => undefined,
    clipboardRead: async () => '',
    clipboardWrite: async () => undefined,
  };
}

async function startMockNativeHost(hostSettings: Record<string, unknown>) {
  const server = http.createServer((req, res) => {
    if (req.url === '/local/computers/register' && req.method === 'POST') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url?.includes('/rpc') && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => {
        body += String(c);
      });
      req.on('end', () => {
        const parsed = body ? (JSON.parse(body) as { method?: string }) : {};
        if (parsed.method === 'getHostSettings' || req.url?.endsWith('/getHostSettings')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(hostSettings));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({}));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(hostSettings));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${port}`;
}

async function waitFor(pred: () => Promise<boolean> | boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

describe('Native CuaHostRelay localToolPermission sync on connect', () => {
  it('syncs fresh desktop LocalPermissionStore from Host global localToolPermission on native registerNow', async () => {
    const baseUrl = await startMockNativeHost({ localToolPermission: 'always' });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-perm-sync-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const store = new CredentialStore({
      filePath: path.join(tmpDir, 'accounts.json'),
      cipher: testCipher,
      allowUnencryptedFallback: true,
    });
    await store.load();
    await store.upsertAccount({
      gatewayUrl: baseUrl,
      deviceId: 'dev-win-1',
      clientDeviceId: 'cid-win-1',
      token: 'T'.repeat(43),
      label: 'Native',
      makeActive: true,
    });

    const permissionStore = new LocalPermissionStore({
      baseDir: path.join(tmpDir, 'local-exec'),
      defaultPermission: 'ask',
    });
    await permissionStore.load();
    expect(await permissionStore.getPermission()).toBe('ask');

    const hostBridge = new HostBridge({
      store,
      platform: 'win32',
      clientDeviceId: 'cid-win-1',
    });
    const driver = new CuaDriver({
      platform: 'win32',
      machineId: 'cid-win-1',
      permissionStore,
      adapter: makeMinimalAdapter('win32'),
    });
    const relay = new CuaHostRelay({
      driver,
      hostBridge,
      store,
      machineId: 'cid-win-1',
      permissionStore,
      userDataDir: tmpDir,
    });
    cleanups.push(() => relay.stop());

    await relay.registerNow();
    await waitFor(async () => (await permissionStore.getPermission()) === 'always');
    expect(await permissionStore.getPermission()).toBe('always');
  });

  it('prefers canonical machineId over legacy win-<deviceId> and falls back to legacy key when canonical is absent', async () => {
    const baseUrl = await startMockNativeHost({
      localToolPermission: 'ask',
      localToolPermissionByMachineId: {
        'win-dev-legacy': 'always',
      },
    });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-perm-legacy-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const store = new CredentialStore({
      filePath: path.join(tmpDir, 'accounts.json'),
      cipher: testCipher,
      allowUnencryptedFallback: true,
    });
    await store.load();
    await store.upsertAccount({
      gatewayUrl: baseUrl,
      deviceId: 'dev-legacy',
      clientDeviceId: '4cbed630ec079a1b0f6f70e6276eef32',
      token: 'T'.repeat(43),
      label: 'Migrated',
      makeActive: true,
    });

    const permissionStore = new LocalPermissionStore({
      baseDir: path.join(tmpDir, 'local-exec'),
      defaultPermission: 'ask',
    });
    await permissionStore.load();

    const hostBridge = new HostBridge({
      store,
      platform: 'win32',
      clientDeviceId: '4cbed630ec079a1b0f6f70e6276eef32',
    });
    const driver = new CuaDriver({
      platform: 'win32',
      machineId: '4cbed630ec079a1b0f6f70e6276eef32',
      permissionStore,
      adapter: makeMinimalAdapter('win32'),
    });
    const relay = new CuaHostRelay({
      driver,
      hostBridge,
      store,
      machineId: '4cbed630ec079a1b0f6f70e6276eef32',
      permissionStore,
      userDataDir: tmpDir,
    });
    cleanups.push(() => relay.stop());

    await relay.registerNow();
    await waitFor(async () => (await permissionStore.getPermission()) === 'always');
    expect(await permissionStore.getPermission()).toBe('always');
  });

  it('ignores unrelated host-settings SSE fields and resolves canonical machineId before legacy fallback', () => {
    expect(shouldSyncLocalToolPermissionFromSse({ fields: ['pinnedAgentIds', 'updates'] })).toBe(false);
    expect(shouldSyncLocalToolPermissionFromSse({ fields: ['localToolPermission'] })).toBe(true);
    expect(shouldSyncLocalToolPermissionFromSse({ fields: ['localToolPermissionByMachineId'] })).toBe(true);
    expect(shouldSyncLocalToolPermissionFromSse({ localToolPermission: 'always' })).toBe(true);

    expect(
      resolveDesktopLocalToolPermission(
        {
          localToolPermission: 'ask',
          localToolPermissionByMachineId: {
            '4cbed630ec079a1b0f6f70e6276eef32': 'never',
            'win-dev-legacy': 'always',
          },
        },
        ['4cbed630ec079a1b0f6f70e6276eef32', 'win-dev-legacy'],
      ),
    ).toBe('never');

    expect(
      resolveDesktopLocalToolPermission(
        {
          localToolPermission: 'never',
          localToolPermissionByMachineId: {},
        },
        ['toString', '__proto__', 'constructor'],
      ),
    ).toBe('never');
  });
});
