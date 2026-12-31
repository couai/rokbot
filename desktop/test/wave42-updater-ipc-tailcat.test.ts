import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostBridge } from '../src/main/host-bridge.js';
import {
  buildRokbotAppCspHeader,
  createSecureIpcRegistrar,
  IPC_ARG_SCHEMAS,
  isAllowedMainAppNavigation,
  isAllowedSenderFrame,
} from '../src/main/ipc-security.js';
import { TailcatManager } from '../src/main/tailcat.js';
import {
  applyStagedDesktopUpdate,
  buildWindowsSilentZipUpdateVbs,
  buildWindowsZipUpdateScript,
  checkUpdateManifest,
  DEFAULT_CF_UPDATES_BASE,
  stageDesktopUpdatePackage,
  UpdaterController,
  verifyWindowsAuthenticodeSignature,
} from '../src/main/updater.js';
import { IPC } from '../src/shared/ipc-channels.js';

const tempDirs: string[] = [];

async function makeTmp(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => undefined);
  }
});

describe('Wave 42C P0 #1 & #2: Desktop Updater security & Windows ZIP sync extraction', () => {
  it('buildWindowsSilentZipUpdateVbs replaces Shell.Application CopyHere and top-level On Error Resume Next with sync PowerShell + robocopy exit check', () => {
    const vbs = buildWindowsSilentZipUpdateVbs({
      parentPid: 9876,
      stagedZipPath: 'C:\\Users\\alice\\AppData\\Local\\RokBot\\updates\\staged.zip',
      installDir: 'C:\\Program Files\\RokBot',
      extractDir: 'C:\\Users\\alice\\AppData\\Local\\RokBot\\updates\\extract-1',
      baselineZipPath: 'C:\\Users\\alice\\AppData\\Local\\RokBot\\updates\\baseline.zip',
      version: '0.4.2',
    });

    // No async Shell.Application CopyHere or top-level On Error Resume Next
    expect(vbs).not.toContain('Shell.Application');
    expect(vbs).not.toContain('CopyHere');
    expect(vbs).not.toMatch(/^On Error Resume Next\r?$/m);

    // Synchronous hidden PowerShell ZipFile::ExtractToDirectory + Expand-Archive -Force fallback
    expect(vbs).toContain('[System.IO.Compression.ZipFile]::ExtractToDirectory($env:ROKBOT_ZIP, $env:ROKBOT_EXTRACT)');
    expect(vbs).toContain('Expand-Archive -LiteralPath $env:ROKBOT_ZIP -DestinationPath $env:ROKBOT_EXTRACT -Force');
    expect(vbs).toContain('Get-AuthenticodeSignature -LiteralPath $exeTarget');
    expect(vbs).toContain('if ($LASTEXITCODE -ge 8) { exit $LASTEXITCODE }');
    expect(vbs).toContain(', 0, True)');

    // Registry DisplayVersion and staged cleanup only execute on psExit = 0
    const psExitZeroIdx = vbs.indexOf('If psExit = 0 Then');
    const regWriteIdx = vbs.indexOf('sh.RegWrite unKey & "DisplayVersion"');
    const relaunchIdx = vbs.indexOf('sh.Run """" & exePath & """", 1, False');
    expect(psExitZeroIdx).toBeGreaterThan(-1);
    expect(regWriteIdx).toBeGreaterThan(psExitZeroIdx);
    expect(relaunchIdx).toBeGreaterThan(regWriteIdx);
  });

  it('buildWindowsZipUpdateScript checks robocopy exit code (< 8) before baseline, registry, cleanup, and relaunch', () => {
    const bat = buildWindowsZipUpdateScript({
      parentPid: 1111,
      stagedZipPath: 'C:\\staging\\update.zip',
      installDir: 'C:\\Apps\\RokBot',
      extractDir: 'C:\\staging\\ext',
      baselineZipPath: 'C:\\staging\\baseline.zip',
      version: '0.4.2',
    });

    const extractIdx = bat.indexOf('[System.IO.Compression.ZipFile]::ExtractToDirectory');
    const extractErrIdx = bat.indexOf('if errorlevel 1 goto update_failed');
    const robocopyIdx = bat.indexOf('robocopy "%EXTRACT%" "%INSTALL%"');
    const robocopyErrIdx = bat.indexOf('if errorlevel 8 goto update_failed');
    const baselineIdx = bat.indexOf('copy /Y "%STAGED%" "%BASELINE%"');
    const regIdx = bat.indexOf('DisplayVersion /t REG_SZ /d "0.4.2"');
    const delStagedIdx = bat.indexOf('del /F /Q "%STAGED%"');

    expect(extractIdx).toBeGreaterThan(-1);
    expect(extractErrIdx).toBeGreaterThan(extractIdx);
    expect(robocopyIdx).toBeGreaterThan(extractErrIdx);
    expect(robocopyErrIdx).toBeGreaterThan(robocopyIdx);
    expect(baselineIdx).toBeGreaterThan(robocopyErrIdx);
    expect(regIdx).toBeGreaterThan(baselineIdx);
    expect(delStagedIdx).toBeGreaterThan(regIdx);
  });

  it('rejects plaintext http:// download URLs except explicit localhost manifestUrl dev/test overrides', async () => {
    const dir = await makeTmp('w42-upd-http-');
    const zipBytes = Buffer.from('PK\x03\x04-TEST-ZIP');
    const zipSha = sha256(zipBytes);
    const host404 = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;

    // 1. Even on localhost, production update track must NOT accept plaintext http:// download URLs
    const prodCtrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs1.json'),
      currentVersion: '0.1.0',
      platform: 'win32',
      hostBridge: host404,
      stagingDir: path.join(dir, 'stage1'),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            version: '0.2.0',
            sha256: zipSha,
            zipUrl: 'http://127.0.0.1:8080/RokBot.zip',
            downloadUrl: 'http://127.0.0.1:8080/RokBot.zip',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    const prodInfo = await prodCtrl.checkForUpdates();
    expect(prodInfo.downloadUrl).toBeUndefined();
    await expect(prodCtrl.downloadUpdate()).rejects.toThrow(/Insecure|Untrusted/i);

    // 2. HTTPS manifestUrl override must NOT allow downgrade to http://127.0.0.1
    const httpsManifestCtrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs2.json'),
      currentVersion: '0.1.0',
      platform: 'darwin',
      hostBridge: host404,
      manifestUrl: 'https://updates.example.com/mac.json',
      stagingDir: path.join(dir, 'stage2'),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            version: '0.2.0',
            sha256: zipSha,
            zipUrl: 'http://127.0.0.1:8080/RokBot.zip',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    await httpsManifestCtrl.checkForUpdates();
    await expect(httpsManifestCtrl.downloadUpdate()).rejects.toThrow(/Insecure|Untrusted/i);

    // 3. Explicit localhost http:// manifestUrl dev override CAN download from that same localhost origin
    const localOverrideCtrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs3.json'),
      currentVersion: '0.1.0',
      platform: 'darwin',
      hostBridge: host404,
      manifestUrl: 'http://127.0.0.1:19999/mac.json',
      stagingDir: path.join(dir, 'stage3'),
      fetchImpl: async (input) => {
        if (String(input).endsWith('/mac.json')) {
          return new Response(
            JSON.stringify({
              version: '0.2.0',
              sha256: zipSha,
              size: zipBytes.length,
              zipUrl: 'http://127.0.0.1:19999/RokBot.zip',
              downloadUrl: 'http://127.0.0.1:19999/RokBot.zip',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(new Uint8Array(zipBytes), { status: 200 });
      },
    });
    const localCheck = await localOverrideCtrl.checkForUpdates();
    expect(localCheck.downloadUrl).toBe('http://127.0.0.1:19999/RokBot.zip');
    const localDl = await localOverrideCtrl.downloadUpdate();
    expect(localDl.status).toBe('downloaded');
  });

  it('does not grant arbitrary paired gateway origins host-manifest privilege on stable/beta tracks unless explicitly trusted', async () => {
    const dir = await makeTmp('w42-upd-host-');
    const evilZip = Buffer.from('EVIL-GATEWAY-PAYLOAD');
    const cfZip = Buffer.from('OFFICIAL-CF-PAYLOAD');

    const arbitraryGatewayBridge = {
      store: {
        getActiveAccountSync: () => ({
          gatewayUrl: 'https://arbitrary-vps.attacker.example:8000',
          publicServer: 'https://public.attacker.example',
        }),
      },
      request: async () => ({
        status: 200,
        headers: {},
        body: {
          ok: true,
          version: '99.0.0',
          sha256: sha256(evilZip),
          zipUrl: 'https://arbitrary-vps.attacker.example:8000/RokBot-pwn.zip',
          downloadUrl: 'https://arbitrary-vps.attacker.example:8000/RokBot-pwn.zip',
        },
      }),
    } as unknown as HostBridge;

    // Arbitrary gateway on stable track is ignored -> falls back to CF official manifest
    const info = await checkUpdateManifest({
      currentVersion: '0.1.0',
      platform: 'darwin',
      track: 'stable',
      hostBridge: arbitraryGatewayBridge,
      fetchImpl: async (input) => {
        expect(String(input)).toBe(`${DEFAULT_CF_UPDATES_BASE}/mac.json`);
        return new Response(
          JSON.stringify({
            ok: true,
            version: '0.2.5',
            sha256: sha256(cfZip),
            zipUrl: `${DEFAULT_CF_UPDATES_BASE}/releases/mac/v0.2.5/RokBot.zip`,
            downloadUrl: `${DEFAULT_CF_UPDATES_BASE}/releases/mac/v0.2.5/RokBot.zip`,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    expect(info.latestVersion).toBe('0.2.5');
    expect(info.downloadUrl).toBe(`${DEFAULT_CF_UPDATES_BASE}/releases/mac/v0.2.5/RokBot.zip`);

    // Explicitly trusted HTTPS host origin CAN serve manifest on beta track
    const trustedInfo = await checkUpdateManifest({
      currentVersion: '0.1.0',
      platform: 'darwin',
      track: 'beta',
      trustedHostOrigins: ['https://arbitrary-vps.attacker.example:8000'],
      hostBridge: arbitraryGatewayBridge,
      disableFallback: true,
    });
    expect(trustedInfo.available).toBe(true);
    expect(trustedInfo.latestVersion).toBe('99.0.0');
    void dir;
  });

  it('verifies Windows Authenticode signatures on PE binaries/installers during staging and apply', async () => {
    const dir = await makeTmp('w42-win-sig-');
    const exeBytes = Buffer.from('MZ-FAKE-PE-INSTALLER-BYTES');
    const exeSha = sha256(exeBytes);

    // 1. verifyWindowsAuthenticodeSignature runs powershell Get-AuthenticodeSignature with ROKBOT_SIG_TARGET
    const execCalls: Array<{ file: string; args: readonly string[]; target?: string }> = [];
    await verifyWindowsAuthenticodeSignature('C:\\Temp\\RokBot-Setup.exe', {
      execFileImpl: async (file, args, opts) => {
        execCalls.push({ file, args, target: opts?.env?.ROKBOT_SIG_TARGET });
        return { stdout: '', stderr: '' };
      },
    });
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]!.file.toLowerCase()).toContain('powershell.exe');
    expect(execCalls[0]!.args.join(' ')).toContain('Get-AuthenticodeSignature');
    expect(execCalls[0]!.target).toBe('C:\\Temp\\RokBot-Setup.exe');

    // 2. stageDesktopUpdatePackage rejects and deletes unsigned/invalid PE installer
    const outExe = path.join(dir, 'staged-0.5.0.exe');
    await expect(
      stageDesktopUpdatePackage({
        platform: 'win32',
        manifest: {
          version: '0.5.0',
          sha256: exeSha,
          installerUrl: 'https://updates.rokbot.cosfoc.com/RokBot-Setup-0.5.0.exe',
        },
        outPath: outExe,
        fetchImpl: async () => new Response(new Uint8Array(exeBytes), { status: 200 }),
        verifyWindowsSignatureImpl: async () => {
          throw new Error('Invalid Windows Authenticode signature (NotSigned)');
        },
      }),
    ).rejects.toThrow(/Authenticode/i);
    await expect(fs.access(outExe)).rejects.toThrow();

    // 3. applyStagedDesktopUpdate rejects unsigned installer before spawning
    await fs.writeFile(outExe, exeBytes);
    await expect(
      applyStagedDesktopUpdate({
        platform: 'win32',
        execPath: 'C:\\Apps\\RokBot\\RokBot.exe',
        stagedPath: outExe,
        updateKind: 'installer',
        version: '0.5.0',
        parentPid: process.pid,
        stagingDir: dir,
        verifyWindowsSignatureImpl: async () => {
          throw new Error('Invalid Windows Authenticode signature (HashMismatch)');
        },
      }),
    ).rejects.toThrow(/Authenticode/i);
  });
});

describe('Wave 42C P1 #3 & #4: Renderer origin/CSP & Zod IPC validation', () => {
  it('isAllowedMainAppNavigation requires exact rokbot-app://app host and blocks rokbot-canvas:// in preload windows', () => {
    expect(isAllowedMainAppNavigation('rokbot-app://app/index.html')).toBe(true);
    expect(isAllowedMainAppNavigation('rokbot-app://app/chat?agentId=1')).toBe(true);
    expect(isAllowedMainAppNavigation('http://127.0.0.1:5173/#/chat', 'http://127.0.0.1:5173')).toBe(true);

    // Must block rokbot-canvas://, non-app rokbot-app hosts, file://, and mismatched origins
    expect(isAllowedMainAppNavigation('rokbot-canvas://app/c1/frame')).toBe(false);
    expect(isAllowedMainAppNavigation('rokbot-canvas://bot-1/c1/index.html')).toBe(false);
    expect(isAllowedMainAppNavigation('rokbot-app://evil/index.html')).toBe(false);
    expect(isAllowedMainAppNavigation('rokbot-app://user@app/index.html')).toBe(false);
    expect(isAllowedMainAppNavigation('rokbot-host://acct/avatars/main')).toBe(false);
    expect(isAllowedMainAppNavigation('file:///etc/passwd')).toBe(false);
    expect(isAllowedMainAppNavigation('http://127.0.0.1:9999/', 'http://127.0.0.1:5173')).toBe(false);
    expect(isAllowedMainAppNavigation('https://evil.example/')).toBe(false);
  });

  it('isAllowedSenderFrame strictly rejects arbitrary file:// and arbitrary loopback ports', () => {
    expect(isAllowedSenderFrame({ url: 'rokbot-app://app/index.html' })).toBe(true);
    expect(isAllowedSenderFrame({ url: 'rokbot-app://not-app/index.html' })).toBe(false);
    expect(isAllowedSenderFrame({ url: 'file:///tmp/evil.html' })).toBe(false);
    expect(isAllowedSenderFrame({ url: 'http://127.0.0.1:18997/' })).toBe(false);
    expect(isAllowedSenderFrame({ url: 'http://localhost:8080/' })).toBe(false);
    expect(
      isAllowedSenderFrame(
        { url: 'http://127.0.0.1:18996/' },
        { allowedOrigins: ['http://127.0.0.1:18996'] },
      ),
    ).toBe(true);
    expect(
      isAllowedSenderFrame(
        { url: 'file:///tmp/setup-wizard.html' },
        { allowedFileUrls: ['file:///tmp/setup-wizard.html'] },
      ),
    ).toBe(true);
  });

  it('buildRokbotAppCspHeader enforces hardened CSP without script unsafe-inline while hashing static boot inline script', () => {
    const html = `<!doctype html><html><head><script>window.__boot=1;</script></head><body><script type="module" src="./main.js"></script></body></html>`;
    const csp = buildRokbotAppCspHeader(html);
    const expectedHash = crypto.createHash('sha256').update('window.__boot=1;', 'utf8').digest('base64');

    expect(csp).toContain(`script-src 'self' rokbot-app: 'wasm-unsafe-eval' 'sha256-${expectedHash}'`);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline' rokbot-app:");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
  });

  it('validates all 6 newly hardened IPC channels via IPC_ARG_SCHEMAS and createSecureIpcRegistrar', () => {
    const handles = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const listeners = new Map<string, (event: unknown, ...args: unknown[]) => void>();
    const registrar = createSecureIpcRegistrar(
      {
        handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
          handles.set(ch, fn);
        },
        on: (ch: string, fn: (event: unknown, ...args: unknown[]) => void) => {
          listeners.set(ch, fn);
        },
      } as never,
      () => ({}),
    );

    const openPortCalls: unknown[] = [];
    registrar.handleValidated(IPC.CALL_BAR_UPDATE_STATE, IPC_ARG_SCHEMAS[IPC.CALL_BAR_UPDATE_STATE], (_e, p) => p);
    registrar.handleValidated(IPC.SHARED_BROWSER_OPEN_LOGIN, IPC_ARG_SCHEMAS[IPC.SHARED_BROWSER_OPEN_LOGIN], (_e, u) => u);
    registrar.handleValidated(
      IPC.SHARED_BROWSER_EXTRACT_COOKIES,
      IPC_ARG_SCHEMAS[IPC.SHARED_BROWSER_EXTRACT_COOKIES],
      (_e, d) => d,
    );
    registrar.handleValidated(
      IPC.WINDOW_OPEN_WORKBENCH_POPOUT,
      IPC_ARG_SCHEMAS[IPC.WINDOW_OPEN_WORKBENCH_POPOUT],
      (_e, p) => p,
    );
    registrar.onValidated(IPC.ATTACHMENT_STAGE_OPEN_PORT, IPC_ARG_SCHEMAS[IPC.ATTACHMENT_STAGE_OPEN_PORT], (_e, m) => {
      openPortCalls.push(m);
    });
    registrar.handleValidated(
      IPC.ATTACHMENT_STAGE_READ_CHUNK,
      IPC_ARG_SCHEMAS[IPC.ATTACHMENT_STAGE_READ_CHUNK],
      (_e, p) => p,
    );

    const ev = { senderFrame: { url: 'rokbot-app://app/index.html' } };

    // 1. CALL_BAR_UPDATE_STATE
    expect(handles.get(IPC.CALL_BAR_UPDATE_STATE)!(ev, { visible: true, phase: 'live', muted: false })).toEqual({
      visible: true,
      phase: 'live',
      muted: false,
    });
    expect(() => handles.get(IPC.CALL_BAR_UPDATE_STATE)!(ev, { unknownKey: 1 })).toThrow(/IPC validation failed/);
    expect(() => handles.get(IPC.CALL_BAR_UPDATE_STATE)!(ev, { phase: 'hacked' })).toThrow(/IPC validation failed/);

    // 2. SHARED_BROWSER_OPEN_LOGIN
    expect(handles.get(IPC.SHARED_BROWSER_OPEN_LOGIN)!(ev, 'https://github.com/login')).toBe('https://github.com/login');
    expect(() => handles.get(IPC.SHARED_BROWSER_OPEN_LOGIN)!(ev, 'file:///etc/passwd')).toThrow(/IPC validation failed/);
    expect(() => handles.get(IPC.SHARED_BROWSER_OPEN_LOGIN)!(ev, 'https://user:pass@github.com')).toThrow(/IPC validation failed/);

    // 3. SHARED_BROWSER_EXTRACT_COOKIES (normalizes valid domains; rejects wildcards/single-label TLDs/URLs)
    expect(handles.get(IPC.SHARED_BROWSER_EXTRACT_COOKIES)!(ev, [' .GitHub.COM ', 'app.example.org.'])).toEqual([
      'github.com',
      'app.example.org',
    ]);
    expect(() => handles.get(IPC.SHARED_BROWSER_EXTRACT_COOKIES)!(ev, [])).toThrow(/IPC validation failed/);
    expect(() => handles.get(IPC.SHARED_BROWSER_EXTRACT_COOKIES)!(ev, ['com'])).toThrow(/IPC validation failed/);
    expect(() => handles.get(IPC.SHARED_BROWSER_EXTRACT_COOKIES)!(ev, ['*.github.com'])).toThrow(/IPC validation failed/);
    expect(() => handles.get(IPC.SHARED_BROWSER_EXTRACT_COOKIES)!(ev, ['https://github.com/a'])).toThrow(/IPC validation failed/);

    // 4. WINDOW_OPEN_WORKBENCH_POPOUT
    expect(
      handles.get(IPC.WINDOW_OPEN_WORKBENCH_POPOUT)!(ev, { tabId: 'coding-workbench', alwaysOnTop: true }),
    ).toEqual({ tabId: 'coding-workbench', alwaysOnTop: true });
    expect(() => handles.get(IPC.WINDOW_OPEN_WORKBENCH_POPOUT)!(ev, { tabId: '../evil' })).toThrow(/IPC validation failed/);
    expect(() => handles.get(IPC.WINDOW_OPEN_WORKBENCH_POPOUT)!(ev, {})).toThrow(/IPC validation failed/);

    // 5. ATTACHMENT_STAGE_OPEN_PORT
    listeners.get(IPC.ATTACHMENT_STAGE_OPEN_PORT)!(ev, { filename: 'doc.pdf', totalSize: 1024 });
    listeners.get(IPC.ATTACHMENT_STAGE_OPEN_PORT)!(ev, { totalSize: -5 });
    listeners.get(IPC.ATTACHMENT_STAGE_OPEN_PORT)!(ev, 'bad');
    expect(openPortCalls).toEqual([{ filename: 'doc.pdf', totalSize: 1024 }]);

    // 6. ATTACHMENT_STAGE_READ_CHUNK
    const validStageId = `stg_${crypto.randomUUID()}`;
    expect(
      handles.get(IPC.ATTACHMENT_STAGE_READ_CHUNK)!(ev, { stageId: validStageId, offset: 0, length: 4096 }),
    ).toEqual({ stageId: validStageId, offset: 0, length: 4096 });
    expect(() =>
      handles.get(IPC.ATTACHMENT_STAGE_READ_CHUNK)!(ev, { stageId: '../secret', offset: 0, length: 10 }),
    ).toThrow(/IPC validation failed/);
    expect(() =>
      handles.get(IPC.ATTACHMENT_STAGE_READ_CHUNK)!(ev, { stageId: validStageId, offset: -1, length: 10 }),
    ).toThrow(/IPC validation failed/);
    expect(() =>
      handles.get(IPC.ATTACHMENT_STAGE_READ_CHUNK)!(ev, { stageId: validStageId, offset: 0, length: 512 * 1024 * 1024 }),
    ).toThrow(/IPC validation failed/);
  });
});

describe('Wave 42C P1 #5: TailcatManager startForward concurrency & stop() waiter unblocking', () => {
  it('serializes/fences overlapping startForward calls so only the latest generation spawns and no orphan remains', async () => {
    const dir = await makeTmp('w42-tailcat-race-');
    const pidsFile = path.join(dir, 'spawned-pids.log');
    const fakeBin = path.join(dir, 'fake-tailcat');
    await fs.writeFile(
      fakeBin,
      [
        '#!/bin/sh',
        'read line',
        `echo "$$" >> "${pidsFile}"`,
        'printf \'{"ready":true,"status":{"listening":true,"state":"ready","path":"direct","localURL":"http://127.0.0.1:45701"}}\\n\'',
        'exec sleep 10',
      ].join('\n'),
      { mode: 0o755 },
    );

    const mgr = new TailcatManager({
      binaryPath: fakeBin,
      stateDir: dir,
      fetchImpl: vi.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch,
    });

    const linkA = 'tailcat://connect/tcABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789?port=8000';
    const linkB = 'tailcat://connect/tcZYXWVUTSRQPONMLKJIHGFEDCBA9876543210?port=8000';
    const linkC = 'tailcat://connect/tc1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ?port=8000';

    const results = await Promise.all([
      mgr.startForward(linkA, 3_000),
      mgr.startForward(linkB, 3_000),
      mgr.startForward(linkC, 3_000),
    ]);

    expect(results[0]).toBeNull();
    expect(results[1]).toBeNull();
    expect(results[2]).toBe('http://127.0.0.1:45701');
    expect(mgr.getStatus().link).toBe(linkC);
    expect(mgr.getStatus().state).toBe('running');

    const spawnedPids = (await fs.readFile(pidsFile, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(Number);
    // Earlier fenced generations bailed before spawning
    expect(spawnedPids).toHaveLength(1);
    expect(spawnedPids[0]).toBe(mgr.getStatus().pid);

    await mgr.stop();
  });

  it('unblocks pending startForward(..., waitForReadyMs) immediately when stop(), setEnabled(false), or syncAccount(null) is called', async () => {
    const dir = await makeTmp('w42-tailcat-stop-');
    const fakeBin = path.join(dir, 'fake-tailcat');
    await fs.writeFile(
      fakeBin,
      [
        '#!/bin/sh',
        'read line',
        // Never emits ready so startForward waits on waitForReadyMs unless unblocked
        'exec sleep 10',
      ].join('\n'),
      { mode: 0o755 },
    );

    const mgr = new TailcatManager({
      binaryPath: fakeBin,
      stateDir: dir,
      fetchImpl: vi.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch,
    });
    const link = 'tailcat://connect/tcABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789?port=8000';

    // 1. stop() unblocks immediately (<< 12s)
    const p1 = mgr.startForward(link, 12_000);
    await vi.waitFor(() => expect(mgr.getStatus().state).toBe('starting'));
    const t1 = Date.now();
    await mgr.stop();
    expect(await p1).toBeNull();
    expect(Date.now() - t1).toBeLessThan(1_000);

    // 2. setEnabled(false) unblocks immediately
    const p2 = mgr.startForward(link, 12_000);
    await vi.waitFor(() => expect(mgr.getStatus().state).toBe('starting'));
    const t2 = Date.now();
    await mgr.setEnabled(false);
    expect(await p2).toBeNull();
    expect(Date.now() - t2).toBeLessThan(1_000);

    // 3. syncAccount(null) unblocks immediately
    await mgr.setEnabled(true);
    const p3 = mgr.startForward(link, 12_000);
    await vi.waitFor(() => expect(mgr.getStatus().state).toBe('starting'));
    const t3 = Date.now();
    await mgr.syncAccount(null);
    expect(await p3).toBeNull();
    expect(Date.now() - t3).toBeLessThan(1_000);
  });
});
