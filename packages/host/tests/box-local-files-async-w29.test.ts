import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import {
  listFiles,
  mkdir,
  readFileChunk,
  removeFile,
  statFile,
  writeFileChunk,
} from '../src/box/local/files.js';
import { createHostServer } from '../src/server/app.js';

describe('Wave 29: async box/local/files & batch-files (fs.promises)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  function mkTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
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

  function setupBatchServer() {
    const dir = mkTmpDir('rokbot-w29-batch-');
    const root = path.join(dir, 'workspace');
    fs.mkdirSync(root, { recursive: true });
    const server = createHostServer({
      dataDir: dir,
      port: 0,
      forceDemoLlm: true,
      boxMode: 'host',
      hostBoxGuiEnabled: false,
      hostBoxWorkspaceDir: root,
      hostBoxFullFs: false,
      hostBoxAllowedRoots: [root],
    });
    cleanups.push(async () => {
      await server.stop();
    });
    const { id: userId } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    return { dir, root, server, userId, runner: server.kernel.tools };
  }

  it('executes statFile, listFiles, readFileChunk, writeFileChunk, mkdir, and removeFile with zero fs.*Sync calls', async () => {
    const dir = mkTmpDir('rokbot-w29-direct-');
    const paths = {
      resolvePath: (input: string) => path.resolve(dir, input),
      resolveWorkspaceFile: (input: string) => path.resolve(dir, input),
    };

    const syncSpies = {
      readdirSync: vi.spyOn(fs, 'readdirSync'),
      readSync: vi.spyOn(fs, 'readSync'),
      writeSync: vi.spyOn(fs, 'writeSync'),
      lstatSync: vi.spyOn(fs, 'lstatSync'),
      statSync: vi.spyOn(fs, 'statSync'),
      fstatSync: vi.spyOn(fs, 'fstatSync'),
      openSync: vi.spyOn(fs, 'openSync'),
      closeSync: vi.spyOn(fs, 'closeSync'),
      renameSync: vi.spyOn(fs, 'renameSync'),
      mkdirSync: vi.spyOn(fs, 'mkdirSync'),
      unlinkSync: vi.spyOn(fs, 'unlinkSync'),
      rmSync: vi.spyOn(fs, 'rmSync'),
      existsSync: vi.spyOn(fs, 'existsSync'),
      ftruncateSync: vi.spyOn(fs, 'ftruncateSync'),
    };

    await expect(mkdir(paths, 'sub/nested', true)).resolves.toEqual({ ok: true });

    const payload = Buffer.from('async-file-content-123', 'utf8');
    const fileSha = crypto.createHash('sha256').update(payload).digest('hex');
    const writeRes = await writeFileChunk(paths, {
      path: 'sub/nested/hello.txt',
      offset: 0,
      data: payload.toString('base64'),
      truncate: true,
      final: true,
      fileSha256: fileSha,
    });
    expect(writeRes).toMatchObject({
      path: 'sub/nested/hello.txt',
      written: payload.length,
      size: payload.length,
      fileSha256: fileSha,
    });

    const statRes = await statFile(paths, 'sub/nested/hello.txt', true);
    expect(statRes).toMatchObject({
      exists: true,
      type: 'file',
      size: payload.length,
      sha256: fileSha,
    });

    const listRes = await listFiles(paths, 'sub/nested', false);
    expect((listRes.entries as Array<{ name: string; type: string }>).map((e) => [e.name, e.type])).toEqual([
      ['hello.txt', 'file'],
    ]);

    const readRes = await readFileChunk(paths, 'sub/nested/hello.txt', 0, 1024, false);
    expect(Buffer.from(readRes.data, 'base64').toString('utf8')).toBe('async-file-content-123');
    expect(readRes.eof).toBe(true);
    expect(readRes.sha256).toBe(fileSha);

    await expect(removeFile(paths, [dir], 'sub/nested/hello.txt', false, false)).resolves.toEqual({ ok: true });
    await expect(statFile(paths, 'sub/nested/hello.txt', false)).resolves.toEqual({
      path: 'sub/nested/hello.txt',
      exists: false,
    });

    for (const [name, spy] of Object.entries(syncSpies)) {
      expect(spy, `Expected fs.${name} not to be called`).not.toHaveBeenCalled();
    }
  });

  it('runs concurrent listFiles (>16 entries) and readFileChunk on HostLocalBoxClient without sync I/O', async () => {
    const tmpDir = mkTmpDir('rokbot-w29-concurrent-');
    const { wsDir, client } = createBoxClient(tmpDir);

    const bulkDir = path.join(wsDir, 'bulk');
    fs.mkdirSync(bulkDir, { recursive: true });
    fs.writeFileSync(path.join(bulkDir, '.hidden'), 'secret-dot', 'utf8');
    const expectedNames: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const name = `file-${String(i).padStart(2, '0')}.txt`;
      expectedNames.push(name);
      fs.writeFileSync(path.join(bulkDir, name), `payload-${i}`, 'utf8');
    }

    const readdirSyncSpy = vi.spyOn(fs, 'readdirSync');
    const readSyncSpy = vi.spyOn(fs, 'readSync');
    const writeSyncSpy = vi.spyOn(fs, 'writeSync');
    const openSyncSpy = vi.spyOn(fs, 'openSync');
    const renameSyncSpy = vi.spyOn(fs, 'renameSync');

    const [listedNoHidden, listedHidden, ...chunks] = await Promise.all([
      client.listFiles('/workspace/bulk', false),
      client.listFiles('/workspace/bulk', true),
      ...expectedNames.slice(0, 12).map((name) => client.readFileChunk(`/workspace/bulk/${name}`, 0, 1024)),
    ]);

    expect((listedNoHidden.entries as Array<{ name: string }>).map((e) => e.name)).toEqual(expectedNames);
    expect((listedHidden.entries as Array<{ name: string }>).map((e) => e.name)).toEqual([
      '.hidden',
      ...expectedNames,
    ]);
    chunks.forEach((chunk, idx) => {
      expect(Buffer.from(chunk.data, 'base64').toString('utf8')).toBe(`payload-${idx}`);
      expect(chunk.eof).toBe(true);
    });

    expect(readdirSyncSpy).not.toHaveBeenCalled();
    expect(readSyncSpy).not.toHaveBeenCalled();
    expect(writeSyncSpy).not.toHaveBeenCalled();
    expect(openSyncSpy).not.toHaveBeenCalled();
    expect(renameSyncSpy).not.toHaveBeenCalled();
  });

  it('preserves symlink/traversal rejection, atomic staging rollback, and unlinkSymlink semantics', async () => {
    if (process.platform === 'win32') return;

    const tmpDir = mkTmpDir('rokbot-w29-sec-');
    const { wsDir, outsideDir, client } = createBoxClient(tmpDir);

    const outsideFile = path.join(outsideDir, 'outside.txt');
    fs.writeFileSync(outsideFile, 'outside-untouched', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'real.txt'), 'original', 'utf8');
    fs.symlinkSync(outsideFile, path.join(wsDir, 'escape-link.txt'));
    fs.symlinkSync(path.join(wsDir, 'real.txt'), path.join(wsDir, 'local-link.txt'));

    // readFileChunk rejects symlinks (workspaceOnly=true, escaping symlink, and direct files.ts symlink)
    const directPaths = {
      resolvePath: (input: string) => path.resolve(wsDir, input),
      resolveWorkspaceFile: (input: string) => path.resolve(wsDir, input),
    };
    await expect(readFileChunk(directPaths, 'local-link.txt', 0, 64, false)).rejects.toMatchObject({
      status: 403,
      code: 'path_forbidden',
    });
    await expect(client.readFileChunk('/workspace/local-link.txt', 0, 64, true)).rejects.toMatchObject({
      status: 403,
      code: 'path_forbidden',
    });
    await expect(client.readFileChunk('/workspace/escape-link.txt', 0, 64, false)).rejects.toMatchObject({
      status: 403,
      code: 'path_forbidden',
    });
    await expect(client.readFileChunk('/workspace/../outside/outside.txt', 0, 64, false)).rejects.toMatchObject({
      status: 403,
      code: 'path_forbidden',
    });

    // writeFileChunk rejects symlink target and cleans up .part on checksum mismatch
    await expect(
      writeFileChunk(directPaths, {
        path: 'local-link.txt',
        offset: 0,
        data: Buffer.from('overwrite').toString('base64'),
        truncate: true,
        final: true,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });
    await expect(
      client.writeFileChunk({
        path: '/workspace/local-link.txt',
        offset: 0,
        data: Buffer.from('overwrite').toString('base64'),
        truncate: true,
        final: true,
        workspaceOnly: true,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });
    expect(fs.readFileSync(path.join(wsDir, 'real.txt'), 'utf8')).toBe('original');

    await expect(
      client.writeFileChunk({
        path: '/workspace/real.txt',
        offset: 0,
        data: Buffer.from('bad-hash').toString('base64'),
        truncate: true,
        final: true,
        fileSha256: 'f'.repeat(64),
      }),
    ).rejects.toMatchObject({ status: 409, code: 'checksum_mismatch' });
    expect(fs.readFileSync(path.join(wsDir, 'real.txt'), 'utf8')).toBe('original');
    expect(fs.readdirSync(wsDir).filter((n) => n.endsWith('.part'))).toEqual([]);

    // removeFile unlinks symlink without touching outside target
    await expect(client.removeFile('/workspace/escape-link.txt', false, false)).resolves.toEqual({ ok: true });
    expect(fs.lstatSync(path.join(wsDir, 'escape-link.txt'), { throwIfNoEntry: false })).toBeUndefined();
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('outside-untouched');

    // removeFile rejects allowed root itself
    await expect(client.removeFile('/workspace', true, false)).rejects.toMatchObject({
      status: 403,
      code: 'path_forbidden',
    });
  });

  it('batch-files (box_read_files & box_apply_edits) uses async fs.promises, parallelizes staging reads, and detects conflicts without sync FS calls', async () => {
    const { dir, root, runner, userId, server } = setupBatchServer();
    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, 'outside-secret', 'utf8');
    for (let i = 0; i < 5; i += 1) {
      fs.writeFileSync(path.join(root, `f${i}.txt`), `init-${i}`, 'utf8');
    }
    if (process.platform !== 'win32') {
      fs.symlinkSync(outside, path.join(root, 'sym.txt'));
    }

    const readdirSyncSpy = vi.spyOn(fs, 'readdirSync');
    const readSyncSpy = vi.spyOn(fs, 'readSync');
    const writeSyncSpy = vi.spyOn(fs, 'writeSync');
    const openSyncSpy = vi.spyOn(fs, 'openSync');
    const renameSyncSpy = vi.spyOn(fs, 'renameSync');
    const lstatSyncSpy = vi.spyOn(fs, 'lstatSync');
    const lstatPromiseSpy = vi.spyOn(fs.promises, 'lstat');

    const readRes = await runner.execute('main', userId, 'box_read_files', {
      paths: ['f0.txt', 'f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', ...(process.platform !== 'win32' ? ['sym.txt'] : [])],
    });
    expect(readRes.isError).toBeFalsy();
    const readFiles = (readRes.output as { files: Array<{ path: string; ok: boolean; content?: string }> }).files;
    expect(readFiles.slice(0, 5).map((f) => [f.path, f.ok, f.content])).toEqual([
      ['f0.txt', true, 'init-0'],
      ['f1.txt', true, 'init-1'],
      ['f2.txt', true, 'init-2'],
      ['f3.txt', true, 'init-3'],
      ['f4.txt', true, 'init-4'],
    ]);
    if (process.platform !== 'win32') {
      expect(readFiles[5]).toMatchObject({ path: 'sym.txt', ok: false });
    }

    // Track concurrent readFileChunk execution during stageEdits across disjoint files
    let inFlightReads = 0;
    let peakReads = 0;
    const origReadChunk = HostLocalBoxClient.prototype.readFileChunk;
    vi.spyOn(HostLocalBoxClient.prototype, 'readFileChunk').mockImplementation(async function (
      this: HostLocalBoxClient,
      filePath,
      offset,
      length,
      workspaceOnly,
    ) {
      inFlightReads += 1;
      peakReads = Math.max(peakReads, inFlightReads);
      await new Promise((r) => setTimeout(r, 15));
      try {
        return await origReadChunk.call(this, filePath, offset, length, workspaceOnly);
      } finally {
        inFlightReads -= 1;
      }
    });

    const editRes = await runner.execute(
      'main',
      userId,
      'box_apply_edits',
      {
        edits: [
          { path: 'f0.txt', oldString: 'init-0', newString: 'next-0' },
          { path: 'f1.txt', oldString: 'init-1', newString: 'next-1' },
          { path: 'f2.txt', oldString: 'init-2', newString: 'next-2' },
          { path: 'f0.txt', oldString: 'next-0', newString: 'final-0' },
        ],
      },
      { requestId: 'w29-parallel-stage' },
    );
    expect(editRes.isError).toBeFalsy();
    expect(peakReads).toBe(3);
    expect(fs.readFileSync(path.join(root, 'f0.txt'), 'utf8')).toBe('final-0');
    expect(fs.readFileSync(path.join(root, 'f1.txt'), 'utf8')).toBe('next-1');
    expect(fs.readFileSync(path.join(root, 'f2.txt'), 'utf8')).toBe('next-2');

    // statExact uses fs.promises.lstat(..., { bigint: true }) rather than fs.lstatSync(..., { bigint: true })
    expect(lstatPromiseSpy.mock.calls.some(([, opts]) => (opts as { bigint?: boolean } | undefined)?.bigint === true)).toBe(true);
    expect(lstatSyncSpy.mock.calls.some(([, opts]) => (opts as { bigint?: boolean } | undefined)?.bigint === true)).toBe(false);

    // Concurrent external modification between writes triggers CONFLICT and deterministic rollback
    const origWriteChunk = HostLocalBoxClient.prototype.writeFileChunk;
    vi.spyOn(HostLocalBoxClient.prototype, 'writeFileChunk').mockImplementation(async function (
      this: HostLocalBoxClient,
      args,
    ) {
      const res = await origWriteChunk.call(this, args);
      if (args.path === fs.realpathSync(path.join(root, 'f0.txt'))) {
        fs.writeFileSync(path.join(root, 'f1.txt'), 'ext-1!', 'utf8');
      }
      return res;
    });

    const conflictRes = await runner.execute(
      'main',
      userId,
      'box_apply_edits',
      {
        edits: [
          { path: 'f0.txt', content: 'conflict-0' },
          { path: 'f1.txt', content: 'conflict-1' },
        ],
      },
      { requestId: 'w29-conflict' },
    );
    expect(conflictRes).toMatchObject({
      isError: true,
      output: {
        ok: false,
        code: 'CONFLICT',
        rolledBack: ['f0.txt'],
        rollbackFailed: [],
      },
    });
    expect(fs.readFileSync(path.join(root, 'f0.txt'), 'utf8')).toBe('final-0');
    expect(fs.readFileSync(path.join(root, 'f1.txt'), 'utf8')).toBe('ext-1!');
    expect(server.db.listTurnFileSnapshotsForRequests('main', ['w29-conflict'])).toEqual([]);

    expect(readdirSyncSpy).not.toHaveBeenCalled();
    expect(readSyncSpy).not.toHaveBeenCalled();
    expect(writeSyncSpy).not.toHaveBeenCalled();
    expect(openSyncSpy).not.toHaveBeenCalled();
    expect(renameSyncSpy).not.toHaveBeenCalled();
  });

  it('serializes concurrent writeFileChunk mutations to the same path in FIFO order without torn writes', async () => {
    const tmpDir = mkTmpDir('rokbot-w29-fifo-');
    const wsDir = path.join(tmpDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const target = path.join(wsDir, 'app.json');
    const directPaths = {
      resolvePath: (input: string) => path.resolve(wsDir, input),
      resolveWorkspaceFile: (input: string) => path.resolve(wsDir, input),
    };

    const payloadV1 = Buffer.from(JSON.stringify({ version: '1.0.0', padding: 'A'.repeat(256) }), 'utf8');
    const payloadV2 = Buffer.from(JSON.stringify({ version: '2.0.0' }), 'utf8');
    const realOpen = fs.promises.open.bind(fs.promises);
    let delayFirstWrite = true;
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (p, flags, mode) => {
      const handle = await realOpen(p, flags, mode);
      if (delayFirstWrite && String(p) === target) {
        delayFirstWrite = false;
        const origWrite = handle.write.bind(handle);
        vi.spyOn(handle, 'write').mockImplementation(async (...args: Parameters<typeof handle.write>) => {
          await new Promise((r) => setTimeout(r, 40));
          return origWrite(...args);
        });
      }
      return handle;
    });

    try {
      const p1 = writeFileChunk(directPaths, {
        path: 'app.json',
        offset: 0,
        data: payloadV1.toString('base64'),
        truncate: true,
        final: true,
      });
      const p2 = writeFileChunk(directPaths, {
        path: 'app.json',
        offset: 0,
        data: payloadV2.toString('base64'),
        truncate: true,
        final: true,
      });
      await Promise.all([p1, p2]);
      expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ version: '2.0.0' });
    } finally {
      openSpy.mockRestore();
    }
  });
});
