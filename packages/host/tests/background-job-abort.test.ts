import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackgroundJobManager } from '../src/kernel/engine/background-jobs.js';

describe.skipIf(process.platform === 'win32')('adaptive shell cancellation before promotion', () => {
  let cwd: string;
  let jobs: BackgroundJobManager;
  const exited = vi.fn();

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-inline-'));
    exited.mockClear();
    jobs = new BackgroundJobManager({ onJobExited: exited });
  });

  afterEach(() => {
    jobs.shutdownAll();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('does not launch a pre-aborted command, even with a pending promotion', async () => {
    const result = await jobs.runWithAutoPromote({
      agentId: 'main', cwd, command: 'touch launched',
      signal: AbortSignal.abort(), promoteSignal: AbortSignal.abort(),
    });
    expect(result).toMatchObject({ promoted: false, killed: true, exitCode: -1, durationMs: 0 });
    expect(fs.existsSync(path.join(cwd, 'launched'))).toBe(false);
    expect(jobs.listJobs()).toHaveLength(0);
  });

  it('seals promotion and stops descendants that ignore TERM without returning partial output', async () => {
    const controller = new AbortController();
    const promote = new AbortController();
    const inline = jobs.runWithAutoPromote({
      agentId: 'main', cwd, signal: controller.signal, promoteSignal: promote.signal,
      command: `echo HIDDEN; echo PRIVATE >&2; sh -c 'trap "" TERM; echo $$ > ready; sleep 5; touch stale' & wait`,
      promoteAfterMs: 10_000,
    });
    try {
      const ready = path.join(cwd, 'ready');
      await vi.waitFor(() => expect(fs.statSync(ready).size).toBeGreaterThan(0), { timeout: 3_000 });
      const descendant = Number(fs.readFileSync(ready, 'utf8'));
      expect(process.kill(descendant, 0)).toBe(true);
      const start = Date.now();
      controller.abort();
      promote.abort();
      expect(await inline).toMatchObject({ promoted: false, killed: true, exitCode: -1, stdout: '', stderr: '' });
      expect(Date.now() - start).toBeLessThan(1_500);
      await vi.waitFor(() => expect(() => process.kill(descendant, 0)).toThrow(/ESRCH/));
      expect(fs.existsSync(path.join(cwd, 'stale'))).toBe(false);
      expect(jobs.listJobs()).toHaveLength(0);
      expect(exited).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await inline;
    }
  });

  it('keeps an already promoted job independent of the original turn', async () => {
    const controller = new AbortController();
    const result = await jobs.runWithAutoPromote({
      agentId: 'main', cwd, command: 'sleep 0.1; echo completed',
      signal: controller.signal, promoteSignal: AbortSignal.abort(),
    });
    expect(result.promoted).toBe(true);
    if (!result.promoted) return;
    controller.abort();
    await vi.waitFor(() => expect(exited).toHaveBeenCalledOnce(), { timeout: 3_000 });
    const read = jobs.readJob('main', result.job.jobId);
    expect(read.job?.status).toBe('completed');
    expect(read.output).toContain('completed');
  });
});
