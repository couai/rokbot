import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostLocalBoxClient, type BoxClientLike } from '../src/box/host-local-box.js';
import { sha256Buffer } from '../src/kernel/engine/fs-guard.js';
import { execWebMediaCommsTool } from '../src/kernel/tools/exec-web-media-comms.js';
import { createHostServer } from '../src/server/app.js';
import { clearExternalServiceConfigCache } from '../src/server/external-services.js';
import * as vault from '../src/storage/vault.js';
import * as vaultCrypto from '../src/util/vault-crypto.js';

const MAX_BOX_FILE_BYTES = 32 * 1024 * 1024;
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  clearExternalServiceConfigCache();
  while (cleanup.length > 0) {
    await cleanup.pop()!();
  }
});

function setup(opts: { boxMode?: 'host' | 'local' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w19-'));
  const root = path.join(dir, 'workspace');
  fs.mkdirSync(root, { recursive: true });
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
    boxMode: opts.boxMode ?? 'host',
    hostBoxGuiEnabled: false,
    hostBoxWorkspaceDir: root,
  });
  cleanup.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { id: userId } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  const runner = server.kernel.tools;
  const wsFile = (rel: string) => path.join(root, rel);
  return { dir, root, server, userId, runner, wsFile };
}

describe('Tool perf and safety hardening (w19)', () => {
  it('batch-files: skips vault decryption when zero secrets exist and reads/hashes once per file in box_apply_edits', async () => {
    const { server, userId, runner, wsFile } = setup();
    fs.writeFileSync(wsFile('a.txt'), 'hello world');
    fs.writeFileSync(wsFile('b.txt'), 'alpha beta');

    const decryptSpy = vi.spyOn(vaultCrypto, 'decryptVaultSecret');
    const getEnvSpy = vi.spyOn(vault, 'getDecryptedEnvForAgent');
    const readChunkSpy = vi.spyOn(HostLocalBoxClient.prototype, 'readFileChunk');

    // 1. box_read_files with no vault secrets avoids vault decryption completely
    const readRes = await runner.execute('main', userId, 'box_read_files', {
      paths: ['a.txt', 'b.txt'],
    });
    expect(readRes.isError).toBeFalsy();
    expect(decryptSpy).not.toHaveBeenCalled();
    expect(getEnvSpy).not.toHaveBeenCalled();

    // 2. box_apply_edits reads each unique file ONCE in stageEdits (including multi-edit on same file)
    readChunkSpy.mockClear();
    const expectedSha = sha256Buffer(Buffer.from('hello world'));
    const editRes = await runner.execute('main', userId, 'box_apply_edits', {
      edits: [
        { path: 'a.txt', oldString: 'hello', newString: 'hi', expectedSha256: expectedSha },
        { path: '/workspace/a.txt', oldString: 'world', newString: 'there' },
        { path: 'b.txt', oldString: 'alpha', newString: 'gamma' },
      ],
    }, { requestId: 'req-single-read' });
    expect(editRes.isError).toBeFalsy();
    expect(readChunkSpy).toHaveBeenCalledTimes(2);
    expect(decryptSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(wsFile('a.txt'), 'utf8')).toBe('hi there');
    expect(fs.readFileSync(wsFile('b.txt'), 'utf8')).toBe('gamma beta');
    const filesOut = (editRes.output as { files: Array<{ path: string; sha256: string }> }).files;
    expect(filesOut[0]?.sha256).toBe(sha256Buffer(Buffer.from('hi there')));
    expect(filesOut[1]?.sha256).toBe(sha256Buffer(Buffer.from('gamma beta')));

    // 3. Conflict on stale expectedSha256 still rejects before any write
    const badShaRes = await runner.execute('main', userId, 'box_apply_edits', {
      edits: [{ path: 'a.txt', oldString: 'hi', newString: 'yo', expectedSha256: expectedSha }],
    });
    expect(badShaRes).toMatchObject({ isError: true, output: { ok: false, code: 'CONFLICT' } });
    expect(fs.readFileSync(wsFile('a.txt'), 'utf8')).toBe('hi there');

    // 4. Rollback still restores prior contents when a mid-batch write fails
    const origWrite = HostLocalBoxClient.prototype.writeFileChunk;
    let writeCalls = 0;
    vi.spyOn(HostLocalBoxClient.prototype, 'writeFileChunk').mockImplementation(async function (this: HostLocalBoxClient, args) {
      if (++writeCalls === 2) {
        throw new Error('simulated failure on second file');
      }
      return origWrite.call(this, args);
    });
    const rbRes = await runner.execute('main', userId, 'box_apply_edits', {
      edits: [
        { path: 'a.txt', content: 'mutated-a' },
        { path: 'b.txt', content: 'mutated-b' },
      ],
    }, { requestId: 'req-rb' });
    expect(rbRes).toMatchObject({ isError: true, output: { ok: false, rolledBack: ['a.txt'], rollbackFailed: [] } });
    expect(fs.readFileSync(wsFile('a.txt'), 'utf8')).toBe('hi there');
    expect(fs.readFileSync(wsFile('b.txt'), 'utf8')).toBe('gamma beta');

    // 5. When a vault secret IS configured, secret filtering still activates
    vault.upsertVaultSecret(server.db, {
      userId,
      name: 'W19_TOKEN',
      value: 'w19-super-secret-value',
      scope: 'agent',
      agentId: 'main',
    });
    fs.writeFileSync(wsFile('secret.txt'), 'contains w19-super-secret-value inside');
    const secRead = await runner.execute('main', userId, 'box_read_files', { paths: ['secret.txt'] });
    expect(secRead.isError).toBe(true);
    expect(decryptSpy).toHaveBeenCalled();
  });

  it('exec-box-cua box_glob: walks locally without spawning python3, prunes skip dirs, enforces symlink containment, and keeps remote fallback', async () => {
    const { dir, root, userId, runner, wsFile } = setup();

    fs.mkdirSync(wsFile('src/nested'), { recursive: true });
    fs.writeFileSync(wsFile('src/index.ts'), 'export const a = 1;');
    fs.writeFileSync(wsFile('src/nested/util.ts'), 'export const b = 2;');

    // Pruned dirs
    for (const skip of ['.git', 'node_modules', 'dist', '.next']) {
      fs.mkdirSync(wsFile(`${skip}/sub`), { recursive: true });
      fs.writeFileSync(wsFile(`${skip}/sub/ignored.ts`), 'ignored');
    }

    // Outside symlink and symlink loop
    const outsideDir = path.join(dir, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'escape.ts'), 'secret');
    fs.symlinkSync(path.join(outsideDir, 'escape.ts'), wsFile('src/escape-link.ts'));
    fs.symlinkSync(outsideDir, wsFile('src/escape-dir'), 'dir');
    fs.symlinkSync(wsFile('src'), wsFile('src/nested/loop'), 'dir');

    const execSpy = vi.spyOn(HostLocalBoxClient.prototype, 'exec');
    const res = await runner.execute('main', userId, 'box_glob', {
      path: '/workspace',
      pattern: '**/*.ts',
    });

    expect(execSpy).not.toHaveBeenCalled();
    expect(res.isError).toBeFalsy();
    const out = res.output as { ok: boolean; matches: string[]; truncated: boolean };
    expect(out.ok).toBe(true);
    expect(out.truncated).toBe(false);
    const relMatches = out.matches.map((m) => path.relative(fs.realpathSync.native(root), m).replace(/\\/g, '/'));
    expect(relMatches).toEqual(['src/index.ts', 'src/nested/util.ts']);

    // Remote BoxdClient fallback still invokes python3 via client.exec
    const remoteExec = vi.fn(async () => ({
      id: 'rem-1',
      stdout: JSON.stringify(['/workspace/src/index.ts']),
      stderr: '',
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: false,
      truncated: false,
      durationMs: 1,
    }));
    vi.spyOn(runner, 'withBoxClientRetry').mockImplementationOnce(async (_a, _u, fn) => ({
      missing: false as const,
      value: await fn({ exec: remoteExec } as unknown as BoxClientLike),
    }));
    const remoteRes = await runner.execute('main', userId, 'box_glob', {
      path: '/workspace',
      pattern: '**/*.ts',
    });
    expect(remoteRes.isError).toBeFalsy();
    expect(remoteExec).toHaveBeenCalledOnce();
    expect((remoteExec.mock.calls[0] as unknown as [{ cmd: string[] }])[0].cmd[0]).toBe('python3');
  });

  it('exec-box-cua box_grep: rejects .. traversal before remote delegation and excludes skip dirs on local grep', async () => {
    const { userId, runner, wsFile } = setup();

    fs.mkdirSync(wsFile('src'), { recursive: true });
    fs.writeFileSync(wsFile('src/hit.ts'), 'const needle = "findme";');
    for (const skip of ['.git', 'node_modules', 'dist', '.next']) {
      fs.mkdirSync(wsFile(skip), { recursive: true });
      fs.writeFileSync(wsFile(`${skip}/noise.ts`), 'const needle = "findme";');
    }

    // 1. Local grep excludes noise directories in-process and remote grep passes --exclude-dir flags
    const localRes = await runner.execute('main', userId, 'box_grep', {
      pattern: 'findme',
      path: '/workspace',
      filesOnly: true,
    });
    expect(localRes.isError).toBeFalsy();
    const matches = (localRes.output as { matches: string[] }).matches;
    expect(matches).toHaveLength(1);
    expect(matches[0]).toContain('hit.ts');

    // 2. .. traversal rejected BEFORE delegating to remote BoxdClient and remote exec excludes secret dirs
    const remoteExec = vi.fn().mockResolvedValue({
      id: 'rg-1', stdout: '', stderr: '', exitCode: 1, signal: null, timedOut: false, cancelled: false, truncated: false, durationMs: 1,
    });
    vi.spyOn(runner, 'withBoxClientRetry').mockImplementation(async (_a, _u, fn) => ({
      missing: false as const,
      value: await fn({ exec: remoteExec } as unknown as BoxClientLike),
    }));
    const remoteFlagsRes = await runner.execute('main', userId, 'box_grep', {
      pattern: 'findme',
      path: '/workspace',
      filesOnly: true,
    });
    expect(remoteFlagsRes.isError).toBeFalsy();
    const sentCmd = remoteExec.mock.calls[0]?.[0]?.cmd ?? [];
    expect(sentCmd).toContain('--exclude-dir=.ssh');
    expect(sentCmd).toContain('--exclude-dir=.aws');
    remoteExec.mockClear();
    const travPathRes = await runner.execute('main', userId, 'box_grep', {
      pattern: 'findme',
      path: '/workspace/../etc',
    });
    expect(travPathRes).toMatchObject({ isError: true, output: { error: expect.stringMatching(/traversal/i) } });
    const travGlobRes = await runner.execute('main', userId, 'box_grep', {
      pattern: 'findme',
      path: '/workspace',
      glob: '../secret/*.ts',
    });
    expect(travGlobRes).toMatchObject({ isError: true, output: { error: expect.stringMatching(/traversal/i) } });
    expect(remoteExec).not.toHaveBeenCalled();
  });

  it('GenerateVideo: combines opts.signal with 90s timeout so turn cancellation aborts downloads cleanly', async () => {
    const { dir, userId, runner } = setup();
    fs.writeFileSync(
      path.join(dir, 'media.json'),
      JSON.stringify({
        providers: [{ id: 'vp', adapter: 'openrouter-videos', baseUrl: 'https://video.example.test/v1', apiKey: 'sk-v', enabled: true }],
        models: [{ id: 'vm', providerId: 'vp', kind: 'video', model: 'veo-test', enabled: true }],
        defaults: { video: 'vm' },
      }),
    );
    clearExternalServiceConfigCache();

    const ac = new AbortController();
    let downloadSignal: AbortSignal | undefined;
    runner.setHooks({
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u.endsWith('/videos')) {
          return new Response(
            JSON.stringify({ id: 'job-abort', status: 'succeeded', video_url: 'https://cdn.example.test/slow.mp4' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        downloadSignal = init?.signal ?? undefined;
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => reject(downloadSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
          if (downloadSignal?.aborted) {
            onAbort();
            return;
          }
          downloadSignal?.addEventListener('abort', onAbort, { once: true });
          // Abort caller signal right after download begins
          setTimeout(() => ac.abort(new Error('turn cancelled')), 15);
        });
      }) as typeof fetch,
    });

    const t0 = Date.now();
    const res = await execWebMediaCommsTool(
      runner,
      'main',
      userId,
      'main',
      'GenerateVideo',
      { prompt: 'cancel test' },
      { signal: ac.signal },
    );
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(downloadSignal?.aborted).toBe(true);
    expect(res).not.toBeNull();
    expect(res?.videoAttachment).toBeUndefined();
    expect((res?.output as { sentToChat: boolean; downloadWarning?: string }).sentToChat).toBe(false);
    expect((res?.output as { downloadWarning?: string }).downloadWarning).toMatch(/turn cancelled|abort/i);
  });

  it('CopyFromBox: fails closed above 32 MiB, cleans up temp files on error, and streams chunks directly to disk', async () => {
    const { server, userId, runner } = setup();
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');

    // 1. Fails closed when declared res.size > 32 MiB
    vi.spyOn(runner, 'withBoxClientRetry').mockImplementationOnce(async (_a, _u, fn) => ({
      missing: false as const,
      value: await fn({
        readFileChunk: async () => ({
          path: '/workspace/huge.bin',
          offset: 0,
          length: 4,
          size: MAX_BOX_FILE_BYTES + 1,
          eof: false,
          data: Buffer.from('abcd').toString('base64'),
          sha256: '',
        }),
      } as unknown as BoxClientLike),
    }));
    const declaredRes = await runner.execute('main', userId, 'CopyFromBox', { boxPath: '/workspace/huge.bin' });
    expect(declaredRes.isError).toBe(true);
    expect((declaredRes.output as { error: string }).error).toMatch(/exceeds maximum size/i);
    expect(fs.readdirSync(attDir)).toEqual([]);

    // 2. Fails closed when streamed chunks hit 32 MiB without eof: true (instead of silently truncating)
    const oneMiB = Buffer.alloc(1024 * 1024, 0x5a).toString('base64');
    vi.spyOn(runner, 'withBoxClientRetry').mockImplementationOnce(async (_a, _u, fn) => ({
      missing: false as const,
      value: await fn({
        readFileChunk: async (_p: string, offset: number) => ({
          path: '/workspace/stream-huge.bin',
          offset,
          length: 1024 * 1024,
          size: 0,
          eof: false,
          data: oneMiB,
          sha256: '',
        }),
      } as unknown as BoxClientLike),
    }));
    const streamRes = await runner.execute('main', userId, 'CopyFromBox', { boxPath: '/workspace/stream-huge.bin' });
    expect(streamRes.isError).toBe(true);
    expect((streamRes.output as { error: string }).error).toMatch(/exceeds maximum size/i);
    expect(fs.readdirSync(attDir)).toEqual([]);

    // 3. Cleans up temp file when readFileChunk throws mid-transfer
    vi.spyOn(runner, 'withBoxClientRetry').mockImplementationOnce(async (_a, _u, fn) => ({
      missing: false as const,
      value: await fn({
        readFileChunk: async (_p: string, offset: number) => {
          if (offset === 0) {
            return {
              path: '/workspace/fail-mid.bin',
              offset: 0,
              length: 4,
              size: 8,
              eof: false,
              data: Buffer.from('part').toString('base64'),
              sha256: '',
            };
          }
          throw new Error('box read interrupted');
        },
      } as unknown as BoxClientLike),
    }));
    const errRes = await runner.execute('main', userId, 'CopyFromBox', { boxPath: '/workspace/fail-mid.bin' });
    expect(errRes.isError).toBe(true);
    expect(fs.readdirSync(attDir)).toEqual([]);

    // 4. Multi-chunk valid transfer streams directly to FD without Buffer.concat
    const concatSpy = vi.spyOn(Buffer, 'concat');
    const c1 = Buffer.from('chunk-one-');
    const c2 = Buffer.from('chunk-two');
    const full = Buffer.from('chunk-one-chunk-two');
    vi.spyOn(runner, 'withBoxClientRetry').mockImplementationOnce(async (_a, _u, fn) => ({
      missing: false as const,
      value: await fn({
        readFileChunk: async (_p: string, offset: number) => {
          if (offset === 0) {
            return {
              path: '/workspace/ok.bin',
              offset: 0,
              length: c1.length,
              size: full.length,
              eof: false,
              data: c1.toString('base64'),
              sha256: '',
            };
          }
          return {
            path: '/workspace/ok.bin',
            offset,
            length: c2.length,
            size: full.length,
            eof: true,
            data: c2.toString('base64'),
            sha256: '',
          };
        },
      } as unknown as BoxClientLike),
    }));
    const okRes = await runner.execute('main', userId, 'CopyFromBox', {
      boxPath: '/workspace/ok.bin',
      fileName: 'ok.bin',
    });
    expect(okRes.isError).toBeFalsy();
    expect(concatSpy).not.toHaveBeenCalled();
    const out = okRes.output as { ok: boolean; path: string; sizeBytes: number };
    expect(out.ok).toBe(true);
    expect(out.sizeBytes).toBe(full.length);
    expect(fs.readFileSync(out.path)).toEqual(full);
    const dbRow = server.db.db
      .prepare('SELECT size_bytes, sha256 FROM attachments WHERE file_path = ?')
      .get(out.path) as { size_bytes: number; sha256: string };
    expect(dbRow.size_bytes).toBe(full.length);
    expect(dbRow.sha256).toBe(sha256Buffer(full));
  });

  it('ListAttachments: confines file_path inside agentsDir before calling fs.promises.stat', async () => {
    const { dir, server, userId, runner } = setup();
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });

    const safeFile = path.join(attDir, 'inside.txt');
    fs.writeFileSync(safeFile, 'safe-attachment');

    const outsideFile = path.join(dir, 'outside-secret.txt');
    fs.writeFileSync(outsideFile, 'outside-secret');
    const outsideTravTarget = path.join(dir, 'outside-secret-trav.txt');
    fs.writeFileSync(outsideTravTarget, 'outside-secret-trav');

    const symlinkEscape = path.join(attDir, 'escape-link.txt');
    fs.symlinkSync(outsideFile, symlinkEscape);

    const travPath = `${attDir}/../../../outside-secret-trav.txt`;

    const insert = server.db.db.prepare(
      `INSERT INTO attachments (id, agent_id, user_id, file_name, file_path, mime_type, size_bytes, sha256, created_at_ms)
       VALUES (?, 'main', ?, ?, ?, 'text/plain', 14, '', ?)`,
    );
    const now = Date.now();
    insert.run('att-safe', userId, 'inside.txt', safeFile, now);
    insert.run('att-abs-out', userId, 'outside-secret.txt', outsideFile, now - 1);
    insert.run('att-trav', userId, 'trav.txt', travPath, now - 2);
    insert.run('att-sym', userId, 'escape-link.txt', symlinkEscape, now - 3);

    const statSpy = vi.spyOn(fs.promises, 'stat');
    const res = await runner.execute('main', userId, 'ListAttachments', { limit: 10 });
    expect(res.isError).toBeFalsy();

    const attachments = (res.output as { attachments: Array<{ id: string; exists: boolean }> }).attachments;
    expect(attachments.find((a) => a.id === 'att-safe')?.exists).toBe(true);
    expect(attachments.find((a) => a.id === 'att-abs-out')?.exists).toBe(false);
    expect(attachments.find((a) => a.id === 'att-trav')?.exists).toBe(false);
    expect(attachments.find((a) => a.id === 'att-sym')?.exists).toBe(false);

    const statPaths = statSpy.mock.calls.map((c) => String(c[0]));
    expect(statPaths.every((p) => !p.includes('outside-secret'))).toBe(true);
    expect(statPaths.some((p) => p.endsWith('inside.txt'))).toBe(true);
  });
});
