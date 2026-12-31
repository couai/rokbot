import crypto from 'node:crypto';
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

import { executeLocalCommand, SensitivePathError } from '../src/main/local-exec.js';
import { LocalPermissionStore } from '../src/main/local-permissions.js';
import {
  buildMacAppUpdateScript,
  DEFAULT_CF_UPDATES_BASE,
  stageDesktopUpdatePackage,
  UpdaterController,
  validateUpdateDownloadUrl,
  writePrivateUpdateScript,
} from '../src/main/updater.js';
import {
  attachCanvasWindowGuards,
  attachSharedBrowserWindowGuards,
  type GuardableWebContentsLike,
  installSessionPermissionHandlers,
  isSessionPermissionAllowed,
  type PermissionManagedSessionLike,
} from '../src/main/index.js';
import type { HostBridge } from '../src/main/host-bridge.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Security Hardening: Desktop Local Exec', () => {
  it('canonicalizes symlinked paths and non-existent leaf paths via realpathSync before isSensitivePath', async () => {
    const dir = await makeTempDir('rokbot-sec-exec-');
    const fakeHome = path.join(dir, 'home');
    const fakeSsh = path.join(fakeHome, '.ssh');
    const fakeUserData = path.join(dir, 'userdata');
    const workDir = path.join(dir, 'work');
    await fs.mkdir(fakeSsh, { recursive: true });
    await fs.mkdir(fakeUserData, { recursive: true });
    await fs.mkdir(workDir, { recursive: true });

    const symlinkToSsh = path.join(workDir, 'innocent-dir');
    await fs.symlink(fakeSsh, symlinkToSsh);

    const danglingSymlink = path.join(workDir, 'dangling-link');
    await fs.symlink(path.join(fakeSsh, 'future_key'), danglingSymlink);

    const symlinkToAccounts = path.join(workDir, 'notes.txt');
    await fs.symlink(path.join(fakeUserData, 'accounts.json'), symlinkToAccounts);

    const opts = { homeDir: fakeHome, userDataDir: fakeUserData };

    // Non-existent leaf inside symlinked ~/.ssh directory
    await expect(
      executeLocalCommand({ command: 'cat', args: ['innocent-dir/nonexistent_id_rsa'], cwd: workDir }, opts),
    ).rejects.toBeInstanceOf(SensitivePathError);

    // Dangling symlink pointing to non-existent file inside ~/.ssh
    await expect(
      executeLocalCommand({ command: 'cat', args: ['dangling-link'], cwd: workDir }, opts),
    ).rejects.toBeInstanceOf(SensitivePathError);

    // Symlink in cwd pointing to userDataDir/accounts.json without slash in arg
    await expect(
      executeLocalCommand({ command: 'cat', args: ['notes.txt'], cwd: workDir }, opts),
    ).rejects.toBeInstanceOf(SensitivePathError);

    // Glued flag argument pointing through symlink to ~/.ssh/config
    await expect(
      executeLocalCommand({ command: 'ssh', args: [`-F${symlinkToSsh}/config`], cwd: workDir }, opts),
    ).rejects.toBeInstanceOf(SensitivePathError);

    // Non-existent cwd under symlinked ~/.ssh
    await expect(
      executeLocalCommand(
        { command: process.execPath, args: ['-e', '1'], cwd: path.join(symlinkToSsh, 'missing-sub') },
        opts,
      ),
    ).rejects.toBeInstanceOf(SensitivePathError);
  });

  it('blocks shell fallback injection, quotes/escapes, subshells, and inline interpreter obfuscation while keeping valid commands working', async () => {
    const dir = await makeTempDir('rokbot-sec-shell-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(dir, 'perms'),
      defaultPermission: 'always',
    });

    // Omitted args with shell metacharacters must never spawn shell: true
    await expect(
      executeLocalCommand({ command: 'echo hello && echo pwned', cwd: dir }, { permissionStore: permStore }),
    ).rejects.toThrow(/metacharacters/i);
    await expect(
      executeLocalCommand({ command: 'echo $(whoami)', cwd: dir }, { permissionStore: permStore }),
    ).rejects.toThrow(/metacharacters/i);

    // Omitted args with plain non-metacharacter command still works via shell: false
    const plainOk = await executeLocalCommand(
      { command: `${process.execPath} --version`, cwd: dir },
      { permissionStore: permStore },
    );
    expect(plainOk.exitCode).toBe(0);
    expect(plainOk.stdout).toMatch(/^v\d+/);

    // Quote & backslash obfuscation inside sh -c
    await expect(
      executeLocalCommand({ command: 'sh', args: ['-c', 'cat ~/.s"s"h/id_rsa'], cwd: dir }, { permissionStore: permStore }),
    ).rejects.toBeInstanceOf(SensitivePathError);
    await expect(
      executeLocalCommand({ command: 'sh', args: ['-c', 'cat ~/.s\\sh/id_rsa'], cwd: dir }, { permissionStore: permStore }),
    ).rejects.toBeInstanceOf(SensitivePathError);

    // Subshells, backticks, brace expansion, and variable indirection inside sh -c
    await expect(
      executeLocalCommand({ command: 'sh', args: ['-c', 'cat $(echo ~/.ssh/id_rsa)'], cwd: dir }, { permissionStore: permStore }),
    ).rejects.toBeInstanceOf(SensitivePathError);
    await expect(
      executeLocalCommand({ command: 'sh', args: ['-c', 'cat `echo ~/.ssh/id_rsa`'], cwd: dir }, { permissionStore: permStore }),
    ).rejects.toBeInstanceOf(SensitivePathError);
    await expect(
      executeLocalCommand({ command: 'sh', args: ['-c', 'a=.ssh; cat ~/$a/id_rsa'], cwd: dir }, { permissionStore: permStore }),
    ).rejects.toBeInstanceOf(SensitivePathError);
    await expect(
      executeLocalCommand({ command: 'sh', args: ['-c', 'cat ~/.{ssh,foo}/id_rsa'], cwd: dir }, { permissionStore: permStore }),
    ).rejects.toBeInstanceOf(SensitivePathError);

    // Inline interpreter obfuscated reads of sensitive paths
    await expect(
      executeLocalCommand(
        { command: process.execPath, args: ['-e', 'require("fs").readFileSync(process.env.HOME + "/.s" + "sh/id_rsa")'], cwd: dir },
        { permissionStore: permStore },
      ),
    ).rejects.toBeInstanceOf(SensitivePathError);
    await expect(
      executeLocalCommand(
        { command: 'python3', args: ['-c', 'open(os.path.expanduser("~/.s" "sh/id_rsa")).read()'], cwd: dir },
        { permissionStore: permStore },
      ),
    ).rejects.toBeInstanceOf(SensitivePathError);

    // Benign inline node execution remains intact
    const okNode = await executeLocalCommand(
      { command: process.execPath, args: ['-e', 'process.stdout.write("clean-ok")'], cwd: dir },
      { permissionStore: permStore },
    );
    expect(okNode.exitCode).toBe(0);
    expect(okNode.stdout).toBe('clean-ok');
  });
});

describe('Security Hardening: Desktop Updater', () => {
  it('enforces mandatory SHA-256 verification on zip-full and AppImage updates', async () => {
    const dir = await makeTempDir('rokbot-sec-upd-sha-');
    const payload = Buffer.from('PK\x03\x04-UNSIGNED-OR-TAMPERED');

    // Missing sha256 on zip-full (darwin & win32) must reject
    await expect(
      stageDesktopUpdatePackage({
        platform: 'darwin',
        manifest: { version: '0.4.0', zipUrl: 'https://updates.rokbot.cosfoc.com/app.zip' },
        outPath: path.join(dir, 'mac.zip'),
        fetchImpl: async () => new Response(new Uint8Array(payload), { status: 200 }),
      }),
    ).rejects.toThrow(/missing required sha256/i);

    await expect(
      stageDesktopUpdatePackage({
        platform: 'win32',
        manifest: { version: '0.4.0', zipUrl: 'https://updates.rokbot.cosfoc.com/win.zip' },
        outPath: path.join(dir, 'win.zip'),
        fetchImpl: async () => new Response(new Uint8Array(payload), { status: 200 }),
      }),
    ).rejects.toThrow(/missing required sha256/i);

    // Missing appImageSha256 on Linux AppImage must reject
    await expect(
      stageDesktopUpdatePackage({
        platform: 'linux',
        arch: 'x64',
        hasDpkg: false,
        manifest: { version: '0.4.0', appImageUrl: 'https://updates.rokbot.cosfoc.com/app.AppImage' },
        outPath: path.join(dir, 'linux.AppImage'),
        fetchImpl: async () => new Response(new Uint8Array(payload), { status: 200 }),
      }),
    ).rejects.toThrow(/missing required appImageSha256/i);
  });

  it('verifies codesign --verify --deep --strict BEFORE clearing quarantine or replacing macOS .app in zip-full script', () => {
    const script = buildMacAppUpdateScript({
      parentPid: 1234,
      stagedZipPath: '/Users/u/Library/Application Support/RokBotDesktop/updates/staged.zip',
      targetAppPath: '/Applications/RokBot.app',
      extractDir: '/Users/u/Library/Application Support/RokBotDesktop/updates/extract-1',
      baselineZipPath: '/Users/u/Library/Application Support/RokBotDesktop/updates/baseline.zip',
    });

    const codesignIdx = script.indexOf('codesign --verify --deep --strict "$EXTRACT/RokBot.app"');
    const moveTargetIdx = script.indexOf('mv "$EXTRACT/RokBot.app" "$TARGET"');
    const xattrIdx = script.indexOf('xattr -dr com.apple.quarantine "$TARGET"');

    expect(codesignIdx).toBeGreaterThan(-1);
    expect(moveTargetIdx).toBeGreaterThan(codesignIdx);
    expect(xattrIdx).toBeGreaterThan(moveTargetIdx);
  });

  it('validates download URLs (requires https or explicit localhost http, rejects credentials and untrusted origins)', async () => {
    const dir = await makeTempDir('rokbot-sec-upd-url-');
    const trusted = new Set([new URL(DEFAULT_CF_UPDATES_BASE).origin]);

    expect(() => validateUpdateDownloadUrl('https://updates.rokbot.cosfoc.com/a.zip', trusted)).not.toThrow();
    expect(() => validateUpdateDownloadUrl('http://127.0.0.1:8080/a.zip')).not.toThrow();
    expect(() => validateUpdateDownloadUrl('http://localhost:3000/a.zip')).not.toThrow();

    expect(() => validateUpdateDownloadUrl('http://updates.rokbot.cosfoc.com/a.zip', trusted)).toThrow(/Insecure/i);
    expect(() => validateUpdateDownloadUrl('file:///tmp/a.zip', trusted)).toThrow(/Insecure/i);
    expect(() => validateUpdateDownloadUrl('https://user:pass@updates.rokbot.cosfoc.com/a.zip', trusted)).toThrow(/credentials/i);
    expect(() => validateUpdateDownloadUrl('https://evil.attacker.example/a.zip', trusted)).toThrow(/Untrusted/i);

    // UpdaterController must reject manifest download URLs pointing to untrusted third-party origins
    const zipBytes = Buffer.from('PK\x03\x04-EVIL');
    const hostBridge = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;
    const ctrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs.json'),
      currentVersion: '0.1.0',
      platform: 'darwin',
      hostBridge,
      stagingDir: path.join(dir, 'updates'),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            version: '0.2.0',
            sha256: sha256(zipBytes),
            zipUrl: 'https://evil.attacker.example/RokBot.zip',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    await ctrl.checkForUpdates();
    await expect(ctrl.downloadUpdate()).rejects.toThrow(/Untrusted update download origin/i);
  });

  it('writes private update scripts in a 0o700 directory with random nonce and O_EXCL (flag: wx)', async () => {
    const dir = await makeTempDir('rokbot-sec-script-');
    const privateDir = path.join(dir, 'updates');

    const win = await writePrivateUpdateScript(privateDir, 'vbs', (nonce) => `' ${nonce}\r\n`);
    const mac = await writePrivateUpdateScript(privateDir, 'sh', (nonce) => `#!/bin/sh\n# ${nonce}\n`);

    expect(path.dirname(win.scriptPath)).toBe(privateDir);
    expect(path.dirname(mac.scriptPath)).toBe(privateDir);
    expect(win.scriptPath).toMatch(/rokbot-update-\d+-[a-f0-9]{16}\.vbs$/);
    expect(mac.scriptPath).toMatch(/rokbot-update-\d+-[a-f0-9]{16}\.sh$/);

    if (process.platform !== 'win32') {
      const dirMode = (await fs.stat(privateDir)).mode & 0o777;
      const winMode = (await fs.stat(win.scriptPath)).mode & 0o777;
      const macMode = (await fs.stat(mac.scriptPath)).mode & 0o777;
      expect(dirMode).toBe(0o700);
      expect(winMode).toBe(0o700);
      expect(macMode).toBe(0o700);
    }
  });
});

describe('Security Hardening: Electron Session Permissions & Child Popups', () => {
  it('enforces strict permission request and check policies across default, shared-browser, and oauth sessions', () => {
    const makeMockSession = () => {
      let reqHandler:
        | ((wc: unknown, perm: string, cb: (ok: boolean) => void, details: { requestingUrl?: string }) => void)
        | null = null;
      let chkHandler:
        | ((wc: unknown, perm: string, origin: string, details: { requestingUrl?: string }) => boolean)
        | null = null;
      const ses: PermissionManagedSessionLike = {
        setPermissionRequestHandler: (h) => {
          reqHandler = h as typeof reqHandler;
        },
        setPermissionCheckHandler: (h) => {
          chkHandler = h as typeof chkHandler;
        },
      };
      return {
        ses,
        request(perm: string, requestingUrl: string, webContentsUrl = requestingUrl): boolean {
          let granted = false;
          reqHandler?.({ getURL: () => webContentsUrl }, perm, (ok) => {
            granted = ok;
          }, { requestingUrl });
          return granted;
        },
        check(perm: string, requestingOrigin: string, requestingUrl = requestingOrigin): boolean {
          return Boolean(chkHandler?.({ getURL: () => requestingUrl }, perm, requestingOrigin, { requestingUrl }));
        },
      };
    };

    const defaultSes = makeMockSession();
    const sharedSes = makeMockSession();
    const oauthSes = makeMockSession();

    installSessionPermissionHandlers({
      devUrl: 'http://127.0.0.1:5173',
      isTrustedHostOrigin: (origin) => origin === 'https://host.rokbot.example:18990',
      sessions: {
        defaultSession: defaultSes.ses,
        sharedBrowserSession: sharedSes.ses,
        oauthSession: oauthSes.ses,
      },
    });

    // App shell gets scoped media/clipboard/notifications, but NOT geolocation/usb/openExternal
    expect(defaultSes.request('media', 'rokbot-app://app/index.html')).toBe(true);
    expect(defaultSes.check('clipboard-read', 'rokbot-app://app')).toBe(true);
    expect(defaultSes.request('geolocation', 'rokbot-app://app/index.html')).toBe(false);
    expect(defaultSes.request('usb', 'rokbot-app://app/index.html')).toBe(false);
    expect(defaultSes.request('openExternal', 'rokbot-app://app/index.html')).toBe(false);

    // Trusted Host iframe gets VNC/UI clipboard & fullscreen only, NOT media/geolocation
    expect(defaultSes.request('clipboard-read', 'https://host.rokbot.example:18990/vnc/1/', 'rokbot-app://app/index.html')).toBe(true);
    expect(defaultSes.request('media', 'https://host.rokbot.example:18990/vnc/1/', 'rokbot-app://app/index.html')).toBe(false);

    // Sandboxed canvas or third-party subframe inside defaultSession gets ZERO permissions even if main frame is rokbot-app://app
    expect(defaultSes.request('media', 'rokbot-canvas://app/c1/frame', 'rokbot-app://app/index.html')).toBe(false);
    expect(defaultSes.check('clipboard-read', 'https://evil.example', 'https://evil.example/a.html')).toBe(false);

    // Shared browser denies dangerous permissions from third-party origins, allows only fullscreen on http(s)
    for (const dangerous of ['media', 'display-capture', 'geolocation', 'notifications', 'clipboard-read', 'usb', 'serial', 'hid', 'midi', 'openExternal']) {
      expect(sharedSes.request(dangerous, 'https://accounts.google.com/signin')).toBe(false);
      expect(sharedSes.check(dangerous, 'https://accounts.google.com')).toBe(false);
    }
    expect(sharedSes.request('fullscreen', 'https://example.com/video')).toBe(true);
    expect(sharedSes.request('fullscreen', 'file:///etc/passwd')).toBe(false);

    // Ephemeral OAuth denies everything
    expect(oauthSes.request('media', 'https://github.com/login/oauth')).toBe(false);
    expect(oauthSes.request('fullscreen', 'https://github.com/login/oauth')).toBe(false);
    expect(oauthSes.check('notifications', 'https://github.com')).toBe(false);

    expect(
      isSessionPermissionAllowed({
        sessionKind: 'default',
        permission: 'media',
        requestingUrl: 'http://127.0.0.1:5173/',
        devUrl: 'http://127.0.0.1:5173',
      }),
    ).toBe(true);
  });

  it('attaches will-navigate, will-frame-navigate, and setWindowOpenHandler guards on canvasWin and sharedBrowserLoginWindow', () => {
    const createMockWebContents = () => {
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      let openHandler: ((details: { url: string }) => { action: 'deny' | 'allow' }) | null = null;
      const loadedUrls: string[] = [];
      const wc: GuardableWebContentsLike = {
        on: (event, fn) => {
          const list = listeners.get(event) ?? [];
          list.push(fn as (...args: unknown[]) => void);
          listeners.set(event, list);
        },
        setWindowOpenHandler: (handler) => {
          openHandler = handler;
        },
        isDestroyed: () => false,
        loadURL: async (u) => {
          loadedUrls.push(u);
        },
      };
      return {
        wc,
        loadedUrls,
        emitWillNavigate(url: string): boolean {
          let prevented = false;
          for (const fn of listeners.get('will-navigate') ?? []) {
            fn({ preventDefault: () => { prevented = true; } }, url);
          }
          return prevented;
        },
        emitWillFrameNavigate(url: string, isMainFrame: boolean): boolean {
          let prevented = false;
          for (const fn of listeners.get('will-frame-navigate') ?? []) {
            fn({ url, isMainFrame, preventDefault: () => { prevented = true; } });
          }
          return prevented;
        },
        openWindow(url: string) {
          return openHandler?.({ url });
        },
      };
    };

    // 1. canvasWin guards
    const openedExternally: string[] = [];
    const canvasWc = createMockWebContents();
    attachCanvasWindowGuards(canvasWc.wc, (u) => openedExternally.push(u));

    expect(canvasWc.emitWillNavigate('rokbot-canvas://app/c1/index.html')).toBe(false);
    expect(canvasWc.emitWillNavigate('file:///etc/passwd')).toBe(true);
    expect(canvasWc.emitWillNavigate('rokbot-app://app/index.html')).toBe(true);
    expect(canvasWc.emitWillNavigate('javascript:alert(1)')).toBe(true);
    expect(canvasWc.emitWillFrameNavigate('file:///etc/passwd', false)).toBe(true);
    expect(canvasWc.openWindow('https://example.com')).toEqual({ action: 'deny' });
    expect(canvasWc.openWindow('file:///etc/passwd')).toEqual({ action: 'deny' });
    expect(openedExternally).toEqual(['https://example.com']);

    // 2. sharedBrowserLoginWindow guards
    const sharedWc = createMockWebContents();
    attachSharedBrowserWindowGuards(sharedWc.wc, { allowInPlaceWindowOpen: true });

    expect(sharedWc.emitWillNavigate('https://github.com/login')).toBe(false);
    expect(sharedWc.emitWillNavigate('file:///etc/passwd')).toBe(true);
    expect(sharedWc.emitWillNavigate('rokbot-app://app/index.html')).toBe(true);
    expect(sharedWc.emitWillNavigate('rokbot-local://agent/1')).toBe(true);
    expect(sharedWc.emitWillNavigate('javascript:alert(1)')).toBe(true);
    expect(sharedWc.emitWillFrameNavigate('rokbot-app://app/index.html', false)).toBe(true);
    expect(sharedWc.emitWillFrameNavigate('about:srcdoc', false)).toBe(false);

    expect(sharedWc.openWindow('https://accounts.google.com/o/oauth2')).toEqual({ action: 'deny' });
    expect(sharedWc.loadedUrls).toEqual(['https://accounts.google.com/o/oauth2']);
    expect(sharedWc.openWindow('file:///etc/passwd')).toEqual({ action: 'deny' });
    expect(sharedWc.loadedUrls).toEqual(['https://accounts.google.com/o/oauth2']);
  });
});
