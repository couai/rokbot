import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSeatbeltProfile,
  classifyShellCommandSafety,
  detectOsSandboxBackend,
  wrapCommandWithOsSandbox,
} from '../src/box/os-sandbox.js';
import {
  atomicWriteJsonSync,
  FileObservationGuard,
  IdleCompactionScheduler,
  ModelObservationRecorder,
} from '../src/kernel/engine/index.js';
import {
  classifyWorkSideEffect,
  isAutoRedispatchRecommended,
  PendingWorkLedger,
} from '../src/kernel/turn-continuity.js';
import { HostServer } from '../src/server/app.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('harness v3: fs guard, atomic patch/rollback, OS sandbox, idle compaction & legacy parity', () => {
  it('allows creating new files, blocks unread existing overwrites when strict, and detects stale edits', () => {
    const guard = new FileObservationGuard();
    // Brand-new file allowed even with requireReadBeforeEdit=true
    expect(
      guard.checkWriteAllowed('main', '/ws/new.ts', { existed: false }, { requireReadBeforeEdit: true }),
    ).toEqual({ ok: true });

    // Existing unread file blocked when requireReadBeforeEdit=true
    const unread = guard.checkWriteAllowed(
      'main',
      '/ws/old.ts',
      { existed: true, sha256: 'aaa' },
      { requireReadBeforeEdit: true },
    );
    expect(unread.ok).toBe(false);
    expect(unread.code).toBe('READ_BEFORE_EDIT');

    // Observe then detect external modification
    guard.observe('main', '/ws/old.ts', { sha256: 'aaa', size: 10 });
    expect(
      guard.checkWriteAllowed('main', '/ws/old.ts', { existed: true, sha256: 'aaa' }),
    ).toEqual({ ok: true });
    const stale = guard.checkWriteAllowed('main', '/ws/old.ts', { existed: true, sha256: 'bbb' });
    expect(stale.ok).toBe(false);
    expect(stale.code).toBe('STALE_OBSERVATION');
    expect(
      guard.checkWriteAllowed('main', '/ws/old.ts', { existed: true, sha256: 'bbb' }, { force: true }),
    ).toEqual({ ok: true });
  });

  it('commits atomic box_apply_patch edits and rolls back modified/created files via turn snapshots', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-hv3-fs-'));
    const wsDir = path.join(dir, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    const server = new HostServer({
      dataDir: dir,
      host: '127.0.0.1',
      port: 0,
      forceDemoLlm: true,
      boxMode: 'host',
      hostBoxWorkspaceDir: wsDir,
    });
    await server.start();
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const admin = server.auth.setupFirstRun({ username: 'admin', password: 'password123' });

    const fileA = path.join(wsDir, 'a.txt');
    const fileB = path.join(wsDir, 'b.txt');
    fs.writeFileSync(fileA, 'alpha v1', 'utf8');

    // Failed patch leaves disk untouched
    const badPatch = await server.kernel.tools.execute(
      'main',
      admin.id,
      'box_apply_patch',
      {
        edits: [
          { path: fileA, oldString: 'alpha v1', newString: 'alpha v2' },
          { path: fileB, oldString: 'missing', newString: 'x' },
        ],
      },
      { requestId: 'req-fail' },
    );
    expect(badPatch.isError).toBe(true);
    expect(fs.readFileSync(fileA, 'utf8')).toBe('alpha v1');

    // Valid atomic patch edits A and creates B, recording turn snapshots
    const okPatch = await server.kernel.tools.execute(
      'main',
      admin.id,
      'box_apply_patch',
      {
        edits: [
          { path: fileA, oldString: 'alpha v1', newString: 'alpha v2' },
          { path: fileB, newString: 'beta created', createIfMissing: true },
        ],
      },
      { requestId: 'req-1' },
    );
    expect(okPatch.isError).toBeFalsy();
    expect(fs.readFileSync(fileA, 'utf8')).toBe('alpha v2');
    expect(fs.readFileSync(fileB, 'utf8')).toBe('beta created');

    const listed = await server.kernel.tools.execute('main', admin.id, 'ListTurnFileChanges', {});
    expect((listed.output as { snapshots: unknown[] }).snapshots.length).toBe(2);

    // Roll back turn req-1 restores A and deletes B
    const rb = await server.kernel.tools.execute('main', admin.id, 'RollbackTurnFiles', {
      requestIds: ['req-1'],
    });
    expect(rb.isError).toBeFalsy();
    expect(fs.readFileSync(fileA, 'utf8')).toBe('alpha v1');
    expect(fs.existsSync(fileB)).toBe(false);
  });

  it('builds Seatbelt profiles, classifies read-only shell commands, and wraps sandbox invocations', () => {
    const profile = buildSeatbeltProfile('workspace-write', ['/tmp/ws']);
    expect(profile).toContain('(deny file-write*)');
    expect(profile).toContain('(subpath "/tmp/ws")');

    expect(classifyShellCommandSafety('git status && ls -la').readOnly).toBe(true);
    expect(classifyShellCommandSafety('echo hi > out.txt').readOnly).toBe(false);
    expect(classifyShellCommandSafety('rm -rf /tmp/foo').readOnly).toBe(false);
    expect(classifyShellCommandSafety('git push origin main').readOnly).toBe(false);

    const wrapped = wrapCommandWithOsSandbox('/bin/sh', ['-c', 'ls'], {
      mode: 'read-only',
      backendOverride: 'seatbelt',
    });
    expect(wrapped.applied).toBe(true);
    expect(wrapped.cmd).toBe('/usr/bin/sandbox-exec');
    expect(detectOsSandboxBackend()).toBeTypeOf('string');
  });

  it('runs idle compaction scheduler, atomic JSON mirror, continuity classification, and secret-scrubbing observer', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-hv3-legacy-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    // Atomic JSON write
    const mirrorPath = path.join(dir, 'handoff.json');
    atomicWriteJsonSync(mirrorPath, { ok: true, count: 42 });
    expect(JSON.parse(fs.readFileSync(mirrorPath, 'utf8'))).toEqual({ ok: true, count: 42 });

    // PendingWorkLedger sideEffectClass + orphan detection + atomic mirror
    const memScope = new Map<string, unknown>();
    const fakeDb = {
      dataDir: dir,
      getJsonScope: <T>(k: string, fallback: T): T => (memScope.has(k) ? (memScope.get(k) as T) : fallback),
      setJsonScope: (k: string, v: unknown) => { memScope.set(k, v); },
    };
    const ledger = new PendingWorkLedger(fakeDb, 'boot-1', { mirrorPath });
    const k1 = ledger.beginTurn('main', 'w1', 'read logs', Date.now(), { runnerId: 'r-dead' });
    ledger.updateTurnProgress(k1, { lastActivity: 'box_read_file', toolCallCount: 1 });
    const k2 = ledger.beginTurn('main', 'w2', 'deploy app', Date.now(), { runnerId: 'r-dead' });
    ledger.updateTurnProgress(k2, { lastActivity: 'box_write_file', toolCallCount: 1 });
    await ledger.drainMirror();
    expect(fs.existsSync(mirrorPath)).toBe(true);
    const orphans = ledger.detectOrphanedEntries(new Set(['r-alive']));
    expect(orphans.length).toBe(2);
    const oRead = orphans.find((o) => o.entry.workId === 'w1')!;
    const oWrite = orphans.find((o) => o.entry.workId === 'w2')!;
    expect(oRead.sideEffectClass).toBe('read-only');
    expect(oRead.autoRedispatchRecommended).toBe(true);
    expect(oWrite.sideEffectClass).toBe('mutating');
    expect(oWrite.autoRedispatchRecommended).toBe(false);
    expect(classifyWorkSideEffect({ lastActivity: 'WebSearch', toolCallCount: 1 })).toBe('read-only');
    expect(isAutoRedispatchRecommended(oWrite.entry)).toBe(false);

    // Idle compaction scheduler
    let compactedAgents: string[] = [];
    const sched = new IdleCompactionScheduler(
      {
        isRunning: () => false,
        getContextWindowTokens: () => 10_000,
        compactAgent: async (id) => {
          compactedAgents.push(id);
          return id === 'main';
        },
      },
      { idleMs: 1_000, minGrowthTokens: 1_000, capPercent: 90, failureCooldownMs: 5_000 },
    );
    const t0 = 1_000_000;
    sched.markActivity('main', 6_000, t0);
    expect(sched.shouldCompactAgent('main', { now: t0 + 500 })).toBe(false);
    expect(sched.shouldCompactAgent('main', { now: t0 + 1_500 })).toBe(true);
    const ran = await sched.tick(t0 + 1_500);
    expect(ran).toEqual(['main']);
    expect(compactedAgents).toEqual(['main']);

    // ModelObservationRecorder strips base64 images & scrubs secrets
    const obs = new ModelObservationRecorder(dir, { enabled: true });
    obs.record({
      agentId: 'main',
      model: 'mock',
      request: {
        apiKey: 'sk-1234567890abcdefghijklmnop',
        note: 'Authorization Bearer secret-token-value',
        img: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      },
    });
    const rawLine = fs.readFileSync(obs.getFilePath(), 'utf8').trim();
    expect(rawLine).not.toContain('sk-1234567890');
    expect(rawLine).not.toContain('secret-token-value');
    expect(rawLine).not.toContain('iVBORw0KGgo');
    expect(rawLine).toContain('<base64-image');
    expect(rawLine).toContain('<REDACTED>');
  });
});
