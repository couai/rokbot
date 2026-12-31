import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildContextMenuDescriptors } from '../src/main/context-menu.js';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { createElectronPlatformAdapter, CuaDriver } from '../src/main/cua-driver.js';
import {
  buildLinuxXdotoolCommand,
  buildMacCgEventScript,
  buildMacOsascriptCommand,
  buildWindowsPowerShellCommand,
  buildWindowsSendInputScript,
  clampTimeout,
  createOsInputDriver,
  resolveMacKeyCode,
  resolveWindowsVkCode,
} from '../src/main/cua-os-drivers.js';
import { DesktopRuntimeSettingsStore } from '../src/main/desktop-settings.js';
import { HostBridge } from '../src/main/host-bridge.js';
import {
  createSecureIpcRegistrar,
  IPC_ARG_SCHEMAS,
  isAllowedSenderFrame,
} from '../src/main/ipc-security.js';
import { buildTrayMenuTemplate, formatTrayTooltip } from '../src/main/tray-menu.js';
import { UPDATE_CHECK_INTERVAL_MS, UpdaterController } from '../src/main/updater.js';
import {
  buildFramelessChromeOptions,
  buildPopoutWindowOptions,
  buildRendererAppUrl,
  buildSpotlightWindowOptions,
  POPOUT_WINDOW_HEIGHT,
  POPOUT_WINDOW_WIDTH,
  sanitizeWindowBounds,
  SPOTLIGHT_WINDOW_HEIGHT,
  SPOTLIGHT_WINDOW_WIDTH,
  TITLE_BAR_OVERLAY_HEIGHT,
} from '../src/main/window-state.js';
import { IPC } from '../src/shared/ipc-channels.js';

const tempDirs: string[] = [];
async function makeTmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTestCipher(): SafeCipher {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(`enc:${s}`, 'utf8'),
    decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 2 — Frameless Desktop Chrome, Multi-Display Bounds, Popout & Spotlight', () => {
  it('configures hiddenInset + trafficLightPosition on macOS with zero vibrancy and hidden + titleBarOverlay(51) on Windows/Linux', () => {
    const macOpts = buildFramelessChromeOptions('darwin', true);
    expect(macOpts.titleBarStyle).toBe('hiddenInset');
    expect(macOpts.trafficLightPosition).toEqual({ x: 16, y: 15 });
    expect('vibrancy' in macOpts).toBe(false);
    expect(macOpts.backgroundColor).toBe('#141414');

    const winOpts = buildFramelessChromeOptions('win32', false);
    expect(winOpts.titleBarStyle).toBe('hidden');
    expect(winOpts.titleBarOverlay).toEqual({
      color: '#FCFCFC',
      symbolColor: '#141414',
      height: TITLE_BAR_OVERLAY_HEIGHT,
    });
    expect(TITLE_BAR_OVERLAY_HEIGHT).toBe(44);

    const linuxOpts = buildFramelessChromeOptions('linux', true);
    expect(linuxOpts.titleBarStyle).toBe('default');
    expect(linuxOpts.titleBarOverlay).toBeUndefined();
  });

  it('clamps multi-display bounds so windows never spawn offscreen or above display workArea', () => {
    const displays = [
      { x: 0, y: 25, width: 1440, height: 875 },
      { x: 1440, y: 0, width: 1920, height: 1080 },
    ];

    // Valid position on secondary display is preserved and clamped to workArea top.
    expect(
      sanitizeWindowBounds({ x: 1600, y: -40, width: 1000, height: 700 }, displays),
    ).toEqual({
      x: 1600,
      y: 0,
      width: 1000,
      height: 700,
      isMaximized: false,
    });

    // Disconnected third display far offscreen drops x/y to center safely and clamps oversized dims.
    expect(
      sanitizeWindowBounds({ x: 6000, y: 200, width: 3000, height: 2000 }, displays),
    ).toEqual({
      width: 1920,
      height: 1080,
      isMaximized: false,
    });
  });

  it('builds 512x760 popout window options and 500x136 centered spotlight options', () => {
    const secondDisplay = { x: 1920, y: 0, width: 2560, height: 1440 };

    const popout = buildPopoutWindowOptions('darwin', true, secondDisplay);
    expect(popout.width).toBe(POPOUT_WINDOW_WIDTH);
    expect(popout.height).toBe(POPOUT_WINDOW_HEIGHT);
    expect(popout.width).toBe(512);
    expect(popout.height).toBe(760);
    expect(popout.titleBarStyle).toBe('hiddenInset');
    expect(popout.trafficLightPosition).toEqual({ x: 16, y: 15 });

    const spotlight = buildSpotlightWindowOptions(false, secondDisplay);
    expect(spotlight.width).toBe(SPOTLIGHT_WINDOW_WIDTH);
    expect(spotlight.height).toBe(SPOTLIGHT_WINDOW_HEIGHT);
    expect(spotlight.width).toBe(500);
    expect(spotlight.height).toBe(136);
    expect(spotlight.frame).toBe(false);
    expect(spotlight.alwaysOnTop).toBe(true);
    expect(spotlight.skipTaskbar).toBe(true);
    expect(spotlight.x).toBe(Math.round(1920 + (2560 - 500) / 2));
    expect(spotlight.y).toBe(Math.round(0 + (1440 - 136) / 2));

    expect(buildRendererAppUrl('rokbot-app://app/index.html', { popout: '1', agentId: 'bot-1' })).toBe(
      'rokbot-app://app/index.html?popout=1&agentId=bot-1',
    );
    expect(buildRendererAppUrl('rokbot-app://app/index.html', { spotlight: '1' })).toBe(
      'rokbot-app://app/index.html?spotlight=1',
    );
  });
});

describe('Wave 2 — Real Desktop CUA OS Input Drivers (CGEventPost / SendInput)', () => {
  it('constructs escaped macOS CGEventPost JXA commands without touching real cursor', () => {
    const clickCmd = buildMacOsascriptCommand({
      type: 'mouseClick',
      x: 320,
      y: 240,
      button: 'right',
      clickCount: 2,
    });
    expect(clickCmd.file).toBe('osascript');
    expect(clickCmd.args.slice(0, 3)).toEqual(['-l', 'JavaScript', '-e']);
    expect(clickCmd.args[3]).toContain('CGEventPost');
    expect(clickCmd.args[3]).toContain('kCGEventRightMouseDown');
    expect(clickCmd.args[3]).toContain('kCGMouseEventClickState');
    expect(clickCmd.args[3]).toContain('i <= 2');

    // Injection payload with quotes, backticks, newlines is safely base64-encoded.
    const trickyText = `hello "world" 'foo' $(rm -rf /) \n\t line2`;
    const typeScript = buildMacCgEventScript({ type: 'typeText', text: trickyText, delayMs: 5 });
    expect(typeScript).not.toContain('rm -rf');
    expect(typeScript).toContain('NSData.alloc.initWithBase64EncodedStringOptions');
    expect(typeScript).toContain('CGEventKeyboardSetUnicodeString');

    const hotkeyScript = buildMacCgEventScript({ type: 'hotkey', keys: ['Cmd', 'Shift', 'Return'] });
    expect(hotkeyScript).toContain('kCGEventFlagMaskCommand | $.kCGEventFlagMaskShift');
    expect(hotkeyScript).toContain(`CGEventCreateKeyboardEvent(null, ${resolveMacKeyCode('Return')}, true)`);
  });

  it('constructs escaped Windows SendInput / SetCursorPos PowerShell -EncodedCommand scripts', () => {
    const psMove = buildWindowsSendInputScript({ type: 'mouseMove', x: 500, y: 600 });
    expect(psMove).toContain('user32.dll');
    expect(psMove).toContain('SendInput');
    expect(psMove).toContain('SetCursorPos');
    expect(psMove).toContain('[RokBotInput]::Move(500, 600)');

    const psCmd = buildWindowsPowerShellCommand({
      type: 'typeText',
      text: `a'b"c$(calc.exe)`,
      delayMs: 10,
    });
    expect(psCmd.file).toBe('powershell');
    expect(psCmd.args[0]).toBe('-NoProfile');
    expect(psCmd.args[1]).toBe('-NonInteractive');
    expect(psCmd.args[2]).toBe('-EncodedCommand');
    const decodedScript = Buffer.from(psCmd.args[3]!, 'base64').toString('utf16le');
    expect(decodedScript).not.toContain('calc.exe');
    expect(decodedScript).toContain('KEYEVENTF_UNICODE');
    expect(decodedScript).toContain('FromBase64String');

    const hotkeyScript = buildWindowsSendInputScript({ type: 'hotkey', keys: ['Ctrl', 'Alt', 'Tab'] });
    expect(hotkeyScript).toContain(
      `[RokBotInput]::Hotkey([uint16[]]@(${resolveWindowsVkCode('Ctrl')}, ${resolveWindowsVkCode('Alt')}, ${resolveWindowsVkCode('Tab')}))`,
    );
  });

  it('enforces coordinate bounds, safe key validation, bounded timeouts, and mock runner wiring', async () => {
    expect(clampTimeout(100)).toBe(1000);
    expect(clampTimeout(999_999)).toBe(15_000);

    expect(() => buildMacCgEventScript({ type: 'mouseMove', x: 99_999, y: 10 })).toThrow(/out of safe bounds/i);
    expect(() => buildMacCgEventScript({ type: 'mouseMove', x: Number.NaN, y: 10 })).toThrow(/Invalid x/i);
    expect(() => buildWindowsSendInputScript({ type: 'hotkey', keys: ['UnknownKeyXYZ'] })).toThrow(/Unsupported/i);
    expect(() => buildLinuxXdotoolCommand({ type: 'hotkey', keys: ['Ctrl', 'a; rm -rf /'] })).toThrow(/Invalid hotkey/i);

    const calls: Array<{ file: string; args: string[]; timeoutMs: number }> = [];
    const mockRunner = async (file: string, args: string[], timeoutMs: number) => {
      calls.push({ file, args, timeoutMs });
      return { stdout: '', stderr: '' };
    };

    const adapter = createElectronPlatformAdapter({
      platform: 'darwin',
      screen: {
        getAllDisplays: () => [
          { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },
        ],
        getPrimaryDisplay: () => ({ id: 1 }),
      },
      clipboard: { readText: () => '', writeText: () => {} },
      shell: { openExternal: async () => {} },
      osExecRunner: mockRunner,
    });

    const driver = new CuaDriver({ platform: 'darwin', adapter });
    await driver.executeCommand('cua_click', { x: 200, y: 300, button: 'left', clickCount: 2 });
    await driver.executeCommand('cua_drag', { fromX: 10, fromY: 20, toX: 200, toY: 300, durationMs: 250 });
    await driver.executeCommand('cua_scroll', { x: 100, y: 100, deltaX: 0, deltaY: -120 });
    await driver.executeCommand('cua_type_text', { text: 'RokBot' });
    await driver.executeCommand('cua_hotkey', { keys: ['Cmd', 'K'] });

    expect(calls).toHaveLength(5);
    expect(calls.every((c) => c.file === 'osascript' && c.timeoutMs >= 1000 && c.timeoutMs <= 15_000)).toBe(true);

    // Ensure failure from runner propagates cleanly without swallowing errors.
    const failingDriver = createOsInputDriver('win32', async () => {
      throw new Error('Access denied');
    });
    await expect(failingDriver.execute({ type: 'mouseMove', x: 10, y: 10 })).rejects.toThrow('Access denied');
  });
});

describe('Wave 2 — IPC Sender Validation & Zod Payload Validation', () => {
  it('validates allowed shell origins and rejects arbitrary file://, arbitrary loopback ports, and untrusted frames', () => {
    expect(isAllowedSenderFrame({ url: 'rokbot-app://app/index.html?popout=1' })).toBe(true);
    expect(isAllowedSenderFrame({ url: 'rokbot-app://evil/index.html' })).toBe(false);

    // Arbitrary file:// and arbitrary loopback ports are rejected unless explicitly registered
    expect(isAllowedSenderFrame({ url: 'file:///Applications/RokBot.app/Contents/Resources/index.html' })).toBe(false);
    expect(isAllowedSenderFrame({ url: 'http://127.0.0.1:5173/' })).toBe(false);
    expect(isAllowedSenderFrame({ url: 'http://localhost:4173/chat' })).toBe(false);
    expect(isAllowedSenderFrame({ url: 'http://[::1]:5173/' })).toBe(false);

    // Explicitly registered devUrl, allowedOrigins, and allowedFileUrls are allowed
    expect(
      isAllowedSenderFrame(
        { url: 'file:///C:/Temp/setup-wizard.html' },
        { allowedFileUrls: ['file:///C:/Temp/setup-wizard.html'] },
      ),
    ).toBe(true);
    expect(
      isAllowedSenderFrame({ url: 'http://127.0.0.1:5173/' }, { devUrl: 'http://127.0.0.1:5173/index.html' }),
    ).toBe(true);
    expect(
      isAllowedSenderFrame({ url: 'http://127.0.0.1:9999/' }, { devUrl: 'http://127.0.0.1:5173/index.html' }),
    ).toBe(false);
    expect(
      isAllowedSenderFrame({ url: 'http://localhost:4173/chat' }, { allowedOrigins: ['http://localhost:4173'] }),
    ).toBe(true);
    expect(
      isAllowedSenderFrame({ url: 'https://dev.internal:8443/' }, { devUrl: 'https://dev.internal:8443/app' }),
    ).toBe(true);

    expect(isAllowedSenderFrame({ url: 'rokbot-canvas://main/dash/index.html' })).toBe(false);
    expect(isAllowedSenderFrame({ url: 'rokbot-host://acct/avatars/main' })).toBe(false);
    expect(isAllowedSenderFrame({ url: 'https://evil.example.com/' })).toBe(false);
    expect(isAllowedSenderFrame({ url: 'about:blank' })).toBe(false);
    expect(isAllowedSenderFrame({ url: 'data:text/html,<h1>x</h1>' })).toBe(false);
    expect(isAllowedSenderFrame(null)).toBe(false);
    expect(isAllowedSenderFrame(undefined)).toBe(false);
  });

  it('enforces senderFrame and Zod schema validation on registered IPC channels', async () => {
    const handles = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const listeners = new Map<string, (event: unknown, ...args: unknown[]) => void>();
    const fakeIpc = {
      handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
        handles.set(ch, fn);
      },
      on: (ch: string, fn: (event: unknown, ...args: unknown[]) => void) => {
        listeners.set(ch, fn);
      },
    };

    const registrar = createSecureIpcRegistrar(fakeIpc as never, () => ({}));
    registrar.handleValidated(
      IPC.WINDOW_OPEN_POPOUT,
      IPC_ARG_SCHEMAS[IPC.WINDOW_OPEN_POPOUT],
      (_ev, agentId) => `opened:${agentId}`,
    );
    registrar.onSync(IPC.BOOT_SNAPSHOT_SYNC, () => ({ ok: true }));

    const handler = handles.get(IPC.WINDOW_OPEN_POPOUT)!;
    // Untrusted frame rejected
    expect(() => handler({ senderFrame: { url: 'rokbot-canvas://a/b/index.html' } }, 'bot-1')).toThrow(
      /Untrusted IPC sender frame/i,
    );
    // Invalid agentId rejected by Zod
    expect(() => handler({ senderFrame: { url: 'rokbot-app://app/index.html' } }, '../etc/passwd')).toThrow(
      /IPC validation failed/i,
    );
    // Valid sender + valid payload succeeds
    expect(handler({ senderFrame: { url: 'rokbot-app://app/index.html' } }, 'bot_1')).toBe('opened:bot_1');

    // Sync channel clears returnValue for untrusted sender
    const syncFn = listeners.get(IPC.BOOT_SNAPSHOT_SYNC)!;
    const untrustedSyncEv: { senderFrame: { url: string }; returnValue?: unknown } = {
      senderFrame: { url: 'https://untrusted.example.com' },
    };
    syncFn(untrustedSyncEv);
    expect(untrustedSyncEv.returnValue).toBeNull();

    const trustedSyncEv: { senderFrame: { url: string }; returnValue?: unknown } = {
      senderFrame: { url: 'rokbot-app://app/index.html' },
    };
    syncFn(trustedSyncEv);
    expect(trustedSyncEv.returnValue).toEqual({ ok: true });
  });
});

describe('Wave 2 — Updater Race Lock, Context Menu, Tray & openAtLogin', () => {
  it('coalesces concurrent checkForUpdates calls, enforces 3600s constant, and guards blur onAppIdle while checking', async () => {
    const dir = await makeTmp('rokbot-w2-upd-');
    const store = new CredentialStore({ filePath: path.join(dir, 'accounts.json'), cipher: makeTestCipher() });
    const hostBridge = new HostBridge({ store, platform: 'darwin', clientDeviceId: 'cli-1' });

    expect(UPDATE_CHECK_INTERVAL_MS).toBe(3600 * 1000);

    let fetchCount = 0;
    let resolveFetch!: (res: Response) => void;
    const states: string[] = [];

    const updater = new UpdaterController({
      prefsFilePath: path.join(dir, 'updater.json'),
      currentVersion: '0.1.0',
      platform: 'darwin',
      hostBridge,
      manifestUrl: 'https://updates.rokbot.dev/mac.json',
      fetchImpl: () => {
        fetchCount += 1;
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      },
      onOpenDownload: async () => {},
      onStateChange: (info) => {
        if (info.status) states.push(info.status);
      },
    });

    const p1 = updater.checkForUpdates();
    const p2 = updater.checkForUpdates();

    // While check is in flight, blur/onAppIdle must not trigger relaunch.
    expect(await updater.onAppIdle()).toBe(false);

    // Wait a tick for async prefsStore.load() inside checkForUpdates to reach fetchImpl.
    await vi.waitFor(() => expect(fetchCount).toBe(1));
    resolveFetch(
      new Response(JSON.stringify({ version: '0.2.0', downloadUrl: 'https://updates.rokbot.dev/RokBot.dmg' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetchCount).toBe(1);
    expect(r1.latestVersion).toBe('0.2.0');
    expect(r2.latestVersion).toBe('0.2.0');
    expect(states).toEqual(['checking', 'available']);

    updater.startPeriodicChecks(UPDATE_CHECK_INTERVAL_MS);
    updater.stopPeriodicChecks();
  });

  it('builds native context menu entries for editables, selections, popout & inspect', () => {
    const editableMenu = buildContextMenuDescriptors({
      isEditable: true,
      selectionText: 'hello',
      misspelledWord: 'helo',
      dictionarySuggestions: ['hello', 'help'],
      agentId: 'bot-1',
      includePopout: true,
      includeInspect: true,
    });
    const labels = editableMenu.map((m) => m.label).filter(Boolean);
    expect(labels).toContain('hello');
    expect(labels).toContain('Cut');
    expect(labels).toContain('Copy');
    expect(labels).toContain('Paste');
    expect(labels).toContain('Select All');
    expect(labels).toContain('Open Chat Popout');
    expect(labels).toContain('Inspect Element');

    const selectionMenu = buildContextMenuDescriptors({
      isEditable: false,
      selectionText: 'selected text',
      includePopout: false,
      includeInspect: false,
    });
    expect(selectionMenu.map((m) => m.role)).toEqual(['copy', 'selectAll']);
  });

  it('builds dynamic tray tooltip & menu items across Connected/Updating/Attention states and persists openAtLogin', async () => {
    expect(formatTrayTooltip({ status: 'connected' })).toBe('RokBot — Connected');
    expect(formatTrayTooltip({ status: 'updating', detail: 'Downloading update' })).toBe(
      'RokBot — Updating… (Downloading update)',
    );
    expect(formatTrayTooltip({ status: 'attention', detail: 'CUA Halted' })).toBe(
      'RokBot — Attention Needed (CUA Halted)',
    );

    const menu = buildTrayMenuTemplate(
      { status: 'connected' },
      {
        onShowWindow: () => {},
        onToggleSpotlight: () => {},
        onCheckForUpdates: () => {},
        onMenuCommand: () => {},
        onQuit: () => {},
      },
    );
    const labels = menu.map((i) => i.label).filter(Boolean);
    expect(labels).toContain('Status: Connected');
    expect(labels).toContain('Show Main Window');
    expect(labels).toContain('Quick Ask');
    expect(labels).toContain('New Chat');
    expect(labels).toContain('Check for Updates…');
    expect(labels).toContain('Settings…');
    expect(labels).toContain('Quit RokBot');

    const dir = await makeTmp('rokbot-w2-settings-');
    const settingsFile = path.join(dir, 'desktop-settings.json');
    const store = new DesktopRuntimeSettingsStore(settingsFile);
    expect(store.getOpenAtLogin()).toBe(false);
    expect(await store.setOpenAtLogin(true)).toBe(true);
    const reloaded = new DesktopRuntimeSettingsStore(settingsFile);
    expect(reloaded.getOpenAtLogin()).toBe(true);
    // Existing runtime preference shape remains strictly preserved.
    expect(reloaded.get()).toEqual({
      spellCheckEnabled: true,
      hardwareAccelerationEnabled: true,
      cuaIndicatorEnabled: true,
      restartRequired: false,
    });
  });
});
