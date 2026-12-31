import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess, spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import { runExec, startExecStream } from '../src/box/local/exec.js';
import { removeFile } from '../src/box/local/files.js';
import { MacOsCuaDaemonClient } from '../src/box/macos-cua-daemon.js';
import { TryCuaDriverClient } from '../src/box/trycua-driver-client.js';

describe('box stdin EPIPE resilience & symlink-safe removeFile (w19)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function mkTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function createBoxClient(tmpDir: string) {
    const wsDir = path.join(tmpDir, 'ws');
    const homeDir = path.join(tmpDir, 'home');
    const dataDir = path.join(tmpDir, 'data');
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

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
    return { wsDir, homeDir, dataDir, outsideDir, client };
  }

  it('runExec and startExecStream tolerate async stdin EPIPE when child closes stdin and exits immediately', async () => {
    const tmpDir = mkTmpDir('rokbot-exec-epipe-');
    const largeStdinB64 = Buffer.alloc(512 * 1024, 'a').toString('base64');
    const runningExecs = new Map<string, ChildProcess>();

    const res = await runExec(
      { cmd: [process.execPath, '-e', 'process.stdin.destroy(); process.exit(0);'], stdin: largeStdinB64 },
      undefined,
      {
        id: 'epipe-run-1',
        started: Date.now(),
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024,
        command: {
          cmd: process.execPath,
          args: ['-e', 'process.stdin.destroy(); process.exit(0);'],
          cwd: tmpDir,
          env: { PATH: process.env.PATH },
        },
        runningExecs,
        notifyIdle: () => {},
      },
    );
    expect(res.id).toBe('epipe-run-1');
    expect(runningExecs.size).toBe(0);

    const stream = startExecStream(
      { cmd: [process.execPath, '-e', 'process.stdin.destroy(); process.exit(0);'], stdin: largeStdinB64 },
      undefined,
      {
        id: 'epipe-stream-1',
        started: Date.now(),
        timeoutMs: 10_000,
        command: {
          cmd: process.execPath,
          args: ['-e', 'process.stdin.destroy(); process.exit(0);'],
          cwd: tmpDir,
          env: { PATH: process.env.PATH },
        },
        runningExecs,
        notifyIdle: () => {},
      },
    );
    const events: Record<string, unknown>[] = [];
    while (!stream.done || stream.queue.length > 0) {
      if (stream.queue.length > 0) {
        events.push(stream.queue.shift()!);
      } else {
        await stream.waitForEvent();
      }
    }
    expect(events.some((ev) => ev.type === 'exit')).toBe(true);
    expect(runningExecs.size).toBe(0);
  });

  it('TryCuaDriverClient attaches stdin error listener and survives async EPIPE on child crash', async () => {
    let capturedStdin: PassThrough | null = null;
    let capturedProc: EventEmitter | null = null;

    const fakeSpawn = (() => {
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
        return true;
      };
      capturedStdin = proc.stdin;
      capturedProc = proc;

      let buf = '';
      proc.stdin.on('data', (chunk) => {
        buf += String(chunk);
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          nl = buf.indexOf('\n');
          if (!line) continue;
          const msg = JSON.parse(line) as { id?: number; method?: string };
          if (msg.method === 'initialize') {
            proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } })}\n`);
          } else if (msg.method === 'tools/list') {
            proc.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'list_windows' }] } })}\n`);
          } else if (msg.method === 'tools/call') {
            queueMicrotask(() => {
              const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
              proc.stdin.emit('error', epipe);
              proc.emit('exit', 1, null);
            });
          }
        }
      });
      return proc as unknown as ReturnType<typeof spawn>;
    }) as typeof spawn;

    const client = new TryCuaDriverClient('/fake/cua-driver', { spawnImpl: fakeSpawn });
    try {
      await client.ensureReady();
      expect(capturedStdin).not.toBeNull();
      expect(capturedStdin!.listenerCount('error')).toBeGreaterThan(0);

      await expect(client.callTool('list_windows', {})).rejects.toThrow(/cua-driver mcp exited/);
      expect(capturedProc).not.toBeNull();
    } finally {
      client.dispose();
    }
  });

  it('MacOsCuaDaemonClient attaches stdin error listener and survives async EPIPE when daemon crashes', async () => {
    const tmpDir = mkTmpDir('rokbot-mac-daemon-epipe-');
    const helperScript = path.join(tmpDir, 'fake-cua-helper.mjs');
    fs.writeFileSync(
      helperScript,
      [
        `#!${process.execPath}`,
        'process.stdin.destroy();',
        'process.exit(1);',
      ].join('\n'),
      { mode: 0o755 },
    );

    // Note: on Windows a .mjs file with shebang is not directly executable by spawn,
    // so run this real-spawn daemon test on POSIX platforms where MacOsCuaDaemonClient runs.
    if (process.platform === 'win32') return;

    const daemon = new MacOsCuaDaemonClient(helperScript, 5_000);
    try {
      await expect(daemon.call('ping', { payload: 'x'.repeat(256 * 1024) }, 5_000)).rejects.toThrow(
        /macOS CUA daemon exited|EPIPE|write/i,
      );
    } finally {
      daemon.dispose();
    }
  });

  it('removeFile unlinks symlinks directly without deleting the target behind the symlink', async () => {
    if (process.platform === 'win32') return;

    const tmpDir = mkTmpDir('rokbot-symlink-rm-');
    const { wsDir, outsideDir, client } = createBoxClient(tmpDir);

    // 1. Symlink inside workspace -> file inside workspace
    const targetFile = path.join(wsDir, 'target.txt');
    const fileLink = path.join(wsDir, 'link-to-file');
    fs.writeFileSync(targetFile, 'target-survives', 'utf8');
    fs.symlinkSync(targetFile, fileLink);

    await expect(client.removeFile('/workspace/link-to-file', false, false)).resolves.toEqual({ ok: true });
    expect(fs.lstatSync(fileLink, { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('target-survives');

    // 2. Symlink inside workspace -> directory inside workspace (even with recursive=true and trailing slash)
    const targetDir = path.join(wsDir, 'real-dir');
    const nestedFile = path.join(targetDir, 'important.txt');
    const dirLink = path.join(wsDir, 'link-to-dir');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(nestedFile, 'dir-target-survives', 'utf8');
    fs.symlinkSync(targetDir, dirLink);

    await expect(client.removeFile('/workspace/link-to-dir/', true, false)).resolves.toEqual({ ok: true });
    expect(fs.lstatSync(dirLink, { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(nestedFile, 'utf8')).toBe('dir-target-survives');

    // 3. Symlink inside workspace -> file outside allowedRoots
    const outsideSecret = path.join(outsideDir, 'outside-secret.txt');
    const outsideLink = path.join(wsDir, 'outside-link');
    fs.writeFileSync(outsideSecret, 'do-not-delete-me', 'utf8');
    fs.symlinkSync(outsideSecret, outsideLink);

    await expect(client.removeFile('/workspace/outside-link', false, false)).resolves.toEqual({ ok: true });
    expect(fs.lstatSync(outsideLink, { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(outsideSecret, 'utf8')).toBe('do-not-delete-me');

    // 4. Dangling symlink inside workspace
    const danglingLink = path.join(wsDir, 'dangling-link');
    fs.symlinkSync(path.join(wsDir, 'missing-target'), danglingLink);

    await expect(client.removeFile('dangling-link', false, false)).resolves.toEqual({ ok: true });
    expect(fs.lstatSync(danglingLink, { throwIfNoEntry: false })).toBeUndefined();

    // 5. Traversal through a symlinked directory pointing outside allowedRoots must still be forbidden
    const outsideDirLink = path.join(wsDir, 'outside-dir-link');
    fs.symlinkSync(outsideDir, outsideDirLink);
    await expect(client.removeFile('/workspace/outside-dir-link/outside-secret.txt', false, false)).rejects.toMatchObject({
      status: 403,
      code: 'path_forbidden',
    });
    expect(fs.readFileSync(outsideSecret, 'utf8')).toBe('do-not-delete-me');
    // Unlinking the directory symlink itself is allowed and leaves outsideDir intact
    await expect(client.removeFile('/workspace/outside-dir-link', false, false)).resolves.toEqual({ ok: true });
    expect(fs.lstatSync(outsideDirLink, { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(outsideSecret, 'utf8')).toBe('do-not-delete-me');

    // 6. workspaceOnly=true rejects symlinks in HostLocalBoxClient, while direct removeFile unlinks if FilePaths returns a symlink
    const wsLink = path.join(wsDir, 'ws-link');
    fs.symlinkSync(targetFile, wsLink);
    await expect(client.removeFile('/workspace/ws-link', false, true)).rejects.toMatchObject({
      status: 403,
      code: 'path_forbidden',
    });
    expect(fs.lstatSync(wsLink, { throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);

    const directPaths = {
      resolvePath: (p: string) => path.resolve(wsDir, p),
      resolveWorkspaceFile: (p: string) => path.resolve(wsDir, p),
    };
    await expect(removeFile(directPaths, [wsDir], 'ws-link', false, true)).resolves.toEqual({ ok: true });
    expect(fs.lstatSync(wsLink, { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('target-survives');

    // 7. Regular file removal and allowed-root protection still behave as expected
    await expect(client.removeFile('/workspace/target.txt', false, false)).resolves.toEqual({ ok: true });
    expect(fs.existsSync(targetFile)).toBe(false);
    await expect(client.removeFile('/workspace', false, false)).rejects.toMatchObject({
      status: 403,
      code: 'path_forbidden',
    });
  });
});
