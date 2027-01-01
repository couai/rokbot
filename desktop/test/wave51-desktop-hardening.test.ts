import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopAgyEmbeddedProxy } from '../src/main/agy-remote.js';
import { parseCommandString, probeAcpEngines } from '../src/main/coding-workbench/acp-client.js';
import { CodingWorkbenchService } from '../src/main/coding-workbench/index.js';
import { EmbeddedWorkbenchHttpServer } from '../src/main/coding-workbench/remote-server.js';
import { CuaDriver, CuaHostRelay, createNullSafeAdapter } from '../src/main/cua-driver.js';
import type { HostBridge } from '../src/main/host-bridge.js';
import {
  assertSafeShellCommand,
  assertSafeShellInvocation,
  SensitivePathError,
  splitEnvSplitString,
} from '../src/main/local-exec.js';
import { HOST_APPROVAL_PREFIX, LocalPermissionStore } from '../src/main/local-permissions.js';
import {
  LOCAL_PROXY_BOOTSTRAP_PARAM,
  LocalProxyBootstrapNonceStore,
  StableLoopbackProxy,
  tryConsumeLocalProxyBootstrap,
} from '../src/main/stable-loopback-proxy.js';
import {
  DEFAULT_CF_UPDATES_BASE,
  stageDesktopUpdatePackage,
  UpdaterController,
} from '../src/main/updater.js';

function rawHttpRequest(opts: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('Wave 51-D: Desktop security & reliability hardening', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
    }
  });

  it('P0-1: hasDynamicShellConstructs does not hang on redirections, unmatched } / ,, or $1 / cmd quotes', async () => {
    const cwd = await makeTempDir('rokbot-w51-p01-');

    const nonHangingAllowed = [
      '< /etc/hosts; cat foo',
      '> /tmp/out; echo hi',
      '} echo hi',
      ', echo hi',
      'echo hi $1',
      '< /etc/hosts; echo ok > /tmp/out',
    ];
    for (const cmd of nonHangingAllowed) {
      expect(() => assertSafeShellCommand({ command: cmd, cwd })).not.toThrow();
      expect(() => assertSafeShellInvocation(['-c', cmd], { execBase: 'sh', cwd })).not.toThrow();
    }

    expect(() =>
      assertSafeShellInvocation(['/c', "'echo hi"], { execBase: 'cmd.exe', cwd }),
    ).not.toThrow();

    // Still catches sensitive / dynamic constructs following redirections or unmatched delimiters
    expect(() =>
      assertSafeShellCommand({ command: '< /etc/hosts; cat ~/.ssh/id_rsa', cwd }),
    ).toThrow(SensitivePathError);
    expect(() =>
      assertSafeShellCommand({ command: '} ; eval "echo hi"', cwd }),
    ).toThrow(SensitivePathError);
  });

  it('P0-2: strips POSIX backslash-newline line continuations outside single quotes', async () => {
    const cwd = await makeTempDir('rokbot-w51-p02-');

    expect(splitEnvSplitString('ev\\\nal "echo hi"')).toEqual(['eval', 'echo hi']);
    expect(splitEnvSplitString('"ev\\\nal" \'echo hi\'')).toEqual(['eval', 'echo hi']);
    expect(splitEnvSplitString('"ca\\\nt ~/.s\\\nsh/id_r\\\nsa"')).toEqual(['cat ~/.ssh/id_rsa']);
    expect(splitEnvSplitString("echo 'keep\\\nnewline'")).toEqual(['echo', 'keep\\\nnewline']);
    expect(splitEnvSplitString('ev\\\r\nal "echo hi"')).toEqual(['eval', 'echo hi']);

    const blockedCommands = [
      "ev\\\nal 'echo hi'",
      'ev\\\r\nal "echo hi"',
      'sh -c "ev\\\nal \'echo hi\'"',
      'cat ~/.s\\\nsh/id_r\\\nsa',
      'ca\\\nt "~/.s\\\nsh/id_r\\\nsa"',
      'sh -c "ca\\\nt ~/.s\\\nsh/id_r\\\nsa"',
      "# comment with don't\nev\\\nal 'echo hi'",
    ];
    for (const cmd of blockedCommands) {
      expect(() => assertSafeShellCommand({ command: cmd, cwd })).toThrow(SensitivePathError);
    }

    expect(() =>
      assertSafeShellInvocation(['-c', "ev\\\nal 'echo hi'"], { execBase: 'sh', cwd }),
    ).toThrow(SensitivePathError);
    expect(() =>
      assertSafeShellInvocation(['-c', 'ca\\\nt ~/.s\\\nsh/id_r\\\nsa'], { execBase: 'sh', cwd }),
    ).toThrow(SensitivePathError);

    // Single-quoted literal backslash-newline in benign echo does not trigger eval
    expect(() =>
      assertSafeShellCommand({ command: "echo 'ev\\\nal is not run here'", cwd }),
    ).not.toThrow();
  });

  it('P1-5: handles nested braces, +o/-O flags, time/coproc/noglob/nocorrect, heredoc quote isolation, and unclosed quotes', async () => {
    const cwd = await makeTempDir('rokbot-w51-p15-');

    // Nested brace expansion cannot clear outer comma tracking
    expect(() =>
      assertSafeShellCommand({ command: 'cat /Users/x/.{ssh,{x}}/id_rsa', cwd }),
    ).toThrow(SensitivePathError);
    expect(() =>
      assertSafeShellCommand({ command: 'echo {a,{b}}', cwd }),
    ).toThrow(SensitivePathError);
    // Brace command group without comma remains allowed
    expect(() =>
      assertSafeShellCommand({ command: '{ echo ok; }', cwd }),
    ).not.toThrow();

    // +o <arg>, -O <arg>, +O <arg> in extractShellScriptBodyForScan
    expect(() =>
      assertSafeShellInvocation(['+o', 'errexit', '-c', "eval 'echo hi'"], { execBase: 'sh', cwd }),
    ).toThrow(SensitivePathError);
    expect(() =>
      assertSafeShellInvocation(['-O', 'extglob', '-c', "eval 'echo hi'"], { execBase: 'bash', cwd }),
    ).toThrow(SensitivePathError);
    expect(() =>
      assertSafeShellInvocation(['+O', 'extglob', '-c', "eval 'echo hi'"], { execBase: 'bash', cwd }),
    ).toThrow(SensitivePathError);
    expect(() =>
      assertSafeShellInvocation(['+o', 'errexit', '-c', 'echo safe'], { execBase: 'sh', cwd }),
    ).not.toThrow();

    // time, coproc, noglob, nocorrect keep command position
    for (const kw of ['time', 'coproc', 'noglob', 'nocorrect']) {
      expect(() =>
        assertSafeShellCommand({ command: `${kw} eval 'echo hi'`, cwd }),
      ).toThrow(SensitivePathError);
      expect(() =>
        assertSafeShellCommand({ command: `${kw} echo safe`, cwd }),
      ).not.toThrow();
    }

    // Heredoc body quotes must not desync subsequent lines or stripPosixLineContinuations
    expect(() =>
      assertSafeShellCommand({
        command: "cat << 'EOF'\n'\nEOF\neval 'echo hi'",
        cwd,
      }),
    ).toThrow(SensitivePathError);
    expect(() =>
      assertSafeShellCommand({
        command: "cat << 'EOF'\n'\nEOF\nev\\\nal 'echo hi'",
        cwd,
      }),
    ).toThrow(SensitivePathError);
    expect(() =>
      assertSafeShellCommand({
        command: "cat << EOF\n'$(whoami)'\nEOF",
        cwd,
      }),
    ).toThrow(SensitivePathError);
    expect(() =>
      assertSafeShellCommand({
        command: "cat << 'EOF'\n'hello $USER'\nEOF",
        cwd,
      }),
    ).not.toThrow();

    // Fail closed if quote !== null at EOF
    expect(() =>
      assertSafeShellInvocation(['-c', "echo 'unterminated"], { execBase: 'sh', cwd }),
    ).toThrow(SensitivePathError);
  });

  it('P0-3 & P1-6: updater trusts GitHub CDN origins on default update track, preserves strict manifestUrl override, and rewrites Windows fallback PE stage path to .exe', async () => {
    const dir = await makeTempDir('rokbot-w51-updater-');
    const host404 = { request: async () => ({ status: 404, headers: {}, body: {} }) } as unknown as HostBridge;

    // 1. Default update track trusts GitHub release asset origins
    const macZip = Buffer.from('PK\x03\x04-GH-RELEASE-MAC-ZIP');
    const macSha = sha256(macZip);
    const ghUrl = 'https://objects.githubusercontent.com/github-production-release-asset/RokBot-0.5.0-mac.zip';

    const updateCtrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs-gh.json'),
      currentVersion: '0.1.0',
      platform: 'darwin',
      hostBridge: host404,
      stagingDir: path.join(dir, 'stage-gh'),
      fetchImpl: async (input) => {
        const u = String(input);
        if (u === `${DEFAULT_CF_UPDATES_BASE}/mac.json`) {
          return new Response(
            JSON.stringify({
              version: '0.5.0',
              sha256: macSha,
              size: macZip.length,
              zipUrl: ghUrl,
              downloadUrl: ghUrl,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (u === ghUrl) {
          return new Response(new Uint8Array(macZip), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    const ghInfo = await updateCtrl.checkForUpdates();
    expect(ghInfo.available).toBe(true);
    expect(ghInfo.downloadUrl).toBe(ghUrl);
    const ghDl = await updateCtrl.downloadUpdate();
    expect(ghDl.status).toBe('downloaded');
    expect((await fs.readFile(ghDl.stagedPath!)).equals(macZip)).toBe(true);

    // 2. Explicit manifestUrl override restricts trustedOrigins strictly to urlObj.origin
    const overrideCtrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs-override.json'),
      currentVersion: '0.1.0',
      platform: 'darwin',
      hostBridge: host404,
      manifestUrl: 'https://updates.example.com/mac.json',
      stagingDir: path.join(dir, 'stage-override'),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            version: '0.5.0',
            sha256: macSha,
            size: macZip.length,
            zipUrl: ghUrl,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    await overrideCtrl.checkForUpdates();
    await expect(overrideCtrl.downloadUpdate()).rejects.toThrow(/Untrusted update download origin/i);

    // 3. Windows fallback to .exe installer rewrites .bin stage path to .exe
    const exeBytes = Buffer.from('MZ-WINDOWS-SETUP-EXE');
    const exeSha = sha256(exeBytes);
    const verifiedPaths: string[] = [];
    const exeOut = await stageDesktopUpdatePackage({
      platform: 'win32',
      currentElectronVersion: '45.6.0',
      outPath: path.join(dir, 'stage-exe', 'staged-0.5.0.bin'),
      manifest: {
        version: '0.5.0',
        sha256: exeSha,
        size: exeBytes.length,
        installerUrl: 'https://github.com/rokbot/rokbot/releases/download/v0.5.0/RokBot-Setup-0.5.0.exe',
        asar: {
          electronVersion: '46.0.0',
          sha256: sha256(Buffer.from('unused-asar')),
          gzUrl: 'https://github.com/rokbot/rokbot/releases/download/v0.5.0/app.asar.gz',
        },
      },
      fetchImpl: async () => new Response(new Uint8Array(exeBytes), { status: 200 }),
      verifyWindowsSignatureImpl: async (p) => {
        verifiedPaths.push(p);
      },
    });
    expect(exeOut.updateKind).toBe('installer');
    expect(path.basename(exeOut.outPath)).toBe('staged-0.5.0.exe');
    expect(verifiedPaths).toEqual([exeOut.outPath]);
    expect((await fs.readFile(exeOut.outPath)).equals(exeBytes)).toBe(true);
    await expect(fs.access(path.join(dir, 'stage-exe', 'staged-0.5.0.bin'))).rejects.toThrow();

    // Also test via UpdaterController when asar candidate triggers .bin initial outPath
    const winCtrl = new UpdaterController({
      prefsFilePath: path.join(dir, 'prefs-win.json'),
      currentVersion: '0.1.0',
      platform: 'win32',
      currentElectronVersion: '45.6.0',
      hostBridge: host404,
      stagingDir: path.join(dir, 'stage-win-ctrl'),
      verifyWindowsSignatureImpl: async () => undefined,
      fetchImpl: async (input) => {
        if (String(input) === `${DEFAULT_CF_UPDATES_BASE}/win.json`) {
          return new Response(
            JSON.stringify({
              version: '0.5.0',
              sha256: exeSha,
              size: exeBytes.length,
              exeUrl: 'https://release-assets.githubusercontent.com/RokBot-Setup-0.5.0.exe',
              asar: {
                electronVersion: '46.0.0',
                sha256: sha256(Buffer.from('unused-asar')),
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(new Uint8Array(exeBytes), { status: 200 });
      },
    });
    await winCtrl.checkForUpdates();
    const winDl = await winCtrl.downloadUpdate();
    expect(winDl.status).toBe('downloaded');
    expect(winDl.stagedPath?.endsWith('.exe')).toBe(true);
  });

  it('P1-7: coding-workbench validateCustomAcpCommand and acp-client parseCommandString share splitEnvSplitString', async () => {
    const dataDir = await makeTempDir('rokbot-w51-acp-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(dataDir, 'perms'),
      defaultPermission: 'always',
    });
    const svc = new CodingWorkbenchService(dataDir, () => {}, { permissionStore: permStore });
    cleanups.push(() => svc.dispose());

    const escapedCmd = '/opt/my\\ acp/gemini --flag="a\\"b" --experimental-acp';
    if (process.platform !== 'win32') {
      expect(parseCommandString(escapedCmd)).toEqual({
        command: '/opt/my acp/gemini',
        args: ['--flag=a"b', '--experimental-acp'],
      });
    }
    expect(parseCommandString(escapedCmd)).toEqual({
      command: splitEnvSplitString(escapedCmd)[0]!,
      args: splitEnvSplitString(escapedCmd).slice(1),
    });

    const probed = await probeAcpEngines({ customAcpCommand: escapedCmd, env: {} });
    expect(probed.acp.available).toBe(true);
    expect(probed.acp.executable).toBe(splitEnvSplitString(escapedCmd)[0]);
    expect(probed.acp.defaultArgs).toEqual(splitEnvSplitString(escapedCmd).slice(1));

    const engines = await svc.setCustomCliPaths({ acpCommand: escapedCmd });
    const acpEngine = engines.find((e) => e.id === 'acp');
    expect(acpEngine).toMatchObject({
      id: 'acp',
      available: true,
      executable: splitEnvSplitString(escapedCmd)[0],
    });
    expect(svc.getCustomCliPaths().acpCommand).toBe(escapedCmd);
    await expect(svc.setCustomCliPaths({ acpCommand: 'p\\ython3 -c "print(1)"' })).rejects.toBeInstanceOf(
      SensitivePathError,
    );
  });

  it('P1-8: tryConsumeLocalProxyBootstrap rejects persistent authToken when nonceStore is active', async () => {
    const dataDir = await makeTempDir('rokbot-w51-proxy-');

    // Unit check: with nonceStore, persistent expectedToken is rejected; without nonceStore, it is accepted
    const store = new LocalProxyBootstrapNonceStore();
    const fakeRes = {
      writeHead: vi.fn(),
      end: vi.fn(),
    } as unknown as http.ServerResponse;
    expect(
      tryConsumeLocalProxyBootstrap(
        { method: 'GET', url: `/?${LOCAL_PROXY_BOOTSTRAP_PARAM}=persistent-secret` } as http.IncomingMessage,
        fakeRes,
        'persistent-secret',
        store,
      ),
    ).toBe(false);
    expect(
      tryConsumeLocalProxyBootstrap(
        { method: 'GET', url: `/?${LOCAL_PROXY_BOOTSTRAP_PARAM}=persistent-secret` } as http.IncomingMessage,
        fakeRes,
        'persistent-secret',
      ),
    ).toBe(true);

    // Live proxy check across StableLoopbackProxy, DesktopAgyEmbeddedProxy, and EmbeddedWorkbenchHttpServer
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    cleanups.push(() => new Promise<void>((r) => upstream.close(() => r())));
    const upPort = (upstream.address() as { port: number }).port;

    const stableProxy = new StableLoopbackProxy({
      preferredPort: 0,
      resolveUpstream: async () => `http://127.0.0.1:${upPort}`,
    });
    await stableProxy.start();
    cleanups.push(() => stableProxy.stop());
    expect(
      (
        await rawHttpRequest({
          port: stableProxy.port,
          path: `/plugins/agy-remote/?${LOCAL_PROXY_BOOTSTRAP_PARAM}=${encodeURIComponent(stableProxy.authToken)}`,
        })
      ).status,
    ).toBe(401);

    const agyProxy = new DesktopAgyEmbeddedProxy({ port: 0, daemonDir: dataDir });
    await agyProxy.start();
    cleanups.push(() => agyProxy.stop());
    expect(
      (
        await rawHttpRequest({
          port: agyProxy.port,
          path: `/?${LOCAL_PROXY_BOOTSTRAP_PARAM}=${encodeURIComponent(agyProxy.authToken)}`,
        })
      ).status,
    ).toBe(401);

    const permStore = new LocalPermissionStore({ baseDir: path.join(dataDir, 'perms'), defaultPermission: 'always' });
    const wbSvc = new CodingWorkbenchService(dataDir, () => {}, { permissionStore: permStore });
    const wbSrv = new EmbeddedWorkbenchHttpServer({ service: wbSvc, port: 0 });
    await wbSrv.start();
    cleanups.push(async () => {
      await wbSrv.stop();
      wbSvc.dispose();
    });
    expect(
      (
        await rawHttpRequest({
          port: wbSrv.port,
          path: `/?${LOCAL_PROXY_BOOTSTRAP_PARAM}=${encodeURIComponent(wbSrv.authToken)}`,
        })
      ).status,
    ).toBe(401);
  });

  it('P1-9: CuaHostRelay blocks polled plugin_command during emergencyStop and enforces permissionStore approvals', async () => {
    const dir = await makeTempDir('rokbot-w51-cua-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(dir, 'perms'),
      defaultPermission: 'ask',
    });

    const results: Array<Record<string, unknown>> = [];
    let pendingQueue: Array<Record<string, unknown>> = [];

    const fakeHostBridge = {
      request: vi.fn(async (req: { method: string; path: string; body?: unknown }) => {
        if (req.path === '/local/computers/register') {
          return { status: 201, body: { ok: true } };
        }
        if (req.path.includes('/cua/pending')) {
          const cmds = pendingQueue;
          pendingQueue = [];
          return { status: 200, body: { commands: cmds } };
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
          id: 'local-notes',
          version: '1.0.0',
          name: 'Local Notes',
          description: 'Notes',
          slot: 'settings.panel',
          tools: [
            {
              name: 'readNote',
              namespacedName: 'plg_local_notes_readnote',
              description: 'Read note',
              inputSchema: { type: 'object' },
              readOnlyHint: true,
            },
            {
              name: 'writeNote',
              namespacedName: 'plg_local_notes_writenote',
              description: 'Write note',
              inputSchema: { type: 'object' },
              readOnlyHint: false,
            },
          ],
          actions: [{ id: 'reset', label: 'Reset' }],
        },
      ]),
      callTool: vi.fn(async (_pid: string, tool: string, input: unknown) => ({ tool, input })),
      runAction: vi.fn(async (_pid: string, actionId: string, payload: unknown) => ({ actionId, payload })),
    };

    const driver = new CuaDriver({
      adapter: createNullSafeAdapter('darwin'),
      permissionStore: permStore,
      machineId: 'desk-w51',
    });

    const relay = new CuaHostRelay({
      driver,
      hostBridge: fakeHostBridge as unknown as HostBridge,
      store: { getActiveAccount: async () => ({ id: 'acc-1', deviceId: 'dev-1' }) } as never,
      permissionStore: permStore,
      pluginHost: fakePluginHost as never,
      machineId: 'desk-w51',
      longPollMs: 0,
      enableLegacyBridge: false,
    });

    await relay.registerNow();

    // 1. Read-only plugin tool succeeds under permission='ask'
    pendingQueue = [
      {
        requestId: 'plg-read-1',
        action: 'plugin_command',
        args: { pluginId: 'local-notes', command: 'tool', tool: 'readNote', input: { id: 1 } },
      },
    ];
    await relay.pollOnce();
    expect(fakePluginHost.callTool).toHaveBeenCalledTimes(1);
    expect(results.at(-1)).toMatchObject({ requestId: 'plg-read-1', ok: true, action: 'plugin_command' });

    // 2. Mutating plugin tool and action are rejected under permission='ask' without approval
    pendingQueue = [
      {
        requestId: 'plg-write-noapr',
        action: 'plugin_command',
        args: { pluginId: 'local-notes', command: 'tool', tool: 'writeNote', input: { text: 'x' } },
      },
      {
        requestId: 'plg-act-noapr',
        action: 'plugin_command',
        args: { pluginId: 'local-notes', command: 'action', actionId: 'reset', payload: {} },
      },
    ];
    await relay.pollOnce();
    expect(fakePluginHost.callTool).toHaveBeenCalledTimes(1);
    expect(fakePluginHost.runAction).toHaveBeenCalledTimes(0);
    expect(results.find((r) => r.requestId === 'plg-write-noapr')).toMatchObject({
      ok: false,
      action: 'plugin_command',
    });
    expect(String(results.find((r) => r.requestId === 'plg-write-noapr')?.error)).toMatch(/Approval required/i);
    expect(results.find((r) => r.requestId === 'plg-act-noapr')).toMatchObject({
      ok: false,
      action: 'plugin_command',
    });

    // 3. One-shot Host approval token allows mutating plugin tool once, then rejects replay
    const hostTok = `${HOST_APPROVAL_PREFIX}plg-1`;
    pendingQueue = [
      {
        requestId: 'plg-write-apr',
        action: 'plugin_command',
        approvalId: hostTok,
        args: { pluginId: 'local-notes', command: 'tool', tool: 'writeNote', input: { text: 'ok' } },
      },
      {
        requestId: 'plg-write-replay',
        action: 'plugin_command',
        approvalId: hostTok,
        args: { pluginId: 'local-notes', command: 'tool', tool: 'writeNote', input: { text: 'replay' } },
      },
    ];
    await relay.pollOnce();
    expect(fakePluginHost.callTool).toHaveBeenCalledTimes(2);
    expect(results.find((r) => r.requestId === 'plg-write-apr')).toMatchObject({ ok: true });
    expect(results.find((r) => r.requestId === 'plg-write-replay')).toMatchObject({ ok: false });
    expect(String(results.find((r) => r.requestId === 'plg-write-replay')?.error)).toMatch(/already used/i);

    // 4. Emergency stop blocks even read-only and approved plugin_command
    await permStore.setPermission('always');
    await driver.emergencyStop('test-stop');
    pendingQueue = [
      {
        requestId: 'plg-stop-read',
        action: 'plugin_command',
        args: { pluginId: 'local-notes', command: 'tool', tool: 'readNote', input: { id: 2 } },
      },
      {
        requestId: 'plg-stop-act',
        action: 'plugin_command',
        args: { pluginId: 'local-notes', command: 'action', actionId: 'reset', payload: {} },
      },
    ];
    await relay.pollOnce();
    expect(fakePluginHost.callTool).toHaveBeenCalledTimes(2);
    expect(fakePluginHost.runAction).toHaveBeenCalledTimes(0);
    expect(results.find((r) => r.requestId === 'plg-stop-read')).toMatchObject({ ok: false });
    expect(String(results.find((r) => r.requestId === 'plg-stop-read')?.error)).toMatch(/emergency stop/i);
    expect(results.find((r) => r.requestId === 'plg-stop-act')).toMatchObject({ ok: false });

    // 5. After resetting emergency stop, permission='never' still blocks polled plugin_command when CUA is disabled
    await driver.resetEmergencyStop();
    await driver.setEnabled(false);
    await permStore.setPermission('never');
    pendingQueue = [
      {
        requestId: 'plg-never',
        action: 'plugin_command',
        args: { pluginId: 'local-notes', command: 'tool', tool: 'readNote', input: { id: 3 } },
      },
    ];
    await relay.pollOnce();
    expect(fakePluginHost.callTool).toHaveBeenCalledTimes(2);
    expect(results.find((r) => r.requestId === 'plg-never')).toMatchObject({ ok: false });
    expect(String(results.find((r) => r.requestId === 'plg-never')?.error)).toMatch(/permission=never/i);
  });
});
