import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import {
  startExecStream,
  terminateProcessGroupWithGrace,
} from '../src/box/local/exec.js';

describe('box exec stream bounds, backpressure & SIGKILL grace (w26)', () => {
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

  function makeStubbedEnv() {
    return { PATH: process.env.PATH };
  }

  function isProcessAlive(pid: number): boolean {
    if (pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  async function drainStream(stream: ReturnType<typeof startExecStream>) {
    const events: Record<string, unknown>[] = [];
    while (!stream.done || stream.queue.length > 0) {
      const ev = stream.queue.shift();
      if (ev) {
        events.push(ev);
      } else {
        await stream.waitForEvent();
      }
    }
    return events;
  }

  it('escalates SIGTERM to SIGKILL on abort for a process ignoring SIGTERM', async () => {
    if (process.platform === 'win32') return;

    const tmpDir = mkTmpDir('rokbot-stream-abort-kill-');
    const runningExecs = new Map<string, ChildProcess>();
    let idleNotified = 0;
    const ac = new AbortController();

    const code = 'process.on("SIGTERM", () => {}); process.stdout.write("ready\\n"); setInterval(() => {}, 1000);';
    const stream = startExecStream(
      { cmd: [process.execPath, '-e', code] },
      ac.signal,
      {
        id: 'stream-abort-sigkill',
        started: Date.now(),
        timeoutMs: 15_000,
        killGraceMs: 80,
        command: {
          cmd: process.execPath,
          args: ['-e', code],
          cwd: tmpDir,
          env: makeStubbedEnv(),
        },
        runningExecs,
        notifyIdle: () => {
          idleNotified += 1;
        },
      },
    );

    const events: Record<string, unknown>[] = [];
    let pid = 0;
    while (!stream.done || stream.queue.length > 0) {
      const ev = stream.pull();
      if (!ev) {
        await stream.waitForEvent();
        continue;
      }
      events.push(ev);
      if (ev.type === 'start') {
        pid = Number(ev.pid ?? 0);
      }
      if (ev.type === 'stdout') {
        const text = Buffer.from(String(ev.data ?? ''), 'base64').toString('utf8');
        if (text.includes('ready') && !ac.signal.aborted) {
          ac.abort();
        }
      }
    }

    const exitEv = events.find((ev) => ev.type === 'exit');
    expect(exitEv).toBeDefined();
    expect(exitEv?.cancelled).toBe(true);
    expect(exitEv?.signal).toBe('SIGKILL');
    expect(runningExecs.size).toBe(0);
    expect(idleNotified).toBe(1);
    expect(pid).toBeGreaterThan(0);
    expect(isProcessAlive(pid)).toBe(false);
  });

  it('escalates SIGTERM to SIGKILL on stream.close() for a process ignoring SIGTERM', async () => {
    if (process.platform === 'win32') return;

    const tmpDir = mkTmpDir('rokbot-stream-close-kill-');
    const runningExecs = new Map<string, ChildProcess>();

    const code = 'process.on("SIGTERM", () => {}); process.stdout.write("ready\\n"); setInterval(() => {}, 1000);';
    const stream = startExecStream(
      { cmd: [process.execPath, '-e', code] },
      undefined,
      {
        id: 'stream-close-sigkill',
        started: Date.now(),
        timeoutMs: 15_000,
        killGraceMs: 80,
        command: {
          cmd: process.execPath,
          args: ['-e', code],
          cwd: tmpDir,
          env: makeStubbedEnv(),
        },
        runningExecs,
        notifyIdle: () => {},
      },
    );

    const events: Record<string, unknown>[] = [];
    let pid = 0;
    let closed = false;
    while (!stream.done || stream.queue.length > 0) {
      const ev = stream.queue.shift();
      if (!ev) {
        await stream.waitForEvent();
        continue;
      }
      events.push(ev);
      if (ev.type === 'start') {
        pid = Number(ev.pid ?? 0);
      }
      if (ev.type === 'stdout' && !closed) {
        const text = Buffer.from(String(ev.data ?? ''), 'base64').toString('utf8');
        if (text.includes('ready')) {
          closed = true;
          stream.close();
        }
      }
    }

    const exitEv = events.find((ev) => ev.type === 'exit');
    expect(exitEv).toBeDefined();
    expect(exitEv?.cancelled).toBe(true);
    expect(exitEv?.signal).toBe('SIGKILL');
    expect(runningExecs.size).toBe(0);
    expect(pid).toBeGreaterThan(0);
    expect(isProcessAlive(pid)).toBe(false);
  });

  it('clears SIGKILL grace escalation timer when child exits cleanly on SIGTERM', async () => {
    if (process.platform === 'win32') return;

    const tmpDir = mkTmpDir('rokbot-stream-term-clean-');
    const runningExecs = new Map<string, ChildProcess>();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');

    const stream = startExecStream(
      { cmd: [process.execPath, '-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000);'] },
      undefined,
      {
        id: 'stream-clean-term',
        started: Date.now(),
        timeoutMs: 15_000,
        killGraceMs: 5_000,
        command: {
          cmd: process.execPath,
          args: ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000);'],
          cwd: tmpDir,
          env: makeStubbedEnv(),
        },
        runningExecs,
        notifyIdle: () => {},
      },
    );

    const events: Record<string, unknown>[] = [];
    let termSent = false;
    while (!stream.done || stream.queue.length > 0) {
      const ev = stream.pull();
      if (!ev) {
        await stream.waitForEvent();
        continue;
      }
      events.push(ev);
      if (ev.type === 'stdout' && !termSent) {
        termSent = true;
        const child = runningExecs.get('stream-clean-term');
        expect(child).toBeDefined();
        terminateProcessGroupWithGrace(child!, 5_000);
      }
    }

    const exitEv = events.find((ev) => ev.type === 'exit');
    expect(exitEv).toBeDefined();
    expect(exitEv?.signal).toBe('SIGTERM');
    expect(clearSpy).toHaveBeenCalled();
    expect(runningExecs.size).toBe(0);
  });

  it('enforces maxOutputBytes per stream in startExecStream and HostLocalBoxClient.execStream', async () => {
    const tmpDir = mkTmpDir('rokbot-stream-maxbytes-');
    const wsDir = path.join(tmpDir, 'ws');
    const homeDir = path.join(tmpDir, 'home');
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(wsDir, { recursive: true });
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

    const events: Record<string, unknown>[] = [];
    for await (const ev of client.execStream({
      cmd: [
        process.execPath,
        '-e',
        'process.stdout.write(Buffer.alloc(32768, 65)); process.stderr.write(Buffer.alloc(32768, 66));',
      ],
      maxOutputBytes: 4096,
      sandbox: 'off',
    })) {
      events.push(ev);
    }

    const stdoutBytes = events
      .filter((ev) => ev.type === 'stdout')
      .reduce((acc, ev) => acc + Buffer.from(String(ev.data ?? ''), 'base64').length, 0);
    const stderrBytes = events
      .filter((ev) => ev.type === 'stderr')
      .reduce((acc, ev) => acc + Buffer.from(String(ev.data ?? ''), 'base64').length, 0);
    const exitEv = events.find((ev) => ev.type === 'exit');

    expect(stdoutBytes).toBe(4096);
    expect(stderrBytes).toBe(4096);
    expect(exitEv).toBeDefined();
    expect(exitEv?.exitCode).toBe(0);
    expect(exitEv?.truncated).toBe(true);
  });

  it('applies backpressure (pause on high-water, resume on pull) without dropping bytes', async () => {
    const tmpDir = mkTmpDir('rokbot-stream-backpressure-');
    const runningExecs = new Map<string, ChildProcess>();

    // Emit 256 KiB in 4 KiB chunks so highWaterBytes (8 KiB) triggers pause promptly.
    const producerCode = [
      'const chunk = Buffer.alloc(4096, 88);',
      'let i = 0;',
      'function writeMore() {',
      '  while (i < 64) {',
      '    i += 1;',
      '    if (!process.stdout.write(chunk)) {',
      '      process.stdout.once("drain", writeMore);',
      '      return;',
      '    }',
      '  }',
      '  process.stdout.end();',
      '}',
      'writeMore();',
    ].join('\n');

    const stream = startExecStream(
      { cmd: [process.execPath, '-e', producerCode] },
      undefined,
      {
        id: 'stream-backpressure',
        started: Date.now(),
        timeoutMs: 15_000,
        maxOutputBytes: 512 * 1024,
        highWaterBytes: 8 * 1024,
        highWaterItems: 64,
        command: {
          cmd: process.execPath,
          args: ['-e', producerCode],
          cwd: tmpDir,
          env: makeStubbedEnv(),
        },
        runningExecs,
        notifyIdle: () => {},
      },
    );

    const child = runningExecs.get('stream-backpressure');
    expect(child).toBeDefined();
    const pauseSpy = vi.spyOn(child!.stdout!, 'pause');
    const resumeSpy = vi.spyOn(child!.stdout!, 'resume');

    // Wait briefly without consuming so the producer hits the high-water mark and pauses.
    const deadline = Date.now() + 3000;
    while (!stream.paused && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(stream.paused).toBe(true);
    expect(pauseSpy).toHaveBeenCalled();
    // Queue must stay bounded well below total 256 KiB output while consumer is stalled.
    expect(stream.queuedBytes).toBeLessThan(128 * 1024);

    // Now consume via pull()/queue.shift() and verify stream resumes and delivers all 256 KiB.
    const events = await drainStream(stream);
    expect(resumeSpy).toHaveBeenCalled();
    expect(stream.paused).toBe(false);
    expect(stream.queuedBytes).toBe(0);

    const totalStdoutBytes = events
      .filter((ev) => ev.type === 'stdout')
      .reduce((acc, ev) => acc + Buffer.from(String(ev.data ?? ''), 'base64').length, 0);
    const exitEv = events.find((ev) => ev.type === 'exit');

    expect(totalStdoutBytes).toBe(256 * 1024);
    expect(exitEv?.exitCode).toBe(0);
    expect(exitEv?.truncated).toBe(false);
    expect(runningExecs.size).toBe(0);
  });

  it('cleanly terminates and drains when close() is called while backpressure-paused', async () => {
    if (process.platform === 'win32') return;

    const tmpDir = mkTmpDir('rokbot-stream-paused-close-');
    const runningExecs = new Map<string, ChildProcess>();

    // Continuous noisy producer that ignores SIGTERM.
    const code = [
      'process.on("SIGTERM", () => {});',
      'const buf = Buffer.alloc(4096, 90);',
      'setInterval(() => { try { process.stdout.write(buf); } catch {} }, 1);',
    ].join(' ');

    const stream = startExecStream(
      { cmd: [process.execPath, '-e', code] },
      undefined,
      {
        id: 'stream-paused-close',
        started: Date.now(),
        timeoutMs: 15_000,
        killGraceMs: 80,
        highWaterBytes: 8 * 1024,
        command: {
          cmd: process.execPath,
          args: ['-e', code],
          cwd: tmpDir,
          env: makeStubbedEnv(),
        },
        runningExecs,
        notifyIdle: () => {},
      },
    );

    const deadline = Date.now() + 3000;
    while (!stream.paused && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(stream.paused).toBe(true);

    const queueLenAtClose = stream.queue.length;
    stream.close();

    const events = await drainStream(stream);
    const exitEv = events.find((ev) => ev.type === 'exit');
    expect(exitEv).toBeDefined();
    expect(exitEv?.cancelled).toBe(true);
    expect(exitEv?.signal).toBe('SIGKILL');
    // Closing stops queuing any further stdout/stderr frames beyond the exit frame.
    expect(events.length).toBeLessThanOrEqual(queueLenAtClose + 1);
    expect(runningExecs.size).toBe(0);
  });
});
