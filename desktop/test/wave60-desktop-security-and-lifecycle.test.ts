import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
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

import { CodingWorkbenchService } from '../src/main/coding-workbench/index.js';
import { DesktopCodingWorkbenchRemoteService } from '../src/main/coding-workbench/remote-server.js';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { CuaDriver, createNullSafeAdapter } from '../src/main/cua-driver.js';
import { HostBridge } from '../src/main/host-bridge.js';
import {
  createMainHeadersReceivedHandler,
  createMainWindowOpenHandler,
} from '../src/main/index.js';
import { isTrustedBeforeSendHeadersContext } from '../src/main/ipc-security.js';
import {
  HOST_APPROVAL_PREFIX,
  LegacyHostComputerBridge,
} from '../src/main/legacy-host-computer.js';
import { fetchDesktopLinkPreview } from '../src/main/link-preview.js';
import { LocalPermissionStore } from '../src/main/local-permissions.js';
import { PluginHost } from '../src/main/plugin-sdk.js';
import {
  acceptRawWebSocket,
  BufferedByteReader,
  encodeWsFrame,
  MAX_WS_FRAME_BYTES,
} from '../src/main/raw-ws.js';
import { VoiceWsProxy } from '../src/main/voice-ws-proxy.js';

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
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

interface MockLegacyRelayHost {
  baseUrl: string;
  sendCapFrame: (frame: Record<string, unknown>) => void;
  sendExecFrame: (frame: Record<string, unknown>) => void;
  waitForPluginResult: (requestId: string) => Promise<Record<string, unknown>>;
  waitForTransferReply: (requestId: string) => Promise<Record<string, unknown>>;
  hasCapHello: () => boolean;
  hasExecHello: () => boolean;
}

async function startMockLegacyRelayHost(): Promise<MockLegacyRelayHost> {
  let capRes: http.ServerResponse | null = null;
  let execRes: http.ServerResponse | null = null;
  let capProviderId = '';
  let execProviderId = '';
  let capHelloCount = 0;
  let execHelloCount = 0;
  const capFrames: Array<Record<string, unknown>> = [];
  const execFrames: Array<Record<string, unknown>> = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/desktop-capabilities/requests') {
      capProviderId = `cap-${crypto.randomUUID()}`;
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
        if (f.kind === 'hello') capHelloCount += 1;
        capFrames.push(f);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/local-exec/requests') {
      execProviderId = `exec-${crypto.randomUUID()}`;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      execRes = res;
      res.write(`data: ${JSON.stringify({ kind: 'welcome', providerId: execProviderId })}\n\n`);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/local-exec/responses') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        frames?: Array<Record<string, unknown>>;
      };
      for (const f of body.frames ?? []) {
        if (f.kind === 'hello') execHelloCount += 1;
        execFrames.push(f);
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
    execRes?.destroy();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    sendCapFrame: (frame) => {
      capRes?.write(`data: ${JSON.stringify(frame)}\n\n`);
    },
    sendExecFrame: (frame) => {
      execRes?.write(`data: ${JSON.stringify(frame)}\n\n`);
    },
    waitForPluginResult: async (requestId) => {
      let found: Record<string, unknown> | undefined;
      await waitFor(() => {
        found = capFrames.find((f) => f.kind === 'plugin_command_result' && f.requestId === requestId);
        return Boolean(found);
      });
      return found!;
    },
    waitForTransferReply: async (requestId) => {
      let found: Record<string, unknown> | undefined;
      await waitFor(() => {
        found = execFrames.find(
          (f) =>
            f.requestId === requestId &&
            f.kind === 'client' &&
            (f.message as { rokbotFileTransfer?: boolean } | undefined)?.rokbotFileTransfer === true,
        );
        return Boolean(found);
      });
      return (found!.message ?? {}) as Record<string, unknown>;
    },
    hasCapHello: () => capHelloCount > 0,
    hasExecHello: () => execHelloCount > 0,
  };
}

const TEST_PLUGIN_MANIFEST = {
  id: 'w60-ext',
  apiVersion: 1,
  version: '1.0.0',
  name: { zh: '测试插件', en: 'W60 Ext' },
  description: { zh: '测试', en: 'Test' },
  entry: 'index.mjs',
  ui: { entry: 'ui/index.html', title: 'W60 UI' },
  actions: [{ id: 'mutate', label: 'Mutate' }],
};

const TEST_PLUGIN_ENTRY = `
export default {
  tools: [
    {
      name: 'read_info',
      description: 'Read-only info',
      readOnlyHint: true,
      inputSchema: { type: 'object', properties: {} },
      async run() { return { info: 'ok' }; },
    },
    {
      name: 'write_state',
      description: 'Mutating tool',
      inputSchema: { type: 'object', properties: { val: { type: 'string' } } },
      async run(input) { return { wrote: input?.val ?? 'done' }; },
    },
  ],
  async runAction(actionId, payload) {
    return { actionId, payload };
  },
};
`;

describe('Wave 60 P0 #1: Enforce permissionStore on paired-host plugin_command relay', () => {
  it('gates mutating plugin_command ops behind permissionStore & approvalId while keeping read-only status queries non-blocking', async () => {
    const host = await startMockLegacyRelayHost();
    const tmpDir = await makeTempDir('w60-plugin-perm-');
    const store = new CredentialStore({
      filePath: path.join(tmpDir, 'accounts.json'),
      cipher: testCipher,
      allowUnencryptedFallback: true,
    });
    await store.load();
    await store.upsertAccount({
      gatewayUrl: host.baseUrl,
      deviceId: 'dev-w60',
      clientDeviceId: 'cli-w60',
      token: 'T'.repeat(43),
      label: 'W60 Host',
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
      machineId: 'cli-w60',
      permissionStore: permStore,
    });
    const hostBridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cli-w60',
    });
    const pluginHost = new PluginHost(path.join(tmpDir, 'plugins'));
    cleanups.push(() => pluginHost.closeAll());

    const bridge = new LegacyHostComputerBridge({
      driver,
      hostBridge,
      permissionStore: permStore,
      pluginHost,
      userDataDir: tmpDir,
      label: 'W60Mac',
      platform: 'darwin',
    });
    cleanups.push(() => bridge.stop());
    bridge.start();
    await waitFor(() => host.hasCapHello());

    // 1. In ask mode: unapproved plugin.install must be denied and not install anything
    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'install-unapproved',
      pluginId: '__host__',
      command: 'plugin.install',
      args: {
        manifest: TEST_PLUGIN_MANIFEST,
        files: { 'index.mjs': TEST_PLUGIN_ENTRY, 'ui/index.html': '<h1>W60</h1>' },
      },
    });
    const resUnapprovedInstall = await host.waitForPluginResult('install-unapproved');
    expect(resUnapprovedInstall.ok).toBe(false);
    expect(String(resUnapprovedInstall.error)).toMatch(/approval required/i);
    expect(pluginHost.listInstalled()).toHaveLength(0);

    // 2. One-shot approvalId allows plugin.install once, replay fails
    const installToken = `${HOST_APPROVAL_PREFIX}install-1`;
    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'install-approved',
      pluginId: '__host__',
      command: 'plugin.install',
      approvalId: installToken,
      args: {
        manifest: TEST_PLUGIN_MANIFEST,
        files: { 'index.mjs': TEST_PLUGIN_ENTRY, 'ui/index.html': '<h1>W60</h1>' },
      },
    });
    const resApprovedInstall = await host.waitForPluginResult('install-approved');
    expect(resApprovedInstall.ok).toBe(true);
    expect(pluginHost.listInstalled().some((p) => p.id === 'w60-ext')).toBe(true);

    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'install-replay',
      pluginId: '__host__',
      command: 'plugin.install',
      approvalId: installToken,
      args: {
        manifest: TEST_PLUGIN_MANIFEST,
        files: { 'index.mjs': TEST_PLUGIN_ENTRY },
      },
    });
    const resReplay = await host.waitForPluginResult('install-replay');
    expect(resReplay.ok).toBe(false);
    expect(String(resReplay.error)).toMatch(/already used/i);

    // 3. Read-only plugin tool, status, list, and uiAsset succeed in ask mode without approval
    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'tool-ro-ask',
      pluginId: 'w60-ext',
      command: 'tool',
      args: { tool: 'read_info' },
    });
    expect((await host.waitForPluginResult('tool-ro-ask')).ok).toBe(true);

    // 4. Mutating plugin tool, plugin action, plugin.toggle, and cua-driver actions denied without approval
    const mutatingFrames = [
      { requestId: 'tool-mut-ask', pluginId: 'w60-ext', command: 'callTool', args: { tool: 'write_state', input: { val: 'x' } } },
      { requestId: 'act-mut-ask', pluginId: 'w60-ext', command: 'action', args: { actionId: 'mutate' } },
      { requestId: 'toggle-ask', pluginId: '__host__', command: 'plugin.toggle', args: { pluginId: 'w60-ext', enabled: false } },
      { requestId: 'uninstall-ask', pluginId: '__host__', command: 'plugin.uninstall', args: { pluginId: 'w60-ext' } },
      { requestId: 'cua-toggle-ask', pluginId: 'cua-driver', command: 'action', args: { actionId: 'toggle', enabled: false } },
      { requestId: 'cua-estop-ask', pluginId: 'cua-driver', command: 'action', args: { actionId: 'emergency-stop' } },
      { requestId: 'cua-reset-ask', pluginId: 'cua-driver', command: 'action', args: { actionId: 'reset-emergency-stop' } },
      { requestId: 'cua-perm-ask', pluginId: 'cua-driver', command: 'action', args: { actionId: 'open-permissions', kind: 'accessibility' } },
    ];
    for (const f of mutatingFrames) {
      host.sendCapFrame({ kind: 'plugin_command', ...f });
      const r = await host.waitForPluginResult(f.requestId);
      expect(r.ok).toBe(false);
      expect(String(r.error)).toMatch(/approval required/i);
    }
    expect(pluginHost.listInstalled().find((p) => p.id === 'w60-ext')?.enabled).toBe(true);
    expect(driver.isEnabled()).toBe(true);
    expect(driver.isEmergencyStopped()).toBe(false);

    // 5. Approved cua-driver toggle & emergency-stop/reset & plugin.toggle work with fresh approvalId
    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'cua-estop-ok',
      pluginId: 'cua-driver',
      command: 'action',
      approvalId: `${HOST_APPROVAL_PREFIX}estop-1`,
      args: { actionId: 'emergency-stop' },
    });
    expect((await host.waitForPluginResult('cua-estop-ok')).ok).toBe(true);
    expect(driver.isEmergencyStopped()).toBe(true);

    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'cua-reset-ok',
      pluginId: 'cua-driver',
      command: 'action',
      approvalId: `${HOST_APPROVAL_PREFIX}reset-1`,
      args: { actionId: 'reset-emergency-stop' },
    });
    expect((await host.waitForPluginResult('cua-reset-ok')).ok).toBe(true);
    expect(driver.isEmergencyStopped()).toBe(false);

    // 6. permission=never blocks ALL mutating ops (even with approvalId), readOnlyHint tools, __host__ reload,
    //    and remote uiAsset reads, while keeping read-only status/list queries non-blocking.
    await permStore.setPermission('never');
    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'uninstall-never',
      pluginId: '__host__',
      command: 'plugin.uninstall',
      approvalId: `${HOST_APPROVAL_PREFIX}never-1`,
      args: { pluginId: 'w60-ext' },
    });
    expect((await host.waitForPluginResult('uninstall-never')).ok).toBe(false);
    expect(pluginHost.listInstalled().some((p) => p.id === 'w60-ext')).toBe(true);

    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'tool-ro-never',
      pluginId: 'w60-ext',
      command: 'tool',
      args: { tool: 'read_info' },
    });
    expect((await host.waitForPluginResult('tool-ro-never')).ok).toBe(false);

    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'host-reload-never',
      pluginId: '__host__',
      command: 'reload',
      args: {},
    });
    expect((await host.waitForPluginResult('host-reload-never')).ok).toBe(false);

    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'cua-status-never',
      pluginId: 'cua-driver',
      command: 'status',
      args: {},
    });
    expect((await host.waitForPluginResult('cua-status-never')).ok).toBe(true);

    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'host-list-never',
      pluginId: '__host__',
      command: 'list',
      args: {},
    });
    expect((await host.waitForPluginResult('host-list-never')).ok).toBe(true);

    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'host-ui-never',
      pluginId: '__host__',
      command: 'plugin.uiAsset',
      args: { pluginId: 'w60-ext', path: 'ui/index.html' },
    });
    expect((await host.waitForPluginResult('host-ui-never')).ok).toBe(false);

    // 7. permission=always allows mutating plugin_command ops without approvalId
    await permStore.setPermission('always');
    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'uninstall-always',
      pluginId: '__host__',
      command: 'plugin.uninstall',
      args: { pluginId: 'w60-ext' },
    });
    expect((await host.waitForPluginResult('uninstall-always')).ok).toBe(true);
    expect(pluginHost.listInstalled()).toHaveLength(0);
  });

  it('fails closed on remote SSE mutating plugin_command when permissionStore is missing', async () => {
    const host = await startMockLegacyRelayHost();
    const tmpDir = await makeTempDir('w60-plugin-noperm-');
    const store = new CredentialStore({
      filePath: path.join(tmpDir, 'accounts.json'),
      cipher: testCipher,
      allowUnencryptedFallback: true,
    });
    await store.load();
    await store.upsertAccount({
      gatewayUrl: host.baseUrl,
      deviceId: 'dev-np',
      clientDeviceId: 'cli-np',
      token: 'T'.repeat(43),
      label: 'NoPerm Host',
      makeActive: true,
    });
    const driver = new CuaDriver({
      platform: 'darwin',
      adapter: createNullSafeAdapter('darwin'),
    });
    const hostBridge = new HostBridge({ store, platform: 'darwin', clientDeviceId: 'cli-np' });
    const pluginHost = new PluginHost(path.join(tmpDir, 'plugins'));
    cleanups.push(() => pluginHost.closeAll());

    const bridge = new LegacyHostComputerBridge({
      driver,
      hostBridge,
      pluginHost,
      userDataDir: tmpDir,
      platform: 'darwin',
    });
    cleanups.push(() => bridge.stop());
    bridge.start();
    await waitFor(() => host.hasCapHello());

    host.sendCapFrame({
      kind: 'plugin_command',
      requestId: 'no-perm-install',
      pluginId: '__host__',
      command: 'plugin.install',
      args: {
        manifest: TEST_PLUGIN_MANIFEST,
        files: { 'index.mjs': TEST_PLUGIN_ENTRY },
      },
    });
    const res = await host.waitForPluginResult('no-perm-install');
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/approval required/i);
    expect(pluginHost.listInstalled()).toHaveLength(0);
  });
});

describe('Wave 60 P1 #1: Require trustedInitiator for deps.downloadUrl in createMainWindowOpenHandler', () => {
  it('allows all four downloadUrl branches only for trusted main-app initiators', () => {
    const downloaded: string[] = [];
    const openedExternal: string[] = [];

    const handler = createMainWindowOpenHandler({
      getAllowedDevUrl: () => 'http://127.0.0.1:5173',
      openCanvasWindow: vi.fn(),
      downloadUrl: (u) => downloaded.push(u),
      isAuthorizedDownloadUrl: (parsed) => parsed.pathname.startsWith('/authorized-file/'),
      withLocalProxyBootstrapToken: (u) => u,
      openExternal: (u) => openedExternal.push(u),
    });

    const trustedInit = { frame: { url: 'rokbot-app://app/index.html' } };
    expect(handler({ url: 'rokbot-host://acct/files/1', frameName: '', disposition: 'default', ...trustedInit })).toEqual({
      action: 'deny',
    });
    expect(
      handler({ url: 'blob:rokbot-app://app/1234', frameName: '', disposition: 'default', ...trustedInit }),
    ).toEqual({ action: 'deny' });
    expect(
      handler({ url: 'https://host.example/export.csv', frameName: '', disposition: 'save-to-disk', ...trustedInit }),
    ).toEqual({ action: 'deny' });
    expect(
      handler({
        url: 'https://host.example/authorized-file/report.pdf',
        frameName: '_blank',
        disposition: 'foreground-tab',
        ...trustedInit,
      }),
    ).toEqual({ action: 'deny' });
    expect(downloaded).toEqual([
      'rokbot-host://acct/files/1',
      'blob:rokbot-app://app/1234',
      'https://host.example/export.csv',
      'https://host.example/authorized-file/report.pdf',
    ]);
    expect(openedExternal).toEqual([]);

    // Untrusted initiators must NEVER trigger deps.downloadUrl across any of the 4 branches
    downloaded.length = 0;
    const untrustedInits = [
      { frame: { url: 'https://evil.example/iframe.html' }, referrer: { url: 'rokbot-app://app/index.html' } },
      { frame: { url: 'rokbot-canvas://app/c1/frame' }, referrer: { url: 'rokbot-app://app/index.html' } },
      { frame: { url: 'about:srcdoc' }, referrer: { url: 'rokbot-app://app/index.html' } },
      { referrer: { url: '' } },
    ];
    for (const init of untrustedInits) {
      handler({ url: 'rokbot-host://acct/files/1', frameName: '', disposition: 'default', ...init });
      handler({ url: 'blob:https://evil.example/1234', frameName: '', disposition: 'default', ...init });
      handler({ url: 'https://host.example/export.csv', frameName: '', disposition: 'save-to-disk', ...init });
      handler({
        url: 'https://host.example/authorized-file/report.pdf',
        frameName: '_blank',
        disposition: 'foreground-tab',
        ...init,
      });
    }
    expect(downloaded).toEqual([]);
  });
});

describe('Wave 60 P1 #2: Enforce initiator/top-frame trust in onHeadersReceived', () => {
  const trustOpts = {
    devUrl: 'http://127.0.0.1:5173',
    trustedOrigins: ['https://host.example:8443', 'http://127.0.0.1:18996'],
  };

  it('guards header stripping, pluginCookieJar capture, and SameSite rewriting behind isTrustedContext', () => {
    const captured: Array<{ url: string; cookies: string[] }> = [];
    const handler = createMainHeadersReceivedHandler({
      isLocalAgyUrl: (url) => url.startsWith('http://127.0.0.1:18996/'),
      isTrustedContext: (details) =>
        isTrustedBeforeSendHeadersContext(
          {
            initiator: details.initiatorOrigin ?? details.initiator,
            frameUrl: details.frame?.url,
            frameParentUrl:
              details.frame?.parent && details.frame.parent !== details.frame.top
                ? details.frame.parent.url
                : undefined,
            frameTopUrl: details.frame?.top?.url,
            webContentsUrl: details.webContents?.getURL?.(),
            resourceType: details.resourceType,
          },
          trustOpts,
        ),
      getVncRequestAuthHeaders: (url) =>
        url.startsWith('https://host.example:8443/vnc/') ? { cookie: 'rokbot_vnc_1=tkt', hasTicket: true } : null,
      getPluginUiRequestAuthHeaders: (url) =>
        url.startsWith('https://host.example:8443/plugins/') ? { authorization: 'Bearer tok' } : null,
      capturePluginSetCookieHeaders: (url, setCookieHeaders) => captured.push({ url, cookies: setCookieHeaders }),
      rewritePluginSetCookieHeader: (cookie) => `${cookie}; SameSite=None; Secure`,
    });

    const sampleHeaders = {
      'X-Frame-Options': ['DENY'],
      'Content-Security-Policy': ["default-src 'self'; frame-ancestors 'none'"],
      'Set-Cookie': ['plugin_sid=secret; Path=/; HttpOnly'],
    };

    // 1. Untrusted initiator / third-party subframe / opaque origin / canvas -> headers preserved untouched, cookies NOT captured
    const untrustedCases = [
      {
        url: 'https://host.example:8443/plugins/agy-remote/index.html',
        initiatorOrigin: 'https://evil.example',
        frame: { url: 'https://evil.example/page', top: { url: 'rokbot-app://app/index.html' } },
        webContents: { getURL: () => 'rokbot-app://app/index.html' },
        resourceType: 'subFrame',
      },
      {
        url: 'http://127.0.0.1:18996/api/session',
        initiatorOrigin: 'null',
        frame: { url: 'about:srcdoc', top: { url: 'rokbot-app://app/index.html' } },
        webContents: { getURL: () => 'rokbot-app://app/index.html' },
        resourceType: 'xhr',
      },
      {
        url: 'https://host.example:8443/vnc/desktop/vnc.html',
        initiatorOrigin: 'rokbot-canvas://app',
        frame: { url: 'rokbot-canvas://app/c1/frame' },
        webContents: { getURL: () => 'rokbot-canvas://app/c1/frame' },
        resourceType: 'subFrame',
      },
      {
        url: 'https://host.example:8443/plugins/agy-remote/index.html',
        initiatorOrigin: 'https://evil.example',
        frame: {
          url: 'https://evil.example/wrapper',
          parent: { url: 'https://evil.example/wrapper' },
          top: { url: 'rokbot-app://app/index.html' },
        },
        webContents: { getURL: () => 'rokbot-app://app/index.html' },
        resourceType: 'subFrame',
      },
    ];

    for (const c of untrustedCases) {
      let result: Record<string, string[]> | undefined;
      handler({ ...c, responseHeaders: sampleHeaders }, (r) => {
        result = r.responseHeaders;
      });
      expect(result).toBe(sampleHeaders);
    }
    expect(captured).toHaveLength(0);

    // 2. Trusted main-app framing paired plugin UI + subresource inside paired iframe -> strips framing headers & captures cookies
    let pluginRes: Record<string, string[]> | undefined;
    handler(
      {
        url: 'https://host.example:8443/plugins/agy-remote/index.html',
        responseHeaders: sampleHeaders,
        initiatorOrigin: 'rokbot-app://app',
        frame: { url: 'about:blank', top: { url: 'rokbot-app://app/index.html' } },
        webContents: { getURL: () => 'rokbot-app://app/index.html' },
        resourceType: 'subFrame',
      },
      (r) => {
        pluginRes = r.responseHeaders;
      },
    );
    expect(pluginRes?.['X-Frame-Options']).toBeUndefined();
    expect(pluginRes?.['Content-Security-Policy']).toEqual(["default-src 'self'"]);
    expect(pluginRes?.['Set-Cookie']).toEqual(['plugin_sid=secret; Path=/; HttpOnly; SameSite=None; Secure']);
    expect(captured).toEqual([
      { url: 'https://host.example:8443/plugins/agy-remote/index.html', cookies: ['plugin_sid=secret; Path=/; HttpOnly'] },
    ]);

    // 3. Subresource (xhr) inside paired local AGY iframe
    let agyRes: Record<string, string[]> | undefined;
    handler(
      {
        url: 'http://127.0.0.1:18996/api/data',
        responseHeaders: { 'X-Frame-Options': ['SAMEORIGIN'], 'Set-Cookie': ['agy=1; Path=/'] },
        initiatorOrigin: 'http://127.0.0.1:18996',
        frame: { url: 'http://127.0.0.1:18996/ui', top: { url: 'rokbot-app://app/index.html' } },
        webContents: { getURL: () => 'rokbot-app://app/index.html' },
        resourceType: 'xhr',
      },
      (r) => {
        agyRes = r.responseHeaders;
      },
    );
    expect(agyRes?.['X-Frame-Options']).toBeUndefined();
    expect(agyRes?.['Set-Cookie']).toEqual(['agy=1; Path=/; SameSite=None; Secure']);

    // 4. VNC iframe response rewrites rokbot_vnc_ cookie cleanly
    let vncRes: Record<string, string[]> | undefined;
    handler(
      {
        url: 'https://host.example:8443/vnc/desktop/vnc.html',
        responseHeaders: {
          'X-Frame-Options': ['SAMEORIGIN'],
          'Set-Cookie': ['rokbot_vnc_desktop=tkt; Path=/vnc/desktop; SameSite=Lax'],
        },
        initiatorOrigin: 'rokbot-app://app',
        frame: { url: 'about:blank', top: { url: 'rokbot-app://app/index.html' } },
        webContents: { getURL: () => 'rokbot-app://app/index.html' },
        resourceType: 'subFrame',
      },
      (r) => {
        vncRes = r.responseHeaders;
      },
    );
    expect(vncRes?.['X-Frame-Options']).toBeUndefined();
    expect(vncRes?.['Set-Cookie']).toEqual(['rokbot_vnc_desktop=tkt; Path=/vnc/desktop; SameSite=None; Secure']);
  });
});

describe('Wave 60 P1 #3: Cross-account reset for voiceWsProxy & codingWorkbench', () => {
  it('VoiceWsProxy tracks upgraded sockets, clears tickets, and destroys active sockets in resetForAccountSwitch() and close()', async () => {
    // Start a mock upstream WebSocket echo server
    const upstreamSockets = new Set<net.Socket>();
    const upstreamServer = http.createServer();
    upstreamServer.on('upgrade', (req, sock) => {
      upstreamSockets.add(sock as net.Socket);
      sock.once('end', () => {
        if (!sock.destroyed) sock.destroy();
      });
      sock.once('close', () => upstreamSockets.delete(sock as net.Socket));
      sock.on('error', () => undefined);
      sock.resume();
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = crypto
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      sock.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
    const upPort = (upstreamServer.address() as { port: number }).port;
    cleanups.push(async () => {
      for (const s of upstreamSockets) s.destroy();
      upstreamServer.closeAllConnections?.();
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    });

    const proxy = new VoiceWsProxy();
    cleanups.push(() => proxy.close());

    const activeTicketUrl = await proxy.registerTarget({ primaryUrl: `ws://127.0.0.1:${upPort}/local/voice/live` });
    const unusedTicketUrl = await proxy.registerTarget({ primaryUrl: `ws://127.0.0.1:${upPort}/local/voice/unused` });

    // Upgrade a live client socket through VoiceWsProxy
    const u = new URL(activeTicketUrl);
    let clientClosed = false;
    const clientSock = await new Promise<net.Socket>((resolve, reject) => {
      const req = http.request({
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname,
        method: 'GET',
        headers: {
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('upgrade', (_res, sock) => {
        sock.once('close', () => {
          clientClosed = true;
        });
        sock.on('error', () => undefined);
        sock.resume();
        resolve(sock as net.Socket);
      });
      req.on('error', reject);
      req.end();
    });
    cleanups.push(() => {
      if (!clientSock.destroyed) clientSock.destroy();
    });
    await waitFor(() => upstreamSockets.size === 1, 2000, 'initial upstream');
    expect((proxy as unknown as { activeSockets: Set<unknown> }).activeSockets.size).toBe(2);

    // resetForAccountSwitch() must destroy both client & upstream sockets AND invalidate unused tickets
    proxy.resetForAccountSwitch();
    expect((proxy as unknown as { activeSockets: Set<unknown> }).activeSockets.size).toBe(0);
    await waitFor(
      () => clientClosed && upstreamSockets.size === 0,
      2000,
      `reset close (clientClosed=${String(clientClosed)}, upstream=${String(upstreamSockets.size)})`,
    );

    const unusedU = new URL(unusedTicketUrl);
    const unusedStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        hostname: unusedU.hostname,
        port: Number(unusedU.port),
        path: unusedU.pathname,
        method: 'GET',
        headers: {
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(unusedStatus).toBe(401);

    // Proxy remains usable after resetForAccountSwitch(), and close() tears down new sockets too
    const nextTicketUrl = await proxy.registerTarget({ primaryUrl: `ws://127.0.0.1:${upPort}/local/voice/next` });
    const nextU = new URL(nextTicketUrl);
    let nextClosed = false;
    const nextSock = await new Promise<net.Socket>((resolve, reject) => {
      const req = http.request({
        hostname: nextU.hostname,
        port: Number(nextU.port),
        path: nextU.pathname,
        method: 'GET',
        headers: {
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('upgrade', (_res, sock) => {
        sock.once('close', () => {
          nextClosed = true;
        });
        sock.on('error', () => undefined);
        sock.resume();
        resolve(sock as net.Socket);
      });
      req.on('error', reject);
      req.end();
    });
    cleanups.push(() => {
      if (!nextSock.destroyed) nextSock.destroy();
    });
    await waitFor(() => upstreamSockets.size === 1, 2000, 'second upstream');

    proxy.close();
    await waitFor(
      () => nextClosed && upstreamSockets.size === 0,
      2000,
      `close (nextClosed=${String(nextClosed)}, upstream=${String(upstreamSockets.size)})`,
    );
  });

  it('CodingWorkbenchService & DesktopCodingWorkbenchRemoteService dispose PTY, SSE, and terminal WS sessions on resetForAccountSwitch', async () => {
    const dataDir = await makeTempDir('w60-wb-reset-data-');
    const projDir = await makeTempDir('w60-wb-reset-proj-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(dataDir, 'local-exec'),
      defaultPermission: 'always',
    });
    const service = new CodingWorkbenchService(dataDir, () => {}, { permissionStore: permStore });
    const remote = new DesktopCodingWorkbenchRemoteService({
      service,
      machineId: 'm-w60',
      preferredPort: 0,
      getAccount: async () => null,
    });
    cleanups.push(async () => {
      await remote.stop();
      service.dispose();
    });
    await remote.server.start();
    const port = remote.server.port;

    const proj = await service.addProject(projDir);
    const thread = await service.createThread({ projectId: proj.id, title: 'W60 Reset Thread' });

    // Open an active SSE stream
    let sseClosed = false;
    await new Promise<void>((resolve, reject) => {
      const req = http.get(
        `http://127.0.0.1:${port}/api/events`,
        { headers: { 'x-rokbot-local-token': remote.server.authToken } },
        (res) => {
          res.once('close', () => {
            sseClosed = true;
          });
          res.once('end', () => {
            sseClosed = true;
          });
          res.resume();
          resolve();
        },
      );
      req.on('error', reject);
    });

    // Open an active terminal WS (spawns PTY session)
    let termClosed = false;
    const termSock = await new Promise<net.Socket>((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: `/api/terminal?threadId=${encodeURIComponent(thread.id)}`,
        method: 'GET',
        headers: {
          'x-rokbot-local-token': remote.server.authToken,
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('upgrade', (_res, sock) => {
        sock.once('close', () => {
          termClosed = true;
        });
        sock.on('error', () => undefined);
        sock.resume();
        resolve(sock as net.Socket);
      });
      req.on('error', reject);
      req.end();
    });
    cleanups.push(() => {
      if (!termSock.destroyed) termSock.destroy();
    });

    const sessionsMap = (service.ptyManager as unknown as { sessions: Map<string, unknown> }).sessions;
    await waitFor(() => sessionsMap.size === 1);

    // Trigger cross-account reset hooks
    service.resetForAccountSwitch();
    remote.resetForAccountSwitch();

    expect(sessionsMap.size).toBe(0);
    await waitFor(() => sseClosed && termClosed);

    // Verify index.ts wires both voiceWsProxy and codingWorkbench/workbenchRemoteService into resetCrossAccountSessionState
    const indexSrc = await fs.readFile(path.resolve(process.cwd(), 'src/main/index.ts'), 'utf8');
    const helperIdx = indexSrc.indexOf('const resetCrossAccountSessionState = async () =>');
    const pairIdx = indexSrc.indexOf('IPC.ACCOUNTS_PAIR,');
    const helperBlock = indexSrc.slice(helperIdx, pairIdx);
    expect(helperBlock).toContain('hostBridge.resetVoiceProxyForAccountSwitch()');
    expect(helperBlock).toContain('codingWorkbenchRef?.resetForAccountSwitch()');
    expect(helperBlock).toContain('workbenchRemoteServiceRef?.resetForAccountSwitch()');
  });
});

describe('Wave 60 P1 #4: Duplicate transferId guard in downloads & uploads', () => {
  it('cleans up existing upload FD/.part/timer and download timer when transferId is reused', async () => {
    const host = await startMockLegacyRelayHost();
    const tmpDir = await makeTempDir('w60-dup-tx-');
    const store = new CredentialStore({
      filePath: path.join(tmpDir, 'accounts.json'),
      cipher: testCipher,
      allowUnencryptedFallback: true,
    });
    await store.load();
    await store.upsertAccount({
      gatewayUrl: host.baseUrl,
      deviceId: 'dev-tx',
      clientDeviceId: 'cli-tx',
      token: 'T'.repeat(43),
      label: 'Tx Host',
      makeActive: true,
    });
    const permStore = new LocalPermissionStore({
      baseDir: path.join(tmpDir, 'local-exec'),
      defaultPermission: 'always',
    });
    await permStore.load();
    const localRoot = path.join(tmpDir, 'local-exec', 'workspace');
    const driver = new CuaDriver({ platform: 'darwin', adapter: createNullSafeAdapter('darwin'), permissionStore: permStore });
    const hostBridge = new HostBridge({ store, platform: 'darwin', clientDeviceId: 'cli-tx' });
    const bridge = new LegacyHostComputerBridge({
      driver,
      hostBridge,
      permissionStore: permStore,
      userDataDir: tmpDir,
      localRoot,
      platform: 'darwin',
    });
    cleanups.push(() => bridge.stop());
    bridge.start();
    await waitFor(() => host.hasExecHello());

    // 1. Duplicate file-write-begin with same transferId cleans up first FD, timer, and .part file
    const pathA = path.join(localRoot, 'first.bin');
    const pathB = path.join(localRoot, 'second.bin');
    host.sendExecFrame({ kind: 'file-write-begin', requestId: 'wb-1', transferId: 'dup-up', path: pathA });
    expect((await host.waitForTransferReply('wb-1')).ok).toBe(true);

    const uploadsMap = (bridge as unknown as { uploads: Map<string, { partPath: string; timer: ReturnType<typeof setTimeout> | null }> }).uploads;
    const firstPart = uploadsMap.get('dup-up')!.partPath;
    expect(await fs.stat(firstPart).then(() => true, () => false)).toBe(true);

    host.sendExecFrame({ kind: 'file-write-begin', requestId: 'wb-2', transferId: 'dup-up', path: pathB });
    expect((await host.waitForTransferReply('wb-2')).ok).toBe(true);

    // First .part file must have been deleted
    expect(await fs.stat(firstPart).then(() => true, () => false)).toBe(false);
    const secondPayload = Buffer.from('second-upload-data');
    host.sendExecFrame({
      kind: 'file-write-chunk',
      requestId: 'wc-2',
      transferId: 'dup-up',
      offset: 0,
      bytesBase64: secondPayload.toString('base64'),
    });
    expect((await host.waitForTransferReply('wc-2')).written).toBe(secondPayload.length);
    host.sendExecFrame({
      kind: 'file-write-commit',
      requestId: 'wcommit-2',
      transferId: 'dup-up',
      expectedBytes: secondPayload.length,
    });
    expect((await host.waitForTransferReply('wcommit-2')).ok).toBe(true);
    expect(await fs.readFile(pathB, 'utf8')).toBe('second-upload-data');

    // 2. Duplicate file-read-chunk at offset=0 with same transferId replaces prior download session & clears its timer
    const dlFileA = path.join(localRoot, 'dl-a.bin');
    const dlFileB = path.join(localRoot, 'dl-b.bin');
    await fs.writeFile(dlFileA, Buffer.alloc(64, 0x41));
    await fs.writeFile(dlFileB, Buffer.alloc(64, 0x42));

    host.sendExecFrame({
      kind: 'file-read-chunk',
      requestId: 'rc-1',
      transferId: 'dup-dl',
      path: dlFileA,
      offset: 0,
      length: 16,
    });
    expect((await host.waitForTransferReply('rc-1')).eof).toBe(false);

    const downloadsMap = (
      bridge as unknown as {
        downloads: Map<string, { targetPath: string; timer: ReturnType<typeof setTimeout> | null }>;
      }
    ).downloads;
    const firstDlEntry = downloadsMap.get('dup-dl')!;
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');

    host.sendExecFrame({
      kind: 'file-read-chunk',
      requestId: 'rc-2',
      transferId: 'dup-dl',
      path: dlFileB,
      offset: 0,
      length: 16,
    });
    expect((await host.waitForTransferReply('rc-2')).eof).toBe(false);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(firstDlEntry.timer);
    expect(downloadsMap.get('dup-dl')?.targetPath).toBe(dlFileB);
  });
});

describe('Wave 60 P2 #1: Tighten SVG filter in link-preview.ts', () => {
  it('rejects SVGs with event handlers, foreignObject, iframe, or javascript: URI while allowing clean SVGs', async () => {
    const lookupFn = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const maliciousSvgs = [
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><circle cx="5" cy="5" r="4"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="x" onerror = "alert(1)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><body xmlns="http://www.w3.org/1999/xhtml"><div/></body></foreignObject></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><iframe src="https://evil.example"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><text>x</text></a></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    ];

    for (let i = 0; i < maliciousSvgs.length; i += 1) {
      const svgBody = maliciousSvgs[i]!;
      const pinnedFetchFactory = () => async (input: string | URL) => {
        const u = new URL(input);
        if (u.pathname === '/page') {
          return new Response(
            `<html><head><title>SVG Test</title><meta property="og:image" content="https://cdn.example/icon-${i}.svg"></head></html>`,
            { status: 200, headers: { 'Content-Type': 'text/html' } },
          );
        }
        return new Response(svgBody, { status: 200, headers: { 'Content-Type': 'image/svg+xml' } });
      };
      const res = await fetchDesktopLinkPreview(`https://site-${i}.example/page`, { lookupFn, pinnedFetchFactory });
      expect(res.ok).toBe(true);
      expect(res.preview?.imageDataUrl).toBeUndefined();
    }

    const cleanSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>';
    const cleanPinnedFactory = () => async (input: string | URL) => {
      const u = new URL(input);
      if (u.pathname === '/page') {
        return new Response(
          '<html><head><title>Clean SVG</title><meta property="og:image" content="https://cdn.example/clean.svg"></head></html>',
          { status: 200, headers: { 'Content-Type': 'text/html' } },
        );
      }
      return new Response(cleanSvg, { status: 200, headers: { 'Content-Type': 'image/svg+xml' } });
    };
    const cleanRes = await fetchDesktopLinkPreview('https://clean-svg.example/page', {
      lookupFn,
      pinnedFetchFactory: cleanPinnedFactory,
    });
    expect(cleanRes.ok).toBe(true);
    expect(cleanRes.preview?.imageDataUrl).toBe(`data:image/svg+xml;base64,${Buffer.from(cleanSvg, 'utf8').toString('base64')}`);
  });
});

describe('Wave 60 P2 #2: BufferedByteReader & chunked raw-ws framing', () => {
  it('BufferedByteReader reads, peeks, discards, and consumes across arbitrary chunk boundaries', () => {
    const reader = new BufferedByteReader(Buffer.from([0x81, 0x7e]));
    reader.push(Buffer.from([0x01]));
    reader.push(Buffer.from([0x00]));
    reader.push(Buffer.from('hello '));
    reader.push(Buffer.from('world!'));

    expect(reader.length).toBe(16);
    expect(reader.peekUInt8(0)).toBe(0x81);
    expect(reader.peekUInt16BE(2)).toBe(256);
    reader.discard(4);
    expect(reader.length).toBe(12);
    expect(reader.consume(5).toString('utf8')).toBe('hello');
    expect(reader.consume(7).toString('utf8')).toBe(' world!');
    expect(reader.length).toBe(0);

    // 64-bit length peek across split chunks
    const hdr64 = Buffer.alloc(8);
    hdr64.writeBigUInt64BE(BigInt(MAX_WS_FRAME_BYTES) + 1n, 0);
    reader.push(hdr64.subarray(0, 3));
    reader.push(hdr64.subarray(3, 6));
    reader.push(hdr64.subarray(6));
    expect(reader.peekBigUInt64BE(0)).toBe(BigInt(MAX_WS_FRAME_BYTES) + 1n);
  });

  it('raw-ws parses large multi-chunk WebSocket frames without quadratic Buffer.concat', async () => {
    const received: Buffer[] = [];
    let closedCode = 0;

    const srv = http.createServer();
    srv.on('upgrade', (req, sock, head) => {
      acceptRawWebSocket(req, sock, head, {
        onMessage: (data) => received.push(data),
        onClose: (code) => {
          closedCode = code;
        },
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as { port: number }).port;
    cleanups.push(async () => {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    });

    const concatSpy = vi.spyOn(Buffer, 'concat');

    const sock = await new Promise<net.Socket>((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/ws',
        method: 'GET',
        headers: {
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('upgrade', (_res, s) => resolve(s as net.Socket));
      req.on('error', reject);
      req.end();
    });
    cleanups.push(() => {
      if (!sock.destroyed) sock.destroy();
    });

    const payload = crypto.randomBytes(256 * 1024);
    const frame = encodeWsFrame(0x2, payload, true);
    concatSpy.mockClear();

    // Drip-feed header byte-by-byte and body in ~512-byte chunks
    for (let i = 0; i < 12; i += 1) {
      sock.write(frame.subarray(i, i + 1));
      await new Promise((r) => setTimeout(r, 1));
    }
    for (let off = 12; off < frame.length; off += 512) {
      sock.write(frame.subarray(off, Math.min(frame.length, off + 512)));
    }

    await waitFor(() => received.length === 1);
    expect(received[0]!.equals(payload)).toBe(true);
    // Inbound frame assembly must NOT call Buffer.concat per chunk
    expect(concatSpy).not.toHaveBeenCalled();

    // Send oversized 64-bit frame header -> immediately rejected with 1009 before buffering full body
    const hugeHdr = Buffer.alloc(14);
    hugeHdr[0] = 0x82;
    hugeHdr[1] = 0x80 | 127;
    hugeHdr.writeBigUInt64BE(BigInt(MAX_WS_FRAME_BYTES) + 100n, 2);
    sock.write(hugeHdr);
    await waitFor(() => closedCode === 1009);
  });
});
