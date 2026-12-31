import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    name: 'RokBot',
    getAppPath: () => process.cwd(),
    getPath: () => os.tmpdir(),
    getVersion: () => '0.3.11',
  },
  BrowserWindow: vi.fn(),
  clipboard: {},
  desktopCapturer: {},
  dialog: {},
  globalShortcut: {},
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  Menu: {},
  nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
  nativeTheme: {},
  Notification: { isSupported: () => false },
  powerMonitor: { on: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  screen: {},
  session: {},
  shell: { openExternal: vi.fn() },
  systemPreferences: {},
}));

import { CodingWorkbenchService } from '../src/main/coding-workbench/index.js';
import { EmbeddedWorkbenchHttpServer } from '../src/main/coding-workbench/remote-server.js';
import {
  createGitPullRequest,
  createGitWorktree,
  removeGitWorktree,
  validateGitBranchName,
} from '../src/main/coding-workbench/workspace.js';
import {
  assertSafePublicUrl,
  clearLinkPreviewCache,
  createPinnedFetch,
  fetchDesktopLinkPreview,
  fetchSafeWithRedirects,
} from '../src/main/link-preview.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initGitRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'README.md'), '# test\n', 'utf8');
  await execFileAsync('git', ['add', '-A'], { cwd: dir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir });
}

afterEach(async () => {
  vi.restoreAllMocks();
  clearLinkPreviewCache();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => {});
  }
});

describe('Wave 23D: Coding Workbench Git Branch Flag-Injection Guards', () => {
  it('validateGitBranchName accepts valid refs and rejects option-like or malformed git refs', () => {
    const valid = ['main', 'rokbot/task1', 'feat/foo-bar_1.2', 'release/v0.3.11', 'origin/main', 'fix/issue-#123'];
    for (const name of valid) {
      expect(validateGitBranchName(name)).toBe(name);
    }
    expect(validateGitBranchName('  main  ')).toBe('main');

    const invalid = [
      '',
      '   ',
      '-b',
      '--upload-pack=evil',
      '  --orphan',
      '-c core.sshCommand=evil',
      'foo\0bar',
      'foo\nbar',
      '\nmain',
      'foo\x1fbar',
      'foo\x7fbar',
      'foo bar',
      'foo\tbar',
      'foo..bar',
      'foo@{0}',
      'foo.lock',
      'a/b.lock/c',
      '/foo',
      'foo/',
      'a//b',
      '.hidden',
      'a/.hidden',
      'foo.',
      '@',
      'a~1',
      'a^2',
      'a:b',
      'a?b',
      'a*b',
      'a[0]',
      'a\\b',
    ];
    for (const bad of invalid) {
      expect(() => validateGitBranchName(bad)).toThrow(/Invalid git branch name/);
    }
  });

  it('rejects option-like branch/baseBranch/base in createGitWorktree, removeGitWorktree, and createGitPullRequest', async () => {
    const repo = await makeTempDir('rokbot-w23-git-');
    const wtBase = await makeTempDir('rokbot-w23-wt-');
    await initGitRepo(repo);

    await expect(
      createGitWorktree(repo, 't1', '--upload-pack=evil', { worktreesBaseDir: wtBase }),
    ).rejects.toThrow(/Invalid git branch name/);
    await expect(
      createGitWorktree(repo, 't1', '  -f', { worktreesBaseDir: wtBase }),
    ).rejects.toThrow(/Invalid git branch name/);
    await expect(
      createGitWorktree(repo, 't1', 'rokbot/valid', { baseBranch: '--orphan', worktreesBaseDir: wtBase }),
    ).rejects.toThrow(/Invalid git branch name/);
    await expect(
      createGitWorktree(repo, 't1', '   ', { worktreesBaseDir: wtBase }),
    ).rejects.toThrow(/Invalid git branch name/);

    // Valid worktree creation still works
    const wt = await createGitWorktree(repo, 't1', 'rokbot/valid-1', {
      baseBranch: 'main',
      worktreesBaseDir: wtBase,
    });
    expect(wt.branch).toBe('rokbot/valid-1');
    await expect(fs.access(wt.worktreePath)).resolves.toBeUndefined();

    // removeGitWorktree rejects option-like branch before deleting worktree or calling git branch -D
    await expect(
      removeGitWorktree(repo, wt.worktreePath, { branch: '--all', deleteBranch: true }),
    ).rejects.toThrow(/Invalid git branch name/);
    await expect(fs.access(wt.worktreePath)).resolves.toBeUndefined();

    // Valid cleanup succeeds
    await removeGitWorktree(repo, wt.worktreePath, { branch: wt.branch, deleteBranch: true });
    await expect(fs.access(wt.worktreePath)).rejects.toThrow();

    // createGitPullRequest rejects option-like base before pushing or calling gh
    await expect(
      createGitPullRequest(repo, { title: 'Test PR', base: '--repo=attacker/repo' }),
    ).rejects.toThrow(/Invalid git branch name/);
    await expect(
      createGitPullRequest(repo, { title: 'Test PR', base: '  -R' }),
    ).rejects.toThrow(/Invalid git branch name/);
  });

  it('EmbeddedWorkbenchHttpServer rejects option-like branch/baseBranch/base with HTTP 400 at route layer', async () => {
    const dataDir = await makeTempDir('rokbot-w23-srv-data-');
    const projDir = await makeTempDir('rokbot-w23-srv-proj-');
    await initGitRepo(projDir);

    const service = new CodingWorkbenchService(dataDir, () => {});
    const srv = new EmbeddedWorkbenchHttpServer({ service, port: 0 });
    cleanups.push(async () => {
      await srv.stop();
      service.dispose();
    });
    const baseUrl = await srv.start();
    const proj = await service.addProject(projDir);
    const authHeaders = { 'Content-Type': 'application/json', 'x-rokbot-local-token': srv.authToken };

    // Reject option-like branch & baseBranch on POST /api/threads
    const badBranchRes = await fetch(`${baseUrl}/api/threads`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ projectId: proj.id, useWorktree: true, branch: '--upload-pack=evil' }),
    });
    expect(badBranchRes.status).toBe(400);

    const badBaseRes = await fetch(`${baseUrl}/api/threads`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ projectId: proj.id, useWorktree: false, baseBranch: '  -c foo=bar' }),
    });
    expect(badBaseRes.status).toBe(400);

    // Empty string branch/baseBranch & valid branch succeed
    const okThreadRes = await fetch(`${baseUrl}/api/threads`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ projectId: proj.id, useWorktree: false, branch: '', baseBranch: '' }),
    });
    expect(okThreadRes.status).toBe(201);
    const { thread } = (await okThreadRes.json()) as { thread: { id: string } };

    // Reject option-like base on POST /api/threads/:id/pr
    const badPrRes = await fetch(`${baseUrl}/api/threads/${encodeURIComponent(thread.id)}/pr`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'PR', base: '--repo=evil/repo' }),
    });
    expect(badPrRes.status).toBe(400);
  });
});

describe('Wave 23D: Link Preview DNS-Pinned SSRF Hardening', () => {
  it('assertSafePublicUrl returns validated addresses and blocks private/IPv6-mapped/special hosts', async () => {
    const okLiteral = await assertSafePublicUrl('https://93.184.216.34/page');
    expect(okLiteral?.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);

    const okDomain = await assertSafePublicUrl('https://example.com/a', async () => [
      { address: '93.184.216.34', family: 4 },
    ]);
    expect(okDomain?.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);

    // Fake-IP TUN DNS allowed only when all answers are 198.18.0.0/15
    const fakeIpDomain = await assertSafePublicUrl('https://example.com/b', async () => [
      { address: '198.18.0.5', family: 4 },
    ]);
    expect(fakeIpDomain?.addresses).toEqual([{ address: '198.18.0.5', family: 4 }]);
    // Literal 198.18.x.x is blocked
    expect(await assertSafePublicUrl('http://198.18.0.5/')).toBeNull();

    // Mixed public + private DNS answers must reject
    expect(
      await assertSafePublicUrl('https://mixed.example/', async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]),
    ).toBeNull();

    // IPv4-mapped IPv6 (including WHATWG hex form) & special hostnames
    const blockedUrls = [
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:7f00:1]/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
      'http://[::1]/',
      'http://[fe80::1]/',
      'http://[fc00::1]/',
      'http://localhost./',
      'http://sub.localhost./',
      'http://printer.local./',
      'http://metadata.google.internal/',
      'http://secret.internal/',
      'https://user:pass@93.184.216.34/',
    ];
    for (const u of blockedUrls) {
      expect(await assertSafePublicUrl(u)).toBeNull();
    }
  });

  it('createPinnedFetch connects using pinned IP without calling OS DNS and handles 200/302/204/abort', async () => {
    const seenHosts: string[] = [];
    const server = http.createServer((req, res) => {
      seenHosts.push(String(req.headers.host || ''));
      if (req.url === '/redir') {
        res.writeHead(302, { Location: '/ok' });
        res.end();
        return;
      }
      if (req.url === '/empty') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<title>Pinned Server</title>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    );
    const addr = server.address() as { port: number };
    const pinnedFetch = createPinnedFetch([{ address: '127.0.0.1', family: 4 }]);

    const okRes = await pinnedFetch(`http://rebinding-attacker.example:${addr.port}/ok`);
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe('<title>Pinned Server</title>');
    expect(seenHosts[0]).toBe(`rebinding-attacker.example:${addr.port}`);

    const redirRes = await pinnedFetch(`http://rebinding-attacker.example:${addr.port}/redir`);
    expect(redirRes.status).toBe(302);
    expect(redirRes.headers.get('location')).toBe('/ok');

    const emptyRes = await pinnedFetch(`http://rebinding-attacker.example:${addr.port}/empty`);
    expect(emptyRes.status).toBe(204);

    const ctrl = new AbortController();
    ctrl.abort(new Error('aborted'));
    await expect(
      pinnedFetch(`http://rebinding-attacker.example:${addr.port}/ok`, { signal: ctrl.signal }),
    ).rejects.toThrow('aborted');
  });

  it('prevents DNS-rebinding TOCTOU by resolving once per hop and pinning lookup on http.request', async () => {
    let lookupCalls = 0;
    const lookupFn = vi.fn(async () => {
      lookupCalls += 1;
      if (lookupCalls === 1) {
        return [{ address: '93.184.216.34', family: 4 }];
      }
      // Rebind to loopback if anything resolves again
      return [{ address: '127.0.0.1', family: 4 }];
    });

    const capturedLookups: Array<{ address: string; family: number }> = [];
    const reqSpy = vi.spyOn(http, 'request').mockImplementation(((
      _url: unknown,
      options: http.RequestOptions,
      cb?: (res: http.IncomingMessage) => void,
    ) => {
      if (typeof options.lookup === 'function') {
        options.lookup('rebind.example', { all: false }, (_err, addr, fam) => {
          if (typeof addr === 'string') {
            capturedLookups.push({ address: addr, family: fam ?? 4 });
          }
        });
      }
      const res = new http.IncomingMessage(null as never);
      res.statusCode = 200;
      res.headers = { 'content-type': 'text/html; charset=utf-8' };
      queueMicrotask(() => {
        cb?.(res);
        res.push('<html><head><title>Safe Pinned</title></head></html>');
        res.push(null);
      });
      return {
        on: vi.fn(),
        end: vi.fn(),
        destroy: vi.fn(),
      } as unknown as http.ClientRequest;
    }) as typeof http.request);

    const direct = await fetchSafeWithRedirects(
      'http://rebind.example/article',
      3000,
      64 * 1024,
      'text/html',
      { lookupFn },
    );
    expect(direct?.buffer.toString('utf8')).toContain('Safe Pinned');
    expect(reqSpy).toHaveBeenCalledTimes(1);
    expect(lookupFn).toHaveBeenCalledTimes(1);
    expect(capturedLookups).toEqual([{ address: '93.184.216.34', family: 4 }]);

    // Now test fetchDesktopLinkPreview: HTML hop resolves once & pins 93.184.216.34;
    // subsequent /favicon.ico hop sees rebound 127.0.0.1 and is blocked before http.request.
    lookupCalls = 0;
    lookupFn.mockClear();
    reqSpy.mockClear();
    capturedLookups.length = 0;

    const preview = await fetchDesktopLinkPreview('http://rebind.example/preview', { lookupFn });
    expect(reqSpy).toHaveBeenCalledTimes(1);
    expect(lookupFn).toHaveBeenCalledTimes(2);
    expect(capturedLookups).toEqual([{ address: '93.184.216.34', family: 4 }]);
    expect(preview).toEqual({
      ok: true,
      preview: {
        url: 'http://rebind.example/preview',
        hostname: 'rebind.example',
        title: 'Safe Pinned',
      },
    });
  });

  it('pins each redirect hop independently and blocks redirects that resolve/rebind to private IPs', async () => {
    const hopAddresses: Array<Array<{ address: string; family: number }>> = [];
    const lookupFn = vi.fn(async (hostname: string) => {
      if (hostname === 'hop1.example') return [{ address: '93.184.216.34', family: 4 }];
      if (hostname === 'hop2.example') return [{ address: '93.184.216.35', family: 4 }];
      if (hostname === 'rebound.example') return [{ address: '169.254.169.254', family: 4 }];
      return [];
    });

    const pinnedFetchFactory = (addresses: Array<{ address: string; family?: number }>) => {
      hopAddresses.push(addresses.map((a) => ({ address: a.address, family: a.family ?? 4 })));
      return async (input: string | URL) => {
        const u = new URL(input);
        if (u.hostname === 'hop1.example' && u.pathname === '/start') {
          return new Response(null, { status: 302, headers: { Location: 'http://hop2.example/final' } });
        }
        if (u.hostname === 'hop1.example' && u.pathname === '/to-private') {
          return new Response(null, { status: 302, headers: { Location: 'http://rebound.example/latest/meta-data/' } });
        }
        if (u.hostname === 'hop2.example') {
          return new Response('<title>Hop 2 OK</title>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        throw new Error(`Unexpected fetch to ${u.toString()}`);
      };
    };

    const okRes = await fetchSafeWithRedirects(
      'http://hop1.example/start',
      3000,
      64 * 1024,
      'text/html',
      { lookupFn, pinnedFetchFactory },
    );
    expect(okRes?.finalUrl).toBe('http://hop2.example/final');
    expect(okRes?.buffer.toString('utf8')).toBe('<title>Hop 2 OK</title>');
    expect(hopAddresses).toEqual([
      [{ address: '93.184.216.34', family: 4 }],
      [{ address: '93.184.216.35', family: 4 }],
    ]);

    hopAddresses.length = 0;
    const blockedRes = await fetchSafeWithRedirects(
      'http://hop1.example/to-private',
      3000,
      64 * 1024,
      'text/html',
      { lookupFn, pinnedFetchFactory },
    );
    expect(blockedRes).toBeNull();
    // Only hop 1 was ever fetched; hop 2 to rebound.example was blocked before connecting
    expect(hopAddresses).toEqual([[{ address: '93.184.216.34', family: 4 }]]);
  });
});
