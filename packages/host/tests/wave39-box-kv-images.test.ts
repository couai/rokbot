import crypto from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostLocalBoxClient } from '../src/box/host-local-box.js';
import { DEFAULT_MAX_OUTPUT_BYTES, runExec, startExecStream } from '../src/box/local/exec.js';
import { withPathMutationLock } from '../src/box/local/files.js';
import type { ChatHistory } from '../src/kernel/chat-history.js';
import { createStepRequestTurnCache, prepareStepRequest } from '../src/kernel/turn-step-request.js';
import { readSafeAgentLocalFile, resolveAndLoadAgyImages } from '../src/plugins/engine/tool-images.js';
import { createHostServer, type HostServer } from '../src/server/app.js';

describe('Wave 39 P1 fixes: box exec/files, KV automation surface cache', () => {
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

  function bootServer(): { server: HostServer; adminId: string } {
    const dataDir = mkTmpDir('rokbot-w39-kv-');
    const server = createHostServer({ dataDir, port: 0, forceDemoLlm: true });
    cleanups.push(() => server.stop());
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });
    return { server, adminId: admin.id };
  }

  it('hits stepToolSurfaceCache on repeated isolated automation turns and scopes turnCache by automationId & extraAllowedTools', () => {
    const { server, adminId } = bootServer();
    const agent = server.db.getAgentRecord('main')!;
    const routeSnapshot = server.router.snapshotRoute('main');
    const history = (server.kernel as unknown as { history: ChatHistory }).history;

    const callPrepare = (
      turnCache: ReturnType<typeof createStepRequestTurnCache>,
      automationRun?: {
        runId: string;
        automationId: string;
        automationName: string;
        startedAtMs: number;
        runTimeoutMs: number;
        unattendedPolicy: 'ask';
        extraAllowedTools?: string[];
      },
    ) =>
      prepareStepRequest(
        {
          db: server.db,
          router: server.router,
          tools: server.kernel.tools,
          history,
          lastObservedContext: new Map(),
          planRequestContext: async () => ({
            messages: [],
            nextSentState: { sourceHashes: [], messages: [], rebuiltTokens: 0, appends: 0 },
            rebuildReason: 'none',
            estimatedTokens: 0,
            selectMessagesForProvider: () => [],
          }),
        },
        {
          conversation: agent,
          speaker: agent,
          userId: adminId,
          requestId: 'req-w39',
          messages: [{ role: 'user', content: 'run automation' }],
          sentState: null,
          routeSnapshot,
          lastStepWasCuaVisual: false,
          stepSignal: new AbortController().signal,
          shareParentPrefixForAutomation: false,
          turnOpts: {
            role: 'automation',
            ...(automationRun ? { automationRun } : {}),
          },
          turnCache,
        },
      );

    // 1. Two separate isolated automation turns (fresh turnCache each) hit stepToolSurfaceCache
    const baseRun = {
      runId: 'run-1',
      automationId: 'auto-1',
      automationName: 'Watcher',
      startedAtMs: Date.now(),
      runTimeoutMs: 15_000,
      unattendedPolicy: 'ask' as const,
    };
    const r1 = callPrepare(createStepRequestTurnCache(), baseRun);
    const r2 = callPrepare(createStepRequestTurnCache(), { ...baseRun, runId: 'run-2', automationId: 'auto-2' });

    expect(r2.offeredTools).toBe(r1.offeredTools);
    expect(r2.offeredToolNames).toBe(r1.offeredToolNames);
    expect(r1.offeredToolNames.has('UpdateProfile')).toBe(false);
    expect(r1.offeredToolNames.has('ManagePlugin')).toBe(false);
    expect(r1.offeredToolNames.has('CreateRoutine')).toBe(true);
    expect(r1.offeredToolNames.has('SetRoutineEnabled')).toBe(true);

    // 2. Shared turnCache MUST NOT alias when extraAllowedTools or automationId presence changes
    const sharedTurnCache = createStepRequestTurnCache();
    const s1 = callPrepare(sharedTurnCache, baseRun);
    expect(s1.offeredToolNames.has('UpdateProfile')).toBe(false);

    const s2 = callPrepare(sharedTurnCache, {
      ...baseRun,
      extraAllowedTools: ['UpdateProfile'],
    });
    expect(s2.offeredTools).not.toBe(s1.offeredTools);
    expect(s2.offeredToolNames.has('UpdateProfile')).toBe(true);
    expect(s2.offeredToolNames.has('ManagePlugin')).toBe(false);

    // Repeating with the same extraAllowedTools in a fresh turnCache hits stepToolSurfaceCache for that policy
    const s2Repeat = callPrepare(createStepRequestTurnCache(), {
      ...baseRun,
      extraAllowedTools: ['UpdateProfile'],
    });
    expect(s2Repeat.offeredTools).toBe(s2.offeredTools);
    expect(s2Repeat.offeredToolNames.has('UpdateProfile')).toBe(true);
    expect(s2Repeat.offeredToolNames.has('ManagePlugin')).toBe(false);

    // Changing from active automationId -> no automationRun in the same turnCache drops CreateRoutine/SetRoutineEnabled
    const s3 = callPrepare(sharedTurnCache, undefined);
    expect(s3.offeredTools).not.toBe(s2.offeredTools);
    expect(s3.offeredToolNames.has('CreateRoutine')).toBe(false);
    expect(s3.offeredToolNames.has('SetRoutineEnabled')).toBe(false);
    expect(s3.offeredToolNames.has('UpdateProfile')).toBe(false);
  });

  it('guards NaN and Infinity in timeoutMs and maxOutputBytes across exec, execStream, runExec, and startExecStream', async () => {
    const tmpDir = mkTmpDir('rokbot-w39-nan-');
    const { client } = createBoxClient(tmpDir);

    // Generate > DEFAULT_MAX_OUTPUT_BYTES (1 MiB) of output so any disabled truncation fails immediately.
    const emitScript =
      'setTimeout(() => { process.stdout.write(Buffer.alloc(1300 * 1024, 65)); }, 120);';

    const execNan = await client.exec({
      cmd: [process.execPath, '-e', emitScript],
      timeoutMs: Number.NaN,
      maxOutputBytes: Number.NaN,
      sandbox: 'off',
    });
    expect(execNan.timedOut).toBe(false);
    expect(execNan.exitCode).toBe(0);
    expect(execNan.truncated).toBe(true);
    expect(Buffer.byteLength(execNan.stdout, 'utf8')).toBe(DEFAULT_MAX_OUTPUT_BYTES);

    const execInf = await client.exec({
      cmd: [process.execPath, '-e', emitScript],
      timeoutMs: Number.POSITIVE_INFINITY,
      maxOutputBytes: Number.POSITIVE_INFINITY,
      sandbox: 'off',
    });
    expect(execInf.timedOut).toBe(false);
    expect(execInf.exitCode).toBe(0);
    expect(execInf.truncated).toBe(true);
    expect(Buffer.byteLength(execInf.stdout, 'utf8')).toBe(DEFAULT_MAX_OUTPUT_BYTES);

    // execStream with NaN timeoutMs and NaN maxOutputBytes still truncates at DEFAULT_MAX_OUTPUT_BYTES
    const streamEvents: Record<string, unknown>[] = [];
    for await (const ev of client.execStream({
      cmd: [process.execPath, '-e', emitScript],
      timeoutMs: Number.NaN,
      maxOutputBytes: Number.NaN,
      sandbox: 'off',
    })) {
      streamEvents.push(ev);
    }
    const streamStdoutBytes = streamEvents
      .filter((ev) => ev.type === 'stdout')
      .reduce((acc, ev) => acc + Buffer.from(String(ev.data ?? ''), 'base64').length, 0);
    const streamExit = streamEvents.find((ev) => ev.type === 'exit');
    expect(streamStdoutBytes).toBe(DEFAULT_MAX_OUTPUT_BYTES);
    expect(streamExit?.timedOut).toBe(false);
    expect(streamExit?.exitCode).toBe(0);
    expect(streamExit?.truncated).toBe(true);

    // Direct runExec & startExecStream with NaN timeoutMs / maxOutputBytes
    const runningExecs = new Map<string, ChildProcess>();
    const directRun = await runExec(
      { cmd: [process.execPath, '-e', emitScript] },
      undefined,
      {
        id: 'direct-nan-run',
        started: Date.now(),
        timeoutMs: Number.NaN,
        maxOutputBytes: Number.NaN,
        command: {
          cmd: process.execPath,
          args: ['-e', emitScript],
          cwd: tmpDir,
          env: { PATH: process.env.PATH },
        },
        runningExecs,
        notifyIdle: () => {},
      },
    );
    expect(directRun.timedOut).toBe(false);
    expect(directRun.truncated).toBe(true);
    expect(Buffer.byteLength(directRun.stdout, 'utf8')).toBe(DEFAULT_MAX_OUTPUT_BYTES);

    const directStream = startExecStream(
      { cmd: [process.execPath, '-e', 'setTimeout(() => process.stdout.write("ok"), 120);'] },
      undefined,
      {
        id: 'direct-nan-stream',
        started: Date.now(),
        timeoutMs: Number.NaN,
        maxOutputBytes: Number.NaN,
        command: {
          cmd: process.execPath,
          args: ['-e', 'setTimeout(() => process.stdout.write("ok"), 120);'],
          cwd: tmpDir,
          env: { PATH: process.env.PATH },
        },
        runningExecs,
        notifyIdle: () => {},
      },
    );
    const directEvents: Record<string, unknown>[] = [];
    while (!directStream.done || directStream.queue.length > 0) {
      const ev = directStream.pull();
      if (ev) directEvents.push(ev);
      else await directStream.waitForEvent();
    }
    const directExit = directEvents.find((ev) => ev.type === 'exit');
    expect(directExit?.timedOut).toBe(false);
    expect(directExit?.exitCode).toBe(0);
  });

  it('runs preflightExec in execStream without creating cwd and wakes waitForEvent() promptly on close()', async () => {
    const tmpDir = mkTmpDir('rokbot-w39-stream-');
    const { wsDir, client } = createBoxClient(tmpDir);

    // 1. Pre-aborted signal fails fast before prepareExec/cwd creation
    const ac = new AbortController();
    ac.abort();
    const missingCwd = path.join(wsDir, 'never-created-cwd');
    const abortedEvents: Record<string, unknown>[] = [];
    for await (const ev of client.execStream(
      { cmd: [process.execPath, '-e', 'console.log("hi")'], cwd: '/workspace/never-created-cwd', sandbox: 'off' },
      ac.signal,
    )) {
      abortedEvents.push(ev);
    }
    expect(fs.existsSync(missingCwd)).toBe(false);
    expect(abortedEvents.find((e) => e.type === 'exit')).toMatchObject({
      type: 'exit',
      exitCode: -1,
      cancelled: true,
    });

    // 2. Empty command array fails preflight without creating cwd
    const emptyEvents: Record<string, unknown>[] = [];
    for await (const ev of client.execStream(
      { cmd: [], cwd: '/workspace/never-created-cwd', sandbox: 'off' },
    )) {
      emptyEvents.push(ev);
    }
    expect(fs.existsSync(missingCwd)).toBe(false);
    expect(emptyEvents.find((e) => e.type === 'exit')).toMatchObject({
      type: 'exit',
      exitCode: -1,
      cancelled: false,
    });

    // 3. startExecStream close() wakes a pending waitForEvent() promptly (before killGraceMs expires)
    if (process.platform === 'win32') return;
    const runningExecs = new Map<string, ChildProcess>();
    const stream = startExecStream(
      { cmd: [process.execPath, '-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'] },
      undefined,
      {
        id: 'wake-on-close',
        started: Date.now(),
        timeoutMs: 15_000,
        killGraceMs: 2_000,
        command: {
          cmd: process.execPath,
          args: ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
          cwd: tmpDir,
          env: { PATH: process.env.PATH },
        },
        runningExecs,
        notifyIdle: () => {},
      },
    );

    // Drain the initial 'start' event so queue is empty.
    expect(stream.pull()?.type).toBe('start');
    expect(stream.queue.length).toBe(0);

    const waitStartedAt = Date.now();
    const waiting = stream.waitForEvent().then(() => Date.now() - waitStartedAt);
    stream.close();
    const wakeElapsedMs = await waiting;
    // Must wake promptly (< 500ms) rather than hanging for killGraceMs (2000ms) or forever.
    expect(wakeElapsedMs).toBeLessThan(500);

    // Drain remaining exit event to leave no child behind.
    while (!stream.done || stream.queue.length > 0) {
      if (!stream.pull()) await stream.waitForEvent();
    }
    expect(runningExecs.size).toBe(0);
  });

  it('revalidates non-workspace writeFileChunk ancestor symlinks inside withPathMutationLock before writing or renaming', async () => {
    if (process.platform === 'win32') return;

    const tmpDir = mkTmpDir('rokbot-w39-files-');
    const { wsDir, dataDir, outsideDir, client } = createBoxClient(tmpDir);
    const realWsDir = fs.realpathSync(wsDir);

    // Case A: Non-staged writeFileChunk (workspaceOnly: false) detects parent symlink swap to outsideDir
    const subDir = path.join(realWsDir, 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    const targetLogical = '/workspace/sub/escaped.txt';
    const targetResolved = path.join(subDir, 'escaped.txt');
    const outsideTarget = path.join(outsideDir, 'escaped.txt');

    let writePromiseA!: Promise<Record<string, unknown>>;
    await withPathMutationLock(`fs:${targetResolved}`, async () => {
      writePromiseA = client.writeFileChunk({
        path: targetLogical,
        offset: 0,
        data: Buffer.from('pwned', 'utf8').toString('base64'),
        truncate: true,
        workspaceOnly: false,
      });
      await new Promise((r) => setTimeout(r, 15));
      fs.rmSync(subDir, { recursive: true, force: true });
      fs.symlinkSync(outsideDir, subDir);
    });

    await expect(writePromiseA).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });
    expect(fs.existsSync(outsideTarget)).toBe(false);

    // Case B: Staged writeFileChunk (final: true, fileSha256, workspaceOnly: false) detects parent symlink swap to blocked dataDir
    const subDir2 = path.join(realWsDir, 'sub2');
    fs.mkdirSync(subDir2, { recursive: true });
    const targetLogical2 = '/workspace/sub2/vault.txt';
    const targetResolved2 = path.join(subDir2, 'vault.txt');
    const payload = Buffer.from('staged-secret', 'utf8');
    const fileSha = crypto.createHash('sha256').update(payload).digest('hex');

    let writePromiseB!: Promise<Record<string, unknown>>;
    await withPathMutationLock(`fs:${targetResolved2}`, async () => {
      writePromiseB = client.writeFileChunk({
        path: targetLogical2,
        offset: 0,
        data: payload.toString('base64'),
        truncate: true,
        final: true,
        fileSha256: fileSha,
        workspaceOnly: false,
      });
      await new Promise((r) => setTimeout(r, 15));
      fs.rmSync(subDir2, { recursive: true, force: true });
      fs.symlinkSync(dataDir, subDir2);
    });

    await expect(writePromiseB).rejects.toMatchObject({ status: 403, code: 'path_forbidden' });
    expect(fs.existsSync(path.join(dataDir, 'vault.txt'))).toBe(false);
  });

  it('resolves images in resolveAndLoadAgyImages with bounded parallelism, async ImageSource support, and order preservation', async () => {
    const tmpDir = mkTmpDir('rokbot-w39-img-');
    const agentsDir = path.join(tmpDir, 'agents');
    const attDir = path.join(agentsDir, 'main', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });

    const TINY_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const names = Array.from({ length: 6 }, (_, i) => `shot-${i}.png`);
    for (const name of names) {
      fs.writeFileSync(path.join(attDir, name), TINY_PNG);
    }

    let activeReads = 0;
    let peakConcurrency = 0;
    const loaded = await resolveAndLoadAgyImages(
      {
        agentsDir,
        async readSafeAgentLocalFile(filePath, ownerAgentId, label) {
          activeReads += 1;
          peakConcurrency = Math.max(peakConcurrency, activeReads);
          await new Promise((r) => setTimeout(r, 15));
          try {
            return readSafeAgentLocalFile(agentsDir, filePath, ownerAgentId, label);
          } finally {
            activeReads -= 1;
          }
        },
        async findSyncedWorkspaceAttachment() {
          return null;
        },
      },
      names.map((n) => `attachments/${n}`),
      'main',
    );

    expect(loaded).toHaveLength(6);
    expect(loaded.map((item) => item.fileName)).toEqual(names);
    expect(peakConcurrency).toBeGreaterThan(1);
    expect(peakConcurrency).toBeLessThanOrEqual(4);
  });
});
