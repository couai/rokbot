import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    name: 'RokBot',
    getAppPath: () => process.cwd(),
    getPath: () => os.tmpdir(),
    getVersion: () => '0.3.13',
  },
  BrowserWindow: vi.fn(),
  clipboard: {},
  desktopCapturer: {},
  dialog: {},
  globalShortcut: {},
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  Menu: {},
  nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
  nativeTheme: {},
  Notification: { isSupported: () => false },
  powerMonitor: { on: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  screen: {},
  session: {},
  shell: { openExternal: vi.fn() },
  systemPreferences: {},
}));

import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import {
  CuaDriver,
  CuaHostRelay,
  type CuaPlatformAdapter,
  createNullSafeAdapter,
} from '../src/main/cua-driver.js';
import { HostBridge } from '../src/main/host-bridge.js';
import { createMainWindowOpenHandler } from '../src/main/index.js';
import { LegacyHostComputerBridge } from '../src/main/legacy-host-computer.js';
import { LocalPermissionStore } from '../src/main/local-permissions.js';
import { MacOsCuaDaemonClient } from '../src/main/macos-cua-daemon.js';
import { PluginHost } from '../src/main/plugin-sdk.js';
import { VoiceWsProxy } from '../src/main/voice-ws-proxy.js';
import { WindowsCuaWorkerClient } from '../src/main/win-cua-worker.js';

const testCipher: SafeCipher = {
  isEncryptionAvailable: () => false,
  encryptString: (plain) => Buffer.from(plain, 'utf8'),
  decryptString: (encrypted) => encrypted.toString('utf8'),
};

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeWrapperScript(dir: string, name: string, nodeScriptPath: string): Promise<string> {
  const isWin = process.platform === 'win32';
  const wrapperPath = path.join(dir, isWin ? `${name}.cmd` : `${name}.sh`);
  if (isWin) {
    await fs.writeFile(wrapperPath, `@echo off\r\n"${process.execPath}" "${nodeScriptPath}"\r\n`, 'utf8');
  } else {
    await fs.writeFile(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${nodeScriptPath}"\n`, 'utf8');
    await fs.chmod(wrapperPath, 0o755);
  }
  return wrapperPath;
}

function waitFor(predicate: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error(`waitFor timed out: ${label}`));
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()!()).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
  }
});

describe('Wave 61 P1 #1: Restrict /canvas/app/<id> window-open hijack to local/paired origin', () => {
  it('opens local Canvas viewer only for local/paired origins and sends external /canvas/app/<id> links to openExternal', async () => {
    const openedCanvas: string[] = [];
    const openedExternal: string[] = [];
    const downloaded: string[] = [];
    const pairedOrigin = 'https://paired-host.example:8443';
    const devOrigin = 'http://127.0.0.1:5173';

    const handler = createMainWindowOpenHandler({
      getAllowedDevUrl: () => devOrigin,
      isHostOrAppOrigin: (parsed) => {
        if (parsed.username || parsed.password) return false;
        if (parsed.protocol === 'rokbot-app:') return parsed.hostname === 'app';
        if (parsed.protocol === 'rokbot-host:' || parsed.protocol === 'rokbot:') return true;
        return parsed.origin === pairedOrigin || parsed.origin === devOrigin;
      },
      openCanvasWindow: (id) => openedCanvas.push(id),
      downloadUrl: (u) => downloaded.push(u),
      isAuthorizedDownloadUrl: () => false,
      withLocalProxyBootstrapToken: (u) => u,
      openExternal: (u) => openedExternal.push(u),
    });

    const trustedInit = { frame: { url: 'rokbot-app://app/index.html' } };

    // Allowed local app, dev, paired Host, rokbot-host://, and rokbot:// Canvas links
    expect(
      handler({ url: 'rokbot-app://app/canvas/app/cnv-local', frameName: '_blank', disposition: 'foreground-tab', ...trustedInit }),
    ).toEqual({ action: 'deny' });
    expect(
      handler({ url: `${devOrigin}/canvas/app/cnv-dev`, frameName: '_blank', disposition: 'foreground-tab', ...trustedInit }),
    ).toEqual({ action: 'deny' });
    expect(
      handler({ url: `${pairedOrigin}/canvas/app/cnv-host`, frameName: '_blank', disposition: 'foreground-tab', ...trustedInit }),
    ).toEqual({ action: 'deny' });
    expect(
      handler({ url: 'rokbot-host://acct-1/canvas/app/cnv-host-scheme', frameName: '_blank', disposition: 'foreground-tab', ...trustedInit }),
    ).toEqual({ action: 'deny' });
    expect(
      handler({ url: 'rokbot://app/canvas/app/cnv-deep', frameName: '_blank', disposition: 'foreground-tab', ...trustedInit }),
    ).toEqual({ action: 'deny' });

    expect(openedCanvas).toEqual(['cnv-local', 'cnv-dev', 'cnv-host', 'cnv-host-scheme', 'cnv-deep']);
    expect(downloaded).toEqual([]);
    expect(openedExternal).toEqual([]);

    // External third-party /canvas/app/<id> must NOT open local Canvas viewer even from a trusted initiator
    openedCanvas.length = 0;
    expect(
      handler({
        url: 'https://evil.example/canvas/app/cnv-1',
        frameName: '_blank',
        disposition: 'foreground-tab',
        ...trustedInit,
      }),
    ).toEqual({ action: 'deny' });
    expect(
      handler({
        url: 'https://paired-host.example.evil.example:8443/canvas/app/cnv-2',
        frameName: '_blank',
        disposition: 'foreground-tab',
        ...trustedInit,
      }),
    ).toEqual({ action: 'deny' });
    expect(
      handler({
        url: 'rokbot-app://evil/canvas/app/cnv-3',
        frameName: '_blank',
        disposition: 'foreground-tab',
        ...trustedInit,
      }),
    ).toEqual({ action: 'deny' });

    expect(openedCanvas).toEqual([]);
    expect(openedExternal).toEqual([
      'https://evil.example/canvas/app/cnv-1',
      'https://paired-host.example.evil.example:8443/canvas/app/cnv-2',
    ]);

    const indexSrc = await fs.readFile(path.resolve(process.cwd(), 'src/main/index.ts'), 'utf8');
    expect(indexSrc).toContain('isHostOrAppOrigin:');
  });
});

describe('Wave 61 P1 #2: VoiceWsProxy.close() race with in-flight ensureListening()', () => {
  it('closes pendingServer and rejects in-flight registerTarget cleanly without leaving an orphaned socket', async () => {
    const proxy = new VoiceWsProxy();
    cleanups.push(() => proxy.close());

    const regPromise = proxy.registerTarget({
      primaryUrl: 'ws://127.0.0.1:9999/local/voice/realtime',
    });
    const pendingBeforeClose = (proxy as unknown as { pendingServer: http.Server | null }).pendingServer;
    expect(pendingBeforeClose).not.toBeNull();

    // Close immediately while ensureListening() is still binding
    proxy.close();

    await expect(regPromise).rejects.toThrow(/closed/i);
    // Allow any microtask/libuv listen callback to flush
    await new Promise((r) => setTimeout(r, 40));

    expect((proxy as unknown as { server: http.Server | null }).server).toBeNull();
    expect((proxy as unknown as { pendingServer: http.Server | null }).pendingServer).toBeNull();
    expect(pendingBeforeClose?.listening).toBe(false);

    // Subsequent registerTarget calls after close() reject cleanly without binding
    await expect(
      proxy.registerTarget({ primaryUrl: 'ws://127.0.0.1:9999/local/voice/after-close' }),
    ).rejects.toThrow(/closed/i);
    expect((proxy as unknown as { server: http.Server | null }).server).toBeNull();
  });

  it('rejects stale in-flight registerTarget on resetForAccountSwitch while keeping proxy usable afterwards', async () => {
    const proxy = new VoiceWsProxy();
    cleanups.push(() => proxy.close());

    const staleReg = proxy.registerTarget({
      primaryUrl: 'ws://127.0.0.1:9999/local/voice/stale-account',
    });
    proxy.resetForAccountSwitch();

    await expect(staleReg).rejects.toThrow(/reset|closed/i);

    const freshUrl = await proxy.registerTarget({
      primaryUrl: 'ws://127.0.0.1:9999/local/voice/new-account',
    });
    expect(freshUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/voice-proxy\/[a-f0-9]{48}$/);
  });
});

describe('Wave 61 P1 #3: Forward top-level item.approvalId in CuaHostRelay.pollOnce()', () => {
  it('propagates top-level item.approvalId into args/input for polled CUA commands in ask mode', async () => {
    const dir = await makeTempDir('w61-cua-poll-appr-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(dir, 'local-exec'),
      defaultPermission: 'ask',
    });
    await permStore.load();

    const clicks: Array<{ x: number; y: number }> = [];
    const adapter: CuaPlatformAdapter = {
      platform: 'darwin',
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
      mouseClick: async (x, y) => {
        clicks.push({ x, y });
      },
      mouseDrag: async () => undefined,
      mouseScroll: async () => undefined,
      typeText: async () => undefined,
      hotkey: async () => undefined,
      clipboardRead: async () => '',
      clipboardWrite: async () => undefined,
    };

    const driver = new CuaDriver({
      platform: 'darwin',
      adapter,
      permissionStore: permStore,
      userDataDir: dir,
    });

    const postedResults: Array<Record<string, unknown>> = [];
    const queuedCommands: Array<Record<string, unknown>> = [
      // 1. Top-level approvalId + args object -> should pass ask mode
      {
        requestId: 'c1',
        action: 'cua_click',
        approvalId: 'rokbot-host-approval:poll-1',
        args: { x: 11, y: 22 },
      },
      // 2. Top-level approvalId + input object -> should pass ask mode
      {
        requestId: 'c2',
        action: 'cua_click',
        approvalId: 'rokbot-host-approval:poll-2',
        input: { x: 33, y: 44 },
      },
      // 3. Nested approvalId in args must not be overwritten by top-level approvalId
      {
        requestId: 'c3',
        action: 'cua_click',
        approvalId: 'rokbot-host-approval:outer-3',
        args: { x: 55, y: 66, approvalId: 'rokbot-host-approval:inner-3' },
      },
      // 4. Replaying poll-1 must fail
      {
        requestId: 'c4',
        action: 'cua_click',
        approvalId: 'rokbot-host-approval:poll-1',
        args: { x: 77, y: 88 },
      },
      // 5. Missing approvalId must fail in ask mode
      {
        requestId: 'c5',
        action: 'cua_click',
        args: { x: 99, y: 100 },
      },
    ];

    const fakeBridge = {
      rpc: async () => ({}),
      request: async (req: { method: string; path: string; body?: Record<string, unknown> }) => {
        if (req.method === 'POST' && req.path === '/local/computers/register') {
          return { status: 200, body: { ok: true } };
        }
        if (req.method === 'GET' && req.path.includes('/cua/pending')) {
          return { status: 200, body: { commands: queuedCommands } };
        }
        if (req.method === 'POST' && req.path.includes('/cua/result')) {
          postedResults.push(req.body ?? {});
          return { status: 200, body: { ok: true } };
        }
        return { status: 404, body: null };
      },
    } as unknown as HostBridge;

    const store = new CredentialStore({
      filePath: path.join(dir, 'accounts.json'),
      cipher: testCipher,
      allowUnencryptedFallback: true,
    });
    await store.load();
    await store.upsertAccount({
      gatewayUrl: 'http://127.0.0.1:18789',
      deviceId: 'dev-w61-poll',
      clientDeviceId: 'cli-w61-poll',
      token: 'T'.repeat(43),
      label: 'W61 Poll',
      makeActive: true,
    });

    const relay = new CuaHostRelay({
      driver,
      store,
      hostBridge: fakeBridge,
      machineId: 'mac-w61',
      longPollMs: 0,
      permissionStore: permStore,
    });

    const processed = await relay.pollOnce();
    expect(processed).toBe(5);
    expect(clicks).toEqual([
      { x: 11, y: 22 },
      { x: 33, y: 44 },
      { x: 55, y: 66 },
    ]);
    expect(postedResults.find((r) => r.requestId === 'c1')?.ok).toBe(true);
    expect(postedResults.find((r) => r.requestId === 'c2')?.ok).toBe(true);
    expect(postedResults.find((r) => r.requestId === 'c3')?.ok).toBe(true);
    expect(postedResults.find((r) => r.requestId === 'c4')?.ok).toBe(false);
    expect(postedResults.find((r) => r.requestId === 'c5')?.ok).toBe(false);
  });
});

describe('Wave 61 P1 #4: Stale-child stdout guard & 16MB cap in MacOsCuaDaemonClient and WindowsCuaWorkerClient', () => {
  it('MacOsCuaDaemonClient ignores stale child stdout and tears down cleanly when stdout exceeds 16MB', async () => {
    const dir = await makeTempDir('w61-mac-daemon-');
    const jsPath = path.join(dir, 'mac-daemon.cjs');
    await fs.writeFile(
      jsPath,
      [
        'const readline = require("node:readline");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  if (req.cmd === "ping") {',
        '    process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + "\\n");',
        '  } else if (req.cmd === "flood") {',
        '    const chunk = Buffer.alloc(1024 * 1024, "x");',
        '    for (let i = 0; i < 18; i += 1) {',
        '      if (!process.stdout.writable) break;',
        '      process.stdout.write(chunk);',
        '    }',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );
    const wrapper = await makeWrapperScript(dir, 'mac-helper', jsPath);
    const client = new MacOsCuaDaemonClient(wrapper, 60_000);
    cleanups.push(() => client.dispose());

    // 1. Start child 1 and save its stdout stream
    expect((await client.call('ping')).ok).toBe(true);
    const staleChild = (client as unknown as { child: { stdout: PassThrough } }).child;

    // Dispose child 1 and spawn child 2
    client.dispose();
    const slowCall = client.call('hang', {}, 5000);
    const nextId = (client as unknown as { nextId: number }).nextId - 1;

    // Injecting a forged response for child 2's id on staleChild.stdout must be ignored
    staleChild.stdout.emit('data', `${JSON.stringify({ id: nextId, forged: true })}\n`);
    expect((client as unknown as { stdoutBuf: string }).stdoutBuf).toBe('');
    expect((client as unknown as { pending: Map<number, unknown> }).pending.has(nextId)).toBe(true);

    // Clean up slowCall before testing overflow
    client.dispose();
    await expect(slowCall).rejects.toThrow(/disposed/i);

    // 2. Overflow > 16MB without newline tears down cleanly
    await expect(client.call('flood', {}, 10_000)).rejects.toThrow(/16MB|exceeded|exited/i);
    expect((client as unknown as { child: unknown }).child).toBeNull();
    expect((client as unknown as { stdoutBuf: string }).stdoutBuf).toBe('');
  });

  it('WindowsCuaWorkerClient ignores stale child stdout and tears down cleanly when stdout exceeds 16MB', async () => {
    const dir = await makeTempDir('w61-win-worker-');
    const jsPath = path.join(dir, 'win-worker.cjs');
    await fs.writeFile(
      jsPath,
      [
        'const readline = require("node:readline");',
        'process.stdout.write(JSON.stringify({ ready: true }) + "\\n");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  if (!line.trim().startsWith("{")) return;',
        '  const req = JSON.parse(line);',
        '  if (req.cmd === "ping") {',
        '    process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + "\\n");',
        '  } else if (req.cmd === "flood") {',
        '    const chunk = Buffer.alloc(1024 * 1024, "y");',
        '    for (let i = 0; i < 18; i += 1) {',
        '      if (!process.stdout.writable) break;',
        '      process.stdout.write(chunk);',
        '    }',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );
    const wrapper = await makeWrapperScript(dir, 'win-worker', jsPath);
    const client = new WindowsCuaWorkerClient(wrapper, 60_000);
    cleanups.push(() => client.dispose());

    // 1. Start child 1 and save its stdout stream
    expect((await client.call({ cmd: 'ping' })).ok).toBe(true);
    const staleChild = (client as unknown as { child: { stdout: PassThrough } }).child;

    // Dispose child 1 and start child 2
    client.dispose();
    const slowCall = client.call({ cmd: 'hang' }, 5000);
    await waitFor(
      () => (client as unknown as { pending: Map<number, unknown> }).pending.size === 1,
      3000,
      'worker pending call',
    );
    const nextId = (client as unknown as { nextId: number }).nextId - 1;

    staleChild.stdout.emit('data', `${JSON.stringify({ id: nextId, forged: true })}\n`);
    expect((client as unknown as { stdoutBuf: string }).stdoutBuf).toBe('');
    expect((client as unknown as { pending: Map<number, unknown> }).pending.has(nextId)).toBe(true);

    client.dispose();
    await expect(slowCall).rejects.toThrow(/disposed/i);

    // 2. Overflow > 16MB without newline tears down cleanly
    await expect(client.call({ cmd: 'flood' }, 10_000)).rejects.toThrow(/16MB|exceeded|exited/i);
    expect((client as unknown as { child: unknown }).child).toBeNull();
    expect((client as unknown as { stdoutBuf: string }).stdoutBuf).toBe('');
  });
});

describe('Wave 61 P2 #1: Consistent never-mode authorization for cua-driver:reload and ui.asset', () => {
  it('allows cua-driver:reload and ui.asset in ask mode without approval, but blocks all of them in never mode', async () => {
    let capRes: http.ServerResponse | null = null;
    let capHello = false;
    const capFrames: Array<Record<string, unknown>> = [];

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/desktop-capabilities/requests') {
        const capProviderId = `cap-${crypto.randomUUID()}`;
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        capRes = res;
        res.write(`data: ${JSON.stringify({ kind: 'welcome', providerId: capProviderId })}\n\n`);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/desktop-capabilities/responses') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          frames?: Array<Record<string, unknown>>;
        };
        for (const f of body.frames ?? []) {
          if (f.kind === 'hello') capHello = true;
          capFrames.push(f);
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    cleanups.push(async () => {
      capRes?.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const tmpDir = await makeTempDir('w61-never-auth-');
    const store = new CredentialStore({
      filePath: path.join(tmpDir, 'accounts.json'),
      cipher: testCipher,
      allowUnencryptedFallback: true,
    });
    await store.load();
    await store.upsertAccount({
      gatewayUrl: `http://127.0.0.1:${port}`,
      deviceId: 'dev-w61',
      clientDeviceId: 'cli-w61',
      token: 'T'.repeat(43),
      label: 'W61 Host',
      makeActive: true,
    });
    const permStore = new LocalPermissionStore({
      baseDir: path.join(tmpDir, 'local-exec'),
      defaultPermission: 'ask',
    });
    await permStore.load();

    const driver = new CuaDriver({
      platform: 'darwin',
      adapter: createNullSafeAdapter('darwin'),
      machineId: 'cli-w61',
      permissionStore: permStore,
    });
    const hostBridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cli-w61',
    });
    const pluginHost = new PluginHost(path.join(tmpDir, 'plugins'));
    cleanups.push(() => pluginHost.closeAll());
    await pluginHost.installBundle({
      manifest: {
        id: 'w61-ext',
        apiVersion: 1,
        version: '1.0.0',
        name: { zh: '测试', en: 'W61 Ext' },
        description: { zh: '测试', en: 'Test' },
        entry: 'index.mjs',
        ui: { entry: 'ui/index.html', title: 'W61 UI' },
      },
      files: {
        'index.mjs': 'export default { tools: [] };',
        'ui/index.html': '<h1>W61</h1>',
      },
    });

    const bridge = new LegacyHostComputerBridge({
      driver,
      hostBridge,
      permissionStore: permStore,
      pluginHost,
      userDataDir: tmpDir,
      label: 'W61Mac',
      platform: 'darwin',
    });
    cleanups.push(() => bridge.stop());
    bridge.start();
    await waitFor(() => capHello);

    const sendPluginCmd = async (frame: Record<string, unknown>) => {
      capRes?.write(`data: ${JSON.stringify({ kind: 'plugin_command', ...frame })}\n\n`);
      let found: Record<string, unknown> | undefined;
      await waitFor(() => {
        found = capFrames.find(
          (f) => f.kind === 'plugin_command_result' && f.requestId === frame.requestId,
        );
        return Boolean(found);
      });
      return found!;
    };

    // In ask mode: read-only cua-driver:reload and ui.asset reads succeed without approval
    expect(
      (await sendPluginCmd({
        requestId: 'ask-cua-reload',
        pluginId: 'cua-driver',
        command: 'action',
        args: { actionId: 'reload' },
      })).ok,
    ).toBe(true);
    expect(
      (await sendPluginCmd({
        requestId: 'ask-host-ui',
        pluginId: '__host__',
        command: 'plugin.uiAsset',
        args: { pluginId: 'w61-ext', path: 'ui/index.html' },
      })).ok,
    ).toBe(true);
    expect(
      (await sendPluginCmd({
        requestId: 'ask-plugin-ui',
        pluginId: 'w61-ext',
        command: 'ui.asset',
        args: { path: 'ui/index.html' },
      })).ok,
    ).toBe(true);

    // In never mode: cua-driver:reload, __host__:plugin.uiAsset, __host__:ui.asset, and <pluginId>:ui.asset are all blocked
    await permStore.setPermission('never');
    for (const req of [
      { requestId: 'never-cua-reload', pluginId: 'cua-driver', command: 'action', args: { actionId: 'reload' } },
      { requestId: 'never-host-ui-1', pluginId: '__host__', command: 'plugin.uiAsset', args: { pluginId: 'w61-ext', path: 'ui/index.html' } },
      { requestId: 'never-host-ui-2', pluginId: '__host__', command: 'ui.asset', args: { pluginId: 'w61-ext', path: 'ui/index.html' } },
      { requestId: 'never-plugin-ui', pluginId: 'w61-ext', command: 'ui.asset', args: { path: 'ui/index.html' } },
    ]) {
      const res = await sendPluginCmd(req);
      expect(res.ok).toBe(false);
      expect(String(res.error)).toMatch(/never/i);
    }

    // Status & list remain non-blocking in never mode
    expect(
      (await sendPluginCmd({ requestId: 'never-cua-status', pluginId: 'cua-driver', command: 'status', args: {} })).ok,
    ).toBe(true);
    expect(
      (await sendPluginCmd({ requestId: 'never-host-list', pluginId: '__host__', command: 'list', args: {} })).ok,
    ).toBe(true);
  });
});
