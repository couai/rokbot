import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleCanvasProtocolRequest } from '../src/main/canvas-protocol.js';
import { runClaudeStreamTurn } from '../src/main/coding-workbench/claude-code.js';
import {
  CodexAppServerClient,
  DEFAULT_SUBPROCESS_KILL_GRACE_MS,
} from '../src/main/coding-workbench/codex-app-server.js';
import { CredentialStore, type SafeCipher } from '../src/main/credential-store.js';
import { CuaDriver, type CuaPlatformAdapter } from '../src/main/cua-driver.js';
import { HostBridge } from '../src/main/host-bridge.js';
import { MacOsCuaDaemonClient } from '../src/main/macos-cua-daemon.js';
import { TryCuaDriverClient } from '../src/main/trycua-driver-client.js';
import { WindowsCuaWorkerClient } from '../src/main/win-cua-worker.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeWrapperScript(dir: string, name: string, nodeScriptPath: string): Promise<string> {
  const isWin = process.platform === 'win32';
  const wrapperPath = path.join(dir, isWin ? `${name}.cmd` : `${name}.sh`);
  if (isWin) {
    await fs.writeFile(wrapperPath, `@echo off\r\n"${process.execPath}" "${nodeScriptPath}"\r\n`, 'utf8');
  } else {
    await fs.writeFile(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${nodeScriptPath}"\n`, 'utf8');
    await fs.chmod(wrapperPath, 0o755);
  }
  return wrapperPath;
}

async function makeHostBridge(dir: string): Promise<HostBridge> {
  const cipher: SafeCipher = {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(s, 'utf8'),
    decryptString: (b) => b.toString('utf8'),
  };
  const store = new CredentialStore({
    filePath: path.join(dir, 'accounts.json'),
    cipher,
    allowUnencryptedFallback: true,
  });
  return new HostBridge({ store, platform: 'darwin', clientDeviceId: 'wave56-test' });
}

interface FakeChildProcess extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killCalls: Array<NodeJS.Signals | number | undefined>;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  unref: () => void;
}

function createFakeChild(opts?: { exitOnSigterm?: boolean }): FakeChildProcess {
  const child = new EventEmitter() as FakeChildProcess;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.killCalls = [];
  child.unref = () => {};
  child.kill = (signal?: NodeJS.Signals | number) => {
    child.killCalls.push(signal);
    child.killed = true;
    if (signal === 'SIGKILL') {
      child.signalCode = 'SIGKILL';
      queueMicrotask(() => child.emit('exit', null, 'SIGKILL'));
    } else if (opts?.exitOnSigterm !== false && (signal === 'SIGTERM' || signal === undefined)) {
      child.signalCode = 'SIGTERM';
      queueMicrotask(() => child.emit('exit', null, 'SIGTERM'));
    }
    return true;
  };
  return child;
}

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
  }
});

describe('Wave 56-D P1: stdin EPIPE / unwritable pipe safety', () => {
  it('CodexAppServerClient handles stdin EPIPE without crashing and rejects pending requests cleanly', async () => {
    const dir = await makeTempDir('rokbot-w56-codex-epipe-');
    const jsPath = path.join(dir, 'epipe-codex.cjs');
    await fs.writeFile(
      jsPath,
      [
        'const readline = require("node:readline");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");',
        '    return;',
        '  }',
        '  if (msg.method === "drop_stdin") {',
        '    process.stdin.destroy();',
        '    setTimeout(() => process.exit(0), 200);',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );

    const client = new CodexAppServerClient({
      executable: process.execPath,
      args: [jsPath],
      cwd: dir,
      callbacks: {
        onNotification: () => {},
        onApprovalRequest: async () => 'decline',
        onExit: () => {},
      },
    });

    try {
      await client.start();
      const proc = (client as unknown as { proc: { stdin: PassThrough } }).proc;
      expect(proc.stdin.listenerCount('error')).toBeGreaterThan(0);

      // Simulate async EPIPE on stdin while a request is in flight: must NOT crash and must reject cleanly.
      const reqPromise = client.request('thread/start', { cwd: dir }, 5000);
      const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      proc.stdin.emit('error', epipe);
      await expect(reqPromise).rejects.toThrow(/EPIPE/);

      // Destroyed / non-writable stdin must short-circuit without calling .write()
      proc.stdin.destroy();
      await expect(client.request('thread/start', { cwd: dir })).rejects.toThrow(/not running/);
    } finally {
      client.close();
    }
  });

  it('TryCuaDriverClient attaches stdin error listener, rejects pending on EPIPE, and guards writes', async () => {
    const fakeChild = createFakeChild();
    const writeSpy = vi.spyOn(fakeChild.stdin, 'write');
    let initReqId: number | undefined;

    fakeChild.stdin.on('data', (chunk: Buffer) => {
      const lines = chunk.toString('utf8').split('\n').filter(Boolean);
      for (const l of lines) {
        const msg = JSON.parse(l) as { id?: number; method?: string };
        if (msg.method === 'initialize') {
          initReqId = msg.id;
          fakeChild.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: initReqId, result: {} })}\n`);
        } else if (msg.method === 'tools/list') {
          fakeChild.stdout.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list_windows' }] } })}\n`,
          );
        }
      }
    });

    const client = new TryCuaDriverClient('/usr/local/bin/cua-driver', {
      spawnImpl: (() => fakeChild) as unknown as typeof import('node:child_process').spawn,
    });

    try {
      await client.ensureReady();
      expect(fakeChild.stdin.listenerCount('error')).toBeGreaterThan(0);

      const pendingCall = client.callTool('list_windows', {}, { timeoutMs: 5000 });
      await new Promise((r) => setTimeout(r, 10));
      fakeChild.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      await expect(pendingCall).rejects.toThrow(/EPIPE/);

      // Writing after stdin destroyed must not call write()
      writeSpy.mockClear();
      fakeChild.stdin.destroy();
      await expect(client.callTool('list_windows', {})).rejects.toThrow();
      expect(writeSpy).not.toHaveBeenCalled();
    } finally {
      client.dispose();
    }
  });

  it('MacOsCuaDaemonClient handles stdin EPIPE and unwritable stdin without crashing', async () => {
    const dir = await makeTempDir('rokbot-w56-mac-daemon-');
    const jsPath = path.join(dir, 'fake-mac-daemon.cjs');
    await fs.writeFile(
      jsPath,
      [
        'const readline = require("node:readline");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  if (req.cmd === "ping") process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + "\\n");',
        '});',
      ].join('\n'),
      'utf8',
    );
    const wrapper = await makeWrapperScript(dir, 'mac-helper', jsPath);
    const client = new MacOsCuaDaemonClient(wrapper, 60_000);

    try {
      const ok = await client.call('ping');
      expect(ok.ok).toBe(true);

      const child = (client as unknown as { child: { stdin: PassThrough } }).child;
      expect(child.stdin.listenerCount('error')).toBeGreaterThan(0);

      const pendingCall = client.call('hang', {}, 5000);
      child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      await expect(pendingCall).rejects.toThrow(/EPIPE|stdin error/i);
    } finally {
      client.dispose();
    }
  });

  it('WindowsCuaWorkerClient handles stdin EPIPE and unwritable stdin without crashing', async () => {
    const dir = await makeTempDir('rokbot-w56-win-worker-');
    const jsPath = path.join(dir, 'fake-win-worker.cjs');
    await fs.writeFile(
      jsPath,
      [
        'const readline = require("node:readline");',
        'process.stdout.write(JSON.stringify({ ready: true }) + "\\n");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  if (!line.trim().startsWith("{")) return;',
        '  const req = JSON.parse(line);',
        '  if (req.cmd === "ping") process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + "\\n");',
        '});',
      ].join('\n'),
      'utf8',
    );
    const wrapper = await makeWrapperScript(dir, 'fake-ps', jsPath);
    const client = new WindowsCuaWorkerClient(wrapper, 60_000);

    try {
      const ok = await client.call({ cmd: 'ping' });
      expect(ok.ok).toBe(true);

      const child = (client as unknown as { child: { stdin: PassThrough } }).child;
      expect(child.stdin.listenerCount('error')).toBeGreaterThan(0);

      const pendingCall = client.call({ cmd: 'hang' }, 5000);
      await new Promise((r) => setTimeout(r, 10));
      child.stdin.emit('error', Object.assign(new Error('write ERR_STREAM_DESTROYED'), { code: 'ERR_STREAM_DESTROYED' }));
      await expect(pendingCall).rejects.toThrow(/ERR_STREAM_DESTROYED|stdin error/i);
    } finally {
      client.dispose();
    }
  });

  it('runClaudeStreamTurn closes unused stdin immediately so child reading stdin gets EOF', async () => {
    const dir = await makeTempDir('rokbot-w56-claude-stdin-');
    const jsPath = path.join(dir, 'fake-claude-eof.cjs');
    await fs.writeFile(
      jsPath,
      [
        'let sawEnd = false;',
        'process.stdin.resume();',
        'process.stdin.on("end", () => {',
        '  sawEnd = true;',
        '  process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "stdin-eof-ok" }] } }) + "\\n");',
        '  process.exit(0);',
        '});',
        'setTimeout(() => { if (!sawEnd) process.exit(2); }, 2000);',
      ].join('\n'),
      'utf8',
    );
    const wrapper = await makeWrapperScript(dir, 'fake-claude', jsPath);

    const deltas: string[] = [];
    const res = await new Promise<{ status: string; error?: string }>((resolve) => {
      runClaudeStreamTurn({
        executable: wrapper,
        cwd: dir,
        prompt: 'test eof',
        permissionMode: 'acceptEdits',
        callbacks: {
          onTextDelta: (t) => deltas.push(t),
          onToolUse: () => {},
          onSessionId: () => {},
          onComplete: (status, error) => resolve({ status, error }),
        },
      });
    });

    expect(res.status).toBe('completed');
    expect(deltas.join('')).toBe('stdin-eof-ok');
  });
});

describe('Wave 56-D P1: CuaDriver.dispose(), before-quit wiring, and SIGKILL escalation', () => {
  it('CuaDriver.dispose() aborts in-flight operations and calls adapter.dispose()', async () => {
    let adapterDisposed = 0;
    let capturedSignal: AbortSignal | undefined;

    const adapter: CuaPlatformAdapter = {
      platform: 'darwin',
      getDisplays: () => [{ id: 'd1', name: 'Main', width: 1280, height: 800, scaleFactor: 1, x: 0, y: 0, isPrimary: true }],
      getPermissions: () => ({ accessibility: 'granted', screenRecording: 'granted', canPrompt: false }),
      openPermissionSettings: async () => false,
      captureScreen: async () => ({ base64: '', width: 1, height: 1, mimeType: 'image/png' }),
      getActiveWindow: async () => null,
      listWindows: async () => [],
      focusWindow: async () => false,
      launchApp: async () => ({ launched: false }),
      getUiTree: async () => ({ appName: '', windowTitle: '', nodes: [] }),
      mouseMove: async () => {},
      mouseClick: async () => {},
      mouseDrag: async () => {},
      mouseScroll: async () => {},
      typeText: async () => {},
      hotkey: async () => {},
      clipboardRead: async () => '',
      clipboardWrite: async () => {},
      callTryCuaDriver: (_tool, _args, opts) => {
        capturedSignal = opts?.signal;
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted by dispose')), { once: true });
        });
      },
      dispose: () => {
        adapterDisposed += 1;
      },
    };

    const driver = new CuaDriver({ platform: 'darwin', adapter });
    const inFlight = driver.executeCommand(
      'cua_driver_call',
      { tool: 'list_windows', args: {} },
      { skipPermissionCheck: true },
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(capturedSignal?.aborted).toBe(false);

    driver.dispose();

    expect(adapterDisposed).toBe(1);
    expect(capturedSignal?.aborted).toBe(true);
    await expect(inFlight).rejects.toThrow(/aborted by dispose/);
  });

  it('desktop/src/main/index.ts invokes cuaDriver?.dispose?.() in before-quit cleanup', async () => {
    const indexSrc = await fs.readFile(path.resolve(process.cwd(), 'src/main/index.ts'), 'utf8');
    const beforeQuitBlock = indexSrc.slice(indexSrc.indexOf("app.on(\n    'before-quit'"));
    expect(beforeQuitBlock).toContain('cuaDriver?.dispose?.()');
  });

  it('escalates SIGTERM to SIGKILL on stubborn children and clears timer cleanly on early exit', async () => {
    vi.useFakeTimers();

    // 1. TryCuaDriverClient: stubborn child gets SIGKILL after grace period
    const stubbornTryCua = createFakeChild({ exitOnSigterm: false });
    const tryCuaClient = new TryCuaDriverClient('/usr/local/bin/cua-driver', {
      spawnImpl: (() => stubbornTryCua) as unknown as typeof import('node:child_process').spawn,
    });
    void tryCuaClient.ensureReady().catch(() => {});
    tryCuaClient.dispose();
    expect(stubbornTryCua.killCalls).toEqual(['SIGTERM']);
    vi.advanceTimersByTime(DEFAULT_SUBPROCESS_KILL_GRACE_MS + 10);
    expect(stubbornTryCua.killCalls).toEqual(['SIGTERM', 'SIGKILL']);

    // 2. TryCuaDriverClient: cooperative child clears SIGKILL timer on exit
    const coopTryCua = createFakeChild({ exitOnSigterm: true });
    const tryCuaClient2 = new TryCuaDriverClient('/usr/local/bin/cua-driver', {
      spawnImpl: (() => coopTryCua) as unknown as typeof import('node:child_process').spawn,
    });
    void tryCuaClient2.ensureReady().catch(() => {});
    tryCuaClient2.dispose();
    await Promise.resolve();
    vi.advanceTimersByTime(DEFAULT_SUBPROCESS_KILL_GRACE_MS + 10);
    expect(coopTryCua.killCalls).toEqual(['SIGTERM']);

    // 3. MacOsCuaDaemonClient: stubborn child escalates to SIGKILL
    const stubbornMac = createFakeChild({ exitOnSigterm: false });
    const macClient = new MacOsCuaDaemonClient('/tmp/mac-helper');
    (macClient as unknown as { child: FakeChildProcess }).child = stubbornMac;
    macClient.dispose();
    expect(stubbornMac.killCalls).toEqual(['SIGTERM']);
    vi.advanceTimersByTime(DEFAULT_SUBPROCESS_KILL_GRACE_MS + 10);
    expect(stubbornMac.killCalls).toEqual(['SIGTERM', 'SIGKILL']);

    // 4. WindowsCuaWorkerClient: stubborn child escalates to SIGKILL
    const stubbornWin = createFakeChild({ exitOnSigterm: false });
    const winClient = new WindowsCuaWorkerClient('powershell');
    (winClient as unknown as { child: FakeChildProcess }).child = stubbornWin;
    winClient.dispose();
    expect(stubbornWin.killCalls).toEqual(['SIGTERM']);
    vi.advanceTimersByTime(DEFAULT_SUBPROCESS_KILL_GRACE_MS + 10);
    expect(stubbornWin.killCalls).toEqual(['SIGTERM', 'SIGKILL']);

    // 5. CodexAppServerClient.close(): ends stdin and escalates SIGTERM -> SIGKILL
    const stubbornCodex = createFakeChild({ exitOnSigterm: false });
    const endSpy = vi.spyOn(stubbornCodex.stdin, 'end');
    const codexClient = new CodexAppServerClient({
      executable: 'codex',
      cwd: '/tmp',
      callbacks: {
        onNotification: () => {},
        onApprovalRequest: async () => 'decline',
        onExit: () => {},
      },
    });
    (codexClient as unknown as { proc: FakeChildProcess }).proc = stubbornCodex;
    codexClient.close();
    expect(endSpy).toHaveBeenCalled();
    expect(stubbornCodex.killCalls).toEqual(['SIGTERM']);
    vi.advanceTimersByTime(DEFAULT_SUBPROCESS_KILL_GRACE_MS + 10);
    expect(stubbornCodex.killCalls).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('runClaudeStreamTurn.cancel() escalates to SIGKILL on a real stubborn child ignoring SIGTERM', async () => {
    const dir = await makeTempDir('rokbot-w56-claude-sigkill-');
    const jsPath = path.join(dir, 'stubborn-claude.cjs');
    await fs.writeFile(
      jsPath,
      [
        'process.on("SIGTERM", () => {});',
        'process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "started" }] } }) + "\\n");',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );
    const wrapper = await makeWrapperScript(dir, 'stubborn-claude', jsPath);

    let firstDelta!: () => void;
    const sawDelta = new Promise<void>((r) => {
      firstDelta = r;
    });
    const completed = new Promise<{ status: string }>((resolve) => {
      const handle = runClaudeStreamTurn({
        executable: wrapper,
        cwd: dir,
        prompt: 'stubborn',
        permissionMode: 'acceptEdits',
        callbacks: {
          onTextDelta: () => firstDelta(),
          onToolUse: () => {},
          onSessionId: () => {},
          onComplete: (status) => resolve({ status }),
        },
      });
      void sawDelta.then(() => handle.cancel());
    });

    const result = await completed;
    expect(result.status).toBe('interrupted');
  });
});

describe('Wave 56-D P2: CodexAppServerClient >16 MiB oversized line recovery', () => {
  it('discards oversized >16 MiB lines across chunks until newline without corrupting subsequent JSON-RPC frames', async () => {
    const dir = await makeTempDir('rokbot-w56-codex-oversize-');
    const jsPath = path.join(dir, 'oversize-codex.cjs');
    await fs.writeFile(
      jsPath,
      [
        'const readline = require("node:readline");',
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");',
        '    return;',
        '  }',
        '  if (msg.method === "oversize_test") {',
        '    const chunk = "a".repeat(1024 * 1024);',
        '    for (let i = 0; i < 17; i += 1) process.stdout.write(chunk);',
        '    process.stdout.write("trailing-garbage\\n");',
        '    process.stdout.write(JSON.stringify({ method: "item/agentMessage/delta", params: { delta: "after-oversize" } }) + "\\n");',
        '    process.stdout.write(JSON.stringify({ id: msg.id, result: { recovered: true } }) + "\\n");',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );

    const notifications: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const client = new CodexAppServerClient({
      executable: process.execPath,
      args: [jsPath],
      cwd: dir,
      callbacks: {
        onNotification: (m) => notifications.push(m),
        onApprovalRequest: async () => 'decline',
        onExit: () => {},
      },
    });

    try {
      await client.start();
      const res = (await client.request('oversize_test', {}, 10_000)) as { recovered?: boolean };
      expect(res.recovered).toBe(true);
      expect(
        notifications.some(
          (n) => n.method === 'item/agentMessage/delta' && n.params?.delta === 'after-oversize',
        ),
      ).toBe(true);
    } finally {
      client.close();
    }
  });
});

describe('Wave 56-D P2: canvas-protocol fs.realpath() symlink containment', () => {
  it('allows normal & contained symlinked assets, rejects symlink escape with 403, and returns 404 for ENOENT', async () => {
    const dir = await makeTempDir('rokbot-w56-canvas-');
    const hostBridge = await makeHostBridge(dir);
    const canvasDir = path.join(dir, 'agent1', 'canvas1');
    const subDir = path.join(canvasDir, 'assets');
    await fs.mkdir(subDir, { recursive: true });

    await fs.writeFile(path.join(canvasDir, 'index.html'), '<h1>OK</h1>', 'utf8');
    await fs.writeFile(path.join(subDir, 'real.js'), 'console.log("safe");', 'utf8');
    await fs.symlink(path.join(subDir, 'real.js'), path.join(canvasDir, 'alias.js'));

    const outsideSecret = path.join(dir, 'secret.txt');
    await fs.writeFile(outsideSecret, 'TOP_SECRET_DATA', 'utf8');
    await fs.symlink(outsideSecret, path.join(canvasDir, 'escape.txt'));
    await fs.symlink(path.join(dir, 'missing-target.txt'), path.join(canvasDir, 'broken.txt'));

    const okRes = await handleCanvasProtocolRequest('rokbot-canvas://agent1/canvas1/index.html', {
      hostBridge,
      localCanvasesDir: dir,
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe('<h1>OK</h1>');

    const containedSymlinkRes = await handleCanvasProtocolRequest('rokbot-canvas://agent1/canvas1/alias.js', {
      hostBridge,
      localCanvasesDir: dir,
    });
    expect(containedSymlinkRes.status).toBe(200);
    expect(await containedSymlinkRes.text()).toBe('console.log("safe");');

    const escapeRes = await handleCanvasProtocolRequest('rokbot-canvas://agent1/canvas1/escape.txt', {
      hostBridge,
      localCanvasesDir: dir,
    });
    expect(escapeRes.status).toBe(403);
    expect(await escapeRes.text()).not.toContain('TOP_SECRET_DATA');

    const missingRes = await handleCanvasProtocolRequest('rokbot-canvas://agent1/canvas1/does-not-exist.html', {
      hostBridge,
      localCanvasesDir: dir,
    });
    expect(missingRes.status).toBe(404);

    const brokenSymlinkRes = await handleCanvasProtocolRequest('rokbot-canvas://agent1/canvas1/broken.txt', {
      hostBridge,
      localCanvasesDir: dir,
    });
    expect(brokenSymlinkRes.status).toBe(404);
  });
});
