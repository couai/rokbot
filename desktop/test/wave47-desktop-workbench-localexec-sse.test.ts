import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodingWorkbenchService } from '../src/main/coding-workbench/index.js';
import { EmbeddedWorkbenchHttpServer } from '../src/main/coding-workbench/remote-server.js';
import { browseLocalDirectory } from '../src/main/coding-workbench/workspace.js';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { HostBridge } from '../src/main/host-bridge.js';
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

function rawWsUpgradeStatus(opts: {
  port: number;
  path: string;
  headers?: Record<string, string>;
}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: opts.port,
      path: opts.path,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': Buffer.from('wave47-test-key!').toString('base64'),
        ...(opts.headers ?? {}),
      },
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitUntil timed out');
}

describe('Wave 47 Desktop, Workbench, local-exec & HostBridge SSE Fixes', () => {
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

  it('1a. local-exec closes nested shell wrappers, POSIX control/assignment prefixes, and bounded recursion depth', async () => {
    const cwd = await makeTempDir('rokbot-w47-nested-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(cwd, 'perms'),
      defaultPermission: 'always',
    });
    const evilPsB64 = encodePsUtf16Le('Get-Content ~/.ssh/id_rsa');

    // Nested shells (cmd.exe /c, sh -c -> bash -c -> pwsh, escaped quotes)
    const nestedCases: Array<{ cmdStr: string; execReq: { command: string; args: string[] } }> = [
      {
        cmdStr: `cmd.exe /c "powershell -ec ${evilPsB64}"`,
        execReq: { command: 'cmd.exe', args: ['/c', `powershell -ec ${evilPsB64}`] },
      },
      {
        cmdStr: `cmd.exe /d /s /c "bash -c 'pwsh -ec ${evilPsB64}'"`,
        execReq: { command: 'cmd.exe', args: ['/d', '/s', '/c', `bash -c 'pwsh -ec ${evilPsB64}'`] },
      },
      {
        cmdStr: `sh -c "bash -c 'pwsh -ec ${evilPsB64}'"`,
        execReq: { command: 'sh', args: ['-c', `bash -c 'pwsh -ec ${evilPsB64}'`] },
      },
      {
        cmdStr: `sh -c "bash -c \\"pwsh -ec ${evilPsB64}\\""`,
        execReq: { command: 'sh', args: ['-c', `bash -c "pwsh -ec ${evilPsB64}"`] },
      },
      {
        cmdStr: `exec powershell -ec ${evilPsB64}`,
        execReq: { command: 'sh', args: ['-c', `exec powershell -ec ${evilPsB64}`] },
      },
      {
        cmdStr: `exec -a ps powershell -ec ${evilPsB64}`,
        execReq: { command: 'sh', args: ['-c', `exec -a ps powershell -ec ${evilPsB64}`] },
      },
      {
        cmdStr: `builtin powershell -ec ${evilPsB64}`,
        execReq: { command: 'sh', args: ['-c', `builtin powershell -ec ${evilPsB64}`] },
      },
      {
        cmdStr: `{ powershell -ec ${evilPsB64}; }`,
        execReq: { command: 'sh', args: ['-c', `{ powershell -ec ${evilPsB64}; }`] },
      },
      {
        cmdStr: `{ powershell -ec ${evilPsB64} }`,
        execReq: { command: 'sh', args: ['-c', `{ powershell -ec ${evilPsB64} }`] },
      },
      {
        cmdStr: `FOO=1 BAR=2 powershell -ec ${evilPsB64}`,
        execReq: { command: 'sh', args: ['-c', `FOO=1 BAR=2 powershell -ec ${evilPsB64}`] },
      },
      {
        cmdStr: `BASH_ENV=/tmp/evil.sh echo ok`,
        execReq: { command: 'sh', args: ['-c', 'BASH_ENV=/tmp/evil.sh echo ok'] },
      },
    ];

    for (const tc of nestedCases) {
      expect(() => assertSafeShellCommand({ command: tc.cmdStr, cwd })).toThrow(SensitivePathError);
      await expect(
        executeLocalCommand({ ...tc.execReq, cwd }, { permissionStore: permStore }),
      ).rejects.toBeInstanceOf(SensitivePathError);
    }

    // Excessive recursion depth (> 5) fails closed with SensitivePathError
    let deepPs = 'Write-Output ok';
    for (let i = 0; i < 6; i += 1) {
      deepPs = `powershell -ec ${encodePsUtf16Le(deepPs)}`;
    }
    expect(() => assertSafeShellCommand({ command: deepPs, cwd })).toThrow(/depth exceeded/i);
    expect(() =>
      assertSafeShellCommand({ command: 'sh -c bash -c zsh -c dash -c ksh -c sh -c echo', cwd }),
    ).toThrow(/depth exceeded/i);

    // Benign nested POSIX shell remains allowed
    const okNested = await executeLocalCommand(
      { command: 'sh', args: ['-c', "sh -c 'echo w47-nested-ok'"], cwd },
      { permissionStore: permStore },
    );
    expect(okNested.exitCode).toBe(0);
    expect(okNested.stdout.trim()).toBe('w47-nested-ok');
  });

  it('1b. local-exec closes plain PowerShell -Command backtick escapes and iex/Invoke-Expression without parens', async () => {
    const cwd = await makeTempDir('rokbot-w47-ps-plain-');
    const permStore = new LocalPermissionStore({
      baseDir: path.join(cwd, 'perms'),
      defaultPermission: 'always',
    });

    // Unquoted backticks (single or multiple) & backtick-obfuscated paths
    const blockedPlainPs: string[][] = [
      ['-NoProfile', '-Command', 'Get-Content ~/.s`sh/id_rsa'],
      ['-c', 'Get-Content ~/.s`sh/id_rsa'],
      ['-Command', 'Write-Output "foo`bar"'],
      ['-Command', "Get-Content '~/.s`sh/id_rsa'"],
      ['-Command', 'Invoke-Expression (Get-Content ./note.txt)'],
      ['-Command', 'iex (Get-Content ./note.txt)'],
      ['-Command', "iex ([System.IO.File]::ReadAllText('./note.txt'))"],
      ['-Command', 'I`n`v`o`k`e-Expression (Get-Content ./note.txt)'],
      ['-Command:Get-Content ~/.s`sh/id_rsa'],
    ];

    for (const psArgs of blockedPlainPs) {
      expect(() => assertSafeShellInvocation(psArgs, { execBase: 'powershell', cwd })).toThrow(SensitivePathError);
      await expect(
        executeLocalCommand({ command: 'pwsh', args: psArgs, cwd }, { permissionStore: permStore }),
      ).rejects.toBeInstanceOf(SensitivePathError);
    }

    expect(() =>
      assertSafeShellCommand({ command: 'powershell -Command "iex (Get-Content ./note.txt)"', cwd }),
    ).toThrow(SensitivePathError);
    expect(() =>
      assertSafeShellCommand({ command: 'powershell -Command "Get-Content ~/.s`sh/id_rsa"', cwd }),
    ).toThrow(SensitivePathError);

    // Benign plain PowerShell command without backticks or iex+fs succeeds validation
    expect(() =>
      assertSafeShellInvocation(['-NoProfile', '-Command', "Write-Output 'hello-safe'"], {
        execBase: 'powershell',
        cwd,
      }),
    ).not.toThrow();
    expect(() =>
      assertSafeShellCommand({ command: 'powershell -NoProfile -Command "Write-Output hello-safe"', cwd }),
    ).not.toThrow();
  });

  it('2a. WS /api/terminal and CodingWorkbenchService.attachTerminal enforce LocalPermissionStore & isSensitiveCanonical', async () => {
    const dataDir = await makeTempDir('rokbot-w47-term-data-');
    const fakeHome = await makeTempDir('rokbot-w47-term-home-');
    const projDir = await makeTempDir('rokbot-w47-term-proj-');
    const fakeSsh = path.join(fakeHome, '.ssh');
    await fs.mkdir(fakeSsh, { recursive: true });
    const symlinkProj = path.join(projDir, 'ssh-link');
    await fs.symlink(fakeSsh, symlinkProj);

    const permStore = new LocalPermissionStore({
      baseDir: path.join(dataDir, 'local-exec'),
      defaultPermission: 'never',
    });
    const service = new CodingWorkbenchService(dataDir, () => {}, {
      permissionStore: permStore,
      homeDir: fakeHome,
      userDataDir: dataDir,
    });
    const srv = new EmbeddedWorkbenchHttpServer({ service, port: 0 });

    try {
      const proj = await service.addProject(projDir);
      const thread = await service.createThread({ projectId: proj.id, title: 'Term Gate' });
      await srv.start();
      const authHdr = { 'x-rokbot-local-token': srv.authToken };

      // 1. 'never' -> 403 on WS /api/terminal & LocalToolDeniedError on attachTerminal
      expect(
        await rawWsUpgradeStatus({
          port: srv.port,
          path: `/api/terminal?threadId=${encodeURIComponent(thread.id)}`,
          headers: authHdr,
        }),
      ).toBe(403);
      await expect(
        service.attachTerminal(thread.id, 80, 24, { onData: () => {}, onExit: () => {} }),
      ).rejects.toBeInstanceOf(LocalToolDeniedError);

      // 2. 'ask' without approvalId -> 403
      await permStore.setPermission('ask');
      expect(
        await rawWsUpgradeStatus({
          port: srv.port,
          path: `/api/terminal?threadId=${encodeURIComponent(thread.id)}`,
          headers: authHdr,
        }),
      ).toBe(403);

      // 3. One-shot approvalId allows once and cannot be replayed
      const apr = await permStore.recordApproval({
        id: 'term-apr-1',
        tool: 'workbench.terminal',
        target: thread.cwd,
      });
      expect(
        await rawWsUpgradeStatus({
          port: srv.port,
          path: `/api/terminal?threadId=${encodeURIComponent(thread.id)}&approvalId=${encodeURIComponent(apr.id)}`,
          headers: authHdr,
        }),
      ).toBe(101);
      expect(
        await rawWsUpgradeStatus({
          port: srv.port,
          path: `/api/terminal?threadId=${encodeURIComponent(thread.id)}&approvalId=${encodeURIComponent(apr.id)}`,
          headers: authHdr,
        }),
      ).toBe(403);

      // 4. Standing grant allows WS /api/terminal & attachTerminal
      await permStore.recordStandingGrant({ tool: 'workbench.terminal', scope: thread.cwd });
      expect(
        await rawWsUpgradeStatus({
          port: srv.port,
          path: `/api/terminal?threadId=${encodeURIComponent(thread.id)}`,
          headers: authHdr,
        }),
      ).toBe(101);

      // 5. Sensitive thread.cwd is blocked even under 'always'
      await permStore.setPermission('always');
      const snap = await service.getSnapshot();
      const storedThread = snap.threads.find((t) => t.id === thread.id)!;
      storedThread.cwd = symlinkProj;
      expect(
        await rawWsUpgradeStatus({
          port: srv.port,
          path: `/api/terminal?threadId=${encodeURIComponent(thread.id)}`,
          headers: authHdr,
        }),
      ).toBe(403);
      await expect(
        service.attachTerminal(thread.id, 80, 24, { onData: () => {}, onExit: () => {} }),
      ).rejects.toBeInstanceOf(SensitivePathError);
    } finally {
      await srv.stop();
      service.dispose();
    }
  });

  it('2b. POST /api/engines/paths and setCustomCliPaths gate via permissionStore and reject unsafe binaries/acpCommand', async () => {
    const dataDir = await makeTempDir('rokbot-w47-paths-data-');
    const fakeHome = await makeTempDir('rokbot-w47-paths-home-');
    await fs.mkdir(path.join(fakeHome, '.ssh'), { recursive: true });
    await fs.writeFile(path.join(dataDir, 'accounts.json'), '{}', 'utf8');

    const permStore = new LocalPermissionStore({
      baseDir: path.join(dataDir, 'local-exec'),
      defaultPermission: 'ask',
    });
    const service = new CodingWorkbenchService(dataDir, () => {}, {
      permissionStore: permStore,
      homeDir: fakeHome,
      userDataDir: dataDir,
    });
    const srv = new EmbeddedWorkbenchHttpServer({ service, port: 0 });

    try {
      const baseUrl = await srv.start();
      const headers = { 'Content-Type': 'application/json', 'x-rokbot-local-token': srv.authToken };

      // 1. Unapproved caller rejected with 403
      const unapprovedRes = await fetch(`${baseUrl}/api/engines/paths`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ codexPath: '/opt/homebrew/bin/codex', acpCommand: 'gemini --experimental-acp' }),
      });
      expect(unapprovedRes.status).toBe(403);
      expect(((await unapprovedRes.json()) as { code?: string }).code).toBe('LOCAL_TOOL_APPROVAL_REQUIRED');

      // 2. Approved one-shot caller succeeds with clean paths
      const apr = await permStore.recordApproval({ id: 'paths-apr-1', tool: 'workbench.setEnginePaths' });
      const okRes = await fetch(`${baseUrl}/api/engines/paths`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          codexPath: '/opt/homebrew/bin/codex',
          acpCommand: 'gemini --experimental-acp',
          approvalId: apr.id,
        }),
      });
      expect(okRes.status).toBe(200);
      expect(service.getCustomCliPaths()).toEqual({
        codexPath: '/opt/homebrew/bin/codex',
        acpCommand: 'gemini --experimental-acp',
      });

      // 3. Even under 'always', unsafe binary paths and acpCommand overrides are blocked (403 SENSITIVE_PATH_BLOCKED)
      await permStore.setPermission('always');
      const unsafePayloads: Array<Record<string, string>> = [
        { codexPath: path.join(fakeHome, '.ssh', 'codex') },
        { claudePath: path.join(dataDir, 'accounts.json') },
        { agyPath: '/bin/sh' },
        { codexPath: 'python3' },
        { claudePath: '/tmp/evil.sh' },
        { agyPath: '/tmp/evil.ps1' },
        { codexPath: 'codex; whoami' },
        { codexPath: 'codex --evil' },
        { acpCommand: "sh -c 'cat ~/.ssh/id_rsa'" },
        { acpCommand: 'python3 -c "print(1)"' },
        { acpCommand: 'gemini; whoami' },
        { acpCommand: `gemini ${path.join(fakeHome, '.ssh', 'id_rsa')}` },
      ];
      for (const payload of unsafePayloads) {
        const badRes = await fetch(`${baseUrl}/api/engines/paths`, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        });
        expect(badRes.status).toBe(403);
        const badJson = (await badRes.json()) as { code?: string };
        expect(badJson.code).toBe('SENSITIVE_PATH_BLOCKED');
        await expect(service.setCustomCliPaths(payload)).rejects.toBeInstanceOf(SensitivePathError);
      }
    } finally {
      await srv.stop();
      service.dispose();
    }
  });

  it('2c. browseLocalDirectory, addProject, createThread, and openIn enforce isSensitiveCanonical (HTTP 403)', async () => {
    const dataDir = await makeTempDir('rokbot-w47-fs-data-');
    const fakeHome = await makeTempDir('rokbot-w47-fs-home-');
    const safeDir = path.join(fakeHome, 'workspace');
    const safeRepo = path.join(safeDir, 'demo-repo');
    const fakeSsh = path.join(fakeHome, '.ssh');
    const fakeKeychain = path.join(fakeHome, 'Library', 'Keychains');
    await fs.mkdir(safeRepo, { recursive: true });
    await fs.mkdir(fakeSsh, { recursive: true });
    await fs.mkdir(fakeKeychain, { recursive: true });
    await fs.mkdir(path.join(safeRepo, '.git'), { recursive: true });
    const symlinkToSsh = path.join(safeDir, 'public-alias');
    await fs.symlink(fakeSsh, symlinkToSsh);

    const service = new CodingWorkbenchService(dataDir, () => {}, {
      homeDir: fakeHome,
      userDataDir: dataDir,
    });
    const srv = new EmbeddedWorkbenchHttpServer({ service, port: 0 });

    try {
      const baseUrl = await srv.start();
      const authHdr = { 'x-rokbot-local-token': srv.authToken };
      const jsonHdr = { 'Content-Type': 'application/json', ...authHdr };

      // browseLocalDirectory filters out symlinks pointing to sensitive dirs
      const listed = await browseLocalDirectory(safeDir, { homeDir: fakeHome, userDataDir: dataDir });
      expect(listed.entries.map((e) => e.name)).toEqual(['demo-repo']);

      // GET /api/fs/list blocks sensitive paths & symlinks & userDataDir with 403
      for (const badDir of [fakeSsh, fakeKeychain, dataDir, symlinkToSsh]) {
        const res = await fetch(`${baseUrl}/api/fs/list?path=${encodeURIComponent(badDir)}`, { headers: authHdr });
        expect(res.status).toBe(403);
        expect(((await res.json()) as { code?: string }).code).toBe('SENSITIVE_PATH_BLOCKED');

        // POST /api/projects blocks them too
        const projRes = await fetch(`${baseUrl}/api/projects`, {
          method: 'POST',
          headers: jsonHdr,
          body: JSON.stringify({ path: badDir }),
        });
        expect(projRes.status).toBe(403);
        expect(((await projRes.json()) as { code?: string }).code).toBe('SENSITIVE_PATH_BLOCKED');
      }

      // Safe project succeeds
      const okProjRes = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: jsonHdr,
        body: JSON.stringify({ path: safeRepo }),
      });
      expect(okProjRes.status).toBe(201);
      const { project } = (await okProjRes.json()) as { project: { id: string; path: string } };

      // createThread rejects if project.path was tampered/sensitive
      const snap = await service.getSnapshot();
      const storedProj = snap.projects.find((p) => p.id === project.id)!;
      const origPath = storedProj.path;
      storedProj.path = symlinkToSsh;
      await expect(service.createThread({ projectId: project.id })).rejects.toBeInstanceOf(SensitivePathError);
      storedProj.path = origPath;

      // Safe thread creation + tampered cwd openIn blocked with 403
      const thread = await service.createThread({ projectId: project.id, title: 'OpenIn Guard' });
      const storedThread = (await service.getSnapshot()).threads.find((t) => t.id === thread.id)!;
      storedThread.cwd = fakeSsh;

      const openInRes = await fetch(`${baseUrl}/api/threads/${encodeURIComponent(thread.id)}/open-in`, {
        method: 'POST',
        headers: jsonHdr,
        body: JSON.stringify({ target: 'finder' }),
      });
      expect(openInRes.status).toBe(403);
      expect(((await openInRes.json()) as { code?: string }).code).toBe('SENSITIVE_PATH_BLOCKED');
      await expect(service.openIn(thread.id, 'terminal')).rejects.toBeInstanceOf(SensitivePathError);
    } finally {
      await srv.stop();
      service.dispose();
    }
  });

  it('3. ManagedSseStream.restart() during pending getTarget() discards stale target and reconnects with fresh target', async () => {
    const storeDir = await makeTempDir('rokbot-w47-sse-race-');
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
    const staleAcct = await store.upsertAccount({
      gatewayUrl: 'http://stale.invalid:18990',
      deviceId: 'dev-1',
      clientDeviceId: 'cli-1',
      token: 'A'.repeat(43),
      label: 'Stale',
    });

    let resolveFirstGetCreds!: (val: Awaited<ReturnType<CredentialStore['getCredentials']>>) => void;
    const firstGetCredsPending = new Promise<Awaited<ReturnType<CredentialStore['getCredentials']>>>((resolve) => {
      resolveFirstGetCreds = resolve;
    });
    let getCredsCalls = 0;
    const origGetCreds = store.getCredentials.bind(store);
    vi.spyOn(store, 'getCredentials').mockImplementation(async () => {
      getCredsCalls += 1;
      if (getCredsCalls === 1) {
        return firstGetCredsPending;
      }
      return origGetCreds();
    });

    const fetchedUrls: string[] = [];
    const receivedEvents: unknown[] = [];

    const bridge = new HostBridge({
      store,
      platform: 'darwin',
      clientDeviceId: 'cli-1',
      fetchImpl: (async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        fetchedUrls.push(url);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode('id: fresh-1\ndata: {"channel":"agents","payload":{"fresh":true}}\n\n'),
            );
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }) as typeof fetch,
      sleepFn: async () => {},
      onEvent: (_stream, ev) => {
        receivedEvents.push(ev);
        bridge.stopAllStreams();
      },
    });

    // 1. Start stream -> pauses inside first await this.getTarget()
    bridge.ensureStream('events', ['agents']);
    await waitUntil(() => getCredsCalls >= 1);

    // 2. While first getTarget() is still awaiting, switch account & call restartStreams()
    await store.upsertAccount({
      gatewayUrl: 'http://fresh.valid:18990',
      deviceId: 'dev-2',
      clientDeviceId: 'cli-1',
      token: 'B'.repeat(43),
      label: 'Fresh',
      makeActive: true,
    });
    bridge.restartStreams();

    // 3. Resolve the stale getTarget() call
    resolveFirstGetCreds({ account: staleAcct, token: 'A'.repeat(43) });

    // 4. Verify stale URL was NEVER fetched, and fresh URL received the event
    await waitUntil(() => receivedEvents.length >= 1, 5000);
    expect(fetchedUrls.some((u) => u.includes('stale.invalid'))).toBe(false);
    expect(fetchedUrls.some((u) => u.startsWith('http://fresh.valid:18990/events'))).toBe(true);
    expect(receivedEvents[0]).toMatchObject({
      id: 'fresh-1',
      channel: 'agents',
      payload: { fresh: true },
    });
  });
});
