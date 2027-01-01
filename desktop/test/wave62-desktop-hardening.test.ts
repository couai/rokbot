import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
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

import { AttachmentStagingManager, type StagePortLike } from '../src/main/attachment-staging.js';
import { buildWorkbenchUiHtml } from '../src/main/coding-workbench/workbench-ui-html.js';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { HostBridge, isLoopbackOrigin } from '../src/main/host-bridge.js';
import { createMainWindowOpenHandler } from '../src/main/index.js';
import { createSecureIpcRegistrar, IPC_ARG_SCHEMAS } from '../src/main/ipc-security.js';
import { isSafeRemovalDir } from '../src/main/setup-wizard.js';
import {
  applyStagedDesktopUpdate,
  buildWindowsSilentAsarUpdateVbs,
  buildWindowsSilentZipUpdateVbs,
  buildWindowsZipUpdateScript,
  UpdaterController,
} from '../src/main/updater.js';
import { IPC } from '../src/shared/ipc-channels.js';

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

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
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

function createFakePortPair(opts?: { throwOnDonePost?: boolean }): {
  mainPort: StagePortLike;
  sendToMain: (data: unknown) => void;
  rendererMessages: unknown[];
  isClosed: () => boolean;
} {
  const listeners = new Map<string, Array<(evt?: unknown) => void>>();
  const rendererMessages: unknown[] = [];
  let closed = false;
  const mainPort: StagePortLike = {
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener as (evt?: unknown) => void);
      listeners.set(event, list);
    },
    postMessage(message) {
      if (
        opts?.throwOnDonePost &&
        message &&
        typeof message === 'object' &&
        (message as { op?: string }).op === 'done'
      ) {
        throw new Error('Port detached before done postMessage');
      }
      rendererMessages.push(message);
    },
    start() {},
    close() {
      if (closed) return;
      closed = true;
      for (const fn of listeners.get('close') ?? []) fn();
    },
  };
  return {
    mainPort,
    sendToMain: (data: unknown) => {
      for (const fn of listeners.get('message') ?? []) fn({ data });
    },
    rendererMessages,
    isClosed: () => closed,
  };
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

describe('Wave 62 P1 #1: will-navigate does not attach bootstrap token blindly', () => {
  it('removes withLocalProxyBootstrapToken from will-navigate while keeping trustedInitiator guard on windowOpenHandler', async () => {
    const indexSrc = await fs.readFile(path.resolve(process.cwd(), 'src/main/index.ts'), 'utf8');
    const willNavMatch = /win\.webContents\.on\('will-navigate'[\s\S]*?\n\s*\}\);/.exec(indexSrc);
    expect(willNavMatch?.[0]).toBeTruthy();
    expect(willNavMatch![0]).not.toContain('withLocalProxyBootstrapToken');
    expect(willNavMatch![0]).toContain('shell.openExternal(url)');

    const opened: string[] = [];
    const handler = createMainWindowOpenHandler({
      getAllowedDevUrl: () => null,
      openCanvasWindow: vi.fn(),
      downloadUrl: vi.fn(),
      isAuthorizedDownloadUrl: () => false,
      withLocalProxyBootstrapToken: (u) => `${u}?__rokbot_bootstrap=secret`,
      openExternal: (u) => opened.push(u),
    });

    handler({
      url: 'http://127.0.0.1:18996/plugin',
      frameName: '_blank',
      disposition: 'foreground-tab',
      frame: { url: 'https://untrusted.example/embed.html' },
    });
    expect(opened).toEqual(['http://127.0.0.1:18996/plugin']);
  });
});

describe('Wave 62 P1 #2: Bounded AttachmentStagingManager & postMessage failure cleanup', () => {
  it('enforces maxConcurrentPorts, maxEntries, maxTotalBytes, and maxPendingQueueBytes', async () => {
    const dir = await makeTempDir('w62-stage-bounds-');
    const mgr = new AttachmentStagingManager({
      baseDir: dir,
      maxConcurrentPorts: 2,
      maxEntries: 2,
      maxFileBytes: 2048,
      maxTotalBytes: 2048,
      maxPendingQueueBytes: 2048,
    });
    cleanups.push(() => mgr.dispose());

    // 1. maxConcurrentPorts = 2 rejects 3rd concurrent port
    const p1 = createFakePortPair();
    const p2 = createFakePortPair();
    const p3 = createFakePortPair();
    mgr.openPort(p1.mainPort, { filename: 'a.bin' });
    mgr.openPort(p2.mainPort, { filename: 'b.bin' });
    mgr.openPort(p3.mainPort, { filename: 'c.bin' });
    expect(p3.isClosed()).toBe(true);
    expect((p3.rendererMessages[0] as { op?: string; message?: string })?.op).toBe('error');

    // Finish p1 and p2 (total 1024 + 1024 = 2048 bytes, 2 entries)
    p1.sendToMain({ op: 'chunk', seq: 1, bytes: new Uint8Array(1024) });
    p1.sendToMain({ op: 'finish' });
    p2.sendToMain({ op: 'chunk', seq: 1, bytes: new Uint8Array(1024) });
    p2.sendToMain({ op: 'finish' });
    await waitFor(() => p1.isClosed() && p2.isClosed(), 2000, 'p1 and p2 finish');

    const done1 = p1.rendererMessages.find((m) => (m as { op?: string }).op === 'done') as { stageId: string };
    const done2 = p2.rendererMessages.find((m) => (m as { op?: string }).op === 'done') as { stageId: string };
    expect(done1?.stageId).toBeTruthy();
    expect(done2?.stageId).toBeTruthy();

    // 2. maxEntries = 2 rejects 3rd entry
    const p4 = createFakePortPair();
    mgr.openPort(p4.mainPort, { filename: 'd.bin' });
    expect(p4.isClosed()).toBe(true);
    expect((p4.rendererMessages[0] as { message?: string })?.message).toMatch(/entry limit/i);

    // Release one entry -> maxTotalBytes still has 1024 bytes used, so a 1500-byte totalSize is rejected
    expect(mgr.release(done1.stageId)).toBe(true);
    const p5 = createFakePortPair();
    mgr.openPort(p5.mainPort, { filename: 'e.bin', totalSize: 1500 });
    expect(p5.isClosed()).toBe(true);
    expect((p5.rendererMessages[0] as { message?: string })?.message).toMatch(/total staged/i);

    // 3. maxPendingQueueBytes rejects blasting chunks without waiting for ack
    const mgrQueue = new AttachmentStagingManager({
      baseDir: await makeTempDir('w62-stage-queue-'),
      maxFileBytes: 100_000,
      maxTotalBytes: 100_000,
      maxPendingQueueBytes: 1500,
    });
    cleanups.push(() => mgrQueue.dispose());
    const pQueue = createFakePortPair();
    mgrQueue.openPort(pQueue.mainPort, { filename: 'flood.bin' });
    pQueue.sendToMain({ op: 'chunk', seq: 1, bytes: new Uint8Array(1024) });
    pQueue.sendToMain({ op: 'chunk', seq: 2, bytes: new Uint8Array(1024) });
    await waitFor(() => pQueue.isClosed(), 2000, 'queue overflow close');
    expect((pQueue.rendererMessages.find((m) => (m as { op?: string }).op === 'error') as { message?: string })?.message).toMatch(
      /pending queue/i,
    );
  });

  it('removes stageId from entries and deletes file when port.postMessage(done) fails, and stops sweep timer on dispose', async () => {
    const dir = await makeTempDir('w62-stage-posterr-');
    const mgr = new AttachmentStagingManager({
      baseDir: dir,
      ttlMs: 1000,
      sweepIntervalMs: 50,
    });
    cleanups.push(() => mgr.dispose());

    const pFail = createFakePortPair({ throwOnDonePost: true });
    mgr.openPort(pFail.mainPort, { filename: 'orphan.bin' });
    pFail.sendToMain({ op: 'chunk', seq: 1, bytes: new Uint8Array([1, 2, 3, 4]) });
    pFail.sendToMain({ op: 'finish' });

    await waitFor(() => pFail.isClosed(), 2000, 'postMessage failure closes port');
    await new Promise((r) => setTimeout(r, 40));

    expect((mgr as unknown as { entries: Map<string, unknown> }).entries.size).toBe(0);
    expect(fsSync.readdirSync(dir).filter((f) => f.endsWith('.bin'))).toEqual([]);

    // Periodic sweep timer cleans up expired entry, and dispose() stops timer + blocks openPort
    const pOk = createFakePortPair();
    const mgrSweep = new AttachmentStagingManager({
      baseDir: await makeTempDir('w62-stage-sweep-'),
      ttlMs: 1000,
      sweepIntervalMs: 50,
    });
    mgrSweep.openPort(pOk.mainPort, { filename: 'ttl.bin' });
    pOk.sendToMain({ op: 'chunk', seq: 1, bytes: new Uint8Array([9, 8, 7]) });
    pOk.sendToMain({ op: 'finish' });
    await waitFor(() => pOk.isClosed(), 2000, 'pOk finish');
    const done = pOk.rendererMessages.find((m) => (m as { op?: string }).op === 'done') as { stageId: string };
    const meta = mgrSweep.getMeta(done.stageId)!;
    expect(meta).toBeDefined();
    meta.createdAtMs = Date.now() - 5000;

    await waitFor(() => mgrSweep.getMeta(done.stageId) === undefined, 2000, 'periodic sweep expired entry');
    mgrSweep.dispose();
    expect((mgrSweep as unknown as { sweepTimer: unknown }).sweepTimer).toBeNull();

    const pAfterDispose = createFakePortPair();
    mgrSweep.openPort(pAfterDispose.mainPort, { filename: 'after.bin' });
    expect(pAfterDispose.isClosed()).toBe(true);
  });
});

describe('Wave 62 P1 #3 & P2 #1: Updater orphan cleanup, Windows backup/rollback, and spawnFn consistency', () => {
  it('cleans up superseded stagedPath on track switch, aborts in-flight download, and cleans up on newer checkForUpdates', async () => {
    const dir = await makeTempDir('w62-updater-orphan-');
    const stagingDir = path.join(dir, 'staging');
    const zip1 = Buffer.from('PK-UPDATE-1.1.0');
    const zip2 = Buffer.from('PK-UPDATE-1.2.0');
    let activeVersion = '1.1.0';
    let abortObserved = false;
    let blockDownload = false;

    const manifestFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('.json') || url.includes('track=beta')) {
        const ver = activeVersion;
        const buf = ver === '1.1.0' ? zip1 : zip2;
        return new Response(
          JSON.stringify({
            version: ver,
            sha256: sha256Hex(buf),
            size: buf.length,
            zipUrl: `https://updates.rokbot.cosfoc.com/desktop/RokBot-${ver}.zip`,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (blockDownload) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            abortObserved = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      const buf = url.includes('1.1.0') ? zip1 : zip2;
      return new Response(new Uint8Array(buf), { status: 200 });
    };

    const host404 = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;
    const ctrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs.json'),
      userDataDir: dir,
      currentVersion: '1.0.0',
      platform: 'win32',
      hostBridge: host404,
      stagingDir,
      fetchImpl: manifestFetch,
      verifyWindowsSignature: false,
    });

    // 1. Stage 1.1.0, then checkForUpdates finds 1.2.0 -> 1.1.0 staged artifact is deleted
    await ctrl.checkForUpdates();
    const dl1 = await ctrl.downloadUpdate();
    expect(dl1.status).toBe('downloaded');
    expect(dl1.stagedPath).toBeTruthy();
    expect(fsSync.existsSync(dl1.stagedPath!)).toBe(true);

    activeVersion = '1.2.0';
    const checkNewer = await ctrl.checkForUpdates();
    expect(checkNewer.status).toBe('available');
    expect(checkNewer.latestVersion).toBe('1.2.0');
    expect(fsSync.existsSync(dl1.stagedPath!)).toBe(false);

    // 2. Stage 1.2.0, then switch track -> 1.2.0 staged artifact is deleted
    const dl2 = await ctrl.downloadUpdate();
    expect(dl2.stagedPath).toBeTruthy();
    expect(fsSync.existsSync(dl2.stagedPath!)).toBe(true);
    await ctrl.setPreferences({ track: 'beta' });
    expect(ctrl.getState().status).toBe('idle');
    expect(fsSync.existsSync(dl2.stagedPath!)).toBe(false);

    // 3. In-flight download is aborted when setPreferences changes track
    await ctrl.checkForUpdates();
    blockDownload = true;
    const pendingDl = ctrl.downloadUpdate();
    await waitFor(() => ctrl.getState().status === 'downloading', 2000, 'downloading state');
    await ctrl.setPreferences({ track: 'update' });
    const settled = await pendingDl;
    expect(abortObserved).toBe(true);
    expect(settled.track).toBe('update');
    expect(ctrl.getState().status).toBe('idle');
  });

  it('guards Windows ASAR backup with Err.Number = 0 and backs up / rolls back Windows ZIP updates while cleaning stagedZipPath', () => {
    const asarVbs = buildWindowsSilentAsarUpdateVbs({
      parentPid: 1234,
      stagedAsarPath: 'C:\\stage\\app.asar',
      installDir: 'C:\\Apps\\RokBot',
      version: '0.4.3',
    });
    const backupCheckIdx = asarVbs.indexOf('If Err.Number = 0 And fso.FileExists(backupPath) Then');
    const overwriteGateIdx = asarVbs.indexOf('If backupOk Then');
    const overwriteCopyIdx = asarVbs.indexOf('fso.CopyFile stagedPath, targetPath, True');
    expect(backupCheckIdx).toBeGreaterThan(-1);
    expect(overwriteGateIdx).toBeGreaterThan(backupCheckIdx);
    expect(overwriteCopyIdx).toBeGreaterThan(overwriteGateIdx);

    const zipVbs = buildWindowsSilentZipUpdateVbs({
      parentPid: 1234,
      stagedZipPath: 'C:\\stage\\update.zip',
      installDir: 'C:\\Apps\\RokBot',
      extractDir: 'C:\\stage\\extract-1',
      baselineZipPath: 'C:\\stage\\baseline.zip',
      version: '0.4.3',
    });
    expect(zipVbs).toContain('ROKBOT_BACKUP');
    expect(zipVbs).toContain('[System.IO.File]::Copy($dstExisting, $bakTarget, $true)');
    expect(zipVbs).toContain('if ($rc -ge 8) { if (Test-Path -LiteralPath $env:ROKBOT_BACKUP) { & robocopy $env:ROKBOT_BACKUP $env:ROKBOT_INSTALL');
    expect(zipVbs).toContain('if ($LASTEXITCODE -ge 8) { exit $LASTEXITCODE }');
    // Staged zip cleanup runs outside `If psExit = 0 Then` so failures don't orphan stagedZipPath
    const endIfIdx = zipVbs.indexOf('End If\r\nEnd If');
    const safeDelZipIdx = zipVbs.lastIndexOf('SafeDeleteFile zipPath');
    expect(endIfIdx).toBeGreaterThan(-1);
    expect(safeDelZipIdx).toBeGreaterThan(endIfIdx);

    const zipBat = buildWindowsZipUpdateScript({
      parentPid: 1234,
      stagedZipPath: 'C:\\stage\\update.zip',
      installDir: 'C:\\Apps\\RokBot',
      extractDir: 'C:\\stage\\extract-1',
      baselineZipPath: 'C:\\stage\\baseline.zip',
      version: '0.4.3',
    });
    expect(zipBat).toContain('set "BACKUP=C:\\stage\\extract-1.bak"');
    expect(zipBat).toContain('[System.IO.File]::Copy($dstExisting, $bakTarget, $true)');
    const failLabelIdx = zipBat.indexOf(':update_failed');
    expect(failLabelIdx).toBeGreaterThan(-1);
    const failSection = zipBat.slice(failLabelIdx);
    expect(failSection).toContain('robocopy "%BACKUP%" "%INSTALL%"');
    expect(failSection).toContain('del /F /Q "%STAGED%"');
  });

  it('uses injected spawnImpl across all non-PE branches of applyStagedDesktopUpdate', async () => {
    const dir = await makeTempDir('w62-spawn-fn-');
    const writableDir = path.join(dir, 'writable');
    await fs.mkdir(writableDir, { recursive: true });
    const stagingDir = path.join(dir, 'staging');
    const stagedFile = path.join(stagingDir, 'staged.bin');
    await fs.mkdir(stagingDir, { recursive: true });
    await fs.writeFile(stagedFile, 'payload');

    const unrefSpy = vi.fn();
    const spawnSpy = vi.fn(() => ({ unref: unrefSpy })) as unknown as typeof import('node:child_process').spawn;

    // 1. Windows non-PE (asar-full)
    await applyStagedDesktopUpdate({
      platform: 'win32',
      execPath: 'C:\\Apps\\RokBot\\RokBot.exe',
      stagedPath: stagedFile,
      updateKind: 'asar-full',
      version: '0.4.3',
      parentPid: 111,
      stagingDir,
      verifyWindowsSignature: false,
      spawnImpl: spawnSpy,
    });

    // 2. macOS (zip-full)
    const macAppExec = path.join(writableDir, 'RokBot.app', 'Contents', 'MacOS', 'RokBot');
    await fs.mkdir(path.dirname(macAppExec), { recursive: true });
    await applyStagedDesktopUpdate({
      platform: 'darwin',
      execPath: macAppExec,
      stagedPath: stagedFile,
      updateKind: 'zip-full',
      version: '0.4.3',
      parentPid: 111,
      stagingDir,
      expectedTeamId: 'ABCD123456',
      spawnImpl: spawnSpy,
    });

    // 3. Linux AppImage
    const appImageTarget = path.join(writableDir, 'RokBot.AppImage');
    await applyStagedDesktopUpdate({
      platform: 'linux',
      execPath: '/usr/bin/rokbot',
      stagedPath: stagedFile,
      updateKind: 'appimage-full',
      version: '0.4.3',
      parentPid: 111,
      stagingDir,
      appImagePath: appImageTarget,
      spawnImpl: spawnSpy,
    });

    // 4. Linux .deb
    await applyStagedDesktopUpdate({
      platform: 'linux',
      execPath: '/usr/bin/rokbot',
      stagedPath: stagedFile,
      updateKind: 'deb-full',
      version: '0.4.3',
      parentPid: 111,
      stagingDir,
      linuxDebElevation: 'sudo',
      spawnImpl: spawnSpy,
    });

    expect((spawnSpy as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(4);
    expect(unrefSpy).toHaveBeenCalledTimes(4);
  });
});

describe('Wave 62 P2 #2: Serialize CredentialStore.persist() writes', () => {
  it('serializes concurrent mutations without dropping accounts or overwriting newer state', async () => {
    const dir = await makeTempDir('w62-cred-serial-');
    const filePath = path.join(dir, 'accounts.json');
    const store = new CredentialStore({
      filePath,
      cipher: testCipher,
      allowUnencryptedFallback: true,
    });

    await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        store.upsertAccount({
          gatewayUrl: `https://host-${idx}.example`,
          deviceId: `dev-${idx}`,
          clientDeviceId: `cli-${idx}`,
          token: `tok-${idx}-${'x'.repeat(30)}`,
          label: `Host ${idx}`,
          makeActive: idx === 7,
        }),
      ),
    );

    const reloaded = new CredentialStore({
      filePath,
      cipher: testCipher,
      allowUnencryptedFallback: true,
    });
    const list = await reloaded.listAccounts();
    expect(list).toHaveLength(8);
    const active = await reloaded.getActiveAccount();
    expect(active?.deviceId).toBe('dev-7');
  });
});

describe('Wave 62 P2 #3: IPC_ARG_SCHEMAS coverage for remaining channels', () => {
  it('registers schemas and handleValidated for all 7 IPC channels', async () => {
    const requiredChannels = [
      IPC.WINDOW_SET_ALWAYS_ON_TOP,
      IPC.ATTACHMENT_STAGE_RELEASE,
      IPC.VOICE_RESET_VISION_SESSION,
      IPC.SPOTLIGHT_RESIZE,
      IPC.SPOTLIGHT_SET_IGNORE_MOUSE,
      IPC.SPOTLIGHT_OPEN_WITH_BOT,
      IPC.CUA_INDICATOR_SET_IGNORE_MOUSE,
    ] as const;

    for (const ch of requiredChannels) {
      expect(IPC_ARG_SCHEMAS[ch]).toBeDefined();
    }

    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const registrar = createSecureIpcRegistrar(
      {
        handle: (ch, fn) => handlers.set(ch, fn as (event: unknown, ...args: unknown[]) => unknown),
        on: vi.fn(),
      },
      () => ({ devUrl: null }),
    );
    for (const ch of requiredChannels) {
      registrar.handleValidated(ch, IPC_ARG_SCHEMAS[ch] as never, (_e, p) => p);
    }

    const trustedEvent = { senderFrame: { url: 'rokbot-app://app/index.html' } };

    // Valid payloads pass
    expect(handlers.get(IPC.WINDOW_SET_ALWAYS_ON_TOP)!(trustedEvent, true)).toBe(true);
    expect(handlers.get(IPC.ATTACHMENT_STAGE_RELEASE)!(trustedEvent, 'stg_12345678-abcd')).toBe('stg_12345678-abcd');
    expect(handlers.get(IPC.VOICE_RESET_VISION_SESSION)!(trustedEvent, 'call-1')).toBe('call-1');
    expect(handlers.get(IPC.SPOTLIGHT_RESIZE)!(trustedEvent, { width: 600, height: 300 })).toEqual({
      width: 600,
      height: 300,
    });
    expect(handlers.get(IPC.SPOTLIGHT_SET_IGNORE_MOUSE)!(trustedEvent, false)).toBe(false);
    expect(
      handlers.get(IPC.SPOTLIGHT_OPEN_WITH_BOT)!(trustedEvent, {
        agentId: 'bot-1',
        startPick: true,
        trigger: 'floating-button',
      }),
    ).toEqual({ agentId: 'bot-1', startPick: true, trigger: 'floating-button' });
    expect(handlers.get(IPC.CUA_INDICATOR_SET_IGNORE_MOUSE)!(trustedEvent, true)).toBe(true);

    // Invalid payloads reject
    expect(() => handlers.get(IPC.WINDOW_SET_ALWAYS_ON_TOP)!(trustedEvent, 'yes')).toThrow(/IPC validation failed/);
    expect(() => handlers.get(IPC.ATTACHMENT_STAGE_RELEASE)!(trustedEvent, '../bad')).toThrow(/IPC validation failed/);
    expect(() => handlers.get(IPC.VOICE_RESET_VISION_SESSION)!(trustedEvent, 123)).toThrow(/IPC validation failed/);
    expect(() => handlers.get(IPC.SPOTLIGHT_RESIZE)!(trustedEvent, { width: -5 })).toThrow(/IPC validation failed/);
    expect(() => handlers.get(IPC.SPOTLIGHT_SET_IGNORE_MOUSE)!(trustedEvent, 'true')).toThrow(/IPC validation failed/);
    expect(() =>
      handlers.get(IPC.SPOTLIGHT_OPEN_WITH_BOT)!(trustedEvent, { trigger: 'evil' }),
    ).toThrow(/IPC validation failed/);
    expect(() => handlers.get(IPC.CUA_INDICATOR_SET_IGNORE_MOUSE)!(trustedEvent, null)).toThrow(
      /IPC validation failed/,
    );

    const indexSrc = await fs.readFile(path.resolve(process.cwd(), 'src/main/index.ts'), 'utf8');
    for (const key of [
      'IPC.WINDOW_SET_ALWAYS_ON_TOP',
      'IPC.ATTACHMENT_STAGE_RELEASE',
      'IPC.VOICE_RESET_VISION_SESSION',
      'IPC.SPOTLIGHT_RESIZE',
      'IPC.SPOTLIGHT_SET_IGNORE_MOUSE',
      'IPC.SPOTLIGHT_OPEN_WITH_BOT',
      'IPC.CUA_INDICATOR_SET_IGNORE_MOUSE',
    ]) {
      expect(indexSrc).toContain(`IPC_ARG_SCHEMAS[${key}]`);
    }
  });
});

describe('Wave 62 P2 #4: ManagedSseStream 401 verification via confirmAuthInvalid & unified loopback check', () => {
  it('verifies SSE 401 via /connect/status before calling onAuthInvalid', async () => {
    const dir = await makeTempDir('w62-sse-401-');
    const store = new CredentialStore({
      filePath: path.join(dir, 'accounts.json'),
      cipher: testCipher,
      allowUnencryptedFallback: true,
    });
    await store.load();
    await store.upsertAccount({
      gatewayUrl: 'https://host.example',
      deviceId: 'd1',
      clientDeviceId: 'c1',
      token: 'T'.repeat(43),
      label: 'Host',
      makeActive: true,
    });

    // 1. Transient SSE 401 where /connect/status returns 200 -> does NOT call onAuthInvalid and recovers
    let sseAttempts = 0;
    let statusChecks = 0;
    let openedOnce = false;
    const onAuthInvalid = vi.fn();
    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'c1',
      onAuthInvalid,
      sleepFn: async () => undefined,
      onConnectionChange: (st) => {
        if (st.state === 'open') openedOnce = true;
      },
      fetchImpl: (async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/connect/status')) {
          statusChecks += 1;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.includes('/events')) {
          sseAttempts += 1;
          if (sseAttempts === 1) {
            return new Response('unauthorized', { status: 401 });
          }
          const stream = new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener('abort', () => {
                try {
                  controller.close();
                } catch {
                  // ignore
                }
              });
            },
          });
          return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });
    cleanups.push(() => bridge.stopAllStreams());

    bridge.ensureStream('events');
    await waitFor(() => openedOnce, 3000, 'SSE recovered after unconfirmed 401');
    expect(statusChecks).toBe(1);
    expect(onAuthInvalid).not.toHaveBeenCalled();
    bridge.stopAllStreams();

    // 2. Confirmed SSE 401 where /connect/status also returns 401 -> calls onAuthInvalid and stops
    const onAuthInvalidConfirmed = vi.fn();
    let closedAfterConfirm = false;
    const bridge2 = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'c1',
      onAuthInvalid: onAuthInvalidConfirmed,
      sleepFn: async () => undefined,
      onConnectionChange: (st) => {
        if (st.state === 'closed') closedAfterConfirm = true;
      },
      fetchImpl: (async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/connect/status') || url.includes('/events')) {
          return new Response('unauthorized', { status: 401 });
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });
    cleanups.push(() => bridge2.stopAllStreams());

    bridge2.ensureStream('events');
    await waitFor(() => closedAfterConfirm && onAuthInvalidConfirmed.mock.calls.length === 1, 3000, 'confirmed 401');
    expect(onAuthInvalidConfirmed).toHaveBeenCalledTimes(1);
  });

  it('recognizes full 127.0.0.0/8 and *.localhost in isLoopbackOrigin', () => {
    expect(isLoopbackOrigin('http://127.0.0.1:18990')).toBe(true);
    expect(isLoopbackOrigin('http://127.0.0.2:18990')).toBe(true);
    expect(isLoopbackOrigin('http://127.255.255.254:18990')).toBe(true);
    expect(isLoopbackOrigin('http://[::1]:18990')).toBe(true);
    expect(isLoopbackOrigin('http://[::ffff:127.0.0.1]:18990')).toBe(true);
    expect(isLoopbackOrigin('http://[::ffff:7f00:0001]:18990')).toBe(true);
    expect(isLoopbackOrigin('http://localhost:18990')).toBe(true);
    expect(isLoopbackOrigin('http://app.localhost:18990')).toBe(true);
    expect(isLoopbackOrigin('http://sub.app.localhost.:18990')).toBe(true);

    expect(isLoopbackOrigin('http://localhost.evil.com:18990')).toBe(false);
    expect(isLoopbackOrigin('http://192.168.1.10:18990')).toBe(false);
    expect(isLoopbackOrigin('https://host.example')).toBe(false);
  });
});

describe('Wave 62 P2 #5: Guard isSafeRemovalDir against cmd metacharacters', () => {
  it('rejects cmd metacharacters while permitting clean RokBot directories', () => {
    expect(isSafeRemovalDir('D:\\software\\rokbot')).toBe(true);
    expect(isSafeRemovalDir('C:\\Users\\Alice\\AppData\\Roaming\\RokBotDesktop')).toBe(true);

    for (const bad of [
      'D:\\software\\rokbot"&calc.exe',
      'D:\\software\\rokbot|echo',
      'D:\\software\\rokbot^&whoami',
      'D:\\software\\rokbot%TEMP%',
      'D:\\software\\rokbot>out.txt',
      'D:\\software\\rokbot<in.txt',
      'D:\\software\\rokbot!VAR!',
      'D:\\software\\rokbot\rcalc',
      'D:\\software\\rokbot\ncalc',
      'D:\\software\\rokbot"quote',
      '"D:\\software\\rokbot"',
    ]) {
      expect(isSafeRemovalDir(bad)).toBe(false);
    }
  });
});

describe('Wave 62 P2 #6: CSS.escape on aid in workbench-ui-html', () => {
  it('wraps aid and key in CSS.escape inside querySelectorAll/querySelector', () => {
    const html = buildWorkbenchUiHtml({ initialThreadId: 't1', defaultLang: 'en' });
    expect(html).toContain("document.querySelectorAll('[data-qinput^=\"' + CSS.escape(aid) + '::\"]')");
    expect(html).toContain("document.querySelector('[data-qinput=\"' + CSS.escape(key) + '\"]')");
  });
});
