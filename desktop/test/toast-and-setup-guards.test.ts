import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => {
  const createdWins: Array<{
    webContents: { send: ReturnType<typeof vi.fn>; executeJavaScript: ReturnType<typeof vi.fn> };
    isDestroyed: () => boolean;
    isVisible: () => boolean;
    showInactive: ReturnType<typeof vi.fn>;
    hide: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  }> = [];
  const ipcOnHandlers = new Map<string, (...args: unknown[]) => void>();
  return { createdWins, ipcOnHandlers };
});

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class MockBrowserWindow extends EventEmitter {
    webContents: InstanceType<typeof EventEmitter> & {
      send: ReturnType<typeof vi.fn>;
      executeJavaScript: ReturnType<typeof vi.fn>;
    };
    visible = false;
    destroyed = false;
    showInactive = vi.fn(() => {
      this.visible = true;
    });
    hide = vi.fn(() => {
      this.visible = false;
    });
    destroy = vi.fn(() => {
      this.destroyed = true;
    });
    setBounds = vi.fn();
    setResizable = vi.fn();
    setAlwaysOnTop = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    loadFile = vi.fn(async () => undefined);
    loadURL = vi.fn(async () => undefined);
    getBounds = vi.fn(() => ({ x: 1000, y: 600, width: 368, height: 140 }));

    constructor(_opts: Electron.BrowserWindowConstructorOptions) {
      super();
      const wc = new EventEmitter() as InstanceType<typeof EventEmitter> & {
        send: ReturnType<typeof vi.fn>;
        executeJavaScript: ReturnType<typeof vi.fn>;
      };
      wc.send = vi.fn();
      wc.executeJavaScript = vi.fn(async () => undefined);
      this.webContents = wc;
      mockState.createdWins.push(this as unknown as (typeof mockState.createdWins)[number]);
    }

    isDestroyed() {
      return this.destroyed;
    }

    isVisible() {
      return this.visible;
    }
  }

  return {
    app: {
      getPath: () => '',
      getLocale: () => 'en-US',
      getVersion: () => '0.3.11',
      getAppMetrics: () => [],
      quit: vi.fn(),
      exit: vi.fn(),
    },
    BrowserWindow: MockBrowserWindow,
    dialog: { showOpenDialog: vi.fn(), showErrorBox: vi.fn() },
    ipcMain: {
      on: (ch: string, fn: (...args: unknown[]) => void) => mockState.ipcOnHandlers.set(ch, fn),
      removeListener: (ch: string) => mockState.ipcOnHandlers.delete(ch),
      handle: vi.fn(),
    },
    nativeTheme: { shouldUseDarkColors: false },
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
      getCursorScreenPoint: () => ({ x: 1100, y: 650 }),
    },
    shell: {
      readShortcutLink: vi.fn(),
      writeShortcutLink: vi.fn(),
    },
  };
});

import {
  buildToastHtml,
  sanitizeToastAvatarDataUrl,
  ToastWindowManager,
} from '../src/main/toast-window.js';
import { registerSetupWizardIpcHandlers } from '../src/main/setup-wizard.js';

describe('Toast Window CSP & Avatar Data URL Guards', () => {
  it('embeds strict CSP meta tag and avatar data:image regex in buildToastHtml', () => {
    const html = buildToastHtml('data:image/png;base64,iVBORw0KGgo=');
    expect(html).toContain(
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'; img-src data:;" />',
    );
    expect(html).toContain('data:image\\/(png|jpeg|webp|gif);base64,');

    // Unsafe appIconDataUrl is stripped from buildToastHtml
    const unsafeHtml = buildToastHtml('data:image/svg+xml;base64,PHN2Zy8+');
    expect(unsafeHtml).toContain('const APP_ICON = "";');
  });

  it('sanitizes avatarDataUrl to safe raster base64 data URLs only', () => {
    expect(sanitizeToastAvatarDataUrl('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
    expect(sanitizeToastAvatarDataUrl('data:image/jpeg;base64,/9j/4AAQ')).toBe('data:image/jpeg;base64,/9j/4AAQ');
    expect(sanitizeToastAvatarDataUrl('data:image/webp;base64,UklGRg==')).toBe('data:image/webp;base64,UklGRg==');
    expect(sanitizeToastAvatarDataUrl('data:image/gif;base64,R0lGODlh')).toBe('data:image/gif;base64,R0lGODlh');

    expect(sanitizeToastAvatarDataUrl('data:image/svg+xml;base64,PHN2Zy8+')).toBeNull();
    expect(sanitizeToastAvatarDataUrl('https://evil.example/avatar.png')).toBeNull();
    expect(sanitizeToastAvatarDataUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeToastAvatarDataUrl('data:image/png;base64,AAA" onerror="alert(1)')).toBeNull();
    expect(sanitizeToastAvatarDataUrl(null)).toBeNull();
    expect(sanitizeToastAvatarDataUrl('')).toBeNull();
  });

  it('strips untrusted avatarDataUrl before syncing toast items to renderer', () => {
    const manager = new ToastWindowManager({ appIconPath: '' });
    try {
      manager.show({
        id: 't-bad',
        title: 'Bot',
        body: 'Hi',
        avatarDataUrl: 'data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Lz48L3N2Zz4=',
      });
      manager.show({
        id: 't-good',
        title: 'Bot 2',
        body: 'Hello',
        avatarDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      });
      const win = mockState.createdWins.at(-1)!;
      const readyHandler = mockState.ipcOnHandlers.get('rokbot:toast-ready');
      expect(readyHandler).toBeDefined();
      readyHandler!({ sender: win.webContents });

      const execCalls = win.webContents.executeJavaScript.mock.calls;
      expect(execCalls.length).toBeGreaterThan(0);
      const lastScript = String(execCalls.at(-1)?.[0] ?? '');
      expect(lastScript).not.toContain('svg+xml');
      expect(lastScript).toContain('"avatarDataUrl":null');
      expect(lastScript).toContain('data:image/png;base64,iVBORw0KGgo=');
    } finally {
      manager.destroy();
    }
  });
});

describe('Setup Wizard IPC SenderFrame & Verified installDir Guards', () => {
  function setupMockWizard(opts?: { existsMap?: Record<string, boolean> }) {
    const handles = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
    const listeners = new Map<string, (event: unknown, ...args: unknown[]) => void>();
    const spawned: Array<{ file: string; args: string[]; cwd?: string }> = [];
    const win = {
      isDestroyed: () => false,
      minimize: vi.fn(),
      close: vi.fn(),
      webContents: { send: vi.fn() },
    };
    let initialDir = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\RokBot';

    registerSetupWizardIpcHandlers({
      ipc: {
        handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>) => {
          handles.set(ch, fn);
        },
        on: (ch: string, fn: (event: unknown, ...args: unknown[]) => void) => {
          listeners.set(ch, fn);
        },
      } as never,
      win,
      mode: 'install',
      version: '0.3.11',
      stageDir: 'C:\\Temp\\stage',
      appGuid: 'test-guid',
      language: 'en',
      isDark: false,
      getInitialDir: () => initialDir,
      setInitialDir: (d) => {
        initialDir = d;
      },
      detectPromise: Promise.resolve({ dir: initialDir, detectedExisting: false }),
      onUninstallPrepared: vi.fn(),
      showOpenDialog: async () => ['D:\\Apps'],
      installFn: async ({ opts: installOpts }) => ({
        ok: true,
        installDir: installOpts.installDir,
      }),
      uninstallFn: async () => undefined,
      existsSyncFn: (p) => {
        const key = String(p);
        if (opts?.existsMap) return Boolean(opts.existsMap[key]);
        return true;
      },
      spawnFn: ((file: string, args: string[], spawnOpts?: { cwd?: string }) => {
        spawned.push({ file, args, cwd: spawnOpts?.cwd });
        return { unref: vi.fn() } as never;
      }) as never,
      senderValidation: {
        allowedFileUrls: ['file:///C:/Temp/setup-wizard.html'],
      },
    });

    return { handles, listeners, win, spawned };
  }

  it('rejects untrusted senderFrame origins across all setup IPC handlers and allows valid local frames', async () => {
    const { handles, listeners, win } = setupMockWizard();

    const untrustedFrames = [
      undefined,
      null,
      { url: '' },
      { url: 'https://evil.example.com/setup.html' },
      { url: 'file:///C:/Temp/other.html' },
      { url: 'http://127.0.0.1:5173/setup.html' },
      { url: 'http://localhost:4173/setup.html' },
      { url: 'rokbot-canvas://main/c1/index.html' },
      { url: 'about:blank' },
      { url: 'data:text/html,<h1>evil</h1>' },
    ];

    for (const frame of untrustedFrames) {
      const ev = { senderFrame: frame, sender: win.webContents };
      await expect(handles.get('rokbot-setup:init')!(ev)).rejects.toThrow(/Untrusted IPC sender frame/i);
      await expect(handles.get('rokbot-setup:browse-dir')!(ev, 'D:\\')).rejects.toThrow(/Untrusted IPC sender frame/i);
      await expect(
        handles.get('rokbot-setup:start-install')!(ev, { installDir: 'D:\\RokBot' }),
      ).rejects.toThrow(/Untrusted IPC sender frame/i);
      await expect(
        handles.get('rokbot-setup:start-uninstall')!(ev, { cleanUserData: false }),
      ).rejects.toThrow(/Untrusted IPC sender frame/i);
      await expect(
        handles.get('rokbot-setup:launch-installed')!(ev, 'D:\\RokBot'),
      ).rejects.toThrow(/Untrusted IPC sender frame/i);

      listeners.get('rokbot-setup:minimize')!(ev);
      listeners.get('rokbot-setup:close')!(ev);
    }
    expect(win.minimize).not.toHaveBeenCalled();
    expect(win.close).not.toHaveBeenCalled();

    // Mismatched webContents sender also rejected even with file:// URL
    await expect(
      handles.get('rokbot-setup:init')!({ senderFrame: { url: 'file:///tmp/setup-wizard.html' }, sender: {} }),
    ).rejects.toThrow(/Untrusted IPC sender/i);

    // Registered setup file:// URL and rokbot-app://app succeed
    for (const url of [
      'file:///C:/Temp/setup-wizard.html',
      'rokbot-app://app/setup.html',
    ]) {
      const ev = { senderFrame: { url }, sender: win.webContents };
      const init = (await handles.get('rokbot-setup:init')!(ev)) as { mode: string };
      expect(init.mode).toBe('install');
    }

    listeners.get('rokbot-setup:minimize')!({
      senderFrame: { url: 'file:///C:/Temp/setup-wizard.html' },
      sender: win.webContents,
    });
    expect(win.minimize).toHaveBeenCalledTimes(1);
  });

  it('stores verified installedDir during start-install and ignores arbitrary renderer installDir in launch-installed', async () => {
    const verifiedDir = 'D:\\Apps\\RokBot';
    const verifiedExe = path.join(verifiedDir, 'RokBot.exe');
    const attackerExe = path.join('C:\\Attacker\\Evil', 'RokBot.exe');
    const { handles, win, spawned } = setupMockWizard({
      existsMap: {
        [verifiedExe]: true,
        [attackerExe]: true,
      },
    });
    const validEv = {
      senderFrame: { url: 'file:///C:/Temp/setup-wizard.html' },
      sender: win.webContents,
    };

    // Launching BEFORE start-install succeeded must fail
    await expect(
      handles.get('rokbot-setup:launch-installed')!(validEv, 'C:\\Attacker\\Evil'),
    ).rejects.toThrow(/No verified installation directory/i);
    expect(spawned).toHaveLength(0);

    // Perform install -> main process records verified installedDir
    const installRes = (await handles.get('rokbot-setup:start-install')!(validEv, {
      installDir: verifiedDir,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      autoStart: false,
      registerProtocol: true,
    })) as { ok: boolean; installDir?: string };
    expect(installRes).toEqual({ ok: true, installDir: verifiedDir });

    // Even if renderer supplies a different arbitrary path, main launches ONLY verifiedDir/RokBot.exe
    await handles.get('rokbot-setup:launch-installed')!(validEv, 'C:\\Attacker\\Evil');
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.file).toBe(verifiedExe);
    expect(spawned[0]!.file).not.toContain('Attacker');
  });
});
