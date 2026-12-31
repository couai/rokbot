import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { executeLocalCommand } from '../src/main/local-exec.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('executeLocalCommand AbortSignal support (wave 23C)', () => {
  it('rejects immediately when options.signal is already aborted before spawning', async () => {
    const workDir = makeTempDir('rokbot-exec-preabort-');
    const markerFile = path.join(workDir, 'should-not-exist.txt');
    const ac = new AbortController();
    ac.abort();

    await expect(
      executeLocalCommand(
        {
          command: process.execPath,
          args: ['-e', `require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran')`],
          cwd: workDir,
          timeoutMs: 300_000,
        },
        { homeDir: workDir, signal: ac.signal },
      ),
    ).rejects.toThrow(/abort/i);

    expect(fs.existsSync(markerFile)).toBe(false);
  });

  it('kills running child process cleanly on abort without waiting 300s', async () => {
    const workDir = makeTempDir('rokbot-exec-abort-');
    const pidFile = path.join(workDir, 'child.pid');
    const ac = new AbortController();

    const startedAt = Date.now();
    const execPromise = executeLocalCommand(
      {
        command: process.execPath,
        args: [
          '-e',
          `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
        ],
        cwd: workDir,
        timeoutMs: 300_000,
      },
      { homeDir: workDir, signal: ac.signal },
    );

    // Wait until child has started and written its PID
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(fs.existsSync(pidFile)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(Number.isFinite(pid) && pid > 0).toBe(true);

    ac.abort();
    await expect(execPromise).rejects.toThrow(/abort/i);

    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(10_000);
    expect(isPidAlive(pid)).toBe(false);
  });

  it('escalates SIGTERM -> SIGKILL when child ignores SIGTERM and settles with abort error', async () => {
    if (process.platform === 'win32') return;
    const workDir = makeTempDir('rokbot-exec-sigkill-');
    const pidFile = path.join(workDir, 'stubborn.pid');
    const ac = new AbortController();

    const startedAt = Date.now();
    const execPromise = executeLocalCommand(
      {
        command: process.execPath,
        args: [
          '-e',
          `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
        ],
        cwd: workDir,
        timeoutMs: 300_000,
      },
      { homeDir: workDir, signal: ac.signal },
    );

    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(fs.existsSync(pidFile)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(Number.isFinite(pid) && pid > 0).toBe(true);

    // Give child a moment to install SIGTERM handler
    await new Promise((r) => setTimeout(r, 50));
    ac.abort();

    await expect(execPromise).rejects.toThrow(/abort/i);
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeGreaterThanOrEqual(1_400);
    expect(elapsedMs).toBeLessThan(10_000);
    expect(isPidAlive(pid)).toBe(false);
  });

  it('preserves existing 1-arg and 2-arg signatures without signal', async () => {
    const workDir = makeTempDir('rokbot-exec-normal-');
    const res = await executeLocalCommand(
      {
        command: process.execPath,
        args: ['-e', 'process.stdout.write("ok-w23")'],
        cwd: workDir,
      },
      { homeDir: workDir },
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('ok-w23');
    expect(res.timedOut).toBe(false);
  });
});
