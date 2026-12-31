import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostCuaExecutor } from '../src/box/host-cua-driver.js';
import type { HostOsDriver } from '../src/box/host-os-drivers.js';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import { writeFileChunk } from '../src/box/local/files.js';
import { MacOsCuaDaemonClient } from '../src/box/macos-cua-daemon.js';
import { TryCuaDriverClient } from '../src/box/trycua-driver-client.js';
import { WindowsCuaWorkerClient } from '../src/box/win-cua-worker.js';

function neverSettle<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

function makeFakeOsDriver(overrides: Partial<HostOsDriver> = {}): HostOsDriver {
  return {
    platform: 'darwin',
    hasTryCuaDriver: false,
    getCapabilities: () => ({
      available: true,
      backend: 'macos',
      inputEngine: 'macos-cgevent',
    }),
    getDisplays: async () => [
      { id: 'display-1', name: 'Main', x: 0, y: 0, width: 1440, height: 900, scaleFactor: 2, isPrimary: true },
    ],
    getPermissions: async () => ({
      accessibility: 'granted',
      screenRecording: 'granted',
      platform: 'darwin',
      canPrompt: false,
    }),
    screenshot: async () => ({
      bytes: Buffer.from('img'),
      contentType: 'image/png',
      width: 1440,
      height: 900,
      logicalWidth: 1440,
      logicalHeight: 900,
      scaleFactor: 1,
      displayId: 'display-1',
    }),
    listWindows: async () => [],
    getActiveWindow: async () => null,
    focusWindow: async () => true,
    launchApp: async () => ({ launched: true, appName: 'App' }),
    getUiTree: async () => ({ appName: '', windowTitle: '', nodes: [] }),
    executeInput: async () => ({}),
    openUrl: async (url) => ({ ok: true, url }),
    clipboardGet: async () => ({ text: '' }),
    clipboardSet: async () => ({ ok: true }),
    ...overrides,
  };
}

function createFakeWinWorkerSpawn() {
  const children: Array<{
    stdinWrites: string[];
    stdout: PassThrough;
    stdin: PassThrough;
    killed: boolean;
    exitCode: number | null;
    killSignals: string[];
    emitClose: (code?: number | null) => void;
  }> = [];

  const spawnImpl = (() => {
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      killed: boolean;
      exitCode: number | null;
      kill: (sig?: string) => boolean;
      unref: () => void;
    };
    const stdinWrites: string[] = [];
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.killed = false;
    child.exitCode = null;
    child.unref = () => {};

    const origWrite = child.stdin.write.bind(child.stdin);
    child.stdin.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      stdinWrites.push(String(chunk));
      return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof child.stdin.write;

    const killSignals: string[] = [];
    const emitClose = (code: number | null = 0) => {
      child.exitCode = code;
      child.emit('close', code);
    };
    child.kill = (sig = 'SIGTERM') => {
      child.killed = true;
      killSignals.push(sig);
      return true;
    };

    children.push({
      stdinWrites,
      stdout: child.stdout,
      stdin: child.stdin,
      get killed() {
        return child.killed;
      },
      get exitCode() {
        return child.exitCode;
      },
      killSignals,
      emitClose,
    });

    return child as unknown as ReturnType<typeof spawn>;
  }) as typeof spawn;

  return { spawnImpl, children };
}

function createFakeMcpSpawn(
  handler: (
    msg: Record<string, unknown>,
    proc: {
      stdout: PassThrough;
      kill: () => boolean;
      killed: boolean;
    },
  ) => void,
) {
  const procs: Array<{ stdout: PassThrough; killed: boolean }> = [];
  const spawnImpl = (() => {
    const proc = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => boolean;
      killed: boolean;
    };
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      queueMicrotask(() => proc.emit('exit', 0, 'SIGTERM'));
      return true;
    };
    procs.push(proc);

    let buf = '';
    proc.stdin.on('data', (chunk) => {
      buf += String(chunk);
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
        if (!line) continue;
        handler(JSON.parse(line) as Record<string, unknown>, proc);
      }
    });
    return proc as unknown as ReturnType<typeof spawn>;
  }) as typeof spawn;

  return { spawnImpl, procs };
}

describe('box & CUA hardening (wave 21D)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function mkTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  describe('1. HostCuaExecutor abort propagation for single-shot osDriver calls', () => {
    it('aborts hanging single-shot osDriver calls promptly on timeoutMs', async () => {
      const exec = new HostCuaExecutor({
        osDriver: makeFakeOsDriver({
          screenshot: () => neverSettle(),
        }),
      });
      const res = await exec.execute('cua_screenshot', {}, 120);
      expect(res.ok).toBe(false);
      expect(res.durationMs).toBeLessThan(1_000);
      expect(res.error).toBeTruthy();
    });

    it('aborts hanging getDisplays, getPermissions, getUiTree, and executeInput on turn signal', async () => {
      for (const [action, args, overrides] of [
        ['cua_displays', {}, { getDisplays: () => neverSettle() }],
        ['cua_permissions', {}, { getPermissions: () => neverSettle() }],
        ['cua_ui_tree', {}, { getUiTree: () => neverSettle() }],
        ['cua_click', { x: 10, y: 20 }, { executeInput: () => neverSettle() }],
        ['cua_clipboard_read', {}, { clipboardGet: () => neverSettle() }],
        [
          'cua_zoom',
          { x: 0, y: 0, width: 100, height: 100 },
          { cropAndScaleImage: () => neverSettle() },
        ],
        [
          'cua_ax_press',
          { title: 'OK' },
          { axPress: () => neverSettle() },
        ],
      ] as Array<[string, Record<string, unknown>, Partial<HostOsDriver>]>) {
        const exec = new HostCuaExecutor({ osDriver: makeFakeOsDriver(overrides) });
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(new Error('turn aborted')), 30);
        const res = await exec.execute(action, args, 15_000, { signal: ac.signal });
        clearTimeout(timer);
        expect(res.ok).toBe(false);
        expect(res.durationMs).toBeLessThan(1_000);
        expect(res.error).toMatch(/turn aborted|aborted/i);
      }
    });

    it('aborts hanging cua_observe (even inside catchable getActiveWindow) on cua_emergency_stop', async () => {
      const exec = new HostCuaExecutor({
        osDriver: makeFakeOsDriver({
          getActiveWindow: () => neverSettle(),
        }),
      });
      const pending = exec.execute('cua_observe', {}, 15_000);
      await new Promise((r) => setTimeout(r, 25));
      const stopRes = await exec.execute('cua_emergency_stop', {});
      expect(stopRes.ok).toBe(true);

      const obsRes = await pending;
      expect(obsRes.ok).toBe(false);
      expect(obsRes.durationMs).toBeLessThan(1_000);
    });

    it('propagates signal to callTryCuaDriver and aborts even if driver ignores signal', async () => {
      let receivedSignal: AbortSignal | undefined;
      const exec = new HostCuaExecutor({
        osDriver: makeFakeOsDriver({
          hasTryCuaDriver: true,
          callTryCuaDriver: (_tool, _args, opts) => {
            receivedSignal = opts?.signal;
            return neverSettle();
          },
        }),
      });
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error('stop driver')), 25);
      const res = await exec.execute('cua_driver_call', { tool: 'list_windows' }, 15_000, {
        signal: ac.signal,
      });
      expect(receivedSignal).toBeDefined();
      expect(receivedSignal?.aborted).toBe(true);
      expect(res.ok).toBe(false);
      expect(res.durationMs).toBeLessThan(1_000);
    });
  });

  describe('2. WindowsCuaWorkerClient ensureStarted/dispose concurrency race', () => {
    it('rejects both spawner and concurrent joiner cleanly if disposed while readyPromise is pending', async () => {
      const { spawnImpl, children } = createFakeWinWorkerSpawn();
      const worker = new WindowsCuaWorkerClient('powershell', 0, spawnImpl);

      const p1 = worker.call({ cmd: 'displays' }, 5_000);
      const p2 = worker.call({ cmd: 'activeWindow' }, 5_000);

      expect(children).toHaveLength(1);
      worker.dispose();

      await expect(p1).rejects.toThrow(/disposed/i);
      await expect(p2).rejects.toThrow(/disposed/i);
      expect(children[0]!.killed).toBe(true);
      // Only the bootstrap script was written; neither command payload was sent.
      expect(children[0]!.stdinWrites).toHaveLength(1);
    });

    it('throws cleanly in both paths when ready resolves just before dispose runs', async () => {
      const { spawnImpl, children } = createFakeWinWorkerSpawn();
      const worker = new WindowsCuaWorkerClient('powershell', 0, spawnImpl);

      const p1 = worker.call({ cmd: 'displays' }, 5_000);
      const p2 = worker.call({ cmd: 'activeWindow' }, 5_000);

      // Emit ready line and immediately dispose synchronously before microtask continuations run.
      children[0]!.stdout.push('{"ready":true}\n');
      worker.dispose();

      await expect(p1).rejects.toThrow(/disposed/i);
      await expect(p2).rejects.toThrow(/disposed/i);
      expect(children[0]!.killed).toBe(true);
      expect(children[0]!.stdinWrites).toHaveLength(1);

      // Subsequent call after dispose respawns cleanly and succeeds.
      const p3 = worker.call({ cmd: 'displays' }, 5_000);
      expect(children).toHaveLength(2);
      children[1]!.stdout.push('{"ready":true}\n');
      await new Promise((r) => setTimeout(r, 15));
      children[1]!.stdout.push('{"ok":true,"id":1,"displays":[]}\n');
      await expect(p3).resolves.toMatchObject({ ok: true, displays: [] });
      worker.dispose();
    });
  });

  describe('3. local/files writeFileChunk symlink TOCTOU and EISDIR handling', () => {
    it('maps directory and symlink targets cleanly to BoxdError(403, path_forbidden) without leaking EISDIR', async () => {
      const tmpDir = mkTmpDir('rokbot-files-w21-');
      const wsDir = path.join(tmpDir, 'ws');
      const homeDir = path.join(tmpDir, 'home');
      const dataDir = path.join(tmpDir, 'data');
      fs.mkdirSync(path.join(wsDir, 'sub-dir'), { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });

      const client = new HostLocalBoxClient({
        agentId: 'main',
        workspaceRoot: wsDir,
        agentHomeDir: homeDir,
        allowedRoots: [wsDir, homeDir],
        fullFs: false,
        guiEnabled: false,
        vncAvailable: false,
        blockedPaths: [],
        hostDataDir: dataDir,
      });

      const payload = Buffer.from('abc', 'utf8');
      const sha = crypto.createHash('sha256').update(payload).digest('hex');

      // Directory target with needsBaseCopy=true (truncate=false, final=true, fileSha256)
      await expect(
        client.writeFileChunk({
          path: '/workspace/sub-dir',
          offset: 0,
          data: payload.toString('base64'),
          truncate: false,
          final: true,
          fileSha256: sha,
        }),
      ).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });

      // Directory target with truncate=true, final=true, fileSha256
      await expect(
        client.writeFileChunk({
          path: '/workspace/sub-dir',
          offset: 0,
          data: payload.toString('base64'),
          truncate: true,
          final: true,
          fileSha256: sha,
        }),
      ).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });

      // Directory target in non-final branch
      await expect(
        client.writeFileChunk({
          path: '/workspace/sub-dir',
          offset: 0,
          data: payload.toString('base64'),
        }),
      ).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });

      expect(fs.readdirSync(wsDir)).toEqual(['sub-dir']);

      if (process.platform !== 'win32') {
        const realFile = path.join(wsDir, 'real.txt');
        const linkFile = path.join(wsDir, 'link.txt');
        fs.writeFileSync(realFile, 'base-', 'utf8');
        fs.symlinkSync(realFile, linkFile);

        const directPaths = {
          resolvePath: (input: string) => path.resolve(wsDir, input),
          resolveWorkspaceFile: (input: string) => path.resolve(wsDir, input),
        };
        await expect(
          writeFileChunk(directPaths, {
            path: 'link.txt',
            offset: 5,
            data: payload.toString('base64'),
            final: true,
            fileSha256: sha,
          }),
        ).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });

        await expect(
          client.writeFileChunk({
            path: '/workspace/link.txt',
            offset: 5,
            data: payload.toString('base64'),
            final: true,
            fileSha256: sha,
            workspaceOnly: true,
          }),
        ).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });
        expect(fs.readFileSync(realFile, 'utf8')).toBe('base-');
      }
    });

    it('uses fd-based base copy with resolveWorkspaceFile(resolved, baseFd) and catches inode/symlink swap TOCTOU', async () => {
      const tmpDir = mkTmpDir('rokbot-files-toctou-w21-');
      const target = path.join(tmpDir, 'target.txt');
      fs.writeFileSync(target, 'hello-', 'utf8');

      const resolveWorkspaceFile = vi.fn((input: string) => path.resolve(tmpDir, input));
      const paths = {
        resolvePath: (input: string) => path.resolve(tmpDir, input),
        resolveWorkspaceFile,
      };

      const append = Buffer.from('world', 'utf8');
      const fullSha = crypto.createHash('sha256').update(Buffer.from('hello-world', 'utf8')).digest('hex');

      // 1. Successful needsBaseCopy verifies resolveWorkspaceFile(resolved, baseFd) was invoked with numeric fd
      const okRes = await writeFileChunk(paths, {
        path: 'target.txt',
        offset: 6,
        data: append.toString('base64'),
        final: true,
        fileSha256: fullSha,
        workspaceOnly: true,
      });
      expect(okRes.fileSha256).toBe(fullSha);
      expect(fs.readFileSync(target, 'utf8')).toBe('hello-world');
      expect(
        resolveWorkspaceFile.mock.calls.some(
          ([p, fd]) => path.basename(String(p)) === 'target.txt' && typeof fd === 'number',
        ),
      ).toBe(true);

      // 2. Simulate inode swap between preTargetSt (lstat) and openNoFollow(resolved) -> handle.stat() (baseFd)
      const realPromisesOpen = fs.promises.open.bind(fs.promises);
      let openCount = 0;
      const openStatSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (p, flags, mode) => {
        openCount += 1;
        const handle = await realPromisesOpen(p, flags, mode);
        // Call #1 opens stagingPath, call #2 opens resolved for baseFd
        if (openCount === 2) {
          vi.spyOn(handle, 'stat').mockResolvedValueOnce({
            isFile: () => true,
            dev: 999999,
            ino: 999999,
            size: 11,
          } as unknown as fs.Stats);
        }
        return handle;
      });

      await expect(
        writeFileChunk(paths, {
          path: 'target.txt',
          offset: 6,
          data: append.toString('base64'),
          final: true,
          fileSha256: fullSha,
        }),
      ).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });
      openStatSpy.mockRestore();
      expect(fs.readdirSync(tmpDir)).toEqual(['target.txt']);

      // 3. Simulate non-regular file returned on baseFd handle.stat()
      openCount = 0;
      const nonFileSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (p, flags, mode) => {
        openCount += 1;
        const handle = await realPromisesOpen(p, flags, mode);
        if (openCount === 2) {
          vi.spyOn(handle, 'stat').mockResolvedValueOnce({
            isFile: () => false,
            dev: 1,
            ino: 1,
            size: 0,
          } as unknown as fs.Stats);
        }
        return handle;
      });

      await expect(
        writeFileChunk(paths, {
          path: 'target.txt',
          offset: 6,
          data: append.toString('base64'),
          final: true,
          fileSha256: fullSha,
        }),
      ).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });
      nonFileSpy.mockRestore();
      expect(fs.readdirSync(tmpDir)).toEqual(['target.txt']);

      // 4. Simulate symlink swapped in right before openNoFollow(resolved) (ELOOP)
      openCount = 0;
      const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (p, flags, mode) => {
        openCount += 1;
        // Call #1 opens stagingPath, call #2 opens resolved for baseFd
        if (openCount === 2) {
          throw Object.assign(new Error('ELOOP: too many symbolic links encountered'), { code: 'ELOOP' });
        }
        return realPromisesOpen(p, flags, mode);
      });

      await expect(
        writeFileChunk(paths, {
          path: 'target.txt',
          offset: 6,
          data: append.toString('base64'),
          final: true,
          fileSha256: fullSha,
        }),
      ).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });
      openSpy.mockRestore();
      expect(fs.readdirSync(tmpDir)).toEqual(['target.txt']);
    });
  });

  describe('4. Bounded stdoutBuf in MacOsCuaDaemonClient and TryCuaDriverClient', () => {
    it('TryCuaDriverClient rejects pending calls and kills child when stdout overflows 16 MiB', async () => {
      let callCount = 0;
      const { spawnImpl, procs } = createFakeMcpSpawn((msg, proc) => {
        if (msg.method === 'initialize') {
          proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } })}\n`);
        } else if (msg.method === 'tools/list') {
          proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list_windows' }] } })}\n`);
        } else if (msg.method === 'tools/call') {
          callCount += 1;
          if (callCount === 1) {
            // Flood stdout with > 16 MiB of unterminated garbage
            const chunk = 'x'.repeat(2 * 1024 * 1024);
            for (let i = 0; i < 9; i += 1) {
              proc.stdout.write(chunk);
            }
          } else {
            proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok' }] } })}\n`);
          }
        }
      });

      const client = new TryCuaDriverClient('/fake/cua-driver', { spawnImpl });
      try {
        await expect(client.callTool('list_windows', {})).rejects.toThrow(/stdout buffer exceeded/i);
        expect(procs[0]!.killed).toBe(true);

        // Next call spawns a new child and succeeds cleanly
        const okRes = await client.callTool('list_windows', {});
        expect(okRes.ok).toBe(true);
        expect(okRes.text).toBe('ok');
        expect(procs).toHaveLength(2);
      } finally {
        client.dispose();
      }
    });

    it('TryCuaDriverClient rejects ensureReady when handshake stdout overflows 16 MiB', async () => {
      const { spawnImpl, procs } = createFakeMcpSpawn((msg, proc) => {
        if (msg.method === 'initialize') {
          proc.stdout.write('z'.repeat(16 * 1024 * 1024 + 64));
        }
      });

      const client = new TryCuaDriverClient('/fake/cua-driver', { spawnImpl });
      try {
        await expect(client.ensureReady()).rejects.toThrow(/stdout buffer exceeded/i);
        expect(procs[0]!.killed).toBe(true);
      } finally {
        client.dispose();
      }
    });

    it('MacOsCuaDaemonClient rejects pending calls and kills daemon when stdout overflows 16 MiB', async () => {
      if (process.platform === 'win32') return;

      const tmpDir = mkTmpDir('rokbot-mac-daemon-overflow-');
      const markerFile = path.join(tmpDir, 'runs.txt');
      const helperScript = path.join(tmpDir, 'fake-cua-helper.mjs');
      fs.writeFileSync(
        helperScript,
        [
          `#!${process.execPath}`,
          'import fs from "node:fs";',
          `const marker = ${JSON.stringify(markerFile)};`,
          'const count = fs.existsSync(marker) ? Number(fs.readFileSync(marker, "utf8")) + 1 : 1;',
          'fs.writeFileSync(marker, String(count));',
          'let buf = "";',
          'process.stdin.setEncoding("utf8");',
          'process.stdin.on("data", (chunk) => {',
          '  buf += chunk;',
          '  let nl = buf.indexOf("\\n");',
          '  while (nl !== -1) {',
          '    const line = buf.slice(0, nl).trim();',
          '    buf = buf.slice(nl + 1);',
          '    nl = buf.indexOf("\\n");',
          '    if (!line) continue;',
          '    const req = JSON.parse(line);',
          '    if (count === 1) {',
          '      const big = "x".repeat(2 * 1024 * 1024);',
          '      for (let i = 0; i < 9; i++) process.stdout.write(big);',
          '    } else {',
          '      process.stdout.write(JSON.stringify({ ok: true, id: req.id }) + "\\n");',
          '    }',
          '  }',
          '});',
        ].join('\n'),
        { mode: 0o755 },
      );

      const daemon = new MacOsCuaDaemonClient(helperScript, 5_000);
      try {
        await expect(daemon.call('ping', {}, 5_000)).rejects.toThrow(/stdout buffer exceeded/i);
        // Subsequent call spawns a fresh daemon process and succeeds
        await expect(daemon.call('ping', {}, 5_000)).resolves.toMatchObject({ ok: true });
      } finally {
        daemon.dispose();
      }
    });
  });
});
