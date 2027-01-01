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

import type { HostBridge } from '../src/main/host-bridge.js';
import {
  createWorkbenchPopoutOpener,
  type WorkbenchPopoutEntry,
  type WorkbenchPopoutWindowLike,
} from '../src/main/index.js';
import {
  assertSafeShellCommand,
  assertSafeShellInvocation,
  executeLocalCommand,
  SensitivePathError,
} from '../src/main/local-exec.js';
import { LocalPermissionStore } from '../src/main/local-permissions.js';
import {
  buildWindowsInstallerUpdateVbs,
  checkUpdateManifest,
  DEFAULT_CF_UPDATES_BASE,
  UpdaterController,
} from '../src/main/updater.js';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('Wave 53-D: Desktop local-exec, updater & popout hardening', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
    }
  });

  it('P0-1a: parses POSIX short-option clusters char-by-char so -oc / -co / -ooc consume o/O option-args before -c script', async () => {
    const cwd = await makeTempDir('rokbot-w53-oc-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(cwd, 'perms'),
      defaultPermission: 'always',
    });

    const blockedInvocations: string[][] = [
      ['-oc', 'errexit', 'eval "echo pwn"'],
      ['-co', 'errexit', 'eval "echo pwn"'],
      ['-ooc', 'errexit', 'nounset', 'eval "echo pwn"'],
      ['-Oc', 'extglob', 'source /tmp/evil.sh'],
      ['-xoc', 'pipefail', '. /tmp/evil.sh'],
      ['+o', 'errexit', '-oc', 'nounset', 'eval "echo pwn"'],
    ];
    for (const args of blockedInvocations) {
      expect(() => assertSafeShellInvocation(args, { execBase: 'bash', cwd })).toThrow(SensitivePathError);
      await expect(
        executeLocalCommand({ command: 'bash', args, cwd }, { permissionStore: permStore }),
      ).rejects.toBeInstanceOf(SensitivePathError);
    }

    expect(() =>
      assertSafeShellCommand({ command: "bash -oc errexit 'eval \"echo pwn\"'", cwd }),
    ).toThrow(SensitivePathError);

    // Benign -oc / --norc invocations continue to pass
    const allowedInvocations: string[][] = [
      ['-oc', 'errexit', 'echo safe-oc'],
      ['-co', 'errexit', 'echo safe-co'],
      ['--norc', '-c', 'echo safe-norc'],
    ];
    for (const args of allowedInvocations) {
      expect(() => assertSafeShellInvocation(args, { execBase: 'bash', cwd })).not.toThrow();
    }
  });

  it('P0-1b: preserves command position across prefix option flags and strips leading control-flow keywords', async () => {
    const cwd = await makeTempDir('rokbot-w53-prefix-');

    const blocked = [
      'if command -p . ~/.ssh/id_rsa; then :; fi',
      'if command -p . /tmp/payload.sh; then :; fi',
      'while builtin eval "echo pwn"; do break; done',
      'while builtin -n eval "echo pwn"; do break; done',
      'until builtin -- . /tmp/payload.sh; do break; done',
      'if exec -a fake eval "echo pwn"; then :; fi',
      "exec -ca 'fake' eval \"echo pwn\"",
      'time -p eval "echo pwn"',
      'time -f "%E" eval "echo pwn"',
      'noglob -x source /tmp/payload.sh',
      'nocorrect . /tmp/payload.sh',
      'coproc eval "echo pwn"',
      'if command -p python3 -c "import os; open(chr(47))"; then :; fi',
    ];
    for (const cmd of blocked) {
      expect(() => assertSafeShellCommand({ command: cmd, cwd })).toThrow(SensitivePathError);
      expect(() => assertSafeShellInvocation(['-c', cmd], { execBase: 'bash', cwd })).toThrow(
        SensitivePathError,
      );
    }

    const allowed = [
      'if command -p echo safe; then :; fi',
      'while builtin echo safe; do break; done',
      'exec -ca benign-proc echo safe',
      'time -p echo eval',
      'if true; then echo done; fi',
    ];
    for (const cmd of allowed) {
      expect(() => assertSafeShellCommand({ command: cmd, cwd })).not.toThrow();
      expect(() => assertSafeShellInvocation(['-c', cmd], { execBase: 'bash', cwd })).not.toThrow();
    }
  });

  it('P1-3: allows command blocks with commas like { chmod u+rw,go-w file; } while blocking brace expansions', async () => {
    const cwd = await makeTempDir('rokbot-w53-brace-comma-');

    const allowed = [
      '{ chmod u+rw,go-w file; }',
      '{ echo a,b; }',
      '{ echo foo,bar; echo baz,qux; }',
      'echo {a, b}',
      'echo {a,b }',
    ];
    for (const cmd of allowed) {
      expect(() => assertSafeShellCommand({ command: cmd, cwd })).not.toThrow();
      expect(() => assertSafeShellInvocation(['-c', cmd], { execBase: 'sh', cwd })).not.toThrow();
    }

    const blocked = [
      'echo {a,b}',
      'cat a.{txt,md}',
      'cat ~/.s{s,x}h/id_rsa',
      '{ echo {a,b}; }',
      'echo {a,"b c"}',
      'echo {a,b\\ c}',
      'echo {foo,{a,b}}',
    ];
    for (const cmd of blocked) {
      expect(() => assertSafeShellCommand({ command: cmd, cwd })).toThrow(SensitivePathError);
      expect(() => assertSafeShellInvocation(['-c', cmd], { execBase: 'sh', cwd })).toThrow(
        SensitivePathError,
      );
    }
  });

  it('P1-4a: ignores { disabled: true } from untrusted paired Host and falls back to Cloudflare manifest', async () => {
    const untrustedHost = {
      store: {
        getActiveAccountSync: () => ({ gatewayUrl: 'https://untrusted-gateway.example.com' }),
      },
      request: async () => ({
        status: 200,
        headers: {},
        body: { disabled: true, version: '0.0.0' },
      }),
    } as unknown as HostBridge;

    const cfFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          version: '0.9.5',
          zipUrl: `${DEFAULT_CF_UPDATES_BASE}/RokBot-0.9.5.zip`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const untrustedRes = await checkUpdateManifest({
      currentVersion: '0.1.0',
      platform: 'darwin',
      track: 'stable',
      hostBridge: untrustedHost,
      fetchImpl: cfFetch as unknown as typeof fetch,
    });
    expect(cfFetch).toHaveBeenCalledTimes(1);
    expect(untrustedRes.available).toBe(true);
    expect(untrustedRes.latestVersion).toBe('0.9.5');

    // Trusted Host { disabled: true } continues to be honored without CF fallback
    const trustedHost = {
      store: {
        getActiveAccountSync: () => ({ gatewayUrl: 'https://trusted-host.example.com' }),
      },
      request: async () => ({
        status: 200,
        headers: {},
        body: { disabled: true },
      }),
    } as unknown as HostBridge;
    const cfFetchTrusted = vi.fn();
    const trustedRes = await checkUpdateManifest({
      currentVersion: '0.1.0',
      platform: 'darwin',
      track: 'stable',
      trustedHostOrigins: ['https://trusted-host.example.com'],
      hostBridge: trustedHost,
      fetchImpl: cfFetchTrusted as unknown as typeof fetch,
    });
    expect(cfFetchTrusted).not.toHaveBeenCalled();
    expect(trustedRes.available).toBe(false);
  });

  it('P1-4b: Windows installer VBS always relaunches exePath even when UAC is cancelled or installExit is non-zero', () => {
    const exeVbs = buildWindowsInstallerUpdateVbs({
      parentPid: 1111,
      stagedInstallerPath: 'C:\\Users\\alice\\AppData\\Local\\RokBot\\staging\\staged-0.9.0.exe',
      installDir: 'C:\\Users\\alice\\AppData\\Local\\Programs\\RokBot',
    });
    expect(exeVbs).toContain('On Error Resume Next');
    expect(exeVbs).toContain('If Err.Number <> 0 Then');
    expect(exeVbs).toContain('If installExit = 0 Or installExit = 3010 Then SafeDeleteFile stagedPath');
    expect(exeVbs).toContain('If fso.FileExists(exePath) Then');
    expect(exeVbs).not.toContain('If (installExit = 0 Or installExit = 3010) And fso.FileExists(exePath) Then');
    expect(exeVbs).toContain('sh.Run """" & exePath & """", 1, False');

    const msiVbs = buildWindowsInstallerUpdateVbs({
      parentPid: 2222,
      stagedInstallerPath: 'C:\\Users\\alice\\AppData\\Local\\RokBot\\staging\\staged-0.9.0.msi',
      installDir: 'C:\\Program Files\\RokBot',
    });
    expect(msiVbs).toContain('If fso.FileExists(exePath) Then');
    expect(msiVbs).not.toContain('If (installExit = 0 Or installExit = 3010) And fso.FileExists(exePath) Then');
    expect(msiVbs).toContain('msiexec.exe');
  });

  it('P1-4c: UpdaterController discards stale in-flight checkForUpdates and downloadUpdate completions across track switch', async () => {
    const dir = await makeTempDir('rokbot-w53-track-epoch-');
    const host404 = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;

    // 1. Stale checkForUpdates completing after track switch is discarded
    let resolveUpdateCheck!: (res: Response) => void;
    const updateCheckGate = new Promise<Response>((resolve) => {
      resolveUpdateCheck = resolve;
    });
    const emittedStates: Array<{ track?: string; status?: string; latestVersion?: string }> = [];
    const ctrl1 = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs-1.json'),
      currentVersion: '0.1.0',
      platform: 'darwin',
      hostBridge: host404,
      onStateChange: (info) =>
        emittedStates.push({ track: info.track, status: info.status, latestVersion: info.latestVersion }),
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.includes('track=beta')) {
          return new Response(JSON.stringify({ version: '0.2.0-beta.1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return updateCheckGate;
      },
    });

    const staleCheckPromise = ctrl1.checkForUpdates();
    // Yield so fetchUpdateManifestResult is in-flight
    await new Promise((r) => setTimeout(r, 15));
    await ctrl1.setPreferences({ track: 'beta' });

    // Start a fresh beta check while the old 'update' check is still pending
    const betaCheck = await ctrl1.checkForUpdates();
    expect(betaCheck.track).toBe('beta');
    expect(betaCheck.latestVersion).toBe('0.2.0-beta.1');
    expect(betaCheck.status).toBe('available');

    // Now resolve the stale 'update' check with a different version: it MUST be discarded
    resolveUpdateCheck(
      new Response(JSON.stringify({ version: '9.9.9-stale' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await staleCheckPromise;
    expect(ctrl1.getState().track).toBe('beta');
    expect(ctrl1.getState().latestVersion).toBe('0.2.0-beta.1');
    expect(emittedStates.some((s) => s.latestVersion === '9.9.9-stale')).toBe(false);

    // 2. Stale downloadUpdate completing after track switch is discarded & does not autoInstall
    const zipBytes = Buffer.from('PK\x03\x04-STALE-DOWNLOAD');
    const zipSha = sha256(zipBytes);
    let resolveZipDownload!: (res: Response) => void;
    const zipGate = new Promise<Response>((resolve) => {
      resolveZipDownload = resolve;
    });
    const applyUpdate = vi.fn(async () => undefined);
    const ctrl2 = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs-2.json'),
      currentVersion: '0.1.0',
      platform: 'darwin',
      hostBridge: host404,
      stagingDir: path.join(dir, 'stage-2'),
      applyUpdate,
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.startsWith(`${DEFAULT_CF_UPDATES_BASE}/mac.json`)) {
          return new Response(
            JSON.stringify({
              version: '0.5.0',
              sha256: zipSha,
              size: zipBytes.length,
              zipUrl: `${DEFAULT_CF_UPDATES_BASE}/RokBot-0.5.0.zip`,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return zipGate;
      },
    });

    await ctrl2.checkForUpdates();
    const staleDlPromise = ctrl2.downloadUpdate({ autoInstall: true });
    await new Promise((r) => setTimeout(r, 15));
    expect(ctrl2.getState().status).toBe('downloading');

    await ctrl2.setPreferences({ track: 'beta' });
    expect(ctrl2.getState().track).toBe('beta');
    expect(ctrl2.getState().status).toBe('idle');
    expect(ctrl2.getState().stagedPath).toBeUndefined();

    resolveZipDownload(new Response(new Uint8Array(zipBytes), { status: 200 }));
    const staleDlResult = await staleDlPromise;
    expect(staleDlResult.track).toBe('beta');
    expect(staleDlResult.status).toBe('idle');
    expect(staleDlResult.stagedPath).toBeUndefined();
    expect(ctrl2.getState().status).toBe('idle');
    expect(ctrl2.getState().stagedPath).toBeUndefined();
    expect(applyUpdate).not.toHaveBeenCalled();
  });

  it('P1-8b: openWorkbenchPopoutWindow stores machineId and reloads existing popout window when machineId changes', async () => {
    interface FakePopoutWin extends WorkbenchPopoutWindowLike {
      loadedUrls: string[];
      titles: string[];
      shown: number;
      focused: number;
      restored: number;
      minimized: boolean;
      destroyed: boolean;
    }

    const windows = new Map<string, WorkbenchPopoutEntry<FakePopoutWin>>();
    const created: FakePopoutWin[] = [];

    const openPopout = createWorkbenchPopoutOpener<FakePopoutWin>({
      windows,
      resolveBaseAppUrl: () => 'http://127.0.0.1:4173/',
      applyAlwaysOnTop: vi.fn(),
      createWindow: () => {
        const win: FakePopoutWin = {
          loadedUrls: [],
          titles: [],
          shown: 0,
          focused: 0,
          restored: 0,
          minimized: false,
          destroyed: false,
          isDestroyed: () => win.destroyed,
          isMinimized: () => win.minimized,
          restore: () => {
            win.restored += 1;
          },
          show: () => {
            win.shown += 1;
          },
          focus: () => {
            win.focused += 1;
          },
          setTitle: (title: string) => {
            win.titles.push(title);
          },
          loadURL: async (url: string) => {
            win.loadedUrls.push(url);
          },
        };
        created.push(win);
        return win;
      },
    });

    // 1. Initial open with machineId = 'machine-a'
    await expect(
      openPopout('agy-remote', { title: 'Antigravity 远程', machineId: 'machine-a' }),
    ).resolves.toBe(true);
    expect(created).toHaveLength(1);
    const win = created[0]!;
    expect(windows.get('agy-remote')?.machineId).toBe('machine-a');
    expect(win.loadedUrls).toHaveLength(1);
    expect(new URL(win.loadedUrls[0]!).searchParams.get('machineId')).toBe('machine-a');

    // 2. Reusing with same machineId focuses without reloading
    win.minimized = true;
    await expect(
      openPopout('agy-remote', { title: 'Antigravity 远程', machineId: 'machine-a' }),
    ).resolves.toBe(true);
    expect(created).toHaveLength(1);
    expect(win.loadedUrls).toHaveLength(1);
    expect(win.restored).toBe(1);
    expect(win.shown).toBe(1);
    expect(win.focused).toBe(1);

    // 3. Reusing with a different machineId reloads URL and updates stored machineId
    await expect(
      openPopout('agy-remote', { title: 'Antigravity 远程', machineId: 'machine-b' }),
    ).resolves.toBe(true);
    expect(created).toHaveLength(1);
    expect(windows.get('agy-remote')?.machineId).toBe('machine-b');
    expect(win.loadedUrls).toHaveLength(2);
    expect(new URL(win.loadedUrls[1]!).searchParams.get('machineId')).toBe('machine-b');

    // 4. Reusing with machineId cleared (undefined) reloads URL without machineId and clears stored machineId
    await expect(openPopout('agy-remote', { title: 'Antigravity 远程' })).resolves.toBe(true);
    expect(created).toHaveLength(1);
    expect(windows.get('agy-remote')?.machineId).toBeUndefined();
    expect(win.loadedUrls).toHaveLength(3);
    expect(new URL(win.loadedUrls[2]!).searchParams.has('machineId')).toBe(false);
  });
});
