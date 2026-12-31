import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileSafeGrepRegex, ToolSpillStore } from '../src/kernel/engine/tool-spill.js';
import { globPatternToRegExp } from '../src/kernel/tools/batch-files.js';
import { createHostServer } from '../src/server/app.js';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) {
    await cleanup.pop()!();
  }
});

function setupHostServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w38-'));
  const wsDir = path.join(dir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });
  const server = createHostServer({
    dataDir: dir,
    port: 0,
    forceDemoLlm: true,
    boxMode: 'host',
    hostBoxGuiEnabled: false,
    hostBoxWorkspaceDir: wsDir,
    hostBoxFullFs: true,
    hostBoxAllowedRoots: [dir],
  });
  cleanup.push(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { id: userId } = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
  return { dir, wsDir, server, userId };
}

describe('wave38: CopyToBox/CopyFromBox hardening and ReDoS fixes', () => {
  it('rejects .env, .ssh, .aws, .npmrc, .vault-key, .netrc, host.db*, vault.key, .., NUL, empty, and non-workspace paths on CopyFromBox and CopyToBox', async () => {
    const { dir, wsDir, server, userId } = setupHostServer();
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    const hostSample = path.join(attDir, 'safe-upload.txt');
    fs.writeFileSync(hostSample, 'safe-payload');

    // Create workspace files and secret targets inside workspace & parent dir
    fs.writeFileSync(path.join(wsDir, 'legit.txt'), 'legit-content');
    fs.writeFileSync(path.join(wsDir, '.env'), 'API_KEY=secret');
    fs.writeFileSync(path.join(wsDir, '.env.local'), 'API_KEY=secret-local');
    fs.mkdirSync(path.join(wsDir, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.ssh', 'id_rsa'), 'PRIVATE');
    fs.mkdirSync(path.join(wsDir, '.aws'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.aws', 'credentials'), 'AWS_SECRET');
    fs.writeFileSync(path.join(wsDir, '.npmrc'), '//registry.npmjs.org/:_authToken=secret');
    fs.writeFileSync(path.join(wsDir, '.vault-key'), 'vault-key');
    fs.writeFileSync(path.join(wsDir, '.netrc'), 'password secret');
    fs.writeFileSync(path.join(wsDir, 'host.db'), 'sqlite');
    fs.writeFileSync(path.join(wsDir, 'host.db-wal'), 'wal');
    fs.writeFileSync(path.join(wsDir, 'vault.key'), 'vault');

    const outsideFile = path.join(dir, 'outside-secret.txt');
    fs.writeFileSync(outsideFile, 'outside-canary');

    const forbiddenBoxPaths = [
      '',
      '   ',
      '/workspace/bad\0name.txt',
      '/workspace/../outside-secret.txt',
      '../outside-secret.txt',
      '..\\outside-secret.txt',
      '/workspace/.env',
      '/workspace/.env.local',
      '.env.production',
      '/workspace/.ssh/id_rsa',
      '/workspace/.aws/credentials',
      '/workspace/.npmrc',
      '/workspace/.vault-key',
      '/workspace/.netrc',
      '/workspace/host.db',
      '/workspace/host.db-wal',
      '/workspace/vault.key',
      outsideFile,
    ];

    for (const boxPath of forbiddenBoxPaths) {
      const fromRes = await server.kernel.tools.execute('main', userId, 'CopyFromBox', { boxPath });
      expect(fromRes.isError, `CopyFromBox should reject ${JSON.stringify(boxPath)}`).toBe(true);

      const toRes = await server.kernel.tools.execute('main', userId, 'CopyToBox', {
        hostPath: hostSample,
        boxPath,
      });
      expect(toRes.isError, `CopyToBox should reject ${JSON.stringify(boxPath)}`).toBe(true);
    }

    // Defaulted boxPath derived from forbidden host basename (e.g. .env) is also rejected
    const envUpload = path.join(attDir, '.env');
    fs.writeFileSync(envUpload, 'SHOULD_NOT_COPY=1');
    const defaultedBlocked = await server.kernel.tools.execute('main', userId, 'CopyToBox', {
      hostPath: envUpload,
    });
    expect(defaultedBlocked.isError).toBe(true);

    // Outside file was never modified
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('outside-canary');

    // Legitimate /workspace/ transfers still succeed
    const okFrom = await server.kernel.tools.execute('main', userId, 'CopyFromBox', {
      boxPath: '/workspace/legit.txt',
      fileName: 'legit-copy.txt',
    });
    expect(okFrom.isError).toBeFalsy();
    expect(fs.readFileSync((okFrom.output as { path: string }).path, 'utf8')).toBe('legit-content');

    const okTo = await server.kernel.tools.execute('main', userId, 'CopyToBox', {
      hostPath: hostSample,
      boxPath: '/workspace/uploaded-ok.txt',
    });
    expect(okTo.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(wsDir, 'uploaded-ok.txt'), 'utf8')).toBe('safe-payload');
  });

  it('aborts CopyToBox mid-transfer inside its 4 MiB chunk loop before writing subsequent chunks', async () => {
    const { server, userId } = setupHostServer();
    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });

    const multiPath = path.join(attDir, 'abort-multi.bin');
    const payload = Buffer.alloc(5 * 1024 * 1024 + 32, 0x55);
    fs.writeFileSync(multiPath, payload);

    const controller = new AbortController();
    const writeChunkSpy = vi.fn(async () => {
      controller.abort(new Error('turn aborted'));
      return { ok: true };
    });
    vi.spyOn(server.kernel.tools, 'withBoxClientRetry').mockImplementationOnce(async (_a, _u, fn) => ({
      missing: false as const,
      value: await fn({ writeFileChunk: writeChunkSpy } as never),
    }));

    await expect(
      server.kernel.tools.execute(
        'main',
        userId,
        'CopyToBox',
        { hostPath: multiPath, boxPath: '/workspace/abort-multi.bin' },
        { signal: controller.signal },
      ),
    ).rejects.toThrow();

    expect(writeChunkSpy).toHaveBeenCalledTimes(1);
  });

  it('collapses and caps glob patterns in batch-files so adversarial globs finish in <50ms', async () => {
    const { wsDir, server, userId } = setupHostServer();
    fs.writeFileSync(path.join(wsDir, 'a'.repeat(120) + '!'), 'nope');
    fs.mkdirSync(path.join(wsDir, 'nested', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'nested', 'sub', 'target.ts'), 'export const ok = 1;');

    // Collapsed consecutive ** segments and ***+ runs finish in <50ms
    const t0 = performance.now();
    const collapsedRe = globPatternToRegExp('**/**/**/**/**/**/**/**/**/**/**/**/**/**/z');
    expect(collapsedRe.test('a/'.repeat(100) + 'x')).toBe(false);
    expect(collapsedRe.test('a/b/z')).toBe(true);
    expect(performance.now() - t0).toBeLessThan(50);

    const t1 = performance.now();
    const starRunRe = globPatternToRegExp('a***b');
    expect(starRunRe.test('axyzb')).toBe(true);
    expect(starRunRe.test('a/b')).toBe(false);
    expect(performance.now() - t1).toBeLessThan(50);

    // Multi-wildcard within-segment pattern up to cap (12) evaluates linearly in <50ms
    const t2 = performance.now();
    const multiStarRe = globPatternToRegExp('a*a*a*a*a*a*a*a*a*a*a*a*b');
    expect(multiStarRe.test('a'.repeat(250) + '!')).toBe(false);
    expect(multiStarRe.test('a'.repeat(250) + 'b')).toBe(true);
    expect(performance.now() - t2).toBeLessThan(50);

    // Exceeding max wildcard cap (12) fails cleanly in <50ms
    const t3 = performance.now();
    expect(() => globPatternToRegExp('a*'.repeat(13) + 'b')).toThrow(/wildcard limit/i);
    expect(() => globPatternToRegExp('**/a/**/b/**/c/**/d/**/e/**/f/**/g/**/h/**/i/**/j/**/k/**/l/**/m/**/z')).toThrow(
      /wildcard limit/i,
    );
    expect(performance.now() - t3).toBeLessThan(50);

    // End-to-end box_read_files with collapsed and capped globs finishes cleanly without ReDoS backtracking
    const t4 = performance.now();
    const collapsedRead = await server.kernel.tools.execute('main', userId, 'box_read_files', {
      paths: ['**/**/**/**/**/**/**/**/**/**/**/**/**/target.ts'],
    });
    expect(performance.now() - t4).toBeLessThan(500);
    expect(collapsedRead.isError).toBeFalsy();
    expect((collapsedRead.output as { files: Array<{ path: string; ok: boolean; content?: string }> }).files).toEqual([
      { path: 'nested/sub/target.ts', ok: true, content: 'export const ok = 1;', bytes: 20, truncated: false },
    ]);

    const t5 = performance.now();
    const cappedRead = await server.kernel.tools.execute('main', userId, 'box_read_files', {
      paths: ['a*'.repeat(15) + 'b'],
    });
    expect(performance.now() - t5).toBeLessThan(50);
    expect(cappedRead.isError).toBe(true);
    expect(JSON.stringify(cappedRead.output)).toMatch(/wildcard limit/i);
  });

  it('neutralizes unparenthesized polynomial ReDoS patterns in compileSafeGrepRegex while keeping valid grep patterns working', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-w38-spill-'));
    cleanup.push(async () => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const store = new ToolSpillStore(dir);

    const adversarial = 'a'.repeat(500) + '!';
    const polyPatterns = [
      '\\S*\\S*\\S*\\S*!',
      'a+a+a+a+b',
      'a+a+b',
      'a*a*a*b',
      'a{1,}a{1,}b',
      '.*.*!',
      '(?:a+a+a+a+b)',
      '(a+)a+b',
      '\\w+\\s+\\w+\\s+failed',
    ];

    for (const pat of polyPatterns) {
      const t0 = performance.now();
      const re = compileSafeGrepRegex(pat, false);
      expect(re.test(adversarial)).toBe(false);
      expect(performance.now() - t0).toBeLessThan(50);
    }

    // Fallback literal matching works on spilled output
    const spill = store.save('agent-w38', 'box_exec', `${adversarial}\nfound \\S*\\S*\\S*\\S*! literally`);
    const tSpill = performance.now();
    const readRes = await store.readAsync('agent-w38', spill.spillId, { grep: '\\S*\\S*\\S*\\S*!' });
    expect(performance.now() - tSpill).toBeLessThan(50);
    expect(readRes.ok).toBe(true);
    expect(readRes.matchCount).toBe(1);
    expect(readRes.content).toBe('2: found \\S*\\S*\\S*\\S*! literally');

    // Valid single-quantifier and disjoint grep patterns continue working as regexes
    expect(compileSafeGrepRegex('^ERROR: .*', false).test('ERROR: disk full')).toBe(true);
    expect(compileSafeGrepRegex('^ERROR: .*', false).test('WARN: ok')).toBe(false);
    expect(compileSafeGrepRegex('\\w+\\s+failed', false).test('worker failed')).toBe(true);
    expect(compileSafeGrepRegex('\\d{1,4}-\\d{1,2}-\\d{1,2}', false).test('date 2026-12-31')).toBe(true);
    expect(compileSafeGrepRegex('^(result|error)=', false).test('error=99')).toBe(true);
    expect(compileSafeGrepRegex('TOKEN-\\d+', true).test('token-42')).toBe(true);
    expect(compileSafeGrepRegex('BEGIN中+END', false).test('BEGIN中中END')).toBe(true);
  });
});
