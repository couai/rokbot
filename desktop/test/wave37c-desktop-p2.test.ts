import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    name: 'RokBot',
    getAppPath: () => process.cwd(),
    getPath: () => os.tmpdir(),
    getVersion: () => '0.3.11',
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

import type { HostBridge } from '../src/main/host-bridge.js';
import { applySpotlightPrefsPatch } from '../src/main/index.js';
import { createSecureIpcRegistrar, IPC_ARG_SCHEMAS } from '../src/main/ipc-security.js';
import { UpdaterController } from '../src/main/updater.js';
import { IPC } from '../src/shared/ipc-channels.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Wave 37C Desktop P2 fixes', () => {
  it('UpdaterController clears pending 5s initialTimer in stopPeriodicChecks and on restart', async () => {
    vi.useFakeTimers();
    const dir = await makeTempDir('rokbot-updater-timer-');
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ version: '0.3.11' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const updater = new UpdaterController({
      prefsFilePath: path.join(dir, 'updater-prefs.json'),
      currentVersion: '0.3.11',
      platform: 'darwin',
      hostBridge: {} as HostBridge,
      manifestUrl: 'https://updates.rokbot.dev/manifest.json',
      fetchImpl,
    });

    // Stopping before 5s cancels the initial check completely
    updater.startPeriodicChecks(60_000);
    updater.stopPeriodicChecks();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchImpl).toHaveBeenCalledTimes(0);

    // Restarting cancels the prior 5s initialTimer and schedules a fresh 5s timer
    updater.startPeriodicChecks(60_000);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(fetchImpl).toHaveBeenCalledTimes(0);

    updater.startPeriodicChecks(60_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchImpl).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(3_000);
    vi.useRealTimers();
    await vi.waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    updater.stopPeriodicChecks();
  });

  it('IPC_ARG_SCHEMAS[IPC.SPOTLIGHT_SET_PREFS] validates payloads via secureIpc.handleValidated', async () => {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const registrar = createSecureIpcRegistrar(
      {
        handle: (channel, handler) => {
          handlers.set(channel, handler as (event: unknown, ...args: unknown[]) => unknown);
        },
        on: vi.fn(),
      },
      () => ({}),
    );

    const received: unknown[] = [];
    registrar.handleValidated(
      IPC.SPOTLIGHT_SET_PREFS,
      IPC_ARG_SCHEMAS[IPC.SPOTLIGHT_SET_PREFS],
      (_event, payload) => {
        received.push(payload);
        return { ok: true, payload };
      },
    );

    const handler = handlers.get(IPC.SPOTLIGHT_SET_PREFS)!;
    const trustedEvent = { senderFrame: { url: 'rokbot-app://app/index.html' } };

    // Valid patches pass
    expect(
      handler(trustedEvent, {
        shortcut: 'Alt+Space',
        cursorFollow: true,
        autoPickOnShortcut: false,
        autoPickOnFloatingButton: true,
        holdPickKey: 'Alt',
      }),
    ).toEqual({
      ok: true,
      payload: {
        shortcut: 'Alt+Space',
        cursorFollow: true,
        autoPickOnShortcut: false,
        autoPickOnFloatingButton: true,
        holdPickKey: 'Alt',
      },
    });
    expect(handler(trustedEvent, undefined)).toEqual({ ok: true, payload: undefined });
    expect(received).toHaveLength(2);

    // Invalid payloads are rejected by schema validation
    expect(() => handler(trustedEvent, { cursorFollow: 'yes' })).toThrow(/IPC validation failed/);
    expect(() => handler(trustedEvent, { holdPickKey: 'Escape' })).toThrow(/IPC validation failed/);
    expect(() => handler(trustedEvent, { shortcut: 'A'.repeat(200) })).toThrow(/IPC validation failed/);
    expect(() => handler(trustedEvent, 'Alt+Space')).toThrow(/IPC validation failed/);
  });

  it('applySpotlightPrefsPatch persists non-shortcut prefs even when shortcut registration fails', async () => {
    const setSpotlightPrefs = vi.fn(async () => undefined);
    const failedResult = await applySpotlightPrefsPatch(
      {
        shortcut: 'CmdOrCtrl+Q',
        cursorFollow: false,
        autoPickOnShortcut: true,
        autoPickOnFloatingButton: false,
        holdPickKey: 'Shift',
      },
      {
        registerShortcut: () => ({ ok: false, error: 'Conflict with Quit' }),
        getCurrentShortcut: () => 'Alt+Space',
        setSpotlightPrefs,
      },
    );

    expect(failedResult).toEqual({ registered: false, error: 'Conflict with Quit' });
    expect(setSpotlightPrefs).toHaveBeenCalledTimes(1);
    expect(setSpotlightPrefs).toHaveBeenCalledWith({
      cursorFollow: false,
      autoPickOnShortcut: true,
      autoPickOnFloatingButton: false,
      holdPickKey: 'Shift',
    });

    // When shortcut registration succeeds, both shortcut and non-shortcut prefs are persisted
    setSpotlightPrefs.mockClear();
    const okResult = await applySpotlightPrefsPatch(
      {
        shortcut: 'CmdOrCtrl+Shift+Space',
        cursorFollow: true,
      },
      {
        registerShortcut: () => ({ ok: true }),
        getCurrentShortcut: () => 'CmdOrCtrl+Shift+Space',
        setSpotlightPrefs,
      },
    );
    expect(okResult).toEqual({ registered: true });
    expect(setSpotlightPrefs).toHaveBeenCalledWith({
      shortcut: 'CmdOrCtrl+Shift+Space',
      cursorFollow: true,
    });
  });
});
