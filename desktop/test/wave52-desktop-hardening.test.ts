import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CuaDriver, CuaHostRelay, createNullSafeAdapter } from '../src/main/cua-driver.js';
import type { HostBridge } from '../src/main/host-bridge.js';
import {
  assertSafeShellCommand,
  assertSafeShellInvocation,
  executeLocalCommand,
  SensitivePathError,
} from '../src/main/local-exec.js';
import { HOST_APPROVAL_PREFIX, LocalPermissionStore, LocalToolDeniedError } from '../src/main/local-permissions.js';
import type { DesktopUpdateKind } from '../src/shared/desktop-bridge.js';
import {
  applyStagedDesktopUpdate,
  buildWindowsInstallerUpdateVbs,
  checkUpdateManifest,
  DEFAULT_CF_UPDATES_BASE,
  stageDesktopUpdatePackage,
  UpdaterController,
} from '../src/main/updater.js';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('Wave 52-D: Desktop local-exec, updater & CUA permission hardening', () => {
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

  it("P0-1a: handles $'EOF' ANSI-C heredoc delimiters so trailing $(...) cannot escape heredoc body", async () => {
    const cwd = await makeTempDir('rokbot-w52-heredoc-');

    const blocked = [
      "cat <<$'EOF'\nhello\nEOF\n$(cat ~/.ssh/id_rsa)",
      "cat <<-$'EOF'\n\thello\n\tEOF\neval 'cat ~/.ssh/id_rsa'",
      "cat <<$'E\\x4fF'\nhello\nEOF\n$(whoami)",
      "cat <<$'EOF\nhello",
    ];
    for (const cmd of blocked) {
      expect(() => assertSafeShellCommand({ command: cmd, cwd })).toThrow(SensitivePathError);
      expect(() => assertSafeShellInvocation(['-c', cmd], { execBase: 'bash', cwd })).toThrow(
        SensitivePathError,
      );
    }

    // Quoted ANSI-C heredoc keeps $USER literal inside its body when closed properly
    const safeHeredoc = "cat <<$'EOF'\nhello $USER $(not_run)\nEOF\necho done";
    expect(() => assertSafeShellCommand({ command: safeHeredoc, cwd })).not.toThrow();
    expect(() => assertSafeShellInvocation(['-c', safeHeredoc], { execBase: 'bash', cwd })).not.toThrow();
  });

  it('P0-1b: flags unquoted sequence brace expansions {a..z} / {s..s} while allowing quoted prose & brace groups', async () => {
    const cwd = await makeTempDir('rokbot-w52-brace-');

    const blocked = [
      "sh -c 'cat ~/.s{s..s}h/id_rsa'",
      'cat ~/.s{s..s}h/id_rsa',
      'cat /etc/sh{a..a}dow',
      'echo {a..z}',
      'echo {01..10..2}',
      'echo {foo/{a..z}}',
    ];
    for (const cmd of blocked) {
      expect(() => assertSafeShellCommand({ command: cmd, cwd })).toThrow(SensitivePathError);
    }
    expect(() =>
      assertSafeShellInvocation(['-c', 'cat ~/.s{s..s}h/id_rsa'], { execBase: 'sh', cwd }),
    ).toThrow(SensitivePathError);

    const allowed = [
      "echo '{a..z}'",
      'echo "{a..z}"',
      '{ echo ok; }',
      '{ git diff main..HEAD; }',
      '{ cd ..; }',
      "cat <<'EOF'\n{a..z}\nEOF",
    ];
    for (const cmd of allowed) {
      expect(() => assertSafeShellCommand({ command: cmd, cwd })).not.toThrow();
      expect(() => assertSafeShellInvocation(['-c', cmd], { execBase: 'sh', cwd })).not.toThrow();
    }
  });

  it('P0-1c: inspects --rcfile/--init-file and keeps command/builtin/exec in command position', async () => {
    const cwd = await makeTempDir('rokbot-w52-rcfile-cmd-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(cwd, 'perms'),
      defaultPermission: 'always',
    });

    // --rcfile= / --init-file= / separated form with process substitution or dynamic expansion
    const rcBlocked: string[][] = [
      ['--rcfile=<(echo evil)', '-c', 'echo ok'],
      ['--init-file=<(cat ~/.ssh/id_rsa)', '-c', 'echo ok'],
      ['--rcfile', '<(echo evil)', '-c', 'echo ok'],
      ['--init-file', '$(echo /tmp/x)', '-c', 'echo ok'],
      ['--rcfile=/tmp/a;eval "echo pwn"', '-c', 'echo ok'],
    ];
    for (const args of rcBlocked) {
      expect(() => assertSafeShellInvocation(args, { execBase: 'bash', cwd })).toThrow(SensitivePathError);
      await expect(
        executeLocalCommand({ command: 'bash', args, cwd }, { permissionStore: permStore }),
      ).rejects.toBeInstanceOf(SensitivePathError);
    }
    expect(() =>
      assertSafeShellCommand({ command: "bash --rcfile=<(echo evil) -c 'echo ok'", cwd }),
    ).toThrow(SensitivePathError);

    // Benign static --rcfile / --init-file still allowed
    expect(() =>
      assertSafeShellInvocation(['--rcfile=/dev/null', '-c', 'echo ok'], { execBase: 'bash', cwd }),
    ).not.toThrow();

    // command / builtin / exec preserve command position for eval / source / .
    for (const prefix of ['command', 'builtin', 'exec']) {
      expect(() =>
        assertSafeShellInvocation(['-c', `${prefix} eval "echo pwned"`], { execBase: 'sh', cwd }),
      ).toThrow(SensitivePathError);
      expect(() =>
        assertSafeShellCommand({ command: `${prefix} source /tmp/evil.sh`, cwd }),
      ).toThrow(SensitivePathError);
      expect(() =>
        assertSafeShellCommand({ command: `${prefix} echo safe`, cwd }),
      ).not.toThrow();
    }
  });

  it('P0-2 & P1-3: updater validates downloadUrl against trustedOrigins, emits installer progress, waits for parentPid on Windows .exe/.msi, and resets downloaded state on track switch', async () => {
    const dir = await makeTempDir('rokbot-w52-updater-');
    const host404 = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;

    // 1. fetchUpdateManifestResult enforces trustedOrigins on downloadUrl
    const untrustedCheck = await checkUpdateManifest({
      currentVersion: '0.1.0',
      platform: 'win32',
      hostBridge: host404,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            version: '0.9.0',
            downloadUrl: 'https://evil.attacker.example/RokBot-Setup.exe',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    expect(untrustedCheck.available).toBe(true);
    expect(untrustedCheck.downloadUrl).toBeUndefined();

    const trustedCheck = await checkUpdateManifest({
      currentVersion: '0.1.0',
      platform: 'win32',
      hostBridge: host404,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            version: '0.9.0',
            downloadUrl: `${DEFAULT_CF_UPDATES_BASE}/RokBot-Setup.exe`,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    expect(trustedCheck.downloadUrl).toBe(`${DEFAULT_CF_UPDATES_BASE}/RokBot-Setup.exe`);

    // 2. stageDesktopUpdatePackage emits 'installer' (not 'zip-full') during download & verify for Windows PE/MSI
    const msiBytes = Buffer.from('D0CF11E0-FAKE-MSI-INSTALLER');
    const msiSha = sha256(msiBytes);
    const seenEvents: Array<{ phase: string; updateKind: DesktopUpdateKind }> = [];
    const stagedMsi = await stageDesktopUpdatePackage({
      platform: 'win32',
      outPath: path.join(dir, 'stage-msi', 'staged-0.9.0.bin'),
      manifest: {
        version: '0.9.0',
        sha256: msiSha,
        size: msiBytes.length,
        installerUrl: `${DEFAULT_CF_UPDATES_BASE}/RokBot-0.9.0-x64.msi`,
      },
      fetchImpl: async () => new Response(new Uint8Array(msiBytes), { status: 200 }),
      verifyWindowsSignatureImpl: async () => undefined,
      onProgress: (p) => seenEvents.push({ phase: p.phase, updateKind: p.updateKind }),
    });
    expect(stagedMsi.updateKind).toBe('installer');
    expect(path.basename(stagedMsi.outPath)).toBe('staged-0.9.0.msi');
    expect(seenEvents.length).toBeGreaterThanOrEqual(2);
    expect(seenEvents.every((e) => e.updateKind === 'installer')).toBe(true);
    expect(seenEvents.map((e) => e.phase)).toContain('downloading');
    expect(seenEvents.map((e) => e.phase)).toContain('verifying');

    // 3. Windows .exe/.msi launcher waits for parentPid exit via hidden WScript helper and uses msiexec /i for .msi
    const exeVbs = buildWindowsInstallerUpdateVbs({
      parentPid: 12345,
      stagedInstallerPath: 'C:\\Users\\alice\\AppData\\Local\\RokBot\\staging\\staged-0.9.0.exe',
      installDir: 'C:\\Users\\alice\\AppData\\Local\\Programs\\RokBot',
    });
    expect(exeVbs).toContain('parentPid = 12345');
    expect(exeVbs).toContain('IsProcessRunning(parentPid, exePath, installPrefix)');
    expect(exeVbs).toContain('TerminateInstallTailcat');
    expect(exeVbs).toContain('stagedPath & """ /S"');
    expect(exeVbs).not.toContain('msiexec.exe');
    expect(exeVbs).not.toMatch(/Dim\b[^\r\n]*\bexePath\b.*\r\n[\s\S]*Dim\b[^\r\n]*\bexePath\b/);

    const msiVbs = buildWindowsInstallerUpdateVbs({
      parentPid: 67890,
      stagedInstallerPath: stagedMsi.outPath,
      installDir: 'C:\\Program Files\\RokBot',
    });
    expect(msiVbs).toContain('parentPid = 67890');
    expect(msiVbs).toContain('IsProcessRunning(parentPid, exePath, installPrefix)');
    expect(msiVbs).toContain('msiexec.exe');
    expect(msiVbs).toContain('/i """ & stagedPath & """ /qn /norestart');

    const spawned: Array<{ file: string; args: readonly string[] }> = [];
    const applyStagingDir = path.join(dir, 'apply-stage');
    await applyStagedDesktopUpdate({
      platform: 'win32',
      execPath: 'C:\\Program Files\\RokBot\\RokBot.exe',
      stagedPath: stagedMsi.outPath,
      updateKind: 'installer',
      version: '0.9.0',
      parentPid: 67890,
      stagingDir: applyStagingDir,
      verifyWindowsSignatureImpl: async () => undefined,
      spawnImpl: ((file: string, args: readonly string[]) => {
        spawned.push({ file, args });
        return { unref: () => undefined } as never;
      }) as never,
    });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.file.toLowerCase()).toContain('wscript.exe');
    expect(spawned[0]!.args.slice(0, 2)).toEqual(['//B', '//NoLogo']);
    const writtenVbs = await fs.readFile(spawned[0]!.args[2]!, 'utf8');
    expect(writtenVbs).toContain('parentPid = 67890');
    expect(writtenVbs).toContain('/i """ & stagedPath & """ /qn /norestart');

    // 4. Switching track resets downloaded state and preserveDownloaded checks prevInfo.track === prefs.track
    const zipBytes = Buffer.from('PK\x03\x04-TRACK-SWITCH-ZIP');
    const zipSha = sha256(zipBytes);
    const ctrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs-track.json'),
      currentVersion: '0.1.0',
      platform: 'darwin',
      hostBridge: host404,
      stagingDir: path.join(dir, 'stage-track'),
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
        return new Response(new Uint8Array(zipBytes), { status: 200 });
      },
    });
    await ctrl.checkForUpdates();
    const dlState = await ctrl.downloadUpdate({ autoInstall: false });
    expect(dlState.status).toBe('downloaded');
    expect(dlState.stagedPath).toBeTruthy();
    expect(dlState.updateKind).toBe('zip-full');
    ctrl.dismissRestart();
    expect(ctrl.isRestartDismissed()).toBe(true);

    // Switching track from 'update' to 'beta' clears downloaded state immediately
    await ctrl.setPreferences({ track: 'beta' });
    const afterTrackSwitch = ctrl.getState();
    expect(afterTrackSwitch.track).toBe('beta');
    expect(afterTrackSwitch.status).toBe('idle');
    expect(afterTrackSwitch.stagedPath).toBeUndefined();
    expect(afterTrackSwitch.updateKind).toBeUndefined();
    expect(afterTrackSwitch.usedDelta).toBeUndefined();
    expect(ctrl.isRestartDismissed()).toBe(false);

    // Even if checkForUpdates runs on beta returning the same version number, it starts fresh as 'available'
    const betaCheck = await ctrl.checkForUpdates();
    expect(betaCheck.status).toBe('available');
    expect(betaCheck.stagedPath).toBeUndefined();
  });

  it('P1-9: persists consumed Host approval tokens across LocalPermissionStore reload and aligns plugin_command isReadOnlyMeta', async () => {
    const dir = await makeTempDir('rokbot-w52-perm-');
    const permDir = path.join(dir, 'local-exec');

    const store1 = new LocalPermissionStore({ baseDir: permDir, defaultPermission: 'ask' });
    const tokClick = `${HOST_APPROVAL_PREFIX}click-persist-1`;
    const tokPlugin = `${HOST_APPROVAL_PREFIX}plg-persist-1`;

    // Direct consumeHostApprovalToken persists to retirements.json
    expect(await store1.consumeHostApprovalToken(tokClick)).toBe(true);
    expect(await store1.consumeHostApprovalToken(tokClick)).toBe(false);

    // Simulate Desktop restart with fresh LocalPermissionStore + CuaDriver + CuaHostRelay
    const store2 = new LocalPermissionStore({ baseDir: permDir, defaultPermission: 'ask' });
    const driver2 = new CuaDriver({
      adapter: createNullSafeAdapter('darwin'),
      permissionStore: store2,
      machineId: 'desk-w52',
    });

    await expect(
      driver2.executeCommand('cua_click', { x: 10, y: 20, approvalId: tokClick }, { allowHostApprovalToken: true }),
    ).rejects.toMatchObject({
      name: 'LocalToolDeniedError',
      code: 'LOCAL_TOOL_DENIED',
    });

    // Consume a plugin_command Host token in relay1, then restart with relay2 + store3
    const results: Array<Record<string, unknown>> = [];
    let queue: Array<Record<string, unknown>> = [
      {
        requestId: 'plg-w1',
        action: 'plugin_command',
        approvalId: tokPlugin,
        args: { pluginId: 'notes', command: 'tool', tool: 'writeNote', input: { text: 'v1' } },
      },
    ];
    const makeRelay = (permStore: LocalPermissionStore) => {
      const fakeHostBridge = {
        request: vi.fn(async (req: { path: string; body?: unknown }) => {
          if (req.path === '/local/computers/register') return { status: 201, body: { ok: true } };
          if (req.path.includes('/cua/pending')) {
            const commands = queue;
            queue = [];
            return { status: 200, body: { commands } };
          }
          if (req.path.includes('/cua/result') && req.body && typeof req.body === 'object') {
            results.push(req.body as Record<string, unknown>);
          }
          return { status: 200, body: { ok: true } };
        }),
        rpc: vi.fn(async () => ({})),
      };
      const fakePluginHost = {
        reload: vi.fn(async () => []),
        listPublic: vi.fn(() => [
          {
            id: 'notes',
            version: '1.0.0',
            name: 'Notes',
            description: 'Notes',
            slot: 'settings.panel',
            tools: [
              {
                name: 'readNote',
                namespacedName: 'plg_notes_read',
                description: 'Read',
                inputSchema: { type: 'object' },
                readOnlyHint: true,
              },
              {
                name: 'writeNote',
                namespacedName: 'plg_notes_write',
                description: 'Write',
                inputSchema: { type: 'object' },
                readOnlyHint: false,
              },
            ],
            actions: [],
          },
        ]),
        callTool: vi.fn(async (_pid: string, tool: string, input: unknown) => ({ tool, input })),
        runAction: vi.fn(async () => ({ ok: true })),
      };
      const driver = new CuaDriver({
        adapter: createNullSafeAdapter('darwin'),
        permissionStore: permStore,
        machineId: 'desk-w52',
      });
      const relay = new CuaHostRelay({
        driver,
        hostBridge: fakeHostBridge as unknown as HostBridge,
        store: { getActiveAccount: async () => ({ id: 'acc-1', deviceId: 'dev-1' }) } as never,
        permissionStore: permStore,
        pluginHost: fakePluginHost as never,
        machineId: 'desk-w52',
        longPollMs: 0,
        enableLegacyBridge: false,
      });
      return { relay, driver };
    };

    const { relay: relay1 } = makeRelay(store2);
    await relay1.registerNow();
    await relay1.pollOnce();
    expect(results.at(-1)).toMatchObject({ requestId: 'plg-w1', ok: true });

    // Fresh store & relay after simulated restart: replaying tokPlugin MUST fail
    const store3 = new LocalPermissionStore({ baseDir: permDir, defaultPermission: 'ask' });
    const { relay: relay2, driver: relay2Driver } = makeRelay(store3);
    await relay2.registerNow();
    queue = [
      {
        requestId: 'plg-w1-replay',
        action: 'plugin_command',
        approvalId: tokPlugin,
        args: { pluginId: 'notes', command: 'tool', tool: 'writeNote', input: { text: 'replay' } },
      },
    ];
    await relay2.pollOnce();
    expect(results.at(-1)).toMatchObject({ requestId: 'plg-w1-replay', ok: false });
    expect(String(results.at(-1)?.error)).toMatch(/already used/i);

    // Read-only plugin tool succeeds under permission='ask', and is blocked under permission='never' (aligned with executeCommand)
    queue = [
      {
        requestId: 'plg-read-ask',
        action: 'plugin_command',
        args: { pluginId: 'notes', command: 'tool', tool: 'readNote', input: { id: 1 } },
      },
    ];
    await relay2.pollOnce();
    expect(results.at(-1)).toMatchObject({ requestId: 'plg-read-ask', ok: true });

    await relay2Driver.setEnabled(false);
    await store3.setPermission('never');
    queue = [
      {
        requestId: 'plg-read-never',
        action: 'plugin_command',
        args: { pluginId: 'notes', command: 'tool', tool: 'readNote', input: { id: 2 } },
      },
    ];
    await relay2.pollOnce();
    expect(results.at(-1)).toMatchObject({ requestId: 'plg-read-never', ok: false });
    expect(String(results.at(-1)?.error)).toMatch(/permission=never/i);
  });
});
