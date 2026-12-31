import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderNativeInstaboxBootstrapScript } from '../src/box/instabox.js';
import { readFileChunk, statFile, writeFileChunk } from '../src/box/local/files.js';
import { defaultHostCommandExists, defaultHostExecRunner } from '../src/box/os-drivers/commands.js';
import { BackgroundJobManager, PersistentShellTracker } from '../src/kernel/engine/background-jobs.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

function extractEmbeddedGatewaySource(): string {
  const script = renderNativeInstaboxBootstrapScript({ gatewayPort: 18443, desktopPort: 6080 });
  const startMarker = "<<'EOF_ROKBOT_GW'\n";
  const endMarker = '\nEOF_ROKBOT_GW\n';
  const startIdx = script.indexOf(startMarker);
  const endIdx = script.indexOf(endMarker, startIdx);
  if (startIdx < 0 || endIdx < 0) {
    throw new Error('Could not locate embedded gateway source in bootstrap script');
  }
  return script.slice(startIdx + startMarker.length, endIdx);
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

describe('Box / Instabox / BackgroundJobs / Tool Hardening', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function mkTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  }

  async function startEmbeddedGateway(wsDir: string, token = 'test-gw-token-12345') {
    const gwDir = mkTmpDir('rokbot-gw-script-');
    const gwFile = path.join(gwDir, 'server.mjs');
    fs.writeFileSync(gwFile, extractEmbeddedGatewaySource(), 'utf8');
    const port = await getFreePort();
    const proc: ChildProcess = spawn(process.execPath, [gwFile], {
      env: {
        ...process.env,
        ROKBOT_NODE_PORT: String(port),
        ROKBOT_NODE_TOKEN: token,
        ROKBOT_WORKSPACE: wsDir,
        ROKBOT_VAULT_KEY: 'top-secret-vault-key',
        ROKBOT_ADMIN_PASSWORD: 'top-secret-admin-pw',
        ROKBOT_BOXD_EXEC_PORT: String(await getFreePort()),
        ROKBOT_BOXD_WINDOW_PORT: String(await getFreePort()),
        ROKBOT_BOXD_DESKTOP_VNC_PORT: String(await getFreePort()),
        ROKBOT_BOXD_FORK_VNC_PORT: String(await getFreePort()),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    cleanups.push(async () => {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGKILL');
        await new Promise<void>((r) => proc.once('close', () => r()));
      }
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${baseUrl}/health`);
        if (res.ok) break;
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    return { baseUrl, token, proc };
  }

  it('Instabox gateway enforces 16 MiB body cap (HTTP 413), path confinement, O_NOFOLLOW/fstat, and bounded reads', async () => {
    const rootDir = mkTmpDir('rokbot-ib-ws-');
    const wsDir = path.join(rootDir, 'workspace');
    const outsideDir = path.join(rootDir, 'outside');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'top-secret', 'utf8');
    fs.writeFileSync(path.join(wsDir, '.vault-key'), 'fake-vault-key', 'utf8');
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(wsDir, 'escape-link.txt'));
    }

    const { baseUrl, token } = await startEmbeddedGateway(wsDir);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // 1. Oversized request body (> 16 MiB) -> HTTP 413
    const hugeBody = JSON.stringify({ path: '/workspace/big.txt', data: 'A'.repeat(16 * 1024 * 1024 + 64) });
    const bigRes = await fetch(`${baseUrl}/v1/files/write`, { method: 'POST', headers, body: hugeBody });
    expect(bigRes.status).toBe(413);

    // 2. Path escape / symlink / protected file denial -> HTTP 403
    for (const badPath of [
      '../outside/secret.txt',
      '/workspace/../outside/secret.txt',
      path.join(outsideDir, 'secret.txt'),
      '/workspace/.vault-key',
      ...(process.platform !== 'win32' ? ['/workspace/escape-link.txt'] : []),
    ]) {
      const r = await fetch(`${baseUrl}/v1/files/read`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ path: badPath }),
      });
      expect(r.status).toBe(403);
    }

    // 3. /v1/files/write with offset, truncate, and /v1/files/read bounded chunking
    const w1 = await fetch(`${baseUrl}/v1/files/write`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        path: '/workspace/sub/chunked.bin',
        data: Buffer.from('hello-world').toString('base64'),
        truncate: true,
      }),
    });
    expect(w1.status).toBe(200);
    const w2 = await fetch(`${baseUrl}/v1/files/write`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        path: '/workspace/sub/chunked.bin',
        offset: 6,
        data: Buffer.from('rokbot!').toString('base64'),
        final: true,
      }),
    });
    expect(w2.status).toBe(200);
    expect(fs.readFileSync(path.join(wsDir, 'sub', 'chunked.bin'), 'utf8')).toBe('hello-rokbot!');

    const r1 = await fetch(`${baseUrl}/v1/files/read`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: '/workspace/sub/chunked.bin', offset: 6, length: 6 }),
    });
    expect(r1.status).toBe(200);
    const r1Json = (await r1.json()) as { data: string; length: number; size: number; eof: boolean };
    expect(Buffer.from(r1Json.data, 'base64').toString('utf8')).toBe('rokbot');
    expect(r1Json.size).toBe(13);
    expect(r1Json.eof).toBe(false);

    // 4. Rejects whole-file read larger than 16 MiB cap with HTTP 413
    const sparsePath = path.join(wsDir, 'huge-sparse.bin');
    fs.writeFileSync(sparsePath, '');
    fs.truncateSync(sparsePath, 17 * 1024 * 1024);
    const rHuge = await fetch(`${baseUrl}/v1/files/read`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: '/workspace/huge-sparse.bin' }),
    });
    expect(rHuge.status).toBe(413);
  });

  it('Instabox gateway /v1/exec sanitizes env, bounds output, and kills -pid process group on timeout/abort', async () => {
    const wsDir = mkTmpDir('rokbot-ib-exec-');
    const { baseUrl, token } = await startEmbeddedGateway(wsDir);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // 1. Env sanitization: dangerous loader keys & host secrets stripped, safe vars kept
    const envRes = await fetch(`${baseUrl}/v1/exec`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        cmd: ['node', '-e', 'console.log(JSON.stringify({ ld: process.env.LD_PRELOAD, dyld: process.env.DYLD_INSERT_LIBRARIES, nodeOpts: process.env.NODE_OPTIONS, tok: process.env.ROKBOT_NODE_TOKEN, vk: process.env.ROKBOT_VAULT_KEY, safe: process.env.SAFE_VAR }))'],
        env: {
          LD_PRELOAD: '/tmp/evil.so',
          DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
          NODE_OPTIONS: '--require /tmp/evil.js',
          ROKBOT_NODE_TOKEN: 'override-attempt',
          SAFE_VAR: 'allowed-value',
        },
      }),
    });
    expect(envRes.status).toBe(200);
    const envPayload = (await envRes.json()) as { stdout: string; exitCode: number };
    expect(envPayload.exitCode).toBe(0);
    const parsedEnv = JSON.parse(envPayload.stdout.trim());
    expect(parsedEnv).toEqual({ safe: 'allowed-value' });

    // 2. Output cap sets truncated=true and bounds stdout/stderr
    const capRes = await fetch(`${baseUrl}/v1/exec`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        cmd: ['node', '-e', 'process.stdout.write("x".repeat(5000))'],
        maxOutputBytes: 1024,
      }),
    });
    const capPayload = (await capRes.json()) as { stdout: string; truncated: boolean };
    expect(capPayload.truncated).toBe(true);
    expect(Buffer.byteLength(capPayload.stdout, 'utf8')).toBe(1024);

    // 3. Client abort kills detached process group (including descendant trapping SIGTERM)
    if (process.platform !== 'win32') {
      const pidFile = path.join(wsDir, 'descendant.pid');
      const ac = new AbortController();
      const reqPromise = fetch(`${baseUrl}/v1/exec`, {
        method: 'POST',
        headers,
        signal: ac.signal,
        body: JSON.stringify({
          cmd: ['sh', '-c', `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; sleep 10' & wait`],
          timeoutMs: 15_000,
        }),
      }).catch(() => null);

      await vi.waitFor(() => expect(fs.existsSync(pidFile) && fs.statSync(pidFile).size > 0).toBe(true), {
        timeout: 3000,
      });
      const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(process.kill(childPid, 0)).toBe(true);

      ac.abort();
      await reqPromise;
      await vi.waitFor(() => expect(() => process.kill(childPid, 0)).toThrow(/ESRCH/), { timeout: 3000 });
    }
  });

  it('local/files statFile uses lstat for dangling symlinks and readFileChunk/writeFileChunk verify handle.stat identity', async () => {
    const dir = mkTmpDir('rokbot-local-files-hardening-');
    const paths = {
      resolvePath: (input: string) => path.resolve(dir, input),
      resolveWorkspaceFile: (input: string) => path.resolve(dir, input),
    };

    if (process.platform !== 'win32') {
      const dangling = path.join(dir, 'dangling-link');
      fs.symlinkSync(path.join(dir, 'does-not-exist'), dangling);
      const st = await statFile(paths, 'dangling-link', false);
      expect(st.exists).toBe(true);
      expect(st.type).toBe('symlink');
    }

    const file = path.join(dir, 'sample.txt');
    fs.writeFileSync(file, 'abcdef', 'utf8');

    // Simulate inode swap between lstat and FileHandle.stat in readFileChunk
    const realPromisesOpen = fs.promises.open.bind(fs.promises);
    const fakeChangedStat = {
      isFile: () => true,
      dev: 999999,
      ino: 999999,
      size: 6,
    } as unknown as fs.Stats;
    const openSpyRead = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (p, flags, mode) => {
      const handle = await realPromisesOpen(p, flags, mode);
      vi.spyOn(handle, 'stat').mockResolvedValueOnce(fakeChangedStat);
      return handle;
    });
    await expect(readFileChunk(paths, 'sample.txt', 0, 6, false)).rejects.toThrow(/changed while opening/i);
    openSpyRead.mockRestore();

    // Simulate inode swap in writeFileChunk
    const openSpyWrite = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (p, flags, mode) => {
      const handle = await realPromisesOpen(p, flags, mode);
      vi.spyOn(handle, 'stat').mockResolvedValueOnce(fakeChangedStat);
      return handle;
    });
    await expect(
      writeFileChunk(paths, { path: 'sample.txt', offset: 0, data: Buffer.from('xyz').toString('base64') }),
    ).rejects.toThrow(/changed while opening/i);
    openSpyWrite.mockRestore();

    // Normal read/write still works
    expect(fs.statSync(file).isFile()).toBe(true);
    const chunk = await readFileChunk(paths, 'sample.txt', 0, 6, false);
    expect(Buffer.from(chunk.data, 'base64').toString('utf8')).toBe('abcdef');
  });

  it('os-drivers/commands checks PATH synchronously without execFileSync and bounds stdin-runner stdout/stderr', async () => {
    const binDir = mkTmpDir('rokbot-cmd-bin-');
    const exeName = process.platform === 'win32' ? 'my-tool.cmd' : 'my-tool';
    const exePath = path.join(binDir, exeName);
    fs.writeFileSync(exePath, process.platform === 'win32' ? '@echo ok\r\n' : '#!/bin/sh\necho ok\n', {
      mode: 0o755,
    });
    const nonExePath = path.join(binDir, 'not-exe');
    fs.writeFileSync(nonExePath, 'plain', { mode: 0o644 });

    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ''}`;
    cleanups.push(() => {
      process.env.PATH = prevPath;
    });

    expect(defaultHostCommandExists(exeName)).toBe(true);
    if (process.platform !== 'win32') {
      expect(defaultHostCommandExists('not-exe')).toBe(false);
    }
    expect(defaultHostCommandExists('definitely-missing-cmd-xyz-999')).toBe(false);

    // Bounded stdout when opts.input !== undefined
    const okRes = await defaultHostExecRunner(
      process.execPath,
      ['-e', 'let d=""; process.stdin.on("data", c => d += c); process.stdin.on("end", () => process.stdout.write(d.toUpperCase()));'],
      { input: 'hello', maxBufferBytes: 1024 },
    );
    expect(okRes.stdout).toBe('HELLO');

    await expect(
      defaultHostExecRunner(
        process.execPath,
        ['-e', 'process.stdout.write("A".repeat(4096))'],
        { input: 'go', maxBufferBytes: 512 },
      ),
    ).rejects.toThrow(/maxBuffer length exceeded/i);

    await expect(
      defaultHostExecRunner(
        process.execPath,
        ['-e', 'process.stderr.write("E".repeat(4096))'],
        { input: 'go', maxBufferBytes: 512 },
      ),
    ).rejects.toThrow(/maxBuffer length exceeded/i);
  });

  it('BackgroundJobManager kills -proc.pid on promoted timeout/stopJob/shutdownAll and bounds PersistentShellTracker', async () => {
    // 1. PersistentShellTracker LRU + TTL eviction
    let nowMs = 1_000;
    const tracker = new PersistentShellTracker({
      maxSessions: 2,
      sessionTtlMs: 5_000,
      now: () => nowMs,
    });
    tracker.consumeResult('a', 's1', '__ROKBOT_CWD_START__/tmp/1__ROKBOT_CWD_END__', { exitCode: 0 });
    nowMs += 100;
    tracker.consumeResult('a', 's2', '__ROKBOT_CWD_START__/tmp/2__ROKBOT_CWD_END__', { exitCode: 0 });
    nowMs += 100;
    // Touch s1 so s2 becomes LRU
    tracker.wrapCommand('a', 's1', 'pwd');
    nowMs += 100;
    tracker.consumeResult('a', 's3', '__ROKBOT_CWD_START__/tmp/3__ROKBOT_CWD_END__', { exitCode: 0 });
    expect(tracker.size).toBe(2);
    expect(tracker.get('a', 's2')).toBeUndefined();
    expect(tracker.get('a', 's1')?.cwd).toBe('/tmp/1');
    expect(tracker.get('a', 's3')?.cwd).toBe('/tmp/3');

    // TTL expiration
    nowMs += 6_000;
    expect(tracker.get('a', 's1')).toBeUndefined();
    expect(tracker.size).toBe(0);

    // 2. Detached promoted runWithAutoPromote kills -proc.pid (with SIGKILL fallback) on stopJob / shutdownAll
    if (process.platform !== 'win32') {
      const ws = mkTmpDir('rokbot-bg-pg-');
      const pidFile = path.join(ws, 'promoted-child.pid');
      const mgr = new BackgroundJobManager();
      cleanups.push(() => mgr.shutdownAll());

      const res = await mgr.runWithAutoPromote({
        agentId: 'main',
        cwd: ws,
        command: `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; sleep 10' & wait`,
        promoteAfterMs: 60,
      });
      expect(res.promoted).toBe(true);
      await vi.waitFor(() => expect(fs.existsSync(pidFile) && fs.statSync(pidFile).size > 0).toBe(true), {
        timeout: 3000,
      });
      const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(process.kill(childPid, 0)).toBe(true);

      if (res.promoted) {
        const stopped = mgr.stopJob('main', res.job.jobId);
        expect(stopped.ok).toBe(true);
        expect(stopped.job?.status).toBe('killed');
      }
      await vi.waitFor(() => expect(() => process.kill(childPid, 0)).toThrow(/ESRCH/), { timeout: 3500 });

      // Inline runWithAutoPromote process killed on shutdownAll()
      const inlinePidFile = path.join(ws, 'inline-child.pid');
      const inlinePromise = mgr.runWithAutoPromote({
        agentId: 'main',
        cwd: ws,
        command: `sh -c 'trap "" TERM; echo $$ > "${inlinePidFile}"; sleep 10' & wait`,
        promoteAfterMs: 10_000,
      });
      await vi.waitFor(() => expect(fs.existsSync(inlinePidFile) && fs.statSync(inlinePidFile).size > 0).toBe(true), {
        timeout: 3000,
      });
      const inlinePid = Number(fs.readFileSync(inlinePidFile, 'utf8').trim());
      mgr.shutdownAll();
      const inlineOut = await inlinePromise;
      expect(inlineOut).toMatchObject({ promoted: false, killed: true });
      await vi.waitFor(() => expect(() => process.kill(inlinePid, 0)).toThrow(/ESRCH/), { timeout: 3000 });
    }
  });

  it('send_file uses async fs.promises.stat/readFile and doc_extract_text checks size cap before reading', async () => {
    const tmpDir = mkTmpDir('rokbot-tools-async-');
    const wsDir = path.join(tmpDir, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const server: HostServer = createHostServer({
      dataDir: tmpDir,
      port: 0,
      forceDemoLlm: true,
      boxMode: 'host',
      hostBoxWorkspaceDir: wsDir,
      hostBoxAllowedRoots: [wsDir],
      hostBoxGuiEnabled: false,
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'admin-password-123' });
    await server.start(false);
    cleanups.push(async () => {
      await server.stop();
    });

    const attDir = path.join(server.db.agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });

    // 1. send_file on inline PNG uses fs.promises.stat + fs.promises.readFile instead of fs.readFileSync
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    const pngPath = path.join(attDir, 'tiny.png');
    fs.writeFileSync(pngPath, png1x1);

    const readSyncSpy = vi.spyOn(fs, 'readFileSync');
    const statPromiseSpy = vi.spyOn(fs.promises, 'stat');
    const readPromiseSpy = vi.spyOn(fs.promises, 'readFile');

    const sendRes = await server.kernel.tools.execute('main', admin.id, 'send_file', { path: pngPath });
    expect(sendRes.isError).toBeFalsy();
    expect((sendRes.output as { ok: boolean; sentToChat: boolean }).ok).toBe(true);
    expect(statPromiseSpy).toHaveBeenCalled();
    expect(readPromiseSpy).toHaveBeenCalled();
    expect(readSyncSpy).not.toHaveBeenCalled();

    // 2. doc_extract_text rejects oversized (> 32 MiB) sparse file BEFORE reading it into memory
    const bigTxtPath = path.join(attDir, 'oversized.txt');
    fs.writeFileSync(bigTxtPath, '');
    fs.truncateSync(bigTxtPath, 33 * 1024 * 1024);
    readPromiseSpy.mockClear();
    const bigDocRes = await server.kernel.tools.execute('main', admin.id, 'doc_extract_text', { path: bigTxtPath });
    expect(bigDocRes.isError).toBe(true);
    expect((bigDocRes.output as { error: string }).error).toMatch(/too large/i);
    expect(readPromiseSpy).not.toHaveBeenCalled();

    // 3. doc_extract_text extracts normal text file via fs.promises.readFile
    const okTxtPath = path.join(attDir, 'note.txt');
    fs.writeFileSync(okTxtPath, 'hello doc_extract_text async', 'utf8');
    const okDocRes = await server.kernel.tools.execute('main', admin.id, 'doc_extract_text', { path: okTxtPath });
    expect(okDocRes.isError).toBeFalsy();
    expect((okDocRes.output as { text: string }).text).toBe('hello doc_extract_text async');
  });
});
