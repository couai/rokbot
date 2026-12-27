import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import {
  CUA_PLUGIN_ID,
  CuaDriver,
  CuaHostRelay,
  createElectronPlatformAdapter,
  launchLinuxApp,
  type CuaPlatformAdapter,
} from '../src/main/cua-driver.js';
import { HostBridge } from '../src/main/host-bridge.js';
import { LocalPermissionStore } from '../src/main/local-permissions.js';

const tempDirs: string[] = [];
async function makeStore(): Promise<CredentialStore> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-cua-'));
  tempDirs.push(dir);
  const cipher: SafeCipher = {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(s, 'utf8'),
    decryptString: (b) => b.toString('utf8'),
  };
  return new CredentialStore({ filePath: path.join(dir, 'accounts.json'), cipher, allowUnencryptedFallback: true });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createMockAdapter(): {
  adapter: CuaPlatformAdapter;
  calls: Array<{ fn: string; args: unknown[] }>;
} {
  const calls: Array<{ fn: string; args: unknown[] }> = [];
  let clip = 'initial-clip';

  const adapter: CuaPlatformAdapter = {
    platform: 'darwin',
    getDisplays: () => [
      {
        id: 'disp-1',
        name: 'Built-in Retina',
        width: 1728,
        height: 1117,
        scaleFactor: 2,
        x: 0,
        y: 0,
        isPrimary: true,
      },
    ],
    getPermissions: () => ({
      accessibility: 'granted',
      screenRecording: 'granted',
      canPrompt: true,
    }),
    openPermissionSettings: async (kind) => {
      calls.push({ fn: 'openPermissionSettings', args: [kind] });
      return true;
    },
    captureScreen: async (opts) => {
      calls.push({ fn: 'captureScreen', args: [opts] });
      return {
        base64: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAE0lEQVR42mP8z8BQzwAEjDAGAAAGggG/W8kRswAAAABJRU5ErkJggg==',
        width: 3456,
        height: 2234,
        mimeType: opts.format === 'jpeg' ? 'image/jpeg' : 'image/png',
      };
    },
    getActiveWindow: async () => ({
      id: 'w1',
      title: 'Editor',
      appName: 'Code',
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      isFocused: true,
      isMinimized: false,
    }),
    listWindows: async () => [
      {
        id: 'w1',
        title: 'Editor',
        appName: 'Code',
        bounds: { x: 0, y: 0, width: 1200, height: 800 },
        isFocused: true,
        isMinimized: false,
      },
    ],
    focusWindow: async (target) => {
      calls.push({ fn: 'focusWindow', args: [target] });
      return true;
    },
    launchApp: async (target) => {
      calls.push({ fn: 'launchApp', args: [target] });
      return { launched: true, appName: target.appName };
    },
    getUiTree: async (opts) => {
      calls.push({ fn: 'getUiTree', args: [opts] });
      return {
        appName: 'Code',
        windowTitle: 'Editor',
        nodes: [{ role: 'AXButton', title: 'Save' }],
      };
    },
    mouseMove: async (x, y) => {
      calls.push({ fn: 'mouseMove', args: [x, y] });
    },
    mouseClick: async (x, y, button, clickCount) => {
      calls.push({ fn: 'mouseClick', args: [x, y, button, clickCount] });
    },
    mouseDrag: async (fx, fy, tx, ty, button, durationMs) => {
      calls.push({ fn: 'mouseDrag', args: [fx, fy, tx, ty, button, durationMs] });
    },
    mouseScroll: async (x, y, dx, dy) => {
      calls.push({ fn: 'mouseScroll', args: [x, y, dx, dy] });
    },
    typeText: async (text, delayMs) => {
      calls.push({ fn: 'typeText', args: [text, delayMs] });
    },
    hotkey: async (keys) => {
      calls.push({ fn: 'hotkey', args: [keys] });
    },
    clipboardRead: async () => clip,
    clipboardWrite: async (text) => {
      clip = text;
      calls.push({ fn: 'clipboardWrite', args: [text] });
    },
  };

  return { adapter, calls };
}

describe('CuaDriver', () => {
  it('is enabled by default with pluginId cua-driver and exposes displays, permissions, screenshot, and UI tree', async () => {
    const { adapter } = createMockAdapter();
    const driver = new CuaDriver({ adapter, machineId: 'mac-test-1' });

    expect(driver.pluginId).toBe(CUA_PLUGIN_ID);
    expect(driver.isEnabled()).toBe(true);

    const status = await driver.getStatus();
    expect(status.enabled).toBe(true);
    expect(status.emergencyStopped).toBe(false);
    expect(status.displays[0]?.scaleFactor).toBe(2);
    expect(status.permissions.screenRecording).toBe('granted');

    const shot = await driver.executeCommand('cua_screenshot', {});
    expect(shot.ok).toBe(true);
    expect(shot.mimeType).toBe('image/png');
    expect(shot.scaleFactor).toBe(2);
    expect(String(shot.dataUrl)).toMatch(/^data:image\/png;base64,/);

    const tree = await driver.executeCommand('plg_cua_driver_cua_ui_tree', { maxDepth: 3 });
    expect(tree.appName).toBe('Code');
    expect(Array.isArray(tree.nodes)).toBe(true);
  });

  it('executes pointer, keyboard, window, and clipboard commands and enforces safety guards', async () => {
    const { adapter, calls } = createMockAdapter();
    const driver = new CuaDriver({ adapter, maxActionLog: 10 });

    await driver.executeCommand('cua_mouse_move', { x: 100, y: 200 });
    await driver.executeCommand('cua_click', { x: 120, y: 240, button: 'right', clickCount: 2 });
    await driver.executeCommand('cua_drag', { fromX: 10, fromY: 10, toX: 200, toY: 200 });
    await driver.executeCommand('cua_scroll', { x: 300, y: 300, deltaY: -240 });
    await driver.executeCommand('cua_type_text', { text: 'Hello RokBot' });
    await driver.executeCommand('cua_hotkey', { keys: ['cmd', 'c'] });
    await driver.executeCommand('cua_clipboard_write', { text: 'copied-value' });
    const readRes = await driver.executeCommand('cua_clipboard_read');
    expect(readRes.text).toBe('copied-value');

    expect(calls.some((c) => c.fn === 'mouseClick' && c.args[2] === 'right' && c.args[3] === 2)).toBe(true);
    expect(calls.some((c) => c.fn === 'hotkey')).toBe(true);

    // Safety guard: out-of-bounds pointer
    await expect(driver.executeCommand('cua_click', { x: 9999, y: 9999 })).rejects.toThrow(
      /outside available display bounds/i,
    );

    // Safety guard: dangerous hotkey blocked
    await expect(driver.executeCommand('cua_hotkey', { keys: ['Cmd', 'Q'] })).rejects.toThrow(
      /blocked dangerous hotkey/i,
    );

    // Bounded action log caps at maxActionLog (10)
    for (let i = 0; i < 6; i += 1) {
      await driver.executeCommand('cua_mouse_move', { x: 50 + i, y: 50 });
    }
    expect(driver.getActionLog().length).toBe(10);
  });

  it('runs local_exec on the desktop and returns exitCode/stdout/stderr under data', async () => {
    const { adapter } = createMockAdapter();
    const driver = new CuaDriver({ adapter });

    const res = await driver.executeCommand('local_exec', {
      command: process.execPath,
      args: ['-e', 'console.log("hello-local"); console.error("warn-local")'],
    });
    expect(res.ok).toBe(true);
    expect(res.action).toBe('cua_local_exec');
    const data = res.data as { exitCode: number; stdout: string; stderr: string };
    expect(data.exitCode).toBe(0);
    expect(data.stdout).toContain('hello-local');
    expect(data.stderr).toContain('warn-local');

    const fail = await driver.executeCommand('plg_cua_driver_local_exec', {
      command: process.execPath,
      args: ['-e', 'process.exit(3)'],
    });
    expect(fail.ok).toBe(false);
    expect((fail.data as { exitCode: number }).exitCode).toBe(3);

    await expect(driver.executeCommand('local_exec', { command: '  ' })).rejects.toThrow(
      /non-empty command/i,
    );
    // Sensitive-path guard: cwd inside ~/.ssh is blocked before spawn.
    await expect(
      driver.executeCommand('local_exec', {
        command: process.execPath,
        args: ['-e', 'console.log(1)'],
        cwd: path.join(os.homedir(), '.ssh'),
      }),
    ).rejects.toThrow(/protected/i);
  });

  it('local_exec is mutating: permission store never/ask blocks it honestly', async () => {
    const { adapter } = createMockAdapter();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-perm-'));
    tempDirs.push(dir);
    const store = new LocalPermissionStore({ baseDir: dir, defaultPermission: 'never' });
    const driver = new CuaDriver({ adapter, permissionStore: store });
    await expect(
      driver.executeCommand('local_exec', { command: process.execPath, args: ['-e', '1'] }),
    ).rejects.toThrow(/denied|never|permission/i);

    const askStore = new LocalPermissionStore({
      baseDir: path.join(dir, 'ask'),
      defaultPermission: 'ask',
    });
    const askDriver = new CuaDriver({ adapter, permissionStore: askStore });
    await expect(
      askDriver.executeCommand('local_exec', { command: process.execPath, args: ['-e', '1'] }),
    ).rejects.toThrow(/approval/i);
  });

  it('halts in-flight wait and blocks further actions on emergencyStop until reset', async () => {
    const { adapter } = createMockAdapter();
    const statusEvents: boolean[] = [];
    const driver = new CuaDriver({
      adapter,
      onStatusChange: (s) => statusEvents.push(s.emergencyStopped),
    });

    const waitPromise = driver.executeCommand('cua_wait', { durationMs: 5000 });
    await driver.emergencyStop('shortcut');

    await expect(waitPromise).rejects.toThrow(/emergency stop/i);
    await expect(driver.executeCommand('cua_click', { x: 10, y: 10 })).rejects.toThrow(
      /emergency stop/i,
    );
    expect(statusEvents).toContain(true);

    await driver.resetEmergencyStop();
    const res = await driver.executeCommand('cua_click', { x: 10, y: 10 });
    expect(res.ok).toBe(true);
  });

  it('registers desktop computer and relays pending CUA commands with HostBridge', async () => {
    const store = await makeStore();
    await store.upsertAccount({
      gatewayUrl: 'http://127.0.0.1:18995',
      deviceId: 'dev-cua-1',
      clientDeviceId: 'mac-cua-1',
      token: 'T'.repeat(43),
      label: 'Test Host',
      makeActive: true,
    });

    const postedResults: Array<Record<string, unknown>> = [];
    const registeredPayloads: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/local/computers/register')) {
        registeredPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/cua/pending')) {
        return new Response(
          JSON.stringify({
            commands: [
              { requestId: 'req-1', action: 'cua_screenshot', args: {} },
              { requestId: 'req-2', action: 'cua_not_a_real_action', args: {} },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/cua/result')) {
        postedResults.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    };

    const hostBridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'mac-cua-1',
      fetchImpl: mockFetch,
    });
    const { adapter } = createMockAdapter();
    const driver = new CuaDriver({ adapter, machineId: 'mac-cua-1' });
    const relay = new CuaHostRelay({
      driver,
      hostBridge,
      store,
      machineId: 'mac-cua-1',
    });

    const processed = await relay.pollOnce();
    expect(processed).toBe(2);
    expect(registeredPayloads[0]?.cuaEnabled).toBe(true);
    expect(postedResults).toHaveLength(2);
    expect(postedResults[0]?.requestId).toBe('req-1');
    expect(postedResults[0]?.commandId).toBe('req-1');
    expect(postedResults[0]?.ok).toBe(true);
    expect(postedResults[1]?.requestId).toBe('req-2');
    expect(postedResults[1]?.commandId).toBe('req-2');
    expect(postedResults[1]?.ok).toBe(false);
    expect(String(postedResults[1]?.error)).toContain('Unsupported CUA action');
    expect(postedResults[0]?.mimeType).toBe('image/png');
    expect(typeof postedResults[0]?.screenshotBase64).toBe('string');
    // Lean upload: no dataUrl and no duplicate screenshotBase64 inside metadata/result.
    expect(postedResults[0]?.dataUrl).toBeUndefined();
    expect(postedResults[0]?.metadata).toBeUndefined();
    expect((postedResults[0]?.result as Record<string, unknown> | undefined)?.screenshotBase64).toBeUndefined();
    expect((postedResults[0]?.result as Record<string, unknown> | undefined)?.dataUrl).toBeUndefined();
    relay.stop();
  });

  it('uses HTTP long-poll query ?waitMs=... and defaults cua_observe/cua_act to lean JPEG without dataUrl', async () => {
    const store = await makeStore();
    await store.upsertAccount({
      gatewayUrl: 'http://127.0.0.1:18995',
      deviceId: 'dev-cua-lp',
      clientDeviceId: 'mac-cua-lp',
      token: 'T'.repeat(43),
      label: 'Test Host',
      makeActive: true,
    });
    const seenUrls: string[] = [];
    const hostBridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'mac-cua-lp',
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        seenUrls.push(url);
        if (url.endsWith('/local/computers/register')) {
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ commands: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });
    const { adapter, calls } = createMockAdapter();
    const driver = new CuaDriver({ adapter, machineId: 'mac-cua-lp' });
    const relay = new CuaHostRelay({ driver, hostBridge, store, machineId: 'mac-cua-lp', longPollMs: 15_000 });
    await relay.pollOnce();
    expect(seenUrls.some((u) => u.includes('/cua/pending?waitMs=15000'))).toBe(true);
    relay.stop();

    const obs = await driver.executeCommand('cua_observe', {});
    expect(obs.mimeType).toBe('image/jpeg');
    expect(obs.dataUrl).toBeUndefined();

    const actStart = Date.now();
    const act = await driver.executeCommand('cua_act', {
      actions: [{ action: 'scroll', x: 100, y: 100, direction: 'down', amount: 2 }],
      settleMs: 30,
    });
    expect(Date.now() - actStart).toBeGreaterThanOrEqual(20);
    expect(act.mimeType).toBe('image/jpeg');
    expect(act.dataUrl).toBeUndefined();
    expect(calls.some((c) => c.fn === 'mouseScroll' && c.args[2] === 0 && c.args[3] === -240)).toBe(true);
  });

  it('unifies Linux xdotool scroll direction (negative deltaY = down button 5) and repeat count', async () => {
    const osCalls: Array<{ file: string; args: string[] }> = [];
    const adapter = createElectronPlatformAdapter({
      platform: 'linux',
      screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ id: 1 }) },
      clipboard: { readText: () => '', writeText: () => undefined },
      shell: { openExternal: async () => undefined },
      osExecRunner: async (file, args) => {
        osCalls.push({ file, args });
        return { stdout: '', stderr: '' };
      },
    });
    await adapter.mouseScroll(200, 300, -120, -240);
    expect(osCalls).toEqual([
      {
        file: 'xdotool',
        args: ['mousemove', '200', '300', 'click', '--repeat', '4', '5', 'click', '--repeat', '2', '7'],
      },
    ]);
  });
});

describe('Linux type_text Unicode paste fallback', () => {
  function createLinuxAdapter(opts: { clip?: string; failWrite?: boolean; failHotkey?: boolean } = {}) {
    let clip = opts.clip ?? 'previous-clip';
    const clipboardWrites: string[] = [];
    let clipboardReads = 0;
    const osCalls: Array<{ file: string; args: string[] }> = [];
    const adapter = createElectronPlatformAdapter({
      platform: 'linux',
      screen: {
        getAllDisplays: () => [],
        getPrimaryDisplay: () => ({ id: 1 }),
      },
      clipboard: {
        readText: () => {
          clipboardReads += 1;
          return clip;
        },
        writeText: (text: string) => {
          if (opts.failWrite) throw new Error('clipboard unavailable');
          clipboardWrites.push(text);
          clip = text;
        },
      },
      shell: { openExternal: async () => undefined },
      clipboardPasteRestoreDelayMs: 0,
      osExecRunner: async (file, args) => {
        osCalls.push({ file, args });
        if (opts.failHotkey) throw new Error('xdotool key failed');
        return { stdout: '', stderr: '' };
      },
    });
    return { adapter, osCalls, clipboardWrites, getClip: () => clip, getReads: () => clipboardReads };
  }

  it('keeps pure ASCII on the xdotool type path without touching the clipboard', async () => {
    const { adapter, osCalls, clipboardWrites, getReads } = createLinuxAdapter();
    const result = await adapter.typeText('hello-123', 0);
    expect(result).toEqual({ method: 'xdotool' });
    expect(osCalls).toEqual([
      { file: 'xdotool', args: ['type', '--clearmodifiers', '--delay', '0', '--', 'hello-123'] },
    ]);
    expect(clipboardWrites).toEqual([]);
    expect(getReads()).toBe(0);
  });

  it('pastes non-ASCII via clipboard + ctrl+v and restores the previous clipboard', async () => {
    const { adapter, osCalls, clipboardWrites, getClip } = createLinuxAdapter();
    const driver = new CuaDriver({ platform: 'linux', adapter });
    const res = await driver.executeCommand('cua_type_text', { text: '中文键入测试' });
    expect(res).toMatchObject({ ok: true, method: 'clipboard-paste', typedLength: 6 });
    expect(osCalls).toEqual([{ file: 'xdotool', args: ['key', '--clearmodifiers', 'ctrl+v'] }]);
    expect(clipboardWrites).toEqual(['中文键入测试', 'previous-clip']);
    expect(getClip()).toBe('previous-clip');
  });

  it('fails honestly when the clipboard write fails and sends no keystroke', async () => {
    const { adapter, osCalls } = createLinuxAdapter({ failWrite: true });
    await expect(adapter.typeText('中文', 0)).rejects.toThrow(/clipboard paste fallback failed writing clipboard/);
    expect(osCalls).toEqual([]);
  });

  it('restores the previous clipboard and fails honestly when ctrl+v fails', async () => {
    const { adapter, getClip } = createLinuxAdapter({ failHotkey: true });
    await expect(adapter.typeText('中文', 0)).rejects.toThrow(/failed sending ctrl\+v/);
    expect(getClip()).toBe('previous-clip');
  });
});

describe('launchLinuxApp', () => {
  it('fails honestly for a nonexistent app', async () => {
    await expect(
      launchLinuxApp('definitely-not-a-real-app-xyz', [], { verifyMs: 300, applicationsDirs: [] }),
    ).rejects.toThrow(/not found.*Supported forms/s);
  });

  it('fails honestly when the command exits immediately with an error', async () => {
    await expect(
      launchLinuxApp(process.execPath, ['-e', "console.error('boom-launch'); process.exit(3)"], {
        verifyMs: 2000,
      }),
    ).rejects.toThrow(/exited within 2000ms \(exit code 3\): boom-launch/);
  });

  it('fails honestly when the command exits immediately with code 0', async () => {
    await expect(
      launchLinuxApp(process.execPath, ['-e', ''], { verifyMs: 2000 }),
    ).rejects.toThrow(/exited within 2000ms \(exit code 0\)/);
  });

  it('succeeds for a long-lived process and returns its pid', async () => {
    const res = await launchLinuxApp(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
      verifyMs: 300,
    });
    expect(res.launched).toBe(true);
    expect(typeof res.pid).toBe('number');
    // The verified process must still be alive (not killed by a timeout).
    expect(() => process.kill(res.pid!, 0)).not.toThrow();
    process.kill(res.pid!);
  });

  it('resolves a desktop-entry id through its Exec line', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rokbot-apps-'));
    tempDirs.push(dir);
    const script = path.join(dir, 'fake-app.mjs');
    await fs.writeFile(script, 'setTimeout(() => {}, 10000);\n');
    await fs.writeFile(
      path.join(dir, 'org.example.FakeApp.desktop'),
      ['[Desktop Entry]', 'Type=Application', 'Name=FakeApp', `Exec=${process.execPath} ${script} %U`, ''].join('\n'),
    );
    const res = await launchLinuxApp('org.example.FakeApp', [], {
      verifyMs: 300,
      applicationsDirs: [dir],
    });
    expect(res.launched).toBe(true);
    expect(res.command).toBe(process.execPath);
    expect(typeof res.pid).toBe('number');
    process.kill(res.pid!);
  });
});
