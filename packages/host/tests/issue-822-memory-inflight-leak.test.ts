import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import {
  HybridMemoryEngine,
  MemoryExtractionController,
  type MemoryLlmStreamParams,
} from '../src/kernel/engine/index.js';
import { HostDatabase } from '../src/storage/db.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${ms}ms waiting for: ${label}`));
    }, ms);
    timer.unref?.();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function makeTempDb(agentIds: string[], opts?: { group?: { id: string; memberIds: string[] } }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-issue-822-'));
  const db = new HostDatabase(dir);
  const now = Date.now();
  db.db
    .prepare(
      "INSERT INTO users (id, username, display_name, password_hash, role, created_at_ms, updated_at_ms) VALUES ('u1', 'u1', 'U1', 'h', 'admin', ?, ?)",
    )
    .run(now, now);
  const user = db.getUserById('u1')!;
  for (const id of agentIds) {
    db.db
      .prepare(
        "INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES (?, ?, 'u1', 0, ?, ?)",
      )
      .run(id, id, now, now);
  }
  if (opts?.group) {
    db.db
      .prepare(
        "INSERT INTO agents (id, name, owner_user_id, is_group, created_at_ms, updated_at_ms) VALUES (?, ?, 'u1', 1, ?, ?)",
      )
      .run(opts.group.id, opts.group.id, now, now);
    const ins = db.db.prepare('INSERT INTO group_members (group_id, member_agent_id, position) VALUES (?, ?, ?)');
    opts.group.memberIds.forEach((m, idx) => ins.run(opts.group!.id, m, idx));
  }
  const cleanup = () => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  cleanups.push(cleanup);
  return { db, user, cleanup };
}

describe('Issue #822: memory-extractor in-flight registration & release hardening', () => {
  it('reproduces & fixes no_new_messages sync early return leak so subsequent extract and worker waiters recover', async () => {
    const { db, user } = makeTempDb(['bot-a']);
    db.saveMemoryConfig({ enabled: true, minNewTurns: 1, idleSeconds: 10 });
    const bus = new EventBus(db);
    const engine = new HybridMemoryEngine(db);

    let llmCalls = 0;
    const ctrl = new MemoryExtractionController({
      db,
      bus,
      memoryEngine: engine,
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
      streamMemoryLlmFn: async () => {
        llmCalls += 1;
        return JSON.stringify({
          operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'Deploy target is k8s-prod-eu' }],
        });
      },
    });
    cleanups.push(() => ctrl.stop());

    // 1. Trigger extract when transcript is empty -> synchronous return 'no_new_messages'
    const r1 = await withTimeout(ctrl.extractIncrementalForAgent('bot-a'), 2000, 'first no_new_messages extract');
    expect(r1.skippedReason).toBe('no_new_messages');

    // 2. Append meaningful message and trigger extract again -> MUST NOT be stuck in_flight
    db.appendTranscriptEntry('bot-a', {
      kind: 'message',
      id: 'm1',
      role: 'user',
      content: 'Remember our deploy target is k8s-prod-eu cluster.',
      timestampMs: 1_000,
    });
    const r2 = await withTimeout(ctrl.extractIncrementalForAgent('bot-a'), 2000, 'recovery extract after no_new_messages');
    expect(r2.skippedReason).not.toBe('in_flight');
    expect(r2.ok).toBe(true);
    expect(r2.added).toBe(1);
    expect(llmCalls).toBe(1);

    // 3. Another no_new_messages at cursor end, followed by Plan B worker settle -> waiter MUST exit cleanly
    const r3 = await withTimeout(ctrl.extractIncrementalForAgent('bot-a'), 2000, 'second no_new_messages');
    expect(r3.skippedReason).toBe('no_new_messages');

    const wRes = await withTimeout(
      ctrl.noteWorkerSettled({
        agentId: 'bot-a',
        userId: user.id,
        subagentId: 'sub-1',
        subagentType: 'generalPurpose',
        taskPrompt: 'Verify CI cache location',
        summary: 'CI build cache lives in s3://rokbot-ci-cache/eu-west-1 for all runners.',
      }),
      2000,
      'noteWorkerSettled after no_new_messages',
    );
    expect(wRes.ok).toBe(true);
    expect(llmCalls).toBe(2);
  });

  it('does not leak inFlightExtract on noise_gate, demo_mode, synchronous throw, or async rejection', async () => {
    const { db } = makeTempDb(['bot-noise', 'bot-demo', 'bot-sync-err', 'bot-async-err']);
    db.saveMemoryConfig({ enabled: true, minNewTurns: 1, idleSeconds: 10 });
    const bus = new EventBus(db);
    const engine = new HybridMemoryEngine(db);

    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    // A. noise_gate (< 24 chars, no explicit signal)
    let demoMode = false;
    let shouldFailAsync = false;
    const ctrl = new MemoryExtractionController({
      db,
      bus,
      memoryEngine: engine,
      isDemoLlmMode: () => demoMode,
      getVaultPlaintexts: (userId, agentId) => {
        if (agentId === 'bot-sync-err') {
          throw new Error('sync vault failure');
        }
        void userId;
        return [];
      },
      streamMemoryLlmFn: async () => {
        if (shouldFailAsync) {
          throw new Error('async llm failure');
        }
        return JSON.stringify({
          operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'Recovered durable fact after failure' }],
        });
      },
    });
    cleanups.push(() => ctrl.stop());

    db.appendTranscriptEntry('bot-noise', {
      kind: 'message',
      id: 'n1',
      role: 'user',
      content: 'hi ok',
      timestampMs: 1_000,
    });
    const noiseRes = await withTimeout(ctrl.extractIncrementalForAgent('bot-noise'), 2000, 'noise_gate');
    expect(noiseRes.skippedReason).toBe('noise_gate');

    db.appendTranscriptEntry('bot-noise', {
      kind: 'message',
      id: 'n2',
      role: 'user',
      content: 'Remember our database primary runs on PostgreSQL 16.4.',
      timestampMs: 2_000,
    });
    const noiseRecov = await withTimeout(ctrl.extractIncrementalForAgent('bot-noise'), 2000, 'recover after noise_gate');
    expect(noiseRecov.skippedReason).not.toBe('in_flight');
    expect(noiseRecov.added).toBe(1);

    // B. demo mode synchronous return (skips await streamMemoryLlmFn -> llm_unavailable_fallback)
    demoMode = true;
    db.appendTranscriptEntry('bot-demo', {
      kind: 'message',
      id: 'd1',
      role: 'user',
      content: 'Remember our staging environment uses port 8443.',
      timestampMs: 1_000,
    });
    const demoRes = await withTimeout(ctrl.extractIncrementalForAgent('bot-demo'), 2000, 'demo mode sync return');
    expect(demoRes.skippedReason).toBe('llm_unavailable_fallback');

    demoMode = false;
    db.appendTranscriptEntry('bot-demo', {
      kind: 'message',
      id: 'd2',
      role: 'user',
      content: 'Remember our production environment uses port 9443.',
      timestampMs: 2_000,
    });
    const demoRecov = await withTimeout(ctrl.extractIncrementalForAgent('bot-demo'), 2000, 'recover after demo mode');
    expect(demoRecov.skippedReason).not.toBe('in_flight');
    expect(demoRecov.added).toBe(1);

    // C. Synchronous throw before first await (getVaultPlaintexts throws synchronously)
    db.appendTranscriptEntry('bot-sync-err', {
      kind: 'message',
      id: 'se1',
      role: 'user',
      content: 'Remember this message triggers synchronous getVaultPlaintexts throw.',
      timestampMs: 1_000,
    });
    const syncErrRes = await withTimeout(ctrl.extractIncrementalForAgent('bot-sync-err'), 2000, 'sync throw caught');
    expect(syncErrRes.ok).toBe(false);

    // Ensure flushBeforeCompaction waiter can exit and next call isn't stuck in_flight
    await withTimeout(ctrl.flushBeforeCompaction('bot-sync-err'), 2000, 'flush after sync throw');

    // D. Async rejection from streamMemoryLlmFn
    shouldFailAsync = true;
    db.appendTranscriptEntry('bot-async-err', {
      kind: 'message',
      id: 'ae1',
      role: 'user',
      content: 'Remember that async extraction errors must release in-flight lock.',
      timestampMs: 1_000,
    });
    const asyncErrRes = await withTimeout(ctrl.extractIncrementalForAgent('bot-async-err'), 2000, 'async rejection');
    expect(asyncErrRes.ok).toBe(false);

    shouldFailAsync = false;
    const asyncRecov = await withTimeout(ctrl.extractIncrementalForAgent('bot-async-err'), 2000, 'recover after async rejection');
    expect(asyncRecov.skippedReason).not.toBe('in_flight');
    expect(asyncRecov.added).toBe(1);

    await new Promise((r) => setTimeout(r, 20));
    expect(unhandled).toHaveLength(0);
  });

  it('does not leak inFlightDream on demo-mode / sync-throw / async-reject in runDreamConsolidation', async () => {
    const { db } = makeTempDb(['dream-demo', 'dream-err']);
    db.saveMemoryConfig({ enabled: true, autoDreamEnabled: true });
    for (const agentId of ['dream-demo', 'dream-err']) {
      for (let i = 0; i < 2; i += 1) {
        db.upsertMemoryItem({
          scope: 'agent',
          ownerId: agentId,
          category: 'fact',
          title: `Fact ${i}`,
          content: `Fact ${i} for ${agentId} with durable detail`,
          tags: [],
          importance: 1,
          pinned: false,
          source: 'manual',
          contentHash: `hash-${agentId}-${i}`,
        });
      }
    }

    const bus = new EventBus(db);
    const engine = new HybridMemoryEngine(db);
    let throwVault = true;
    let demoMode = true;
    let dreamLlmCalls = 0;
    const ctrl = new MemoryExtractionController({
      db,
      bus,
      memoryEngine: engine,
      isDemoLlmMode: () => demoMode,
      getVaultPlaintexts: (_u, agentId) => {
        if (agentId === 'dream-err' && throwVault) {
          throw new Error('sync vault error in dream');
        }
        return [];
      },
      streamMemoryLlmFn: async () => {
        dreamLlmCalls += 1;
        return JSON.stringify({ operations: [] });
      },
    });
    cleanups.push(() => ctrl.stop());

    // 1. Demo mode skips streamMemoryLlmFn (sync path before withUserScopeLock)
    const d1 = await withTimeout(
      ctrl.runDreamConsolidation({ agentId: 'dream-demo', force: true }),
      2000,
      'dream demo mode',
    );
    expect(d1.scannedAgents).toBe(1);

    // Subsequent dream & extract for dream-demo MUST NOT be blocked by leaked inFlightDream
    demoMode = false;
    const d2 = await withTimeout(
      ctrl.runDreamConsolidation({ agentId: 'dream-demo', force: true }),
      2000,
      'dream recovery after demo mode',
    );
    expect(d2.scannedAgents).toBe(1);
    expect(dreamLlmCalls).toBe(1);

    const extDemo = await withTimeout(
      ctrl.extractIncrementalForAgent('dream-demo'),
      2000,
      'extract after dream demo mode',
    );
    expect(extDemo.skippedReason).not.toBe('in_flight');

    // 2. Sync throw in getVaultPlaintexts during dream -> must clean up inFlightDream
    const dErr = await withTimeout(
      ctrl.runDreamConsolidation({ agentId: 'dream-err', force: true }),
      2000,
      'dream sync throw',
    );
    expect(dErr.scannedAgents).toBe(1);

    throwVault = false;
    const dErrRecov = await withTimeout(
      ctrl.runDreamConsolidation({ agentId: 'dream-err', force: true }),
      2000,
      'dream recovery after sync throw',
    );
    expect(dErrRecov.scannedAgents).toBe(1);
    expect(dreamLlmCalls).toBe(2);
  });

  it('prevents an old/aborted noteWorkerSettled task from clearing a newer task or bypassing active predecessor', async () => {
    const { db, user } = makeTempDb(['worker-race']);
    db.saveMemoryConfig({ enabled: true });
    const bus = new EventBus(db);
    const engine = new HybridMemoryEngine(db);

    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const w1Gate = deferred<string | null>();
    const w3Gate = deferred<string | null>();
    let callCount = 0;
    let activeLlm = 0;
    let maxConcurrentLlm = 0;

    const ctrl = new MemoryExtractionController({
      db,
      bus,
      memoryEngine: engine,
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
      streamMemoryLlmFn: async () => {
        callCount += 1;
        activeLlm += 1;
        maxConcurrentLlm = Math.max(maxConcurrentLlm, activeLlm);
        try {
          if (callCount === 1) return await w1Gate.promise;
          return await w3Gate.promise;
        } finally {
          activeLlm -= 1;
        }
      },
    });
    cleanups.push(() => ctrl.stop());

    // W1 starts and hangs on w1Gate
    const w1 = ctrl.noteWorkerSettled({
      agentId: 'worker-race',
      userId: user.id,
      subagentId: 'sub-1',
      subagentType: 'generalPurpose',
      taskPrompt: 'Task 1',
      summary: 'Worker 1 discovered staging endpoint staging-1.internal:8080.',
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(callCount).toBe(1);

    // W2 queues behind W1 with an AbortController, and W3 queues behind W2
    const ac2 = new AbortController();
    const w2 = ctrl.noteWorkerSettled({
      agentId: 'worker-race',
      userId: user.id,
      subagentId: 'sub-2',
      subagentType: 'generalPurpose',
      taskPrompt: 'Task 2',
      summary: 'Worker 2 discovered staging endpoint staging-2.internal:8080.',
      signal: ac2.signal,
    });
    const w3 = ctrl.noteWorkerSettled({
      agentId: 'worker-race',
      userId: user.id,
      subagentId: 'sub-3',
      subagentType: 'generalPurpose',
      taskPrompt: 'Task 3',
      summary: 'Worker 3 discovered staging endpoint staging-3.internal:8080.',
    });

    // Abort W2 while W1 is STILL running -> W2 MUST exit promptly, W3 MUST STILL wait for W1!
    ac2.abort(new DOMException('cancel w2', 'AbortError'));
    const w2Res = await withTimeout(w2, 2000, 'aborted w2 exits promptly');
    expect(w2Res.ok).toBe(false);
    expect(w2Res.skippedReason).toBe('aborted');

    await new Promise((r) => setTimeout(r, 20));
    // W3 must NOT have started LLM call while W1 is still running!
    expect(callCount).toBe(1);
    // And extractIncrementalForAgent MUST still see W1/W3 as in_flight!
    db.appendTranscriptEntry('worker-race', {
      kind: 'message',
      id: 'wr-1',
      role: 'user',
      content: 'Remember worker-race must respect active W1 even after W2 aborted.',
      timestampMs: 1_000,
    });
    const extDuringW1 = await withTimeout(ctrl.extractIncrementalForAgent('worker-race'), 2000, 'in_flight during W1');
    expect(extDuringW1.skippedReason).toBe('in_flight');

    // Now finish W1 -> W3 proceeds
    w1Gate.resolve(
      JSON.stringify({
        operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'Staging endpoint is staging-1.internal:8080' }],
      }),
    );
    const w1Res = await withTimeout(w1, 2000, 'w1 resolves');
    expect(w1Res.ok).toBe(true);

    await new Promise((r) => setTimeout(r, 15));
    expect(callCount).toBe(2);

    // While W3 is still running, extractIncrementalForAgent is still in_flight
    const extDuringW3 = await withTimeout(ctrl.extractIncrementalForAgent('worker-race'), 2000, 'in_flight during W3');
    expect(extDuringW3.skippedReason).toBe('in_flight');

    w3Gate.resolve(
      JSON.stringify({
        operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'Staging endpoint is staging-3.internal:8080' }],
      }),
    );
    const w3Res = await withTimeout(w3, 2000, 'w3 resolves');
    expect(w3Res.ok).toBe(true);
    expect(maxConcurrentLlm).toBe(1);

    // After all workers finish, subsequent extract recovers and succeeds
    const extAfter = await withTimeout(ctrl.extractIncrementalForAgent('worker-race'), 2000, 'extract recovers after W3');
    expect(extAfter.skippedReason).not.toBe('in_flight');
    expect(extAfter.ok).toBe(true);
    expect(unhandled).toHaveLength(0);
  });

  it('preserves #807 cross-member isolation and group-scoped owner waiting while unblocking waiters on stop() / abort()', async () => {
    const { db, user } = makeTempDb(['member-a', 'member-b'], {
      group: { id: 'grp-iso', memberIds: ['member-a', 'member-b'] },
    });
    db.saveMemoryConfig({ enabled: true, extractFromGroupChat: true, preCompactionFlush: true });
    const bus = new EventBus(db);
    const engine = new HybridMemoryEngine(db);

    db.appendTranscriptEntry('grp-iso', {
      kind: 'message',
      id: 'g-1',
      role: 'user',
      content: 'Remember group architecture uses NATS JetStream for async queues.',
      timestampMs: 1_000,
    });

    const gateA = deferred<string | null>();
    const calls: MemoryLlmStreamParams[] = [];
    const ctrl = new MemoryExtractionController({
      db,
      bus,
      memoryEngine: engine,
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => [],
      streamMemoryLlmFn: async (p) => {
        calls.push(p);
        if (p.agentId === 'member-a') return await gateA.promise;
        return JSON.stringify({
          operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'Member B uses NATS JetStream' }],
        });
      },
    });
    cleanups.push(() => ctrl.stop());

    // Start member-a in grp-iso (`grp-iso::member-a`), which blocks on gateA
    const extA = ctrl.extractIncrementalForAgent('member-a', { transcriptAgentId: 'grp-iso' });
    await new Promise((r) => setTimeout(r, 15));

    // Sibling member-b in the SAME group MUST NOT be blocked by member-a
    const extB = await withTimeout(
      ctrl.extractIncrementalForAgent('member-b', { transcriptAgentId: 'grp-iso' }),
      2000,
      'sibling member-b not blocked by member-a',
    );
    expect(extB.ok).toBe(true);
    expect(extB.added).toBe(1);

    // Owner member-a's direct extract and worker extract MUST serialize with grp-iso::member-a
    const directA = await withTimeout(ctrl.extractIncrementalForAgent('member-a'), 2000, 'member-a direct in_flight');
    expect(directA.skippedReason).toBe('in_flight');

    const waiterWorker = ctrl.noteWorkerSettled({
      agentId: 'member-a',
      userId: user.id,
      subagentId: 'sub-stop-1',
      subagentType: 'generalPurpose',
      taskPrompt: 'Check queue',
      summary: 'Queue runs NATS JetStream 2.10 with three replicas.',
      isGroup: true,
    });
    const waiterFlush = ctrl.flushBeforeCompaction('grp-iso');

    // Calling stop() MUST unblock all active tasks and waiters cleanly without hanging
    ctrl.stop();
    const [resA, resWorker] = await withTimeout(
      Promise.all([extA, waiterWorker, waiterFlush]),
      2000,
      'stop() unblocks all active tasks and waiters',
    );
    expect(resA.ok).toBe(false);
    expect(resWorker.ok).toBe(false);
  });

  it('propagates unhandled-free synchronous rejection when DB throws inside catch/finally', async () => {
    const { db } = makeTempDb(['bot-rethrow']);
    db.saveMemoryConfig({ enabled: true });
    const bus = new EventBus(db);
    const engine = new HybridMemoryEngine(db);

    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    let failCursorUpdate = true;
    const origUpsertCursor = db.upsertMemoryExtractionCursor.bind(db);
    vi.spyOn(db, 'upsertMemoryExtractionCursor').mockImplementation((agentId, patch) => {
      if (failCursorUpdate && agentId === 'bot-rethrow') {
        throw new Error('cursor write failed');
      }
      return origUpsertCursor(agentId, patch);
    });

    const ctrl = new MemoryExtractionController({
      db,
      bus,
      memoryEngine: engine,
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => {
        if (failCursorUpdate) throw new Error('vault read failed');
        return [];
      },
      streamMemoryLlmFn: async () =>
        JSON.stringify({
          operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'Recovered after double throw' }],
        }),
    });
    cleanups.push(() => ctrl.stop());

    db.appendTranscriptEntry('bot-rethrow', {
      kind: 'message',
      id: 'rt-1',
      role: 'user',
      content: 'Remember that even double sync throws must release in-flight.',
      timestampMs: 1_000,
    });

    await expect(
      withTimeout(ctrl.extractIncrementalForAgent('bot-rethrow'), 2000, 'double sync throw rejects cleanly'),
    ).rejects.toThrow('cursor write failed');

    failCursorUpdate = false;
    const recovered = await withTimeout(
      ctrl.extractIncrementalForAgent('bot-rethrow'),
      2000,
      'recover after rejected extraction',
    );
    expect(recovered.skippedReason).not.toBe('in_flight');
    expect(recovered.added).toBe(1);

    await new Promise((r) => setTimeout(r, 20));
    expect(unhandled).toHaveLength(0);
  });

  it('handles worker sync throw, post-abort LLM rejection, aborted wait on extract, flushArchivedTopic, and dream recovery without unhandled rejections', async () => {
    const { db, user } = makeTempDb(['bot-w-edge']);
    db.saveMemoryConfig({ enabled: true, autoDreamEnabled: true });
    const bus = new EventBus(db);
    const engine = new HybridMemoryEngine(db);

    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    for (let i = 0; i < 2; i += 1) {
      db.upsertMemoryItem({
        scope: 'agent',
        ownerId: 'bot-w-edge',
        category: 'fact',
        title: `Seed ${i}`,
        content: `Seed memory item ${i} for dream consolidation`,
        tags: [],
        importance: 1,
        pinned: false,
        source: 'manual',
        contentHash: `seed-w-edge-${i}`,
      });
    }

    let throwVault = true;
    let extractGate: ReturnType<typeof deferred<string | null>> | null = null;
    let workerRejectGate: ReturnType<typeof deferred<string | null>> | null = null;

    const ctrl = new MemoryExtractionController({
      db,
      bus,
      memoryEngine: engine,
      isDemoLlmMode: () => false,
      getVaultPlaintexts: () => {
        if (throwVault) throw new Error('sync worker vault failure');
        return [];
      },
      streamMemoryLlmFn: async ({ systemPrompt }) => {
        if (systemPrompt.includes('Auto Dream')) {
          return JSON.stringify({ operations: [] });
        }
        if (extractGate) {
          const g = extractGate;
          extractGate = null;
          return await g.promise;
        }
        if (workerRejectGate) {
          const g = workerRejectGate;
          workerRejectGate = null;
          return await g.promise;
        }
        return JSON.stringify({
          operations: [{ op: 'ADD', scope: 'agent', category: 'fact', content: 'Worker edge recovery succeeded' }],
        });
      },
    });
    cleanups.push(() => ctrl.stop());

    // 1. Worker sync throw releases inFlightWorkerExtract
    const wSyncErr = await withTimeout(
      ctrl.noteWorkerSettled({
        agentId: 'bot-w-edge',
        userId: user.id,
        subagentId: 'sub-sync-err',
        subagentType: 'generalPurpose',
        taskPrompt: 'Sync error test',
        summary: 'Summary long enough to pass the twenty four char noise gate.',
      }),
      2000,
      'worker sync throw',
    );
    expect(wSyncErr.ok).toBe(false);
    throwVault = false;

    // 2. Worker aborted while waiting on an active extractIncrementalForAgent -> must exit 'aborted' without clearing inFlightExtract
    db.appendTranscriptEntry('bot-w-edge', {
      kind: 'message',
      id: 'we-1',
      role: 'user',
      content: 'Remember that active extract stays locked when waiter aborts.',
      timestampMs: 1_000,
    });
    const activeGate = deferred<string | null>();
    extractGate = activeGate;
    const activeExt = ctrl.extractIncrementalForAgent('bot-w-edge', { force: true });
    await new Promise((r) => setTimeout(r, 15));

    const waitAc = new AbortController();
    const wWaiting = ctrl.noteWorkerSettled({
      agentId: 'bot-w-edge',
      userId: user.id,
      subagentId: 'sub-wait-abort',
      subagentType: 'generalPurpose',
      taskPrompt: 'Waiter abort test',
      summary: 'Summary long enough to wait on active extract before aborting.',
      signal: waitAc.signal,
    });
    const flushAc = new AbortController();
    const archivedEpoch = db.archiveTranscriptTopic('bot-w-edge', {}).previousEpoch;
    const flushWaiting = ctrl.flushArchivedTopic('bot-w-edge', archivedEpoch, { signal: flushAc.signal });

    await new Promise((r) => setTimeout(r, 15));
    waitAc.abort(new DOMException('cancel worker wait', 'AbortError'));
    flushAc.abort(new DOMException('cancel archive flush', 'AbortError'));

    const wWaitingRes = await withTimeout(wWaiting, 2000, 'worker waiter aborted while extract active');
    expect(wWaitingRes.ok).toBe(false);
    expect(wWaitingRes.skippedReason).toBe('aborted');
    await withTimeout(flushWaiting, 2000, 'flushArchivedTopic aborted cleanly');

    // activeExt must STILL hold the extract lock until resolved
    const stillInFlight = await withTimeout(ctrl.extractIncrementalForAgent('bot-w-edge', { force: true }), 2000, 'still in_flight');
    expect(stillInFlight.skippedReason).toBe('in_flight');

    // Post-abort rejection from LLM inside a cancelled worker must NOT emit unhandledRejection
    activeGate.resolve(JSON.stringify({ operations: [] }));
    await withTimeout(activeExt, 2000, 'activeExt resolves');

    const postAbortGate = deferred<string | null>();
    workerRejectGate = postAbortGate;
    const postAbortAc = new AbortController();
    const wPostAbort = ctrl.noteWorkerSettled({
      agentId: 'bot-w-edge',
      userId: user.id,
      subagentId: 'sub-post-abort-rej',
      subagentType: 'generalPurpose',
      taskPrompt: 'Post abort rejection test',
      summary: 'Summary long enough to start LLM call before signal aborts.',
      signal: postAbortAc.signal,
    });
    await new Promise((r) => setTimeout(r, 15));
    postAbortAc.abort(new DOMException('abort before llm rejects', 'AbortError'));
    const wPostAbortRes = await withTimeout(wPostAbort, 2000, 'aborted worker exits promptly');
    expect(wPostAbortRes.skippedReason).toBe('aborted');
    // Now reject the abandoned LLM promise -> raceWithAbort must absorb it cleanly
    postAbortGate.reject(new Error('late LLM rejection after abort'));

    // 3. Subsequent worker & dream consolidation recover cleanly
    const wOk = await withTimeout(
      ctrl.noteWorkerSettled({
        agentId: 'bot-w-edge',
        userId: user.id,
        subagentId: 'sub-ok',
        subagentType: 'generalPurpose',
        taskPrompt: 'Recover',
        summary: 'Final summary long enough to persist durable recovery fact.',
      }),
      2000,
      'worker recovers',
    );
    expect(wOk.ok).toBe(true);
    expect(wOk.added).toBe(1);

    const dreamRes = await withTimeout(
      ctrl.runDreamConsolidation({ agentId: 'bot-w-edge', force: true }),
      2000,
      'dream runs cleanly after edge cases',
    );
    expect(dreamRes.scannedAgents).toBe(1);

    await new Promise((r) => setTimeout(r, 30));
    expect(unhandled).toHaveLength(0);
  });
});
