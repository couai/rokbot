import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodingWorkbenchService } from '../src/main/coding-workbench/index.js';
import { EmbeddedWorkbenchHttpServer } from '../src/main/coding-workbench/remote-server.js';
import { runOneShotCommand } from '../src/main/coding-workbench/workspace.js';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { createElectronPlatformAdapter } from '../src/main/cua-driver.js';
import { HostBridge, MAX_SSE_BUFFER_BYTES } from '../src/main/host-bridge.js';
import {
  assertSafeShellCommand,
  assertSafeShellInvocation,
  executeLocalCommand,
  SensitivePathError,
} from '../src/main/local-exec.js';
import { LocalPermissionStore, LocalToolDeniedError } from '../src/main/local-permissions.js';

function encodePsUtf16Le(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('waitUntil timed out');
}

describe('Wave 46 Desktop, Workbench, CUA & HostBridge Security', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
    }
  });

  it('1a. win32 focusWindow passes needle via ROKBOT_FOCUS_NEEDLE env var and WildcardPattern::Escape without interpolation', async () => {
    const execCalls: Array<{
      file: string;
      args: string[];
      timeoutMs?: number;
      extraEnv?: NodeJS.ProcessEnv;
    }> = [];

    const adapter = createElectronPlatformAdapter({
      platform: 'win32',
      screen: {
        getAllDisplays: () => [{ id: 1, label: 'Main', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }],
        getPrimaryDisplay: () => ({ id: 1 }),
      },
      clipboard: { readText: () => '', writeText: () => undefined },
      shell: { openExternal: async () => undefined },
      execFileRunner: async (file, args, timeoutMs, extraEnv) => {
        execCalls.push({ file, args, timeoutMs, extraEnv });
        return { stdout: 'OK', stderr: '' };
      },
    });

    const maliciousTitle = 'Notepad"; calc.exe; $(whoami) *[test]?';
    const focused = await adapter.focusWindow({ title: maliciousTitle });
    expect(focused).toBe(true);
    expect(execCalls).toHaveLength(1);

    const call = execCalls[0]!;
    expect(call.file).toBe('powershell');
    expect(call.args[0]).toBe('-NoProfile');
    expect(call.args[1]).toBe('-EncodedCommand');
    expect(call.extraEnv?.ROKBOT_FOCUS_NEEDLE).toBe(maliciousTitle);

    const decodedPs = Buffer.from(call.args[2]!, 'base64').toString('utf16le');
    expect(decodedPs).toContain('[Management.Automation.WildcardPattern]::Escape($env:ROKBOT_FOCUS_NEEDLE)');
    expect(decodedPs).not.toContain('calc.exe');
    expect(decodedPs).not.toContain('$(whoami)');
    expect(decodedPs).not.toContain('"*');
  });

  it('1b. captureScreen OS fallback uses a private 0o700 mkdtemp directory and cleans it up in finally', async () => {
    const observedDirs: string[] = [];
    const seenModes: number[] = [];

    const adapter = createElectronPlatformAdapter({
      platform: 'linux',
      screen: {
        getAllDisplays: () => [{ id: 1, label: 'Main', bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 1 }],
        getPrimaryDisplay: () => ({ id: 1 }),
      },
      clipboard: { readText: () => '', writeText: () => undefined },
      shell: { openExternal: async () => undefined },
      execFileRunner: async (file, args) => {
        expect(file).toBe('grim');
        const outPath = args[0]!;
        const dir = path.dirname(outPath);
        observedDirs.push(dir);
        expect(path.basename(dir)).toMatch(/^rokbot-cua-/);
        expect(path.basename(outPath)).toBe('shot.png');
        const st = await fs.stat(dir);
        seenModes.push(st.mode & 0o777);
        await fs.writeFile(outPath, Buffer.from('PNGDATA'));
        return { stdout: '', stderr: '' };
      },
    });

    const shot = await adapter.captureScreen({ format: 'png', quality: 80 });
    expect(Buffer.from(shot.base64, 'base64').toString('utf8')).toBe('PNGDATA');
    expect(observedDirs).toHaveLength(1);
    if (process.platform !== 'win32') {
      expect(seenModes[0]).toBe(0o700);
    }
    expect(fsSync.existsSync(observedDirs[0]!)).toBe(false);

    // Also verify cleanup when capture command fails
    const failDirs: string[] = [];
    const failAdapter = createElectronPlatformAdapter({
      platform: 'linux',
      screen: {
        getAllDisplays: () => [{ id: 1, label: 'Main', bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 1 }],
        getPrimaryDisplay: () => ({ id: 1 }),
      },
      clipboard: { readText: () => '', writeText: () => undefined },
      shell: { openExternal: async () => undefined },
      execFileRunner: async (_file, args) => {
        failDirs.push(path.dirname(args[0]!));
        throw new Error('capture failed');
      },
    });

    await expect(failAdapter.captureScreen({ format: 'jpeg', quality: 75 })).rejects.toThrow('capture failed');
    expect(failDirs.length).toBeGreaterThanOrEqual(1);
    for (const d of failDirs) {
      expect(fsSync.existsSync(d)).toBe(false);
    }
  });

  it('2a. CodingWorkbenchService.runCommand enforces LocalPermissionStore across never/ask/approved/grant and HTTP POST', async () => {
    const dataDir = await makeTempDir('rokbot-wb-perm-data-');
    const projDir = await makeTempDir('rokbot-wb-perm-proj-');
    const permDir = path.join(dataDir, 'local-exec');
    const permStore = new LocalPermissionStore({ baseDir: permDir, defaultPermission: 'never' });

    const service = new CodingWorkbenchService(dataDir, () => {}, {
      permissionStore: permStore,
      userDataDir: dataDir,
    });
    const srv = new EmbeddedWorkbenchHttpServer({ service, port: 0 });

    try {
      const proj = await service.addProject(projDir);
      const thread = await service.createThread({ projectId: proj.id, title: 'Perm Gate' });
      const baseUrl = await srv.start();
      const authHeaders = {
        'Content-Type': 'application/json',
        'x-rokbot-local-token': srv.authToken,
      };

      // 'never' blocks both service and HTTP endpoint
      await expect(service.runCommand(thread.id, 'echo blocked')).rejects.toBeInstanceOf(LocalToolDeniedError);
      const neverRes = await fetch(`${baseUrl}/api/threads/${encodeURIComponent(thread.id)}/command`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ command: 'echo blocked' }),
      });
      expect(neverRes.status).toBe(403);
      const neverJson = (await neverRes.json()) as { code?: string };
      expect(neverJson.code).toBe('LOCAL_TOOL_DENIED');

      // 'ask' requires approval unless granted/approved
      await permStore.setPermission('ask');
      await expect(service.runCommand(thread.id, 'echo needs-approval')).rejects.toMatchObject({
        name: 'LocalToolDeniedError',
        code: 'LOCAL_TOOL_APPROVAL_REQUIRED',
      });
      const askRes = await fetch(`${baseUrl}/api/threads/${encodeURIComponent(thread.id)}/command`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ command: 'echo needs-approval' }),
      });
      expect(askRes.status).toBe(403);

      // One-shot approvalId works once and cannot be replayed
      const approval = await permStore.recordApproval({
        id: 'wb-apr-1',
        tool: 'workbench.runCommand',
        target: 'echo approved-once',
      });
      const okRes = await fetch(`${baseUrl}/api/threads/${encodeURIComponent(thread.id)}/command`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ command: 'echo approved-once', approvalId: approval.id }),
      });
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as { ok: boolean; stdout: string; exitCode: number };
      expect(okJson.ok).toBe(true);
      expect(okJson.stdout.trim()).toBe('approved-once');
      expect(okJson.exitCode).toBe(0);

      await expect(
        service.runCommand(thread.id, 'echo approved-once', { approvalId: approval.id }),
      ).rejects.toBeInstanceOf(LocalToolDeniedError);

      // Standing grant allows repeated legitimate executions
      await permStore.recordStandingGrant({ tool: 'workbench.runCommand' });
      const granted = await service.runCommand(thread.id, 'echo standing-ok');
      expect(granted.exitCode).toBe(0);
      expect(granted.stdout.trim()).toBe('standing-ok');
    } finally {
      await srv.stop();
      service.dispose();
    }
  });

  it('2b. CodingWorkbenchService.runCommand blocks sensitive paths and unsafe shell expansions even under always', async () => {
    const dataDir = await makeTempDir('rokbot-wb-sens-data-');
    const projDir = await makeTempDir('rokbot-wb-sens-proj-');
    await fs.writeFile(path.join(dataDir, 'accounts.json'), '{"secret":true}', 'utf8');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(dataDir, 'local-exec'),
      defaultPermission: 'always',
    });

    const service = new CodingWorkbenchService(dataDir, () => {}, {
      permissionStore: permStore,
      userDataDir: dataDir,
    });
    const srv = new EmbeddedWorkbenchHttpServer({ service, port: 0 });

    try {
      const proj = await service.addProject(projDir);
      const thread = await service.createThread({ projectId: proj.id, title: 'Sensitive Guard' });
      const baseUrl = await srv.start();

      await expect(service.runCommand(thread.id, 'cat ~/.ssh/id_rsa')).rejects.toBeInstanceOf(SensitivePathError);
      await expect(
        service.runCommand(thread.id, 'cat ~/Library/Keychains/login.keychain-db'),
      ).rejects.toBeInstanceOf(SensitivePathError);
      await expect(
        service.runCommand(thread.id, `cat "${path.join(dataDir, 'accounts.json')}"`),
      ).rejects.toBeInstanceOf(SensitivePathError);
      await expect(service.runCommand(thread.id, 'echo $(whoami)')).rejects.toBeInstanceOf(SensitivePathError);

      const httpSens = await fetch(`${baseUrl}/api/threads/${encodeURIComponent(thread.id)}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-rokbot-local-token': srv.authToken },
        body: JSON.stringify({ command: 'cat ~/.ssh/id_rsa' }),
      });
      expect(httpSens.status).toBe(403);
      const httpJson = (await httpSens.json()) as { code?: string };
      expect(httpJson.code).toBe('SENSITIVE_PATH_BLOCKED');
    } finally {
      await srv.stop();
      service.dispose();
    }
  });

  it('2c. runOneShotCommand kills full process group and escalates to SIGKILL on timeout/abort', async () => {
    if (process.platform === 'win32') return;

    const workDir = await makeTempDir('rokbot-wb-procgroup-');
    const pidFile = path.join(workDir, 'child.pid');
    const helperJs = path.join(workDir, 'spawn-grandchild.mjs');
    await fs.writeFile(
      helperJs,
      `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`,
      'utf8',
    );

    const res = await runOneShotCommand(workDir, `${JSON.stringify(process.execPath)} ${JSON.stringify(helperJs)}`, 250);
    expect(res.exitCode).not.toBe(0);
    const childPid = Number.parseInt(await fs.readFile(pidFile, 'utf8'), 10);
    expect(childPid).toBeGreaterThan(0);
    await waitUntil(() => !isPidAlive(childPid), 3000);
    expect(isPidAlive(childPid)).toBe(false);

    // AbortSignal also terminates process tree
    const pidFile2 = path.join(workDir, 'child2.pid');
    const helperJs2 = path.join(workDir, 'spawn-grandchild2.mjs');
    await fs.writeFile(
      helperJs2,
      `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(pidFile2)}, String(child.pid));
setInterval(() => {}, 1000);
`,
      'utf8',
    );
    const ac = new AbortController();
    const cmdPromise = runOneShotCommand(
      workDir,
      `${JSON.stringify(process.execPath)} ${JSON.stringify(helperJs2)}`,
      15_000,
      ac.signal,
    );
    await waitUntil(() => fsSync.existsSync(pidFile2), 3000);
    const childPid2 = Number.parseInt(await fs.readFile(pidFile2, 'utf8'), 10);
    ac.abort();
    const abortedRes = await cmdPromise;
    expect(abortedRes.exitCode).not.toBe(0);
    await waitUntil(() => !isPidAlive(childPid2), 3000);
    expect(isPidAlive(childPid2)).toBe(false);
  });

  it('3. local-exec decodes PowerShell -e/-ec/-en/-enc/-EncodedCommand, rejects malformed base64 & sensitive decoded payloads', async () => {
    const cwd = await makeTempDir('rokbot-ps-cwd-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(cwd, 'perms'),
      defaultPermission: 'always',
    });

    // Malformed base64 / odd byte length / missing payload
    expect(() => assertSafeShellInvocation(['-EncodedCommand', 'not-valid-b64!'], { execBase: 'powershell', cwd })).toThrow(
      SensitivePathError,
    );
    expect(() =>
      assertSafeShellInvocation(['-enc', Buffer.from('abc', 'utf8').toString('base64')], { execBase: 'pwsh', cwd }),
    ).toThrow(SensitivePathError);
    expect(() => assertSafeShellInvocation(['-ec'], { execBase: 'powershell.exe', cwd })).toThrow(SensitivePathError);
    expect(() =>
      assertSafeShellInvocation(['-e', encodePsUtf16Le('echo ok\0evil')], { execBase: 'powershell', cwd }),
    ).toThrow(SensitivePathError);

    // Obfuscated sensitive paths across -e, -ec, -en, -enc, -EncodedCommand
    const flagVariants = ['-e', '-ec', '-en', '-enc', '-EncodedCommand'];
    const badPayloads = [
      'Get-Content ~/.ssh/id_rsa',
      'Get-Content $HOME/.aws/credentials',
      "type ('~/.s' + 'sh/id_rsa')",
      'Get-Content ~/.s`sh/id_rsa',
      '[System.IO.File]::ReadAllText("$env:USERPROFILE/Library/Keychains/login.keychain-db")',
    ];
    for (const flag of flagVariants) {
      for (const script of badPayloads) {
        const b64 = encodePsUtf16Le(script);
        expect(() =>
          assertSafeShellInvocation(['-NoProfile', flag, b64], { execBase: 'powershell', cwd }),
        ).toThrow(SensitivePathError);
        await expect(
          executeLocalCommand(
            { command: 'pwsh.exe', args: ['-NoProfile', flag, b64], cwd },
            { permissionStore: permStore },
          ),
        ).rejects.toBeInstanceOf(SensitivePathError);
      }
    }

    // Nested PowerShell -enc inside sh -c or assertSafeShellCommand is also caught
    const nestedB64 = encodePsUtf16Le('Get-Content ~/.ssh/id_rsa');
    expect(() => assertSafeShellCommand({ command: `powershell -enc ${nestedB64}`, cwd })).toThrow(SensitivePathError);
    await expect(
      executeLocalCommand(
        { command: 'sh', args: ['-c', `powershell -e ${nestedB64}`], cwd },
        { permissionStore: permStore },
      ),
    ).rejects.toBeInstanceOf(SensitivePathError);

    // Benign PowerShell encoded command and POSIX `sh -ec` remain allowed
    const benignB64 = encodePsUtf16Le('Write-Output hello-safe');
    expect(() =>
      assertSafeShellInvocation(['-NoProfile', '-EncodedCommand', benignB64], { execBase: 'powershell', cwd }),
    ).not.toThrow();
    expect(() => assertSafeShellCommand({ command: `powershell -enc ${benignB64}`, cwd })).not.toThrow();

    const shEc = await executeLocalCommand(
      { command: 'sh', args: ['-ec', 'echo posix-ec-ok'], cwd },
      { permissionStore: permStore },
    );
    expect(shEc.exitCode).toBe(0);
    expect(shEc.stdout.trim()).toBe('posix-ec-ok');
  });

  it('4. ManagedSseStream caps buffer + curData at 16 MiB, resets buffers, aborts attempt, and reconnects cleanly', async () => {
    expect(MAX_SSE_BUFFER_BYTES).toBe(16 * 1024 * 1024);

    const storeDir = await makeTempDir('rokbot-sse-cap-');
    const cipher: SafeCipher = {
      isEncryptionAvailable: () => false,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    };
    const store = new CredentialStore({
      filePath: path.join(storeDir, 'accounts.json'),
      cipher,
      allowUnencryptedFallback: true,
    });
    await store.upsertAccount({
      gatewayUrl: 'http://127.0.0.1:18990',
      deviceId: 'dev-1',
      clientDeviceId: 'cli-1',
      token: 'S'.repeat(43),
      label: 'Local',
    });

    let attempt = 0;
    const abortedAttempts: number[] = [];
    const received: unknown[] = [];

    const mockFetch: typeof fetch = async (_input, init) => {
      attempt += 1;
      const currentAttempt = attempt;
      init?.signal?.addEventListener('abort', () => abortedAttempts.push(currentAttempt), { once: true });

      const encoder = new TextEncoder();
      if (currentAttempt === 1) {
        // Attempt 1: send >16 MiB across data lines without terminating frame
        const chunk = encoder.encode(`data: ${'A'.repeat(1024 * 1024)}\n`);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < 17; i += 1) {
              controller.enqueue(chunk);
            }
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }

      if (currentAttempt === 2) {
        // Attempt 2: send a single >16 MiB line with no newline at all
        const hugeLine = encoder.encode('B'.repeat(MAX_SSE_BUFFER_BYTES + 1024));
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(hugeLine);
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }

      // Attempt 3: healthy frame should be received cleanly after overflow resets
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('id: evt-ok\ndata: {"channel":"agents","payload":{"ok":true}}\n\n'));
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };

    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cli-1',
      fetchImpl: mockFetch,
      sleepFn: async () => {},
      onEvent: (_stream, ev) => {
        received.push(ev);
        bridge.stopAllStreams();
      },
    });

    bridge.ensureStream('events', ['agents']);
    await waitUntil(() => received.length >= 1, 5000);

    expect(abortedAttempts).toContain(1);
    expect(abortedAttempts).toContain(2);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      id: 'evt-ok',
      channel: 'agents',
      payload: { ok: true },
    });
  });
});
