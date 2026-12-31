import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  executeLocalMcpTool,
  resolveJailedPath,
  resolveJailedPathAsync,
} from '../src/connectors/local-mcp.js';
import { createHostServer, type HostServer } from '../src/server/app.js';
import { clearExternalServiceConfigCache } from '../src/server/external-services.js';

describe('Wave 22C: async file I/O & fs_search event-loop yield + abort propagation', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    clearExternalServiceConfigCache();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function mkTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  async function bootTestHost(opts?: { boxMode?: 'host' | 'none'; wsDir?: string }) {
    const tmpDir = mkTmpDir('rokbot-w22c-host-');
    const wsDir = opts?.wsDir ?? path.join(tmpDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
      boxMode: opts?.boxMode ?? 'host',
      hostBoxWorkspaceDir: wsDir,
      hostBoxAllowedRoots: [wsDir],
      hostBoxGuiEnabled: false,
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
    });
    return { tmpDir, wsDir, server, admin };
  }

  it('resolveJailedPathAsync enforces jail/symlink guards while preserving sync resolveJailedPath export', async () => {
    const root = mkTmpDir('rokbot-w22c-jail-');
    const jail = path.join(root, 'jail');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(jail, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const insideFile = path.join(jail, 'ok.txt');
    const outsideFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(insideFile, 'ok', 'utf8');
    fs.writeFileSync(outsideFile, 'secret', 'utf8');
    fs.symlinkSync(outsideFile, path.join(jail, 'link-file.txt'));
    fs.symlinkSync(outside, path.join(jail, 'link-dir'));

    expect(resolveJailedPath(jail, 'ok.txt')).toBe(fs.realpathSync(insideFile));
    await expect(resolveJailedPathAsync(jail, 'ok.txt')).resolves.toBe(fs.realpathSync(insideFile));
    await expect(resolveJailedPathAsync(jail, '../outside/secret.txt')).rejects.toThrow(/traversal/i);
    await expect(resolveJailedPathAsync(jail, '/etc/passwd')).rejects.toThrow(/absolute path/i);
    await expect(resolveJailedPathAsync(jail, 'link-file.txt')).rejects.toThrow(/Symlink escape/i);
    await expect(resolveJailedPathAsync(jail, 'link-dir/nested.txt', true)).rejects.toThrow(/Symlink parent escape/i);
  });

  it('executes local-mcp filesystem tools via fs.promises without blocking sync fs calls', async () => {
    const ws = mkTmpDir('rokbot-w22c-mcp-');

    const writeSyncSpy = vi.spyOn(fs, 'writeFileSync');
    const appendSyncSpy = vi.spyOn(fs, 'appendFileSync');
    const readSyncSpy = vi.spyOn(fs, 'readFileSync');
    const readdirSyncSpy = vi.spyOn(fs, 'readdirSync');
    const openSyncSpy = vi.spyOn(fs, 'openSync');
    const fdReadSyncSpy = vi.spyOn(fs, 'readSync');

    const writeRes = await executeLocalMcpTool({
      presetId: 'mcp-filesystem',
      toolName: 'fs_write_file',
      args: { path: 'sub/note.txt', content: 'alpha\n' },
      config: { rootDir: ws },
      defaultWorkspaceDir: ws,
    });
    expect(writeRes.isError).toBeFalsy();

    const appendRes = await executeLocalMcpTool({
      presetId: 'mcp-filesystem',
      toolName: 'fs_write_file',
      args: { path: 'sub/note.txt', content: 'beta-needle\n', append: true },
      config: { rootDir: ws },
      defaultWorkspaceDir: ws,
    });
    expect(appendRes.isError).toBeFalsy();

    const listRes = await executeLocalMcpTool({
      presetId: 'mcp-filesystem',
      toolName: 'fs_list_dir',
      args: { path: 'sub' },
      config: { rootDir: ws },
      defaultWorkspaceDir: ws,
    });
    expect((listRes.output as { entries: Array<{ name: string }> }).entries.map((e) => e.name)).toEqual([
      'note.txt',
    ]);

    const readRes = await executeLocalMcpTool({
      presetId: 'mcp-filesystem',
      toolName: 'fs_read_file',
      args: { path: 'sub/note.txt', maxBytes: 64 },
      config: { rootDir: ws },
      defaultWorkspaceDir: ws,
    });
    expect((readRes.output as { content: string }).content).toBe('alpha\nbeta-needle\n');

    const searchRes = await executeLocalMcpTool({
      presetId: 'mcp-filesystem',
      toolName: 'fs_search',
      args: { query: 'beta-needle' },
      config: { rootDir: ws },
      defaultWorkspaceDir: ws,
    });
    expect((searchRes.output as { matches: Array<{ path: string; line?: number }> }).matches).toEqual([
      { path: path.join('sub', 'note.txt'), line: 2, preview: 'beta-needle' },
    ]);

    expect(writeSyncSpy).not.toHaveBeenCalled();
    expect(appendSyncSpy).not.toHaveBeenCalled();
    expect(readSyncSpy).not.toHaveBeenCalled();
    expect(readdirSyncSpy).not.toHaveBeenCalled();
    expect(openSyncSpy).not.toHaveBeenCalled();
    expect(fdReadSyncSpy).not.toHaveBeenCalled();
  });

  it('fs_search yields periodically to the event loop so concurrent timers/heartbeats make progress', async () => {
    const ws = mkTmpDir('rokbot-w22c-yield-');
    for (let d = 0; d < 4; d++) {
      const sub = path.join(ws, `dir-${d}`);
      fs.mkdirSync(sub, { recursive: true });
      for (let f = 0; f < 40; f++) {
        fs.writeFileSync(
          path.join(sub, `file-${f}.txt`),
          d === 3 && f === 39 ? 'target-needle-last' : `line-${d}-${f}\n`,
          'utf8',
        );
      }
    }

    let immediateTicks = 0;
    let scanning = true;
    const pump = () => {
      if (!scanning) return;
      immediateTicks += 1;
      setImmediate(pump);
    };
    setImmediate(pump);

    const res = await executeLocalMcpTool({
      presetId: 'mcp-filesystem',
      toolName: 'fs_search',
      args: { query: 'target-needle-last' },
      config: { rootDir: ws },
      defaultWorkspaceDir: ws,
    });
    scanning = false;

    expect((res.output as { matches: Array<{ path: string }> }).matches).toHaveLength(1);
    // 160 files + 4 dirs = 164 steps -> at least 5 yield boundaries at every 32 steps
    expect(immediateTicks).toBeGreaterThanOrEqual(4);
  });

  it('forwards AbortSignal from ConnectorsManager.executeTool and stops fs_search mid-scan', async () => {
    const { wsDir, server } = await bootTestHost();
    for (let i = 0; i < 150; i++) {
      fs.writeFileSync(path.join(wsDir, `item-${String(i).padStart(3, '0')}.txt`), `content-${i}`, 'utf8');
    }

    server.connectors.installConnector({
      catalogId: 'mcp-filesystem',
      config: { rootDir: wsDir },
    });

    // Pre-aborted signal fails immediately before scanning any files
    const preAc = new AbortController();
    preAc.abort(new Error('already aborted'));
    const realReadFile = fs.promises.readFile.bind(fs.promises);
    const readFileSpy = vi.spyOn(fs.promises, 'readFile');
    await expect(
      server.connectors.executeTool(
        'mcp-filesystem',
        'fs_search',
        { query: 'content-999' },
        undefined,
        preAc.signal,
      ),
    ).rejects.toThrow(/already aborted/i);
    expect(readFileSpy).not.toHaveBeenCalled();

    // Mid-scan abort cancels scan early well before reading all 150 files
    const midAc = new AbortController();
    let readsObserved = 0;
    readFileSpy.mockImplementation(((...args: Parameters<typeof fs.promises.readFile>) => {
      readsObserved += 1;
      if (readsObserved === 5) {
        midAc.abort(new Error('mid-scan stop'));
      }
      return realReadFile(...args);
    }) as typeof fs.promises.readFile);

    await expect(
      server.connectors.executeTool(
        'mcp-filesystem',
        'fs_search',
        { query: 'never-matches' },
        undefined,
        midAc.signal,
      ),
    ).rejects.toThrow(/mid-scan stop/i);

    expect(readsObserved).toBeGreaterThanOrEqual(5);
    expect(readsObserved).toBeLessThan(20);
  });

  it('TranscribeAudio uses async fs.promises.readFile and honors AbortSignal', async () => {
    const { tmpDir, server, admin } = await bootTestHost();
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const audioPath = path.join(attDir, 'voice.mp3');
    fs.writeFileSync(audioPath, Buffer.from('fake-audio-payload'));

    fs.writeFileSync(
      path.join(tmpDir, 'speech.json'),
      JSON.stringify({
        enabled: true,
        provider: 'openai',
        endpoint: 'https://stt.example.test/v1/audio/transcriptions',
        apiKey: 'sk-stt',
        model: 'whisper-1',
      }),
    );
    clearExternalServiceConfigCache();
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ text: 'async transcription ok', language: 'en' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    server.kernel.tools.setHooks({ fetchImpl: fetchSpy as unknown as typeof fetch });

    const readSyncSpy = vi.spyOn(fs, 'readFileSync');
    const readPromiseSpy = vi.spyOn(fs.promises, 'readFile');

    const okRes = await server.kernel.tools.execute('main', admin.id, 'TranscribeAudio', { path: audioPath });
    expect(okRes.isError).toBeFalsy();
    expect((okRes.output as { text: string }).text).toBe('async transcription ok');
    expect(readPromiseSpy).toHaveBeenCalledWith(fs.realpathSync(audioPath));
    expect(readSyncSpy.mock.calls.filter((c) => String(c[0]).includes('voice.mp3'))).toEqual([]);

    // Aborted signal stops before invoking STT fetch
    fetchSpy.mockClear();
    const ac = new AbortController();
    ac.abort(new Error('stt aborted'));
    await expect(
      server.kernel.tools.execute('main', admin.id, 'TranscribeAudio', { path: audioPath }, { signal: ac.signal }),
    ).rejects.toThrow(/stt aborted/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('send_file uses async copy/open/read/write loops and cleans up on abort', async () => {
    const { wsDir, server, admin } = await bootTestHost();
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });

    // 1. Local agent-storage send_file (non-image binary) avoids copyFileSync / readSync / openSync
    const payload = Buffer.from('hello-async-send-file-payload-1234567890');
    const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
    const localBin = path.join(attDir, 'report.bin');
    fs.writeFileSync(localBin, payload);

    const copySyncSpy = vi.spyOn(fs, 'copyFileSync');
    const openSyncSpy = vi.spyOn(fs, 'openSync');
    const readSyncSpy = vi.spyOn(fs, 'readSync');
    const writeSyncSpy = vi.spyOn(fs, 'writeSync');
    const copyPromiseSpy = vi.spyOn(fs.promises, 'copyFile');
    const openPromiseSpy = vi.spyOn(fs.promises, 'open');

    const localRes = await server.kernel.tools.execute('main', admin.id, 'send_file', { path: localBin });
    expect(localRes.isError).toBeFalsy();
    const localOut = localRes.output as { ok: boolean; path: string; sizeBytes: number };
    expect(localOut.ok).toBe(true);
    expect(localOut.sizeBytes).toBe(payload.length);
    const dbRow = server.db.db
      .prepare('SELECT sha256 FROM attachments WHERE file_path = ?')
      .get(localOut.path) as { sha256: string } | undefined;
    expect(dbRow?.sha256).toBe(expectedSha);
    expect(copyPromiseSpy).toHaveBeenCalled();
    expect(openPromiseSpy).toHaveBeenCalled();
    expect(copySyncSpy).not.toHaveBeenCalled();
    expect(openSyncSpy).not.toHaveBeenCalled();
    expect(readSyncSpy).not.toHaveBeenCalled();
    expect(writeSyncSpy).not.toHaveBeenCalled();

    // 2. Box chunked send_file uses async fs.promises.open + fh.write without writeSync / openSync on attachment file
    const remoteBytes = Buffer.from('chunk-one-and-chunk-two-data');
    const remotePath = path.join(wsDir, 'remote.bin');
    fs.writeFileSync(remotePath, remoteBytes);

    copyPromiseSpy.mockClear();
    openPromiseSpy.mockClear();
    openSyncSpy.mockClear();
    writeSyncSpy.mockClear();
    const boxRes = await server.kernel.tools.execute('main', admin.id, 'send_file', { path: remotePath });
    expect(boxRes.isError).toBeFalsy();
    const boxOut = boxRes.output as { ok: boolean; path: string; sizeBytes: number };
    expect(boxOut.ok).toBe(true);
    expect(boxOut.sizeBytes).toBe(remoteBytes.length);
    expect(openPromiseSpy).toHaveBeenCalledWith(boxOut.path, 'w');
    expect(openSyncSpy.mock.calls.filter((c) => String(c[0]) === boxOut.path)).toEqual([]);
    expect(writeSyncSpy).not.toHaveBeenCalled();
    expect(await fs.promises.readFile(boxOut.path)).toEqual(remoteBytes);

    // 3. Aborting box send_file cleans up partial attachment file and rejects
    const filesBefore = fs.readdirSync(attDir).length;
    const ac = new AbortController();
    const origWithRetry = server.kernel.tools.withBoxClientRetry.bind(server.kernel.tools);
    vi.spyOn(server.kernel.tools, 'withBoxClientRetry').mockImplementation(async (boxAgentId, userId, fn) => {
      return await origWithRetry(boxAgentId, userId, async (client) => {
        let calls = 0;
        const wrappedClient = Object.assign(Object.create(Object.getPrototypeOf(client)), client, {
          async readFileChunk(p: string, offset: number, length: number) {
            calls += 1;
            if (calls === 1) {
              return { data: Buffer.from('part1').toString('base64'), eof: false, size: 100 };
            }
            ac.abort(new Error('send_file aborted'));
            return { data: Buffer.from('part2').toString('base64'), eof: true, size: 10 };
          },
        });
        return await fn(wrappedClient);
      });
    });

    await expect(
      server.kernel.tools.execute('main', admin.id, 'send_file', { path: remotePath }, { signal: ac.signal }),
    ).rejects.toThrow(/send_file aborted/i);

    // Partial attachment file must be cleaned up by async error/abort handler
    await vi.waitFor(() => {
      expect(fs.readdirSync(attDir).length).toBe(filesBefore);
    });
  });
});
